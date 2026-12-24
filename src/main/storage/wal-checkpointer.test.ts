import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { STORE_TABLES } from '../../shared/store-tables';
import { openWorkspace } from './sqlite';
import {
  COMMITS_PER_CHECKPOINT,
  MAX_CONSECUTIVE_WORKER_FAILURES,
  startWalCheckpointer,
  WAL_AUTOCHECKPOINT_BACKSTOP,
} from './wal-checkpointer';

async function waitForCondition(predicate: () => boolean, timeoutMs = 4_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  return predicate();
}

test('startWalCheckpointer gracefully disables for in-memory SQLite paths', async () => {
  const mem = startWalCheckpointer(':memory:');
  assert.equal(mem.enabled, false);
  assert.equal(mem.workerActive, false);
  mem.notifyCommit();
  mem.requestCheckpointNow();
  assert.equal(mem.getStats().commitsObserved, 1);
  assert.equal(mem.getStats().checkpointsRequested, 0);
  mem.stopSync();
  await mem.stop();

  const uriMem = startWalCheckpointer('file::memory:?cache=shared');
  assert.equal(uriMem.enabled, false);
  assert.equal(uriMem.workerActive, false);
});

test('startWalCheckpointer runs passive WAL checkpoints off-thread and shuts down cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-wal-cp-'));
  const dbPath = join(dir, 'test.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=${WAL_AUTOCHECKPOINT_BACKSTOP};`);
  db.exec('CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);');
  const insert = db.prepare('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)');

  const checkpointer = startWalCheckpointer(dbPath, {
    commitsPerCheckpoint: 4,
    idleWaitMs: 500,
  });

  try {
    // Lazy spawn: worker stays inactive before threshold is reached.
    for (let i = 0; i < 3; i += 1) {
      insert.run(`k-${i}`, 'x'.repeat(512));
      checkpointer.notifyCommit();
    }
    assert.equal(checkpointer.workerActive, false);
    assert.equal(checkpointer.getStats().checkpointsRequested, 0);

    // 4th commit reaches threshold -> spawns worker and runs PRAGMA wal_checkpoint(PASSIVE).
    insert.run('k-3', 'x'.repeat(512));
    checkpointer.notifyCommit();
    assert.equal(checkpointer.workerActive, true);
    assert.equal(checkpointer.getStats().checkpointsRequested, 1);

    const completedFirst = await waitForCondition(() => checkpointer.getStats().checkpointsCompleted >= 1);
    assert.equal(completedFirst, true, 'background worker should complete passive WAL checkpoint');

    // Trigger a second checkpoint batch.
    for (let i = 4; i < 8; i += 1) {
      insert.run(`k-${i}`, 'y'.repeat(512));
      checkpointer.notifyCommit();
    }
    const completedSecond = await waitForCondition(() => checkpointer.getStats().checkpointsCompleted >= 2);
    assert.equal(completedSecond, true, 'background worker should complete subsequent passive checkpoints');
    assert.equal(checkpointer.getStats().commitsObserved, 8);
  } finally {
    checkpointer.stopSync();
    assert.equal(checkpointer.workerActive, false);
    assert.equal(checkpointer.enabled, false);
    // Stop is idempotent and releases WAL handle so TRUNCATE + directory cleanup succeed immediately.
    checkpointer.stopSync();
    await checkpointer.stop();
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('openWorkspace configures wal_autocheckpoint backstop and closes checkpointer cleanly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-wal-store-'));
  const store = openWorkspace(dir);
  try {
    const autoCheckpoint = Number(
      (store.db?.prepare('PRAGMA wal_autocheckpoint').get() as { wal_autocheckpoint?: number } | undefined)
        ?.wal_autocheckpoint ?? 0,
    );
    assert.equal(autoCheckpoint, WAL_AUTOCHECKPOINT_BACKSTOP);

    // Perform more than COMMITS_PER_CHECKPOINT top-level commits to exercise the live worker path.
    for (let i = 0; i < COMMITS_PER_CHECKPOINT + 4; i += 1) {
      store.put(STORE_TABLES.settings, { id: `wal-item-${i}`, value: i });
    }
    const readBack = store.get<{ id: string; value: number }>(
      STORE_TABLES.settings,
      `wal-item-${COMMITS_PER_CHECKPOINT}`,
    );
    assert.equal(readBack?.value, COMMITS_PER_CHECKPOINT);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('startWalCheckpointer trips circuit breaker after consecutive worker failures and stops respawning', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-wal-cb-'));
  const unopenablePath = join(dir, 'missing-parent-dir', 'broken.sqlite');
  const checkpointer = startWalCheckpointer(unopenablePath, {
    commitsPerCheckpoint: 1,
    idleWaitMs: 500,
  });

  try {
    for (let attempt = 1; attempt <= MAX_CONSECUTIVE_WORKER_FAILURES; attempt += 1) {
      assert.equal(checkpointer.enabled, true, `should stay enabled before failure #${attempt} settles`);
      checkpointer.requestCheckpointNow();
      const exited = await waitForCondition(() => !checkpointer.workerActive, 4_000);
      assert.equal(exited, true, `failing worker attempt #${attempt} should exit promptly`);
      assert.equal(checkpointer.getStats().checkpointsRequested, attempt);
    }

    // Circuit breaker is now permanently open for this checkpointer instance.
    assert.equal(checkpointer.enabled, false);
    assert.equal(checkpointer.workerActive, false);
    assert.equal(checkpointer.getStats().checkpointsCompleted, 0);

    // Subsequent commits and manual checkpoint wakes must never spawn another worker.
    for (let i = 0; i < 5; i += 1) {
      checkpointer.notifyCommit();
      checkpointer.requestCheckpointNow();
    }
    assert.equal(checkpointer.enabled, false);
    assert.equal(checkpointer.workerActive, false);
    assert.equal(checkpointer.getStats().checkpointsRequested, MAX_CONSECUTIVE_WORKER_FAILURES);
  } finally {
    checkpointer.stopSync();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('startWalCheckpointer failing worker sets ack immediately without stalling stopSync for 2.5s', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-wal-ack-'));
  const unopenablePath = join(dir, 'missing-parent-dir', 'broken.sqlite');
  const checkpointer = startWalCheckpointer(unopenablePath, {
    commitsPerCheckpoint: 1,
    idleWaitMs: 500,
    stopTimeoutMs: 2_500,
  });

  try {
    checkpointer.requestCheckpointNow();
    const startedAt = Date.now();
    checkpointer.stopSync(2_500);
    const elapsedMs = Date.now() - startedAt;
    assert.ok(elapsedMs < 1_500, `stopSync should wake immediately via worker finally ack, took ${elapsedMs}ms`);
    assert.equal(checkpointer.workerActive, false);
    assert.equal(checkpointer.enabled, false);
  } finally {
    await checkpointer.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('startWalCheckpointer execArgv isolation works cleanly under node --import tsx and async stop resolves promptly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-wal-tsx-'));
  const dbPath = join(dir, 'tsx-worker.sqlite');
  const moduleUrl = pathToFileURL(resolve(process.cwd(), 'src/main/storage/wal-checkpointer.ts')).href;
  const script = `
    import { DatabaseSync } from 'node:sqlite';
    import { startWalCheckpointer, WAL_AUTOCHECKPOINT_BACKSTOP } from ${JSON.stringify(moduleUrl)};

    const dbPath = ${JSON.stringify(dbPath)};
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=' + WAL_AUTOCHECKPOINT_BACKSTOP + ';');
    db.exec('CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);');
    const cp = startWalCheckpointer(dbPath, { commitsPerCheckpoint: 1, idleWaitMs: 500 });
    db.prepare('INSERT INTO kv (k, v) VALUES (?, ?)').run('a', 'b');
    cp.notifyCommit();
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && cp.getStats().checkpointsCompleted < 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const stats = cp.getStats();
    const stopStart = Date.now();
    await cp.stop(2500);
    const stopMs = Date.now() - stopStart;
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    db.close();
    console.log(JSON.stringify({ stats, stopMs }));
  `;

  try {
    const raw = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 15_000,
    }).trim();
    const lines = raw.split(/\r?\n/).filter(Boolean);
    const parsed = JSON.parse(lines[lines.length - 1]!) as {
      stats: { checkpointsCompleted: number };
      stopMs: number;
    };
    assert.ok(parsed.stats.checkpointsCompleted >= 1, 'worker should run passive checkpoint under node --import tsx');
    assert.ok(parsed.stopMs < 1_500, `async stop should resolve promptly and clear timer, took ${parsed.stopMs}ms`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
