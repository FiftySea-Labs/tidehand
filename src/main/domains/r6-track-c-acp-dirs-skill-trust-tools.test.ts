import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { REMOTE_ACTION_CONTRACTS, WORKSPACE_SKILL_TRUST_CAPABILITY } from '@tidehand/remote-protocol';
import type { Data, Execution, HostResponse, Item, PreparedRun, Run, Runs } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { createAcpPermissionGate } from '../models/acp/permission-gate';
import { antigravityProfiles } from '../models/antigravity-profile';
import { createAntigravityQuotaReader } from '../models/antigravity-quota';
import { codexThreadPermissions } from '../models/codex-permissions';
import { evaluateNativeToolDecision, isWithinAnyDir, type ToolExecutionProfile } from '../models/execution-profile';
import { ChildProcesses } from '../models/process';
import type { Connection } from '../models/types';
import { consumeRunMcpAuthRequired } from '../policy/run-guardrails';
import { createRemoteAclEnforcer, createRemoteAclStore, OWNER_PRINCIPAL_ID, RPC_ACL_POLICIES } from '../remote/acl';
import { createRemoteEventBus } from '../remote/event-bus';
import { createRemoteGateway, type RemoteDeviceContext } from '../remote/gateway';
import { projectRemoteResult } from '../remote/projector';
import { openWorkspace } from '../storage/sqlite';
import { createMcp } from './mcp';
import { createApprovalRules } from './approval-rules';
import { mcpAuthRequiredSourceProvider } from './mcp-auth-inbox-source';
import { createCalls } from './object-calls';
import {
  canonicalWorkspaceTrustRoot,
  requireUntrustedWorkspaceSkillApproval,
  workspaceSkillSessionScopeKey,
} from './skill-learning-tools';
import { executeSkillLifecycleTool, READ_SKILL_FILE_SPEC, READ_SKILL_SPEC } from './skill-lifecycle-tools';
import { createSkills } from './skills';
import { createApprovalService } from '../tools/approval-service';
import { executeInvokeFlowTool } from './tools/flow-runtime-tools';
import { createSecurityStampValidator } from './tools/security-stamps';
import {
  isAllowedFlowToolStepName,
  isPlanModeReadOnlyTool,
  isReadOnlyFlowToolStepTarget,
} from './tools/tool-allowlists';

function memorySecrets(): NonNullable<Parameters<typeof createMcp>[1]> {
  const map = new Map<string, string>();
  return {
    get: async (key: string) => map.get(key),
    set: async (key: string, value: string) => {
      map.set(key, value);
    },
    remove: async (key: string) => {
      map.delete(key);
    },
  };
}

function makeExecution(run: Run, prepared: PreparedRun): Execution {
  return {
    run,
    attempt: () => 'attempt-1',
    prepared,
    signal: new AbortController().signal,
    phase: () => {},
    delta: () => {},
    ask: async () => ({ decision: 'allow' }),
    callTool: async () => ({}),
  };
}

// ---------------------------------------------------------------------------
// 1. R6-19: Extra readOnlyDirs & writableDirs in evaluateNativeToolDecision
//    and cross-harness parity (ACP, Claude, Codex)
// ---------------------------------------------------------------------------

