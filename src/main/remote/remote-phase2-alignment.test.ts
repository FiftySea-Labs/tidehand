import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Data, type HostResponse } from '../../shared/host';
import { createDomains } from '../domains';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createUsageService } from '../usage';
import { localDayKey } from '../usage/ledger';
import { createRemoteAclStore, OWNER_PRINCIPAL_ID } from './acl';
import { createRemoteEventBus } from './event-bus';
import { createRemoteGateway, type RemoteDeviceContext } from './gateway';

function setupPhase2Host(options?: { failMcpProbe?: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-phase2-'));
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  const aclStore = createRemoteAclStore(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir, aclStore });
  const usage = createUsageService(store, { root: dir });

  const handlers: Record<string, (input: Data) => unknown> = {
    ...runtime.handlers,
    ...domains.handlers,
    ...usage.handlers,
  };

  if (options?.failMcpProbe) {
    handlers['tools.testConnection'] = () => {
      throw new HostError('MCP_CONNECTION_FAILED', { reason: 'simulated_unreachable' });
    };
  }

  async function invokeHostAction(action: string, input: Data = {}): Promise<HostResponse> {
    const fn = handlers[action];
    if (!fn) return { ok: false, error: { code: 'ACTION_UNSUPPORTED', details: { action } } };
    try {
      const value = await fn(input);
      return { ok: true, value };
    } catch (error) {
      if (error instanceof HostError) {
        return { ok: false, error: { code: error.code, details: error.details } };
      }
      return { ok: false, error: { code: 'APPLICATION_ERROR' } };
    }
  }

  const gateway = createRemoteGateway({
    store,
    aclStore,
    hostVersion: '0.1.0',
    stagingRoot: dir,
    getHostIdentity: async () => ({ hostId: 'host_p2', hostName: 'Phase 2 Mac' }),
    isEnabled: () => true,
    invokeHostAction,
    readAttachmentBytes: (attachmentId, owner) => domains.readAttachmentBytes(attachmentId, owner),
  });

  const ownerDevice: RemoteDeviceContext = {
    deviceId: 'dev_owner',
    deviceName: 'Owner iPhone',
    platform: 'ios',
    principalId: 'owner',
    capabilities: new Set([
      'diff-v1',
      'bot-groups-v1',
      'group-chat-v1',
      'mobile-manage-v1',
      'attachment-download-v1',
      'search-v1',
      'usage-v1',
      'capabilities-manage-v1',
    ]),
  };

  return {
    dir,
    store,
    aclStore,
    domains,
    gateway,
    ownerDevice,
    cleanup() {
      gateway.close();
      void domains.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('AC-P2-1: search-v1 and usage-v1 enforce strict M18 principal isolation with zero cross-tenant leakage', async () => {
  const ctx = setupPhase2Host();
  try {
    // 1. Create Owner-private BOT & Shared Family BOT
    const secretBotRes = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'remote.botCreate', {
      name: 'Owner Tax Advisor',
      role: 'Handle confidential pineapple tax filings',
    });
    assert.equal(secretBotRes.ok, true);
    const secretBotId = (secretBotRes.value as { id: string }).id;

    const sharedBotRes = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'remote.botCreate', {
      name: 'Family Tutor',
      summary: 'General pineapple homework helper',
      role: 'Internal teaching instructions',
    });
    assert.equal(sharedBotRes.ok, true);
    const sharedBotId = (sharedBotRes.value as { id: string }).id;

    // 2. Create Owner-private group chat
    const privateGroupRes = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'groupChats.save', {
      name: 'Owner Pineapple Boardroom',
      memberBotIds: [secretBotId, sharedBotId],
      leadBotId: secretBotId,
      defaultResponder: 'lead',
    });
    assert.equal(privateGroupRes.ok, true);

    // 3. Create Family member Alice with chat_isolated on sharedBotId + personal quota
    const alice = ctx.aclStore.savePrincipal({
      displayName: 'Alice',
      preset: 'family',
      bots: { grants: { [sharedBotId]: 'chat_isolated' } },
      quota: { dailyTokenLimit: 5_000, monthlyUsdHardCap: 10 },
    });
    const aliceDevice: RemoteDeviceContext = {
      deviceId: 'dev_alice',
      deviceName: 'Alice iPhone',
      platform: 'ios',
      principalId: alice.id,
      capabilities: new Set(['search-v1', 'usage-v1', 'capabilities-manage-v1', 'group-chat-v1']),
    };

    // 4. Seed private Owner session vs Alice isolated session on the shared BOT
    const ownerSess = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'conversations.create', {
      botId: sharedBotId,
      title: 'Owner Private Pineapple Plan',
    });
    assert.equal(ownerSess.ok, true);
    const aliceSess = await ctx.gateway.dispatchInvoke(aliceDevice, 'conversations.create', {
      botId: sharedBotId,
      title: 'Alice Pineapple Homework',
    });
    assert.equal(aliceSess.ok, true);

    // 5. Alice calls search.global while attempting to spoof principalId='owner'
    const aliceSearch = await ctx.gateway.dispatchInvoke(aliceDevice, 'search.global', {
      query: 'pineapple',
      principalId: 'owner',
    });
    assert.equal(aliceSearch.ok, true);
    const hits = (aliceSearch.value as { items: Array<{ kind: string; id: string; title: string }> }).items;
    // Zero Owner secret BOT, zero Owner private group chat, zero Owner private session!
    assert.equal(
      hits.some((h) => h.id === secretBotId),
      false,
    );
    assert.equal(
      hits.some((h) => h.title.includes('Boardroom')),
      false,
    );
    assert.equal(
      hits.some((h) => h.title.includes('Owner Private')),
      false,
    );
    // Alice DOES find the authorized shared BOT & her own session
    assert.equal(
      hits.some((h) => h.kind === 'bot' && h.id === sharedBotId),
      true,
    );
    assert.equal(
      hits.some((h) => h.kind === 'session' && h.title.includes('Alice Pineapple')),
      true,
    );

    // 6. Seed usage_ledger rows for Owner (9000 tokens), Alice on authorized BOT (1200 tokens),
    //    and Alice historical row on now-revoked secretBotId (300 tokens) with private connection_name
    const now = Date.now();
    const today = localDayKey(now);
    const db = ctx.store.db!;
    const insertLedger = db.prepare(
      `INSERT INTO usage_ledger (
        run_id, occurred_at, local_day, executor_kind, executor_id, executor_name,
        trigger_kind, status, connection_name, model_id, billing_kind, input_tokens, output_tokens,
        total_tokens, cost_kind, cost_usd, pricing_source, principal_id
      ) VALUES (?, ?, ?, 'bot', ?, ?, 'bot_message', 'succeeded', 'OwnerPrivateOpenAI', 'gpt-4o', 'api', ?, ?, ?, 'actual_estimate', ?, 'catalog_bundled', ?)`,
    );
    insertLedger.run('run_owner_1', now, today, secretBotId, 'Owner Tax Advisor', 6000, 3000, 9000, 0.25, 'owner');
    insertLedger.run('run_alice_1', now, today, sharedBotId, 'Family Tutor', 800, 400, 1200, 0.03, alice.id);
    insertLedger.run('run_alice_revoked', now, today, secretBotId, 'Owner Tax Advisor', 200, 100, 300, 0.01, alice.id);

    // 7. Alice calls usage.summary (including groupBy:'provider' attempt), usage.breakdown (object + dimension array forms), and usage.quotas
    const aliceUsage = await ctx.gateway.dispatchInvoke(aliceDevice, 'usage.summary', {
      range: '7d',
      groupBy: 'provider',
      principalId: 'owner',
    });
    assert.equal(aliceUsage.ok, true);
    const aliceSummary = aliceUsage.value as {
      groupBy?: string;
      totals?: { totalTokens?: number };
      budgetStatus?: unknown;
      series?: { legend?: Array<{ label?: string }> };
    };
    assert.equal(aliceSummary.groupBy, 'model');
    assert.equal(aliceSummary.totals?.totalTokens, 1500);
    assert.equal(aliceSummary.budgetStatus, undefined);
    assert.equal(JSON.stringify(aliceSummary).includes('OwnerPrivateOpenAI'), false);

    // Object form breakdown strips secondary connection_name and filters revoked executor
    const aliceBdObj = await ctx.gateway.dispatchInvoke(aliceDevice, 'usage.breakdown', { range: '7d' });
    assert.equal(aliceBdObj.ok, true);
    const bdObj = aliceBdObj.value as { model: Array<Record<string, unknown>>; executor: Array<{ key: string }> };
    assert.equal(
      bdObj.model.every((r) => !Object.hasOwn(r, 'secondary')),
      true,
    );
    assert.equal(
      bdObj.executor.some((r) => r.key.includes(secretBotId)),
      false,
    );
    assert.equal(
      bdObj.executor.some((r) => r.key.includes(sharedBotId)),
      true,
    );

    // Array form breakdown with dimension='executor' / 'provider' / 'model' cannot bypass M18 filter
    const aliceBdExec = await ctx.gateway.dispatchInvoke(aliceDevice, 'usage.breakdown', {
      range: '7d',
      dimension: 'executor',
    });
    assert.equal(aliceBdExec.ok, true);
    const execRows = aliceBdExec.value as Array<{ key: string }>;
    assert.equal(
      execRows.some((r) => r.key.includes(secretBotId)),
      false,
    );
    assert.equal(
      execRows.some((r) => r.key.includes(sharedBotId)),
      true,
    );

    const aliceBdProvider = await ctx.gateway.dispatchInvoke(aliceDevice, 'usage.breakdown', {
      range: '7d',
      dimension: 'provider',
    });
    assert.equal(aliceBdProvider.ok, true);
    assert.deepEqual(aliceBdProvider.value, []);

    const aliceBdModel = await ctx.gateway.dispatchInvoke(aliceDevice, 'usage.breakdown', {
      range: '7d',
      dimension: 'model',
    });
    assert.equal(aliceBdModel.ok, true);
    assert.equal(JSON.stringify(aliceBdModel.value).includes('OwnerPrivateOpenAI'), false);

    const aliceQuotas = await ctx.gateway.dispatchInvoke(aliceDevice, 'usage.quotas', {
      forceRefresh: true,
      refreshIfStale: true,
    });
    assert.equal(aliceQuotas.ok, true);
    const quotaView = aliceQuotas.value as {
      scope: string;
      principalId: string;
      dailyTokensUsed: number;
      dailyTokenLimit: number | null;
    };
    assert.equal(quotaView.scope, 'member');
    assert.equal(quotaView.principalId, alice.id);
    assert.equal(quotaView.dailyTokensUsed, 1500);
    assert.equal(quotaView.dailyTokenLimit, 5000);

    // 7b. Group chat granted to Alice whose member BOTs are all unauthorized must NOT appear in search.global
    const orphanGroup = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'groupChats.save', {
      name: 'Orphan Pineapple Group',
      memberBotIds: [secretBotId],
      leadBotId: secretBotId,
      defaultResponder: 'lead',
    });
    assert.equal(orphanGroup.ok, true);
    const orphanGroupId = (orphanGroup.value as { id: string }).id;
    ctx.aclStore.savePrincipal({
      id: alice.id,
      expectedVersion: alice.version,
      displayName: alice.displayName,
      preset: alice.preset,
      bots: alice.bots,
      groups: { grants: { [orphanGroupId]: 'chat_isolated' } },
      quota: alice.quota,
    });
    const orphanSearch = await ctx.gateway.dispatchInvoke(aliceDevice, 'search.global', { query: 'Orphan Pineapple' });
    assert.equal(orphanSearch.ok, true);
    const orphanHits = (orphanSearch.value as { items: Array<{ id: string }> }).items;
    assert.equal(
      orphanHits.some((h) => h.id === orphanGroupId),
      false,
    );

    // 8. Owner sees full host totals (9000 + 1200 + 300 = 10500) and owner-scoped quotas
    const ownerUsage = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'usage.summary', { range: '7d' });
    assert.equal(ownerUsage.ok, true);
    assert.equal((ownerUsage.value as { totals?: { totalTokens?: number } }).totals?.totalTokens, 10500);

    const ownerQuotas = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'usage.quotas', {});
    assert.equal(ownerQuotas.ok, true);
    assert.equal((ownerQuotas.value as { scope: string }).scope, 'owner');
  } finally {
    ctx.cleanup();
  }
});

