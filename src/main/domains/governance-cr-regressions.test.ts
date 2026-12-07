import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HostError, type Execution, type Item, type PreparedRun, type Run } from '../../shared/host';
import { evaluateCapabilities } from '../capabilities/registry';
import { getRegisteredRuntimeFetch, registerRuntimeFetch } from '../platform/runtime-fetch';
import type { PrincipalAclPolicy } from '../remote/acl';
import { applyRpcResultFilter } from '../remote/acl/result-filters';
import { projectRemoteResult } from '../remote/projector';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createApprovalService } from '../tools/approval-service';
import { createApprovalRules } from './approval-rules';
import { createBotAutoCompactor } from './bots/auto-compaction';
import { bumpSessionHistoryEpoch } from './bots/conversation-ops';
import type { Bot, Message, Session } from './bots/types';
import { advanceGroupBotCursor } from './group-chat-history';
import { createDomains } from './index';
import { guardedFetch } from './net-guard';
import { createToolModuleRegistry } from './tools/module-registry';

test('CR P0-1: guardedFetch allows Fake-IP for custom non-electron fetch and active proxyResolver, while blocking direct Electron Fake-IP', async () => {
  const prevFetch = getRegisteredRuntimeFetch();
  registerRuntimeFetch(async () => new Response('ok-custom', { status: 200 }), { kind: 'custom' });
  try {
    const res = await guardedFetch('https://example.com/resource', {
      lookupImpl: async () => [{ address: '198.18.0.99', family: 4 }],
      proxyResolver: async () => 'DIRECT',
    });
    assert.equal(res.response.status, 200);
    assert.equal(await res.response.text(), 'ok-custom');
  } finally {
    registerRuntimeFetch(prevFetch ?? null);
  }

  registerRuntimeFetch(async () => new Response('ok-proxy', { status: 200 }), { kind: 'electron-net' });
  try {
    // Active system proxy directive permits Fake-IP resolution.
    const proxied = await guardedFetch('https://example.com/proxied', {
      lookupImpl: async () => [{ address: '198.18.0.99', family: 4 }],
      proxyResolver: async () => 'PROXY 127.0.0.1:7890',
    });
    assert.equal(proxied.response.status, 200);

    // Explicit allowProxyFakeIp=false rejects Fake-IP strictly.
    await assert.rejects(
      () =>
        guardedFetch('https://example.com/direct-fake-ip', {
          allowProxyFakeIp: false,
          lookupImpl: async () => [{ address: '198.18.0.99', family: 4 }],
          proxyResolver: async () => 'DIRECT',
        }),
      (err: unknown) => err instanceof HostError && err.code === 'WEB_SSRF_BLOCKED',
    );
  } finally {
    registerRuntimeFetch(prevFetch ?? null);
  }
});