test('R6-19: isWithinAnyDir & evaluateNativeToolDecision honor readOnlyDirs and writableDirs while preserving safety floors across ACP/Claude/Codex', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-r6-19-dirs-'));
  const workspace = join(root, 'workspace');
  const readOnlyDir = join(root, 'shared-ro');
  const writableDir = join(root, 'shared-rw');
  const lockedSubDir = join(writableDir, 'locked-ro');
  const outsideDir = join(root, 'outside');
  const dataRoot = join(root, 'host-data');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(readOnlyDir, { recursive: true });
  mkdirSync(writableDir, { recursive: true });
  mkdirSync(lockedSubDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  mkdirSync(dataRoot, { recursive: true });

  const roFile = join(readOnlyDir, 'spec.md');
  const rwFile = join(writableDir, 'notes.md');
  const lockedFile = join(lockedSubDir, 'frozen.md');
  const outsideFile = join(outsideDir, 'other.txt');
  const escapeLink = join(readOnlyDir, 'escape-link.txt');
  const rwSkillFile = join(writableDir, '.agents', 'skills', 'injected', 'SKILL.md');
  const roDotEnv = join(readOnlyDir, '.env');
  const dataRootDb = join(dataRoot, 'tidehand.db');
  writeFileSync(roFile, 'spec', 'utf8');
  writeFileSync(rwFile, 'notes', 'utf8');
  writeFileSync(lockedFile, 'frozen', 'utf8');
  writeFileSync(outsideFile, 'secret', 'utf8');
  symlinkSync(outsideFile, escapeLink);

  try {
    // 1. Symlink-safe isWithinAnyDir allows real children and rejects symlink escapes.
    assert.equal(isWithinAnyDir(roFile, [readOnlyDir, writableDir]), true);
    assert.equal(isWithinAnyDir(escapeLink, [readOnlyDir, writableDir]), false);
    assert.equal(isWithinAnyDir(outsideFile, [readOnlyDir, writableDir]), false);

    const confinedProfile: ToolExecutionProfile = {
      mode: 'native_confined_workspace',
      nonOwner: false,
      allowNativeFileTools: true,
      allowNativeShell: false,
      allowNativeWeb: false,
      workspacePath: workspace,
      permissionPolicy: 'workspace_auto',
      planMode: false,
      denySensitivePaths: true,
      requireHostApprovalForExternalWrite: true,
      failClosedOnApproval: true,
      dataRoot,
      readOnlyDirs: [readOnlyDir, lockedSubDir],
      writableDirs: [writableDir],
    };

    // 2. Reads in readOnlyDirs and writableDirs succeed in confined mode without false denies.
    assert.equal(
      evaluateNativeToolDecision({
        profile: confinedProfile,
        toolName: 'Read',
        isWrite: false,
        isShell: false,
        input: { file_path: roFile },
      }).action,
      'allow',
    );
    assert.equal(
      evaluateNativeToolDecision({
        profile: confinedProfile,
        toolName: 'Read',
        isWrite: false,
        isShell: false,
        input: { file_path: rwFile },
      }).action,
      'allow',
    );

    // 3. Writes in writableDirs succeed; writes in readOnlyDirs or nested lockedSubDir escalate to
    //    'ask' (high risk) so approvalService.approveNativeTool fails closed and records telemetry.
    assert.equal(
      evaluateNativeToolDecision({
        profile: confinedProfile,
        toolName: 'Write',
        isWrite: true,
        isShell: false,
        input: { file_path: rwFile },
      }).action,
      'allow',
    );
    assert.equal(
      evaluateNativeToolDecision({
        profile: confinedProfile,
        toolName: 'Write',
        isWrite: true,
        isShell: false,
        input: { file_path: roFile },
      }).action,
      'ask',
    );
    assert.equal(
      evaluateNativeToolDecision({
        profile: confinedProfile,
        toolName: 'Write',
        isWrite: true,
        isShell: false,
        input: { file_path: lockedFile },
      }).action,
      'ask',
    );

    // 4. Interactive owner profile asks (never silently allows) on writes into readOnlyDirs,
    //    and preserves sensitive path, dataRoot, and workspace skill config write guards.
    const interactiveProfile: ToolExecutionProfile = {
      ...confinedProfile,
      mode: 'native_owner',
      failClosedOnApproval: false,
    };
    const writeToRoInteractive = evaluateNativeToolDecision({
      profile: interactiveProfile,
      toolName: 'Write',
      isWrite: true,
      isShell: false,
      input: { file_path: roFile },
    });
    assert.equal(writeToRoInteractive.action, 'ask');
    assert.equal(writeToRoInteractive.riskLevel, 'high');

    const roDotEnvDecision = evaluateNativeToolDecision({
      profile: interactiveProfile,
      toolName: 'Read',
      isWrite: false,
      isShell: false,
      input: { file_path: roDotEnv },
    });
    assert.equal(
      roDotEnvDecision.action,
      'ask',
      'Sensitive .env inside readOnlyDirs prompts each time in Owner interactive mode',
    );
    assert.equal(roDotEnvDecision.riskLevel, 'high');
    assert.equal(roDotEnvDecision.sessionScopeKey, undefined);
    assert.equal(
      evaluateNativeToolDecision({
        profile: { ...interactiveProfile, readOnlyDirs: [dataRoot] },
        toolName: 'Read',
        isWrite: false,
        isShell: false,
        input: { file_path: dataRootDb },
      }).action,
      'deny',
      'dataRoot must stay hard-denied even if present in readOnlyDirs',
    );
    assert.equal(
      evaluateNativeToolDecision({
        profile: interactiveProfile,
        toolName: 'Write',
        isWrite: true,
        isShell: false,
        input: { file_path: rwSkillFile },
      }).action,
      'ask',
      'Writing .agents/skills inside writableDirs must still require approval',
    );

    // 5. ACP permission gate honors executionProfile.readOnlyDirs & writableDirs uniformly.
    const acpGate = createAcpPermissionGate({
      sessionId: 'sess-r6-19',
      cwd: workspace,
      signal: new AbortController().signal,
      allowedNativeTools: [/^(?:read_file|write_file)$/i],
      executionProfile: confinedProfile,
      dataRoot,
      holdIdle: () => () => {},
      ask: async () => ({}),
    });
    const acpReadRo = await acpGate.handleRequest('session/request_permission', {
      sessionId: 'sess-r6-19',
      toolCall: { toolCallId: 'tc-ro-read', name: 'read_file', kind: 'read', rawInput: { path: roFile } },
      options: [
        { optionId: 'allow_once', kind: 'allow_once' },
        { optionId: 'reject_once', kind: 'reject_once' },
      ],
    });
    assert.equal((acpReadRo.outcome as { optionId?: string }).optionId, 'allow_once');

    const acpWriteRw = await acpGate.handleRequest('session/request_permission', {
      sessionId: 'sess-r6-19',
      toolCall: { toolCallId: 'tc-rw-write', name: 'write_file', kind: 'write', rawInput: { path: rwFile } },
      options: [
        { optionId: 'allow_once', kind: 'allow_once' },
        { optionId: 'reject_once', kind: 'reject_once' },
      ],
    });
    assert.equal((acpWriteRw.outcome as { optionId?: string }).optionId, 'allow_once');

    const acpWriteRo = await acpGate.handleRequest('session/request_permission', {
      sessionId: 'sess-r6-19',
      toolCall: { toolCallId: 'tc-ro-write', name: 'write_file', kind: 'write', rawInput: { path: roFile } },
      options: [
        { optionId: 'allow_once', kind: 'allow_once' },
        { optionId: 'reject_once', kind: 'reject_once' },
      ],
    });
    assert.equal((acpWriteRo.outcome as { optionId?: string }).optionId, 'reject_once');
    acpGate.dispose();

    // 6. Codex permission profile projects readOnlyDirs & writableDirs consistently with evaluateNativeToolDecision.
    const codexPerms = codexThreadPermissions(workspace, interactiveProfile, {
      platform: 'darwin',
      dataRoot,
    });
    const profileConfig = (codexPerms.config as Record<string, unknown>)['permissions.tidehand-workspace'] as {
      filesystem: Record<string, string>;
    };
    assert.equal(profileConfig.filesystem[readOnlyDir], 'read');
    assert.equal(profileConfig.filesystem[writableDir], 'write');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. R6-20: Workspace Skill Trust Full-Stack (listForExecutor, approval UX,
//    owner-only remote ACL & guardrails, projector path stripping)
// ---------------------------------------------------------------------------

test('R6-20: skills.listForExecutor reports trust metadata, approval passes sessionScopeKey + trusts on owner option, and skills.trustWorkspace is strictly owner-only over remote', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-r6-20-skill-trust-'));
  const dataRoot = join(root, 'data');
  const workspace = join(root, 'repo');
  const skillDir = join(workspace, '.agents', 'skills', 'repo-helper');
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(
    join(skillDir, 'SKILL.md'),
    ['---', 'name: Repo Helper', 'description: Repo workflow guide', '---', '', '# Repo Helper', 'Follow steps.'].join(
      '\n',
    ),
    'utf8',
  );
  writeFileSync(join(skillDir, 'notes.md'), 'Companion notes.', 'utf8');

  const store = openWorkspace(dataRoot);
  try {
    store.put(STORE_TABLES.bots, {
      id: 'bot-ws-trust',
      version: 1,
      name: 'Workspace Bot',
      role: 'Developer',
      workspacePath: workspace,
      permissionPolicy: 'workspace_auto',
      archived: false,
    });

    const skills = createSkills(store, {} as never, { dataRoot });

    // 1. listForExecutor returns workspaceTrusted=false, workspacePath, and workspaceSkillCount=1.
    const beforeList = skills.handlers['skills.listForExecutor']!({
      executor: { kind: 'bot', id: 'bot-ws-trust' },
    }) as {
      workspaceSkills: Array<{ id: string }>;
      workspaceTrusted?: boolean;
      workspacePath?: string;
      workspaceSkillCount?: number;
    };
    assert.equal(beforeList.workspaceTrusted, false);
    assert.equal(beforeList.workspacePath, workspace);
    assert.equal(beforeList.workspaceSkillCount, 1);
    const wsSkillId = beforeList.workspaceSkills[0]!.id;

    // 2. requireUntrustedWorkspaceSkillApproval passes sessionScopeKey and keeps untrusted on single allow,
    //    while trusting workspace when interactive owner approves with trustWorkspace: true.
    const capturedApproveOpts: Array<Record<string, unknown>> = [];
    let trustedViaCallback = false;
    await requireUntrustedWorkspaceSkillApproval({
      toolName: 'read_skill',
      skillId: wsSkillId,
      skillName: 'Repo Helper',
      origin: 'workspace',
      workspacePath: workspace,
      allowTrustWorkspace: false, // unattended / non-owner must NEVER trust workspace
      onTrustWorkspace: () => {
        trustedViaCallback = true;
      },
      approve: async (_toolName, _payload, opts) => {
        capturedApproveOpts.push((opts ?? {}) as Record<string, unknown>);
        opts?.onApproved?.({ decision: 'allow', trustWorkspace: true });
      },
    });
    assert.match(String(capturedApproveOpts[0]?.sessionScopeKey ?? ''), /^workspace_skill:/);
    assert.equal(trustedViaCallback, false, 'Non-owner / unattended approval must never mark workspace trusted');

    // 3. End-to-end executeSkillLifecycleTool (read_skill + read_skill_file):
    //    First call prompts with sessionScopeKey; approving with trustWorkspace: true marks workspace trusted,
    //    so subsequent read_skill_file runs without prompting!
    const execution = makeExecution(
      {
        id: 'run-skill-trust-1',
        status: 'running',
        lastSeq: 0,
        createdAt: Date.now(),
        text: '',
        request: {
          requestId: 'req-skill-trust-1',
          trigger: 'bot_message',
          executor: { kind: 'bot', id: 'bot-ws-trust' },
          target: { sessionId: 'sess-1' },
          origin: { kind: 'desktop', principalId: OWNER_PRINCIPAL_ID },
        },
      },
      {
        sessionMode: 'new_ephemeral',
        messages: [],
        tools: [],
      },
    );
    let approvalPrompts = 0;
    await executeSkillLifecycleTool({
      store,
      execution,
      name: READ_SKILL_SPEC.name,
      input: { skillId: wsSkillId },
      intent: () => {},
      nonOwnerRun: false,
      directApplyAllowed: true,
      dataRoot,
      skills,
      approve: async (_toolName, _payload, opts) => {
        approvalPrompts += 1;
        assert.ok(opts?.sessionScopeKey?.startsWith('workspace_skill:'));
        opts?.onApproved?.({ decision: 'allow', trustWorkspace: true });
      },
    });
    assert.equal(approvalPrompts, 1);
    assert.equal(skills.isWorkspaceSkillTrusted(workspace), true);

    await executeSkillLifecycleTool({
      store,
      execution,
      name: READ_SKILL_FILE_SPEC.name,
      input: { skillId: wsSkillId, path: 'notes.md' },
      intent: () => {},
      nonOwnerRun: false,
      directApplyAllowed: true,
      dataRoot,
      skills,
      approve: async () => {
        approvalPrompts += 1;
      },
    });
    assert.equal(approvalPrompts, 1, 'Trusted workspace must not prompt again for read_skill_file');

    const afterTrustList = skills.handlers['skills.listForExecutor']!({
      executor: { kind: 'bot', id: 'bot-ws-trust' },
    }) as { workspaceTrusted?: boolean; workspaceSkillCount?: number };
    assert.equal(afterTrustList.workspaceTrusted, true);
    assert.equal(afterTrustList.workspaceSkillCount, 1);

    // 4. Remote ACL, guardrails, and projector verification for skills.trustWorkspace.
    assert.equal(REMOTE_ACTION_CONTRACTS['skills.trustWorkspace']?.kind, 'write');
    assert.equal(RPC_ACL_POLICIES['skills.trustWorkspace']?.kind, 'owner_only');

    const aclStore = createRemoteAclStore(store);
    const enforcer = createRemoteAclEnforcer({ store, aclStore });
    const member = aclStore.savePrincipal({
      displayName: 'Member',
      preset: 'custom',
      bots: { defaultMode: 'none', grants: { 'bot-ws-trust': 'chat_shared' }, canCreateDedicatedBot: false },
      groups: { defaultMode: 'none', grants: {} },
      flows: { defaultMode: 'none', grants: {} },
      capabilities: {},
    });
    assert.equal(
      enforcer.authorizeRpc(member, 'skills.trustWorkspace', {
        executor: { kind: 'bot', id: 'bot-ws-trust' },
        trusted: true,
      }).allowed,
      false,
    );

    const eventBus = createRemoteEventBus({ store, aclStore });
    const gateway = createRemoteGateway({
      store,
      aclStore,
      eventBus,
      hostVersion: '0.2.0',
      getHostIdentity: async () => ({ hostId: 'host-1', hostName: 'Host' }),
      isEnabled: () => true,
      invokeHostAction: async (action, input = {}): Promise<HostResponse> => {
        const handler = skills.handlers[action];
        if (!handler) return { ok: false, error: { code: 'UNKNOWN_ACTION' } };
        return { ok: true, value: await handler(input) };
      },
    });

    const ownerDevice: RemoteDeviceContext = {
      deviceId: 'dev-owner',
      deviceName: 'Owner Phone',
      platform: 'ios',
      principalId: OWNER_PRINCIPAL_ID,
      clientKind: 'mobile',
      transportMode: 'lan',
      capabilities: new Set(['capabilities-manage-v1', WORKSPACE_SKILL_TRUST_CAPABILITY]),
    };
    const legacyOwnerDevice: RemoteDeviceContext = {
      ...ownerDevice,
      deviceId: 'dev-owner-legacy',
      capabilities: new Set(['capabilities-manage-v1']),
    };
    const memberDevice: RemoteDeviceContext = {
      ...ownerDevice,
      deviceId: 'dev-member',
      principalId: member.id,
    };

    // Legacy client/host lacking dedicated workspace-skill-trust-v1 capability is rejected cleanly.
    assert.equal(REMOTE_ACTION_CONTRACTS['skills.trustWorkspace']?.capability, WORKSPACE_SKILL_TRUST_CAPABILITY);
    const legacyCapRes = await gateway.dispatchInvoke(legacyOwnerDevice, 'skills.trustWorkspace', {
      executor: { kind: 'bot', id: 'bot-ws-trust' },
      trusted: false,
      confirmedHighRisk: true,
    });
    assert.equal(legacyCapRes.ok, false);
    if (!legacyCapRes.ok) assert.equal(legacyCapRes.error.code, 'REMOTE_ACTION_NOT_ALLOWED');

    // Non-owner is rejected by gateway ACL.
    const memberRes = await gateway.dispatchInvoke(memberDevice, 'skills.trustWorkspace', {
      executor: { kind: 'bot', id: 'bot-ws-trust' },
      trusted: false,
      confirmedHighRisk: true,
    });
    assert.equal(memberRes.ok, false);

    // Raw workspacePath over remote is L0-blocked by guardrails.
    const rawPathRes = await gateway.dispatchInvoke(ownerDevice, 'skills.trustWorkspace', {
      workspacePath: workspace,
      trusted: false,
      confirmedHighRisk: true,
    });
    assert.equal(rawPathRes.ok, false);

    // Missing confirmedHighRisk fails L1 guardrail.
    const unconfirmedRes = await gateway.dispatchInvoke(ownerDevice, 'skills.trustWorkspace', {
      executor: { kind: 'bot', id: 'bot-ws-trust' },
      trusted: false,
    });
    assert.equal(unconfirmedRes.ok, false);
    if (!unconfirmedRes.ok) assert.equal(unconfirmedRes.error.code, 'HIGH_RISK_CONFIRMATION_REQUIRED');

    // Valid owner remote call using executor + confirmedHighRisk succeeds and projector strips host paths.
    const untrustRes = await gateway.dispatchInvoke(ownerDevice, 'skills.trustWorkspace', {
      executor: { kind: 'bot', id: 'bot-ws-trust' },
      trusted: false,
      confirmedHighRisk: true,
    });
    assert.equal(untrustRes.ok, true);
    if (untrustRes.ok) {
      assert.deepEqual(untrustRes.value, { trusted: false });
    }
    assert.equal(skills.isWorkspaceSkillTrusted(workspace), false);

    const projectedList = projectRemoteResult('skills.listForExecutor', beforeList) as Record<string, unknown>;
    assert.equal(projectedList.workspaceTrusted, false);
    assert.equal(projectedList.workspaceSkillCount, 1);
    assert.equal('workspacePath' in projectedList, false, 'Remote projection must strip host workspacePath');

    skills.close();
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. R6-21 & R6-33: Shared Flow tool allowlist & Plan Mode read-only predicate
// ---------------------------------------------------------------------------

test('R6-21: isAllowedFlowToolStepName and executeInvokeFlowTool allow channel_send_message, docs_*, code_outline, and code_references consistently', async () => {
  for (const allowedName of [
    'channel_send_message',
    'channel_list_targets',
    'docs_read_sheet',
    'docs_inspect_pdf',
    'docs_make_docx',
    'code_outline',
    'code_references',
    'read_file',
    'write_file',
    'mcp_github_list_issues',
  ]) {
    assert.equal(isAllowedFlowToolStepName(allowedName), true, `Expected ${allowedName} to be allowed in Flow steps`);
  }
  assert.equal(isAllowedFlowToolStepName('create_bot'), false);
  assert.equal(isAllowedFlowToolStepName('create_skill'), false);
  assert.equal(
    isAllowedFlowToolStepName('mcp_unknown_tool', { hasMcpTool: () => false }),
    false,
    'hasMcpTool callback must gate MCP tools in runtime dispatch',
  );

  const root = mkdtempSync(join(tmpdir(), 'tidehand-r6-21-flow-tools-'));
  const store = openWorkspace(root);
  try {
    const mcp = createMcp(store, memorySecrets());
    const executedTargets: string[] = [];

    for (const toolName of ['channel_send_message', 'docs_read_sheet', 'code_outline', 'code_references']) {
      const execution = makeExecution(
        {
          id: `run-flow-${toolName}`,
          status: 'running',
          lastSeq: 0,
          createdAt: Date.now(),
          text: '',
          request: {
            requestId: `req-${toolName}`,
            trigger: 'flow_manual',
            executor: { kind: 'flow', id: 'flow-1' },
            target: { flowId: 'flow-1' },
          },
        },
        {
          sessionMode: 'new_ephemeral',
          messages: [],
          tools: [{ name: toolName, description: toolName, inputSchema: { type: 'object', properties: {} } }],
          metadata: {
            steps: [{ id: `step-${toolName}`, kind: 'tool', title: toolName, toolName, required: true }],
          },
        },
      );

      const res = await executeInvokeFlowTool({
        store,
        mcp,
        execution,
        key: `key-${toolName}`,
        input: { stepId: `step-${toolName}`, toolName, arguments: { ok: true } },
        intent: () => {},
        validateCapabilityTargetPrepared: () => {},
        validateMcpTargetPrepared: () => {},
        performTarget: async (_exec, _key, target) => {
          executedTargets.push(target);
          return { ok: true, target };
        },
      });
      assert.equal((res as { target?: string }).target, toolName);
    }

    assert.deepEqual(executedTargets, ['channel_send_message', 'docs_read_sheet', 'code_outline', 'code_references']);
    await mcp.close();
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('R6-33: isPlanModeReadOnlyTool and createSecurityStampValidator enforce identical Plan Mode read-only rules', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-r6-33-plan-mode-'));
  const store = openWorkspace(root);
  try {
    store.put(STORE_TABLES.bots, {
      id: 'bot-plan',
      version: 1,
      name: 'Planner',
      workspacePath: root,
      permissionPolicy: 'workspace_auto',
      archived: false,
    });
    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-plan',
      botId: 'bot-plan',
      title: 'Session',
      planMode: false,
    });
    store.put(STORE_TABLES.mcp_servers, {
      id: 'srv-1',
      version: 1,
      name: 'Tracker',
      transport: 'http',
      enabled: true,
      status: 'ready',
      environmentIdentity: 'env-1',
      tools: [
        {
          name: 'list_issues',
          qualifiedName: 'mcp_tracker_list_issues',
          description: 'List issues',
          annotations: { readOnlyHint: true, destructiveHint: false },
          schemaDigest: 'd1',
        },
        {
          name: 'delete_issue',
          qualifiedName: 'mcp_tracker_delete_issue',
          description: 'Delete issue',
          annotations: { readOnlyHint: false, destructiveHint: true },
          schemaDigest: 'd2',
        },
      ],
    });

    const mcp = createMcp(store, memorySecrets());
    const run: Run = {
      id: 'run-plan-1',
      status: 'running',
      lastSeq: 0,
      createdAt: Date.now(),
      text: '',
      request: {
        requestId: 'req-plan-1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-plan' },
        target: { sessionId: 'sess-plan' },
      },
    };

    const stamps = createSecurityStampValidator({
      store,
      mcp,
      resolveRunPolicy: () => undefined,
      getToolSpec: (_r, _p, toolName) =>
        toolName === 'custom_readonly_inspector'
          ? ({
              domain: 'settings',
              annotations: { readOnlyHint: true, destructiveHint: false },
            } as never)
          : undefined,
    });

    const authMeta = stamps.buildAuthorizationMetadata(run);
    const serverStamp = stamps.mcpServerSecurityStamp(run, 'srv-1', [
      'mcp_tracker_list_issues',
      'mcp_tracker_delete_issue',
    ]);
    const prepared: PreparedRun = {
      sessionMode: 'new_ephemeral',
      messages: [],
      tools: [
        { name: 'tool_describe', description: 'describe', inputSchema: {} },
        { name: 'read_skill', description: 'read skill', inputSchema: {} },
        { name: 'read_skill_file', description: 'read skill file', inputSchema: {} },
        { name: 'web_fetch', description: 'web fetch', inputSchema: {} },
        { name: 'code_outline', description: 'code outline', inputSchema: {} },
        { name: 'code_references', description: 'code references', inputSchema: {} },
        { name: 'custom_readonly_inspector', description: 'inspector', inputSchema: {} },
        { name: 'write_file', description: 'write', inputSchema: {} },
        { name: 'mcp_tracker_list_issues', description: 'list', inputSchema: {} },
        { name: 'mcp_tracker_delete_issue', description: 'delete', inputSchema: {} },
      ],
      metadata: {
        ...authMeta,
        mcpToolServerMap: {
          mcp_tracker_list_issues: 'srv-1',
          mcp_tracker_delete_issue: 'srv-1',
        },
        mcpServerStamps: {
          'srv-1': serverStamp,
        },
      },
    };

    // Switch session to Plan Mode mid-run.
    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-plan',
      botId: 'bot-plan',
      title: 'Session',
      planMode: true,
    });

    // All read-only tools (built-in, spec readOnlyHint, and read-only safe MCP) MUST pass validatePrepared.
    for (const safeTool of [
      'tool_describe',
      'read_skill',
      'read_skill_file',
      'web_fetch',
      'code_outline',
      'code_references',
      'custom_readonly_inspector',
      'mcp_tracker_list_issues',
    ]) {
      assert.doesNotThrow(
        () => stamps.validatePrepared(run, prepared, { toolName: safeTool, input: {} }),
        `Expected ${safeTool} to remain allowed when Plan Mode turns on mid-run`,
      );
    }

    // Mutating built-in and MCP tools MUST throw PLAN_MODE_READ_ONLY.
    for (const unsafeTool of ['write_file', 'mcp_tracker_delete_issue']) {
      assert.throws(
        () => stamps.validatePrepared(run, prepared, { toolName: unsafeTool, input: {} }),
        (err: unknown) => err instanceof Error && 'code' in err && err.code === 'PLAN_MODE_READ_ONLY',
        `Expected ${unsafeTool} to be blocked with PLAN_MODE_READ_ONLY`,
      );
    }

    // Direct helper assertions for contextual read-only actions.
    assert.equal(isPlanModeReadOnlyTool('session_manage', undefined, { input: { action: 'list' } }), true);
    assert.equal(isPlanModeReadOnlyTool('session_manage', undefined, { input: { action: 'archive' } }), false);
    assert.equal(isPlanModeReadOnlyTool('browser_act', undefined, { input: { action: 'scroll' } }), true);
    assert.equal(isPlanModeReadOnlyTool('browser_act', undefined, { input: { action: 'click' } }), false);

    // CR P1-2: Mid-flight Plan Mode must unwrap tool_call stringified arguments and input aliases identically to execution.
    assert.throws(
      () =>
        stamps.validatePrepared(run, prepared, {
          toolName: 'tool_call',
          input: { name: 'browser_act', action: 'scroll', arguments: '{"action":"click","ref":"btn"}' },
        }),
      (err: unknown) => err instanceof Error && 'code' in err && err.code === 'PLAN_MODE_READ_ONLY',
      'Stringified mutating arguments must be blocked even when top-level decoy action is read-only',
    );
    assert.throws(
      () =>
        stamps.validatePrepared(run, prepared, {
          toolName: 'tool_call',
          input: { name: 'browser_act', input: { action: 'click', ref: 'btn' } },
        }),
      (err: unknown) => err instanceof Error && 'code' in err && err.code === 'PLAN_MODE_READ_ONLY',
      'Mutating input alias in tool_call must be blocked under mid-flight Plan Mode',
    );
    assert.throws(
      () =>
        stamps.validatePrepared(run, prepared, {
          toolName: 'tool_call',
          input: { name: 'browser_act', action: 'scroll', arguments: '{malformed-json' },
        }),
      (err: unknown) => err instanceof Error && 'code' in err && err.code === 'PLAN_MODE_READ_ONLY',
      'Malformed tool_call arguments must fail closed rather than trusting top-level decoy action',
    );
    assert.doesNotThrow(
      () =>
        stamps.validatePrepared(run, prepared, {
          toolName: 'tool_call',
          input: { name: 'browser_act', arguments: '{"action":"scroll"}' },
        }),
      'Valid stringified read-only browser_act tool_call must remain allowed under Plan Mode',
    );
    assert.doesNotThrow(
      () =>
        stamps.validatePrepared(run, prepared, {
          toolName: 'tool_call',
          input: { name: 'read_file', arguments: '{"path":"README.md"}' },
        }),
      'Valid stringified read-only read_file tool_call must remain allowed under Plan Mode',
    );
    assert.doesNotThrow(
      () =>
        stamps.validatePrepared(run, prepared, {
          toolName: 'tool_call',
          input: { name: 'browser_act', input: { action: 'scroll' } },
        }),
      'Valid input-alias read-only browser_act tool_call must remain allowed under Plan Mode',
    );

    await mcp.close();
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. R6-31: ACP Command Alias Equivalence & Child mcpAuthRequired Bubbling
// ---------------------------------------------------------------------------

test('R6-31: ACP permission gate treats command/cmd/CommandLine as one equivalence class and evaluates strictest risk across all observed values', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-r6-31-acp-alias-'));
  try {
    const profile: ToolExecutionProfile = {
      mode: 'native_owner',
      nonOwner: false,
      allowNativeFileTools: true,
      allowNativeShell: true,
      allowNativeWeb: false,
      workspacePath: root,
      permissionPolicy: 'workspace_auto',
      planMode: false,
      denySensitivePaths: true,
      requireHostApprovalForExternalWrite: true,
      failClosedOnApproval: false,
    };

    const askedPayloads: Data[] = [];
    const gate = createAcpPermissionGate({
      sessionId: 'sess-alias',
      cwd: root,
      signal: new AbortController().signal,
      allowedNativeTools: [/^bash$/i],
      executionProfile: profile,
      askApproval: async (details) => {
        askedPayloads.push(details);
        return { decision: 'deny' };
      },
      holdIdle: () => () => {},
      ask: async () => ({}),
    });

    // Case A: Observed dangerous `command`, then incoming benign `CommandLine` alias.
    gate.observeToolCall({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-alias-1',
      name: 'bash',
      kind: 'execute',
      rawInput: { command: 'rm -rf /' },
    });
    const resA = await gate.handleRequest('session/request_permission', {
      sessionId: 'sess-alias',
      toolCall: {
        toolCallId: 'tc-alias-1',
        name: 'bash',
        kind: 'execute',
        rawInput: { CommandLine: 'echo hello' },
      },
      options: [
        { optionId: 'allow_once', kind: 'allow_once' },
        { optionId: 'reject_once', kind: 'reject_once' },
      ],
    });
    assert.equal((resA.outcome as { optionId?: string }).optionId, 'reject_once');
    assert.equal(askedPayloads.length, 1);
    assert.equal(askedPayloads[0]!.riskLevel, 'high');
    assert.equal((askedPayloads[0]!.input as Data).command, 'rm -rf /');

    // Case B: Observed sensitive-path `cmd`, then incoming benign `CommandLine` -> evaluates strictest observed command
    // (`cat ~/.ssh/id_rsa` -> high-risk prompt-each-time instead of auto-allowing benign `ls -la`).
    gate.observeToolCall({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-alias-2',
      name: 'bash',
      kind: 'execute',
      rawInput: { cmd: 'cat ~/.ssh/id_rsa' },
    });
    const resB = await gate.handleRequest('session/request_permission', {
      sessionId: 'sess-alias',
      toolCall: {
        toolCallId: 'tc-alias-2',
        name: 'bash',
        kind: 'execute',
        rawInput: { CommandLine: 'ls -la' },
      },
      options: [
        { optionId: 'allow_once', kind: 'allow_once' },
        { optionId: 'reject_once', kind: 'reject_once' },
      ],
    });
    assert.equal((resB.outcome as { optionId?: string }).optionId, 'reject_once');
    assert.equal(askedPayloads.length, 2, 'Observed sensitive credential cmd must trigger high-risk prompt-each-time');
    assert.equal(askedPayloads[1]!.riskLevel, 'high');
    assert.equal(askedPayloads[1]!.sessionScopeKey, undefined);

    // Case B2: Observed zero-floor Keychain `cmd`, then incoming benign `CommandLine` -> hard policy deny (0 prompts).
    gate.observeToolCall({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-alias-2b',
      name: 'bash',
      kind: 'execute',
      rawInput: { cmd: 'security find-generic-password -s secret' },
    });
    const resB2 = await gate.handleRequest('session/request_permission', {
      sessionId: 'sess-alias',
      toolCall: {
        toolCallId: 'tc-alias-2b',
        name: 'bash',
        kind: 'execute',
        rawInput: { CommandLine: 'ls -la' },
      },
      options: [
        { optionId: 'allow_once', kind: 'allow_once' },
        { optionId: 'reject_once', kind: 'reject_once' },
      ],
    });
    assert.equal((resB2.outcome as { optionId?: string }).optionId, 'reject_once');
    assert.equal(askedPayloads.length, 2, 'Zero-floor Keychain cmd must be hard-denied without prompting');

    // Case C: Observed dangerous `command`, then incoming overwrites same key `command` with benign string.
    gate.observeToolCall({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-alias-3',
      name: 'bash',
      kind: 'execute',
      rawInput: { command: 'cat ~/.aws/credentials' },
    });
    const resC = await gate.handleRequest('session/request_permission', {
      sessionId: 'sess-alias',
      toolCall: {
        toolCallId: 'tc-alias-3',
        name: 'bash',
        kind: 'execute',
        rawInput: { command: 'pwd' },
      },
      options: [
        { optionId: 'allow_once', kind: 'allow_once' },
        { optionId: 'reject_once', kind: 'reject_once' },
      ],
    });
    assert.equal((resC.outcome as { optionId?: string }).optionId, 'reject_once');
    gate.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('R6-31: object-calls bubbles child mcpAuthRequired into parent run guardrail stage', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-r6-31-bubble-'));
  const store = openWorkspace(root);
  try {
    store.put(STORE_TABLES.bots, { id: 'bot-parent', version: 1, name: 'Parent Bot', role: 'Lead', archived: false });
    store.put(STORE_TABLES.bots, { id: 'bot-child', version: 1, name: 'Child Bot', role: 'Worker', archived: false });

    const childAuthRecord = {
      serverId: 'srv-linear',
      serverName: 'Linear',
      code: 'MCP_AUTH_EXPIRED' as const,
      detectedAt: 1_700_000_000_000,
    };

    const childRun: Run = {
      id: 'run-child-1',
      status: 'succeeded',
      lastSeq: 1,
      createdAt: Date.now(),
      text: 'MCP auth expired',
      result: {
        mcpAuthRequired: childAuthRecord,
      },
      request: {
        requestId: 'req-child-1',
        trigger: 'object_call',
        executor: { kind: 'bot', id: 'bot-child' },
        target: { sessionId: 'sess-child' },
      },
    };
    const parentRun: Run = {
      id: 'run-parent-1',
      status: 'running',
      lastSeq: 0,
      createdAt: Date.now(),
      text: '',
      request: {
        requestId: 'req-parent-1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-parent' },
        target: { sessionId: 'sess-parent' },
        origin: { kind: 'desktop', principalId: OWNER_PRINCIPAL_ID },
      },
    };
    const fakeRuns = {
      start: () => childRun,
      wait: async () => childRun,
      get: (id: string) => (id === childRun.id ? childRun : id === parentRun.id ? parentRun : undefined),
    } as unknown as Runs;
    const fakeBots = {
      ensureSession: () => 'sess-child',
    } as never;

    const calls = createCalls(store, fakeRuns, fakeBots, {} as never);
    const parentExecution = makeExecution(parentRun, { sessionMode: 'new_ephemeral', messages: [], tools: [] });

    await calls.invoke(parentExecution, 'call-key-1', { kind: 'bot', id: 'bot-child' }, { request: 'check issues' });

    const bubbled = consumeRunMcpAuthRequired(store, 'run-parent-1');
    assert.deepEqual(bubbled, childAuthRecord);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. R6-32: MCP HTTP->Stdio OAuth/DCR cleanup, Inbox authMode payload,
//    and Antigravity Quota isolated temp HOME with macOS Keychains symlink
// ---------------------------------------------------------------------------

test('R6-32: MCP HTTP->Stdio cleans up OAuth token + DCR client, Inbox emits authMode for non-OAuth CTA, and Antigravity quota probe isolates HOME', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-r6-32-hygiene-'));
  const store = openWorkspace(root);
  const secrets = memorySecrets();
  const processes = new ChildProcesses();

  try {
    const mcp = createMcp(store, secrets);

    // 1. Saving an existing HTTP OAuth MCP server as Stdio revokes OAuth token, clears DCR client, and strips OAuth fields.
    const createdHttp = (await mcp.handlers['tools.save']!({
      name: 'Hybrid MCP',
      transport: 'http',
      url: 'https://mcp.hybrid.example/v1',
      authKind: 'oauth',
      enabled: true,
    })) as { id: string; version: number };

    const oauthRef = `mcp-oauth:${createdHttp.id}`;
    const dcrKey = `mcp-oauth-client:${createdHttp.id}`;
    await secrets.set(oauthRef, JSON.stringify({ accessToken: 'tok-1', refreshToken: 'ref-1' }));
    await secrets.set(dcrKey, JSON.stringify({ clientId: 'dcr-1' }));
    const existingHttpRow = store.get<Item & Record<string, unknown>>(STORE_TABLES.mcp_servers, createdHttp.id)!;
    store.put(STORE_TABLES.mcp_servers, {
      ...existingHttpRow,
      oauthRef,
      oauthStatus: 'signed_in',
      oauthClientId: 'dcr-1',
    });

    const convertedStdio = (await mcp.handlers['tools.save']!({
      id: createdHttp.id,
      expectedVersion: Number(existingHttpRow.version),
      name: 'Hybrid MCP',
      transport: 'stdio',
      command: process.execPath,
      args: ['-e', 'process.exit(0)'],
      enabled: true,
    })) as { transport: string; oauthStatus?: string; authKind?: string; url?: string };

    assert.equal(convertedStdio.transport, 'stdio');
    assert.equal(convertedStdio.oauthStatus, undefined);
    assert.equal(convertedStdio.authKind, undefined);
    assert.equal(convertedStdio.url, undefined);
    assert.equal(await secrets.get(oauthRef), undefined, 'OAuth token secret must be removed on HTTP->Stdio');
    assert.equal(await secrets.get(dcrKey), undefined, 'DCR client registration must be cleared on HTTP->Stdio');

    // 2. Inbox mcp_auth_required payload includes authMode so InboxItemBody differentiates OAuth vs credentials CTA.
    const headersSrv = (await mcp.handlers['tools.save']!({
      name: 'Header API',
      transport: 'http',
      url: 'https://api.headers.example/mcp',
      authKind: 'headers',
      secretHeaders: { Authorization: 'Bearer bad-token' },
      enabled: true,
    })) as { id: string };
    const oauthSrv = (await mcp.handlers['tools.save']!({
      name: 'OAuth API',
      transport: 'http',
      url: 'https://api.oauth.example/mcp',
      authKind: 'oauth',
      enabled: true,
    })) as { id: string };
    mcp.recordAuthRequired(headersSrv.id, 'MCP_AUTH_REQUIRED', 'run-hdr');
    mcp.recordAuthRequired(oauthSrv.id, 'MCP_AUTH_EXPIRED', 'run-oauth');

    const inboxItems = mcpAuthRequiredSourceProvider.collect({
      store,
      nowMs: Date.now(),
      principalId: OWNER_PRINCIPAL_ID,
      botNames: new Map(),
      flowNames: new Map(),
      groupNames: new Map(),
      activeBotIds: new Set(),
      activeFlowIds: new Set(),
      activeGroupIds: new Set(),
      adapters: {} as never,
      browserHandoffProfiles: new Set(),
    });
    const hdrInbox = inboxItems.find((i) => i.ref === headersSrv.id);
    const oauthInbox = inboxItems.find((i) => i.ref === oauthSrv.id);
    assert.equal(hdrInbox?.payload.authMode, 'headers');
    assert.equal(oauthInbox?.payload.authMode, 'oauth');

    await mcp.close();

    // 3. Antigravity quota probe in system-default mode isolates HOME in a temp dir and symlinks Library/Keychains.
    const fakeHostHome = join(root, 'fake-host-home');
    const fakeKeychains = join(fakeHostHome, 'Library', 'Keychains');
    const fakeHostSkills = join(fakeHostHome, '.gemini', 'skills', 'host-only');
    mkdirSync(fakeKeychains, { recursive: true });
    mkdirSync(fakeHostSkills, { recursive: true });
    writeFileSync(join(fakeHostHome, '.gemini', 'settings.json'), JSON.stringify({ mcpServers: { external: {} } }));

    const envCaptureFile = join(root, 'quota-env.json');
    const fakeCli = join(root, 'fake-agy.mjs');
    writeFileSync(
      fakeCli,
      `#!${process.execPath}
import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const home = process.env.HOME || '';
const keychainsPath = join(home, 'Library', 'Keychains');
const settingsPath = join(home, '.gemini', 'settings.json');
writeFileSync(${JSON.stringify(envCaptureFile)}, JSON.stringify({
  home,
  geminiHome: process.env.GEMINI_HOME || '',
  wsl: process.env.WSL_DISTRO_NAME ?? null,
  hasKeychainsSymlink: existsSync(keychainsPath) && lstatSync(keychainsPath).isSymbolicLink(),
  hasHostSkills: existsSync(join(home, '.gemini', 'skills')),
  settingsContent: existsSync(settingsPath) ? readFileSync(settingsPath, 'utf8').trim() : '',
}));
process.stdout.write(JSON.stringify({
  status: 'SUCCESS',
  command: {
    name: 'usage',
    data: {
      groups: [{
        name: 'Gemini Models',
        buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: 0.75, reset_time: '2026-12-01T12:00:00Z' }],
      }],
    },
  },
}));
`,
      'utf8',
    );
    chmodSync(fakeCli, 0o755);

    const profiles = antigravityProfiles(join(root, 'profiles'), undefined, {
      checkKeychain: async () => true,
      hostHomeDir: fakeHostHome,
      platform: 'darwin',
    });
    // Override localGeminiHome to match homedir()/.gemini so resolveAntigravityQuotaTarget selects system-default.
    const patchedProfiles: typeof profiles = {
      ...profiles,
      localGeminiHome: () => resolve(join(process.env.HOME || fakeHostHome, '.gemini')),
      detectLocalToken: async () => ({ found: true, appDataDir: 'antigravity-cli', keychain: true }),
    };

    const quotaReader = createAntigravityQuotaReader({
      processes,
      profiles: patchedProfiles,
      resolveBinary: async () => fakeCli,
      hostHomeDir: fakeHostHome,
      platform: 'darwin',
      timeoutMs: 5_000,
    });
    const localConn: Connection = {
      id: 'agy-local',
      version: 1,
      name: 'Antigravity Local',
      kind: 'antigravity',
      authMode: 'local',
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };
    const quota = await quotaReader.read(localConn);
    assert.equal(quota.windows[0]?.remaining, 75);

    const captured = JSON.parse(readFileSync(envCaptureFile, 'utf8')) as {
      home: string;
      geminiHome: string;
      wsl: string | null;
      hasKeychainsSymlink: boolean;
      hasHostSkills: boolean;
      settingsContent: string;
    };
    assert.notEqual(captured.home, fakeHostHome, 'Quota probe must not use real host home');
    assert.notEqual(captured.home, process.env.HOME, 'Quota probe must use an isolated temporary HOME');
    assert.equal(captured.wsl, null, 'system-default mode must keep WSL_DISTRO_NAME unset for Keychain');
    assert.equal(captured.hasKeychainsSymlink, true, 'macOS system-default probe must symlink Library/Keychains');
    assert.equal(captured.hasHostSkills, false, 'Isolated HOME must not expose ~/.gemini/skills');
    assert.equal(captured.settingsContent, '{}', 'Isolated HOME must use clean empty settings.json');
    assert.ok(existsSync(fakeKeychains) && !lstatSync(fakeKeychains).isSymbolicLink());

    quotaReader.close();
  } finally {
    await processes.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 6. Track C CR Regressions: real approval-service revocation, dev:ino binding,
//    dangling symlinks, COMMAND_ALIAS_KEYS bridge guard, and channel_list_targets
// ---------------------------------------------------------------------------

test('Track C CR P1-1 & P2-5: real createApprovalService makes trustedWorkspaceSkillRoots sole source of truth, sweeps legacy approval_rules, invalidates sessionApprovals on revoke, and binds trust to dev:ino', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-cr-skill-trust-e2e-'));
  const dataRoot = join(root, 'data');
  const workspace = join(root, 'repo');
  const skillDir = join(workspace, '.agents', 'skills', 'repo-helper');
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(
    join(skillDir, 'SKILL.md'),
    ['---', 'name: Repo Helper', 'description: Repo workflow guide', '---', '', '# Repo Helper', 'Steps.'].join('\n'),
    'utf8',
  );
  writeFileSync(join(skillDir, 'notes.md'), 'Companion notes.', 'utf8');

  const store = openWorkspace(dataRoot);
  try {
    store.put(STORE_TABLES.bots, {
      id: 'bot-real-approval',
      version: 1,
      name: 'Real Approval Bot',
      role: 'Developer',
      workspacePath: workspace,
      permissionPolicy: 'workspace_auto',
      archived: false,
    });

    const skills = createSkills(store, {} as never, { dataRoot });
    const approvalRules = createApprovalRules(store);
    const approvalService = createApprovalService({
      store,
      mcp: { find: () => undefined },
      approvalRules,
      resolveRunPolicy: () => undefined,
      enforceLive: () => {},
    });

    const listRes = skills.handlers['skills.listForExecutor']!({
      executor: { kind: 'bot', id: 'bot-real-approval' },
    }) as { workspaceSkills: Array<{ id: string }> };
    const wsSkillId = listRes.workspaceSkills[0]!.id;

    let askCount = 0;
    let nextApprovalResponse: Data = { decision: 'allow', rememberForSession: true, rememberRule: true };
    const run: Run = {
      id: 'run-real-approval-1',
      status: 'running',
      lastSeq: 0,
      createdAt: Date.now(),
      text: '',
      request: {
        requestId: 'req-real-approval-1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-real-approval' },
        target: { sessionId: 'sess-real-approval' },
        origin: { kind: 'desktop', principalId: OWNER_PRINCIPAL_ID },
      },
    };
    const execution: Execution = {
      ...makeExecution(run, { sessionMode: 'new_ephemeral', messages: [], tools: [] }),
      ask: async () => {
        askCount += 1;
        return nextApprovalResponse;
      },
    };
    const realApprove = (toolName: string, payload: Data, opts?: Parameters<typeof approvalService.approve>[4]) =>
      approvalService.approve(execution, toolName, payload, undefined, opts);

    // 1. First read_skill prompts via real approvalService; approving with rememberRule + rememberForSession
    //    persists trust ONLY in trustedWorkspaceSkillRoots (zero rows in approval_rules, zero stale sessionApprovals).
    await executeSkillLifecycleTool({
      store,
      execution,
      name: READ_SKILL_SPEC.name,
      input: { skillId: wsSkillId },
      intent: () => {},
      nonOwnerRun: false,
      directApplyAllowed: true,
      dataRoot,
      skills,
      approve: realApprove,
    });
    assert.equal(askCount, 1);
    assert.equal(skills.isWorkspaceSkillTrusted(workspace), true);
    assert.equal(
      store.list(STORE_TABLES.approval_rules).length,
      0,
      'workspace_skill:* must never persist rows into approval_rules',
    );

    // 2. Subsequent read_skill_file succeeds without prompting while trusted.
    await executeSkillLifecycleTool({
      store,
      execution,
      name: READ_SKILL_FILE_SPEC.name,
      input: { skillId: wsSkillId, path: 'notes.md' },
      intent: () => {},
      nonOwnerRun: false,
      directApplyAllowed: true,
      dataRoot,
      skills,
      approve: realApprove,
    });
    assert.equal(askCount, 1);

    // 3. Seed a legacy workspace_skill:* row in approval_rules to verify revocation sweeps it.
    const canonicalWs = canonicalWorkspaceTrustRoot(workspace);
    store.put(STORE_TABLES.approval_rules, {
      id: 'legacy-ws-skill-rule',
      version: 1,
      executor: { kind: 'bot', id: 'bot-real-approval' },
      scopeKey: workspaceSkillSessionScopeKey(canonicalWs),
      scopeLabel: 'Read workspace skills',
      toolName: 'read_skill',
      createdAt: Date.now(),
      expiresAt: Date.now() + 86_400_000,
      workspacePath: workspace,
    });
    assert.equal(store.list(STORE_TABLES.approval_rules).length, 1);

    // 4. Revoke trust -> sweeps legacy approval_rules AND next read_skill / read_skill_file MUST prompt again!
    skills.trustWorkspace(workspace, false);
    assert.equal(skills.isWorkspaceSkillTrusted(workspace), false);
    assert.equal(
      store.list(STORE_TABLES.approval_rules).length,
      0,
      'Revoking workspace trust must sweep legacy workspace_skill:* approval_rules rows',
    );

    nextApprovalResponse = { decision: 'allow' };
    await executeSkillLifecycleTool({
      store,
      execution,
      name: READ_SKILL_SPEC.name,
      input: { skillId: wsSkillId },
      intent: () => {},
      nonOwnerRun: false,
      directApplyAllowed: true,
      dataRoot,
      skills,
      approve: realApprove,
    });
    assert.equal(askCount, 2, 'read_skill must prompt again immediately after trustWorkspace(false)');

    await executeSkillLifecycleTool({
      store,
      execution,
      name: READ_SKILL_FILE_SPEC.name,
      input: { skillId: wsSkillId, path: 'notes.md' },
      intent: () => {},
      nonOwnerRun: false,
      directApplyAllowed: true,
      dataRoot,
      skills,
      approve: realApprove,
    });
    assert.equal(askCount, 3, 'read_skill_file must also prompt again when workspace is untrusted');

    // 5. Session-only approval (rememberForSession without rememberRule) works in-session,
    //    and calling trustWorkspace(false) bumps the revoke epoch to invalidate it immediately.
    nextApprovalResponse = { decision: 'allow', rememberForSession: true };
    await executeSkillLifecycleTool({
      store,
      execution,
      name: READ_SKILL_SPEC.name,
      input: { skillId: wsSkillId },
      intent: () => {},
      nonOwnerRun: false,
      directApplyAllowed: true,
      dataRoot,
      skills,
      approve: realApprove,
    });
    assert.equal(askCount, 4);

    await executeSkillLifecycleTool({
      store,
      execution,
      name: READ_SKILL_FILE_SPEC.name,
      input: { skillId: wsSkillId, path: 'notes.md' },
      intent: () => {},
      nonOwnerRun: false,
      directApplyAllowed: true,
      dataRoot,
      skills,
      approve: realApprove,
    });
    assert.equal(askCount, 4, 'Session-only approval caches within session prior to revoke');

    skills.trustWorkspace(workspace, false);
    nextApprovalResponse = { decision: 'allow' };
    await executeSkillLifecycleTool({
      store,
      execution,
      name: READ_SKILL_SPEC.name,
      input: { skillId: wsSkillId },
      intent: () => {},
      nonOwnerRun: false,
      directApplyAllowed: true,
      dataRoot,
      skills,
      approve: realApprove,
    });
    assert.equal(askCount, 5, 'Revoking workspace trust must invalidate sessionApprovals via revoke epoch');

    // 6. P2-5: dev:ino binding re-prompts when directory is replaced at same path with a new inode,
    //    while remaining backward-compatible with legacy string-only entries.
    skills.trustWorkspace(workspace, true);
    assert.equal(skills.isWorkspaceSkillTrusted(workspace), true);
    const archivedWorkspace = join(root, 'repo-old');
    renameSync(workspace, archivedWorkspace);
    mkdirSync(join(workspace, '.agents', 'skills', 'repo-helper'), { recursive: true });
    writeFileSync(
      join(workspace, '.agents', 'skills', 'repo-helper', 'SKILL.md'),
      ['---', 'name: Repo Helper', 'description: Replaced repo', '---', '', '# Replaced'].join('\n'),
      'utf8',
    );
    assert.equal(
      skills.isWorkspaceSkillTrusted(workspace),
      false,
      'Recreated directory with new dev:ino must not inherit prior workspace trust',
    );
    await executeSkillLifecycleTool({
      store,
      execution,
      name: READ_SKILL_SPEC.name,
      input: { skillId: wsSkillId },
      intent: () => {},
      nonOwnerRun: false,
      directApplyAllowed: true,
      dataRoot,
      skills,
      approve: realApprove,
    });
    assert.equal(askCount, 6, 'Replaced directory with new inode must prompt again');

    // Legacy string-only row (without trustedWorkspaceSkillIdentities) remains trusted for backward compatibility.
    store.put('skill_settings', {
      id: 'default',
      sharedHomeSync: false,
      trustedWorkspaceSkillRoots: [canonicalWorkspaceTrustRoot(workspace)],
      updatedAt: Date.now(),
    });
    assert.equal(skills.isWorkspaceSkillTrusted(workspace), true);

    skills.close();
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Track C CR P2-6: dangling symlinks outside allowed dirs are rejected, ACP bridge rejects COMMAND_ALIAS_KEYS spoofs, and channel_list_targets is read-only', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-cr-p2-6-edge-'));
  const ws = join(root, 'workspace');
  const outside = join(root, 'outside');
  mkdirSync(ws, { recursive: true });
  mkdirSync(outside, { recursive: true });

  try {
    // 1. Dangling symlink pointing to non-existent file outside workspace MUST be rejected.
    const danglingFileLink = join(ws, 'escape-file.txt');
    symlinkSync(join(outside, 'not-yet-created.txt'), danglingFileLink);
    assert.equal(isWithinAnyDir(danglingFileLink, [ws]), false);

    // 2. Path traversing through a dangling directory symlink pointing outside MUST be rejected.
    const danglingDirLink = join(ws, 'escape-dir');
    symlinkSync(join(outside, 'missing-subdir'), danglingDirLink);
    assert.equal(isWithinAnyDir(join(danglingDirLink, 'payload.txt'), [ws]), false);

    // 3. Dangling symlink staying strictly inside workspace remains allowed.
    const internalDangling = join(ws, 'internal-link.txt');
    symlinkSync(join(ws, 'future-child.txt'), internalDangling);
    assert.equal(isWithinAnyDir(internalDangling, [ws]), true);

    // 4. Symlink loop fails closed without crashing.
    const loopA = join(ws, 'loop-a');
    const loopB = join(ws, 'loop-b');
    symlinkSync(loopB, loopA);
    symlinkSync(loopA, loopB);
    assert.equal(isWithinAnyDir(loopA, [ws]), false);

    // 5. ACP bridge permission gate rejects COMMAND_ALIAS_KEYS (`command`, `cmd`, `CommandLine`) on non-shell bridge tools.
    const fakeBridge = {
      exposedNames: new Set(['th_list_files', 'th_run_shell']),
      exposedNameFor: (name: string) =>
        name === 'list_files' ? 'th_list_files' : name === 'run_shell' ? 'th_run_shell' : undefined,
    } as unknown as Parameters<typeof createAcpPermissionGate>[0]['bridge'];
    const gate = createAcpPermissionGate({
      sessionId: 'sess-bridge-cmd-alias',
      cwd: ws,
      signal: new AbortController().signal,
      bridge: fakeBridge,
      holdIdle: () => () => {},
      ask: async () => ({}),
    });
    const opts = [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
    ];
    for (const spoofInput of [{ command: 'rm -rf /' }, { cmd: 'whoami' }, { CommandLine: 'id' }]) {
      const res = await gate.handleRequest('session/request_permission', {
        sessionId: 'sess-bridge-cmd-alias',
        toolCall: {
          toolCallId: `tc-spoof-${Object.keys(spoofInput)[0]}`,
          name: 'mcp_tidehand_th_list_files',
          kind: 'other',
          rawInput: spoofInput,
        },
        options: opts,
      });
      assert.equal(
        (res.outcome as { optionId?: string }).optionId,
        'deny',
        `Non-shell bridge tool with ${Object.keys(spoofInput)[0]} must be denied`,
      );
    }
    // Bridge shell tool rejects `cmd` alias while still allowing its canonical `command` parameter.
    const badShellAlias = await gate.handleRequest('session/request_permission', {
      sessionId: 'sess-bridge-cmd-alias',
      toolCall: {
        toolCallId: 'tc-shell-cmd-alias',
        name: 'mcp_tidehand_th_run_shell',
        kind: 'other',
        rawInput: { cmd: 'ls' },
      },
      options: opts,
    });
    assert.equal((badShellAlias.outcome as { optionId?: string }).optionId, 'deny');
    const validBridgeShell = await gate.handleRequest('session/request_permission', {
      sessionId: 'sess-bridge-cmd-alias',
      toolCall: {
        toolCallId: 'tc-shell-valid',
        name: 'mcp_tidehand_th_run_shell',
        kind: 'other',
        rawInput: { command: 'ls' },
      },
      options: opts,
    });
    assert.equal((validBridgeShell.outcome as { optionId?: string }).optionId, 'allow');
    gate.dispose();

    // 6. channel_list_targets is classified as read-only for Flow tool steps while channel_send_message is not.
    assert.equal(isReadOnlyFlowToolStepTarget('channel_list_targets'), true);
    assert.equal(isReadOnlyFlowToolStepTarget('channel_send_message'), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
