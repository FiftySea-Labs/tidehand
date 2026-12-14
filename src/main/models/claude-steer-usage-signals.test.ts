import assert from 'node:assert/strict';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import type { Data } from '../../shared/host';
import { createNativeClaudeClient } from './claude-native-client';
import type { ChildProcesses } from './process';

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
