import assert from 'node:assert/strict';
import test from 'node:test';
import { formatInboxRunFailureMessage } from '@tidehand/i18n';

test('formatInboxRunFailureMessage localizes legacy-host failed_bot_turn and failed_flow_run items in EN and zh-CN', () => {
  const loopItem = {
    kind: 'failed_bot_turn',
    title: 'MODEL_TOOL_LOOP_DETECTED',
    summary: 'MODEL_TOOL_LOOP_DETECTED',
    entity: { kind: 'bot' },
    payload: {
      error: 'MODEL_TOOL_LOOP_DETECTED',
      errorDetail: {
        errRef: 'runtime/MODEL_TOOL_LOOP_DETECTED',
        toolLoop: { kind: 'contract', count: 3, toolName: 'http_request' },
      },
    },
  };
  const zhLoop = formatInboxRunFailureMessage(loopItem, 'zh-CN');
  assert.ok(zhLoop && !zhLoop.includes('MODEL_TOOL_LOOP_DETECTED') && !zhLoop.includes('http_request'));
  assert.match(zhLoop, /向「请求网络接口」传入无效参数/u);

  const enLoop = formatInboxRunFailureMessage(loopItem, 'en');
  assert.ok(enLoop && !enLoop.includes('MODEL_TOOL_LOOP_DETECTED') && !enLoop.includes('http_request'));
  assert.match(enLoop, /"HTTP request"/u);

  // Unknown raw toolName without explicit toolLabel falls back to unnamed contract copy (never leaks raw name).
  const unknownToolLoop = {
    ...loopItem,
    payload: {
      error: 'MODEL_TOOL_LOOP_DETECTED',
      errorDetail: {
        errRef: 'runtime/MODEL_TOOL_LOOP_DETECTED',
        toolLoop: { kind: 'contract', count: 3, toolName: 'custom_internal_tool_xyz' },
      },
    },
  };
  const zhUnknownLoop = formatInboxRunFailureMessage(unknownToolLoop, 'zh-CN');
  assert.ok(zhUnknownLoop && !zhUnknownLoop.includes('custom_internal_tool_xyz'));
  assert.match(zhUnknownLoop, /连续 3 次传入无效工具参数/u);

  const streamItem = {
    kind: 'failed_flow_run',
    title: 'Upstream stream interrupted before completion (43307 bytes forwarded): Stream idle timeout',
    summary: 'Upstream stream interrupted before completion (43307 bytes forwarded): Stream idle timeout',
    entity: { kind: 'flow' },
    payload: {
      error: 'MODEL_STREAM_INTERRUPTED',
      errorDetail: {
        protocolMessage: 'Upstream stream interrupted before completion (43307 bytes forwarded): Stream idle timeout',
      },
    },
  };
  const zhStream = formatInboxRunFailureMessage(streamItem, 'zh-CN');
  assert.ok(zhStream && !zhStream.includes('43307 bytes forwarded'));
  assert.match(zhStream, /流式响应中途中断/u);
});

test('formatInboxRunFailureMessage preserves group attribution (new and legacy hosts), bypasses guardrails, and falls back to switchOffer.reason', () => {
  // Explicit payload.botName on new host.
  const newHostGroup = {
    kind: 'failed_bot_turn',
    title: '阿斗爱阅读: MODEL_TOOL_LOOP_DETECTED',
    entity: { kind: 'group' },
    payload: {
      botName: '阿斗爱阅读',
      error: 'MODEL_TOOL_LOOP_DETECTED',
      errorDetail: { toolLoop: { kind: 'contract', count: 3 } },
    },
  };
  const zhGroup = formatInboxRunFailureMessage(newHostGroup, 'zh-CN');
  assert.ok(zhGroup?.startsWith('阿斗爱阅读: '));
  assert.match(zhGroup ?? '', /连续 3 次传入无效工具参数/u);

  // Legacy host group failure without payload.botName still preserves member name prefix.
  const legacyHostGroup = {
    kind: 'failed_bot_turn',
    title: '阿斗爱阅读: MODEL_TOOL_LOOP_DETECTED',
    summary: '阿斗爱阅读: MODEL_TOOL_LOOP_DETECTED',
    entity: { kind: 'group' },
    payload: {
      error: 'MODEL_TOOL_LOOP_DETECTED',
      errorDetail: { toolLoop: { kind: 'contract', count: 3 } },
    },
  };
  const zhLegacyGroup = formatInboxRunFailureMessage(legacyHostGroup, 'zh-CN');
  assert.ok(zhLegacyGroup?.startsWith('阿斗爱阅读: '));
  assert.match(zhLegacyGroup ?? '', /连续 3 次传入无效工具参数/u);

  // Guardrail items must return undefined so guardrail copy is never overwritten.
  assert.equal(
    formatInboxRunFailureMessage(
      {
        kind: 'failed_bot_turn',
        title: 'example.com requires sign-in',
        entity: { kind: 'bot' },
        payload: { error: 'EXECUTION_UNKNOWN', browserAuthRequired: { domain: 'example.com' } },
      },
      'zh-CN',
    ),
    undefined,
  );
  assert.equal(
    formatInboxRunFailureMessage(
      {
        kind: 'failed_bot_turn',
        title: 'Blocked unattended action',
        entity: { kind: 'bot' },
        payload: { error: 'EXECUTION_UNKNOWN', unattendedBlocked: { toolName: 'run_shell' } },
      },
      'zh-CN',
    ),
    undefined,
  );

  // switch_offer falls back to switchOffer.reason when payload.error is absent or non-enum text.
  const switchOfferItem = {
    kind: 'switch_offer',
    title: 'Switch to DeepSeek',
    summary: 'MODEL_TOOL_LOOP_DETECTED',
    entity: { kind: 'bot' },
    payload: {
      error: 'Raw text error',
      switchOffer: { reason: 'MODEL_TOOL_LOOP_DETECTED' },
      errorDetail: { toolLoop: { kind: 'contract', count: 3 } },
    },
  };
  const zhSwitch = formatInboxRunFailureMessage(switchOfferItem, 'zh-CN');
  assert.ok(zhSwitch && !zhSwitch.includes('MODEL_TOOL_LOOP_DETECTED'));
  assert.match(zhSwitch, /连续 3 次传入无效工具参数/u);

  // Wrapped EXECUTION_UNKNOWN with deterministic toolLoop root cause renders both cause & verification warning.
  const wrappedUnknownItem = {
    kind: 'failed_bot_turn',
    title: 'EXECUTION_UNKNOWN',
    summary: 'EXECUTION_UNKNOWN',
    entity: { kind: 'bot' },
    payload: {
      error: 'EXECUTION_UNKNOWN',
      errorDetail: {
        errRef: 'runtime/EXECUTION_UNKNOWN',
        reason: 'MODEL_TOOL_LOOP_DETECTED',
        toolLoop: {
          kind: 'contract',
          count: 3,
          toolName: 'mcp_6e842e3215eb1f4ffcbd8767444ff85a',
          toolLabel: 'Notion · notion-create-file-upload',
        },
      },
    },
  };
  const zhWrapped = formatInboxRunFailureMessage(wrappedUnknownItem, 'zh-CN');
  assert.ok(zhWrapped);
  assert.ok(zhWrapped.includes('Notion · notion-create-file-upload'));
  assert.match(zhWrapped, /重试前请先核对/u);
  const enWrapped = formatInboxRunFailureMessage(wrappedUnknownItem, 'en');
  assert.ok(enWrapped);
  assert.ok(enWrapped.includes('Notion · notion-create-file-upload'));
  assert.match(enWrapped, /verify before retrying/i);
});
