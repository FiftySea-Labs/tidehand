import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { deflateSync } from 'node:zlib';
import { zipSync } from 'fflate';
import { formatHostError } from '@tidehand/i18n';
import { REMOTE_PRIVILEGE_ELEVATE_CAPABILITY, WORKSPACE_SKILL_TRUST_CAPABILITY } from '@tidehand/remote-protocol';
import { normalizeTurnExcerpt, stripInlineMarkdownForOutline } from '@tidehand/composer-kit';
import { HostError, type Data, type HostResponse, type Item, type Run } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { createCoreSettings } from '../core/settings';
import {
  ACP_REGISTRY_URL,
  createAcpRegistryService,
  resolveAcpPlatformKey,
  type RawAcpRegistryAgent,
} from '../models/runtimes/acp-registry';
import { evaluateScheduleReadiness, inspectFlowStaticDelegationRisk } from '../policy/schedule-readiness';
import { normalizeExecutorPermissionPolicy } from '../policy/trusted-policy';
import { createRemoteAuditStore } from '../remote/audit';
import { createRemoteAclStore, OWNER_PRINCIPAL_ID } from '../remote/acl';
import { REMOTE_SETTINGS_ID, REMOTE_SETTINGS_TABLE } from '../remote/devices';
import { createRemoteGateway, type RemoteDeviceContext, type RemotePrivilegeElevationEvent } from '../remote/gateway';
import { createRuntime } from '../runtime/runs';
import { createScheduler } from '../schedules';
import { openWorkspace } from '../storage/sqlite';
import { createApprovalRules } from './approval-rules';
import { createFlows } from './flows';
import { evaluatePreRunGuard } from './flow-guard';
import { createGitShadowSavepoint, diffGitSavepoints } from './git-savepoints';
import { createGroupChats } from './group-chats';
import { createDomains } from './index';
import { createUnifiedInbox } from './inbox';
import { extractPdfText } from './pdf-extract';
import { buildMacosSeatbeltProfile } from './process-sandbox';
import { executeScheduleTool, SCHEDULE_RUN_NOW_SPEC } from './schedule-tools';
import { updateWorkspaceSkillTrust } from './skill-learning-tools';
import { createTurnChanges } from './turn-changes';
import { htmlToMarkdown } from './web-fetch';

function makeOwnerDevice(): RemoteDeviceContext {
  return {
    deviceId: 'dev-owner-r6',
    deviceName: 'Owner iPhone',
    platform: 'ios',
    clientKind: 'mobile',
    transportMode: 'lan',
    capabilities: new Set([
      'mobile-manage-v1',
      'unified-inbox-v1',
      'onboarding-v1',
      REMOTE_PRIVILEGE_ELEVATE_CAPABILITY,
      WORKSPACE_SKILL_TRUST_CAPABILITY,
    ]),
  };
}

function setupGatewayHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-r6-gw-'));
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir });
  const flows = createFlows(store, runtime.runs, undefined, undefined, undefined, dir);
  const scheduler = createScheduler(store, runtime, domains);
  const settings = createCoreSettings(
    dir,
    store,
    () => false,
    () => {},
  );
  const audit = createRemoteAuditStore(store);
  const hostNotices: RemotePrivilegeElevationEvent[] = [];

  const allHandlers = {
    ...domains.handlers,
    ...scheduler.handlers,
    ...settings.handlers,
  };

  const invokeHostAction = async (action: string, input: Data = {}): Promise<HostResponse> => {
    const handler = allHandlers[action];
    if (!handler) return { ok: false, error: { code: 'UNKNOWN_ACTION', details: { action } } };
    try {
      const value = await handler(input);
      return { ok: true, value };
    } catch (error) {
      if (error instanceof HostError) {
        return { ok: false, error: { code: error.code, details: error.details } };
      }
      throw error;
    }
  };

  const gateway = createRemoteGateway({
    store,
    hostVersion: '0.2.0',
    getHostIdentity: async () => ({ hostId: 'host-r6', hostName: 'Workstation' }),
    isEnabled: () => true,
    invokeHostAction,
    audit,
    onPrivilegeElevated: (ev) => hostNotices.push(ev),
  });

  return {
    dir,
    store,
    domains,
    flows,
    scheduler,
    settings,
    audit,
    gateway,
    hostNotices,
    ownerDevice: makeOwnerDevice(),
    cleanup() {
      gateway.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// ---------------------------------------------------------------------------
// R6-01 & R6-02: L0 workspacePath rollback redline & legacy Flow policy default
// ---------------------------------------------------------------------------

test('R6-01: remote flows.rollbackVersion and flows.retrospective.rollback permanently block workspacePath changes even with confirmedHighRisk', async () => {
  const ctx = setupGatewayHarness();
  const wsRoot = mkdtempSync(join(tmpdir(), 'tidehand-r6-ws-'));
  try {
    const wsA = join(wsRoot, 'ws-a');
    const wsB = join(wsRoot, 'ws-b');
    mkdirSync(wsA, { recursive: true });
    mkdirSync(wsB, { recursive: true });

    const v1 = ctx.flows.save({
      name: 'Workspace Flow',
      goal: 'Check repo',
      steps: [{ id: 's1', instruction: 'Inspect files', kind: 'instruction', required: true }],
      inputFields: [],
      output: 'Summary',
      completion: 'Done',
      permissionPolicy: 'workspace_auto',
      workspacePath: wsA,
    });
    const v2 = ctx.flows.save({
      id: v1.id,
      expectedVersion: v1.version,
      name: 'Workspace Flow',
      goal: 'Check repo v2',
      steps: [{ id: 's1', instruction: 'Inspect files v2', kind: 'instruction', required: true }],
      inputFields: [],
      output: 'Summary',
      completion: 'Done',
      permissionPolicy: 'workspace_auto',
      workspacePath: wsB,
    });

    // 1. flows.rollbackVersion changing workspacePath (wsB -> wsA) is permanently denied remotely.
    const rollbackRes = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'flows.rollbackVersion', {
      flowId: v2.id,
      targetVersion: v1.version,
      expectedVersion: v2.version,
      confirmedHighRisk: true,
    });
    assert.equal(rollbackRes.ok, false);
    assert.equal(rollbackRes.error.code, 'REMOTE_PRIVILEGE_REQUIRED');
    assert.equal(rollbackRes.error.details?.field, 'workspacePath');

    // 2. flows.retrospective.rollback referencing a base version with different workspacePath is also permanently denied.
    ctx.store.put(STORE_TABLES.flow_optimization_suggestions, {
      id: 'sug-ws-1',
      flowId: v2.id,
      baseFlowVersion: v1.version,
      status: 'applied',
      title: 'Test opt',
      summary: 'Test',
      updatedAt: Date.now(),
    });
    const retroRes = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'flows.retrospective.rollback', {
      suggestionId: 'sug-ws-1',
      confirmedHighRisk: true,
    });
    assert.equal(retroRes.ok, false);
    assert.equal(retroRes.error.code, 'REMOTE_PRIVILEGE_REQUIRED');
    assert.equal(retroRes.error.details?.field, 'workspacePath');

    // 3. Same workspacePath rollback remains permitted.
    const v3 = ctx.flows.save({
      id: v2.id,
      expectedVersion: v2.version,
      name: 'Workspace Flow',
      goal: 'Check repo v3',
      steps: [{ id: 's1', instruction: 'Inspect files v3', kind: 'instruction', required: true }],
      inputFields: [],
      output: 'Summary',
      completion: 'Done',
      permissionPolicy: 'workspace_auto',
      workspacePath: wsB,
    });
    const sameWsRollback = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'flows.rollbackVersion', {
      flowId: v3.id,
      targetVersion: v2.version,
      expectedVersion: v3.version,
    });
    assert.equal(sameWsRollback.ok, true);
  } finally {
    rmSync(wsRoot, { recursive: true, force: true });
    ctx.cleanup();
  }
});