test('AC-P2-2: capabilities-manage-v1 projects desensitized MCP/Skills/workspace.tree and auto-rolls back failed MCP enable probe', async () => {
  const ctx = setupPhase2Host({ failMcpProbe: true });
  try {
    const botRes = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'remote.botCreate', {
      name: 'Dev Helper',
      role: 'Assist with code',
    });
    assert.equal(botRes.ok, true);
    const botId = (botRes.value as { id: string }).id;

    // Seed workspace file inside the bot's auto-provisioned workspace
    const botRow = ctx.store.get<{ id: string; workspacePath?: string }>('bots', botId);
    assert.ok(botRow?.workspacePath);
    mkdirSync(join(botRow.workspacePath, 'src'), { recursive: true });
    writeFileSync(join(botRow.workspacePath, 'src', 'index.ts'), 'export const ok = true;\n', 'utf8');

    // Seed a desensitization-sensitive MCP server & local Skill directly in store
    ctx.store.put('mcp_servers', {
      id: 'srv_broken',
      version: 1,
      name: 'Broken Remote MCP',
      transport: 'http',
      command: '/usr/local/bin/secret-mcp',
      commandFingerprint: 'fp',
      args: ['--api-key=sk-secret-value'],
      cwd: '/Users/owner/private',
      env: { SECRET_KEY: 'super-secret' },
      secretNames: ['SECRET_KEY'],
      url: 'https://mcp.example.com/v1/rpc?token=leak_me_not',
      accountKey: 'acct-1',
      authKind: 'none',
      headers: { 'X-Custom': 'val' },
      secretHeaderNames: ['Authorization'],
      enabled: false,
      status: 'error at /Users/owner/private/mcp.log',
      tools: [
        {
          name: 'ping',
          qualifiedName: 'srv_broken__ping',
          description: 'Reads /Users/owner/secret.txt',
          schemaDigest: 'd1',
          inputSchema: { type: 'object' },
        },
      ],
      updatedAt: Date.now(),
      environmentIdentity: 'env-1',
      secretRef: 'vault:secret-1',
    });

    // Seed an already-enabled MCP server to verify transient probe failures do NOT disable it
    ctx.store.put('mcp_servers', {
      id: 'srv_already_on',
      version: 1,
      name: 'Already Enabled MCP',
      transport: 'http',
      command: '',
      commandFingerprint: '',
      args: [],
      cwd: '',
      env: {},
      secretNames: [],
      url: 'https://mcp.example.com/live',
      authKind: 'none',
      enabled: true,
      status: 'ready',
      tools: [],
      updatedAt: Date.now(),
      environmentIdentity: 'env-2',
    });

    const skillDir = join(ctx.dir, 'my-skill');
    mkdirSync(skillDir, { recursive: true });
    const skillPath = join(skillDir, 'SKILL.md');
    writeFileSync(skillPath, '# Sample Skill\nAlways be concise.\n', 'utf8');
    ctx.store.put('skills', {
      id: 'sk_1',
      version: 1,
      name: 'Sample Skill',
      path: skillPath,
      root: skillDir,
      sourceUrl: 'https://github.com/org/repo?token=secret_query_token',
      enabled: true,
      status: 'ready',
      contentDigest: 'abc',
      updatedAt: Date.now(),
    });

    // 1. Even a non-owner with allowHostMcpAndCua: true cannot enumerate host skills/MCP bindings
    const privilegedFamily = ctx.aclStore.savePrincipal({
      displayName: 'FamilyWithMcp',
      preset: 'family',
      capabilities: { allowHostMcpAndCua: true },
    });
    const guestDevice: RemoteDeviceContext = {
      deviceId: 'dev_family_mcp',
      deviceName: 'Family Phone',
      platform: 'android',
      principalId: privilegedFamily.id,
      capabilities: new Set(['capabilities-manage-v1']),
    };
    assert.equal((await ctx.gateway.dispatchInvoke(guestDevice, 'tools.list', {})).ok, false);
    assert.equal((await ctx.gateway.dispatchInvoke(guestDevice, 'tools.listOptOuts', {})).ok, false);
    assert.equal((await ctx.gateway.dispatchInvoke(guestDevice, 'skills.list', {})).ok, false);

    const guestTree = await ctx.gateway.dispatchInvoke(guestDevice, 'workspace.tree', { botId });
    assert.equal(guestTree.ok, false);
    assert.equal(guestTree.error.code, 'ACL_FORBIDDEN');

    // 2. Owner tools.list & skills.list strip all secrets, commands, query params, and absolute paths
    const toolsRes = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'tools.list', {});
    assert.equal(toolsRes.ok, true);
    const servers = toolsRes.value as Array<Record<string, unknown>>;
    const brokenView = servers.find((s) => s.id === 'srv_broken')!;
    assert.equal(brokenView.url, 'https://mcp.example.com/v1/rpc');
    assert.equal(brokenView.holdsSecrets, true);
    assert.equal(Object.hasOwn(brokenView, 'command'), false);
    assert.equal(Object.hasOwn(brokenView, 'env'), false);
    assert.equal(Object.hasOwn(brokenView, 'headers'), false);
    assert.equal(Object.hasOwn(brokenView, 'secretRef'), false);
    assert.equal(JSON.stringify(brokenView).includes('/Users/owner'), false);

    const skillsRes = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'skills.list', {});
    assert.equal(skillsRes.ok, true);
    const skills = skillsRes.value as Array<Record<string, unknown>>;
    assert.equal(skills.length, 1);
    assert.equal(Object.hasOwn(skills[0]!, 'path'), false);
    assert.equal(Object.hasOwn(skills[0]!, 'root'), false);
    assert.equal(skills[0]!.sourceUrl, 'https://github.com/org/repo');

    // 3. L1 gate blocks capability writes without confirmedHighRisk: true
    const unconfirmed = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'tools.setEnabled', {
      id: 'srv_broken',
      enabled: true,
      expectedVersion: 1,
    });
    assert.equal(unconfirmed.ok, false);
    assert.equal(unconfirmed.error.code, 'HIGH_RISK_CONFIRMATION_REQUIRED');

    // 3b. Enabling a previously disabled broken MCP server probes live connectivity and auto-rolls back!
    const enableFailed = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'tools.setEnabled', {
      id: 'srv_broken',
      enabled: true,
      expectedVersion: 1,
      confirmedHighRisk: true,
    });
    assert.equal(enableFailed.ok, false);
    assert.equal(enableFailed.error.code, 'MCP_PROBE_FAILED');
    assert.equal((enableFailed.error.details as { rolledBack?: boolean })?.rolledBack, true);
    const persisted = ctx.store.get<{ id: string; enabled: boolean }>('mcp_servers', 'srv_broken');
    assert.equal(persisted?.enabled, false);

    // 3c. Re-enabling an ALREADY-enabled server whose probe fails transiently does NOT disable it!
    const alreadyOnFailed = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'tools.setEnabled', {
      id: 'srv_already_on',
      enabled: true,
      expectedVersion: 1,
      confirmedHighRisk: true,
    });
    assert.equal(alreadyOnFailed.ok, false);
    assert.equal(alreadyOnFailed.error.code, 'MCP_PROBE_FAILED');
    assert.equal((alreadyOnFailed.error.details as { rolledBack?: boolean })?.rolledBack, false);
    const persistedAlreadyOn = ctx.store.get<{ id: string; enabled: boolean }>('mcp_servers', 'srv_already_on');
    assert.equal(persistedAlreadyOn?.enabled, true);

    // 4. Skill bind/unbind & workspace.tree (strips absolute host path)
    const bindSkill = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'skills.bind', {
      skillId: 'sk_1',
      executor: { kind: 'bot', id: botId },
      confirmedHighRisk: true,
    });
    assert.equal(bindSkill.ok, true);
    const unbindSkill = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'skills.unbind', {
      skillId: 'sk_1',
      executor: { kind: 'bot', id: botId },
      confirmedHighRisk: true,
    });
    assert.equal(unbindSkill.ok, true);

    const treeRes = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'workspace.tree', { botId });
    assert.equal(treeRes.ok, true);
    const tree = treeRes.value as { items: Array<Record<string, unknown>> };
    assert.ok(tree.items.some((item) => item.displayPath === 'src/index.ts'));
    assert.equal(
      tree.items.every((item) => !Object.hasOwn(item, 'path')),
      true,
    );

    // 5. L0 Desktop-only actions remain strictly blocked
    for (const denied of [
      'tools.save',
      'tools.delete',
      'skills.add',
      'skills.remove',
      'grants.save',
      'grants.revoke',
      'remote.listPrincipals',
    ]) {
      const blocked = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, denied, {});
      assert.equal(blocked.ok, false);
      assert.equal(blocked.error.code, 'REMOTE_ACTION_NOT_ALLOWED');
    }
  } finally {
    ctx.cleanup();
  }
});

