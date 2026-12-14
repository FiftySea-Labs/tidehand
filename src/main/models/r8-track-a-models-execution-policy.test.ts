import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Data, type Item, type PreparedRun, type Run, type RunUsage } from '../../shared/host';
import {
  canResolveUnattendedBlockViaTrustedUpgrade,
  NON_TRUSTED_UPGRADEABLE_BLOCK_REASONS,
} from '../policy/trusted-policy';
import { resolveExecutorWorkspace } from '../policy/workspace-scope';
import { openWorkspace } from '../storage/sqlite';
import { createAcpToolBridge } from './acp/http-mcp-bridge';
import { createAcpPermissionGate } from './acp/permission-gate';
import { buildClaudeSandboxSettings, createClaude } from './claude';
import { createNativeClaudeClient } from './claude-native-client';
import { createCodex } from './codex';
import { formatCodexHandle } from './codex-prompt';
import { assertCodexThreadPermissions, codexThreadPermissions } from './codex-permissions';
import { evaluateNativeToolDecision, resolveExecutionProfile, type ToolExecutionProfile } from './execution-profile';
import { extractMcpContentItems, formatCodexToolContentItems, formatMcpBridgeContent } from './mcp-result-format';
import { ChildProcesses } from './process';
import type { Connection, RuntimeInput } from './types';

function makeRun(overrides: Partial<Run['request']> = {}): Run {
  return {
    id: 'run-r8-1',
    version: 1,
    status: 'running',
    lastSeq: 0,
    text: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    request: {
      requestId: 'req-r8-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
      input: {},
      ...overrides,
    },
  };
}

function makePrepared(metadata: Data = {}): PreparedRun {
  return {
    sessionMode: 'resume_owned',
    messages: [{ role: 'user', content: 'hello' }],
    metadata,
  };
}

function makeClaudeConnection(executable: string, overrides: Partial<Connection> = {}): Connection {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    version: 1,
    name: 'Claude R8 Test',
    kind: 'claude',
    authMode: 'api-key',
    executable,
    enabled: true,
    identityEpoch: 1,
    configStatus: 'passed',
    catalogStatus: 'passed',
    authStatus: 'passed',
    ...overrides,
  };
}

const TEST_CODEX_FINGERPRINT = createHash('sha256').update('owner@example.com').digest('hex');

function makeCodexConnection(executable: string, overrides: Partial<Connection> = {}): Connection {
  return {
    id: '22222222-2222-4222-8222-222222222222',
    profileId: '22222222-2222-4222-8222-222222222222',
    accountFingerprint: TEST_CODEX_FINGERPRINT,
    version: 1,
    name: 'Codex R8 Test',
    kind: 'codex',
    authMode: 'subscription',
    executable,
    enabled: true,
    identityEpoch: 1,
    configStatus: 'passed',
    catalogStatus: 'passed',
    authStatus: 'passed',
    ...overrides,
  };
}

