import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { formatHostError, formatInboxRunFailureMessage, formatToolLoopSummary } from '@tidehand/i18n';
import { HostError, type Data, type Execution, type Item, type Run, type RunStep } from '../../shared/host';
import { buildRunErrorDetail } from '../runtime/run-error-detail';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import {
  buildChildResultUnknownDetails,
  extractLastFailedStepSummary,
  formatChildRunFailureForWakeup,
} from './delegation-error-format';
import { createDomains } from './index';
import { TOOL_CALL_NAME } from './tool-registry';

function makeFakeExecution(
  run: Run,
  prepared: Awaited<ReturnType<ReturnType<typeof createDomains>['prepare']>>,
): Execution {
  return {
    run,
    prepared,
    signal: new AbortController().signal,
    attempt: () => `att-${run.id}`,
    phase: () => {},
    delta: () => {},
    callTool: () => Promise.resolve(undefined),
    ask: async () => ({ decision: 'allow' }),
  };
}

test('AC-1: buildRunErrorDetail resolves human-readable toolLabel from run steps onto toolLoop', () => {
  const steps: RunStep[] = [
    {
      id: 'step-1',
      kind: 'tool',
      name: 'run_shell',
      label: 'run_shell',
      status: 'confirmed',
      startedAt: 1,
    },
    {
      id: 'step-2',
      kind: 'tool',
      name: 'mcp_6e842e3215eb1f4ffcbd8767444ff85a',
      label: 'Notion · notion-create-file-upload',
      status: 'failed',
      startedAt: 2,
      error: 'MCP_INVALID_TOOL_INPUT',
      errorDetail: 'filename: Missing required property "filename"',
    },
  ];
  const err = new HostError('EXECUTION_UNKNOWN', {
    code: 'MODEL_TOOL_LOOP_DETECTED',
    toolLoop: {
      kind: 'contract',
      count: 3,
      toolName: 'mcp_6e842e3215eb1f4ffcbd8767444ff85a',
    },
  });

  const detail = buildRunErrorDetail(err, 'EXECUTION_UNKNOWN', { errRef: 'runtime/EXECUTION_UNKNOWN' }, { steps });
  assert.equal(detail.reason, 'MODEL_TOOL_LOOP_DETECTED');
  assert.equal(detail.toolLoop?.kind, 'contract');
  assert.equal(detail.toolLoop?.count, 3);
  assert.equal(detail.toolLoop?.toolName, 'mcp_6e842e3215eb1f4ffcbd8767444ff85a');
  assert.equal(detail.toolLoop?.toolLabel, 'Notion · notion-create-file-upload');
  assert.equal(formatToolLoopSummary(detail.toolLoop), 'contract ×3 · Notion · notion-create-file-upload');

  // Built-in tools (e.g. create_bot across multiple distinct BOT names) must NOT latch onto
  // the last step's instance-specific label (`Create BOT: 瓦里斯`); instead formatHostError
  // resolves the localized tool-level label (`创建助手` / `Create BOT`).
  const botSteps: RunStep[] = [
    {
      id: 'b1',
      kind: 'tool',
      name: 'create_bot',
      label: 'Create BOT: 程序猿',
      status: 'failed',
      startedAt: 1,
      endedAt: 2,
    },
    {
      id: 'b2',
      kind: 'tool',
      name: 'create_bot',
      label: 'Create BOT: 运维狮',
      status: 'failed',
      startedAt: 3,
      endedAt: 4,
    },
    {
      id: 'b3',
      kind: 'tool',
      name: 'create_bot',
      label: 'Create BOT: 瓦里斯',
      status: 'failed',
      startedAt: 5,
      endedAt: 6,
    },
  ];
  const builtinErr = new HostError('EXECUTION_UNKNOWN', {
    code: 'MODEL_TOOL_LOOP_DETECTED',
    toolLoop: { kind: 'contract', count: 3, toolName: 'create_bot' },
  });
  const builtinDetail = buildRunErrorDetail(
    builtinErr,
    'EXECUTION_UNKNOWN',
    { errRef: 'runtime/EXECUTION_UNKNOWN' },
    { steps: botSteps },
  );
  assert.equal(builtinDetail.toolLoop?.toolName, 'create_bot');
  assert.equal(builtinDetail.toolLoop?.toolLabel, undefined);
  assert.equal(formatToolLoopSummary(builtinDetail.toolLoop), 'contract ×3 · create_bot');
  const builtinZh = formatHostError('EXECUTION_UNKNOWN', 'zh-CN', builtinDetail);
  const builtinEn = formatHostError('EXECUTION_UNKNOWN', 'en', builtinDetail);
  assert.match(builtinZh.message, /向「创建助手」传入无效参数/);
  assert.ok(!builtinZh.message.includes('瓦里斯'));
  assert.match(builtinEn.message, /"Create BOT"/);
  assert.ok(!builtinEn.message.includes('瓦里斯'));

  // Direct MODEL_TOOL_LOOP_DETECTED localizes built-in tools (including newly added entries like
  // session_manage) and formats `mcp__<server>__<tool>` cleanly while keeping unknown raw names unnamed.
  const directCreateBotZh = formatHostError('MODEL_TOOL_LOOP_DETECTED', 'zh-CN', {
    toolLoop: { kind: 'contract', count: 3, toolName: 'create_bot' },
  });
  assert.match(directCreateBotZh.message, /向「创建助手」传入无效参数/);
  const directSessionManageEn = formatHostError('MODEL_TOOL_LOOP_DETECTED', 'en', {
    toolLoop: { kind: 'contract', count: 3, toolName: 'session_manage' },
  });
  assert.match(directSessionManageEn.message, /"Manage conversation"/);
  const directMcpPrefixed = formatHostError('MODEL_TOOL_LOOP_DETECTED', 'zh-CN', {
    toolLoop: { kind: 'contract', count: 3, toolName: 'mcp__notion__create_file_upload' },
  });
  assert.match(directMcpPrefixed.message, /Notion · create file upload/i);
  const directUnknownRaw = formatHostError('MODEL_TOOL_LOOP_DETECTED', 'zh-CN', {
    toolLoop: { kind: 'contract', count: 3, toolName: 'unknown_raw_tool_name' },
  });
  assert.ok(!directUnknownRaw.message.includes('unknown_raw_tool_name'));
  assert.match(directUnknownRaw.message, /连续 3 次传入无效工具参数/);

  // `mcp__<server>__<tool>` also resolves `step.label` when steps are present.
  const mcpPrefixedSteps: RunStep[] = [
    {
      id: 'm1',
      kind: 'tool',
      name: 'mcp__notion__create_file_upload',
      label: 'Notion · create_file_upload',
      status: 'failed',
      startedAt: 1,
      endedAt: 2,
    },
  ];
  const mcpPrefixedDetail = buildRunErrorDetail(
    new HostError('EXECUTION_UNKNOWN', {
      code: 'MODEL_TOOL_LOOP_DETECTED',
      toolLoop: { kind: 'contract', count: 3, toolName: 'mcp__notion__create_file_upload' },
    }),
    'EXECUTION_UNKNOWN',
    { errRef: 'runtime/EXECUTION_UNKNOWN' },
    { steps: mcpPrefixedSteps },
  );
  assert.equal(mcpPrefixedDetail.toolLoop?.toolLabel, 'Notion · create_file_upload');
});