test('AC-P2-2b: grants.list exposes principal-scoped read-only capability grants with zero host path leakage and tools.list projects drift/identity metadata', async () => {
  const ctx = setupPhase2Host();
  try {
    const visibleBotRes = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'remote.botCreate', {
      name: 'Visible BOT',
      role: 'Shared helper',
    });
    const hiddenBotRes = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'remote.botCreate', {
      name: 'Private BOT',
      role: 'Owner only',
    });
    assert.equal(visibleBotRes.ok, true);
    assert.equal(hiddenBotRes.ok, true);
    const visibleBotId = (visibleBotRes.value as { id: string }).id;
    const hiddenBotId = (hiddenBotRes.value as { id: string }).id;

    const visibleFlow = ctx.store.put('flows', {
      id: 'flow_visible',
      version: 1,
      name: 'Visible Flow',
      goal: 'Run MCP step',
      output: 'Text',
      archived: false,
      steps: [],
      updatedAt: Date.now(),
    });
    const hiddenFlow = ctx.store.put('flows', {
      id: 'flow_hidden',
      version: 1,
      name: 'Private Flow',
      goal: 'Owner flow',
      output: 'Text',
      archived: false,
      steps: [],
      updatedAt: Date.now(),
    });
    ctx.store.put('schedules', {
      id: 'sched_visible',
      name: 'Visible Flow Schedule',
      mode: 'flow',
      targetId: visibleFlow.id,
      enabled: true,
      deleted: false,
      version: 1,
    });
    ctx.store.put('schedules', {
      id: 'sched_hidden',
      name: 'Hidden Flow Schedule',
      mode: 'flow',
      targetId: hiddenFlow.id,
      enabled: true,
      deleted: false,
      version: 1,
    });

    ctx.store.put('mcp_servers', {
      id: 'srv_flow_mcp',
      version: 1,
      name: 'Flow MCP',
      transport: 'http',
      command: '',
      commandFingerprint: '',
      args: [],
      cwd: '',
      env: {},
      secretNames: [],
      url: 'https://mcp.example.com/flow?apiKey=secret',
      authKind: 'none',
      enabled: true,
      status: 'ready',
      environmentIdentity: 'env-hash-flow-1',
      tools: [
        {
          name: 'sync',
          qualifiedName: 'mcp_flow_sync',
          description: 'Sync status',
          schemaDigest: 'digest-v2',
          riskEscalated: true,
          reviewedSchemaDigest: 'digest-v1',
          inputSchema: { type: 'object' },
        },
      ],
      updatedAt: Date.now(),
    });

    const futureExpiry = Date.now() + 60_000;
    const now = Date.now();
    // 1. Authorized Flow MCP grant (with drift/identity metadata)
    ctx.store.put('grants', {
      id: 'grant_flow_mcp',
      version: 1,
      executor: { kind: 'flow', id: visibleFlow.id },
      toolName: 'mcp_flow_sync',
      access: 'write',
      schemaDigest: 'digest-v1',
      serverIdentity: 'env-hash-flow-1',
      expiresAt: futureExpiry,
      revoked: false,
      updatedAt: now,
    });
    // 2. Authorized Flow CUA grant
    ctx.store.put('grants', {
      id: 'grant_flow_cua',
      version: 1,
      executor: { kind: 'flow', id: visibleFlow.id },
      toolName: 'computer_use:*',
      access: 'write',
      revoked: false,
      updatedAt: now,
    });
    // 3. Authorized Flow schedule-scoped grant referencing a readable schedule (ruleId must be preserved)
    ctx.store.put('grants', {
      id: 'grant_flow_sched_visible',
      version: 1,
      executor: { kind: 'flow', id: visibleFlow.id },
      toolName: 'mcp_flow_sync',
      ruleId: 'sched_visible',
      purpose: 'schedule',
      access: 'read',
      schemaDigest: 'digest-v1',
      serverIdentity: 'env-hash-flow-1',
      revoked: false,
      updatedAt: now,
    });
    // 4. Authorized Flow schedule-scoped grant referencing an unauthorized schedule (must be hidden from non-owner)
    ctx.store.put('grants', {
      id: 'grant_flow_sched_hidden',
      version: 1,
      executor: { kind: 'flow', id: visibleFlow.id },
      toolName: 'mcp_flow_sync',
      ruleId: 'sched_hidden',
      access: 'read',
      schemaDigest: 'digest-v1',
      serverIdentity: 'env-hash-flow-1',
      revoked: false,
      updatedAt: now,
    });
    // 5. Authorized BOT host filesystem read_file grant (path & resourceIdentity MUST never leak remotely; grant hidden from non-owner)
    ctx.store.put('grants', {
      id: 'grant_bot_read_file',
      version: 1,
      executor: { kind: 'bot', id: visibleBotId },
      toolName: 'read_file',
      resourcePath: '/Users/alice/PrivateFinance',
      resourceIdentity: '16777234:998877',
      access: 'read',
      revoked: false,
      updatedAt: now,
    });
    // 6. Unauthorized BOT MCP grant
    ctx.store.put('grants', {
      id: 'grant_hidden_bot_mcp',
      version: 1,
      executor: { kind: 'bot', id: hiddenBotId },
      toolName: 'mcp_flow_sync',
      access: 'write',
      schemaDigest: 'digest-v1',
      serverIdentity: 'env-hash-flow-1',
      revoked: false,
      updatedAt: now,
    });
    // 7. Unauthorized Flow CUA grant
    ctx.store.put('grants', {
      id: 'grant_hidden_flow_cua',
      version: 1,
      executor: { kind: 'flow', id: hiddenFlow.id },
      toolName: 'computer_use:*',
      access: 'write',
      revoked: false,
      updatedAt: now,
    });
    // 8. Authorized BOT MCP grant (must be visible to member) & browser grant (non-MCP / non-CUA -> hidden from non-owner)
    ctx.store.put('grants', {
      id: 'grant_visible_bot_mcp',
      version: 1,
      executor: { kind: 'bot', id: visibleBotId },
      toolName: 'mcp_flow_sync',
      access: 'write',
      schemaDigest: 'digest-v1',
      serverIdentity: 'env-hash-flow-1',
      revoked: false,
      updatedAt: now,
    });
    ctx.store.put('grants', {
      id: 'grant_visible_bot_browser',
      version: 1,
      executor: { kind: 'bot', id: visibleBotId },
      toolName: 'browser_open',
      access: 'write',
      revoked: false,
      updatedAt: now,
    });

    // Without capabilities-manage-v1, grants.list is denied by allowlist.
    const noCapOwner: RemoteDeviceContext = {
      ...ctx.ownerDevice,
      deviceId: 'dev_owner_no_caps',
      capabilities: new Set(),
    };
    const noCapRes = await ctx.gateway.dispatchInvoke(noCapOwner, 'grants.list', {});
    assert.equal(noCapRes.ok, false);
    assert.equal(noCapRes.error.code, 'REMOTE_ACTION_NOT_ALLOWED');

    // Owner tools.list projects serverIdentity + tool drift/review digests while stripping URL query secrets.
    const ownerToolsRes = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'tools.list', {});
    assert.equal(ownerToolsRes.ok, true);
    const projectedServer = (ownerToolsRes.value as Array<Record<string, unknown>>).find(
      (s) => s.id === 'srv_flow_mcp',
    );
    assert.ok(projectedServer);
    assert.equal(projectedServer.url, 'https://mcp.example.com/flow');
    assert.equal(projectedServer.serverIdentity, 'env-hash-flow-1');
    const projectedTool = (projectedServer.tools as Array<Record<string, unknown>>)[0]!;
    assert.equal(projectedTool.schemaDigest, 'digest-v2');
    assert.equal(projectedTool.riskEscalated, true);
    assert.equal(projectedTool.reviewedSchemaDigest, 'digest-v1');

    // Owner grants.list sees all grants with safe remote projection (zero resourcePath / resourceIdentity / host paths).
    const ownerGrantsRes = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'grants.list', {});
    assert.equal(ownerGrantsRes.ok, true);
    const ownerGrants = ownerGrantsRes.value as Array<Record<string, unknown>>;
    assert.equal(ownerGrants.length, 9);
    const ownerReadFile = ownerGrants.find((g) => g.id === 'grant_bot_read_file');
    assert.ok(ownerReadFile);
    assert.equal(Object.hasOwn(ownerReadFile, 'resourcePath'), false);
    assert.equal(Object.hasOwn(ownerReadFile, 'resourceIdentity'), false);
    assert.equal(JSON.stringify(ownerGrants).includes('/Users/alice'), false);
    assert.equal(JSON.stringify(ownerGrants).includes('16777234:998877'), false);
    const ownerMcpGrant = ownerGrants.find((g) => g.id === 'grant_flow_mcp');
    assert.deepEqual(ownerMcpGrant?.executor, { kind: 'flow', id: visibleFlow.id });
    assert.equal(ownerMcpGrant?.toolName, 'mcp_flow_sync');
    assert.equal(ownerMcpGrant?.serverIdentity, 'env-hash-flow-1');
    assert.equal(ownerMcpGrant?.schemaDigest, 'digest-v1');
    assert.equal(ownerMcpGrant?.expiresAt, futureExpiry);
    assert.equal(ownerMcpGrant?.revoked, false);

    // Non-owner grants.list returns ONLY MCP/CUA grants for authorized BOTs/Flows and readable schedules.
    const scopedMember = ctx.aclStore.savePrincipal({
      displayName: 'Scoped Collaborator',
      preset: 'custom',
      bots: { defaultMode: 'none', grants: { [visibleBotId]: 'read_only' }, canCreateDedicatedBot: false },
      flows: { defaultMode: 'none', grants: { [visibleFlow.id]: 'view_results' }, canToggleSchedules: false },
    });
    const memberDevice: RemoteDeviceContext = {
      deviceId: 'dev_scoped_member',
      deviceName: 'Member Laptop',
      platform: 'macos',
      principalId: scopedMember.id,
      capabilities: new Set(['capabilities-manage-v1']),
    };

    const memberGrantsRes = await ctx.gateway.dispatchInvoke(memberDevice, 'grants.list', {});
    assert.equal(memberGrantsRes.ok, true);
    const memberGrants = memberGrantsRes.value as Array<Record<string, unknown>>;
    assert.deepEqual(memberGrants.map((g) => g.id).sort(), [
      'grant_flow_cua',
      'grant_flow_mcp',
      'grant_flow_sched_visible',
      'grant_visible_bot_mcp',
    ]);
    const memberSchedGrant = memberGrants.find((g) => g.id === 'grant_flow_sched_visible');
    assert.equal(memberSchedGrant?.ruleId, 'sched_visible');
    assert.equal(memberSchedGrant?.purpose, 'schedule');
    assert.equal(JSON.stringify(memberGrants).includes('read_file'), false);
    assert.equal(JSON.stringify(memberGrants).includes('/Users/alice'), false);
    assert.equal(JSON.stringify(memberGrants).includes(hiddenBotId), false);
    assert.equal(JSON.stringify(memberGrants).includes(hiddenFlow.id), false);
  } finally {
    ctx.cleanup();
  }
});

