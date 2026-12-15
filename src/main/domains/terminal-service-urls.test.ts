import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Execution, type Run, type Store } from '../../shared/host';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createDomains } from './index';
import {
  extractLocalServiceUrls,
  extractTailLines,
  isTerminalStalled,
  TERMINAL_STALL_MS,
} from './terminal-service-urls';
import { createTerminalManager, type TerminalChangeEvent } from './terminal-tools';

function makeTempStore(workspacePath: string): Store {
  const tables = new Map<string, Map<string, Record<string, unknown>>>();
  const bot = {
    id: 'bot-1',
    version: 1,
    name: 'Dev Bot',
    role: 'Developer',
    workspacePath,
    permissionPolicy: 'workspace_auto',
  };
  tables.set('bots', new Map([['bot-1', bot]]));
  return {
    get: (table: string, id: string) => tables.get(table)?.get(id) as never,
    list: (table: string) => [...(tables.get(table)?.values() ?? [])] as never,
    put: (table: string, item: { id: string }) => {
      if (!tables.has(table)) tables.set(table, new Map());
      tables.get(table)!.set(item.id, item as Record<string, unknown>);
      return item as never;
    },
    remove: (table: string, id: string) => {
      tables.get(table)?.delete(id);
    },
    transaction: <T>(fn: () => T) => fn(),
  };
}

function makeExecution(runId: string, sessionId: string, signal?: AbortSignal): Execution {
  const run: Run = {
    id: runId,
    status: 'running',
    lastSeq: 0,
    text: '',
    request: {
      requestId: `req-${runId}`,
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId },
      origin: { kind: 'desktop' },
    },
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  return {
    run,
    prepared: {
      messages: [],
      sessionMode: 'new_owned',
      metadata: { allowShell: true, workspacePath: '' },
    },
    signal: signal ?? new AbortController().signal,
    attempt: () => 'att-1',
    phase: () => {},
    delta: () => {},
    callTool: async () => ({}),
    ask: async () => ({}),
  };
}

test('extractLocalServiceUrls normalizes 0.0.0.0/[::] to localhost, prioritizes Local lines, strips ANSI, and filters public URLs', () => {
  const sample = [
    '\x1b[32mVITE v8.4.0\x1b[0m ready in 120 ms',
    '  ➜  Network: http://192.168.1.42:5173/',
    '  ➜  Local:   http://0.0.0.0:5173/',
    '  Listening on http://[::]:3000/api, docs at https://vitejs.dev/guide/',
    '  Internal: http://10.0.0.5:8080/health.',
  ].join('\n');

  const urls = extractLocalServiceUrls(sample);
  assert.deepEqual(urls, [
    'http://localhost:5173',
    'http://192.168.1.42:5173',
    'http://localhost:3000/api',
    'http://10.0.0.5:8080/health',
  ]);
});

test('T1-P1-5: extractLocalServiceUrls strips embedded user:pass credentials from loopback and RFC1918 URLs', () => {
  const sample = [
    'Local: http://admin:s3cr3t@localhost:8080/dashboard?tab=1',
    'Network: https://user:pw@192.168.1.10:3000/',
    'Bind: http://dev:tok@0.0.0.0:5173/',
  ].join('\n');

  const urls = extractLocalServiceUrls(sample);
  assert.deepEqual(urls, [
    'http://localhost:8080/dashboard?tab=1',
    'https://192.168.1.10:3000',
    'http://localhost:5173',
  ]);
  for (const url of urls) {
    assert.ok(
      !url.includes('admin') && !url.includes('s3cr3t') && !url.includes('user:pw') && !url.includes('dev:tok'),
    );
  }
});

test('extractLocalServiceUrls respects the 400-line scan window and stall detection threshold', () => {
  const oldLines = ['Local: http://localhost:9999', ...Array.from({ length: 420 }, (_, i) => `log line ${i}`)];
  oldLines.push('Local: http://127.0.0.1:4173');
  const urls = extractLocalServiceUrls(oldLines.join('\n'));
  assert.deepEqual(urls, ['http://127.0.0.1:4173']);

  const base = 1_000_000;
  assert.equal(isTerminalStalled(true, base, base + TERMINAL_STALL_MS - 1), false);
  assert.equal(isTerminalStalled(true, base, base + TERMINAL_STALL_MS), true);
  assert.equal(isTerminalStalled(false, base, base + TERMINAL_STALL_MS + 60_000), false);

  assert.deepEqual(extractTailLines('a\nb\nc\nd\ne\n', 3), ['c', 'd', 'e']);
});

