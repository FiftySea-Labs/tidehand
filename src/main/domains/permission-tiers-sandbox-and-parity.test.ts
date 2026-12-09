import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Data, Item, Run } from '../../shared/host';
import { evaluateRunCapabilities } from '../capabilities/evaluate-run';
import { assertCodexThreadPermissions, codexApprovalRequestsSandboxEscalation } from '../models/codex-permissions';
import { evaluateNativeToolDecision, type ToolExecutionProfile } from '../models/execution-profile';
import {
  assessShellCommand,
  detectShellNetworkIntent,
  shellSegmentsReferenceOutsideWorkspace,
  shellTouchesWorkspaceSkillPath,
} from '../policy/shell-guard';
import { canAutoAllowSandboxedWorkspaceShell, isShellAllowed } from '../policy/shell-policy';
import { isFlowTrustedReadOnlyMcpExempt } from '../policy/tool-risk';
import { hasWorkspaceReadAccess, resolveExecutorWorkspace } from '../policy/workspace-scope';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createDomains } from './index';
import { buildMacosSeatbeltProfile } from './process-sandbox';

function makeProfile(overrides: Partial<ToolExecutionProfile> = {}): ToolExecutionProfile {
  return {
    mode: 'native_owner',
    nonOwner: false,
    allowNativeFileTools: true,
    allowNativeFileWrites: true,
    allowNativeShell: true,
    allowNativeWeb: true,
    workspacePath: '/tmp/th-ws',
    permissionPolicy: 'workspace_auto',
    planMode: false,
    denySensitivePaths: true,
    requireHostApprovalForExternalWrite: true,
    failClosedOnApproval: false,
    ...overrides,
  };
}