function writeFakeCli(dir: string, name: string, source: string): string {
  const scriptPath = join(dir, name);
  writeFileSync(scriptPath, `#!${process.execPath}\n${source}`, { mode: 0o755 });
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

// ============================================================================
// 1. R8-P0-1: Read-only Flow workspace enforcement (`allowNativeFileWrites`)
// ============================================================================

test('R8-P0-1: allowNativeFileWrites enforces read-only Flow workspaces across execution-profile and Codex permissions', () => {
  const base = mkdtempSync(join(tmpdir(), 'tidehand-r8-p0-1-'));
  try {
    const ws = join(base, 'ws');
    mkdirSync(ws, { recursive: true });

    const roFlowProfile = resolveExecutionProfile({
      run: makeRun({
        trigger: 'flow_manual',
        executor: { kind: 'flow', id: 'flow-ro' },
        target: { flowId: 'flow-ro' },
      }),
      prepared: makePrepared({ workspacePath: ws, permissionPolicy: 'trusted', allowShell: true }),
      nonOwner: false,
    });
    assert.equal(roFlowProfile.allowNativeFileWrites, false);

    // Write tool denied before any write/ask branch, while in-workspace Read remains allowed.
    const writeDecision = evaluateNativeToolDecision({
      profile: roFlowProfile,
      toolName: 'Write',
      isWrite: true,
      isShell: false,
      input: { file_path: join(ws, 'out.txt') },
    });
    assert.equal(writeDecision.action, 'deny');
    assert.match(writeDecision.reason ?? '', /Workspace writes are disabled/i);

    const readDecision = evaluateNativeToolDecision({
      profile: roFlowProfile,
      toolName: 'Read',
      isWrite: false,
      isShell: false,
      input: { file_path: join(ws, 'in.txt') },
    });
    assert.equal(readDecision.action, 'allow');

    // Flow with explicit allowWorkspaceWrite=true permits writes (unless planMode=true).
    const rwFlowProfile = resolveExecutionProfile({
      run: makeRun({
        trigger: 'flow_manual',
        executor: { kind: 'flow', id: 'flow-rw' },
        target: { flowId: 'flow-rw' },
      }),
      prepared: makePrepared({
        workspacePath: ws,
        permissionPolicy: 'workspace_auto',
        allowWorkspaceWrite: true,
      }),
      nonOwner: false,
    });
    assert.equal(rwFlowProfile.allowNativeFileWrites, true);
    assert.equal(
      evaluateNativeToolDecision({
        profile: rwFlowProfile,
        toolName: 'Write',
        isWrite: true,
        isShell: false,
        input: { file_path: join(ws, 'out.txt') },
      }).action,
      'allow',
    );

    const planBotProfile = resolveExecutionProfile({
      run: makeRun(),
      prepared: makePrepared({ workspacePath: ws, permissionPolicy: 'trusted', planMode: true }),
      nonOwner: false,
    });
    assert.equal(planBotProfile.allowNativeFileWrites, false);

    // Codex permissions enforce read-only profile and disable trusted full-access when allowNativeFileWrites=false.
    const trustedRoOwner: ToolExecutionProfile = {
      mode: 'native_owner',
      nonOwner: false,
      allowNativeFileTools: true,
      allowNativeFileWrites: false,
      allowNativeShell: true,
      allowNativeWeb: false,
      workspacePath: ws,
      permissionPolicy: 'trusted',
      planMode: false,
      denySensitivePaths: true,
      requireHostApprovalForExternalWrite: true,
      failClosedOnApproval: false,
    };
    const codexPerms = codexThreadPermissions(ws, trustedRoOwner);
    assert.equal(codexPerms.permissions, 'tidehand-plan-readonly');
    assert.equal(codexPerms.sandbox, undefined);
    const fsMap = (codexPerms.config as Record<string, Data>)['permissions.tidehand-plan-readonly']
      ?.filesystem as Record<string, string>;
    assert.equal(fsMap[ws], 'read');
    assert.doesNotThrow(() =>
      assertCodexThreadPermissions({ activePermissionProfile: { id: 'tidehand-plan-readonly' } }, trustedRoOwner, ws),
    );
    assert.throws(
      () => assertCodexThreadPermissions({ activePermissionProfile: { id: 'tidehand-workspace' } }, trustedRoOwner, ws),
      (err: unknown) => err instanceof HostError && err.code === 'MODEL_SESSION_ISOLATION_UNVERIFIED',
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// ============================================================================
// 2. R8-P1-9a & R8-P1-9b: Flow `runDirectoryPaths` & interactive `flow_manual` / `object_call`
// ============================================================================

test('R8-P1-9a & R8-P1-9b: merges runDirectoryPaths into readOnlyDirs and separates interactive vs unattended fail-closed', () => {
  const base = mkdtempSync(join(tmpdir(), 'tidehand-r8-p1-9-'));
  try {
    const ws = join(base, 'ws');
    const writableExtra = join(base, 'writable');
    const inputDir = join(base, 'input-dir');
    mkdirSync(ws, { recursive: true });
    mkdirSync(writableExtra, { recursive: true });
    mkdirSync(inputDir, { recursive: true });

    const profile = resolveExecutionProfile({
      run: makeRun({ trigger: 'flow_manual', executor: { kind: 'flow', id: 'flow-1' }, target: { flowId: 'flow-1' } }),
      prepared: makePrepared({
        workspacePath: ws,
        permissionPolicy: 'ask',
        allowShell: true,
        writableDirs: [writableExtra],
        runDirectoryPaths: [inputDir, ws, writableExtra, inputDir],
      }),
      nonOwner: false,
    });

    assert.equal(profile.mode, 'native_confined_workspace');
    assert.equal(profile.failClosedOnApproval, false);
    assert.equal(profile.allowNativeShell, true, 'interactive flow_manual allows native shell even in ask mode');
    assert.deepEqual(profile.readOnlyDirs, [inputDir]);

    // Read inside runDirectoryPaths is auto-allowed; Codex mounts it read-only.
    assert.equal(
      evaluateNativeToolDecision({
        profile,
        toolName: 'Read',
        isWrite: false,
        isShell: false,
        input: { file_path: join(inputDir, 'spec.md') },
      }).action,
      'allow',
    );
    const codexPerms = codexThreadPermissions(ws, profile);
    const fsMap = (codexPerms.config as Record<string, Data>)['permissions.tidehand-plan-readonly']
      ?.filesystem as Record<string, string>;
    assert.equal(fsMap[inputDir], 'read');

    // Interactive object_call and sideThread stay interactive, while asyncTask / detachFromParent / schedule fail closed.
    const syncObjectCall = resolveExecutionProfile({
      run: makeRun({ trigger: 'object_call' }),
      prepared: makePrepared({ workspacePath: ws, permissionPolicy: 'ask', allowShell: true }),
      nonOwner: false,
    });
    assert.equal(syncObjectCall.mode, 'native_confined_workspace');
    assert.equal(syncObjectCall.failClosedOnApproval, false);
    assert.equal(syncObjectCall.allowNativeShell, true);

    const sideThread = resolveExecutionProfile({
      run: makeRun({ trigger: 'bot_message', origin: { sideThread: true } }),
      prepared: makePrepared({ workspacePath: ws, permissionPolicy: 'ask', allowShell: true }),
      nonOwner: false,
    });
    assert.equal(sideThread.mode, 'native_confined_workspace');
    assert.equal(sideThread.failClosedOnApproval, false);

    const asyncTask = resolveExecutionProfile({
      run: makeRun({ trigger: 'object_call', origin: { asyncTask: true } }),
      prepared: makePrepared({ workspacePath: ws, permissionPolicy: 'ask', allowShell: true }),
      nonOwner: false,
    });
    assert.equal(asyncTask.mode, 'native_confined_workspace');
    assert.equal(asyncTask.failClosedOnApproval, true);
    assert.equal(asyncTask.allowNativeShell, false);

    const detached = resolveExecutionProfile({
      run: makeRun({ trigger: 'object_call', detachFromParent: true }),
      prepared: makePrepared({ workspacePath: ws, permissionPolicy: 'ask', allowShell: true }),
      nonOwner: false,
    });
    assert.equal(detached.mode, 'native_confined_workspace');
    assert.equal(detached.failClosedOnApproval, true);
    assert.equal(detached.allowNativeShell, false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// ============================================================================
// 3. R8-P1-8, R8-P1-10b, R8-P2-4: Single fail-closed gate, unified shell scope & policies
// ============================================================================

test('R8-P1-8/R8-P1-10b/R8-P2-4: single fail-closed gate, unified shell prefix scopes, workspace defaults, and localhost upgradeability', async () => {
  const base = mkdtempSync(join(tmpdir(), 'tidehand-r8-p1-8-'));
  try {
    const ws = join(base, 'ws');
    const outside = join(base, 'outside');
    mkdirSync(ws, { recursive: true });
    mkdirSync(outside, { recursive: true });

    const unattendedAsk: ToolExecutionProfile = {
      mode: 'native_confined_workspace',
      nonOwner: false,
      allowNativeFileTools: true,
      allowNativeFileWrites: true,
      allowNativeShell: true,
      allowNativeWeb: false,
      workspacePath: ws,
      permissionPolicy: 'ask',
      planMode: false,
      denySensitivePaths: true,
      requireHostApprovalForExternalWrite: true,
      failClosedOnApproval: true,
    };

    // Approval-eligible actions return `ask` (never short-circuiting to `deny` inside evaluateNativeToolDecision).
    const extRead = evaluateNativeToolDecision({
      profile: unattendedAsk,
      toolName: 'Read',
      isWrite: false,
      isShell: false,
      input: { file_path: join(outside, 'a.txt') },
    });
    assert.equal(extRead.action, 'ask');

    const extWrite = evaluateNativeToolDecision({
      profile: unattendedAsk,
      toolName: 'Write',
      isWrite: true,
      isShell: false,
      input: { file_path: join(outside, 'b.txt') },
    });
    assert.equal(extWrite.action, 'ask');
    assert.equal(extWrite.riskLevel, 'high');

    const skillWrite = evaluateNativeToolDecision({
      profile: { ...unattendedAsk, permissionPolicy: 'workspace_auto' },
      toolName: 'Write',
      isWrite: true,
      isShell: false,
      input: { file_path: join(ws, '.agents', 'skills', 'demo', 'SKILL.md') },
    });
    assert.equal(skillWrite.action, 'ask');
    assert.equal(skillWrite.riskLevel, 'high');

    const askWrite = evaluateNativeToolDecision({
      profile: unattendedAsk,
      toolName: 'Write',
      isWrite: true,
      isShell: false,
      input: { file_path: join(ws, 'app.ts') },
    });
    assert.equal(askWrite.action, 'ask');
    assert.equal(askWrite.sessionScopeKey, 'workspace:edit');

    // Unified shell approval scope key (`run_shell:<prefix>`) and clean label (`Shell (<prefixLabel>)`).
    const askShell = evaluateNativeToolDecision({
      profile: unattendedAsk,
      toolName: 'Bash',
      isWrite: false,
      isShell: true,
      input: { command: 'git status' },
      command: 'git status',
    });
    assert.equal(askShell.action, 'ask');
    assert.equal(askShell.sessionScopeKey, 'run_shell:git status');
    assert.equal(askShell.sessionScopeLabel, 'Shell (git status)');

    const autoNonReadonlyShell = evaluateNativeToolDecision({
      profile: { ...unattendedAsk, permissionPolicy: 'workspace_auto' },
      toolName: 'Bash',
      isWrite: false,
      isShell: true,
      input: { command: 'git commit -m test' },
      command: 'git commit -m test',
    });
    assert.equal(autoNonReadonlyShell.action, 'ask');
    assert.equal(autoNonReadonlyShell.sessionScopeKey, 'run_shell:git commit');
    assert.equal(autoNonReadonlyShell.sessionScopeLabel, 'Shell (git commit)');

    // ACP permission gate delegates to `options.askApproval` even when `failClosedOnApproval === true`.
    let askApprovalCalls = 0;
    const gate = createAcpPermissionGate({
      sessionId: 'acp-r8-unattended',
      cwd: ws,
      signal: new AbortController().signal,
      allowedNativeTools: [/^edit_file$/u],
      executionProfile: unattendedAsk,
      askApproval: async () => {
        askApprovalCalls += 1;
        return { decision: 'deny', unattended: true };
      },
      holdIdle: () => () => {},
      ask: async () => ({}),
    });
    const gateRes = await gate.handleRequest('session/request_permission', {
      sessionId: 'acp-r8-unattended',
      toolCall: { name: 'edit_file', kind: 'edit', rawInput: { path: join(ws, 'file.ts') } },
      options: [
        { optionId: 'allow_once', kind: 'allow_once' },
        { optionId: 'reject_once', kind: 'reject_once' },
      ],
    });
    assert.equal(askApprovalCalls, 1, 'ACP gate must delegate to askApproval instead of short-circuiting');
    assert.deepEqual(gateRes, { outcome: { outcome: 'selected', optionId: 'reject_once' } });

    // Workspace default policy consistency (`workspace-scope.ts`) via `normalizeExecutorPermissionPolicy`.
    const store = openWorkspace(join(base, 'db'));
    try {
      store.put<Item & { workspacePath: string }>('bots', {
        id: 'bot-unset',
        version: 1,
        workspacePath: ws,
      });
      store.put<Item & { workspacePath: string }>('flows', {
        id: 'flow-unset',
        version: 1,
        workspacePath: ws,
      });
      const botWs = resolveExecutorWorkspace(store, makeRun({ executor: { kind: 'bot', id: 'bot-unset' } }));
      const flowWs = resolveExecutorWorkspace(
        store,
        makeRun({
          trigger: 'flow_manual',
          executor: { kind: 'flow', id: 'flow-unset' },
          target: { flowId: 'flow-unset' },
        }),
      );
      assert.equal(botWs.policy, 'workspace_auto');
      assert.equal(flowWs.policy, 'ask');
    } finally {
      store.close();
    }

    // `LOCALHOST_ACCESS_REVIEW`, `PRIVATE_NETWORK_REVIEW`, and `OAUTH_AUTHORIZE_PAGE` are upgradeable to trusted,
    // while privilege-escalation and group-isolation reasons remain non-upgradeable.
    assert.equal(NON_TRUSTED_UPGRADEABLE_BLOCK_REASONS.has('LOCALHOST_ACCESS_REVIEW'), false);
    assert.equal(NON_TRUSTED_UPGRADEABLE_BLOCK_REASONS.has('PRIVATE_NETWORK_REVIEW'), false);
    assert.equal(NON_TRUSTED_UPGRADEABLE_BLOCK_REASONS.has('OAUTH_AUTHORIZE_PAGE'), false);
    assert.equal(NON_TRUSTED_UPGRADEABLE_BLOCK_REASONS.has('BOT_PERMISSION_WIDEN_CONFIRMATION'), true);
    assert.equal(NON_TRUSTED_UPGRADEABLE_BLOCK_REASONS.has('GROUP_CHAT_MUTATION_APPROVAL'), true);
    assert.equal(
      canResolveUnattendedBlockViaTrustedUpgrade({
        currentPolicy: 'workspace_auto',
        isSafetyFloor: false,
        nonBypassableOnTrustedUpgrade: false,
        destructive: false,
        isGroupChannel: false,
        nonOwnerRun: false,
        sensitiveReason: 'LOCALHOST_ACCESS_REVIEW',
      }),
      true,
    );
    assert.equal(
      canResolveUnattendedBlockViaTrustedUpgrade({
        currentPolicy: 'workspace_auto',
        isSafetyFloor: false,
        nonBypassableOnTrustedUpgrade: false,
        destructive: false,
        isGroupChannel: false,
        nonOwnerRun: false,
        sensitiveReason: 'BOT_PERMISSION_WIDEN_CONFIRMATION',
      }),
      false,
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// ============================================================================
// 4. R8-P0-2, R8-P0-1 (Claude CLI), R8-P1-11, R8-P2-1: Claude Native CLI & SDK worker
// ============================================================================

test('R8-P0-2 & R8-P0-1 & R8-P2-1: Claude native CLI tracks single-step contextTokens, filters subagent/synthetic usage, enforces disallowed write tools, and passes OS sandbox settings', async () => {
  const base = mkdtempSync(join(tmpdir(), 'tidehand-r8-claude-'));
  const ws = join(base, 'ws');
  mkdirSync(ws, { recursive: true });
  const argsFile = join(base, 'captured-args.json');
  const fakeCli = writeFakeCli(
    base,
    'fake-claude',
    `
const { writeFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'user') {
    process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-claude-r8' }) + '\\n');
    // Subagent frame -> MUST be ignored
    process.stdout.write(JSON.stringify({
      type: 'assistant',
      parent_tool_use_id: 'toolu_sub_1',
      message: { model: 'claude-sonnet-5', usage: { input_tokens: 99999, output_tokens: 50 }, content: [{ type: 'text', text: 'subagent noise' }] },
    }) + '\\n');
    // Synthetic frame -> MUST be ignored
    process.stdout.write(JSON.stringify({
      type: 'assistant',
      parent_tool_use_id: null,
      message: { model: '<synthetic>', usage: { input_tokens: 88888, output_tokens: 1 }, content: [{ type: 'text', text: 'synthetic noise' }] },
    }) + '\\n');
    // Step 1 assistant frame: contextTokens = 100 + 1100 = 1200
    process.stdout.write(JSON.stringify({
      type: 'assistant',
      parent_tool_use_id: null,
      message: { model: 'claude-sonnet-5', usage: { input_tokens: 100, cache_read_input_tokens: 1100, output_tokens: 40 }, content: [{ type: 'tool_use', id: 'tu1', name: 'Read', input: {} }] },
    }) + '\\n');
    // Step 2 assistant frame: contextTokens = 200 + 2200 = 2400
    process.stdout.write(JSON.stringify({
      type: 'assistant',
      parent_tool_use_id: null,
      message: { model: 'claude-sonnet-5', usage: { input_tokens: 200, cache_read_input_tokens: 2200, output_tokens: 60 }, content: [{ type: 'text', text: 'Final answer' }] },
    }) + '\\n');
    // Final cumulative billing result (sum of steps = 300 + 3300 = 3600)
    process.stdout.write(JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'Final answer',
      usage: { input_tokens: 300, cache_read_input_tokens: 3300, output_tokens: 100 },
      total_cost_usd: 0.012,
    }) + '\\n');
    rl.close();
  }
});
`,
  );

  const processes = new ChildProcesses();
  const runtime = createClaude(processes, join(base, 'profiles'));
  try {
    const liveUsages: RunUsage[] = [];
    const profile: ToolExecutionProfile = {
      mode: 'native_confined_workspace',
      nonOwner: false,
      allowNativeFileTools: true,
      allowNativeFileWrites: false,
      allowNativeShell: true,
      allowNativeWeb: false,
      workspacePath: ws,
      permissionPolicy: 'workspace_auto',
      planMode: false,
      denySensitivePaths: true,
      requireHostApprovalForExternalWrite: true,
      failClosedOnApproval: false,
    };

    const output = await runtime.run({
      connection: makeClaudeConnection(fakeCli),
      credentials: { apiKey: 'sk-ant-test' },
      modelId: 'claude-sonnet-5',
      sessionMode: 'new_ephemeral',
      messages: [{ role: 'user', content: 'run read-only flow' }],
      tools: [],
      executionProfile: profile,
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      reportUsage: (u) => liveUsages.push(u),
      callTool: async () => ({}),
      ask: async () => ({}),
    } as RuntimeInput);

    assert.equal(output.text, 'Final answer');
    // Exactly 2 real live usage events (subagent + <synthetic> ignored).
    assert.deepEqual(
      liveUsages.map((u) => u.contextTokens),
      [1200, 2400],
    );
    // Final usage preserves cumulative billing totals AND uses last single-step contextTokens (2400, not 3600).
    assert.equal(output.usage?.inputTokens, 300);
    assert.equal(output.usage?.cacheReadTokens, 3300);
    assert.equal(output.usage?.outputTokens, 100);
    assert.equal(output.usage?.contextTokens, 2400);

    // Verify CLI flags: disallowedTools includes Write/Edit/MultiEdit/NotebookEdit; --settings merges deniedMcpServers + sandbox.
    const capturedArgs = JSON.parse(readFileSync(argsFile, 'utf8')) as string[];
    const disallowedIdx = capturedArgs.indexOf('--disallowedTools');
    assert.ok(disallowedIdx >= 0, 'Expected --disallowedTools flag');
    const disallowed = capturedArgs[disallowedIdx + 1]!.split(',');
    for (const toolName of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']) {
      assert.ok(disallowed.includes(toolName), `Expected ${toolName} in --disallowedTools`);
    }

    const settingsIdx = capturedArgs.indexOf('--settings');
    assert.ok(settingsIdx >= 0, 'Expected --settings flag with sandbox');
    const parsedSettings = JSON.parse(capturedArgs[settingsIdx + 1]!) as Data;
    const sandbox = parsedSettings.sandbox as Data;
    assert.equal(sandbox.enabled, true);
    assert.equal(sandbox.autoAllowBashIfSandboxed, false);
    assert.equal(sandbox.allowUnsandboxedCommands, false);
    assert.equal(sandbox.failIfUnavailable, process.platform === 'darwin');
    assert.deepEqual((sandbox.filesystem as Data).allowWrite, []);
  } finally {
    runtime.close?.();
    await processes.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('R8-P0-2 & R8-P2-1 & R8-P1-6: Claude SDK worker filters subagent/synthetic usage, forwards options.settings.sandbox, and returns steer ok', async () => {
  const base = mkdtempSync(join(tmpdir(), 'tidehand-r8-sdk-'));
  const ws = join(base, 'ws');
  mkdirSync(ws, { recursive: true });
  const sdkCaptureFile = join(base, 'sdk-capture.json');
  const fakeSdk = join(base, 'fake-claude-sdk.mjs');
  writeFileSync(
    fakeSdk,
    `
import { writeFileSync } from 'node:fs';
export function query({ prompt, options }) {
  const captured = { settings: options.settings, prompts: [] };
  return {
    async interrupt() {},
    async *[Symbol.asyncIterator]() {
      const iter = prompt[Symbol.asyncIterator]();
      const first = await iter.next();
      if (!first.done) captured.prompts.push(first.value?.message?.content);
      yield { type: 'system', subtype: 'init', session_id: 'sess-sdk-r8' };
      yield { type: 'assistant', parent_tool_use_id: 'toolu_sub', message: { model: 'claude-sonnet-5', usage: { input_tokens: 77777, output_tokens: 10 } } };
      yield { type: 'assistant', parent_tool_use_id: null, message: { model: '<synthetic>', usage: { input_tokens: 66666, output_tokens: 10 } } };
      yield { type: 'assistant', parent_tool_use_id: null, message: { model: 'claude-sonnet-5', usage: { input_tokens: 500, cache_read_input_tokens: 1000, output_tokens: 30 } } };
      yield { type: 'stream_event', event: { delta: { type: 'text_delta', text: 'working' } } };
      const second = await iter.next();
      if (!second.done) captured.prompts.push(second.value?.message?.content);
      writeFileSync(${JSON.stringify(sdkCaptureFile)}, JSON.stringify(captured));
      yield {
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'sdk done',
        usage: { input_tokens: 900, cache_read_input_tokens: 2000, output_tokens: 80 },
      };
    },
  };
}
`,
    { mode: 0o600 },
  );

  const processes = new ChildProcesses();
  const runtime = createClaude(processes, join(base, 'profiles'));
  try {
    const liveUsages: RunUsage[] = [];
    let steerHandler: ((message: { role: 'user'; content: string }) => Promise<boolean>) | undefined;
    let steerResult: boolean | undefined;
    let deltaSteered = false;
    let sawDelta = false;
    const maybeSteer = () => {
      if (deltaSteered || !sawDelta || !steerHandler) return;
      deltaSteered = true;
      void steerHandler({ role: 'user', content: 'sdk-steer' }).then((ok) => {
        steerResult = ok;
      });
    };

    const output = await runtime.run({
      connection: makeClaudeConnection(fakeSdk),
      credentials: { apiKey: 'sk-ant-test' },
      modelId: 'claude-sonnet-5',
      sessionMode: 'new_ephemeral',
      messages: [{ role: 'user', content: 'start sdk' }],
      tools: [],
      executionProfile: {
        mode: 'native_owner',
        nonOwner: false,
        allowNativeFileTools: true,
        allowNativeFileWrites: true,
        allowNativeShell: true,
        allowNativeWeb: false,
        workspacePath: ws,
        permissionPolicy: 'workspace_auto',
        planMode: false,
        denySensitivePaths: true,
        requireHostApprovalForExternalWrite: true,
        failClosedOnApproval: false,
      },
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      onSteerReady: (handler) => {
        steerHandler = handler;
        maybeSteer();
      },
      delta: () => {
        sawDelta = true;
        maybeSteer();
      },
      reportUsage: (u) => liveUsages.push(u),
      callTool: async () => ({}),
      ask: async () => ({}),
    } as RuntimeInput);

    assert.equal(output.text, 'working');
    assert.equal(steerResult, true);
    assert.deepEqual(
      liveUsages.map((u) => u.contextTokens),
      [1500],
    );
    assert.equal(output.usage?.contextTokens, 1500);
    assert.equal(output.usage?.inputTokens, 900);

    const captured = JSON.parse(readFileSync(sdkCaptureFile, 'utf8')) as { settings: Data; prompts: unknown[] };
    assert.equal((captured.settings.sandbox as Data).enabled, true);
    assert.deepEqual(((captured.settings.sandbox as Data).filesystem as Data).allowWrite, [ws]);
    assert.equal(captured.prompts[1], 'sdk-steer');
  } finally {
    runtime.close?.();
    await processes.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('R8-P2-1: buildClaudeSandboxSettings enables sandbox for non-trusted shell and omits it for native_owner trusted', () => {
  const ws = '/tmp/tidehand-ws';
  const extra = '/tmp/tidehand-extra';
  const baseProfile: ToolExecutionProfile = {
    mode: 'native_owner',
    nonOwner: false,
    allowNativeFileTools: true,
    allowNativeFileWrites: true,
    allowNativeShell: true,
    allowNativeWeb: false,
    workspacePath: ws,
    writableDirs: [extra],
    permissionPolicy: 'workspace_auto',
    planMode: false,
    denySensitivePaths: true,
    requireHostApprovalForExternalWrite: true,
    failClosedOnApproval: false,
  };

  const macSandbox = buildClaudeSandboxSettings(baseProfile, { platform: 'darwin' });
  assert.deepEqual(macSandbox, {
    enabled: true,
    autoAllowBashIfSandboxed: false,
    allowUnsandboxedCommands: false,
    failIfUnavailable: true,
    filesystem: { allowWrite: [ws, extra] },
    network: { allowedDomains: [] },
  });

  const linuxSandbox = buildClaudeSandboxSettings(baseProfile, { platform: 'linux' });
  assert.equal(linuxSandbox?.failIfUnavailable, false);

  // Writable Owner `trusted` profiles omit OS sandbox across both `native_owner` and
  // `native_confined_workspace` (owner schedules, Flows, owner IM DMs), while read-only
  // trusted Flows (`allowNativeFileWrites: false`) and Plan Mode retain the OS sandbox.
  assert.equal(
    buildClaudeSandboxSettings({ ...baseProfile, mode: 'native_owner', permissionPolicy: 'trusted' }),
    undefined,
  );
  assert.equal(
    buildClaudeSandboxSettings({ ...baseProfile, mode: 'native_confined_workspace', permissionPolicy: 'trusted' }),
    undefined,
  );
  assert.deepEqual(
    buildClaudeSandboxSettings(
      { ...baseProfile, mode: 'native_confined_workspace', permissionPolicy: 'trusted', allowNativeFileWrites: false },
      { platform: 'darwin' },
    ),
    {
      enabled: true,
      autoAllowBashIfSandboxed: false,
      allowUnsandboxedCommands: false,
      failIfUnavailable: true,
      filesystem: { allowWrite: [] },
    },
  );
  assert.ok(
    buildClaudeSandboxSettings(
      { ...baseProfile, mode: 'native_confined_workspace', permissionPolicy: 'trusted', planMode: true },
      { platform: 'darwin' },
    ),
  );
  // Disabled shell omits sandbox.
  assert.equal(buildClaudeSandboxSettings({ ...baseProfile, allowNativeShell: false }), undefined);
});

test('R8-P1-11: Claude native CLI allows allowlisted TideHand MCP tools even in host_controlled_strict mode while denying native tools', async () => {
  const base = mkdtempSync(join(tmpdir(), 'tidehand-r8-p1-11-'));
  const decisionsFile = join(base, 'decisions.json');
  const fakeCli = writeFakeCli(
    base,
    'fake-claude-strict',
    `
const { writeFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
const allowedIdx = process.argv.indexOf('--allowedTools');
const allowedList = allowedIdx >= 0 ? process.argv[allowedIdx + 1].split(',') : [];
const mcpWireTool = allowedList.find((name) => name.startsWith('mcp__tidehand__')) || 'mcp__tidehand__missing';
const rl = createInterface({ input: process.stdin });
const decisions = {};
let sentToolChecks = false;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'user' && !sentToolChecks) {
    sentToolChecks = true;
    process.stdout.write(JSON.stringify({
      type: 'control_request',
      request_id: 'req-mcp',
      request: { subtype: 'can_use_tool', tool_name: mcpWireTool, input: { city: 'NYC' } },
    }) + '\\n');
    process.stdout.write(JSON.stringify({
      type: 'control_request',
      request_id: 'req-bash',
      request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' } },
    }) + '\\n');
  } else if (msg.type === 'control_response') {
    decisions[msg.response.request_id] = msg.response.response.behavior;
    if (Object.keys(decisions).length === 2) {
      writeFileSync(${JSON.stringify(decisionsFile)}, JSON.stringify(decisions));
      process.stdout.write(JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'done',
      }) + '\\n');
      rl.close();
    }
  }
});
`,
  );

  const processes = new ChildProcesses();
  const runtime = createClaude(processes, join(base, 'profiles'));
  try {
    const out = await runtime.run({
      connection: makeClaudeConnection(fakeCli),
      credentials: { apiKey: 'sk-ant-test' },
      modelId: 'claude-sonnet-5',
      sessionMode: 'new_ephemeral',
      messages: [{ role: 'user', content: 'weather?' }],
      tools: [
        {
          name: 'get_weather',
          description: 'Get weather',
          inputSchema: { type: 'object', properties: { city: { type: 'string' } } },
        },
      ],
      executionProfile: {
        mode: 'host_controlled_strict',
        nonOwner: true,
        allowNativeFileTools: false,
        allowNativeFileWrites: false,
        allowNativeShell: false,
        allowNativeWeb: false,
        permissionPolicy: 'ask',
        planMode: false,
        denySensitivePaths: true,
        requireHostApprovalForExternalWrite: true,
        failClosedOnApproval: true,
      },
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      callTool: async () => ({ temp: 22 }),
      ask: async () => ({}),
    } as RuntimeInput);

    assert.equal(out.text, 'done');
    const decisions = JSON.parse(readFileSync(decisionsFile, 'utf8')) as Record<string, string>;
    assert.equal(decisions['req-mcp'], 'allow');
    assert.equal(decisions['req-bash'], 'deny');
  } finally {
    runtime.close?.();
    await processes.close();
    rmSync(base, { recursive: true, force: true });
  }
});

// ============================================================================
// 5. R8-P1-1: Native `/compact` omits `contextTokens` from returned billing usage
// ============================================================================

test('R8-P1-1: Claude and Codex compactSession strip contextTokens while preserving billing totals', async () => {
  const base = mkdtempSync(join(tmpdir(), 'tidehand-r8-compact-'));
  const fakeClaude = writeFakeCli(
    base,
    'fake-claude-compact',
    `
const { createInterface } = require('node:readline');
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'user') {
    process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-c1' }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'system', subtype: 'compact_boundary' }) + '\\n');
    process.stdout.write(JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'Compacted summary',
      usage: { input_tokens: 150000, cache_read_input_tokens: 20000, output_tokens: 800 },
      total_cost_usd: 0.45,
    }) + '\\n');
    rl.close();
  }
});
`,
  );

  const fakeCodex = writeFakeCli(
    base,
    'fake-codex-compact',
    `
const { createInterface } = require('node:readline');
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', (line) => {
  const frame = JSON.parse(line);
  if (frame.method === 'initialize') {
    send({ jsonrpc: '2.0', id: frame.id, result: { serverInfo: { name: 'fake-codex' } } });
  } else if (frame.method === 'account/read') {
    send({ jsonrpc: '2.0', id: frame.id, result: { account: { type: 'chatgpt', email: 'owner@example.com' } } });
  } else if (frame.method === 'thread/resume') {
    send({
      jsonrpc: '2.0',
      id: frame.id,
      result: { thread: { id: frame.params.threadId }, activePermissionProfile: { id: 'tidehand-restricted' } },
    });
  } else if (frame.method === 'thread/compact/start') {
    send({ jsonrpc: '2.0', id: frame.id, result: { turn: { id: 'turn-compact-1' } } });
    send({
      jsonrpc: '2.0',
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: frame.params.threadId,
        tokenUsage: {
          total: { inputTokens: 180000, cachedInputTokens: 30000, outputTokens: 1200 },
          last: { inputTokens: 180000, cachedInputTokens: 30000, outputTokens: 1200 },
        },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'thread/compacted',
      params: { threadId: frame.params.threadId, summary: 'Codex compacted' },
    });
    send({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { threadId: frame.params.threadId, turn: { id: 'turn-compact-1', status: 'completed' } },
    });
  }
});
`,
  );

  const processes = new ChildProcesses();
  const claudeRuntime = createClaude(processes, join(base, 'claude-profiles'));
  const codexRuntime = createCodex(processes, join(base, 'codex-profiles'));
  try {
    const claudeRes = await claudeRuntime.compactSession!({
      connection: makeClaudeConnection(fakeClaude),
      credentials: { apiKey: 'sk-ant-test' },
      modelId: 'claude-sonnet-5',
      handle: 'sess-c1',
      signal: new AbortController().signal,
    });
    assert.equal(claudeRes.status, 'compacted');
    assert.equal(claudeRes.usage?.inputTokens, 150000);
    assert.equal(claudeRes.usage?.outputTokens, 800);
    assert.equal(
      claudeRes.usage?.contextTokens,
      undefined,
      'Claude compact usage must omit pre-compaction contextTokens',
    );

    const codexRes = await codexRuntime.compactSession!({
      connection: makeCodexConnection(fakeCodex),
      credentials: {},
      modelId: 'gpt-5.4',
      handle: formatCodexHandle(TEST_CODEX_FINGERPRINT, 'thread-c1'),
      signal: new AbortController().signal,
    });
    assert.equal(codexRes.status, 'compacted');
    assert.equal(codexRes.usage?.outputTokens, 1200);
    assert.equal(
      codexRes.usage?.contextTokens,
      undefined,
      'Codex compact usage must omit pre-compaction contextTokens',
    );
  } finally {
    claudeRuntime.close?.();
    codexRuntime.close?.();
    await processes.close();
    rmSync(base, { recursive: true, force: true });
  }
});

// ============================================================================
// 6. R8-P1-6 & R8-P2-3: Claude steer lifecycle, priority: "now", reply/finishing queue fallback
// ============================================================================

test('R8-P1-6 & R8-P2-3: Claude native client injects priority:now while thinking, omits it during tool execution, and returns ok:false during reply or final message_stop', async () => {
  const base = mkdtempSync(join(tmpdir(), 'tidehand-r8-steer-'));
  const receivedFrames: Data[] = [];
  const fakeCli = writeFakeCli(
    base,
    'fake-claude-steer',
    `
const { createInterface } = require('node:readline');
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'user') {
    const text = typeof msg.message?.content === 'string' ? msg.message.content : '';
    if (text === 'initial') {
      // Step 1: enter working (thinking) and emit reasoning delta so host knows step is 'working'
      process.stdout.write(JSON.stringify({ type: 'stream_event', event: { type: 'message_start' } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'thinking' } } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'thinking...' } } }) + '\\n');
    } else if (text === 'steer-working') {
      // Tool-use step followed by message_stop (tool execution in progress; NOT turn finishing)
      process.stdout.write(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'tool_use' } } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'stream_event', event: { type: 'message_stop' } }) + '\\n');
    } else if (text === 'steer-during-tool') {
      // Final step: visible reply text -> message_stop (turnFinishing = true) -> result
      process.stdout.write(JSON.stringify({ type: 'stream_event', event: { type: 'message_start' } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'text' } } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'final reply' } } }) + '\\n');
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ type: 'stream_event', event: { type: 'message_stop' } }) + '\\n');
        setTimeout(() => {
          process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'final reply' }) + '\\n');
          rl.close();
        }, 60);
      }, 60);
    }
  }
});
`,
  );

  const processes = new ChildProcesses();
  const originalStart = processes.start.bind(processes);
  processes.start = (command, args, cwd, env) => {
    const child = originalStart(command, args, cwd, env);
    const origWrite = child.stdin.write.bind(child.stdin);
    child.stdin.write = ((chunk: unknown, ...rest: unknown[]) => {
      for (const line of String(chunk).split('\n').filter(Boolean)) {
        try {
          const parsed = JSON.parse(line) as Data;
          if (parsed.type === 'user') receivedFrames.push(parsed);
        } catch {
          // ignore
        }
      }
      return (origWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof child.stdin.write;
    return child;
  };

  const client = createNativeClaudeClient({
    processes,
    binary: fakeCli,
    defaultCwd: base,
    workDir: base,
    env: process.env,
  });

  try {
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    let sentWorkingSteer = false;
    let sentToolSteer = false;
    const replySteerResults: boolean[] = [];
    const finishingSteerResults: boolean[] = [];

    client.notify = (event) => {
      if (event.type === 'reasoning' && !sentWorkingSteer) {
        sentWorkingSteer = true;
        // Currently in `working` step: steer must be sent immediately with `priority: 'now'`.
        void client.call('steer', { prompt: 'steer-working' }).then((res) => {
          assert.equal(res.ok, true);
        });
      }
      if (event.type === 'tool_boundary' && !sentToolSteer) {
        sentToolSteer = true;
        // After tool_use + message_stop, tool execution is active: steer must succeed without priority: 'now' so active tools are not aborted.
        setTimeout(() => {
          void client.call('steer', { prompt: 'steer-during-tool' }).then((res) => {
            assert.equal(res.ok, true);
          });
        }, 20);
      }
      if (event.type === 'delta') {
        // Currently streaming visible reply: steer MUST return ok=false so run-steer-handlers queues it safely.
        void client.call('steer', { prompt: 'steer-during-reply' }).then((res) => {
          replySteerResults.push(Boolean(res.ok));
        });
        // After final message_stop (before result arrives): turnFinishing MUST also return ok=false.
        setTimeout(() => {
          void client.call('steer', { prompt: 'steer-during-finishing' }).then((res) => {
            finishingSteerResults.push(Boolean(res.ok));
          });
        }, 85);
      }
      if (event.type === 'completed') {
        resolveDone();
      }
    };

    // Before start, steer must return { ok: false }.
    assert.deepEqual(await client.call('steer', { prompt: 'too-early' }), { ok: false });

    await client.call('start', { prompt: 'initial', model: 'claude-sonnet-5' });
    await done;

    // After result/completion, steer must return { ok: false }.
    assert.deepEqual(await client.call('steer', { prompt: 'too-late' }), { ok: false });

    assert.deepEqual(replySteerResults, [false], 'Steer during visible reply must return ok:false for queue fallback');
    assert.deepEqual(
      finishingSteerResults,
      [false],
      'Steer during post-message_stop finishing window must return ok:false',
    );

    const steers = receivedFrames.slice(1).map((f) => ({
      content: (f.message as Data).content,
      priority: f.priority ?? null,
    }));
    assert.deepEqual(steers, [
      { content: 'steer-working', priority: 'now' },
      { content: 'steer-during-tool', priority: null },
    ]);
  } finally {
    client.close();
    await processes.close();
    rmSync(base, { recursive: true, force: true });
  }
});

// ============================================================================
// 7. R8-P2-5: MCP `image` content passthrough in Codex & ACP HTTP MCP Bridge
// ============================================================================

test('R8-P2-5: mcp-result-format, ACP HTTP MCP bridge, and Codex dynamic tool call pass through MCP image blocks natively', async () => {
  const sampleBase64 = Buffer.from('fake-png-bytes').toString('base64');
  const mcpImageResult = {
    content: [
      { type: 'text', text: 'Screenshot captured' },
      { type: 'image', data: sampleBase64, mimeType: 'image/png' },
    ],
  };

  assert.deepEqual(extractMcpContentItems(mcpImageResult), [
    { type: 'text', text: 'Screenshot captured' },
    { type: 'image', data: sampleBase64, mimeType: 'image/png' },
  ]);
  assert.deepEqual(formatMcpBridgeContent(mcpImageResult), [
    { type: 'text', text: 'Screenshot captured' },
    { type: 'image', data: sampleBase64, mimeType: 'image/png' },
  ]);
  assert.deepEqual(formatCodexToolContentItems(mcpImageResult), [
    { type: 'inputText', text: 'Screenshot captured' },
    { type: 'inputImage', imageUrl: `data:image/png;base64,${sampleBase64}` },
  ]);

  // Non-image structured results preserve exact JSON serialization (including objects with string `content`).
  const fileReadResult = { path: '/ws/a.txt', content: 'hello world' };
  assert.equal(extractMcpContentItems(fileReadResult), undefined);
  assert.deepEqual(formatMcpBridgeContent(fileReadResult), [{ type: 'text', text: JSON.stringify(fileReadResult) }]);
  assert.deepEqual(formatCodexToolContentItems(fileReadResult), [
    { type: 'inputText', text: JSON.stringify(fileReadResult) },
  ]);

  // End-to-end verification through ACP HTTP MCP bridge `tools/call`.
  const bridge = await createAcpToolBridge({
    signal: new AbortController().signal,
    tools: [
      {
        name: 'take_screenshot',
        description: 'Capture screenshot',
        inputSchema: { type: 'object', properties: {} },
      },
    ],
    callTool: async () => mcpImageResult,
  });

  const base = mkdtempSync(join(tmpdir(), 'tidehand-r8-codex-img-'));
  const codexToolResponseFile = join(base, 'codex-tool-response.json');
  const fakeCodex = writeFakeCli(
    base,
    'fake-codex-img',
    `
const { writeFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let threadId = 'thread-img-1';
let turnId = 'turn-img-1';
let exposedToolName = 'take_screenshot';
rl.on('line', (line) => {
  const frame = JSON.parse(line);
  if (frame.method === 'initialize') {
    send({ jsonrpc: '2.0', id: frame.id, result: { serverInfo: { name: 'fake-codex' } } });
  } else if (frame.method === 'account/read') {
    send({ jsonrpc: '2.0', id: frame.id, result: { account: { type: 'chatgpt', email: 'owner@example.com' } } });
  } else if (frame.method === 'thread/start') {
    if (Array.isArray(frame.params?.dynamicTools) && frame.params.dynamicTools[0]?.name) {
      exposedToolName = frame.params.dynamicTools[0].name;
    }
    send({ jsonrpc: '2.0', id: frame.id, result: { thread: { id: threadId, ephemeral: true }, activePermissionProfile: { id: 'tidehand-restricted' } } });
  } else if (frame.method === 'turn/start') {
    send({ jsonrpc: '2.0', id: frame.id, result: { turn: { id: turnId } } });
    send({
      jsonrpc: '2.0',
      id: 99,
      method: 'item/tool/call',
      params: { threadId, turnId, callId: 'call-img-1', tool: exposedToolName, arguments: {} },
    });
  } else if (frame.id === 99 && frame.result) {
    writeFileSync(${JSON.stringify(codexToolResponseFile)}, JSON.stringify(frame.result));
    send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'msg-1', delta: 'Saw image' } });
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId, turnId, turn: { id: turnId, status: 'completed' } } });
  }
});
`,
  );

  const processes = new ChildProcesses();
  const codexRuntime = createCodex(processes, join(base, 'codex-profiles'));
  try {
    const res = await fetch(bridge.mcpUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${bridge.token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: bridge.exposedNameFor('take_screenshot'), arguments: {} },
      }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { result: { content: Data[] } };
    assert.deepEqual(body.result.content, [
      { type: 'text', text: 'Screenshot captured' },
      { type: 'image', data: sampleBase64, mimeType: 'image/png' },
    ]);

    const codexOut = await codexRuntime.run({
      connection: makeCodexConnection(fakeCodex),
      credentials: {},
      modelId: 'gpt-5.4',
      sessionMode: 'new_ephemeral',
      messages: [{ role: 'user', content: 'take screenshot' }],
      tools: [
        {
          name: 'take_screenshot',
          description: 'Capture screenshot',
          inputSchema: { type: 'object', properties: {} },
        },
      ],
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      callTool: async () => mcpImageResult,
      ask: async () => ({}),
    } as RuntimeInput);
    assert.equal(codexOut.text, 'Saw image');
    const codexToolRes = JSON.parse(readFileSync(codexToolResponseFile, 'utf8')) as {
      success: boolean;
      contentItems: Data[];
    };
    assert.equal(codexToolRes.success, true);
    assert.deepEqual(codexToolRes.contentItems, [
      { type: 'inputText', text: 'Screenshot captured' },
      { type: 'inputImage', imageUrl: `data:image/png;base64,${sampleBase64}` },
    ]);
  } finally {
    bridge.close();
    codexRuntime.close?.();
    await processes.close();
    rmSync(base, { recursive: true, force: true });
  }
});