test('AC-2: formatHostError preserves wrapped deterministic cutoff root causes alongside verification warnings', () => {
  // 1. Plain EXECUTION_UNKNOWN without cutoff metadata stays unchanged.
  const genericEn = formatHostError('EXECUTION_UNKNOWN', 'en');
  const genericZh = formatHostError('EXECUTION_UNKNOWN', 'zh-CN');
  assert.match(genericEn.message, /could not be verified/i);
  assert.match(genericZh.message, /未能确认执行结果/);

  // 2. Wrapped contract loop with resolved toolLabel names both tool and verification warning.
  const namedDetail = {
    errRef: 'runtime/EXECUTION_UNKNOWN',
    reason: 'MODEL_TOOL_LOOP_DETECTED',
    toolLoop: {
      kind: 'contract' as const,
      count: 3,
      toolName: 'mcp_6e842e3215eb1f4ffcbd8767444ff85a',
      toolLabel: 'Notion · notion-create-file-upload',
    },
  };
  const namedEn = formatHostError('EXECUTION_UNKNOWN', 'en', namedDetail);
  const namedZh = formatHostError('EXECUTION_UNKNOWN', 'zh-CN', namedDetail);
  assert.match(namedEn.message, /Notion · notion-create-file-upload/);
  assert.match(namedEn.message, /3 times/);
  assert.match(namedEn.message, /verify before retrying/i);
  assert.match(namedZh.message, /Notion · notion-create-file-upload/);
  assert.match(namedZh.message, /连续 3 次/);
  assert.match(namedZh.message, /重试前请先核对/);

  // 3. Wrapped contract loop with only opaque mcp_<hash> never leaks hash into headline.
  const opaqueDetail = {
    errRef: 'runtime/EXECUTION_UNKNOWN',
    reason: 'MODEL_TOOL_LOOP_DETECTED',
    toolLoop: {
      kind: 'contract' as const,
      count: 3,
      toolName: 'mcp_6e842e3215eb1f4ffcbd8767444ff85a',
    },
  };
  const opaqueEn = formatHostError('EXECUTION_UNKNOWN', 'en', opaqueDetail);
  const opaqueZh = formatHostError('EXECUTION_UNKNOWN', 'zh-CN', opaqueDetail);
  assert.ok(!opaqueEn.message.includes('mcp_6e842e32'));
  assert.ok(!opaqueZh.message.includes('mcp_6e842e32'));
  assert.match(opaqueEn.message, /repeated invalid tool arguments/i);
  assert.match(opaqueZh.message, /连续 3 次传入无效工具参数/);

  // 4. Wrapped protocol timeout & stall timeout preserve cause + verification warning.
  const protoZh = formatHostError('EXECUTION_UNKNOWN', 'zh-CN', {
    reason: 'MODEL_PROTOCOL_TIMEOUT (idle 120s)',
  });
  assert.match(protoZh.message, /超时/);
  assert.match(protoZh.message, /核对/);
  const stallEn = formatHostError('EXECUTION_UNKNOWN', 'en', {
    reason: 'MODEL_TURN_STALL_TIMEOUT',
  });
  assert.match(stallEn.message, /inactivity/i);
  assert.match(stallEn.message, /verify before retrying/i);

  // 5. Direct MODEL_TOOL_LOOP_DETECTED uses named copy when explicit toolLabel is present,
  //    and preserves unnamed copy when only raw toolName is present.
  const directNamed = formatHostError('MODEL_TOOL_LOOP_DETECTED', 'zh-CN', {
    toolLoop: { kind: 'contract', count: 3, toolName: 'mcp_abc', toolLabel: 'Notion · notion-create-file-upload' },
  });
  assert.match(directNamed.message, /Notion · notion-create-file-upload/);
  const directLegacy = formatHostError('MODEL_TOOL_LOOP_DETECTED', 'zh-CN', {
    toolLoop: { kind: 'contract', count: 3, toolName: 'http_request' },
  });
  assert.ok(!directLegacy.message.includes('http_request'));

  // 6. Unified Inbox shared formatter inherits the wrapped root-cause copy automatically.
  const inboxMsg = formatInboxRunFailureMessage(
    {
      kind: 'failed_bot_turn',
      payload: {
        error: 'EXECUTION_UNKNOWN',
        errorDetail: namedDetail,
      },
    },
    'zh-CN',
  );
  assert.ok(inboxMsg?.includes('Notion · notion-create-file-upload'));
  assert.ok(inboxMsg?.includes('重试前请先核对'));
});