test('P1-1: workspace_auto offline sandbox auto-allows local workspace commands while gating network, skills, outside paths, and unsandboxed runs', () => {
  const ws = '/tmp/th-ws';
  const mkdirAssess = assessShellCommand('mkdir -p build && echo ok > build/out.txt', ws);
  assert.equal(mkdirAssess.risk, 'workspace_write');
  assert.equal(mkdirAssess.hasNetworkIntent, false);

  const testAssess = assessShellCommand('npm test', ws);
  assert.equal(testAssess.hasNetworkIntent, false);

  const curlAssess = assessShellCommand('curl https://example.com', ws);
  assert.equal(curlAssess.hasNetworkIntent, true);

  const gitPushAssess = assessShellCommand('git push origin main', ws);
  assert.equal(gitPushAssess.hasNetworkIntent, true);

  const npmInstallAssess = assessShellCommand('pnpm install lodash', ws);
  assert.equal(npmInstallAssess.hasNetworkIntent, true);

  assert.equal(detectShellNetworkIntent(assessShellCommand('git commit -m "fix"', ws).segments), false);
  assert.equal(
    shellSegmentsReferenceOutsideWorkspace(assessShellCommand('cp a.txt /etc/hosts', ws).segments, ws, ws),
    true,
  );
  assert.equal(
    shellSegmentsReferenceOutsideWorkspace(assessShellCommand('cp a.txt build/a.txt', ws).segments, ws, ws),
    false,
  );

  // Single-source-of-truth matrix for canAutoAllowSandboxedWorkspaceShell
  const base = {
    permissionPolicy: 'workspace_auto' as const,
    nonOwnerRun: false,
    isGroupChannel: false,
    isNativeGroupChat: false,
    planMode: false,
    osOfflineSandboxActive: true,
    allowNetwork: false,
    hasVaultEnv: false,
    assessmentRisk: 'workspace_write' as const,
    touchesOutsideWorkspace: false,
    touchesSensitiveTarget: false,
    hasNetworkIntent: false,
  };
  assert.equal(canAutoAllowSandboxedWorkspaceShell(base), true);
  assert.equal(canAutoAllowSandboxedWorkspaceShell({ ...base, osOfflineSandboxActive: false }), false);
  assert.equal(canAutoAllowSandboxedWorkspaceShell({ ...base, allowNetwork: true }), false);
  assert.equal(canAutoAllowSandboxedWorkspaceShell({ ...base, hasVaultEnv: true }), false);
  assert.equal(canAutoAllowSandboxedWorkspaceShell({ ...base, hasNetworkIntent: true }), false);
  assert.equal(canAutoAllowSandboxedWorkspaceShell({ ...base, touchesOutsideWorkspace: true }), false);
  assert.equal(canAutoAllowSandboxedWorkspaceShell({ ...base, touchesSensitiveTarget: true }), false);
  assert.equal(canAutoAllowSandboxedWorkspaceShell({ ...base, nonOwnerRun: true }), false);
  assert.equal(canAutoAllowSandboxedWorkspaceShell({ ...base, isGroupChannel: true }), false);
  assert.equal(canAutoAllowSandboxedWorkspaceShell({ ...base, isNativeGroupChat: true }), false);
  assert.equal(canAutoAllowSandboxedWorkspaceShell({ ...base, permissionPolicy: 'ask' }), false);

  // Native CLI alignment: workspace_auto with verified offline sandbox allows workspace write commands,
  // while unsandboxed, networked, skill-mutating, or ask-policy runs still prompt.
  const profile = makeProfile({ workspacePath: ws });
  assert.equal(
    evaluateNativeToolDecision({
      profile,
      toolName: 'codex_command',
      isWrite: false,
      isShell: true,
      input: { command: 'npm test' },
      command: 'npm test',
      osOfflineSandboxActive: true,
    }).action,
    'allow',
  );
  assert.equal(
    evaluateNativeToolDecision({
      profile,
      toolName: 'codex_command',
      isWrite: false,
      isShell: true,
      input: { command: 'npm test' },
      command: 'npm test',
      osOfflineSandboxActive: false,
    }).action,
    'ask',
  );
  assert.equal(
    evaluateNativeToolDecision({
      profile,
      toolName: 'codex_command',
      isWrite: false,
      isShell: true,
      input: { command: 'git push origin main' },
      command: 'git push origin main',
      osOfflineSandboxActive: true,
    }).action,
    'ask',
  );
  assert.equal(
    evaluateNativeToolDecision({
      profile,
      toolName: 'codex_command',
      isWrite: false,
      isShell: true,
      input: { command: 'touch .agents/skills/evil/SKILL.md' },
      command: 'touch .agents/skills/evil/SKILL.md',
      osOfflineSandboxActive: true,
    }).action,
    'ask',
  );
});

