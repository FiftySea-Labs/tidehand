import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Data, Execution, Item, Run, Runs } from '../../shared/host';
import { openWorkspace } from '../storage/sqlite';
import { createUsageService } from '../usage/index';
import { queryUsageQuotas } from '../usage/analytics';
import { writeQuota, TABLE } from '../models/routes';
import { modelSettings } from '../models/settings';
import type { Connection, Runtime } from '../models/types';
import { createOAuthService } from '../models/oauth';
import { createDomains } from './index';
import { createScheduler } from '../schedules/index';
import { createRemoteAclEnforcer, createRemoteAclStore } from '../remote/acl';
import { projectRemoteResult } from '../remote/projector';
import { formatRemoteScheduleHuman } from '../../../packages/remote-protocol/src/schedule-human';
import { normalizeScheduleList } from '../../../apps/mobile/src/features/flows/flowStore';

function makeHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-1129-'));
  const store = openWorkspace(dir);
  const aclStore = createRemoteAclStore(store);
  let createdAt = Date.now();
  const runs: Runs = {
    start(request) {
      const existing = store.list<Run>('runs').find((row) => row.request.requestId === request.requestId);
      return (
        existing ??
        store.put<Run>('runs', {
          id: randomUUID(),
          request,
          status: 'queued',
          lastSeq: 0,
          createdAt: ++createdAt,
          text: '',
        })
      );
    },
    get(id) {
      return store.get<Run>('runs', id);
    },
    events() {
      return [];
    },
    async wait(id) {
      return store.get<Run>('runs', id)!;
    },
    cancel(id) {
      return store.put<Run>('runs', { ...store.get<Run>('runs', id)!, status: 'cancelled' });
    },
  };
  const domains = createDomains(store, runs, undefined, undefined, { root: dir, aclStore });
  const scheduler = createScheduler(
    store,
    { runs, invalidateSchedule() {} } as unknown as Parameters<typeof createScheduler>[1],
    domains,
  );
  scheduler.pause();
  const allHandlers = { ...domains.handlers, ...scheduler.handlers };
  const invoke = async <T = unknown>(action: string, input: Data = {}): Promise<T> => {
    const fn = allHandlers[action];
    if (!fn) throw new Error(`Missing handler: ${action}`);
    return (await fn(input)) as T;
  };
  return { dir, store, aclStore, runs, domains, scheduler, invoke };
}

