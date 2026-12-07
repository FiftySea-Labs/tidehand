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
import { createRemoteAclStore } from './acl';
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

    const aliceQuotas = await ctx.gateway.dispatchInvoke(aliceDevice, 'usage.quotas', {});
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
    for (const denied of ['tools.save', 'tools.delete', 'skills.add', 'skills.remove', 'remote.listPrincipals']) {
      const blocked = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, denied, {});
      assert.equal(blocked.ok, false);
      assert.equal(blocked.error.code, 'REMOTE_ACTION_NOT_ALLOWED');
    }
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