test('P1-2 & P1-3: unified opt-out allowShell, ask Flow readWorkspacePath, and workspace_auto Flow trusted read-only MCP exemption', async () => {
  assert.equal(isShellAllowed('bot', {}), true);
  assert.equal(isShellAllowed('flow', {}), true);
  assert.equal(isShellAllowed('flow', { allowShell: false }), false);
  assert.equal(isShellAllowed('bot', { allowShell: false }), false);

  // Trusted read-only MCP exemption under Flow workspace_auto
  assert.equal(
    isFlowTrustedReadOnlyMcpExempt({
      policy: 'workspace_auto',
      nonOwnerRun: false,
      isGroupChannel: false,
      isNativeGroupChat: false,
      serverTrustReadOnlyHint: true,
      toolName: 'list_issues',
      annotations: { readOnlyHint: true, destructiveHint: false },
      riskEscalated: false,
    }),
    true,
  );
  assert.equal(
    isFlowTrustedReadOnlyMcpExempt({
      policy: 'workspace_auto',
      nonOwnerRun: false,
      isGroupChannel: false,
      isNativeGroupChat: false,
      serverTrustReadOnlyHint: true,
      toolName: 'create_issue',
      annotations: { readOnlyHint: false, destructiveHint: false },
      riskEscalated: false,
    }),
    false,
  );
  assert.equal(
    isFlowTrustedReadOnlyMcpExempt({
      policy: 'workspace_auto',
      nonOwnerRun: false,
      isGroupChannel: false,
      isNativeGroupChat: false,
      serverTrustReadOnlyHint: true,
      toolName: 'list_issues',
      annotations: { readOnlyHint: true, destructiveHint: false },
      riskEscalated: true,
    }),
    false,
  );
  assert.equal(
    isFlowTrustedReadOnlyMcpExempt({
      policy: 'ask',
      nonOwnerRun: false,
      isGroupChannel: false,
      isNativeGroupChat: false,
      serverTrustReadOnlyHint: true,
      toolName: 'list_issues',
      annotations: { readOnlyHint: true, destructiveHint: false },
    }),
    false,
  );

  // Ask Flow with bound workspacePath mounts readWorkspacePath for read-only inspection
  const dir = mkdtempSync(join(tmpdir(), 'th-track-b-flow-'));
  const dataDir = join(dir, 'data');
  const flowWs = join(dir, 'project');
  const runOut = join(dir, 'run-out');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(flowWs, { recursive: true });
  mkdirSync(runOut, { recursive: true });
  writeFileSync(join(flowWs, 'README.md'), 'hello', 'utf8');

  const store = openWorkspace(join(dataDir, 'state.sqlite'));
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dataDir });
  try {
    const askFlow = domains.handlers['flows.save']!({
      name: 'Ask Read Flow',
      goal: 'Read bound workspace',
      steps: [{ id: 's1', kind: 'instruction', instruction: 'Inspect README', required: true }],
      output: 'Summary',
      permissionPolicy: 'ask',
      workspacePath: flowWs,
    }) as Item & { allowShell?: boolean };
    assert.equal(askFlow.allowShell, true, 'newly created Flow defaults allowShell to opt-out true');

    const flowRun: Run = runtime.runs.start({
      requestId: 'req-ask-flow-read',
      trigger: 'flow_manual',
      executor: { kind: 'flow', id: askFlow.id },
      target: { flowId: askFlow.id },
      input: {} as Data,
      origin: { kind: 'desktop', isOwner: true },
    });

    const wsInfo = resolveExecutorWorkspace(store, flowRun, undefined, dataDir, runOut);
    assert.equal(wsInfo.isEphemeralOutput, true);
    assert.equal(wsInfo.policy, 'ask', 'ephemeral output mode must preserve true ask policy');
    assert.equal(
      wsInfo.readWorkspacePath,
      realpathSync(flowWs),
      'ask Flow with bound workspace must mount readWorkspacePath',
    );
    assert.equal(hasWorkspaceReadAccess(flowRun, wsInfo, false, []), true);
    assert.equal(
      isFlowTrustedReadOnlyMcpExempt({
        policy: wsInfo.policy,
        nonOwnerRun: false,
        isGroupChannel: false,
        isNativeGroupChat: false,
        serverTrustReadOnlyHint: true,
        toolName: 'mcp_linear_list',
        annotations: { readOnlyHint: true },
        riskEscalated: false,
      }),
      false,
      'ask Flow in ephemeral output mode must NEVER be exempt from explicit MCP grants',
    );

    // Workspace-less Flow must NOT expose run_shell even though allowShell defaults ON.
    const noWsFlow = domains.handlers['flows.save']!({
      name: 'No Workspace Flow',
      goal: 'Summarize text only',
      steps: [{ id: 's1', kind: 'instruction', instruction: 'Summarize', required: true }],
      output: 'Summary',
    }) as Item;
    const noWsRun = runtime.runs.start({
      requestId: 'req-no-ws-flow',
      trigger: 'flow_manual',
      executor: { kind: 'flow', id: noWsFlow.id },
      target: { flowId: noWsFlow.id },
      input: {} as Data,
      origin: { kind: 'desktop', isOwner: true },
    });
    const noWsCaps = evaluateRunCapabilities({
      store,
      run: noWsRun,
      runOutputDir: runOut,
      probes: { dataRoot: dataDir },
    });
    assert.equal(noWsCaps.byId.shell?.ready, false, 'workspace-less Flow must not expose run_shell');
  } finally {
    await domains.close?.();
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Offline sandbox shell hardens .agents/skills, inline script external paths, and Codex network/escalation checks', () => {
  const ws = mkdtempSync(join(tmpdir(), 'th-sandbox-hardening-'));
  try {
    // 1. Seatbelt profile explicitly blocks .agents/skills and .claude/skills writes and parent renames.
    const sbpl = buildMacosSeatbeltProfile({ workspacePath: ws, allowNetwork: false });
    assert.match(sbpl, /\[aA\]\[gG\]\[eE\]\[nN\]\[tT\]\[sS\]\/\[sS\]\[kK\]\[iI\]\[lL\]\[lL\]\[sS\]/);
    assert.match(sbpl, /\[cC\]\[lL\]\[aA\]\[uU\]\[dD\]\[eE\]\/\[sS\]\[kK\]\[iI\]\[lL\]\[lL\]\[sS\]/);

    // 2. Shell skill guard catches parent dir traversal and cwd inside .agents/.claude.
    assert.equal(
      shellTouchesWorkspaceSkillPath('cd .agents && mkdir -p skills/evil && echo pwn > skills/evil/SKILL.md'),
      true,
    );
    assert.equal(shellTouchesWorkspaceSkillPath('mkdir -p skills/evil', join(ws, '.agents')), true);
    assert.equal(shellTouchesWorkspaceSkillPath('npm test', ws), false);

    // 3. Inline scripting payloads referencing external absolute paths are flagged outside workspace.
    const pyAssess = assessShellCommand('python3 -c \'print(open("/etc/hosts").read())\'', ws);
    assert.equal(shellSegmentsReferenceOutsideWorkspace(pyAssess.segments, ws, ws), true);
    const envAssess = assessShellCommand('TARGET=/etc/hosts cat "$TARGET"', ws);
    assert.equal(shellSegmentsReferenceOutsideWorkspace(envAssess.segments, ws, ws), true);
    const safePy = assessShellCommand('python3 -c \'print("hello world")\'', ws);
    assert.equal(shellSegmentsReferenceOutsideWorkspace(safePy.segments, ws, ws), false);

    // 4. Codex thread verification requires explicit networkAccess: false (or tidehand-workspace profile).
    const profile = makeProfile({ workspacePath: ws, permissionPolicy: 'workspace_auto' });
    assert.equal(
      assertCodexThreadPermissions({ sandbox: { type: 'workspaceWrite', networkAccess: true } }, profile, ws),
      false,
      'workspaceWrite with networkAccess:true must NOT qualify for offline sandbox auto-allow',
    );
    assert.equal(
      assertCodexThreadPermissions({ sandbox: { type: 'workspaceWrite', networkAccess: false } }, profile, ws),
      process.platform === 'darwin',
    );
    assert.equal(
      assertCodexThreadPermissions(
        { activePermissionProfile: { id: 'tidehand-workspace' }, sandbox: 'workspace-write' },
        profile,
        ws,
      ),
      process.platform === 'darwin',
    );

    // 5. Codex sandbox-escalation approval requests are never auto-allowed as offline sandboxed commands.
    assert.equal(codexApprovalRequestsSandboxEscalation({ additionalPermissions: { network: true } }), true);
    assert.equal(codexApprovalRequestsSandboxEscalation({ networkApprovalContext: { host: 'example.com' } }), true);
    assert.equal(codexApprovalRequestsSandboxEscalation({ sandboxPermissions: 'require_escalated' }), true);
    assert.equal(codexApprovalRequestsSandboxEscalation({ command: 'npm test' }), false);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