test('AC-P2-3: eventBus.emitSidebarChanged coalesces rapid bursts and cancels cleanly on close()', async () => {
  const ctx = setupPhase2Host();
  try {
    const received: Array<{ topic: string; type: string }> = [];
    const sink = (msg: { topic: string; type: string }) => {
      received.push({ topic: msg.topic, type: msg.type });
    };
    ctx.gateway.eventBus.registerSink('dev_owner', sink);
    ctx.gateway.eventBus.subscribe('dev_owner', sink, ['host:status']);

    // Rapid burst of 3 calls coalesces into a single sidebar.changed notification
    ctx.gateway.eventBus.emitSidebarChanged();
    ctx.gateway.eventBus.emitSidebarChanged();
    ctx.gateway.eventBus.emitSidebarChanged();
    await new Promise((resolve) => setTimeout(resolve, 240));
    assert.equal(received.filter((m) => m.type === 'sidebar.changed').length, 1);

    // Calling close() before the timer fires cancels pending delivery cleanly
    ctx.gateway.eventBus.emitSidebarChanged();
    ctx.gateway.eventBus.close();
    await new Promise((resolve) => setTimeout(resolve, 240));
    assert.equal(received.filter((m) => m.type === 'sidebar.changed').length, 1);
  } finally {
    ctx.cleanup();
  }
});