test('AC-3 & AC-4: async bot task settlement, wakeup, get_bot_task, and botTasks.list propagate errorDetail & lastFailedStep cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-delegation-err-'));
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir });

  try {
    const parentBot = domains.handlers['bots.save']!({
      name: 'Adou Coordinator',
      role: 'Coordinates specialist bots.',
      permissionPolicy: 'trusted',
    }) as Item & { id: string };
    const childBot = domains.handlers['bots.save']!({
      name: 'Minecraft Helper',
      role: 'Runs backups and Notion uploads.',
      permissionPolicy: 'trusted',
    }) as Item & { id: string };

    const parentSess = domains.handlers['conversations.create']!({
      botId: parentBot.id,
      title: 'Backup Ops',
      visibility: 'private',
    }) as Item & { id: string };

    const parentRun = runtime.runs.start({
      requestId: 'req-parent-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: parentBot.id },
      target: { sessionId: parentSess.id },
      input: { text: 'Run backup and upload to Notion' },
    });
    const parentPrepared = await domains.prepare(parentRun);
    const parentExec = makeFakeExecution(parentRun, parentPrepared);

    const started = (await domains.callTool(parentExec, 'att-p1', 'tc-start-1', TOOL_CALL_NAME, {
      name: 'start_bot_task',
      arguments: { botId: childBot.id, request: 'Back up world and upload to Notion' },
    })) as { taskId: string; childRunId: string };

    const childRun = runtime.runs.get(started.childRunId)!;
    const childPrepared = await domains.prepare(childRun);
    const errorDetail = {
      errRef: 'runtime/EXECUTION_UNKNOWN',
      reason: 'MODEL_TOOL_LOOP_DETECTED',
      toolLoop: {
        kind: 'contract' as const,
        count: 3,
        toolName: 'mcp_6e842e3215eb1f4ffcbd8767444ff85a',
        toolLabel: 'Notion · notion-create-file-upload',
      },
    };
    const childSteps: RunStep[] = [
      {
        id: 'step-backup',
        kind: 'tool',
        name: 'run_shell',
        label: 'run_shell',
        status: 'confirmed',
        startedAt: 1,
      },
      {
        id: 'step-upload',
        kind: 'tool',
        name: 'mcp_6e842e3215eb1f4ffcbd8767444ff85a',
        label: 'Notion · notion-create-file-upload',
        status: 'failed',
        startedAt: 2,
        error: 'MCP_INVALID_TOOL_INPUT',
        errorDetail: 'filename: Missing required property "filename" (token sk-1234567890abcdef1234567890)',
      },
    ];
    const settledChild: Run = {
      ...childRun,
      status: 'interrupted',
      error: 'EXECUTION_UNKNOWN',
      errorDetail,
      needsVerification: true,
      steps: childSteps,
      endedAt: Date.now(),
    };
    store.put('runs', settledChild);

    // Settle through domains.settle which invokes botTasks.settleRun.
    domains.settle(settledChild, childPrepared);

    // 1. Persisted async_bot_tasks row preserves errorDetail and needsVerification.
    const storedTask = store.get<Item>('async_bot_tasks', started.taskId)!;
    assert.equal(storedTask.error, 'EXECUTION_UNKNOWN');
    assert.equal(storedTask.needsVerification, true);
    assert.deepEqual(storedTask.errorDetail, errorDetail);

    // 2. Parent conversation receives delegation_result card with structured errorDetail
    //    and a human-readable system message text (never bare EXECUTION_UNKNOWN).
    const parentMessages = store
      .list<Item>('messages')
      .filter((m) => m.botId === parentBot.id && m.sessionId === parentSess.id);
    const cardMsg = parentMessages.find((m) => m.kind === 'delegation_result');
    assert.ok(cardMsg, 'expected delegation_result system message in parent session');
    const delegation = cardMsg.delegation as Data;
    assert.equal(delegation.error, 'EXECUTION_UNKNOWN');
    assert.equal(delegation.needsVerification, true);
    assert.deepEqual(delegation.errorDetail, errorDetail);
    assert.match(String(cardMsg.text), /Notion · notion-create-file-upload/);
    assert.match(String(cardMsg.text), /MODEL_TOOL_LOOP_DETECTED/);

    // 3. Parent wakeup run carries root cause, tool loop summary, redacted last failed step, and verification warning.
    const wakeupRunId = String(storedTask.wakeupRunId ?? '');
    assert.ok(wakeupRunId, 'expected parent wakeup run to be created');
    const wakeupRun = runtime.runs.get(wakeupRunId)!;
    const wakeupText = String(wakeupRun.request.input?.instruction ?? '');
    assert.match(wakeupText, /Error: EXECUTION_UNKNOWN/);
    assert.match(wakeupText, /Underlying reason: MODEL_TOOL_LOOP_DETECTED/);
    assert.match(wakeupText, /Tool loop: contract ×3 · Notion · notion-create-file-upload/);
    assert.match(wakeupText, /Last failed step: Notion · notion-create-file-upload — MCP_INVALID_TOOL_INPUT/);
    assert.match(wakeupText, /Side-effect warning:/);
    assert.ok(!wakeupText.includes('sk-1234567890abcdef1234567890'), 'secret token must be redacted in wakeup text');

    // 4. get_bot_task (single) returns errorDetail, errorSummary, needsVerification, and redacted lastFailedStep.
    const singleTaskRes = (await domains.callTool(parentExec, 'att-p2', 'tc-get-1', TOOL_CALL_NAME, {
      name: 'get_bot_task',
      arguments: { taskId: started.taskId },
    })) as { task: Data };
    assert.equal(singleTaskRes.task.error, 'EXECUTION_UNKNOWN');
    assert.equal(singleTaskRes.task.needsVerification, true);
    assert.deepEqual(singleTaskRes.task.errorDetail, errorDetail);
    assert.match(String(singleTaskRes.task.errorSummary), /Notion · notion-create-file-upload/);
    const lastStep = singleTaskRes.task.lastFailedStep as Data;
    assert.equal(lastStep.label, 'Notion · notion-create-file-upload');
    assert.equal(lastStep.error, 'MCP_INVALID_TOOL_INPUT');
    assert.ok(!String(lastStep.errorDetail ?? '').includes('sk-1234567890abcdef1234567890'));

    // 5. get_bot_task (list) & botTasks.list RPC also expose errorDetail and needsVerification.
    const listTaskRes = (await domains.callTool(parentExec, 'att-p3', 'tc-list-1', TOOL_CALL_NAME, {
      name: 'get_bot_task',
      arguments: { limit: 5 },
    })) as { tasks: Array<Data> };
    assert.deepEqual(listTaskRes.tasks[0]?.errorDetail, errorDetail);
    assert.equal(listTaskRes.tasks[0]?.needsVerification, true);

    const rpcList = domains.handlers['botTasks.list']!({
      botId: parentBot.id,
      sessionId: parentSess.id,
      includeTerminal: true,
    }) as Array<Data>;
    assert.deepEqual(rpcList[0]?.errorDetail, errorDetail);
    assert.equal(rpcList[0]?.needsVerification, true);

    // 6. Synchronous CHILD_RESULT_UNKNOWN helper preserves sanitized child diagnostics.
    const syncDetails = buildChildResultUnknownDetails(settledChild);
    assert.equal(syncDetails.childRunId, settledChild.id);
    assert.equal(syncDetails.needsVerification, true);
    assert.equal(syncDetails.childError, 'EXECUTION_UNKNOWN');
    assert.equal(syncDetails.reason, 'MODEL_TOOL_LOOP_DETECTED');
    assert.deepEqual(syncDetails.toolLoop, errorDetail.toolLoop);
    assert.ok(extractLastFailedStepSummary(settledChild));
    assert.match(formatChildRunFailureForWakeup(settledChild), /MODEL_TOOL_LOOP_DETECTED/);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