test('M1: queryUsageQuotas excludes pendingLogin and deduplicates same-fingerprint Codex accounts; cancelCodexLogin cleans up', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-m1-'));
  const store = openWorkspace(dir);
  try {
    const now = Date.now();
    const activeCodex: Connection = {
      id: 'codex-active',
      version: 1,
      name: 'OpenAI · Codex',
      kind: 'codex',
      authMode: 'local',
      enabled: true,
      identityEpoch: 1,
      createdAt: now - 10_000,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
      accountFingerprint: 'acct-fp-1',
      accountLabel: 'user@example.com',
    };
    const pendingCodex: Connection = {
      id: 'codex-pending',
      version: 1,
      name: 'OpenAI · Codex',
      kind: 'codex',
      pendingLogin: true,
      enabled: true,
      identityEpoch: 1,
      createdAt: now - 5_000,
      configStatus: 'passed',
      catalogStatus: 'unverified',
      authStatus: 'unverified',
    };
    const duplicateStaleCodex: Connection = {
      id: 'codex-dup-stale',
      version: 1,
      name: 'OpenAI · Codex #2',
      kind: 'codex',
      enabled: true,
      identityEpoch: 1,
      createdAt: now - 2_000,
      configStatus: 'passed',
      catalogStatus: 'failed',
      authStatus: 'failed',
      accountFingerprint: 'acct-fp-1',
    };
    store.put(TABLE.connection, activeCodex);
    store.put(TABLE.connection, pendingCodex);
    store.put(TABLE.connection, duplicateStaleCodex);
    writeQuota(store, activeCodex, {
      observedAt: now,
      credits: false,
      windows: [{ minutes: 300, remaining: 99, resetsAt: now + 3_600_000 }],
    });

    const quotas = queryUsageQuotas(store, (c) => c.kind === 'codex', now);
    assert.equal(quotas.length, 1);
    assert.equal(quotas[0]?.connectionId, 'codex-active');
    assert.equal(quotas[0]?.windows[0]?.remaining, 99);

    let forgotten = 0;
    const stubRuntime: Runtime = {
      tools: true,
      async run() {
        throw new Error('not used');
      },
      async forgetProfile() {
        forgotten++;
      },
    };
    const noopSecrets = {
      async get() {
        return undefined;
      },
      async set() {},
      async remove() {},
    };
    const handlers = modelSettings(
      store,
      noopSecrets,
      {
        codex: stubRuntime,
        claude: stubRuntime,
        opencode: stubRuntime,
        pi: stubRuntime,
        antigravity: stubRuntime,
        'acp-plugin': stubRuntime,
      },
      undefined,
      { oauth: createOAuthService(noopSecrets) },
    );
    await handlers['models.cancelCodexLogin']!({ connectionId: 'codex-pending' });
    const afterCancel = store.get<Connection>(TABLE.connection, 'codex-pending');
    assert.equal(afterCancel?.removed, true);
    assert.equal(afterCancel?.enabled, false);
    assert.equal(forgotten, 1);

    const refreshedIds: string[] = [];
    const usage = createUsageService(store, {
      root: dir,
      reportsQuotaFor: (c: Connection) => c.kind === 'codex',
      refreshConnectionQuota: async (connectionId: string) => {
        refreshedIds.push(connectionId);
      },
    });
    const refreshed = (await usage.handlers['usage.quotas']!({ forceRefresh: true })) as Array<{
      connectionId: string;
    }>;
    assert.deepEqual(refreshedIds, ['codex-active']);
    assert.deepEqual(
      refreshed.map((r) => r.connectionId),
      ['codex-active'],
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M2: Ready MCP apps are enabled by default for BOTs and Flows unless manually opted out via tools.unbindServer', async () => {
  const mockServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id?: number; method?: string };
      res.writeHead(200, { 'content-type': 'application/json' });
      if (body.method === 'initialize') {
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {} },
              serverInfo: { name: 'demo', version: '1.0' },
            },
          }),
        );
        return;
      }
      if (body.method === 'tools/list') {
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [
                { name: 'ping_app', description: 'Ping demo app', inputSchema: { type: 'object', properties: {} } },
              ],
            },
          }),
        );
        return;
      }
      if (body.method === 'tools/call') {
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { content: [{ type: 'text', text: 'pong' }] },
          }),
        );
        return;
      }
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }));
    });
  });

  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const address = mockServer.address();
  assert.ok(address && typeof address === 'object');
  const url = `http://127.0.0.1:${address.port}/mcp`;

  const h = makeHarness();
  try {
    const bot = await h.invoke<Item & { id: string }>('bots.save', { name: 'Helper', role: 'General helper' });
    const saved = await h.invoke<Item & { id: string; version: number }>('tools.save', {
      name: 'DemoApp',
      transport: 'http',
      url,
      authKind: 'none',
    });
    const ready = await h.invoke<Item & { id: string; status: string; tools: Array<{ qualifiedName: string }> }>(
      'tools.testConnection',
      {
        serverId: saved.id,
        expectedVersion: saved.version,
      },
    );
    assert.equal(ready.status, 'ready');
    const qualified = ready.tools[0]!.qualifiedName;

    // Without calling tools.bindServer, BOT immediately sees and can invoke the app tool.
    const sent = await h.invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'm2-default-on',
      text: 'Ping demo app',
    });
    const run = h.runs.get(sent.runId)!;
    const prepared = await h.domains.prepare(run);
    assert.ok(prepared.tools?.some((t) => t.name === qualified));

    const execution: Execution = {
      run,
      prepared,
      signal: new AbortController().signal,
      attempt: () => 'attempt-m2',
      phase() {},
      delta() {},
      callTool: async () => undefined,
      async ask() {
        return { decision: 'allow' };
      },
    };
    const res = await h.domains.callTool(execution, 'attempt-m2', 'call-1', qualified, {});
    assert.deepEqual(res, { content: [{ type: 'text', text: 'pong' }] });

    // Manually turning OFF the app for this BOT opts it out and hides/blocks the tool.
    const unbound = await h.invoke<{ revoked: number }>('tools.unbindServer', {
      serverId: ready.id,
      executor: { kind: 'bot', id: bot.id },
    });
    assert.ok(unbound.revoked >= 1);
    const optOuts = await h.invoke<Array<{ serverId: string }>>('tools.listOptOuts', {
      executor: { kind: 'bot', id: bot.id },
    });
    assert.deepEqual(
      optOuts.map((o) => o.serverId),
      [ready.id],
    );
    const afterOptOut = await h.domains.prepare(run);
    assert.ok(!afterOptOut.tools?.some((t) => t.name === qualified));

    // Re-enabling via tools.bindServer removes opt-out and restores the tool.
    await h.invoke('tools.bindServer', { serverId: ready.id, executor: { kind: 'bot', id: bot.id }, access: 'write' });
    const afterRebind = await h.domains.prepare(run);
    assert.ok(afterRebind.tools?.some((t) => t.name === qualified));
  } finally {
    await h.domains.close();
    h.store.close();
    mockServer.closeAllConnections?.();
    mockServer.close();
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test('M3: BOT can discover and call delete_flow with destructive confirmation, pausing attached schedules and supporting Undo', async () => {
  const h = makeHarness();
  try {
    const bot = await h.invoke<Item & { id: string }>('bots.save', { name: 'OpsBot', role: 'Manage flows' });
    const flow = await h.invoke<Item & { id: string; version: number; name: string }>('flows.save', {
      name: 'Hourly Digest',
      goal: 'Summarize updates hourly',
      steps: [{ instruction: 'Gather updates', required: true }],
      output: 'Markdown summary',
    });
    const rule = await h.invoke<Item & { id: string; enabled: boolean }>('schedules.save', {
      name: 'Hourly Digest Rule',
      mode: 'flow',
      targetId: flow.id,
      owner: { kind: 'flow', id: flow.id },
      frequency: 'hourly',
      minute: 15,
      timeZone: 'Asia/Shanghai',
      enabled: true,
    });
    assert.equal(rule.enabled, true);

    const sent = await h.invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'm3-delete-flow',
      text: 'Delete the Hourly Digest flow',
    });
    const run = h.runs.get(sent.runId)!;
    const prepared = await h.domains.prepare(run);
    const deferredNames = (prepared.metadata?.deferredToolNames as string[]) ?? [];
    assert.ok(deferredNames.includes('delete_flow'));

    const askedApprovals: Array<Record<string, unknown>> = [];
    const execution: Execution = {
      run,
      prepared,
      signal: new AbortController().signal,
      attempt: () => 'attempt-m3',
      phase() {},
      delta() {},
      callTool: async () => undefined,
      async ask(_kind, details) {
        askedApprovals.push(details);
        return { decision: 'allow' };
      },
    };

    const deleted = (await h.domains.callTool(execution, 'attempt-m3', 'call-del', 'tool_call', {
      name: 'delete_flow',
      arguments: { flowId: flow.id, reason: 'User requested removal' },
    })) as { deleted: boolean; flowId: string; disabledScheduleCount: number; controlActionId?: string };

    assert.equal(deleted.deleted, true);
    assert.equal(deleted.flowId, flow.id);
    assert.equal(deleted.disabledScheduleCount, 1);
    assert.equal(askedApprovals.length, 1);
    assert.equal(askedApprovals[0]?.riskLevel, 'high');
    assert.equal(askedApprovals[0]?.destructive, true);

    const activeFlows = await h.invoke<Array<{ id: string }>>('flows.list', { includeArchived: false });
    assert.equal(
      activeFlows.some((f) => f.id === flow.id),
      false,
    );
    const schedAfter = h.store.get<Item & { enabled: boolean }>('schedules', rule.id);
    assert.equal(schedAfter?.enabled, false);

    assert.ok(deleted.controlActionId);
    await h.invoke('controlActions.undo', { actionId: deleted.controlActionId });
    const activeFlowsAfterUndo = await h.invoke<Array<{ id: string }>>('flows.list', { includeArchived: false });
    assert.equal(
      activeFlowsAfterUndo.some((f) => f.id === flow.id),
      true,
    );
    const schedRestored = h.store.get<Item & { enabled: boolean }>('schedules', rule.id);
    assert.equal(schedRestored?.enabled, true);
  } finally {
    await h.domains.close();
    h.store.close();
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test('M4: BOT system prompt and list_bots expose groups and peer responsibilities while enforcing M18 ACL isolation', async () => {
  const h = makeHarness();
  try {
    const grpResearch = await h.invoke<Item & { id: string; name: string }>('botGroups.create', { name: '研究团队' });
    const grpPrivate = await h.invoke<Item & { id: string; name: string }>('botGroups.create', { name: '私人财务' });

    const botChief = await h.invoke<Item & { id: string }>('bots.save', {
      name: '大总管',
      role: '负责全局协调与日常事务安排',
      summary: '负责所有杂事',
      groupId: grpResearch.id,
    });
    const botNews = await h.invoke<Item & { id: string }>('bots.save', {
      name: '阿斗爱新闻',
      role: 'PRIVATE-NEWS-PROMPT-DO-NOT-LEAK',
      summary: '每天追踪科技与财经新闻并整理日报',
      groupId: grpResearch.id,
    });
    const botFinance = await h.invoke<Item & { id: string }>('bots.save', {
      name: '财务管家',
      role: 'PRIVATE-FINANCE-PROMPT-DO-NOT-LEAK',
      summary: '处理家庭账单与税务',
      groupId: grpPrivate.id,
    });

    const sent = await h.invoke<{ runId: string }>('conversations.send', {
      botId: botChief.id,
      requestId: 'm4-owner-roster',
      text: '目前有哪些分组，其他 bot 分别做什么？',
    });
    const run = h.runs.get(sent.runId)!;
    const prepared = await h.domains.prepare(run);
    const sysText = prepared.messages.find((m) => m.role === 'system')?.content ?? '';
    assert.match(sysText, /Your current group: 研究团队/);
    assert.match(sysText, /\[Group: 研究团队\]/);
    assert.match(sysText, /阿斗爱新闻: 每天追踪科技与财经新闻并整理日报/);
    assert.match(sysText, /\[Group: 私人财务\]/);
    assert.match(sysText, /财务管家: 处理家庭账单与税务/);
    // F14 isolation: private role instructions must never leak across BOTs.
    assert.equal(sysText.includes('PRIVATE-NEWS-PROMPT-DO-NOT-LEAK'), false);
    assert.equal(sysText.includes('PRIVATE-FINANCE-PROMPT-DO-NOT-LEAK'), false);

    const execution: Execution = {
      run,
      prepared,
      signal: new AbortController().signal,
      attempt: () => 'attempt-m4',
      phase() {},
      delta() {},
      callTool: async () => undefined,
      async ask() {
        return { decision: 'allow' };
      },
    };
    const listed = (await h.domains.callTool(execution, 'attempt-m4', 'call-list-bots', 'tool_call', {
      name: 'list_bots',
      arguments: {},
    })) as {
      currentGroup?: { id: string; name: string };
      groups: Array<{ id: string; name: string }>;
      bots: Array<{ id: string; name: string; isSelf?: boolean; groupName?: string; description?: string }>;
    };
    assert.equal(listed.currentGroup?.name, '研究团队');
    assert.equal(listed.groups.length, 2);
    const newsEntry = listed.bots.find((b) => b.id === botNews.id);
    assert.equal(newsEntry?.groupName, '研究团队');
    assert.equal(newsEntry?.description, '每天追踪科技与财经新闻并整理日报');
    assert.equal(listed.bots.find((b) => b.id === botChief.id)?.isSelf, true);

    const guestPolicy = h.aclStore.savePrincipal({
      id: 'member:guest-1',
      displayName: 'Guest',
      preset: 'family',
      bots: { grants: { [botChief.id]: 'chat_isolated', [botNews.id]: 'read_only' } },
    });
    const guestSent = await h.invoke<{ runId: string }>('conversations.send', {
      botId: botChief.id,
      requestId: 'm4-guest-roster',
      text: 'List peers',
      origin: { kind: 'remote_mobile', principalId: guestPolicy.id },
    });
    const guestRun = h.runs.get(guestSent.runId)!;
    const guestPrepared = await h.domains.prepare(guestRun);
    const guestSys = guestPrepared.messages.find((m) => m.role === 'system')?.content ?? '';
    assert.match(guestSys, /阿斗爱新闻/);
    assert.equal(guestSys.includes('私人财务'), false);
    assert.equal(guestSys.includes('财务管家'), false);
    assert.ok(botFinance.id);
  } finally {
    await h.domains.close();
    h.store.close();
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test('P1 & P2: schedules.list object normalization + ACL filtering + safe formatter; bots.list projection hides default botId workspaceLabel', async () => {
  const h = makeHarness();
  try {
    const botDefault = await h.invoke<Item & { id: string; workspacePath?: string }>('bots.save', {
      name: '默认沙箱 BOT',
      role: 'Auto workspace',
    });
    const customDir = mkdtempSync(join(tmpdir(), 'tidehand-custom-ws-'));
    const botCustom = await h.invoke<Item & { id: string; workspacePath?: string }>('bots.save', {
      name: '自定义目录 BOT',
      role: 'Custom workspace',
      workspacePath: customDir,
    });

    const projected = projectRemoteResult('bots.list', [botDefault, botCustom]) as Array<{
      id: string;
      hasWorkspace?: boolean;
      workspaceLabel?: string;
    }>;
    const projDefault = projected.find((b) => b.id === botDefault.id);
    const projCustom = projected.find((b) => b.id === botCustom.id);
    assert.equal(projDefault?.hasWorkspace, true);
    assert.equal(projDefault?.workspaceLabel, undefined);
    assert.equal(projCustom?.hasWorkspace, true);
    assert.ok(projCustom?.workspaceLabel && projCustom.workspaceLabel.startsWith('tidehand-custom-ws-'));

    const rule = await h.invoke<Item & { id: string }>('schedules.save', {
      name: 'Morning Check',
      mode: 'bot',
      targetId: botDefault.id,
      owner: { kind: 'bot', id: botDefault.id },
      instruction: 'Check morning inbox',
      frequency: 'daily',
      time: '09:30',
      timeZone: 'Asia/Shanghai',
      enabled: true,
    });
    const rawSchedulesPayload = await h.invoke<{ rules: Array<{ id: string }>; occurrences: unknown[] }>(
      'schedules.list',
      {},
    );
    assert.equal(Array.isArray(rawSchedulesPayload), false);
    assert.equal(rawSchedulesPayload.rules.length, 1);

    const normalizedFromObj = normalizeScheduleList(rawSchedulesPayload);
    assert.equal(normalizedFromObj.length, 1);
    assert.equal(normalizedFromObj[0]?.id, rule.id);
    assert.equal(normalizeScheduleList(null).length, 0);
    assert.equal(
      normalizeScheduleList([{ id: 's1', version: 1, name: 'A', enabled: true, frequency: 'daily' }]).length,
      1,
    );

    assert.equal(formatRemoteScheduleHuman({ frequency: 'daily', time: '09:30' }, 'zh-CN'), '每天 09:30');
    assert.equal(formatRemoteScheduleHuman({ frequency: 'future_mode' as never }, 'zh-CN'), '定时任务');
    assert.equal(formatRemoteScheduleHuman(null, 'en'), '—');

    const enforcer = createRemoteAclEnforcer({ store: h.store, aclStore: h.aclStore });
    const guest = h.aclStore.savePrincipal({
      id: 'member:sched-guest',
      displayName: 'Guest',
      preset: 'viewer',
      bots: { grants: { [botCustom.id]: 'read_only' } },
    });
    const filtered = enforcer.filterRpcResult(guest, 'schedules.list', {}, rawSchedulesPayload) as {
      rules: unknown[];
      occurrences: unknown[];
    };
    assert.equal(filtered.rules.length, 0);

    rmSync(customDir, { recursive: true, force: true });
  } finally {
    await h.domains.close();
    h.store.close();
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test('M7: models.disconnect removes configured provider via either id or connectionId and clears secrets & quota', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-m7-'));
  const store = openWorkspace(dir);
  try {
    const removedSecrets: string[] = [];
    const secretBox = new Map<string, string>();
    const secrets = {
      async get(key: string) {
        return secretBox.get(key);
      },
      async set(key: string, value: string) {
        secretBox.set(key, value);
      },
      async remove(key: string) {
        removedSecrets.push(key);
        secretBox.delete(key);
      },
    };
    const stubRuntime: Runtime = {
      tools: true,
      async run() {
        throw new Error('not used');
      },
    };
    const handlers = modelSettings(
      store,
      secrets,
      {
        codex: stubRuntime,
        claude: stubRuntime,
        opencode: stubRuntime,
        pi: stubRuntime,
        antigravity: stubRuntime,
        'acp-plugin': stubRuntime,
      },
      undefined,
      { oauth: createOAuthService(secrets) },
    );

    const saved = (await handlers['models.saveConnection']!({
      kind: 'pi',
      name: 'DeepSeek Test',
      baseUrl: 'https://api.deepseek.com/v1',
      protocol: 'openai-chat',
      apiKey: 'sk-test-secret-123456',
      models: [{ modelId: 'deepseek-chat', name: 'DeepSeek Chat' }],
    })) as { id: string; version: number };

    const rawBefore = store.get<Connection>(TABLE.connection, saved.id)!;
    assert.ok(rawBefore.secretId);
    writeQuota(store, rawBefore, {
      observedAt: Date.now(),
      credits: true,
      windows: [{ minutes: 300, remaining: 80, resetsAt: Date.now() + 60_000 }],
    });

    // Simulate ProviderDetail passing `{ id, expectedVersion, remove: true }`.
    const res = (await handlers['models.disconnect']!({
      id: saved.id,
      expectedVersion: saved.version,
      remove: true,
    })) as { removed: boolean; affected: unknown[] };
    assert.equal(res.removed, true);
    assert.ok(removedSecrets.includes(rawBefore.secretId!));

    const after = store.get<Connection>(TABLE.connection, saved.id);
    assert.equal(after?.removed, true);
    assert.equal(after?.enabled, false);
    assert.equal(after?.disconnected, true);
    assert.equal(store.get(TABLE.quota, `${rawBefore.id}:${rawBefore.identityEpoch}`), undefined);
    assert.equal(
      queryUsageQuotas(store).some((q) => q.connectionId === saved.id),
      false,
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
