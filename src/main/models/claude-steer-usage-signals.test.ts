import assert from 'node:assert/strict';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import type { Data, Run, RunUsage } from '../../shared/host';
import { createLiveRunUsageTracker } from '../runtime/live-run-usage';
import { openWorkspace } from '../storage/sqlite';
import { aggregateRunUsageReceipts, recordRunUsageReceipt } from '../usage/receipts';
import { createClaude } from './claude';
import { createNativeClaudeClient } from './claude-native-client';
import type { ChildProcesses } from './process';
import { RunError, type Connection } from './types';

function createFakeChildProcess() {
  const proc = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    pid: number;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    kill: (signal?: NodeJS.Signals) => boolean;
  };
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.pid = 42424;
  proc.exitCode = null;
  proc.signalCode = null;
  proc.kill = () => true;

  const writtenLines: Data[] = [];
  let buf = '';
  proc.stdin.on('data', (chunk) => {
    buf += String(chunk);
    let idx: number;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) writtenLines.push(JSON.parse(line) as Data);
    }
  });

  const emitStdout = (obj: Data) => {
    proc.stdout.write(`${JSON.stringify(obj)}\n`);
  };

  const processes = {
    start: () => proc as unknown as ChildProcessWithoutNullStreams,
  } as unknown as ChildProcesses;

  return { proc, writtenLines, emitStdout, processes };
}