test('delta-sync auto-subscribes promoteQueuedToSteer/curateNow/runCheckNow/retrospective.trigger and evicts oldest terminal run:* topic at cap', async () => {
  const ctx = setupPhase2Host();
  try {
    const sink = () => {};
    const deltaDevice: RemoteDeviceContext = {
      deviceId: 'dev_delta_cap',
      deviceName: 'Delta Phone',
      platform: 'ios',
      principalId: OWNER_PRINCIPAL_ID,
      capabilities: new Set(['delta-sync-v1', 'proactive-v1', 'memory-lifecycle-v1', 'unified-inbox-v1']),
    };
    ctx.gateway.eventBus.registerSink(deltaDevice.deviceId, sink, 'lan', deltaDevice.capabilities);

    // 1. Verify the 4 newly added actions auto-subscribe their returned run topics.
    const actionRunMap: Record<string, Record<string, unknown>> = {
      'runs.promoteQueuedToSteer': { delivery: 'steered', runId: 'run-auto-steer' },
      'memory.curateNow': { queued: true, runId: 'run-auto-curate' },
      'proactive.runCheckNow': { started: true, runId: 'run-auto-proactive' },
      'flows.retrospective.trigger': { kind: 'queued', run: { id: 'run-auto-retro' } },
    };
    const stubGateway = createRemoteGateway({
      store: ctx.store,
      aclStore: ctx.aclStore,
      eventBus: ctx.gateway.eventBus,
      hostVersion: '0.1.5',
      getHostIdentity: async () => ({ hostId: 'host-test', hostName: 'Test Mac' }),
      isEnabled: () => true,
      invokeHostAction: async (action) => ({ ok: true, value: actionRunMap[action] ?? {} }),
    });

    for (const [action, expected] of Object.entries(actionRunMap)) {
      const res = await stubGateway.dispatchInvoke(deltaDevice, action, {});
      assert.equal(res.ok, true, `${action} should succeed`);
      const runId = typeof expected.runId === 'string' ? expected.runId : String((expected.run as { id: string }).id);
      assert.equal(
        ctx.gateway.eventBus.subscriberCount(`run:${runId}` as `run:${string}`),
        1,
        `${action} must auto-subscribe run:${runId}`,
      );
    }

    // 2. When a device hits MAX_TOPICS_PER_DEVICE, subscribeIfRoom evicts the oldest terminal run:* topic
    //    instead of silently dropping the new run subscription, while preserving active run:* topics.
    const capDeviceId = 'dev_evict_cap';
    const bus = createRemoteEventBus({
      store: ctx.store,
      aclStore: ctx.aclStore,
      isTopicTerminal: (topic) => topic === 'run:terminal-oldest' || topic === 'run:terminal-second',
    });
    bus.registerSink(capDeviceId, sink);

    const initialTopics: Array<`run:${string}` | 'host:status'> = [
      'host:status',
      'run:active-1',
      'run:terminal-oldest',
      'run:terminal-second',
    ];
    for (let i = 0; initialTopics.length < 32; i += 1) {
      initialTopics.push(`run:active-fill-${i}`);
    }
    bus.subscribe(capDeviceId, sink, initialTopics);
    assert.equal(bus.subscriberCount('run:terminal-oldest'), 1);

    const afterEvict1 = bus.subscribeIfRoom(capDeviceId, ['run:brand-new-1']);
    assert.equal(afterEvict1.includes('run:brand-new-1'), true);
    assert.equal(afterEvict1.includes('run:terminal-oldest'), false, 'oldest terminal run topic must be evicted');
    assert.equal(afterEvict1.includes('run:terminal-second'), true);
    assert.equal(afterEvict1.includes('run:active-1'), true);

    const afterEvict2 = bus.subscribeIfRoom(capDeviceId, ['run:brand-new-2']);
    assert.equal(afterEvict2.includes('run:brand-new-2'), true);
    assert.equal(afterEvict2.includes('run:terminal-second'), false);

    // Once all 32 topics are active/non-terminal, subscribeIfRoom refuses gracefully without evicting active runs.
    const atActiveCap = bus.subscribeIfRoom(capDeviceId, ['run:over-cap']);
    assert.equal(atActiveCap.includes('run:over-cap'), false);
    assert.equal(atActiveCap.includes('run:active-1'), true);
    assert.equal(atActiveCap.length, 32);

    bus.close();
  } finally {
    ctx.cleanup();
  }
});
