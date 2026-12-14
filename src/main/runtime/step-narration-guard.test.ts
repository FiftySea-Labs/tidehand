import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Domains, Models } from '../../shared/host';
import { AcpUpdateTranslator } from '../models/acp/translator';
import { createClaude } from '../models/claude';
import { createCodex } from '../models/codex';
import { createPi } from '../models/pi';
import { ChildProcesses } from '../models/process';
import type { Connection, RuntimeInput } from '../models/types';
import { openWorkspace } from '../storage/sqlite';
import { createRuntime } from './runs';

test('runs runtime preserves main reply before open_settings_link, schedule_set_open_item, and substantive delivery prose before regular tools', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-prose-guard-runs-'));
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  try {
    const mainBody = [
      '**分三件事说：查得到、能给你确认，但不能由我自己重启安装。**',
      '',
      '**① 检查更新：能，而且刚刚真查了一次**',
      '- 本机版本：0.1.15',
      '- GitHub latest = v0.1.15',
      '- 结论：已是最新版，不需要更新',
      '',
      '更新与“关于”页在客户端这里是 owner 可见的：',
    ].join('\n');
    const pendingNote = '**待核实**：GitHub 上的 latest 只反映已发布 tag。';

    const domains: Domains = {
      handlers: {},
      prepare: () => ({
        messages: [{ role: 'user', content: '你能做到自己检查更新并重启吗？' }],
        sessionMode: 'new_ephemeral',
      }),
      settle: () => {},
      callTool: async () => ({ ok: true }),
      ensureSession: () => 'sess-1',
    };

    let mode: 'open_settings_link' | 'delivery_prose_before_write_file' = 'open_settings_link';
    const models: Models = {
      handlers: {},
      execute: async (execution) => {
        const attId = execution.attempt({ model: 'test' });
        if (mode === 'open_settings_link') {
          execution.delta('先查一下本机版本和发布源。');
          await execution.callTool(attId, 'call-shell', 'run_shell', { command: 'echo 0.1.15' });
          execution.delta(mainBody);
          execution.recordStep?.({
            id: 'step-link',
            kind: 'tool',
            name: 'open_settings_link',
            label: 'Link to Settings',
            status: 'running',
            startedAt: Date.now(),
          });
          await execution.callTool(attId, 'call-link', 'tool_call', {
            name: 'open_settings_link',
            arguments: { scope: 'settings', page: 'updates' },
          });
          execution.delta(`\n\n${pendingNote}`);
          execution.phase(attId, 'terminal');
          return { text: `${mainBody}\n\n${pendingNote}` };
        }
        const report = `## 每日总结\n\n已完成全部核对。${'详细记录。'.repeat(140)}`;
        execution.delta(report);
        await execution.callTool(attId, 'call-write', 'write_file', { path: 'log.md', content: 'ok' });
        execution.delta('\n\n已同步记录到本地日志。');
        execution.phase(attId, 'terminal');
        return { text: `${report}\n\n已同步记录到本地日志。` };
      },
    };

    runtime.configure(domains, models);
    runtime.resume();

    const run1 = runtime.runs.start({
      requestId: 'req-settings-link',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
      input: { text: '你能做到自己检查更新并重启吗？' },
    });
    const done1 = await runtime.runs.wait(run1.id);
    assert.equal(done1.status, 'succeeded');
    assert.ok(done1.text.includes('**分三件事说'), 'main body must stay in run.text');
    assert.ok(done1.text.includes(pendingNote), 'trailing note must stay in run.text');
    assert.equal(done1.stepNotes?.length, 1, 'only brief pre-run_shell chatter should be archived');
    assert.equal(done1.stepNotes?.[0]?.text, '先查一下本机版本和发布源。');

    mode = 'delivery_prose_before_write_file';
    const run2 = runtime.runs.start({
      requestId: 'req-prose-guard',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
      input: { text: '总结并写日志' },
    });
    const done2 = await runtime.runs.wait(run2.id);
    assert.equal(done2.status, 'succeeded');
    assert.ok(done2.text.includes('## 每日总结'));
    assert.ok(done2.text.includes('已同步记录到本地日志。'));
    assert.equal(done2.stepNotes?.length ?? 0, 0, 'substantive delivery prose must not be archived into stepNotes');
  } finally {
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Pi, Codex, Claude, and ACP harnesses preserve prose before open_settings_link, deferred tool_call wrappers, and delivery prose before working tools', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-all-harnesses-prose-guard-'));
  const processes = new ChildProcesses();
  try {
    // 1. Pi harness
    const fakePi = join(dir, 'fake-pi.mjs');
    writeFileSync(
      fakePi,
      `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.type === 'set_model') {
    process.stdout.write(JSON.stringify({ type: 'response', id: req.id, command: 'set_model', success: true, data: { id: req.modelId, provider: req.provider } }) + '\\n');
  } else if (req.type === 'set_auto_retry' || req.type === 'set_auto_compaction' || req.type === 'set_thinking_level') {
    process.stdout.write(JSON.stringify({ type: 'response', id: req.id, command: req.type, success: true, data: {} }) + '\\n');
  } else if (req.type === 'prompt') {
    process.stdout.write(JSON.stringify({ type: 'response', id: req.id, command: 'prompt', success: true, data: { disposition: 'queued' } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'message_start', message: { role: 'assistant' } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '先核查版本号。' } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'tool_execution_start', toolCallId: 'tc-1', toolName: 'run_shell', args: { command: 'echo 0.1.15' } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'toolUse' } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'message_start', message: { role: 'assistant' } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '已是最新版 v0.1.15，更新入口如下：' } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'tool_execution_start', toolCallId: 'tc-2', toolName: 'tool_call', args: { name: 'open_settings_link', arguments: { scope: 'settings', page: 'updates' } } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'toolUse' } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'message_start', message: { role: 'assistant' } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '## 补充核验\\n**待核实**：仅反映已发布 tag。' } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'tool_execution_start', toolCallId: 'tc-3', toolName: 'run_shell', args: { command: 'true' } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'toolUse' } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'message_start', message: { role: 'assistant' } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '核验结束。' } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\\n');
  }
});
`,
    );
    chmodSync(fakePi, 0o755);

    const pi = createPi(processes, join(dir, 'pi-root'), async () => fakePi);
    let piArchiveCount = 0;
    const piConn: Connection = {
      id: '33333333-3333-4333-8333-333333333333',
      version: 1,
      name: 'Fake Pi',
      kind: 'pi',
      protocol: 'bedrock-converse-stream',
      baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com',
      enabled: true,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
      identityEpoch: 1,
    };
    const piOut = await pi.run({
      connection: piConn,
      credentials: { apiKey: 'test-key' },
      modelId: 'anthropic.claude-sonnet-4-5',
      protocol: 'bedrock-converse-stream',
      messages: [{ role: 'user', content: 'Check updates' }],
      tools: [],
      sessionMode: 'new_ephemeral',
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      archiveInterimText: () => {
        piArchiveCount += 1;
      },
      ask: async () => ({}),
      callTool: async () => ({ ok: true }),
    });
    assert.equal(piArchiveCount, 1, 'Pi must archive only the brief chatter before tc-1 run_shell');
    assert.equal(
      piOut.text,
      '已是最新版 v0.1.15，更新入口如下：\n\n## 补充核验\n**待核实**：仅反映已发布 tag。\n\n核验结束。',
    );

    // 2. Codex harness
    const fakeCodex = join(dir, 'fake-codex.mjs');
    writeFileSync(
      fakeCodex,
      `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { userAgent: 'fake-codex' } });
  } else if (msg.method === 'account/read') {
    send({ id: msg.id, result: { account: { type: 'chatgpt', email: 'owner@example.com' } } });
  } else if (msg.method === 'thread/start') {
    send({
      id: msg.id,
      result: {
        thread: { id: 'thr-1', ephemeral: true },
        activePermissionProfile: { id: 'tidehand-restricted' },
        approvalPolicy: msg.params.approvalPolicy,
        sandbox: msg.params.sandboxPolicy ?? { type: 'readOnly' },
        cwd: msg.params.cwd,
      },
    });
  } else if (msg.method === 'turn/start') {
    const turnId = 'turn-1';
    send({ id: msg.id, result: { turn: { id: turnId } } });
    send({ method: 'item/started', params: { threadId: 'thr-1', turnId, item: { id: 'msg-1', type: 'agentMessage' } } });
    send({ method: 'item/agentMessage/delta', params: { threadId: 'thr-1', turnId, itemId: 'msg-1', delta: '更新入口如下： ' } });
    send({ method: 'item/completed', params: { threadId: 'thr-1', turnId, item: { id: 'msg-1', type: 'agentMessage', text: '更新入口如下： ' } } });
    send({ method: 'item/started', params: { threadId: 'thr-1', turnId, item: { id: 'dyn-1', type: 'dynamicToolCall' } } });
    send({ method: 'item/started', params: { threadId: 'thr-1', turnId, item: { id: 'cmp-1', type: 'contextCompaction' } } });
    send({ id: 'srv-call-1', method: 'item/tool/call', params: { threadId: 'thr-1', turnId, callId: 'c1', tool: 'open_settings_link', arguments: { scope: 'settings', page: 'updates' } } });
  } else if (msg.id === 'srv-call-1') {
    const turnId = 'turn-1';
    send({ method: 'item/started', params: { threadId: 'thr-1', turnId, item: { id: 'msg-2', type: 'agentMessage' } } });
    send({ method: 'item/agentMessage/delta', params: { threadId: 'thr-1', turnId, itemId: 'msg-2', delta: '## 补充结论\\n当前已是最新版。' } });
    send({ method: 'item/completed', params: { threadId: 'thr-1', turnId, item: { id: 'msg-2', type: 'agentMessage', text: '## 补充结论\\n当前已是最新版。' } } });
    send({ method: 'item/started', params: { threadId: 'thr-1', turnId, item: { id: 'cmd-1', type: 'commandExecution', name: 'run_shell' } } });
    send({ method: 'item/started', params: { threadId: 'thr-1', turnId, item: { id: 'msg-3', type: 'agentMessage' } } });
    send({ method: 'item/agentMessage/delta', params: { threadId: 'thr-1', turnId, itemId: 'msg-3', delta: '**待核实**：无灰度 feed。' } });
    send({ method: 'item/completed', params: { threadId: 'thr-1', turnId, item: { id: 'msg-3', type: 'agentMessage', text: '**待核实**：无灰度 feed。' } } });
    send({ method: 'turn/completed', params: { threadId: 'thr-1', turnId, turn: { id: turnId, status: 'completed' } } });
  }
});
`,
    );
    chmodSync(fakeCodex, 0o755);

    const codex = createCodex(processes, join(dir, 'codex-profiles'), undefined, async () => fakeCodex);
    let codexArchiveCount = 0;
    const codexStreamed: string[] = [];
    const codexConn: Connection = {
      id: 'c-codex-prose-guard',
      version: 1,
      name: 'Fake Codex',
      kind: 'codex',
      profileId: '44444444-4444-4444-8444-444444444444',
      executable: fakeCodex,
      accountFingerprint: createHash('sha256').update('owner@example.com').digest('hex'),
      enabled: true,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
      identityEpoch: 1,
    };
    const codexOut = await codex.run({
      connection: codexConn,
      credentials: {},
      modelId: 'gpt-5.3-codex',
      messages: [{ role: 'user', content: 'Check updates' }],
      tools: [
        {
          name: 'open_settings_link',
          description: 'Open settings link',
          inputSchema: { type: 'object', properties: {} },
        },
      ],
      sessionMode: 'new_ephemeral',
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: (chunk) => codexStreamed.push(chunk),
      archiveInterimText: () => {
        codexArchiveCount += 1;
      },
      ask: async () => ({}),
      callTool: async () => ({ ok: true }),
    });
    assert.equal(
      codexArchiveCount,
      0,
      'Codex must preserve short lead-in across dynamicToolCall/contextCompaction item/started and open_settings_link',
    );
    const expectedCodexText = '更新入口如下： \n\n## 补充结论\n当前已是最新版。\n\n**待核实**：无灰度 feed。';
    assert.equal(codexOut.text, expectedCodexText, 'Codex finalizeText must preserve \\n\\n even after trailing space');
    assert.equal(codexStreamed.join(''), expectedCodexText, 'Codex live stream must match settled text byte-for-byte');

    // 3. Claude harness
    const fakeClaude = join(dir, 'fake-claude');
    writeFileSync(
      fakeClaude,
      `#!${process.execPath}
const { createInterface } = require('node:readline');
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'user') {
    const prompt = String(msg.message?.content ?? '');
    if (prompt.includes('CASE_DEFERRED_OPEN_SETTINGS')) {
      send({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm1' } } });
      send({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'text' } } });
      send({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '更新与关于页入口如下：' } } });
      send({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'tool_use', id: 'tu1', name: 'mcp__tidehand__tool_call' } } });
      send({ type: 'stream_event', event: { type: 'message_stop' } });
      send({
        type: 'assistant',
        message: {
          stop_reason: 'tool_use',
          content: [
            { type: 'text', text: '更新与关于页入口如下：' },
            { type: 'tool_use', id: 'tu1', name: 'mcp__tidehand__tool_call', input: { name: 'open_settings_link', arguments: { page: 'updates' } } },
          ],
        },
      });
      send({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm2' } } });
      send({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'text' } } });
      send({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '**待核实**：仅覆盖公开 tag。' } } });
      send({ type: 'stream_event', event: { type: 'message_stop' } });
      send({ type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: '**待核实**：仅覆盖公开 tag。' }] } });
      send({ type: 'result', subtype: 'success', is_error: false, result: '**待核实**：仅覆盖公开 tag。' });
    } else if (prompt.includes('CASE_DEFERRED_READ_FILE')) {
      send({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm1' } } });
      send({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'text' } } });
      send({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '先查配置文件。' } } });
      send({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'tool_use', id: 'tu1', name: 'mcp__tidehand__tool_call' } } });
      send({ type: 'stream_event', event: { type: 'message_stop' } });
      send({
        type: 'assistant',
        message: {
          stop_reason: 'tool_use',
          content: [
            { type: 'text', text: '先查配置文件。' },
            { type: 'tool_use', id: 'tu1', name: 'mcp__tidehand__tool_call', input: { name: 'read_file', arguments: { path: 'a.txt' } } },
          ],
        },
      });
      send({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm2' } } });
      send({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'text' } } });
      send({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '最终结论：配置正常。' } } });
      send({ type: 'stream_event', event: { type: 'message_stop' } });
      send({ type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: '最终结论：配置正常。' }] } });
      send({ type: 'result', subtype: 'success', is_error: false, result: '最终结论：配置正常。' });
    } else {
      send({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm1' } } });
      send({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'text' } } });
      send({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '## 完整结论\\n所有检查已通过。' } } });
      send({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'tool_use', id: 'tu1', name: 'Bash' } } });
      send({ type: 'stream_event', event: { type: 'message_stop' } });
      send({
        type: 'assistant',
        message: {
          stop_reason: 'tool_use',
          content: [
            { type: 'text', text: '## 完整结论\\n所有检查已通过。' },
            { type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'true' } },
          ],
        },
      });
      send({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm2' } } });
      send({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'text' } } });
      send({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '日志已落盘。' } } });
      send({ type: 'stream_event', event: { type: 'message_stop' } });
      send({ type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: '日志已落盘。' }] } });
      send({ type: 'result', subtype: 'success', is_error: false, result: '日志已落盘。' });
    }
  }
});
`,
    );
    chmodSync(fakeClaude, 0o755);

    const claude = createClaude(processes, join(dir, 'claude-profiles'));
    const claudeConn: Connection = {
      id: 'c-claude-prose-guard',
      version: 1,
      name: 'Fake Claude',
      kind: 'claude',
      authMode: 'api-key',
      profileId: '55555555-5555-4555-8555-555555555555',
      executable: fakeClaude,
      enabled: true,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
      identityEpoch: 1,
    };

    const runClaudeCase = async (prompt: string) => {
      let archiveCount = 0;
      const out = await claude.run({
        connection: claudeConn,
        credentials: { apiKey: 'sk-ant-test' },
        modelId: 'claude-sonnet-5',
        messages: [{ role: 'user', content: prompt }],
        tools: [],
        sessionMode: 'new_ephemeral',
        signal: new AbortController().signal,
        sent: () => {},
        accepted: () => {},
        delta: () => {},
        archiveInterimText: () => {
          archiveCount += 1;
        },
        callTool: async () => ({ ok: true }),
        ask: async () => ({ decision: 'deny' }),
      } as RuntimeInput);
      return { text: out.text, archiveCount };
    };

    const claudeA = await runClaudeCase('CASE_DEFERRED_OPEN_SETTINGS');
    assert.equal(
      claudeA.archiveCount,
      0,
      'deferred tool_call(open_settings_link) must not prematurely archive on partial block start',
    );
    assert.equal(claudeA.text, '更新与关于页入口如下：\n\n**待核实**：仅覆盖公开 tag。');

    const claudeB = await runClaudeCase('CASE_DEFERRED_READ_FILE');
    assert.equal(
      claudeB.archiveCount,
      1,
      'deferred tool_call(read_file) with brief chatter must still archive once full input arrives',
    );
    assert.equal(claudeB.text, '最终结论：配置正常。');

    const claudeC = await runClaudeCase('CASE_DELIVERY_PROSE_BASH');
    assert.equal(claudeC.archiveCount, 0, 'substantive delivery prose before Bash must be preserved');
    assert.equal(claudeC.text, '## 完整结论\n所有检查已通过。\n\n日志已落盘。');

    // 4. ACP translator
    let acpArchiveCount = 0;
    const translator = new AcpUpdateTranslator(
      {
        onAccepted: () => {},
        onDelta: () => {},
        onReasoningDelta: () => {},
        onToolCallStart: () => {
          acpArchiveCount += 1;
        },
        onUsage: () => {},
        onLoopDetected: () => {},
      },
      {
        bridge: {
          exposedNames: new Set(['tidehand_0', 'tidehand_12', 'tidehand_13']),
          exposedNameFor: (name: string) =>
            name === 'tool_call'
              ? 'tidehand_0'
              : name === 'open_settings_link'
                ? 'tidehand_12'
                : name === 'schedule_set_open_item'
                  ? 'tidehand_13'
                  : undefined,
        } as unknown as NonNullable<ConstructorParameters<typeof AcpUpdateTranslator>[1]>['bridge'],
      },
    );
    translator.handle({ sessionUpdate: 'agent_message_chunk', content: { text: '先查一下历史。' } });
    translator.handle({ sessionUpdate: 'tool_call', toolCallId: 'a1', name: 'read_file' });
    assert.equal(acpArchiveCount, 1, 'brief chatter before read_file archives');

    translator.handle({ sessionUpdate: 'agent_message_chunk', content: { text: '更新入口如下：' } });
    translator.handle({
      sessionUpdate: 'tool_call',
      toolCallId: 'a1b',
      name: 'call_mcp_tool',
      rawInput: {
        ServerName: 'tidehand',
        ToolName: 'tidehand_0',
        Arguments: { name: 'open_settings_link', arguments: { page: 'updates' } },
      },
    });
    assert.equal(
      acpArchiveCount,
      1,
      'ACP structured call_mcp_tool wrapping tidehand_0(open_settings_link) must unwrap nested Arguments and preserve lead-in prose',
    );
    translator.handle({ sessionUpdate: 'agent_message_chunk', content: { text: '## 筛选结论\n已完成复核。' } });
    translator.handle({ sessionUpdate: 'tool_call', toolCallId: 'a2', name: 'tidehand_12' });
    translator.handle({ sessionUpdate: 'tool_call', toolCallId: 'a3', name: 'tidehand_13' });
    translator.handle({ sessionUpdate: 'tool_call', toolCallId: 'a4', name: 'read_file' });
    translator.handle({ sessionUpdate: 'agent_message_chunk', content: { text: '**待核实**：无。' } });
    translator.finish();
    assert.equal(acpArchiveCount, 1, 'open_settings_link, schedule_set_open_item, and delivery prose must not archive');
    assert.equal(translator.accumulatedText, '更新入口如下：\n\n## 筛选结论\n已完成复核。\n\n**待核实**：无。');
  } finally {
    processes.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
