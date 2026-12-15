import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Execution, Run, Store } from '../../shared/host';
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