test('CR P0-2: groupChats.sessions.* strips botCursors across host RPC, ACL filters, and remote projector, and bounds renderedUserContent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-cr-p0-2-'));
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir });
  try {
    const bot = domains.handlers['bots.save']!({ name: 'Alpha', role: 'Helper' }) as Item;
    const gc = domains.handlers['groupChats.save']!({
      name: 'Shared Room',
      memberBotIds: [bot.id],
      leadBotId: bot.id,
    }) as Item;
    const created = domains.handlers['groupChats.sessions.create']!({
      groupChatId: gc.id,
      title: 'Thread 1',
    }) as Record<string, unknown>;
    assert.equal('botCursors' in created, false, 'sessions.create must not expose botCursors');

    // Inject internal cursor containing sensitive renderedUserContent directly into SQLite.
    const rawSession = store.get<Item & { botCursors?: Record<string, unknown> }>(
      'group_sessions',
      String(created.id),
    )!;
    store.put('group_sessions', {
      ...rawSession,
      botCursors: {
        [bot.id]: {
          lastDeliveredSeq: 1,
          summaryVersion: 0,
          harnessEpoch: 1,
          deliveredTurns: [
            { messageSeqs: [1], replySeq: 2, renderedUserContent: '<turn-context>SECRET_OWNER_MEMORY</turn-context>' },
          ],
        },
      },
    });

    const listed = domains.handlers['groupChats.sessions.list']!({ groupChatId: gc.id }) as Array<
      Record<string, unknown>
    >;
    assert.ok(listed.length >= 1);
    assert.equal(
      listed.every((s) => !('botCursors' in s)),
      true,
      'sessions.list must strip botCursors',
    );

    const renamed = domains.handlers['groupChats.sessions.rename']!({
      groupChatId: gc.id,
      groupSessionId: String(created.id),
      title: 'Renamed',
    }) as Record<string, unknown>;
    assert.equal('botCursors' in renamed, false, 'sessions.rename must strip botCursors');

    // Defense-in-depth: projector and result-filters also strip botCursors if passed raw records.
    const fakeRaw = {
      id: String(created.id),
      visibility: 'shared',
      botCursors: { [bot.id]: { secret: 'SECRET_OWNER_MEMORY' } },
    };
    const projectedList = projectRemoteResult('groupChats.sessions.list', [fakeRaw]) as Array<Record<string, unknown>>;
    assert.equal('botCursors' in projectedList[0]!, false);
    assert.equal(JSON.stringify(projectedList).includes('SECRET_OWNER_MEMORY'), false);

    const memberPolicy: PrincipalAclPolicy = {
      id: 'member-1',
      version: 1,
      displayName: 'Member',
      preset: 'family',
      bots: { defaultMode: 'none', grants: {}, canCreateDedicatedBot: false },
      groups: { defaultMode: 'none', grants: { [gc.id]: 'chat_shared' } },
      flows: { defaultMode: 'none', grants: {}, canToggleSchedules: false },
      capabilities: {
        approvalAuthority: 'none',
        workspaceBrowseAndDiff: false,
        workspaceApplyUndo: false,
        artifactDownload: false,
        attachmentUpload: false,
        canSelectBotModel: false,
        memoryAccess: 'none',
        allowHostMcpAndCua: false,
      },
      notifications: {
        receiveOwnRunResults: true,
        receiveAuthorizedFlowResults: false,
        receiveApprovals: false,
      },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const filteredList = applyRpcResultFilter(
      {
        store,
        readBotId: () => '',
        readGroupChatId: (inp) => (typeof inp.groupChatId === 'string' ? inp.groupChatId : ''),
        isScheduleReadable: () => false,
        decorateAttentionForPolicy: (_p, rec) => rec,
      },
      memberPolicy,
      'groupChats.sessions.list',
      { groupChatId: gc.id },
      [fakeRaw],
    ) as Array<Record<string, unknown>>;
    assert.equal('botCursors' in filteredList[0]!, false);

    // Verify per-turn (16 KiB) and cumulative (64 KiB) byte caps in advanceGroupBotCursor.
    let cursor = advanceGroupBotCursor(
      undefined,
      { nextCursorSeq: 1, deliveredSeqs: [1], deliveredUserContent: 'x'.repeat(17_000) },
      2,
    );
    assert.equal(
      cursor.deliveredTurns?.[0]?.renderedUserContent,
      undefined,
      'oversized single turn >16KiB must not be stored',
    );

    for (let i = 0; i < 14; i++) {
      cursor = advanceGroupBotCursor(
        cursor,
        { nextCursorSeq: i + 3, deliveredSeqs: [i + 3], deliveredUserContent: 'y'.repeat(6_000) },
        i + 4,
      );
    }
    const totalStoredBytes = (cursor.deliveredTurns ?? []).reduce(
      (sum, entry) => sum + (entry.renderedUserContent ? Buffer.byteLength(entry.renderedUserContent, 'utf8') : 0),
      0,
    );
    assert.ok(totalStoredBytes <= 64_000, `cumulative renderedUserContent must be <= 64 KiB, got ${totalStoredBytes}`);
  } finally {
    domains.close?.();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR P0-3: approveNativeTool checks policy tightening BEFORE persisting rules, catches allowShell undefined->false, and covers Flows', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-cr-p0-3-'));
  const store = openWorkspace(dir);
  const approvalRules = createApprovalRules(store);
  const service = createApprovalService({
    store,
    mcp: { find: () => undefined } as unknown as Parameters<typeof createApprovalService>[0]['mcp'],
    approvalRules,
    resolveRunPolicy: () => undefined,
    enforceLive: () => {},
  });
  try {
    // 1. Policy tightened trusted -> ask during wait MUST NOT persist rememberRule or session pre-approval.
    store.put('bots', {
      id: 'bot-tighten',
      version: 1,
      name: 'Tighten Bot',
      role: 'Helper',
      permissionPolicy: 'trusted',
      workspacePath: '/tmp/ws-a',
      archived: false,
    });
    const run1: Run = {
      id: 'run-p03-1',
      status: 'running',
      text: '',
      lastSeq: 1,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      request: {
        requestId: 'req-p03-1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-tighten' },
        target: { sessionId: 'sess-p03-1' },
      },
    };
    const prepared1: PreparedRun = { sessionMode: 'new_ephemeral', messages: [], tools: [], metadata: {} };
    let askCalls = 0;
    const exec1: Execution = {
      run: run1,
      prepared: prepared1,
      signal: new AbortController().signal,
      attempt: () => 'att-1',
      phase: () => {},
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => {
        askCalls++;
        if (askCalls === 1) {
          // Owner tightens policy to 'ask' while waiting for approval, then clicks Remember Rule + Session.
          const current = store.get<Item>('bots', 'bot-tighten')!;
          store.put('bots', { ...current, permissionPolicy: 'ask', version: 2 });
        }
        return { decision: 'allow', rememberForSession: true, rememberRule: true };
      },
    };
    const first = await service.approveNativeTool(exec1, {
      toolName: 'Write',
      input: { file_path: '/tmp/ws-a/notes.txt' },
    });
    assert.equal(first.decision, 'deny');
    assert.equal(first.reason, 'TOOL_POLICY_TIGHTENED');
    assert.equal(store.list('approval_rules').length, 0, 'tightened approval must NEVER persist permanent rules');
    assert.equal(
      service.listSessionApprovals('sess-p03-1').scopes.length,
      0,
      'tightened approval must NEVER persist session approvals',
    );

    // Second call MUST still ask (not auto-allowed from leaked session/rule).
    const second = await service.approveNativeTool(exec1, {
      toolName: 'Write',
      input: { file_path: '/tmp/ws-a/notes.txt' },
    });
    assert.equal(second.decision, 'allow');
    assert.equal(askCalls, 2);

    // 2. Default allowShell: undefined (effective true for BOT) tightened to false MUST be denied.
    store.put('bots', {
      id: 'bot-shell-default',
      version: 1,
      name: 'Shell Default Bot',
      role: 'Helper',
      permissionPolicy: 'workspace_auto',
      archived: false,
    });
    const run2: Run = {
      ...run1,
      id: 'run-p03-2',
      request: {
        ...run1.request,
        executor: { kind: 'bot', id: 'bot-shell-default' },
        target: { sessionId: 'sess-p03-2' },
      },
    };
    const exec2: Execution = {
      ...exec1,
      run: run2,
      ask: async () => {
        const cur = store.get<Item>('bots', 'bot-shell-default')!;
        store.put('bots', { ...cur, allowShell: false, version: 2 });
        return { decision: 'allow' };
      },
    };
    const shellRes = await service.approveNativeTool(exec2, { toolName: 'Bash', input: { command: 'ls' } });
    assert.equal(shellRes.decision, 'deny');
    assert.equal(shellRes.reason, 'TOOL_POLICY_TIGHTENED');

    // 3. Flow executor policy tightening trusted -> ask MUST also be caught.
    store.put('flows', {
      id: 'flow-tighten',
      version: 1,
      name: 'Flow Tighten',
      goal: 'Test',
      permissionPolicy: 'trusted',
      archived: false,
    });
    const run3: Run = {
      ...run1,
      id: 'run-p03-3',
      request: {
        ...run1.request,
        trigger: 'flow_manual',
        executor: { kind: 'flow', id: 'flow-tighten' },
        target: { flowId: 'flow-tighten' },
      },
    };
    const exec3: Execution = {
      ...exec1,
      run: run3,
      ask: async () => {
        const cur = store.get<Item>('flows', 'flow-tighten')!;
        store.put('flows', { ...cur, permissionPolicy: 'ask', version: 2 });
        return { decision: 'allow' };
      },
    };
    const flowRes = await service.approveNativeTool(exec3, { toolName: 'Write', input: { file_path: '/tmp/out.txt' } });
    assert.equal(flowRes.decision, 'deny');
    assert.equal(flowRes.reason, 'TOOL_POLICY_TIGHTENED');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR P0-4: bot_collab capability blocks group_message, follow_up, memory_review, and proactive triggers', () => {
  const baseCtx = {
    executorKind: 'bot' as const,
    executorId: 'bot-1',
    permissionPolicy: 'workspace_auto' as const,
    trustedEffective: false,
    planMode: false,
    nonOwner: false,
    isGroupChannel: false,
    isNativeGroupChat: false,
    isReadOnlyHeartbeat: false,
    workspaceBound: false,
    hasWorkspaceRead: false,
    hasWorkspaceWrite: false,
    hasRunOutputDir: false,
    allowShell: false,
    memoryAllowed: true,
    allowHostMcpAndCua: true,
    browserEnabled: false,
    browserProfileAvailable: false,
  };

  for (const blockedTrigger of ['group_message', 'follow_up', 'memory_review', 'proactive']) {
    const snap = evaluateCapabilities({ ...baseCtx, trigger: blockedTrigger });
    assert.equal(snap.byId.bot_collab.ready, false, `bot_collab must be blocked for trigger=${blockedTrigger}`);
    assert.equal(snap.byId.bot_collab.status, 'blocked_by_origin');
  }

  for (const allowedTrigger of ['bot_message', 'object_call', 'schedule', 'schedule_trial']) {
    const snap = evaluateCapabilities({ ...baseCtx, trigger: allowedTrigger });
    assert.equal(snap.byId.bot_collab.ready, true, `bot_collab must be ready for trigger=${allowedTrigger}`);
  }
});

