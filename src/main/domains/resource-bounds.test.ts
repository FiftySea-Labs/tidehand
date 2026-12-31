import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import type WebSocket from 'ws';
import { RelayHub } from '../../../packages/remote-relay/src/hub';
import type { RelayPeerRecord, RelayPeerStore } from '../../../packages/remote-relay/src/store';
import type { Data, Execution, Item, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { createRemoteGateway, type RemoteDeviceContext } from '../remote/gateway';
import { formatNominalLocal, getFormatterCacheSize } from '../schedules/calendar';
import { openWorkspace } from '../storage/sqlite';
import { createAttachments } from './attachments';
import { getWorktreeDirtyCircuitCount, listSessionWorktreesAsync, resetWorktreeDirtyCircuit } from './git-worktrees';
import { createLibrary } from './library';
import { createProjectWatcher } from './projects/watcher';
import { selectExitedTerminalIdsToEvict } from './terminal-service-urls';
import { createTerminalManager } from './terminal-tools';
import { createWatchersDomain, WORKSPACE_WATCHERS_TABLE } from './watchers';
import { createWorkspaceWatcher } from './workspace-watcher';

function createMemoryStore(initial: Record<string, Item[]> = {}): Store & { getCalls: number } {
  const tables = new Map<string, Map<string, Item>>();
  for (const [scope, items] of Object.entries(initial)) {
    tables.set(scope, new Map(items.map((item) => [item.id, item])));
  }
  const store: Store & { getCalls: number } = {
    getCalls: 0,
    get<T extends Item>(scope: string, id: string): T | undefined {
      store.getCalls += 1;
      return tables.get(scope)?.get(id) as T | undefined;
    },
    list<T extends Item>(scope: string): T[] {
      return [...(tables.get(scope)?.values() ?? [])] as T[];
    },
    search<T extends Item>(): T[] {
      return [];
    },
    put<T extends Item>(scope: string, item: T): T {
      let map = tables.get(scope);
      if (!map) {
        map = new Map();
        tables.set(scope, map);
      }
      map.set(item.id, item);
      return item;
    },
    remove(scope: string, id: string): void {
      tables.get(scope)?.delete(id);
    },
    transaction<T>(write: () => T): T {
      return write();
    },
  };
  return store;
}

test('createProjectWatcher and createWorkspaceWatcher release all watches by ownerKey and cap internalWriteMarks', () => {
  const dirA = mkdtempSync(join(tmpdir(), 'tidehand-watch-a-'));
  const dirB = mkdtempSync(join(tmpdir(), 'tidehand-watch-b-'));
  let fakeNow = 10_000;
  const projectWatcher = createProjectWatcher({ now: () => fakeNow });
  const workspaceWatcher = createWorkspaceWatcher();

  try {
    // Project watcher: owner-1 watches projA and projB; owner-2 also watches projA.
    const p1a = projectWatcher.start('proj-a', dirA, 'renderer:101');
    const p1b = projectWatcher.start('proj-b', dirB, 'renderer:101');
    const p2a = projectWatcher.start('proj-a', dirA, 'remote:dev-2');
    assert.equal(p1a.active, true);
    assert.equal(p1b.active, true);
    assert.equal(p2a.active, true);
    assert.equal(projectWatcher.activeRootCount(), 2);

    // Releasing renderer:101 tears down proj-b (0 remaining refs) while keeping proj-a alive for remote:dev-2.
    assert.equal(projectWatcher.releaseOwner('renderer:101'), 2);
    assert.equal(projectWatcher.hasWatchId(p1a.watchId), false);
    assert.equal(projectWatcher.hasWatchId(p1b.watchId), false);
    assert.equal(projectWatcher.hasWatchId(p2a.watchId), true);
    assert.equal(projectWatcher.activeRootCount(), 1);

    // Releasing remote:dev-2 tears down proj-a completely.
    assert.equal(projectWatcher.releaseOwner('remote:dev-2'), 1);
    assert.equal(projectWatcher.activeRootCount(), 0);
    assert.equal(projectWatcher.releaseOwner('remote:dev-2'), 0);

    // Workspace watcher: same owner release isolation.
    const w1a = workspaceWatcher.start(dirA, 'renderer:202');
    const w1b = workspaceWatcher.start(dirB, 'renderer:202');
    const w2a = workspaceWatcher.start(dirA, 'renderer:303');
    assert.equal(workspaceWatcher.activeRootCount(), 2);
    assert.equal(workspaceWatcher.releaseOwner('renderer:202'), 2);
    assert.equal(workspaceWatcher.hasWatchId(w1a.watchId), false);
    assert.equal(workspaceWatcher.hasWatchId(w1b.watchId), false);
    assert.equal(workspaceWatcher.hasWatchId(w2a.watchId), true);
    assert.equal(workspaceWatcher.activeRootCount(), 1);
    assert.equal(workspaceWatcher.releaseOwner('renderer:303'), 1);
    assert.equal(workspaceWatcher.activeRootCount(), 0);

    // internalWriteMarks caps at 512 entries per project and sweeps expired marks on insert.
    for (let i = 0; i < 600; i += 1) {
      projectWatcher.markInternalWrite('proj-cap', `file-${i}.md`);
    }
    assert.equal(projectWatcher.internalWriteMarksSize('proj-cap'), 512);

    // Advance past INTERNAL_WRITE_GRACE_MS (1500ms); inserting a fresh mark sweeps all stale marks.
    fakeNow += 5_000;
    projectWatcher.markInternalWrite('proj-cap', 'fresh.md');
    assert.equal(projectWatcher.internalWriteMarksSize('proj-cap'), 1);
  } finally {
    projectWatcher.closeAll();
    workspaceWatcher.closeAll();
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

test('terminal manager enforces per-run and global exited retention caps without dropping running terminals', async () => {
  // Pure eviction helper verification for large scale (per-run + global cap).
  const synthetic = [
    ...Array.from({ length: 40 }, (_, i) => ({
      id: `run1-exited-${i}`,
      runId: 'run-1',
      running: false,
      startedAt: 1000 + i,
    })),
    ...Array.from({ length: 120 }, (_, i) => ({
      id: `run2-exited-${i}`,
      runId: 'run-2',
      running: false,
      startedAt: 2000 + i,
    })),
    { id: 'run1-active', runId: 'run-1', running: true, startedAt: 500 },
  ];
  const evict = selectExitedTerminalIdsToEvict(synthetic, { runId: 'run-1', maxPerRun: 32, maxTotal: 128 });
  // run-1 drops 8 oldest (40 -> 32), leaving 32 + 120 = 152 exited -> global cap drops 24 more oldest -> 32 total.
  assert.equal(evict.length, 32);
  assert.equal(evict.includes('run1-active'), false);
  assert.equal(evict.includes('run1-exited-0'), true);
  assert.equal(evict.includes('run2-exited-119'), false);

  // Live manager integration test with small caps to verify real eviction on exit and stopForUi.
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-term-cap-'));
  let tick = 10_000;
  const manager = createTerminalManager({
    maxRetainedExitedPerRun: 2,
    maxRetainedExitedTotal: 3,
    now: () => (tick += 10),
  });
  try {
    const store = createMemoryStore({
      [STORE_TABLES.bots]: [{ id: 'bot-1', name: 'Bot', workspacePath: dir, permissionPolicy: 'trusted' }],
    });
    const makeExec = (runId: string): Execution =>
      ({
        run: {
          id: runId,
          status: 'running',
          lastSeq: 1,
          createdAt: tick,
          request: {
            requestId: `req-${runId}`,
            trigger: 'bot_message',
            executor: { kind: 'bot', id: 'bot-1' },
            target: { sessionId: 'sess-1' },
            input: {},
          },
        },
        prepared: { prompt: '', metadata: {} },
        signal: new AbortController().signal,
      }) as unknown as Execution;

    // start() may return on the first output before process close. Count only
    // completed sessions when checking the exited-session retention limits.
    const waitForExit = async (runId: string, started: Data) => {
      const final = started.running
        ? await manager.read({
            store,
            execution: makeExec(runId),
            input: { terminalId: started.terminalId, cursor: started.cursor, waitMs: 1500 },
          })
        : started;
      assert.equal(final.running, false);
      assert.equal(final.exitCode, 0);
    };

    // Run 3 short-lived commands in run-A -> per-run cap of 2 keeps only the 2 newest.
    const startedIds: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const res = await manager.start({
        store,
        execution: makeExec('run-A'),
        input: { command: `${process.execPath} -e "process.stdout.write('ok-${i}')"`, waitMs: 1500 },
        intent: () => {},
        approveShell: async () => {},
      });
      await waitForExit('run-A', res);
      startedIds.push(String(res.terminalId));
    }
    const afterRunA = manager.listForUi({ botId: 'bot-1' });
    assert.equal(afterRunA.length, 2);
    assert.equal(
      afterRunA.some((t) => t.terminalId === startedIds[0]),
      false,
      'oldest exited terminal in run-A should be evicted',
    );

    // Run 2 more short-lived commands in run-B -> global cap of 3 bounds total exited across runs.
    for (let i = 0; i < 2; i += 1) {
      const res = await manager.start({
        store,
        execution: makeExec('run-B'),
        input: { command: `${process.execPath} -e "process.stdout.write('b-${i}')"`, waitMs: 1500 },
        intent: () => {},
        approveShell: async () => {},
      });
      await waitForExit('run-B', res);
    }
    assert.equal(manager.listForUi({ botId: 'bot-1' }).length, 3);

    // stopForUi during an active run preserves terminal_read output instead of deleting immediately.
    const execC = makeExec('run-C');
    const longNonPersistent = await manager.start({
      store,
      execution: execC,
      input: {
        command: `${process.execPath} -e "process.stdout.write('before-ui-stop\\n'); setInterval(() => {}, 1000)"`,
        waitMs: 150,
      },
      intent: () => {},
      approveShell: async () => {},
    });
    const longId = String(longNonPersistent.terminalId);
    assert.equal(longNonPersistent.running, true);
    await manager.stopForUi(longId);
    const readAfterUiStop = await manager.read({
      store,
      execution: execC,
      input: { terminalId: longId, cursor: 0, waitMs: 0 },
    });
    assert.equal(readAfterUiStop.running, false);
    assert.match(String(readAfterUiStop.output), /before-ui-stop/);
    assert.equal(
      manager.listForUi({ botId: 'bot-1' }).some((t) => t.terminalId === longId && t.running === false),
      true,
      'active run should retain exited summary until run completes or cap evicts it',
    );

    // Once the owning run completes, disposeForRun removes the non-persistent terminal immediately.
    manager.disposeForRun('run-C');
    assert.equal(
      manager.listForUi({ botId: 'bot-1' }).some((t) => t.terminalId === longId),
      false,
      'completed run disposal should remove stopped non-persistent terminal',
    );

    // stopForUi racing with / completing after run disposal deletes the non-persistent terminal immediately.
    const execD = makeExec('run-D');
    const delayedExit = await manager.start({
      store,
      execution: execD,
      input: {
        command: `${process.execPath} -e "process.on('SIGTERM', () => setTimeout(() => process.exit(0), 60)); setInterval(() => {}, 1000)"`,
        waitMs: 50,
      },
      intent: () => {},
      approveShell: async () => {},
    });
    const delayedId = String(delayedExit.terminalId);
    assert.equal(delayedExit.running, true);
    const stopInFlight = manager.stopForUi(delayedId);
    manager.disposeForRun('run-D');
    await stopInFlight;
    assert.equal(
      manager.listForUi({ botId: 'bot-1' }).some((t) => t.terminalId === delayedId),
      false,
      'non-persistent terminal whose owning run is no longer active must be deleted immediately on stopForUi',
    );
    await assert.rejects(
      () => manager.read({ store, execution: execD, input: { terminalId: delayedId, cursor: 0, waitMs: 0 } }),
      /NOT_FOUND/,
    );
  } finally {
    manager.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('watchers recordFileEvent filters ignored paths before reading watcher record from store', () => {
  const store = createMemoryStore({
    [WORKSPACE_WATCHERS_TABLE]: [
      {
        id: 'w-1',
        version: 1,
        botId: 'bot-1',
        name: 'Watch docs',
        enabled: true,
        kind: 'file_changed',
        relativePath: '.',
        instruction: 'Check',
        silentByDefault: true,
        cooldownSeconds: 60,
        maxRuns: 10,
        runCount: 0,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
  });
  const domain = createWatchersDomain(store, {} as never, {} as never, {
    enableFsWatch: false,
    debounceMs: 10_000,
  });

  try {
    const beforeCalls = store.getCalls;
    assert.equal(domain.recordFileEvent('w-1', 'node_modules/pkg/index.js'), false);
    assert.equal(domain.recordFileEvent('w-1', 'dist/bundle.js'), false);
    assert.equal(domain.recordFileEvent('w-1', 'draft.md.tmp'), false);
    assert.equal(domain.recordFileEvent('w-1', '.git/index.lock'), false);
    assert.equal(store.getCalls, beforeCalls, 'ignored watch paths must not hit store.get');

    // Non-ignored file reaches store.get and queues debounce batch.
    assert.equal(domain.recordFileEvent('w-1', 'docs/report.md'), true);
    assert.equal(store.getCalls, beforeCalls + 1);
  } finally {
    domain.close();
  }
});

test('calendar formatter cache and git-worktree dirty-probe circuit map enforce bounded LRU caps', async () => {
  // Exercise > 128 IANA timezones to confirm LRU eviction caps at 128 without clearing to 0.
  const zones = Intl.supportedValuesOf('timeZone').slice(0, 160);
  assert.ok(zones.length > 130, 'runtime should expose > 130 IANA timezones');
  for (const tz of zones) {
    formatNominalLocal(1_700_000_000_000, tz);
  }
  assert.equal(getFormatterCacheSize(), 128);

  // Confirm git-worktrees dirty-probe circuit cache resets and records cleanly for a temp repo.
  resetWorktreeDirtyCircuit();
  assert.equal(getWorktreeDirtyCircuitCount(), 0);
  const repoDir = mkdtempSync(join(tmpdir(), 'tidehand-wt-cap-'));
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' });
    writeFileSync(join(repoDir, 'README.md'), '# hello\n', 'utf8');
    execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
    const list = await listSessionWorktreesAsync(repoDir);
    assert.deepEqual(list, []);
  } finally {
    resetWorktreeDirtyCircuit();
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('library workspaceDocCache invalidates deleted bots and bounds scans cleanly', () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-lib-bounds-'));
  const store = openWorkspace(root);
  try {
    const attachments = createAttachments(store, root, () => {});
    const library = createLibrary({ store, attachments, dataRoot: root });

    // Create 68 default-workspace bots (> 64 LRU cap) and scan them via library.list.
    for (let i = 0; i < 68; i += 1) {
      const botId = `bot-${i}`;
      const botWs = join(root, 'bots', botId);
      mkdirSync(botWs, { recursive: true });
      writeFileSync(join(botWs, `note-${i}.md`), `# Note ${i}\n`, 'utf8');
      store.put(STORE_TABLES.bots, {
        id: botId,
        name: `Bot ${i}`,
        workspacePath: botWs,
      });
    }

    const listed = library.handlers['library.list']!({ limit: 100 }) as { items: Array<{ name: string }> };
    assert.equal(listed.items.length, 68);

    // Mutate bot-0 on disk, invalidate bot-0 cache, and verify updated document is picked up immediately.
    writeFileSync(join(root, 'bots', 'bot-0', 'added.md'), '# Added\n', 'utf8');
    library.invalidateWorkspaceCache('bot-0');
    const afterInvalidate = library.handlers['library.list']!({
      sourceKind: 'bot',
      sourceId: 'bot-0',
      limit: 20,
    }) as { items: Array<{ name: string }> };
    assert.deepEqual(afterInvalidate.items.map((item) => item.name).sort(), ['added.md', 'note-0.md']);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('RelayHub indexes active peers by hostId for O(peers_of_host) presence broadcasts', () => {
  const peerStore: RelayPeerStore = {
    touch() {},
  } as unknown as RelayPeerStore;

  const hub = new RelayHub(peerStore, () => 1_000);
  const makeFakeSocket = () => {
    const emitter = new EventEmitter();
    const sent: string[] = [];
    const ws = Object.assign(emitter, {
      readyState: 1,
      bufferedAmount: 0,
      send(payload: string) {
        sent.push(payload);
      },
      close() {
        this.readyState = 3;
        emitter.emit('close');
      },
      terminate() {
        this.readyState = 3;
        emitter.emit('close');
      },
    }) as unknown as WebSocket & { sent: string[] };
    ws.sent = sent;
    return ws;
  };

  try {
    const hostA = makeFakeSocket();
    const devA1 = makeFakeSocket();
    const hostB = makeFakeSocket();
    const devB1 = makeFakeSocket();

    const mkPeer = (peerId: string, hostId: string, role: 'host' | 'device'): RelayPeerRecord => ({
      peerId,
      hostId,
      role,
      tokenHash: '0'.repeat(64),
      createdAt: 1,
      lastSeenAt: 1,
    });

    hub.attach(hostA, mkPeer('host-a', 'host-a', 'host'));
    hub.attach(hostB, mkPeer('host-b', 'host-b', 'host'));
    hostA.sent.length = 0;
    hostB.sent.length = 0;

    // Attaching a device on host-a must ONLY notify host-a, never host-b.
    hub.attach(devA1, mkPeer('dev-a1', 'host-a', 'device'));
    assert.equal(hostA.sent.length, 1);
    assert.match(hostA.sent[0]!, /"peerId":"dev-a1"/);
    assert.equal(hostB.sent.length, 0);

    // Attaching and disconnecting a device on host-b must ONLY notify host-b.
    hub.attach(devB1, mkPeer('dev-b1', 'host-b', 'device'));
    assert.equal(hostB.sent.length, 1);
    assert.equal(hostA.sent.length, 1);

    devA1.close();
    assert.equal(hostA.sent.length, 2);
    assert.match(hostA.sent[1]!, /"online":false/);
    assert.equal(hostB.sent.length, 1);
  } finally {
    hub.closeAll();
  }
});

test('createRemoteGateway computes single-pass conversations.page ETag, enforces size guard, and invokes onDeviceDisconnected', async () => {
  const store = createMemoryStore({
    [STORE_TABLES.bots]: [{ id: 'bot-1', name: 'Bot 1' }],
    [STORE_TABLES.bot_sessions]: [{ id: 'sess-1', botId: 'bot-1', title: 'Chat' }],
  });
  const disconnected: string[] = [];
  let pagePayload: Record<string, unknown> = {
    messages: [{ id: 'm1', seq: 1, role: 'user', text: 'hello' }],
    hasMore: false,
  };

  const gateway = createRemoteGateway({
    store,
    hostVersion: '0.1.29',
    getHostIdentity: async () => ({ hostId: 'host-1', hostName: 'Mac' }),
    isEnabled: () => true,
    invokeHostAction: async () => ({ ok: true, value: pagePayload }),
    onDeviceDisconnected: (deviceId) => disconnected.push(deviceId),
  });

  try {
    const device: RemoteDeviceContext = {
      deviceId: 'dev-1',
      deviceName: 'iPhone',
      platform: 'ios',
      clientKind: 'mobile',
      transportMode: 'lan',
    };

    const first = await gateway.dispatchInvoke(device, 'conversations.page', {
      botId: 'bot-1',
      sessionId: 'sess-1',
    });
    assert.equal(first.ok, true);
    const etag = (first.ok ? (first.value as { etag?: string }).etag : undefined) ?? '';
    assert.match(etag, /^[a-f0-9]{16}$/);

    // Matching ifNoneMatch short-circuits with unchanged: true.
    const second = await gateway.dispatchInvoke(device, 'conversations.page', {
      botId: 'bot-1',
      sessionId: 'sess-1',
      ifNoneMatch: etag,
    });
    assert.equal(second.ok, true);
    assert.deepEqual(second.ok ? second.value : undefined, { unchanged: true, etag });

    // Oversized page still returns PAYLOAD_TOO_LARGE without double-stringifying.
    pagePayload = {
      messages: Array.from({ length: 160 }, (_, idx) => ({
        id: `m-big-${idx}`,
        seq: idx + 1,
        role: 'assistant',
        text: `chunk-${idx}-`.padEnd(5 * 1024, 'x'),
      })),
      hasMore: false,
    };
    const oversized = await gateway.dispatchInvoke(device, 'conversations.page', {
      botId: 'bot-1',
      sessionId: 'sess-1',
    });
    assert.equal(oversized.ok, false);
    assert.equal(!oversized.ok ? oversized.error.code : undefined, 'PAYLOAD_TOO_LARGE');

    gateway.disconnectDevice('dev-1');
    assert.deepEqual(disconnected, ['dev-1']);
  } finally {
    gateway.close();
  }
});
