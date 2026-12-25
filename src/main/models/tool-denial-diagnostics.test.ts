import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type PreparedRun, type Run } from '../../shared/host';
import { formatChildRunFailureForWakeup, formatDelegationSystemErrorSummary } from '../domains/delegation-error-format';
import { buildRunErrorDetail } from '../runtime/run-error-detail';
import { createAcpPermissionGate } from './acp/permission-gate';
import { evaluateNativeToolDecision, resolveExecutionProfile, type ToolExecutionProfile } from './execution-profile';

function makeRun(overrides?: Partial<Run['request']>): Run {
  return {
    id: 'run-denial-1',
    version: 1,
    status: 'running',
    lastSeq: 0,
    text: '',
    createdAt: 1,
    request: {
      requestId: 'req-denial-1',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
      trigger: 'bot_message',
      ...overrides,
    },
  };
}

function makePrepared(metadata: Record<string, unknown>): PreparedRun {
  return {
    messages: [],
    tools: [],
    sessionMode: 'new_owned',
    metadata,
  };
}

test('evaluateNativeToolDecision emits structured, sanitized denialCode across all policy denial branches', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tidehand-denial-codes-'));
  const dataRoot = join(root, 'app-data');
  const workspacePath = join(dataRoot, 'bots', 'bot-1');
  const skillDir = join(dataRoot, 'skills', 'printer-skill');
  const immutableDir = join(workspacePath, 'sources');
  await mkdir(workspacePath, { recursive: true });
  await mkdir(skillDir, { recursive: true });
  await mkdir(immutableDir, { recursive: true });
  await writeFile(join(immutableDir, 'doc.md'), 'readonly', 'utf8');

  try {
    const baseProfile: ToolExecutionProfile = {
      mode: 'native_owner',
      nonOwner: false,
      allowNativeFileTools: true,
      allowNativeFileWrites: true,
      allowNativeShell: true,
      allowNativeWeb: true,
      workspacePath,
      permissionPolicy: 'workspace_auto',
      planMode: false,
      denySensitivePaths: true,
      requireHostApprovalForExternalWrite: true,
      failClosedOnApproval: false,
      computerUseEnabled: false,
      dataRoot,
      projectProtections: [{ rootPath: workspacePath, immutableDirs: ['sources'] }],
    };

    // 1. Shell command touching managed skills under dataRoot (non-trusted workspace_auto mode).
    const dataRootShell = evaluateNativeToolDecision({
      profile: baseProfile,
      toolName: 'run_command',
      isWrite: false,
      isShell: true,
      input: { command: `ls -la "${skillDir}"` },
      command: `ls -la "${skillDir}"`,
      dataRoot,
    });
    assert.equal(dataRootShell.action, 'deny');
    assert.equal(dataRootShell.denialCode, 'data_root_protected');

    // 2. Shell command touching sensitive credentials:
    // Owner interactive workspace_auto -> prompt-each-time (high risk, no sessionScopeKey);
    // Unattended / fail-closed -> hard deny with sensitive_path_protected.
    const interactiveSensitiveShell = evaluateNativeToolDecision({
      profile: baseProfile,
      toolName: 'run_command',
      isWrite: false,
      isShell: true,
      input: { command: 'cat ~/.ssh/id_rsa' },
      command: 'cat ~/.ssh/id_rsa',
      dataRoot,
    });
    assert.equal(interactiveSensitiveShell.action, 'ask');
    assert.equal(interactiveSensitiveShell.riskLevel, 'high');
    assert.equal(interactiveSensitiveShell.sessionScopeKey, undefined);

    const unattendedSensitiveShell = evaluateNativeToolDecision({
      profile: { ...baseProfile, failClosedOnApproval: true },
      toolName: 'run_command',
      isWrite: false,
      isShell: true,
      input: { command: 'cat ~/.ssh/id_rsa' },
      command: 'cat ~/.ssh/id_rsa',
      dataRoot,
    });
    assert.equal(unattendedSensitiveShell.action, 'deny');
    assert.equal(unattendedSensitiveShell.denialCode, 'sensitive_path_protected');

    // 3. Keychain & runtime token shell commands.
    const keychainShell = evaluateNativeToolDecision({
      profile: baseProfile,
      toolName: 'run_command',
      isWrite: false,
      isShell: true,
      input: { command: 'security find-generic-password -s foo' },
      command: 'security find-generic-password -s foo',
      dataRoot,
    });
    assert.equal(keychainShell.action, 'deny');
    assert.equal(keychainShell.denialCode, 'keychain_protected');

    const tokenShell = evaluateNativeToolDecision({
      profile: baseProfile,
      toolName: 'run_command',
      isWrite: false,
      isShell: true,
      input: { command: 'cat /tmp/antigravity-oauth-token' },
      command: 'cat /tmp/antigravity-oauth-token',
      dataRoot,
    });
    assert.equal(tokenShell.action, 'deny');
    assert.equal(tokenShell.denialCode, 'runtime_token_protected');

    // 4. Shell disabled vs background ask approval policy.
    const shellOffProfile = resolveExecutionProfile({
      run: makeRun(),
      prepared: makePrepared({ workspacePath, dataRoot, allowShell: false, permissionPolicy: 'workspace_auto' }),
      nonOwner: false,
    });
    const shellOff = evaluateNativeToolDecision({
      profile: shellOffProfile,
      toolName: 'run_command',
      isWrite: false,
      isShell: true,
      input: { command: 'echo hi' },
      command: 'echo hi',
    });
    assert.equal(shellOff.action, 'deny');
    assert.equal(shellOff.denialCode, 'shell_disabled');

    const backgroundAskProfile = resolveExecutionProfile({
      run: makeRun({ trigger: 'schedule' }),
      prepared: makePrepared({ workspacePath, dataRoot, allowShell: true, permissionPolicy: 'ask' }),
      nonOwner: false,
    });
    const bgAskShell = evaluateNativeToolDecision({
      profile: backgroundAskProfile,
      toolName: 'run_command',
      isWrite: false,
      isShell: true,
      input: { command: 'echo hi' },
      command: 'echo hi',
    });
    assert.equal(bgAskShell.action, 'deny');
    assert.equal(bgAskShell.denialCode, 'approval_unavailable');

    // 5. Plan Mode read-only.
    const planDenied = evaluateNativeToolDecision({
      profile: { ...baseProfile, planMode: true },
      toolName: 'run_command',
      isWrite: false,
      isShell: true,
      input: { command: 'ls' },
      command: 'ls',
    });
    assert.equal(planDenied.action, 'deny');
    assert.equal(planDenied.denialCode, 'plan_mode_readonly');

    // 6. Strict mode vs workspace unbound.
    const unboundProfile = resolveExecutionProfile({
      run: makeRun(),
      prepared: makePrepared({ allowShell: true, permissionPolicy: 'workspace_auto' }),
      nonOwner: false,
    });
    const unboundDenied = evaluateNativeToolDecision({
      profile: unboundProfile,
      toolName: 'run_command',
      isWrite: false,
      isShell: true,
      input: { command: 'ls' },
      command: 'ls',
    });
    assert.equal(unboundDenied.action, 'deny');
    assert.equal(unboundDenied.denialCode, 'workspace_unbound');

    const nonOwnerProfile = resolveExecutionProfile({
      run: makeRun(),
      prepared: makePrepared({ workspacePath, dataRoot, allowShell: true }),
      nonOwner: true,
    });
    const strictDenied = evaluateNativeToolDecision({
      profile: nonOwnerProfile,
      toolName: 'run_command',
      isWrite: false,
      isShell: true,
      input: { command: 'ls' },
      command: 'ls',
    });
    assert.equal(strictDenied.action, 'deny');
    assert.equal(strictDenied.denialCode, 'strict_mode_disabled');

    // 7. Flow workspace write disabled.
    const writeDisabled = evaluateNativeToolDecision({
      profile: { ...baseProfile, allowNativeFileWrites: false },
      toolName: 'write_file',
      isWrite: true,
      isShell: false,
      input: { path: join(workspacePath, 'out.txt') },
    });
    assert.equal(writeDisabled.action, 'deny');
    assert.equal(writeDisabled.denialCode, 'workspace_write_disabled');

    // 8. Computer Use disabled & macOS headless Chrome blocked.
    const computerUseDenied = evaluateNativeToolDecision({
      profile: baseProfile,
      toolName: 'run_command',
      isWrite: false,
      isShell: true,
      input: { command: `osascript -e 'tell application "System Events" to keystroke "a"'` },
      command: `osascript -e 'tell application "System Events" to keystroke "a"'`,
    });
    assert.equal(computerUseDenied.action, 'deny');
    assert.equal(computerUseDenied.denialCode, 'computer_use_disabled');

    const headlessChromeDenied = evaluateNativeToolDecision({
      profile: baseProfile,
      toolName: 'run_command',
      isWrite: false,
      isShell: true,
      input: {
        command: `"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless --dump-dom https://example.com`,
      },
      command: `"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless --dump-dom https://example.com`,
      platform: 'darwin',
    });
    assert.equal(headlessChromeDenied.action, 'deny');
    assert.equal(headlessChromeDenied.denialCode, 'headless_chrome_blocked');

    // 9. Project metadata (.tidehand) and immutable source directory protection.
    const metaDenied = evaluateNativeToolDecision({
      profile: baseProfile,
      toolName: 'write_file',
      isWrite: true,
      isShell: false,
      input: { path: join(workspacePath, '.tidehand', 'project.json') },
    });
    assert.equal(metaDenied.action, 'deny');
    assert.equal(metaDenied.denialCode, 'project_metadata_protected');

    const immutableDenied = evaluateNativeToolDecision({
      profile: baseProfile,
      toolName: 'write_file',
      isWrite: true,
      isShell: false,
      input: { path: join(immutableDir, 'doc.md') },
    });
    assert.equal(immutableDenied.action, 'deny');
    assert.equal(immutableDenied.denialCode, 'immutable_dir_protected');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('createAcpPermissionGate records specific denialCode instead of generic policy_denied or path_guard_denied', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tidehand-acp-gate-denial-'));
  const dataRoot = join(root, 'app-data');
  const workspacePath = join(dataRoot, 'bots', 'bot-1');
  const skillDir = join(dataRoot, 'skills', 'bambu-printer');
  const readonlyDir = join(root, 'readonly-ref');
  const outsideDir = join(root, 'outside');
  const runtimePrivateDir = join(root, 'runtime-private');
  await mkdir(workspacePath, { recursive: true });
  await mkdir(skillDir, { recursive: true });
  await mkdir(readonlyDir, { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  await mkdir(runtimePrivateDir, { recursive: true });
  await writeFile(join(outsideDir, 'notes.txt'), 'hello', 'utf8');
  await writeFile(join(readonlyDir, 'spec.md'), 'ro', 'utf8');
  await writeFile(join(runtimePrivateDir, 'secret.txt'), 'private', 'utf8');

  try {
    const profile: ToolExecutionProfile = {
      mode: 'native_owner',
      nonOwner: false,
      allowNativeFileTools: true,
      allowNativeFileWrites: true,
      allowNativeShell: true,
      allowNativeWeb: false,
      workspacePath,
      permissionPolicy: 'workspace_auto',
      planMode: false,
      denySensitivePaths: true,
      requireHostApprovalForExternalWrite: true,
      failClosedOnApproval: false,
      computerUseEnabled: false,
      dataRoot,
      readOnlyDirs: [readonlyDir],
    };

    const gate = createAcpPermissionGate({
      sessionId: 'sess-gate-1',
      cwd: workspacePath,
      signal: new AbortController().signal,
      allowedNativeTools: [/^run_command$/u, /^read_file$/u, /^write_file$/u],
      executionProfile: profile,
      dataRoot,
      readOnlyDirs: [readonlyDir],
      protectedRuntimeDirs: [runtimePrivateDir],
      holdIdle: () => () => {},
      ask: async () => ({}),
    });

    const opts = [
      { optionId: 'allow', kind: 'allow_once' },
      { optionId: 'reject', kind: 'reject_once' },
    ];

    // 1. Shell command inspecting managed skills under dataRoot -> data_root_protected.
    await gate.handleRequest('session/request_permission', {
      sessionId: 'sess-gate-1',
      toolCall: {
        toolCallId: 'c1',
        name: 'run_command',
        kind: 'execute',
        rawInput: { command: `ls -la "${skillDir}"` },
      },
      options: opts,
    });
    assert.equal(gate.getRejectedPermissions().at(-1)?.reason, 'data_root_protected');

    // 2. Native read_file pointing to protected runtime dir -> runtime_dir_protected.
    await gate.handleRequest('session/request_permission', {
      sessionId: 'sess-gate-1',
      toolCall: {
        toolCallId: 'c2',
        name: 'read_file',
        kind: 'read',
        rawInput: { path: join(runtimePrivateDir, 'secret.txt') },
      },
      options: opts,
    });
    assert.equal(gate.getRejectedPermissions().at(-1)?.reason, 'runtime_dir_protected');

    // 3. Native write_file targeting a read-only granted directory in unattended fail-closed mode -> readonly_dir_protected.
    const strictGate = createAcpPermissionGate({
      sessionId: 'sess-gate-strict',
      cwd: workspacePath,
      signal: new AbortController().signal,
      allowedNativeTools: [/^run_command$/u, /^read_file$/u, /^write_file$/u],
      executionProfile: { ...profile, failClosedOnApproval: true },
      dataRoot,
      readOnlyDirs: [readonlyDir],
      protectedRuntimeDirs: [runtimePrivateDir],
      holdIdle: () => () => {},
      ask: async () => ({}),
    });
    await strictGate.handleRequest('session/request_permission', {
      sessionId: 'sess-gate-strict',
      toolCall: {
        toolCallId: 'c3',
        name: 'write_file',
        kind: 'edit',
        rawInput: { path: join(readonlyDir, 'spec.md'), content: 'overwrite' },
      },
      options: opts,
    });
    assert.equal(strictGate.getRejectedPermissions().at(-1)?.reason, 'readonly_dir_protected');

    // 4. Native read_file targeting outside workspace in unattended fail-closed mode -> outside_workspace.
    await strictGate.handleRequest('session/request_permission', {
      sessionId: 'sess-gate-strict',
      toolCall: {
        toolCallId: 'c4',
        name: 'read_file',
        kind: 'read',
        rawInput: { path: join(outsideDir, 'notes.txt') },
      },
      options: opts,
    });
    assert.equal(strictGate.getRejectedPermissions().at(-1)?.reason, 'outside_workspace');

    // Verify no rejected entry leaks any raw filesystem path.
    for (const entry of gate.getRejectedPermissions()) {
      assert.equal(entry.reason.includes(root), false);
      assert.equal((entry.toolName ?? '').includes(root), false);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('buildRunErrorDetail preserves sanitized toolDenial and delegation summaries stay readable', () => {
  const err = new HostError('MODEL_TOOL_DENIED', {
    reason: 'ACP_PERMISSION_REJECTED',
    protocolMessage: 'ACP_PERMISSION_REJECTED: run_command (data_root_protected)',
    toolDenial: {
      code: 'data_root_protected',
      toolName: 'run_command',
      kind: 'execute',
      count: 2,
    },
  });
  const detail = buildRunErrorDetail(err, 'MODEL_TOOL_DENIED', { errRef: 'runtime/MODEL_TOOL_DENIED' });
  assert.deepEqual(detail.toolDenial, {
    code: 'data_root_protected',
    toolName: 'run_command',
    kind: 'execute',
    count: 2,
  });

  // Fallback extraction from rejectedTools when toolDenial is omitted.
  const legacyErr = new HostError('MODEL_TOOL_DENIED', {
    reason: 'ACP_PERMISSION_REJECTED',
    protocolMessage: 'ACP_PERMISSION_REJECTED: run_command (shell_disabled)',
    rejectedTools: [{ toolName: 'run_command', kind: 'execute', reason: 'shell_disabled' }],
  });
  const legacyDetail = buildRunErrorDetail(legacyErr, 'MODEL_TOOL_DENIED', { errRef: 'runtime/MODEL_TOOL_DENIED' });
  assert.deepEqual(legacyDetail.toolDenial, {
    code: 'shell_disabled',
    toolName: 'run_command',
    kind: 'execute',
  });

  // Unknown/injected denial codes must never pass through unvalidated.
  const badErr = new HostError('MODEL_TOOL_DENIED', {
    toolDenial: { code: '/Users/secret/path/injected', toolName: 'run_command' },
  });
  const badDetail = buildRunErrorDetail(badErr, 'MODEL_TOOL_DENIED', { errRef: 'runtime/MODEL_TOOL_DENIED' });
  assert.equal(badDetail.toolDenial, undefined);

  // Delegation summary & wakeup include readable explanation and sanitized toolDenial tag.
  const summary = formatDelegationSystemErrorSummary('MODEL_TOOL_DENIED', detail);
  assert.match(summary, /protected internal app data/i);
  assert.match(summary, /run_command \(data_root_protected\) ×2/);

  const wakeup = formatChildRunFailureForWakeup({
    ...makeRun(),
    status: 'failed',
    error: 'MODEL_TOOL_DENIED',
    errorDetail: detail,
  });
  assert.match(wakeup, /Tool denial: run_command \(data_root_protected\) ×2/);
});
