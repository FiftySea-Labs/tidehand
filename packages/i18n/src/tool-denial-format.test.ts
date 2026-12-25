import assert from 'node:assert/strict';
import test from 'node:test';
import { TOOL_DENIAL_CODES } from '../../../src/shared/host-primitives';
import { formatHostError, formatToolDenialSummary } from './error-mapper';

test('formatHostError maps every ToolDenialCode to actionable bilingual copy', () => {
  for (const code of TOOL_DENIAL_CODES) {
    const zh = formatHostError('MODEL_TOOL_DENIED', 'zh-CN', {
      reason: 'ACP_PERMISSION_REJECTED',
      toolDenial: { code, toolName: 'run_command' },
    });
    const en = formatHostError('MODEL_TOOL_DENIED', 'en', {
      reason: 'ACP_PERMISSION_REJECTED',
      toolDenial: { code, toolName: 'run_command' },
    });
    assert.equal(zh.code, 'MODEL_TOOL_DENIED');
    assert.equal(en.code, 'MODEL_TOOL_DENIED');
    assert.ok(zh.message.length > 8, `zh-CN message missing for ${code}`);
    assert.ok(en.message.length > 8, `en message missing for ${code}`);
  }

  const dataRootZh = formatHostError('MODEL_TOOL_DENIED', 'zh-CN', {
    toolDenial: { code: 'data_root_protected', toolName: 'run_command' },
  });
  assert.match(dataRootZh.message, /受保护的内部应用数据/);

  const shellOffZh = formatHostError('MODEL_TOOL_DENIED', 'zh-CN', {
    toolDenial: { code: 'shell_disabled', toolName: 'run_command' },
  });
  assert.match(shellOffZh.message, /受控 Shell 命令/);

  const planModeEn = formatHostError('MODEL_TOOL_DENIED', 'en', {
    toolDenial: { code: 'plan_mode_readonly', toolName: 'run_command' },
  });
  assert.match(planModeEn.message, /Plan Mode/);
});

test('formatHostError falls back to parsing legacy ACP_PERMISSION_REJECTED protocolMessage', () => {
  const fromLegacyDataRoot = formatHostError('MODEL_TOOL_DENIED', 'zh-CN', {
    reason: 'ACP_PERMISSION_REJECTED',
    protocolMessage: 'ACP_PERMISSION_REJECTED: run_command (data_root_protected)',
  });
  assert.match(fromLegacyDataRoot.message, /受保护的内部应用数据/);

  const fromLegacyPolicy = formatHostError('MODEL_TOOL_DENIED', 'en', {
    reason: 'ACP_PERMISSION_REJECTED',
    protocolMessage: 'ACP_PERMISSION_REJECTED: run_command (policy_denied)',
  });
  assert.match(fromLegacyPolicy.message, /security or permission policy/i);
});

test('formatToolDenialSummary formats single and repeated denials cleanly', () => {
  assert.equal(
    formatToolDenialSummary({ code: 'data_root_protected', toolName: 'run_command' }),
    'run_command (data_root_protected)',
  );
  assert.equal(
    formatToolDenialSummary({ code: 'shell_disabled', toolName: 'run_command', count: 3 }),
    'run_command (shell_disabled) ×3',
  );
  assert.equal(formatToolDenialSummary({ code: 'plan_mode_readonly' }), 'plan_mode_readonly');
  assert.equal(formatToolDenialSummary(undefined), undefined);
});
