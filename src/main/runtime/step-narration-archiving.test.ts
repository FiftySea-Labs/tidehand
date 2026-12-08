import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openWorkspace } from '../storage/sqlite';
import { createRuntime } from './runs';
import { AcpUpdateTranslator } from '../models/acp/translator';
import type { Domains, Models } from '../../shared/host';

test('runs runtime archives pre-tool intermediate narration into stepNotes and keeps only final answer in run.text', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-step-narration-'));
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  try {
    let settledText = '';
    let settledNotesCount = 0;
    const domains: Domains = {
      handlers: {},
      prepare: () => ({
        messages: [{ role: 'user', content: 'Check expiring domains' }],
        sessionMode: 'new_ephemeral',
      }),
      settle: (run) => {
        settledText = run.text;
        settledNotesCount = run.stepNotes?.length ?? 0;
      },
      callTool: async () => ({ ok: true }),
      ensureSession: () => 'sess-1',
    };

    const models: Models = {
      handlers: {},
      execute: async (execution) => {
        execution.delta('我先看一下之前的记录和工作区状态。');
        execution.recordStep?.({
          id: 'step-1',
          kind: 'tool',
          name: 'read_file',
          label: 'read_file',
          status: 'running',
          startedAt: Date.now(),
        });
        execution.recordStep?.({
          id: 'step-1',
          kind: 'tool',
          name: 'read_file',
          label: 'read_file',
          status: 'confirmed',
          startedAt: Date.now(),
          endedAt: Date.now(),
        });
        execution.delta('继续核查 Namecheap 价格。');
        const attId = execution.attempt({ model: 'test' });
        await execution.callTool(attId, 'call-2', 'browser_open', { url: 'https://example.com' });
        execution.phase(attId, 'terminal');
        execution.delta('查完了。先回答你：定时任务没坏。');
        return { text: '查完了。先回答你：定时任务没坏。' };
      },
    };

    runtime.configure(domains, models);
    runtime.resume();
    const runs = runtime.runs;
    const run = runs.start({
      requestId: 'req-narration-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
      input: { text: 'Check expiring domains' },
    });
    const done = await runs.wait(run.id);
    assert.equal(done.status, 'succeeded');
    assert.equal(done.text, '查完了。先回答你：定时任务没坏。');
    assert.equal(settledText, '查完了。先回答你：定时任务没坏。');
    assert.equal(settledNotesCount, 2);
    assert.equal(done.stepNotes?.[0]?.text, '我先看一下之前的记录和工作区状态。');
    assert.equal(done.stepNotes?.[0]?.afterStepCount, 0);
    assert.equal(done.stepNotes?.[1]?.text, '继续核查 Namecheap 价格。');
    assert.equal(done.stepNotes?.[1]?.afterStepCount, 1);

    const events = runs.events(run.id, 0, 100);
    const noteEvents = events.filter((e) => e.type === 'step_note');
    assert.equal(noteEvents.length, 2);
    assert.equal(noteEvents[0]?.payload.resetText, true);
  } finally {
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runs runtime falls back to last archived narration when a tool-only turn yields no post-tool text', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-step-narration-fallback-'));
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  try {
    const domains: Domains = {
      handlers: {},
      prepare: () => ({
        messages: [{ role: 'user', content: 'Run tool' }],
        sessionMode: 'new_ephemeral',
      }),
      settle: () => {},
      callTool: async () => ({ ok: true }),
      ensureSession: () => 'sess-1',
    };

    const models: Models = {
      handlers: {},
      execute: async (execution) => {
        execution.delta('已提交工具执行请求。');
        const attId = execution.attempt({ model: 'test' });
        await execution.callTool(attId, 'call-1', 'write_file', { path: 'a.txt' });
        execution.phase(attId, 'terminal');
        return { text: '' };
      },
    };

    runtime.configure(domains, models);
    runtime.resume();
    const runs = runtime.runs;
    const run = runs.start({
      requestId: 'req-narration-2',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
      input: { text: 'Run tool' },
    });
    const done = await runs.wait(run.id);
    assert.equal(done.status, 'succeeded');
    assert.equal(done.text, '已提交工具执行请求。');
  } finally {
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AcpUpdateTranslator archives pre-tool narration on tool_call and preserves final answer', () => {
  let toolBoundaries = 0;
  const translator = new AcpUpdateTranslator({
    onAccepted: () => {},
    onDelta: () => {},
    onReasoningDelta: () => {},
    onToolCallStart: () => {
      toolBoundaries += 1;
    },
    onUsage: () => {},
    onLoopDetected: () => {},
  });

  translator.handle({ sessionUpdate: 'agent_message_chunk', content: { text: '先检查配置文件。' } });
  translator.handle({ sessionUpdate: 'tool_call', toolCallId: 'tc-1', name: 'read_file' });
  translator.handle({ sessionUpdate: 'agent_message_chunk', content: { text: '最终结论：配置正常。' } });
  translator.finish();

  assert.equal(toolBoundaries, 1);
  assert.equal(translator.accumulatedText, '最终结论：配置正常。');
});