test('Claude native client omits priority:now when steering during tool execution or pending approval, and preserves it during thinking', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'tidehand-claude-steer-'));
  try {
    const { writtenLines, emitStdout, processes } = createFakeChildProcess();
    const client = createNativeClaudeClient({
      processes,
      binary: '/usr/bin/true',
      defaultCwd: workDir,
      workDir,
      env: {},
    });

    await client.call('start', { prompt: 'Run tests', nativeToolsEnabled: true });
    writtenLines.length = 0;

    // 1. Pure thinking phase -> steer SHOULD include priority: 'now'
    emitStdout({
      type: 'stream_event',
      event: { type: 'message_start', message: { id: 'msg_1', usage: { input_tokens: 100 } } },
    });
    emitStdout({
      type: 'stream_event',
      event: { type: 'content_block_start', content_block: { type: 'thinking' } },
    });
    await new Promise((r) => setImmediate(r));

    const thinkingSteer = await client.call('steer', { prompt: 'Focus on unit tests first' });
    assert.equal(thinkingSteer.ok, true);
    const thinkingFrame = writtenLines.at(-1);
    assert.equal(thinkingFrame?.type, 'user');
    assert.equal(thinkingFrame?.priority, 'now', 'steer during pure thinking should carry priority: now');

    // 2. Pending approval/interaction request during thinking -> steer MUST NOT send priority: 'now'
    emitStdout({
      type: 'control_request',
      request_id: 'req-approval-1',
      request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'pnpm test' } },
    });
    await new Promise((r) => setImmediate(r));

    const approvalSteer = await client.call('steer', { prompt: 'Also check lint' });
    assert.equal(approvalSteer.ok, true);
    const approvalFrame = writtenLines.at(-1);
    assert.equal(approvalFrame?.type, 'user');
    assert.equal(
      approvalFrame?.priority,
      undefined,
      'steer while awaiting tool approval must omit priority: now so Claude queues cleanly without aborting cards',
    );

    // Resolve the pending approval request
    client.tell('can_use_tool_result', { requestId: 'req-approval-1', behavior: 'allow' });

    // 3. Tool execution phase (tool_use block followed by message_stop) -> steer MUST NOT send priority: 'now'
    emitStdout({
      type: 'stream_event',
      event: { type: 'content_block_start', content_block: { type: 'tool_use', name: 'Bash' } },
    });
    emitStdout({
      type: 'stream_event',
      event: { type: 'message_stop' },
    });
    await new Promise((r) => setImmediate(r));

    const toolSteer = await client.call('steer', { prompt: 'After that, summarize failures' });
    assert.equal(toolSteer.ok, true);
    const toolFrame = writtenLines.at(-1);
    assert.equal(toolFrame?.type, 'user');
    assert.equal(
      toolFrame?.priority,
      undefined,
      'steer during active tool execution must omit priority: now so Claude does not abort running tools',
    );

    client.close();
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('Claude native client merges late message_delta cache usage and reports SIGKILL as failed with diagnostics', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'tidehand-claude-usage-sigkill-'));
  try {
    // Part A: message_delta late cache usage merge
    {
      const { emitStdout, processes } = createFakeChildProcess();
      const events: Data[] = [];
      const client = createNativeClaudeClient({
        processes,
        binary: '/usr/bin/true',
        defaultCwd: workDir,
        workDir,
        env: {},
      });
      client.notify = (ev) => events.push(ev);

      await client.call('start', { prompt: 'Analyze cache' });
      emitStdout({
        type: 'stream_event',
        event: {
          type: 'message_start',
          message: {
            id: 'msg_cache_1',
            usage: {
              input_tokens: 500,
              output_tokens: 1,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
            },
          },
        },
      });
      emitStdout({
        type: 'stream_event',
        event: {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn' },
          usage: {
            input_tokens: 0,
            output_tokens: 120,
            cache_read_input_tokens: 12_000,
            cache_creation_input_tokens: 800,
          },
        },
      });
      emitStdout({
        type: 'stream_event',
        event: { type: 'message_stop' },
      });
      await new Promise((r) => setImmediate(r));

      const usageEvents = events.filter((e) => e.type === 'usage');
      assert.ok(usageEvents.length > 0, 'message_delta with late cache tokens must emit a merged usage event');
      const lastUsage = usageEvents.at(-1)?.usage as Record<string, unknown> | undefined;
      assert.equal(lastUsage?.input_tokens, 500, 'non-zero message_start input_tokens must not be zeroed by delta');
      assert.equal(lastUsage?.cache_read_input_tokens, 12_000, 'late cache_read_input_tokens must be merged');
      assert.equal(lastUsage?.cache_creation_input_tokens, 800, 'late cache_creation_input_tokens must be merged');
      assert.equal(lastUsage?.output_tokens, 120, 'output_tokens must take Math.max');

      client.close();
    }

    // Part B: SIGKILL close (code = null, signal = 'SIGKILL') must emit `failed` with signal & OOM hint
    {
      const { proc, processes } = createFakeChildProcess();
      const events: Data[] = [];
      const client = createNativeClaudeClient({
        processes,
        binary: '/usr/bin/true',
        defaultCwd: workDir,
        workDir,
        env: {},
      });
      client.notify = (ev) => events.push(ev);

      await client.call('start', { prompt: 'Heavy work' });
      proc.stderr.write('FATAL ERROR: Reached heap limit Allocation failed\n');
      await new Promise((r) => setImmediate(r));
      proc.emit('close', null, 'SIGKILL');
      await new Promise((r) => setImmediate(r));

      const failed = events.find((e) => e.type === 'failed');
      assert.ok(failed, 'SIGKILL child termination must emit failed instead of ended');
      assert.match(String(failed.error ?? ''), /SIGKILL/u, 'error must report SIGKILL signal');
      assert.match(String(failed.error ?? ''), /OOM|memory/iu, 'SIGKILL error must include OOM diagnostic hint');
      assert.equal(
        events.some((e) => e.type === 'ended'),
        false,
        'SIGKILL must not emit silent ended event',
      );
      client.close();
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('B1: Claude deduplicates assistant + message_delta usage for the same msgId without double-billing while preserving late cache', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'tidehand-claude-b1-dedup-'));
  const store = openWorkspace(workDir);
  try {
    const { proc, emitStdout, processes } = createFakeChildProcess();
    const claude = createClaude(processes, workDir, undefined, async () => '/usr/bin/claude');
    const conn: Connection = {
      id: 'conn-claude-b1',
      version: 1,
      name: 'Claude API',
      kind: 'claude',
      executable: '/usr/bin/claude',
      authMode: 'api-key',
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };
    const runRecord: Run = {
      id: 'run-b1-1',
      status: 'running',
      lastSeq: 0,
      createdAt: Date.now(),
      text: '',
      request: {
        requestId: 'req-b1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-1' },
        input: {},
      },
    };
    const liveTracker = createLiveRunUsageTracker({
      getRun: () => runRecord,
      isTerminal: () => false,
      now: Date.now,
      emitUsageChange: () => {},
    });
    const reportedMeta: Array<{ mode?: string; receiptId?: string; usage: RunUsage }> = [];

    const runPromise = claude.run({
      connection: conn,
      modelId: 'claude-sonnet-5',
      credentials: { apiKey: 'sk-ant-test' },
      messages: [{ role: 'user', content: 'Check usage' }],
      tools: [],
      sessionMode: 'new_ephemeral',
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      reportUsage: (usage, meta) => {
        reportedMeta.push({ mode: meta?.mode, receiptId: meta?.receiptId, usage });
        liveTracker.record(runRecord.id, usage, meta?.mode ?? 'cumulative', meta?.receiptId);
        recordRunUsageReceipt(store.db, {
          runId: runRecord.id,
          settlementId: 'settle-1',
          receiptId: meta?.receiptId ?? 'fallback',
          mode: meta?.mode,
          usage,
          recordedAt: Date.now(),
        });
      },
      callTool: async () => ({}),
      ask: async () => ({}),
    });

    await new Promise((r) => setTimeout(r, 30));

    // Message 1: `assistant` emits 0 cache, then `message_delta` emits late 12_000 cache read + 800 cache write
    emitStdout({
      type: 'stream_event',
      event: {
        type: 'message_start',
        message: {
          id: 'msg_dup_1',
          usage: { input_tokens: 500, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        },
      },
    });
    emitStdout({
      type: 'assistant',
      message: {
        id: 'msg_dup_1',
        role: 'assistant',
        content: [{ type: 'text', text: 'Step 1' }],
        usage: { input_tokens: 500, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    });
    emitStdout({
      type: 'stream_event',
      event: {
        type: 'message_delta',
        delta: { stop_reason: 'tool_use' },
        usage: {
          input_tokens: 0,
          output_tokens: 120,
          cache_read_input_tokens: 12_000,
          cache_creation_input_tokens: 800,
        },
      },
    });

    // Message 2 (distinct msgId): must still accumulate on top of Message 1
    emitStdout({
      type: 'stream_event',
      event: {
        type: 'message_start',
        message: {
          id: 'msg_dup_2',
          usage: {
            input_tokens: 300,
            output_tokens: 1,
            cache_read_input_tokens: 2_000,
            cache_creation_input_tokens: 0,
          },
        },
      },
    });
    emitStdout({
      type: 'stream_event',
      event: {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: { input_tokens: 0, output_tokens: 50, cache_read_input_tokens: 2_000, cache_creation_input_tokens: 0 },
      },
    });
    emitStdout({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'Done',
    });
    proc.emit('close', 0, null);

    await runPromise;

    assert.ok(
      reportedMeta.some((entry) => entry.mode === 'cumulative' && entry.receiptId === 'claude:msg:msg_dup_1'),
      'msg_dup_1 usage must use stable cumulative receiptId claude:msg:<msgId>',
    );

    const dbTotals = aggregateRunUsageReceipts(store.db, runRecord.id);
    assert.ok(dbTotals, 'SQLite usage receipts must aggregate cleanly');
    assert.equal(dbTotals.inputTokens, 800, 'inputTokens must equal 500 + 300 (never double-counted)');
    assert.equal(dbTotals.outputTokens, 170, 'outputTokens must equal 120 + 50 (never double-counted)');
    assert.equal(dbTotals.cacheReadTokens, 14_000, 'late cacheReadTokens must equal 12000 + 2000');
    assert.equal(dbTotals.cacheWriteTokens, 800, 'late cacheWriteTokens must equal 800');

    const liveSnap = liveTracker.snapshot(runRecord.id);
    assert.equal(liveSnap?.inputTokens, 800, 'live usage tracker must not double-count inputTokens');
    assert.equal(liveSnap?.outputTokens, 170, 'live usage tracker must not double-count outputTokens');
    assert.equal(liveSnap?.cacheReadTokens, 14_000, 'live usage tracker must retain late cacheReadTokens');
  } finally {
    store.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('B2: User abort/stop sending SIGTERM or SIGKILL settles as EXECUTION_CANCELLED instead of failed/OOM', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'tidehand-claude-b2-stop-'));
  try {
    for (const termSignal of ['SIGTERM', 'SIGKILL'] as const) {
      const { proc, processes } = createFakeChildProcess();
      proc.kill = () => {
        setImmediate(() => proc.emit('close', null, termSignal));
        return true;
      };
      const claude = createClaude(processes, workDir, undefined, async () => '/usr/bin/claude');
      const ac = new AbortController();
      const conn: Connection = {
        id: `conn-claude-stop-${termSignal}`,
        version: 1,
        name: 'Claude Stop Test',
        kind: 'claude',
        executable: '/usr/bin/claude',
        authMode: 'api-key',
        enabled: true,
        identityEpoch: 1,
        configStatus: 'passed',
        catalogStatus: 'passed',
        authStatus: 'passed',
      };

      const runPromise = claude.run({
        connection: conn,
        modelId: 'claude-sonnet-5',
        credentials: { apiKey: 'sk-ant-test' },
        messages: [{ role: 'user', content: 'Long running task' }],
        tools: [],
        sessionMode: 'new_ephemeral',
        signal: ac.signal,
        sent: () => {
          setTimeout(() => ac.abort(), 15);
        },
        accepted: () => {},
        delta: () => {},
        callTool: async () => ({}),
        ask: async () => ({}),
      });

      await assert.rejects(
        runPromise,
        (err: unknown) => {
          assert.ok(err instanceof RunError, `expected RunError on ${termSignal}, got ${String(err)}`);
          assert.equal(err.code, 'EXECUTION_CANCELLED');
          assert.equal(err.outcome, 'cancelled');
          return true;
        },
        `aborting via ${termSignal} must settle as EXECUTION_CANCELLED`,
      );
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('M5: createClaude wires isWaitingOnInteraction to native client and clears pendingRequestKind on child close', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'tidehand-claude-m5-interaction-'));
  try {
    // Part A: createClaude forwards isWaitingOnInteraction so steering omits priority:now while waiting
    {
      const { proc, writtenLines, emitStdout, processes } = createFakeChildProcess();
      const claude = createClaude(processes, workDir, undefined, async () => '/usr/bin/claude');
      let waiting = true;
      let steerFn: ((msg: { role: 'user'; content: string }) => Promise<boolean>) | undefined;
      const runPromise = claude.run({
        connection: {
          id: 'conn-claude-m5',
          version: 1,
          name: 'Claude M5',
          kind: 'claude',
          executable: '/usr/bin/claude',
          authMode: 'api-key',
          enabled: true,
          identityEpoch: 1,
          configStatus: 'passed',
          catalogStatus: 'passed',
          authStatus: 'passed',
        },
        modelId: 'claude-sonnet-5',
        credentials: { apiKey: 'sk-ant-test' },
        messages: [{ role: 'user', content: 'Wait for input' }],
        tools: [],
        sessionMode: 'new_ephemeral',
        signal: new AbortController().signal,
        sent: () => {},
        accepted: () => {},
        delta: () => {},
        isWaitingOnInteraction: () => waiting,
        onSteerReady: (fn) => {
          steerFn = fn;
        },
        callTool: async () => ({}),
        ask: async () => ({}),
      });

      await new Promise((r) => setTimeout(r, 30));
      writtenLines.length = 0;

      emitStdout({
        type: 'stream_event',
        event: { type: 'message_start', message: { id: 'msg_m5', usage: { input_tokens: 50 } } },
      });
      emitStdout({
        type: 'stream_event',
        event: { type: 'content_block_start', content_block: { type: 'thinking' } },
      });
      await new Promise((r) => setImmediate(r));

      assert.ok(steerFn, 'steer handler should be registered');
      const ok1 = await steerFn!({ role: 'user', content: 'Queue gently while interaction open' });
      assert.equal(ok1, true);
      assert.equal(
        writtenLines.at(-1)?.priority,
        undefined,
        'steer must omit priority:now when isWaitingOnInteraction() returns true',
      );

      waiting = false;
      const ok2 = await steerFn!({ role: 'user', content: 'Now steer immediately' });
      assert.equal(ok2, true);
      assert.equal(
        writtenLines.at(-1)?.priority,
        'now',
        'steer must restore priority:now once isWaitingOnInteraction() clears',
      );

      emitStdout({ type: 'result', subtype: 'success', is_error: false, result: 'Done' });
      proc.emit('close', 0, null);
      await runPromise;
    }

    // Part B: pendingRequestKind clears on unexpected close so subsequent turn does not stay stuck
    {
      const proc1 = createFakeChildProcess();
      const proc2 = createFakeChildProcess();
      let spawnCount = 0;
      const processes = {
        start: () => {
          spawnCount += 1;
          return (spawnCount === 1 ? proc1.proc : proc2.proc) as unknown as ChildProcessWithoutNullStreams;
        },
      } as unknown as ChildProcesses;
      const client = createNativeClaudeClient({
        processes,
        binary: '/usr/bin/true',
        defaultCwd: workDir,
        workDir,
        env: {},
      });

      await client.call('start', { prompt: 'First turn', nativeToolsEnabled: true });
      proc1.emitStdout({
        type: 'control_request',
        request_id: 'req-stale-1',
        request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' } },
      });
      await new Promise((r) => setImmediate(r));
      proc1.proc.emit('close', 1, null);
      await new Promise((r) => setImmediate(r));

      await client.call('start', { prompt: 'Second turn', nativeToolsEnabled: true });
      proc2.writtenLines.length = 0;
      proc2.emitStdout({
        type: 'stream_event',
        event: { type: 'message_start', message: { id: 'msg_2', usage: { input_tokens: 10 } } },
      });
      proc2.emitStdout({
        type: 'stream_event',
        event: { type: 'content_block_start', content_block: { type: 'thinking' } },
      });
      await new Promise((r) => setImmediate(r));
      const steered = await client.call('steer', { prompt: 'Fresh turn steer' });
      assert.equal(steered.ok, true);
      assert.equal(
        proc2.writtenLines.at(-1)?.priority,
        'now',
        'pendingRequestKind cleared on previous child close must not suppress priority:now on next turn',
      );
      client.close();
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