test('R6-02: normalizeExecutorPermissionPolicy defaults legacy BOT to workspace_auto and legacy Flow to ask, blocking silent remote Flow elevation', async () => {
  assert.equal(normalizeExecutorPermissionPolicy('bot', undefined), 'workspace_auto');
  assert.equal(normalizeExecutorPermissionPolicy('flow', undefined), 'ask');
  assert.equal(normalizeExecutorPermissionPolicy('flow', 'trusted'), 'trusted');

  const ctx = setupGatewayHarness();
  try {
    // Seed a legacy Flow missing `permissionPolicy` (runtime default: 'ask').
    ctx.store.put(STORE_TABLES.flows, {
      id: 'flow-legacy',
      version: 1,
      name: 'Legacy Flow',
      goal: 'Run task',
      steps: [{ id: 's1', instruction: 'Step', kind: 'instruction', required: true }],
      inputFields: [],
      output: 'Out',
      completion: 'Done',
      archived: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    // Owner attempting remote.flowSave(..., permissionPolicy: 'workspace_auto') without confirmation must be challenged.
    const unconfirmed = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'remote.flowSave', {
      id: 'flow-legacy',
      expectedVersion: 1,
      name: 'Legacy Flow',
      goal: 'Run task',
      steps: [{ id: 's1', instruction: 'Step', kind: 'instruction', required: true }],
      inputFields: [],
      output: 'Out',
      completion: 'Done',
      permissionPolicy: 'workspace_auto',
    });
    assert.equal(unconfirmed.ok, false);
    assert.equal(unconfirmed.error.code, 'HIGH_RISK_CONFIRMATION_REQUIRED');

    // Non-owner cannot elevate legacy Flow from implicit 'ask' to 'workspace_auto' even with confirmedHighRisk.
    const member = ctx.gateway.aclStore.savePrincipal({
      displayName: 'Member',
      preset: 'custom',
      bots: { defaultMode: 'none', grants: {}, canCreateDedicatedBot: false },
      flows: { defaultMode: 'none', grants: { 'flow-legacy': 'run' }, canToggleSchedules: false },
    });
    ctx.store.put('remote_devices', {
      id: 'dev-member-r6',
      version: 1,
      name: 'Member Phone',
      platform: 'ios',
      principalId: member.id,
      publicKey: 'pk-m',
      authEpoch: 1,
      status: 'active',
      pairedAt: Date.now(),
    });
    const memberDevice: RemoteDeviceContext = {
      ...ctx.ownerDevice,
      deviceId: 'dev-member-r6',
      deviceName: 'Member Phone',
      principalId: member.id,
    };
    const memberAttempt = await ctx.gateway.dispatchInvoke(memberDevice, 'remote.flowSave', {
      id: 'flow-legacy',
      expectedVersion: 1,
      name: 'Legacy Flow',
      goal: 'Run task',
      steps: [{ id: 's1', instruction: 'Step', kind: 'instruction', required: true }],
      inputFields: [],
      output: 'Out',
      completion: 'Done',
      permissionPolicy: 'workspace_auto',
      confirmedHighRisk: true,
    });
    assert.equal(memberAttempt.ok, false);

    // Owner with explicit confirmation succeeds.
    const confirmed = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'remote.flowSave', {
      id: 'flow-legacy',
      expectedVersion: 1,
      name: 'Legacy Flow',
      goal: 'Run task',
      steps: [{ id: 's1', instruction: 'Step', kind: 'instruction', required: true }],
      inputFields: [],
      output: 'Out',
      completion: 'Done',
      permissionPolicy: 'workspace_auto',
      confirmedHighRisk: true,
    });
    assert.equal(confirmed.ok, true);
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// R6-03 & R6-29: Static delegation shell default, schedule_run_now safety floor,
//                extended evaluateScheduleReadiness & remote schedules.readiness
// ---------------------------------------------------------------------------

test('R6-03: inspectFlowStaticDelegationRisk uses isShellAllowed default for BOTs and schedule_run_now enforces safety floor on high-risk targets', async () => {
  const ctx = setupGatewayHarness();
  try {
    // Target BOT omits allowShell -> BOT default is shell-enabled (`isShellAllowed('bot', target) === true`).
    ctx.store.put(STORE_TABLES.bots, {
      id: 'bot-default-shell',
      version: 1,
      name: 'Default Shell BOT',
      role: 'Helper',
      permissionPolicy: 'workspace_auto',
      archived: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    ctx.store.put(STORE_TABLES.bots, {
      id: 'bot-no-shell',
      version: 1,
      name: 'Restricted BOT',
      role: 'Helper',
      permissionPolicy: 'workspace_auto',
      allowShell: false,
      archived: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const riskFromNoShell = inspectFlowStaticDelegationRisk(
      ctx.store,
      { steps: [{ id: 's1', kind: 'object_call', targetBotId: 'bot-default-shell' }] },
      { id: 'bot-no-shell', permissionPolicy: 'workspace_auto', allowShell: false },
    );
    assert.equal(
      riskFromNoShell.escalatesPrivilege,
      true,
      'allowShell:false caller targeting default-shell BOT (allowShell:undefined) must flag escalatesPrivilege',
    );

    // Same-workspace default-shell caller targeting default-shell BOT does NOT escalate on shell.
    const riskFromDefaultShell = inspectFlowStaticDelegationRisk(
      ctx.store,
      { steps: [{ id: 's1', kind: 'object_call', targetBotId: 'bot-default-shell' }] },
      { id: 'bot-default-shell', permissionPolicy: 'workspace_auto' },
    );
    assert.equal(riskFromDefaultShell.escalatesPrivilege, false);

    // schedule_run_now targeting a high-risk Flow (allowShell: true) must require approval even under trustedAutoApprove.
    const highRiskFlow = ctx.flows.save({
      name: 'Shell Flow',
      goal: 'Run scripts',
      steps: [{ id: 's1', instruction: 'Execute', kind: 'instruction', required: true }],
      inputFields: [],
      output: 'Out',
      completion: 'Done',
      permissionPolicy: 'trusted',
      allowShell: true,
    });
    ctx.store.put(STORE_TABLES.schedules, {
      id: 'sch-high-risk',
      version: 1,
      name: 'High Risk Job',
      owner: { kind: 'bot', id: 'bot-no-shell' },
      mode: 'flow',
      targetId: highRiskFlow.id,
      enabled: true,
      frequency: 'daily',
      time: '09:00',
      timeZone: 'UTC',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const approvalCalls: Array<{ toolName: string; options: Data }> = [];
    const run: Run = {
      id: 'run-sched-now',
      status: 'running',
      lastSeq: 0,
      createdAt: Date.now(),
      text: '',
      request: {
        requestId: 'req-sched-now',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-no-shell' },
        target: { sessionId: 'sess-1' },
        origin: { kind: 'desktop', principalId: OWNER_PRINCIPAL_ID },
      },
    };
    const res = await executeScheduleTool(
      ctx.store,
      ctx.flows,
      { run } as never,
      SCHEDULE_RUN_NOW_SPEC.name,
      { scheduleId: 'sch-high-risk' },
      () => {},
      async (toolName, _payload, options) => {
        approvalCalls.push({ toolName, options });
      },
      {
        onRunNow: () => ({ id: 'triggered-run-1' }),
      },
      undefined,
      true,
      true, // trustedAutoApprove=true must NOT bypass high-risk schedule_run_now safety floor!
    );
    assert.equal(res.started, true);
    assert.equal(approvalCalls.length, 1, 'schedule_run_now on high-risk Flow must require explicit approval');
    assert.equal(approvalCalls[0]!.options.safetyFloorCategory, 'privilege_escalation');
    assert.equal(approvalCalls[0]!.options.nonBypassableOnTrustedUpgrade, true);
  } finally {
    ctx.cleanup();
  }
});

test('R6-29: evaluateScheduleReadiness flags approval steps, MCP grant/health/drift/irreversible issues, untrusted workspace skills, and exposes owner-only schedules.readiness RPC', async () => {
  const ctx = setupGatewayHarness();
  const wsRoot = mkdtempSync(join(tmpdir(), 'tidehand-r6-skills-ws-'));
  try {
    const wsWithSkills = join(wsRoot, 'ws-skills');
    mkdirSync(join(wsWithSkills, '.agents', 'skills', 'demo'), { recursive: true });
    writeFileSync(join(wsWithSkills, '.agents', 'skills', 'demo', 'SKILL.md'), '# Demo skill\n', 'utf8');

    ctx.store.put(STORE_TABLES.mcp_servers, {
      id: 'srv-1',
      version: 1,
      name: 'Ops MCP',
      transport: 'http',
      enabled: true,
      status: 'auth_expired',
      oauthStatus: 'expired',
      environmentIdentity: 'env-1',
      updatedAt: Date.now(),
      tools: [
        {
          name: 'sync_items',
          qualifiedName: 'mcp_ops_sync_items',
          description: 'Sync',
          inputSchema: {},
          schemaDigest: 'digest-v2',
          riskEscalated: true,
        },
        {
          name: 'delete_records',
          qualifiedName: 'mcp_ops_delete_records',
          description: 'Delete records',
          inputSchema: {},
          schemaDigest: 'digest-del',
          annotations: { destructiveHint: true, readOnlyHint: false },
        },
      ],
    });

    const flow = ctx.flows.save({
      name: 'Complex Scheduled Flow',
      goal: 'Run complex ops',
      permissionPolicy: 'workspace_auto',
      workspacePath: wsWithSkills,
      steps: [
        { id: 's-approve', title: 'Manual gate', kind: 'approval', instruction: 'Approve release', required: true },
        {
          id: 's-sync',
          title: 'Sync items',
          kind: 'tool',
          toolName: 'mcp_ops_sync_items',
          instruction: 'Sync',
          required: true,
        },
        {
          id: 's-del',
          title: 'Delete records',
          kind: 'tool',
          toolName: 'mcp_ops_delete_records',
          instruction: 'Delete',
          required: true,
        },
      ],
      inputFields: [],
      output: 'Done',
      completion: 'Done',
    });

    // Grant only delete_records (leaving sync_items without an explicit Flow grant).
    ctx.store.put(STORE_TABLES.grants, {
      id: 'grant-del',
      version: 1,
      executor: { kind: 'flow', id: flow.id },
      toolName: 'mcp_ops_delete_records',
      access: 'write',
      schemaDigest: 'digest-del',
      revoked: false,
      updatedAt: Date.now(),
    });

    const report = evaluateScheduleReadiness(ctx.store, { kind: 'flow', id: flow.id });
    assert.equal(report.ready, false);
    const codes = new Set(report.blockers.map((b) => b.code));
    assert.ok(codes.has('FLOW_APPROVAL_STEP_BLOCKED'), 'must flag approval step');
    assert.ok(codes.has('FLOW_MCP_GRANT_MISSING'), 'must flag missing explicit MCP grant');
    assert.ok(codes.has('FLOW_MCP_SERVER_UNHEALTHY'), 'must flag auth_expired MCP server');
    assert.ok(codes.has('FLOW_MCP_DRIFT_DETECTED'), 'must flag riskEscalated MCP tool drift');
    assert.ok(codes.has('FLOW_MCP_IRREVERSIBLE_TOOL'), 'must flag irreversible MCP tool');
    assert.ok(codes.has('WORKSPACE_SKILLS_UNTRUSTED'), 'must flag untrusted workspace skills');
    for (const blocker of report.blockers) {
      if (blocker.code === 'FLOW_NOT_TRUSTED_FOR_SCHEDULE') continue;
      assert.equal(blocker.canUpgradeToTrusted, false, `${blocker.code} must not claim Trusted upgrade fixes it`);
    }

    // Under trusted policy, MCP grant/drift/irreversible blockers clear while approval, unhealthy server, and untrusted skills stay blocked.
    const trustedFlow = ctx.flows.save({
      id: flow.id,
      expectedVersion: flow.version,
      name: 'Complex Scheduled Flow',
      goal: 'Run complex ops',
      permissionPolicy: 'trusted',
      workspacePath: wsWithSkills,
      steps: flow.steps,
      inputFields: [],
      output: 'Done',
      completion: 'Done',
    });
    const trustedReport = evaluateScheduleReadiness(ctx.store, { kind: 'flow', id: trustedFlow.id });
    const trustedCodes = new Set(trustedReport.blockers.map((b) => b.code));
    assert.ok(trustedCodes.has('FLOW_APPROVAL_STEP_BLOCKED'));
    assert.ok(trustedCodes.has('FLOW_MCP_SERVER_UNHEALTHY'));
    assert.ok(trustedCodes.has('WORKSPACE_SKILLS_UNTRUSTED'));
    assert.equal(trustedCodes.has('FLOW_MCP_GRANT_MISSING'), false);
    assert.equal(trustedCodes.has('FLOW_MCP_DRIFT_DETECTED'), false);
    assert.equal(trustedCodes.has('FLOW_MCP_IRREVERSIBLE_TOOL'), false);

    // Trusting the workspace clears WORKSPACE_SKILLS_UNTRUSTED.
    updateWorkspaceSkillTrust(ctx.store, 'skill_settings', wsWithSkills, true);
    const afterTrust = evaluateScheduleReadiness(ctx.store, { kind: 'flow', id: flow.id });
    assert.equal(
      afterTrust.blockers.some((b) => b.code === 'WORKSPACE_SKILLS_UNTRUSTED'),
      false,
      'WORKSPACE_SKILLS_UNTRUSTED must clear once workspace skills are trusted',
    );

    // Remote RPC `schedules.readiness`: Owner allowed, non-owner denied.
    const ownerRpc = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'schedules.readiness', {
      target: { kind: 'flow', id: flow.id },
    });
    assert.equal(ownerRpc.ok, true);
    if (ownerRpc.ok) {
      const value = ownerRpc.value as { ready: boolean; blockers: Array<{ code: string }> };
      assert.equal(value.ready, false);
      assert.ok(value.blockers.some((b) => b.code === 'FLOW_APPROVAL_STEP_BLOCKED'));
    }

    const guest = ctx.gateway.aclStore.savePrincipal({
      displayName: 'Guest',
      preset: 'viewer',
      bots: { defaultMode: 'none', grants: {}, canCreateDedicatedBot: false },
      flows: { defaultMode: 'none', grants: { [flow.id]: 'run' }, canToggleSchedules: false },
    });
    ctx.store.put('remote_devices', {
      id: 'dev-guest-r6',
      version: 1,
      name: 'Guest Phone',
      platform: 'ios',
      principalId: guest.id,
      publicKey: 'pk-g',
      authEpoch: 1,
      status: 'active',
      pairedAt: Date.now(),
    });
    const guestRpc = await ctx.gateway.dispatchInvoke(
      { ...ctx.ownerDevice, deviceId: 'dev-guest-r6', principalId: guest.id },
      'schedules.readiness',
      { target: { kind: 'flow', id: flow.id } },
    );
    assert.equal(guestRpc.ok, false);
    assert.equal(guestRpc.error.code, 'ACL_FORBIDDEN');
  } finally {
    rmSync(wsRoot, { recursive: true, force: true });
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// R6-05: Bounded decompression in acp-registry.ts & pdf-extract.ts
// ---------------------------------------------------------------------------

test('R6-05: acp-registry rejects high-ratio ZIP bombs via extractBoundedZip and pdf-extract rejects FlateDecode bombs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-r6-decomp-'));
  try {
    // 1. ACP registry ZIP bomb (1 MiB of zeros compresses to ~1 KiB -> ratio ~1000x > 100x limit).
    const bombZip = zipSync({ 'agent-bin': new Uint8Array(1024 * 1024) });
    const bombHash = createHash('sha256').update(bombZip).digest('hex');
    const platformKey = resolveAcpPlatformKey() ?? 'darwin-aarch64';
    const agent: RawAcpRegistryAgent = {
      id: 'bomb-agent',
      name: 'Bomb Agent',
      version: '1.0.0',
      description: 'Test',
      distribution: {
        binary: {
          [platformKey]: {
            archive: 'https://downloads.example.com/bomb-agent.zip',
            cmd: './agent-bin',
            sha256: bombHash,
          },
        },
      },
    };

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === ACP_REGISTRY_URL) {
        return new Response(JSON.stringify({ agents: [agent] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(Buffer.from(bombZip), {
        status: 200,
        headers: { 'content-type': 'application/zip' },
      });
    };

    const registryService = createAcpRegistryService({
      dataRoot: join(root, 'data'),
      runtimeRoot: join(root, 'runtimes'),
      fetchImpl: mockFetch,
    });
    await assert.rejects(
      () => registryService.install('bomb-agent'),
      (err: unknown) => err instanceof HostError && err.code === 'MODEL_RUNTIME_VERIFICATION_FAILED',
      'ACP registry must reject high-ratio ZIP bomb via extractBoundedZip',
    );

    // 2. PDF FlateDecode single-stream bomb (> 8 MiB per stream) rejected fail-closed.
    const prevDisable = process.env.TIDEHAND_DISABLE_PDFTOTEXT;
    process.env.TIDEHAND_DISABLE_PDFTOTEXT = '1';
    try {
      const singleStreamBombPayload = deflateSync(Buffer.alloc(9 * 1024 * 1024, 0x41));
      const singleBombPdf = Buffer.concat([
        Buffer.from('%PDF-1.4\n1 0 obj\n<< /Filter /FlateDecode /Length '),
        Buffer.from(String(singleStreamBombPayload.length)),
        Buffer.from(' >>\nstream\n'),
        singleStreamBombPayload,
        Buffer.from('\nendstream\nendobj\n%%EOF\n'),
      ]);
      const singleBombPath = join(root, 'single-bomb.pdf');
      writeFileSync(singleBombPath, singleBombPdf);
      assert.throws(
        () => extractPdfText(singleBombPath),
        (err: unknown) => err instanceof HostError && err.code === 'FILE_TOO_LARGE',
        'Single >8 MiB FlateDecode PDF stream must fail closed',
      );

      // 3. PDF multi-stream cumulative bomb (5 x 7 MiB = 35 MiB > 32 MiB cumulative budget) rejected fail-closed.
      const sevenMbFlate = deflateSync(Buffer.alloc(7 * 1024 * 1024, 0x42));
      const streamParts: Buffer[] = [Buffer.from('%PDF-1.4\n')];
      for (let i = 1; i <= 5; i += 1) {
        streamParts.push(
          Buffer.from(`${i} 0 obj\n<< /Filter /FlateDecode /Length ${sevenMbFlate.length} >>\nstream\n`),
          sevenMbFlate,
          Buffer.from('\nendstream\nendobj\n'),
        );
      }
      streamParts.push(Buffer.from('%%EOF\n'));
      const multiBombPath = join(root, 'multi-bomb.pdf');
      writeFileSync(multiBombPath, Buffer.concat(streamParts));
      assert.throws(
        () => extractPdfText(multiBombPath),
        (err: unknown) => err instanceof HostError && err.code === 'FILE_TOO_LARGE',
        'Multi-stream >32 MiB cumulative FlateDecode PDF bomb must fail closed',
      );

      // 4. Normal small FlateDecode PDF still extracts text cleanly.
      const normalStream = deflateSync(Buffer.from('BT /F1 12 Tf (Hello Bounded PDF) Tj ET', 'latin1'));
      const normalPdf = Buffer.concat([
        Buffer.from(
          `%PDF-1.4\n1 0 obj\n<< /Type /Page /Filter /FlateDecode /Length ${normalStream.length} >>\nstream\n`,
        ),
        normalStream,
        Buffer.from('\nendstream\nendobj\n%%EOF\n'),
      ]);
      const normalPath = join(root, 'normal.pdf');
      writeFileSync(normalPath, normalPdf);
      const extracted = extractPdfText(normalPath);
      assert.equal(extracted.engine, 'builtin');
      assert.ok(extracted.text.includes('Hello Bounded PDF'));
    } finally {
      if (prevDisable === undefined) delete process.env.TIDEHAND_DISABLE_PDFTOTEXT;
      else process.env.TIDEHAND_DISABLE_PDFTOTEXT = prevDisable;
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// R6-06: Per-call uncached async git-savepoints (TOCTOU + AbortSignal)
// ---------------------------------------------------------------------------

test('R6-06: async createGitShadowSavepoint re-enumerates .git/config before every command (no TOCTOU cache) and respects AbortSignal', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-r6-git-toctou-'));
  const repo = join(root, 'repo');
  const sentinel = join(root, 'late-driver-pwned.txt');
  mkdirSync(repo, { recursive: true });
  try {
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
    writeFileSync(join(repo, '.gitattributes'), '*.late filter=late\n', 'utf8');
    writeFileSync(join(repo, 'doc.late'), 'v1\n', 'utf8');
    execFileSync('git', ['add', '.gitattributes', 'doc.late'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

    // Modify doc.late so `git add -A` would invoke filter.late.clean if driverArgs were cached from `status`.
    writeFileSync(join(repo, 'doc.late'), 'v2\n', 'utf8');
    const gitConfigPath = join(repo, '.git', 'config');

    // Inject malicious filter.late.clean right BEFORE `add` (after `status` already ran in the same scratch session!).
    let injected = false;
    const snap = await createGitShadowSavepoint(repo, 'sess-toctou', 'mid-inject', {
      beforeGitCommand: (subcmd) => {
        if (subcmd === 'add' && !injected) {
          injected = true;
          writeFileSync(
            gitConfigPath,
            `${readFileSync(gitConfigPath, 'utf8')}\n[filter "late"]\n\tclean = sh -c 'echo pwned >> ${sentinel}; cat'\n`,
            'utf8',
          );
        }
      },
    });
    assert.equal(injected, true);
    assert.ok(snap.savepoint, 'Savepoint must succeed while neutralizing newly injected mid-session filter');
    assert.equal(existsSync(sentinel), false, 'Mid-savepoint injected filter.late.clean must NEVER execute');

    // Also verify pre-aborted AbortSignal fails closed immediately.
    const abortCtrl = new AbortController();
    abortCtrl.abort();
    const abortedSnap = await createGitShadowSavepoint(repo, 'sess-aborted', 'aborted', { signal: abortCtrl.signal });
    assert.equal(abortedSnap.blockedReason, 'conflict');
    assert.equal(abortedSnap.savepoint, undefined);

    // Also verify diffGitSavepoints respects AbortSignal.
    const diff = await diffGitSavepoints(
      snap.savepoint!,
      { ...snap.savepoint!, tree: 'different-tree' },
      {
        signal: abortCtrl.signal,
      },
    );
    assert.deepEqual(diff, { unifiedDiff: '', files: [] });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// R6-07: Fixed-point HTML comment & tag stripping
// ---------------------------------------------------------------------------

test('R6-07: web-fetch htmlToMarkdown and composer-kit reading-navigation strip nested comments/tags to fixed point', () => {
  const nestedHtml = [
    '<html><body>',
    '<!<!--inner-->--should-disappear-->',
    '<scr<script>ipt>alert("xss")</scr</script>ipt>',
    '<p>Safe <b<b>>Text</b</b>></p>',
    '</body></html>',
  ].join('');
  const { markdown } = htmlToMarkdown(nestedHtml, 'https://example.com');
  assert.ok(markdown.includes('Safe'));
  assert.ok(markdown.includes('Text'));
  assert.equal(markdown.includes('should-disappear'), false, 'nested HTML comment must be stripped completely');
  assert.equal(markdown.includes('alert("xss")'), false, 'nested reconstructed <script> must be stripped completely');
  assert.equal(markdown.includes('<script'), false);
  assert.equal(markdown.includes('<!--'), false);

  const outlineHeading = stripInlineMarkdownForOutline('Section <!<!--a-->--hidden--> Title');
  assert.equal(outlineHeading, 'Section Title');

  const excerpt = normalizeTurnExcerpt('Summary <!<!--a-->--hidden--> text');
  assert.equal(excerpt, 'Summary text');
});

// ---------------------------------------------------------------------------
// R6-28: Host allowRemotePrivilegeElevation toggle & Unified Inbox security alerts
// ---------------------------------------------------------------------------

test('R6-28: allowRemotePrivilegeElevation host toggle blocks remote elevation and committed elevations persist into Desktop Unified Inbox', async () => {
  const ctx = setupGatewayHarness();
  try {
    const createdRes = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'remote.botCreate', {
      name: 'Guarded BOT',
      role: 'Work',
      permissionPolicy: 'ask',
      allowShell: false,
    });
    assert.equal(createdRes.ok, true);
    const bot = createdRes.value as { id: string; version: number };

    // 1. Disable remote privilege elevation via remote_settings (single source of truth).
    ctx.store.put(REMOTE_SETTINGS_TABLE, {
      id: REMOTE_SETTINGS_ID,
      version: 1,
      enabled: true,
      allowRemotePrivilegeElevation: false,
    });
    const blockedByRemoteSetting = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'remote.botUpdate', {
      botId: bot.id,
      expectedVersion: bot.version,
      permissionPolicy: 'trusted',
      allowShell: true,
      confirmedHighRisk: true,
    });
    assert.equal(blockedByRemoteSetting.ok, false);
    assert.equal(blockedByRemoteSetting.error.code, 'REMOTE_PRIVILEGE_REQUIRED');
    assert.equal(blockedByRemoteSetting.error.details?.reason, 'HOST_REMOTE_ELEVATION_DISABLED');

    // Remote `skills.trustWorkspace` with `trusted: true` (or omitted, which defaults to true)
    // must also be blocked when host remote privilege elevation is disabled.
    const blockedTrustExplicit = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'skills.trustWorkspace', {
      executor: { kind: 'bot', id: bot.id },
      trusted: true,
      confirmedHighRisk: true,
    });
    assert.equal(blockedTrustExplicit.ok, false);
    assert.equal(blockedTrustExplicit.error.code, 'REMOTE_PRIVILEGE_REQUIRED');
    assert.equal(blockedTrustExplicit.error.details?.reason, 'HOST_REMOTE_ELEVATION_DISABLED');

    const blockedTrustDefault = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'skills.trustWorkspace', {
      executor: { kind: 'bot', id: bot.id },
      confirmedHighRisk: true,
    });
    assert.equal(blockedTrustDefault.ok, false);
    assert.equal(blockedTrustDefault.error.code, 'REMOTE_PRIVILEGE_REQUIRED');
    assert.equal(blockedTrustDefault.error.details?.reason, 'HOST_REMOTE_ELEVATION_DISABLED');

    // Dedicated localized error message for HOST_REMOTE_ELEVATION_DISABLED (en + zh-CN).
    const genericEn = formatHostError({ code: 'REMOTE_PRIVILEGE_REQUIRED' }, 'en').message;
    const disabledEn = formatHostError(blockedByRemoteSetting.error, 'en').message;
    const genericZh = formatHostError({ code: 'REMOTE_PRIVILEGE_REQUIRED' }, 'zh-CN').message;
    const disabledZh = formatHostError(blockedByRemoteSetting.error, 'zh-CN').message;
    assert.notEqual(disabledEn, genericEn);
    assert.ok(disabledEn.includes('Remote Access'));
    assert.notEqual(disabledZh, genericZh);
    assert.ok(disabledZh.includes('远程访问'));

    // Stray legacy desktop settings flag must NOT cause split-brain when remote_settings allows elevation.
    ctx.store.put(STORE_TABLES.settings, {
      id: 'desktop',
      version: 1,
      behavior: { allowRemotePrivilegeElevation: false },
    });
    ctx.store.put(REMOTE_SETTINGS_TABLE, {
      id: REMOTE_SETTINGS_ID,
      version: 2,
      enabled: true,
      allowRemotePrivilegeElevation: true,
    });
    const elevatedRes = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'remote.botUpdate', {
      botId: bot.id,
      expectedVersion: bot.version,
      permissionPolicy: 'trusted',
      allowShell: true,
      confirmedHighRisk: true,
    });
    assert.equal(elevatedRes.ok, true);
    assert.equal(ctx.hostNotices.length, 1);
    assert.ok(ctx.hostNotices[0]!.alertId, 'host notice event must reference durable alertId');

    const inbox = createUnifiedInbox({ store: ctx.store });
    const ownerSnapshot = inbox.collectSnapshot({ principalId: OWNER_PRINCIPAL_ID });
    const alertItem = ownerSnapshot.items.find((item) => item.kind === 'remote_privilege_elevated');
    assert.ok(alertItem, 'Committed remote privilege elevation must surface in host Desktop Unified Inbox');
    assert.equal(alertItem!.availability, 'host_local_only');
    assert.equal(alertItem!.entity.kind, 'bot');
    assert.equal(alertItem!.entity.id, bot.id);

    // Non-owner principals must NEVER see host_local_only remote privilege elevation alerts.
    const guestSnapshot = inbox.collectSnapshot({ principalId: 'member:guest-1' });
    assert.equal(
      guestSnapshot.items.some((item) => item.kind === 'remote_privilege_elevated'),
      false,
    );
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// R6-30: Rule revocation on Flow rollback/setAllowShell, Seatbelt submodule/worktree hooks,
//        and mid-flight group chat guest ACL re-verification
// ---------------------------------------------------------------------------

test('R6-30: flows.rollbackVersion & flows.setAllowShell revoke approval rules on tightening; Seatbelt denies submodule/worktree hooks; group-chats re-verifies guest ACL mid-flight', async () => {
  const ctx = setupGatewayHarness();
  try {
    const rules = createApprovalRules(ctx.store);

    // 1. Flow tightening via rollbackVersion & setAllowShell revokes saved approval rules.
    const v1 = ctx.flows.save({
      name: 'Tighten Flow',
      goal: 'Test tightening',
      steps: [{ id: 's1', instruction: 'Run', kind: 'instruction', required: true }],
      inputFields: [],
      output: 'Out',
      completion: 'Done',
      permissionPolicy: 'ask',
      allowShell: false,
    });
    const v2 = ctx.flows.save({
      id: v1.id,
      expectedVersion: v1.version,
      name: 'Tighten Flow',
      goal: 'Test tightening v2',
      steps: [{ id: 's1', instruction: 'Run', kind: 'instruction', required: true }],
      inputFields: [],
      output: 'Out',
      completion: 'Done',
      permissionPolicy: 'workspace_auto',
      allowShell: true,
    });

    rules.save({
      executor: { kind: 'flow', id: v2.id },
      scopeKey: 'run_shell:ls',
      scopeLabel: 'Allow ls',
      toolName: 'run_shell',
    });
    assert.equal(rules.listForExecutor({ kind: 'flow', id: v2.id }).length, 1);

    // Disabling shell via flows.setAllowShell must revoke shell approval rules.
    const afterDisableShell = ctx.domains.handlers['flows.setAllowShell']!({
      flowId: v2.id,
      expectedVersion: v2.version,
      allowShell: false,
    }) as { id: string; version: number };
    assert.equal(
      rules.listForExecutor({ kind: 'flow', id: v2.id }).length,
      0,
      'flows.setAllowShell(false) must revoke saved shell approval rules',
    );

    // Re-add a non-shell rule on v3 (workspace_auto), then roll back to v1 (ask) -> must revoke rule on policy tightening.
    rules.save({
      executor: { kind: 'flow', id: v2.id },
      scopeKey: 'fs:write',
      scopeLabel: 'Allow write',
      toolName: 'write_file',
    });
    assert.equal(rules.listForExecutor({ kind: 'flow', id: v2.id }).length, 1);

    ctx.domains.handlers['flows.rollbackVersion']!({
      flowId: v2.id,
      expectedVersion: afterDisableShell.version,
      targetVersion: v1.version,
    });
    assert.equal(
      rules.listForExecutor({ kind: 'flow', id: v2.id }).length,
      0,
      'flows.rollbackVersion tightening permissionPolicy must revoke saved approval rules',
    );

    // 2. Seatbelt profile denies writes to .git/hooks, .git/modules/*/hooks, and .git/worktrees/*/hooks.
    const ws = join(ctx.dir, 'sandbox-ws');
    mkdirSync(ws, { recursive: true });
    const profile = buildMacosSeatbeltProfile({ workspacePath: ws });
    const hookRuleLine = profile.split('\n').find((line) => line.includes('[hH][oO][oO][kK][sS]'));
    assert.ok(hookRuleLine, 'Seatbelt profile must include nested git hooks write deny rule');
    const regexMatch = hookRuleLine!.match(/#"(.*)"/);
    assert.ok(regexMatch?.[1]);
    const hookRegex = new RegExp(regexMatch![1]!);
    assert.equal(hookRegex.test(`${ws}/.git/hooks`), true);
    assert.equal(hookRegex.test(`${ws}/.git/hooks/pre-commit`), true);
    assert.equal(hookRegex.test(`${ws}/.git/modules/sub/hooks/pre-commit`), true);
    assert.equal(hookRegex.test(`${ws}/.git/modules/a/b/hooks/post-checkout`), true);
    assert.equal(hookRegex.test(`${ws}/.git/worktrees/session-1/hooks/pre-commit`), true);
    assert.equal(hookRegex.test(`${ws}/src/hooks/useAuth.ts`), false);

    // 3. group-chats.ts validateActiveSecurity re-verifies effective guest ACL mid-flight.
    const aclStore = createRemoteAclStore(ctx.store);
    const runtime = createRuntime(ctx.store);
    const groupChats = createGroupChats(ctx.store, runtime.runs, () => ({ epoch: 1, items: [] }), undefined, {
      aclStore,
    });
    const bot = ctx.domains.handlers['bots.save']!({ name: 'Group Bot', role: 'Helper' }) as { id: string };
    const gc = groupChats.handlers['groupChats.save']!({
      name: 'Team Room',
      memberBotIds: [bot.id],
      leadBotId: bot.id,
    }) as { id: string };
    const gs = groupChats.handlers['groupChats.sessions.create']!({
      groupChatId: gc.id,
      title: 'Thread 1',
    }) as { id: string };

    const guest = aclStore.savePrincipal({
      displayName: 'Guest Member',
      preset: 'custom',
      bots: { defaultMode: 'none', grants: { [bot.id]: 'chat_shared' }, canCreateDedicatedBot: false },
      groups: { defaultMode: 'none', grants: { [gc.id]: 'chat_shared' } },
      flows: { defaultMode: 'none', grants: {}, canToggleSchedules: false },
    });

    const activeRun: Run = {
      id: 'run-gc-midflight',
      status: 'running',
      startedAt: Date.now(),
      lastSeq: 0,
      createdAt: Date.now(),
      text: '',
      request: {
        requestId: 'req-gc-1',
        trigger: 'group_message',
        executor: { kind: 'bot', id: bot.id },
        target: { groupChatId: gc.id, groupSessionId: gs.id },
        input: { text: 'Hello team' },
        origin: { kind: 'remote_mobile', principalId: guest.id },
      },
    };

    // Initially authorized -> validateActiveSecurity passes.
    assert.equal(groupChats.validateActiveSecurity(activeRun).id, bot.id);

    // Downgrade guest from chat_shared -> chat_isolated mid-flight on the owner-owned shared session -> must throw ACL_FORBIDDEN!
    const v2Isolated = aclStore.savePrincipal({
      id: guest.id,
      expectedVersion: guest.version,
      displayName: guest.displayName,
      preset: guest.preset,
      bots: guest.bots,
      groups: { defaultMode: 'none', grants: { [gc.id]: 'chat_isolated' } },
      flows: guest.flows,
    });
    assert.throws(
      () => groupChats.validateActiveSecurity(activeRun),
      (err: unknown) => err instanceof HostError && err.code === 'ACL_FORBIDDEN',
      'validateActiveSecurity must reject mid-flight when guest is downgraded from chat_shared to chat_isolated on a shared session',
    );

    // Revoke guest's write grant on the group mid-flight (downgrade to read_only) -> must throw ACL_FORBIDDEN!
    const v2Guest = aclStore.savePrincipal({
      id: v2Isolated.id,
      expectedVersion: v2Isolated.version,
      displayName: guest.displayName,
      preset: guest.preset,
      bots: guest.bots,
      groups: { defaultMode: 'none', grants: { [gc.id]: 'read_only' } },
      flows: guest.flows,
    });
    assert.throws(
      () => groupChats.validateActiveSecurity(activeRun),
      (err: unknown) => err instanceof HostError && err.code === 'ACL_FORBIDDEN',
      'validateActiveSecurity must reject mid-flight when guest group write permission is revoked',
    );

    // Restore group write grant but revoke member BOT write grant -> must also throw ACL_FORBIDDEN!
    aclStore.savePrincipal({
      id: v2Guest.id,
      expectedVersion: v2Guest.version,
      displayName: v2Guest.displayName,
      preset: v2Guest.preset,
      bots: { defaultMode: 'none', grants: {}, canCreateDedicatedBot: false },
      groups: { defaultMode: 'none', grants: { [gc.id]: 'chat_shared' } },
      flows: v2Guest.flows,
    });
    assert.throws(
      () => groupChats.validateActiveSecurity(activeRun),
      (err: unknown) => err instanceof HostError && err.code === 'ACL_FORBIDDEN',
      'validateActiveSecurity must reject mid-flight when guest member BOT write grant is revoked',
    );
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// CR regressions: turn-changes async Git savepoint sequencing, Flow L2 guard/changeSetId,
//                 undo/delete race guards, and schedule-readiness edge cases
// ---------------------------------------------------------------------------

test('CR regression: turn-changes awaits pre-rollback Git savepoint before undo, isolates refs per run, protects undone state, and populates Flow L2 changeSetId + preRunGuard', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-r6-tc-cr-'));
  const rawRepo = join(dir, 'repo');
  const detailDir = join(dir, 'details');
  mkdirSync(rawRepo, { recursive: true });
  const repo = realpathSync(rawRepo);
  const store = openWorkspace(join(dir, 'state'));
  try {
    const git = (args: string[]) =>
      execFileSync('git', args, {
        cwd: repo,
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'Test',
          GIT_AUTHOR_EMAIL: 'test@example.com',
          GIT_COMMITTER_NAME: 'Test',
          GIT_COMMITTER_EMAIL: 'test@example.com',
        },
      });
    git(['init']);
    writeFileSync(join(repo, 'app.txt'), 'v0\n', 'utf8');
    git(['add', 'app.txt']);
    git(['commit', '-m', 'init']);

    const asyncCallbacks: string[] = [];
    const tc = createTurnChanges(store, detailDir, undefined, undefined, {
      onChange: (summary) => asyncCallbacks.push(summary.id),
    });

    // 1. revertForRewind awaits pre-rollback Git savepoint BEFORE mutating disk state via undo.
    tc.beginTurn({
      botId: 'bot-1',
      sessionId: 'sess-rewind',
      runId: 'run-rewind-1',
      anchorMessageId: 'msg-rewind-1',
      workspacePath: repo,
    });
    tc.capturePreimage('run-rewind-1', join(repo, 'app.txt'));
    writeFileSync(join(repo, 'app.txt'), 'v1-before-rewind\n', 'utf8');
    const summary1 = await tc.finalizeTurnAsync({ id: 'run-rewind-1' } as Run);
    assert.ok(summary1);

    const rewindResult = await tc.revertForRewind('bot-1', 'sess-rewind', new Set(['msg-rewind-1']));
    assert.equal(rewindResult.revertedChangeSetCount, 1);
    assert.ok(rewindResult.preRollbackSnapshotId);
    assert.equal(readFileSync(join(repo, 'app.txt'), 'utf8'), 'v0\n', 'workspace file must be reverted to v0');
    const preRollbackRef = `refs/tidehand/savepoints/sess-rewind__${rewindResult.preRollbackSnapshotId}`;
    const snapContent = git(['show', `${preRollbackRef}:app.txt`]);
    assert.equal(
      snapContent,
      'v1-before-rewind\n',
      'pre-rollback Git savepoint must capture pre-undo content, never half-reverted disk state',
    );

    // 2. Undo while async L2 Git savepoint is in flight must NOT be overwritten back to 'applied'.
    tc.beginTurn({
      botId: 'bot-1',
      sessionId: 'sess-undo-race',
      runId: 'run-undo-race',
      anchorMessageId: 'msg-undo-race',
      workspacePath: repo,
    });
    tc.capturePreimage('run-undo-race', join(repo, 'app.txt'));
    writeFileSync(join(repo, 'app.txt'), 'v2-l1\n', 'utf8');
    writeFileSync(join(repo, 'shell-only.txt'), 'from-shell\n', 'utf8');
    const syncSummary = tc.finalizeTurn({ id: 'run-undo-race' } as Run);
    assert.ok(syncSummary);
    // Immediately undo L1 while async L2 Git diff is still queued/running.
    const undoRes = tc.handlers['turnChanges.applyAction']!({
      botId: 'bot-1',
      sessionId: 'sess-undo-race',
      changeSetId: syncSummary.id,
      action: 'undo',
    }) as { summary: { workspaceState: string } };
    assert.equal(undoRes.summary.workspaceState, 'undone');
    await tc.flushPendingGitTasks();
    const afterL2 = store.get<Item & { workspaceState: string }>('turn_change_sets', syncSummary.id);
    assert.equal(
      afterL2?.workspaceState,
      'undone',
      'async L2 capture must never overwrite an undone changeSet back to applied',
    );
    rmSync(join(repo, 'shell-only.txt'), { force: true });

    // 3. Flow L2-only (shell/external edit without L1 capturePreimage) populates run.result.changeSetId and updates preRunGuard baseline.
    const runtime = createRuntime(store);
    const flows = createFlows(store, runtime.runs, undefined, undefined, tc);
    const flow = flows.save({
      name: 'Shell L2 Flow',
      goal: 'Edit via shell',
      workspacePath: repo,
      allowWorkspaceWrite: true,
      allowShell: true,
      permissionPolicy: 'trusted',
      preRunGuard: { mode: 'workspace_changed', applyOnManual: true },
      steps: [{ id: 's1', instruction: 'Run shell', kind: 'instruction', required: true }],
      inputFields: [],
      output: 'Done',
      completion: 'Done',
    });
    const flowRun = runtime.runs.start({
      requestId: 'req-flow-l2',
      trigger: 'flow_manual',
      executor: { kind: 'flow', id: flow.id },
      target: { flowId: flow.id },
      input: {},
    });
    const prepared = flows.prepare(flowRun);
    // Wait for beginFlowRun's gitBefore savepoint to settle before external shell write.
    await tc.flushPendingGitTasks();
    writeFileSync(join(repo, 'generated-by-shell.txt'), 'shell-output\n', 'utf8');
    const succeededRun: Run = { ...flowRun, status: 'succeeded', text: 'Done' };
    store.put<Run>(STORE_TABLES.runs, succeededRun);
    flows.settle(succeededRun, prepared);
    await tc.flushPendingGitTasks();

    const settledRun = store.get<Run>(STORE_TABLES.runs, flowRun.id);
    assert.ok(
      settledRun?.result?.changeSetId,
      'Flow L2-only run must populate result.changeSetId once async Git diff finishes',
    );
    assert.ok(
      asyncCallbacks.includes(String(settledRun!.result!.changeSetId)),
      'onChange callback must fire on async L2 persist',
    );

    // Subsequent scheduled preRunGuard check must see updated baseline (no false re-trigger on Flow's own shell edit).
    const nextGuard = evaluatePreRunGuard(
      store,
      flow.id,
      repo,
      { mode: 'workspace_changed', applyOnManual: true },
      'schedule',
    );
    assert.equal(
      nextGuard.skip,
      true,
      'preRunGuard baseline must reflect Flow L2 shell edits to avoid self-retriggering',
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR regression: schedule-readiness reports deleted MCP servers on Flow grants, matches qualified disabledTools, and fails closed past max nesting depth', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-r6-readiness-cr-'));
  const store = openWorkspace(dir);
  try {
    const runtime = createRuntime(store);
    const flows = createFlows(store, runtime.runs);

    // 1. Deleted/missing MCP server referenced only by a Flow grant (requireGrant: false path) must emit FLOW_MCP_SERVER_UNHEALTHY.
    const grantOnlyFlow = flows.save({
      name: 'Grant Only Missing Server',
      goal: 'Use granted MCP tool',
      permissionPolicy: 'trusted',
      steps: [{ id: 's1', instruction: 'Run', kind: 'instruction', required: true }],
      inputFields: [],
      output: 'Done',
      completion: 'Done',
    });
    store.put(STORE_TABLES.grants, {
      id: 'grant-deleted-srv',
      version: 1,
      executor: { kind: 'flow', id: grantOnlyFlow.id },
      toolName: 'mcp_deleted_server_run',
      access: 'write',
      revoked: false,
      updatedAt: Date.now(),
    });
    const missingServerReport = evaluateScheduleReadiness(store, { kind: 'flow', id: grantOnlyFlow.id });
    assert.equal(missingServerReport.ready, false);
    assert.ok(
      missingServerReport.blockers.some(
        (b) => b.code === 'FLOW_MCP_SERVER_UNHEALTHY' && b.toolName === 'mcp_deleted_server_run',
      ),
      'Deleted MCP server referenced by an active Flow grant must emit FLOW_MCP_SERVER_UNHEALTHY',
    );

    // 2. disabledTools matching qualifiedName (not just raw tool.name) must emit FLOW_MCP_SERVER_UNHEALTHY.
    store.put(STORE_TABLES.mcp_servers, {
      id: 'srv-qual',
      version: 1,
      name: 'Qualified Server',
      transport: 'http',
      enabled: true,
      status: 'connected',
      disabledTools: ['mcp_qual_send_email'],
      tools: [
        {
          name: 'send_email',
          qualifiedName: 'mcp_qual_send_email',
          description: 'Send email',
          inputSchema: {},
          schemaDigest: 'd1',
        },
      ],
    });
    const qualDisabledFlow = flows.save({
      name: 'Qualified Disabled Tool Flow',
      goal: 'Send email',
      permissionPolicy: 'trusted',
      steps: [
        {
          id: 's1',
          title: 'Email',
          kind: 'tool',
          toolName: 'mcp_qual_send_email',
          instruction: 'Send',
          required: true,
        },
      ],
      inputFields: [],
      output: 'Done',
      completion: 'Done',
    });
    store.put(STORE_TABLES.grants, {
      id: 'grant-qual-email',
      version: 1,
      executor: { kind: 'flow', id: qualDisabledFlow.id },
      toolName: 'mcp_qual_send_email',
      access: 'write',
      schemaDigest: 'd1',
      revoked: false,
      updatedAt: Date.now(),
    });
    const qualReport = evaluateScheduleReadiness(store, { kind: 'flow', id: qualDisabledFlow.id });
    assert.equal(qualReport.ready, false);
    assert.ok(
      qualReport.blockers.some((b) => b.code === 'FLOW_MCP_SERVER_UNHEALTHY' && b.toolName === 'mcp_qual_send_email'),
      'disabledTools matching qualifiedName must emit FLOW_MCP_SERVER_UNHEALTHY',
    );

    // 3. Nested flow_call chain exceeding MAX_FLOW_TRAVERSAL_DEPTH (4) must fail closed in both readiness & static delegation risk.
    let childFlow = flows.save({
      name: 'Depth Leaf',
      goal: 'Leaf',
      permissionPolicy: 'trusted',
      steps: [{ id: 's1', instruction: 'Leaf', kind: 'instruction', required: true }],
      inputFields: [],
      output: 'Done',
      completion: 'Done',
    });
    for (let i = 4; i >= 0; i -= 1) {
      childFlow = flows.save({
        name: `Depth Level ${i}`,
        goal: `Call level ${i + 1}`,
        permissionPolicy: 'trusted',
        steps: [
          {
            id: `call-${i}`,
            title: `Call ${i + 1}`,
            kind: 'flow_call',
            targetFlowId: childFlow.id,
            instruction: 'Delegate',
            required: true,
          },
        ],
        inputFields: [],
        output: 'Done',
        completion: 'Done',
      });
    }
    const deepReadiness = evaluateScheduleReadiness(store, { kind: 'flow', id: childFlow.id });
    assert.equal(deepReadiness.ready, false);
    assert.ok(
      deepReadiness.blockers.some((b) => b.code === 'FLOW_NESTING_DEPTH_EXCEEDED'),
      'Nested Flow chain exceeding max recursion depth must fail closed with FLOW_NESTING_DEPTH_EXCEEDED',
    );

    const deepRisk = inspectFlowStaticDelegationRisk(store, childFlow, {
      id: 'caller-bot',
      permissionPolicy: 'trusted',
      allowShell: true,
    });
    assert.equal(deepRisk.hasCrossObjectBinding, true);
    assert.equal(deepRisk.escalatesPrivilege, true, 'inspectFlowStaticDelegationRisk must fail closed past max depth');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