test('keepAliveAfterRun persists across disposeForRun, extracts service URLs, and stops cleanly via stopForUi', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-term-svc-'));
  let fakeNow = 10_000;
  const events: TerminalChangeEvent[] = [];
  const manager = createTerminalManager({
    now: () => fakeNow,
    sigkillGraceMs: 300,
    onChanged: (ev) => events.push(ev),
  });

  try {
    const store = makeTempStore(dir);
    const execution = makeExecution('run-svc-1', 'sess-svc-1');

    const started = await manager.start({
      store,
      execution,
      input: {
        command: `${process.execPath} -e "console.log('Local: http://0.0.0.0:5173'); setInterval(() => {}, 1000)"`,
        keepAliveAfterRun: true,
        waitMs: 1500,
      },
      intent: () => {},
      approveShell: async () => {},
    });

    const terminalId = String(started.terminalId);
    assert.equal(started.running, true);
    assert.equal(started.keepAliveAfterRun, true);
    assert.deepEqual(started.serviceUrls, ['http://localhost:5173']);

    // Run ends normally: keepAliveAfterRun service must stay alive for the session!
    manager.disposeForRun('run-svc-1');
    const listed = manager.listForUi({ botId: 'bot-1', sessionId: 'sess-svc-1' });
    assert.equal(listed.length, 1);
    assert.equal(listed[0]!.terminalId, terminalId);
    assert.equal(listed[0]!.running, true);
    assert.equal(listed[0]!.stalled, false);
    assert.deepEqual(listed[0]!.serviceUrls, ['http://localhost:5173']);

    // Advance virtual clock 5 minutes with no output -> stall flag activates.
    fakeNow += TERMINAL_STALL_MS + 1000;
    const stalledList = manager.listForUi({ botId: 'bot-1', sessionId: 'sess-svc-1' });
    assert.equal(stalledList[0]!.stalled, true);

    const tail = manager.readTailForUi(terminalId, 8);
    assert.ok(tail.lines.some((line) => line.includes('0.0.0.0:5173')));

    // Explicit UI stop terminates the process and emits a real stop/exit notification.
    const stopped = await manager.stopForUi(terminalId);
    assert.equal(stopped.stopped, true);
    assert.equal(manager.listForUi({ botId: 'bot-1', sessionId: 'sess-svc-1' })[0]!.running, false);
    assert.ok(events.some((ev) => ev.terminalId === terminalId && ev.reason === 'started'));
    assert.ok(events.some((ev) => ev.terminalId === terminalId && ev.reason === 'stopped'));
  } finally {
    manager.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T1-P0-1 & T1-P1-6: real bots.ts conversations.send requires mini-dock requestId and bots.delete invokes onBotDeleted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-domains-contract-'));
  const deletedBots: string[] = [];
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, {
    root: dir,
    onBotDeleted: (botId) => deletedBots.push(botId),
  });
  try {
    const saved = domains.handlers['bots.save']!({
      name: 'Mini Dock BOT',
      role: 'Assistant',
    }) as { id: string };
    const session = domains.handlers['conversations.create']!({ botId: saved.id }) as { id: string };

    // Missing requestId is rejected by real bots.ts contract.
    assert.throws(
      () =>
        domains.handlers['conversations.send']!({
          botId: saved.id,
          sessionId: session.id,
          text: 'Hello without requestId',
        }),
      (err: unknown) => err instanceof HostError && err.code === 'INVALID_FIELD',
    );

    // Passing `mini-dock-<uuid>` requestId is accepted by real bots.ts contract.
    const sent = domains.handlers['conversations.send']!({
      botId: saved.id,
      sessionId: session.id,
      requestId: `mini-dock-${randomUUID()}`,
      text: 'Hello from Mini Dock',
    }) as { id?: string; runId?: string };
    assert.ok(sent && (sent.id || sent.runId));

    // Deleting an idle BOT notifies onBotDeleted so desktop workbench closes any interactive PTY for that BOT.
    const idleBot = domains.handlers['bots.save']!({
      name: 'Idle BOT To Delete',
      role: 'Assistant',
    }) as { id: string };
    domains.handlers['bots.delete']!({ id: idleBot.id });
    assert.deepEqual(deletedBots, [idleBot.id]);
  } finally {
    await domains.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T1-CR2-P2-6: terminal manager detects split-chunk service URLs and rescans on ring-buffer eviction', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-term-url-evict-'));
  const store = makeTempStore(dir);
  const manager = createTerminalManager({
    maxRingBytes: 1024,
    maxRingChunks: 8,
  });

  const waitUntil = async (predicate: () => boolean, timeoutMs = 2000) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
  };

  try {
    const exec = makeExecution('run-evict-1', 'sess-evict-1');
    const started = await manager.start({
      store,
      execution: exec,
      input: {
        command: `node -e "process.stdout.write('ht'); setTimeout(() => process.stdout.write('tp://127.0.0.1:4321\\n'), 40); setTimeout(() => { for (let i = 0; i < 40; i++) process.stdout.write('padding-line-' + i + '-' + 'x'.repeat(60) + '\\n'); }, 220); setTimeout(() => {}, 5000);"`,
        keepAliveAfterRun: true,
        waitMs: 120,
      },
      intent: () => {},
      approveShell: async () => {},
    });

    const terminalId = String(started.terminalId);
    // Split-chunk URL across two writes must be detected.
    await waitUntil(
      () => (manager.listForUi({ botId: 'bot-1', sessionId: 'sess-evict-1' })[0]?.serviceUrls.length ?? 0) > 0,
    );
    const initial = manager.listForUi({ botId: 'bot-1', sessionId: 'sess-evict-1' });
    assert.deepEqual(initial[0]!.serviceUrls, ['http://127.0.0.1:4321']);

    // Wait for non-URL padding lines to evict the initial chunk from the 1 KiB ring buffer.
    await waitUntil(
      () => (manager.listForUi({ botId: 'bot-1', sessionId: 'sess-evict-1' })[0]?.serviceUrls.length ?? 0) === 0,
    );
    const afterEvict = manager.listForUi({ botId: 'bot-1', sessionId: 'sess-evict-1' });
    assert.deepEqual(afterEvict[0]!.serviceUrls, [], 'evicted service URL must be cleared on ring-buffer eviction');

    await manager.stopForUi(terminalId);
  } finally {
    manager.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});