test('CR P0-5: auto-compaction discards stale summary when session.historyEpoch advances during async summarization', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-cr-p0-5-'));
  const store = openWorkspace(dir);
  try {
    const bot: Bot = {
      id: 'bot-ac',
      version: 1,
      name: 'Compaction Bot',
      role: 'Helper',
      historyEpoch: 1,
      permissionPolicy: 'workspace_auto',
      archived: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const session: Session = {
      id: 'sess-ac',
      botId: bot.id,
      version: 1,
      title: 'Session',
      purpose: 'chat',
      archived: false,
      nextSeq: 9,
      completedSeq: 8,
      historyEpoch: 1,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    store.put('bots', bot);
    store.put('bot_sessions', session);
    const msgs: Message[] = [];
    for (let i = 1; i <= 8; i++) {
      const m: Message = {
        id: `m-${i}`,
        botId: bot.id,
        sessionId: session.id,
        seq: i,
        role: i % 2 === 1 ? 'user' : 'assistant',
        text: `Turn message ${i} `.repeat(400),
        createdAt: Date.now() + i,
      };
      msgs.push(m);
      store.put('messages', m);
    }

    const compactor = createBotAutoCompactor({
      store,
      sessionMessages: (bId, sId) =>
        store
          .list<Message>('messages')
          .filter((m) => m.botId === bId && m.sessionId === sId)
          .sort((a, b) => a.seq - b.seq),
      writeMessage: (sess, role, body, fields) =>
        store.put<Message>('messages', {
          id: `wm-${Date.now()}`,
          botId: sess.botId,
          sessionId: sess.id,
          seq: sess.nextSeq,
          role,
          text: body,
          createdAt: Date.now(),
          ...fields,
        }),
      memory: () => ({ items: [], essentialItems: [], epoch: 1, searchableCount: 0 }),
      latestSessionReportedTokens: () => 120_000,
      getCompactionSummarizer: () => async () => {
        // Simulate user editing/rewinding tail message during async summarization (bumps session.historyEpoch only).
        const fresh = store.get<Session>('bot_sessions', session.id)!;
        bumpSessionHistoryEpoch(store, fresh);
        return 'Stale summary that must be discarded because session.historyEpoch changed.';
      },
    });
    await compactor.runAutoCompactAsync(bot.id, session.id, { preExpiry: true });
    assert.equal(store.list('session_compactions').length, 0, 'stale compaction must be discarded');
    compactor.dispose();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR P0-6 + P2-1: propose_skill_learning refreshes prepared required-skill digest in-turn and ToolModuleRegistry rejects duplicates', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-cr-p0-6-'));
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir });
  try {
    const bot = domains.handlers['bots.save']!({
      name: 'Skill Bot',
      role: 'Helper',
      permissionPolicy: 'workspace_auto',
    }) as Item;
    const sent = domains.handlers['conversations.send']!({
      botId: bot.id,
      requestId: 'req-p06-1',
      text: 'Refine my required skill',
    }) as { runId: string; sessionId: string };
    const run = runtime.runs.get(sent.runId)!;

    // Create a managed skill and bind it as required to this BOT.
    const created = (await domains.callTool(
      {
        run,
        prepared: await domains.prepare(run),
        signal: new AbortController().signal,
        attempt: () => 'att-0',
        phase: () => {},
        delta: () => {},
        callTool: async () => ({}),
        ask: async () => ({ decision: 'allow' }),
      },
      'att-0',
      'call-create',
      'create_skill',
      {
        slug: 'req-sop',
        name: 'Required SOP',
        content:
          '# Required SOP\n\nFollow all baseline rules carefully and verify every single step before finishing your work.\n\n- Step 1: Validate inputs.\n- Step 2: Check outputs thoroughly.',
        bindTo: [{ kind: 'bot', id: bot.id, required: true }],
      },
    )) as { skillId: string; version: number };

    // Re-prepare run now that the required skill is bound.
    const prepared = await domains.prepare(run);
    const exec: Execution = {
      run,
      prepared,
      signal: new AbortController().signal,
      attempt: () => 'att-1',
      phase: () => {},
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({ decision: 'allow' }),
    };

    // Refine the required skill via propose_skill_learning.
    await domains.callTool(exec, 'att-1', 'call-learn', 'propose_skill_learning', {
      skillId: created.skillId,
      expectedRevision: created.version,
      summary: 'Add verification checklist item',
      content:
        '# Required SOP\n\nFollow all baseline rules carefully and verify every single step before finishing your work.\n\n- Step 1: Validate inputs.\n- Step 2: Check outputs thoroughly.\n- Step 3: Record verification evidence.',
    });

    // Subsequent tool call in the SAME turn must NOT fail with SKILL_CHANGED!
    const readRes = (await domains.callTool(exec, 'att-1', 'call-read', 'read_skill', {
      skillId: created.skillId,
    })) as { skill?: { version?: number } };
    assert.ok((readRes.skill?.version ?? 0) > created.version);

    // P2-1: ToolModuleRegistry rejects duplicate module IDs and duplicate tool names.
    const reg = createToolModuleRegistry();
    reg.register({
      id: 'mod-a',
      specs: [
        {
          name: 'dup_tool',
          description: 'A',
          domain: 'workspace',
          inputSchema: {},
          schema: {} as never,
          annotations: {},
          approvalTier: 'L0_auto',
          exposure: 'deferred',
        },
      ],
      isEnabled: () => true,
    });
    assert.throws(
      () =>
        reg.register({
          id: 'mod-a',
          specs: [],
          isEnabled: () => true,
        }),
      /Duplicate ToolModule id/,
    );
    assert.throws(
      () =>
        reg.register({
          id: 'mod-b',
          specs: [
            {
              name: 'dup_tool',
              description: 'B',
              domain: 'workspace',
              inputSchema: {},
              schema: {} as never,
              annotations: {},
              approvalTier: 'L0_auto',
              exposure: 'deferred',
            },
          ],
          isEnabled: () => true,
        }),
      /Duplicate tool "dup_tool"/,
    );
  } finally {
    domains.close?.();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
