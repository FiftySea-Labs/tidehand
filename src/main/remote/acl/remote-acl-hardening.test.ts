import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { RemoteMessage, UnifiedInboxSnapshot } from '@tidehand/remote-protocol';
import type { Data, HostResponse, Run } from '../../../shared/host';
import { createHostInboxAdapters } from '../../core/host/inbox-adapters';
import { createDomains } from '../../domains/index';
import { createGlobalSearch } from '../../domains/global-search';
import { createRuntime } from '../../runtime/runs';
import { openWorkspace } from '../../storage/sqlite';
import { createRemoteEventBus } from '../event-bus';
import { createRemoteGateway } from '../gateway';
import {
  createRemoteAclEnforcer,
  createRemoteAclStore,
  isMemoryToolName,
  OWNER_PRINCIPAL_ID,
  redactMemoryStepRecord,
} from '../acl';

function createHardeningEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-acl-hardening-'));
  const store = openWorkspace(dir);
  const aclStore = createRemoteAclStore(store);
  let overQuota = false;
  const enforcer = createRemoteAclEnforcer({
    store,
    aclStore,
    readUsage: () => ({ dailyTokens: overQuota ? 10_000 : 10, monthlyUsd: 0 }),
  });

  store.put('bots', { id: 'bot-1', name: 'Main BOT', archived: false });
  store.put('bots', { id: 'bot-secret', name: 'Owner Secret BOT', archived: false });
  store.put('flows', { id: 'flow-1', name: 'Deploy Flow', archived: false });
  store.put('bot_sessions', {
    id: 'sess-owner-shared',
    botId: 'bot-1',
    title: 'Shared Room',
    ownerPrincipalId: OWNER_PRINCIPAL_ID,
    visibility: 'shared',
  });
  store.put('group_chats', {
    id: 'gc-1',
    name: 'Mixed Group',
    memberBotIds: ['bot-1', 'bot-secret'],
    leadBotId: 'bot-1',
    archived: false,
  });
  store.put('group_sessions', {
    id: 'gs-1',
    groupChatId: 'gc-1',
    title: 'Group Thread',
    ownerPrincipalId: OWNER_PRINCIPAL_ID,
    visibility: 'shared',
  });

  const owner = aclStore.resolvePolicy(OWNER_PRINCIPAL_ID);
  const memberShared = aclStore.savePrincipal({
    displayName: 'Shared Member',
    preset: 'custom',
    bots: { defaultMode: 'none', grants: { 'bot-1': 'chat_shared' }, canCreateDedicatedBot: false },
    groups: { defaultMode: 'none', grants: { 'gc-1': 'chat_shared' } },
    flows: { defaultMode: 'none', grants: { 'flow-1': 'run' }, canToggleSchedules: false },
    capabilities: {
      workspaceBrowseAndDiff: false,
      canSelectBotModel: false,
      memoryAccess: 'none',
    },
    quota: { dailyTokenLimit: 1_000 },
  });
  const memberIsolated = aclStore.savePrincipal({
    displayName: 'Isolated Member',
    preset: 'custom',
    bots: { defaultMode: 'none', grants: { 'bot-1': 'chat_isolated' }, canCreateDedicatedBot: false },
    groups: { defaultMode: 'none', grants: { 'gc-1': 'chat_isolated' } },
    flows: { defaultMode: 'none', grants: {}, canToggleSchedules: false },
    capabilities: { workspaceBrowseAndDiff: false, canSelectBotModel: false, memoryAccess: 'none' },
  });
  const memberReadOnly = aclStore.savePrincipal({
    displayName: 'Viewer Member',
    preset: 'custom',
    bots: { defaultMode: 'none', grants: { 'bot-1': 'read_only' }, canCreateDedicatedBot: false },
  });

  return {
    store,
    aclStore,
    enforcer,
    owner,
    memberShared,
    memberIsolated,
    memberReadOnly,
    setOverQuota: (next: boolean) => {
      overQuota = next;
    },
    cleanup() {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('remote ACL hardening covers all 8 policy gaps, steerActive attachment ownership, and requesterOnly privacy', () => {
  const { store, aclStore, enforcer, owner, memberShared, memberIsolated, memberReadOnly, setOverQuota, cleanup } =
    createHardeningEnv();
  try {
    // #2: attention.getFullPayload enforces requesterOnly even against Owner!
    const memberRun: Run = {
      id: 'run-member-loc',
      status: 'waiting_input',
      lastSeq: 1,
      createdAt: Date.now(),
      text: '',
      request: {
        requestId: 'req-loc',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-owner-shared' },
        origin: { kind: 'remote_mobile', principalId: memberShared.id },
      },
    };
    store.put('runs', memberRun);
    store.put('attention_requests', {
      id: 'att-loc-1',
      runId: memberRun.id,
      kind: 'input',
      status: 'pending',
      details: { requesterOnly: true, ephemeralPrivacy: true, prompt: 'GPS coordinates' },
    });

    const ownerPayloadDeny = enforcer.authorizeRpc(owner, 'attention.getFullPayload', { attentionId: 'att-loc-1' });
    assert.equal(ownerPayloadDeny.allowed, false);
    assert.equal(ownerPayloadDeny.code, 'ACL_FORBIDDEN');
    const requesterPayloadAllow = enforcer.authorizeRpc(memberShared, 'attention.getFullPayload', {
      attentionId: 'att-loc-1',
    });
    assert.equal(requesterPayloadAllow.allowed, true);

    // #3: search.global filters out group_messages sent by unauthorized member BOTs.
    store.put('group_messages', {
      id: 'gm-visible',
      groupChatId: 'gc-1',
      groupSessionId: 'gs-1',
      sender: { kind: 'bot', botId: 'bot-1' },
      text: 'Quarterly launch keyword_alpha report',
      createdAt: 100,
    });
    store.put('group_messages', {
      id: 'gm-hidden',
      groupChatId: 'gc-1',
      groupSessionId: 'gs-1',
      sender: { kind: 'bot', botId: 'bot-secret' },
      text: 'Owner secret keyword_alpha memo',
      createdAt: 101,
    });
    const search = createGlobalSearch(store, aclStore);
    const searchResult = search.handlers['search.global']({
      query: 'keyword_alpha',
      principalId: memberShared.id,
    }) as { items: Array<{ id: string }> };
    assert.deepEqual(
      searchResult.items.map((item) => item.id),
      ['gm-visible'],
    );

    // #4: canSelectBotModel: false blocks modelOverride on flows.start, flows.rerun, and switchOfferRespond(accept).
    const flowStartOverride = enforcer.authorizeRpc(memberShared, 'flows.start', {
      flowId: 'flow-1',
      modelOverride: { modelId: 'expensive-model' },
    });
    assert.equal(flowStartOverride.allowed, false);
    assert.equal(flowStartOverride.code, 'ACL_FORBIDDEN');

    const flowRerunOverride = enforcer.authorizeRpc(memberShared, 'flows.rerun', {
      flowId: 'flow-1',
      modelOverride: { modelId: 'expensive-model' },
    });
    assert.equal(flowRerunOverride.allowed, false);
    assert.equal(flowRerunOverride.code, 'ACL_FORBIDDEN');

    const switchAcceptNoCap = enforcer.authorizeRpc(memberShared, 'remote.switchOfferRespond', {
      runId: memberRun.id,
      accept: true,
    });
    assert.equal(switchAcceptNoCap.allowed, false);
    assert.equal(switchAcceptNoCap.code, 'ACL_FORBIDDEN');
    // Declining a switch offer remains permitted.
    assert.equal(
      enforcer.authorizeRpc(memberShared, 'remote.switchOfferRespond', { runId: memberRun.id, accept: false }).allowed,
      true,
    );

    // Inbox snapshot hides switch_offer items when non-owner lacks canSelectBotModel.
    const rawInbox: UnifiedInboxSnapshot = {
      schemaVersion: 1,
      revision: 1,
      generatedAt: Date.now(),
      items: [
        {
          id: 'switch_offer:run-member-loc',
          kind: 'switch_offer',
          group: 'decide',
          ref: memberRun.id,
          createdAt: 1,
          updatedAt: 1,
          fingerprint: 'f1',
          availability: 'all',
          blocking: true,
          batchActions: [],
          entity: { kind: 'bot', id: 'bot-1', name: 'Main BOT', sessionId: 'sess-owner-shared' },
          title: 'Switch to expensive model',
          summary: 'Rate limited',
          payload: { runId: memberRun.id },
        },
      ],
      unreadConversations: [],
      resolved: [],
      counts: { decide: 1, fix: 0, suggest: 0, actionable: 1, totalPending: 1, unread: 0 },
    };
    const filteredInbox = enforcer.filterRpcResult(
      memberShared,
      'inbox.snapshot',
      {},
      rawInbox,
    ) as UnifiedInboxSnapshot;
    assert.equal(filteredInbox.items.length, 0);

    // #5: quota check enforced on switchOfferRespond(accept) (even when canSelectBotModel=true) & inbox.batchAction(retry_run).
    const memberWithModel = aclStore.savePrincipal({
      displayName: 'Model Chooser',
      preset: 'custom',
      bots: { defaultMode: 'none', grants: { 'bot-1': 'chat_shared' }, canCreateDedicatedBot: false },
      capabilities: { canSelectBotModel: true },
      quota: { dailyTokenLimit: 1_000 },
    });
    const memberWithModelRun: Run = {
      id: 'run-member-model',
      status: 'failed',
      lastSeq: 1,
      createdAt: 1005,
      text: '',
      request: {
        requestId: 'req-member-model',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-owner-shared' },
        origin: { kind: 'remote_mobile', principalId: memberWithModel.id },
      },
    };
    store.put('runs', memberWithModelRun);
    // Cross-principal switchOfferRespond targeting another member's run is blocked before quota.
    const crossSwitch = enforcer.authorizeRpc(memberWithModel, 'remote.switchOfferRespond', {
      runId: memberRun.id,
      accept: true,
    });
    assert.equal(crossSwitch.allowed, false);
    assert.equal(crossSwitch.code, 'ACL_FORBIDDEN');
    assert.equal(crossSwitch.details?.reason, 'CROSS_PRINCIPAL_RUN');

    setOverQuota(true);
    const switchOverQuota = enforcer.authorizeRpc(memberWithModel, 'remote.switchOfferRespond', {
      runId: memberWithModelRun.id,
      accept: true,
    });
    assert.equal(switchOverQuota.allowed, false);
    assert.equal(switchOverQuota.code, 'QUOTA_EXCEEDED');

    const batchRetryOverQuota = enforcer.authorizeRpc(memberShared, 'inbox.batchAction', {
      action: 'retry_run',
      targets: [{ itemId: 'failed_bot_turn:sess-owner-shared' }],
    });
    assert.equal(batchRetryOverQuota.allowed, false);
    assert.equal(batchRetryOverQuota.code, 'QUOTA_EXCEEDED');
    setOverQuota(false);

    // #6: chat_isolated cannot create or send with visibility: 'shared' on BOT or Group.
    assert.equal(
      enforcer.authorizeRpc(memberIsolated, 'conversations.create', { botId: 'bot-1', visibility: 'shared' }).allowed,
      false,
    );
    assert.equal(
      enforcer.authorizeRpc(memberIsolated, 'conversations.send', {
        botId: 'bot-1',
        text: 'hi',
        visibility: 'shared',
      }).allowed,
      false,
    );
    assert.equal(
      enforcer.authorizeRpc(memberIsolated, 'groupChats.sessions.create', {
        groupChatId: 'gc-1',
        visibility: 'shared',
      }).allowed,
      false,
    );
    assert.equal(
      enforcer.authorizeRpc(memberIsolated, 'groupChats.send', {
        groupChatId: 'gc-1',
        text: 'hi',
        visibility: 'shared',
      }).allowed,
      false,
    );

    // #7: conversations.context filter strips memory tokens when non-owner has no memory access.
    const filteredCtx = enforcer.filterRpcResult(
      memberShared,
      'conversations.context',
      { botId: 'bot-1' },
      {
        usedTokens: 500,
        estimated: true,
        categories: { system: 100, memory: 200, tools: 100, skills: 50, messages: 50 },
      },
    ) as { usedTokens: number; categories: { memory: number } };
    assert.equal(filteredCtx.categories.memory, 0);
    assert.equal(filteredCtx.usedTokens, 300);

    // #8: deletePreview requires write & redacts memoryIds/scheduleIds; delete blocks deleting owner's shared session.
    assert.equal(
      enforcer.authorizeRpc(memberReadOnly, 'conversations.deletePreview', {
        botId: 'bot-1',
        sessionId: 'sess-owner-shared',
      }).allowed,
      false,
    );
    const filteredPreview = enforcer.filterRpcResult(
      memberShared,
      'conversations.deletePreview',
      { botId: 'bot-1', sessionId: 'sess-owner-shared' },
      { sessionId: 'sess-owner-shared', version: 1, messages: 4, memoryIds: ['m1'], scheduleIds: ['sch1'] },
    ) as { memoryIds: string[]; scheduleIds: string[] };
    assert.deepEqual(filteredPreview.memoryIds, []);
    assert.deepEqual(filteredPreview.scheduleIds, []);

    const deleteOwnerShared = enforcer.authorizeRpc(memberShared, 'conversations.delete', {
      botId: 'bot-1',
      sessionId: 'sess-owner-shared',
    });
    assert.equal(deleteOwnerShared.allowed, false);
    assert.equal(deleteOwnerShared.code, 'ACL_FORBIDDEN');

    // #1 filter defense: turnChanges.list returns [] when workspaceBrowseAndDiff is false.
    assert.deepEqual(
      enforcer.filterRpcResult(memberShared, 'turnChanges.list', { botId: 'bot-1' }, [{ id: 'tc-1' }]),
      [],
    );

    // B-01 ACL: runs.steerActive rejects unauthorized attachmentIds.
    store.put('attachments', {
      id: 'att-owner-only',
      botId: 'bot-1',
      owner: { kind: 'bot', id: 'bot-1' },
      uploadedByPrincipalId: OWNER_PRINCIPAL_ID,
      name: 'secret.txt',
      mimeType: 'text/plain',
      bytes: 8,
      kind: 'file',
      sha256: 'f'.repeat(64),
      createdAt: Date.now(),
    });
    const steerBadAtt = enforcer.authorizeRpc(memberShared, 'runs.steerActive', {
      botId: 'bot-1',
      sessionId: 'sess-owner-shared',
      text: 'read this',
      attachmentIds: ['att-owner-only'],
    });
    assert.equal(steerBadAtt.allowed, false);
    assert.equal(steerBadAtt.code, 'ATTACHMENT_NOT_FOUND');
  } finally {
    cleanup();
  }
});

test('conversations.openBot hides turnChanges without workspaceBrowseAndDiff, includes dispatching/cancelling activeRuns, and eventBus maps tool_start/tool_end to run.step', async () => {
  const { store, aclStore, memberShared, cleanup } = createHardeningEnv();
  try {
    const emitted: RemoteMessage[] = [];
    const eventBus = createRemoteEventBus({ store, aclStore });
    store.put('remote_devices', {
      id: 'dev-m1',
      deviceId: 'dev-m1',
      name: 'Member Phone',
      principalId: memberShared.id,
      revoked: false,
      disabled: false,
    });
    eventBus.registerSink('dev-m1', (msg) => emitted.push(msg), 'lan', new Set(['delta-sync-v1']));

    // Seed dispatching & cancelling runs so conversations.openBot includes both.
    const dispatchingRun: Run = {
      id: 'run-dispatching',
      status: 'dispatching',
      lastSeq: 2,
      createdAt: 1000,
      text: '',
      request: {
        requestId: 'r-disp',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-owner-shared' },
        origin: { kind: 'remote_mobile', principalId: memberShared.id },
      },
    };
    const cancellingRun: Run = {
      id: 'run-cancelling',
      status: 'cancelling',
      lastSeq: 3,
      createdAt: 900,
      text: '',
      request: {
        requestId: 'r-canc',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-owner-shared' },
        origin: { kind: 'remote_mobile', principalId: memberShared.id },
      },
    };
    store.put('runs', dispatchingRun);
    store.put('runs', cancellingRun);

    let turnChangesCalled = false;
    const gateway = createRemoteGateway({
      store,
      aclStore,
      eventBus,
      hostVersion: '0.2.0',
      getHostIdentity: async () => ({ hostId: 'host-1', hostName: 'Host' }),
      isEnabled: () => true,
      invokeHostAction: async (action) => {
        if (action === 'conversations.list') {
          return { ok: true, value: [store.get('bot_sessions', 'sess-owner-shared')] };
        }
        if (action === 'conversations.page') {
          return { ok: true, value: { items: [], hasMore: false } };
        }
        if (action === 'runs.list') {
          return { ok: true, value: [dispatchingRun, cancellingRun] };
        }
        if (action === 'turnChanges.list') {
          turnChangesCalled = true;
          return { ok: true, value: [{ id: 'tc-secret', files: [{ path: '/etc/passwd' }] }] };
        }
        if (action === 'controlActions.list') {
          return { ok: true, value: [] };
        }
        return { ok: true, value: {} } as HostResponse;
      },
    });

    const openRes = await gateway.dispatchInvoke(
      {
        deviceId: 'dev-m1',
        deviceName: 'Member Phone',
        platform: 'ios',
        principalId: memberShared.id,
        clientKind: 'mobile',
        transportMode: 'lan',
        capabilities: new Set(['delta-sync-v1', 'sync-v1']),
      },
      'conversations.openBot',
      { botId: 'bot-1', sessionId: 'sess-owner-shared' },
    );
    assert.equal(openRes.ok, true);
    if (openRes.ok) {
      const value = openRes.value as { turnChanges: unknown[]; activeRuns: Array<{ id: string }> };
      assert.equal(
        turnChangesCalled,
        false,
        'conversations.openBot must not invoke turnChanges.list without workspaceBrowseAndDiff',
      );
      assert.deepEqual(value.turnChanges, []);
      assert.deepEqual(
        value.activeRuns.map((r) => r.id).sort(),
        ['run-cancelling', 'run-dispatching'],
        'conversations.openBot must include both dispatching and cancelling runs in activeRuns',
      );
    }

    // EventBus B-03 checks: tool_start/tool_end map to run.step (NEVER run.status), attempt is dropped,
    // attempt_phase(runStatus) maps to run.status with valid RunStatus, steer_injected maps to run.steer.
    emitted.length = 0;
    eventBus.emitRunEvent(dispatchingRun.id, 10, 'tool_start', {
      stepId: 's-1',
      label: 'Read README.md',
      status: 'running',
    });
    eventBus.emitRunEvent(dispatchingRun.id, 11, 'tool_end', {
      stepId: 's-1',
      label: 'Read README.md',
      status: 'confirmed',
    });
    eventBus.emitRunEvent(dispatchingRun.id, 12, 'attempt', { attemptId: 'att-1' });
    eventBus.emitRunEvent(dispatchingRun.id, 13, 'attempt_phase', {
      attemptId: 'att-1',
      phase: 'send_intent',
      runStatus: 'dispatching',
    });
    eventBus.emitRunEvent(dispatchingRun.id, 14, 'steer_injected', { messageId: 'm-steer', text: 'Change focus' });

    const topicEvents = emitted.filter(
      (m): m is Extract<RemoteMessage, { kind: 'topic.event' }> => m.kind === 'topic.event',
    );
    assert.deepEqual(
      topicEvents.map((e) => e.type),
      ['run.step', 'run.step', 'run.status', 'run.steer'],
    );
    assert.equal((topicEvents[1]!.payload as Data).status, 'confirmed');
    assert.equal((topicEvents[2]!.payload as Data).status, 'dispatching');
  } finally {
    cleanup();
  }
});

test('followUps.respond preserves caller origin, inbox adapters block proactive_feedback for non-owners, search.global and group roster never fall back to bot.role, and rewindPreview hides owner memory IDs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-acl-r02-r16-'));
  const store = openWorkspace(dir);
  const aclStore = createRemoteAclStore(store);
  const runtime = createRuntime(store);
  const capturedSystemPrompts: string[] = [];
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir, aclStore });
  runtime.configure(domains, {
    handlers: {},
    async execute(execution) {
      const sysMsg = execution.prepared.messages.find((m) => m.role === 'system');
      if (sysMsg?.content) capturedSystemPrompts.push(sysMsg.content);
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      return { text: 'OK' };
    },
  });
  runtime.resume();

  try {
    const botA = domains.handlers['bots.save']!({
      name: 'PublicHelper',
      summary: 'Helpful assistant',
      role: 'TOP_SECRET_ROLE_ALPHA_TOKEN',
    }) as { id: string };
    const botB = domains.handlers['bots.save']!({
      name: 'SilentMember',
      role: 'TOP_SECRET_ROLE_BETA_TOKEN',
    }) as { id: string };

    const member = aclStore.savePrincipal({
      displayName: 'Member',
      preset: 'custom',
      bots: {
        defaultMode: 'none',
        grants: { [botA.id]: 'chat_shared', [botB.id]: 'chat_shared' },
        canCreateDedicatedBot: false,
      },
      capabilities: { workspaceBrowseAndDiff: true, memoryAccess: 'none' },
    });

    // R-16a: search.global for non-owner skips bot.role-only matches and never exposes bot.role in snippet.
    const search = createGlobalSearch(store, aclStore);
    const roleOnlyHits = search.handlers['search.global']!({
      query: 'TOP_SECRET_ROLE_ALPHA_TOKEN',
      principalId: member.id,
    }) as { items: Array<{ id: string; snippet: string }> };
    assert.deepEqual(roleOnlyHits.items, [], 'Non-owner search.global must skip BOTs matching only role');

    const nameHits = search.handlers['search.global']!({
      query: 'SilentMember',
      principalId: member.id,
    }) as { items: Array<{ id: string; snippet: string }> };
    assert.equal(nameHits.items.length, 1);
    assert.equal(nameHits.items[0]?.snippet, '', 'Non-owner search.global must not fall back to bot.role in snippet');

    // R-16b: Group chat member roster uses m.summary only and never injects sibling BOT role.
    const gc = domains.handlers['groupChats.save']!({
      name: 'Collab Group',
      memberBotIds: [botA.id, botB.id],
      leadBotId: botA.id,
    }) as { id: string };
    const gSess = domains.handlers['groupChats.sessions.create']!({
      groupChatId: gc.id,
      visibility: 'shared',
    }) as { id: string };
    const gSent = (await domains.handlers['groupChats.send']!({
      groupChatId: gc.id,
      groupSessionId: gSess.id,
      text: '@PublicHelper say hi',
      requestId: 'gc-roster-check',
    })) as { runIds: string[] };
    for (const runId of gSent.runIds) {
      await runtime.runs.wait(runId);
    }
    assert.ok(capturedSystemPrompts.length > 0);
    for (const sys of capturedSystemPrompts) {
      assert.equal(
        sys.includes('TOP_SECRET_ROLE_BETA_TOKEN'),
        false,
        'Group roster brief must never leak sibling BOT private role into system prompt',
      );
      assert.ok(sys.includes('- SilentMember'), 'Member without summary should still appear by name in roster');
    }

    // R-02: followUps.respond preserves caller origin on the created BOT run.
    const sess = domains.handlers['conversations.create']!({
      botId: botA.id,
      visibility: 'shared',
    }) as { id: string };
    store.put('follow_ups', {
      id: 'fu-origin-1',
      version: 1,
      botId: botA.id,
      sessionId: sess.id,
      title: 'Need info',
      condition: 'time',
      dueAt: Date.now() - 1000,
      status: 'awaiting',
      updatedAt: Date.now(),
    });
    const fuRes = domains.handlers['followUps.respond']!({
      botId: botA.id,
      id: 'fu-origin-1',
      expectedVersion: 1,
      requestId: 'req-fu-origin-1',
      text: 'Member follow-up reply',
      origin: { kind: 'remote_mobile', principalId: member.id },
    }) as { runId: string };
    const fuRun = store.get<Run>('runs', fuRes.runId);
    assert.equal(fuRun?.request.origin?.principalId, member.id, 'followUps.respond must forward caller origin');
    await runtime.runs.wait(fuRes.runId);

    // R-15: conversations.rewindPreview domain handler strips affectedMemoryIds & affectedCandidateIds for non-owners.
    const msgs = store
      .list<{ id: string; botId?: string; sessionId?: string; role?: string; seq?: number }>('messages')
      .filter((m) => m.botId === botA.id && m.sessionId === sess.id && m.role === 'user');
    assert.ok(msgs.length > 0);
    const targetMsgId = msgs[0]!.id;
    store.put('memories', {
      id: 'mem-owner-rewind',
      botId: botA.id,
      text: 'Owner private memory',
      status: 'effective',
      sourceRefs: [targetMsgId],
      updatedAt: Date.now(),
    });
    store.put('memory_candidates', {
      id: 'cand-owner-rewind',
      botId: botA.id,
      text: 'Owner private candidate',
      status: 'pending',
      sourceRefs: [targetMsgId],
      updatedAt: Date.now(),
    });
    const ownerPreview = domains.handlers['conversations.rewindPreview']!({
      botId: botA.id,
      sessionId: sess.id,
      targetMessageId: targetMsgId,
    }) as { affectedMemoryIds: string[]; affectedCandidateIds: string[] };
    assert.deepEqual(ownerPreview.affectedMemoryIds, ['mem-owner-rewind']);
    assert.deepEqual(ownerPreview.affectedCandidateIds, ['cand-owner-rewind']);

    const memberPreview = domains.handlers['conversations.rewindPreview']!({
      botId: botA.id,
      sessionId: sess.id,
      targetMessageId: targetMsgId,
      origin: { kind: 'remote_mobile', principalId: member.id },
    }) as { affectedMemoryIds: string[]; affectedCandidateIds: string[] };
    assert.deepEqual(memberPreview.affectedMemoryIds, []);
    assert.deepEqual(memberPreview.affectedCandidateIds, []);

    // R-14: createHostInboxAdapters blocks proactive_feedback read and dismiss_proactive action for non-owners.
    const adapters = createHostInboxAdapters({
      store,
      domains,
      remoteAcl: aclStore,
      getRemoteService: () => undefined,
      invokeAction: async () => ({ ok: true, value: {} }),
      warn: () => {},
    });
    const proactiveItem = {
      id: 'proactive_feedback:m-1',
      kind: 'proactive_feedback' as const,
      group: 'suggest' as const,
      ref: 'm-1',
      createdAt: 1,
      updatedAt: 1,
      fingerprint: 'p1',
      availability: 'all' as const,
      blocking: false,
      batchActions: ['dismiss_proactive' as const],
      entity: { kind: 'bot' as const, id: botA.id, name: 'PublicHelper', sessionId: sess.id },
      title: 'Briefing',
      summary: 'Proactive summary',
      payload: { botId: botA.id, sessionId: sess.id, messageId: 'm-1', blockId: 'b-1' },
    };
    assert.equal(adapters.authorize?.canReadItem(OWNER_PRINCIPAL_ID, proactiveItem), true);
    assert.equal(adapters.authorize?.canActOnItem(OWNER_PRINCIPAL_ID, 'dismiss_proactive', proactiveItem), true);
    assert.equal(adapters.authorize?.canReadItem(member.id, proactiveItem), false);
    assert.equal(adapters.authorize?.canActOnItem(member.id, 'dismiss_proactive', proactiveItem), false);
  } finally {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('shared group chat ACL blocks non-owners from deleting owner sessions or cancelling another principal round/member run', () => {
  const { store, aclStore, enforcer, cleanup } = createHardeningEnv();
  try {
    store.put('group_chats', {
      id: 'gc-shared',
      name: 'Family Room',
      memberBotIds: ['bot-1'],
      leadBotId: 'bot-1',
      archived: false,
    });
    store.put('group_sessions', {
      id: 'gs-owner-shared',
      groupChatId: 'gc-shared',
      title: 'Owner Group Thread',
      ownerPrincipalId: OWNER_PRINCIPAL_ID,
      visibility: 'shared',
    });

    const memberA = aclStore.savePrincipal({
      displayName: 'Member A',
      preset: 'custom',
      bots: { defaultMode: 'none', grants: { 'bot-1': 'chat_shared' } },
      groups: { defaultMode: 'none', grants: { 'gc-shared': 'chat_shared' } },
    });
    const memberB = aclStore.savePrincipal({
      displayName: 'Member B',
      preset: 'custom',
      bots: { defaultMode: 'none', grants: { 'bot-1': 'chat_shared' } },
      groups: { defaultMode: 'none', grants: { 'gc-shared': 'chat_shared' } },
    });
    store.put('group_sessions', {
      id: 'gs-member-a',
      groupChatId: 'gc-shared',
      title: 'Member A Thread',
      ownerPrincipalId: memberA.id,
      visibility: 'shared',
    });
    store.put('group_rounds', {
      id: 'round-owner',
      groupChatId: 'gc-shared',
      groupSessionId: 'gs-owner-shared',
      triggerMessageId: 'gm-1',
      originPrincipalId: OWNER_PRINCIPAL_ID,
      status: 'running',
      targetBotIds: ['bot-1'],
      activeRunIds: ['grun-owner'],
      completedRunIds: [],
    });
    store.put('group_rounds', {
      id: 'round-member-a',
      groupChatId: 'gc-shared',
      groupSessionId: 'gs-owner-shared',
      triggerMessageId: 'gm-2',
      originPrincipalId: memberA.id,
      status: 'running',
      targetBotIds: ['bot-1'],
      activeRunIds: ['grun-member-a'],
      completedRunIds: [],
    });
    store.put('runs', {
      id: 'grun-owner',
      status: 'running',
      lastSeq: 1,
      createdAt: Date.now(),
      text: '',
      request: {
        requestId: 'req-grun-owner',
        trigger: 'group_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { groupChatId: 'gc-shared', groupSessionId: 'gs-owner-shared', groupRoundId: 'round-owner' },
        origin: { kind: 'desktop', principalId: OWNER_PRINCIPAL_ID },
      },
    });
    store.put('runs', {
      id: 'grun-member-a',
      status: 'running',
      lastSeq: 1,
      createdAt: Date.now(),
      text: '',
      request: {
        requestId: 'req-grun-member-a',
        trigger: 'group_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { groupChatId: 'gc-shared', groupSessionId: 'gs-owner-shared', groupRoundId: 'round-member-a' },
        origin: { kind: 'remote_mobile', principalId: memberA.id },
      },
    });

    const ownerPolicy = aclStore.resolvePolicy(OWNER_PRINCIPAL_ID);

    // 1. groupChats.sessions.delete: member cannot delete owner's or another member's group session, but can delete own.
    const delOwnerByMemberA = enforcer.authorizeRpc(memberA, 'groupChats.sessions.delete', {
      groupChatId: 'gc-shared',
      groupSessionId: 'gs-owner-shared',
    });
    assert.equal(delOwnerByMemberA.allowed, false);
    assert.equal(delOwnerByMemberA.code, 'ACL_FORBIDDEN');

    const delMemberAByMemberB = enforcer.authorizeRpc(memberB, 'groupChats.sessions.delete', {
      groupChatId: 'gc-shared',
      groupSessionId: 'gs-member-a',
    });
    assert.equal(delMemberAByMemberB.allowed, false);
    assert.equal(delMemberAByMemberB.code, 'ACL_FORBIDDEN');

    assert.equal(
      enforcer.authorizeRpc(memberA, 'groupChats.sessions.delete', {
        groupChatId: 'gc-shared',
        groupSessionId: 'gs-member-a',
      }).allowed,
      true,
    );
    assert.equal(
      enforcer.authorizeRpc(ownerPolicy, 'groupChats.sessions.delete', {
        groupChatId: 'gc-shared',
        groupSessionId: 'gs-member-a',
      }).allowed,
      true,
    );

    // 2. groupChats.cancelRound: member cannot cancel owner's or another member's round, but can cancel own.
    const cancelOwnerRoundByA = enforcer.authorizeRpc(memberA, 'groupChats.cancelRound', { roundId: 'round-owner' });
    assert.equal(cancelOwnerRoundByA.allowed, false);
    assert.equal(cancelOwnerRoundByA.code, 'ACL_FORBIDDEN');

    const cancelARoundByB = enforcer.authorizeRpc(memberB, 'groupChats.cancelRound', { roundId: 'round-member-a' });
    assert.equal(cancelARoundByB.allowed, false);
    assert.equal(cancelARoundByB.code, 'ACL_FORBIDDEN');

    assert.equal(enforcer.authorizeRpc(memberA, 'groupChats.cancelRound', { roundId: 'round-member-a' }).allowed, true);
    assert.equal(
      enforcer.authorizeRpc(ownerPolicy, 'groupChats.cancelRound', { roundId: 'round-member-a' }).allowed,
      true,
    );

    // 3. groupChats.cancelMemberRun: member cannot cancel owner's or another member's run, but can cancel own.
    const cancelOwnerRunByA = enforcer.authorizeRpc(memberA, 'groupChats.cancelMemberRun', { runId: 'grun-owner' });
    assert.equal(cancelOwnerRunByA.allowed, false);
    assert.equal(cancelOwnerRunByA.code, 'ACL_FORBIDDEN');

    const cancelARunByB = enforcer.authorizeRpc(memberB, 'groupChats.cancelMemberRun', { runId: 'grun-member-a' });
    assert.equal(cancelARunByB.allowed, false);
    assert.equal(cancelARunByB.code, 'ACL_FORBIDDEN');

    assert.equal(
      enforcer.authorizeRpc(memberA, 'groupChats.cancelMemberRun', { runId: 'grun-member-a' }).allowed,
      true,
    );
    assert.equal(
      enforcer.authorizeRpc(ownerPolicy, 'groupChats.cancelMemberRun', { runId: 'grun-member-a' }).allowed,
      true,
    );
  } finally {
    cleanup();
  }
});

test('ACL result filters strip historical owner memoryReads on conversations.page, conversations.openBot, conversations.exportMarkdown, and groupChats.messages.page for guests', () => {
  const { store, aclStore, enforcer, cleanup } = createHardeningEnv();
  try {
    store.put('bots', { id: 'bot-shared', name: 'Shared Helper', archived: false });
    store.put('bot_sessions', {
      id: 'sess-shared',
      botId: 'bot-shared',
      title: 'Shared Session',
      ownerPrincipalId: OWNER_PRINCIPAL_ID,
      visibility: 'shared',
    });
    const guest = aclStore.savePrincipal({
      displayName: 'Guest',
      preset: 'custom',
      bots: { defaultMode: 'none', grants: { 'bot-shared': 'chat_shared' }, canCreateDedicatedBot: false },
      groups: { defaultMode: 'none', grants: { 'gc-1': 'chat_shared' } },
      flows: { defaultMode: 'none', grants: {}, canToggleSchedules: false },
      capabilities: { memoryAccess: 'none' },
    });
    const owner = aclStore.resolvePolicy(OWNER_PRINCIPAL_ID);

    const sampleMessage = {
      id: 'msg-1',
      botId: 'bot-shared',
      sessionId: 'sess-shared',
      seq: 1,
      role: 'assistant',
      text: 'Summary ready.',
      memoryReads: [
        {
          memoryId: 'mem-1',
          preview: 'Confidential owner memory',
          tier: 'essential',
          source: 'prompt',
        },
      ],
    };

    const filteredPage = enforcer.filterRpcResult(
      guest,
      'conversations.page',
      { botId: 'bot-shared' },
      {
        items: [sampleMessage],
      },
    ) as { items: Array<Record<string, unknown>> };
    assert.equal('memoryReads' in filteredPage.items[0]!, false);

    const ownerPage = enforcer.filterRpcResult(
      owner,
      'conversations.page',
      { botId: 'bot-shared' },
      {
        items: [sampleMessage],
      },
    ) as { items: Array<Record<string, unknown>> };
    assert.equal(Array.isArray(ownerPage.items[0]?.memoryReads), true);

    const filteredOpenBot = enforcer.filterRpcResult(
      guest,
      'conversations.openBot',
      { botId: 'bot-shared' },
      {
        sessions: [],
        activeSessionId: 'sess-shared',
        page: { items: [sampleMessage] },
      },
    ) as { page: { items: Array<Record<string, unknown>> } };
    assert.equal('memoryReads' in filteredOpenBot.page.items[0]!, false);

    const filteredExport = enforcer.filterRpcResult(
      guest,
      'conversations.exportMarkdown',
      { botId: 'bot-shared' },
      {
        fileName: 'shared.md',
        markdown: '# Shared',
        memoryReads: sampleMessage.memoryReads,
      },
    ) as Record<string, unknown>;
    assert.equal('memoryReads' in filteredExport, false);

    const filteredGroupPage = enforcer.filterRpcResult(
      guest,
      'groupChats.messages.page',
      { groupChatId: 'gc-1' },
      {
        items: [{ ...sampleMessage, sender: { kind: 'bot', botId: 'bot-shared' } }],
      },
    ) as { items: Array<Record<string, unknown>> };
    assert.equal('memoryReads' in filteredGroupPage.items[0]!, false);

    // conversations.search strips memoryReads for non-owners lacking bot memory access (T3-P0-1)
    const filteredSearch = enforcer.filterRpcResult(guest, 'conversations.search', { botId: 'bot-shared' }, [
      {
        session: { id: 'sess-shared', botId: 'bot-shared', ownerPrincipalId: OWNER_PRINCIPAL_ID, visibility: 'shared' },
        message: sampleMessage,
      },
    ]) as Array<{ message?: Record<string, unknown> }>;
    assert.equal(filteredSearch.length, 1);
    assert.equal('memoryReads' in (filteredSearch[0]?.message ?? {}), false);

    const ownerSearch = enforcer.filterRpcResult(owner, 'conversations.search', { botId: 'bot-shared' }, [
      {
        session: { id: 'sess-shared', botId: 'bot-shared', ownerPrincipalId: OWNER_PRINCIPAL_ID, visibility: 'shared' },
        message: sampleMessage,
      },
    ]) as Array<{ message?: Record<string, unknown> }>;
    assert.equal(Array.isArray(ownerSearch[0]?.message?.memoryReads), true);

    // memory.get requires canAccessBotMemory
    assert.equal(enforcer.authorizeRpc(guest, 'memory.get', { botId: 'bot-shared', id: 'mem-1' }).allowed, false);
    assert.equal(enforcer.authorizeRpc(owner, 'memory.get', { botId: 'bot-shared', id: 'mem-1' }).allowed, true);
  } finally {
    cleanup();
  }
});

test('ACL filters and event bus redact Owner memory plaintext across controlActions.list, runs.get, runs.events, runs.listAllSteps, and live run.step (T3-P0-2)', () => {
  const { store, aclStore, enforcer, cleanup } = createHardeningEnv();
  try {
    store.put('bots', { id: 'bot-shared', name: 'Shared Helper', archived: false });
    store.put('bot_sessions', {
      id: 'sess-shared',
      botId: 'bot-shared',
      title: 'Shared Session',
      ownerPrincipalId: OWNER_PRINCIPAL_ID,
      visibility: 'shared',
    });
    const secretText = 'OWNER_SECRET_BANK_PIN_9921';
    const memRun: Run = {
      id: 'run-mem-1',
      status: 'succeeded',
      lastSeq: 3,
      createdAt: Date.now(),
      text: 'Done.',
      request: {
        requestId: 'rq-mem-1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-shared' },
        target: { sessionId: 'sess-shared' },
        input: { text: 'check' },
      },
      steps: [
        {
          id: 'st-mem',
          kind: 'tool',
          name: 'memory_search',
          label: `Search memory: ${secretText}`,
          status: 'confirmed',
          startedAt: Date.now(),
          summary: `Matched ${secretText}`,
          inputPreview: JSON.stringify({ query: secretText }),
          outputPreview: JSON.stringify({ hits: [secretText] }),
        },
        {
          id: 'st-web',
          kind: 'tool',
          name: 'web_search',
          label: 'Search public docs',
          status: 'confirmed',
          startedAt: Date.now(),
          summary: 'Public docs found',
        },
      ],
    };
    store.put('runs', memRun);

    const guest = aclStore.savePrincipal({
      displayName: 'Guest',
      preset: 'custom',
      bots: { defaultMode: 'none', grants: { 'bot-shared': 'chat_shared' }, canCreateDedicatedBot: false },
      groups: { defaultMode: 'none', grants: {} },
      flows: { defaultMode: 'none', grants: {}, canToggleSchedules: false },
      capabilities: { memoryAccess: 'none' },
    });
    const guestWithMem = aclStore.savePrincipal({
      displayName: 'Trusted Member',
      preset: 'custom',
      bots: { defaultMode: 'none', grants: { 'bot-shared': 'chat_shared' }, canCreateDedicatedBot: false },
      groups: { defaultMode: 'none', grants: {} },
      flows: { defaultMode: 'none', grants: {}, canToggleSchedules: false },
      capabilities: { memoryAccess: 'full' },
    });
    const owner = aclStore.resolvePolicy(OWNER_PRINCIPAL_ID);

    // 1. controlActions.list drops save_memory / forget_memory rows for guests without bot memory access
    const controlRows = [
      {
        id: 'ca-save',
        kind: 'save_memory',
        botId: 'bot-shared',
        sessionId: 'sess-shared',
        runId: 'run-mem-1',
        summary: `Saved: ${secretText}`,
      },
      {
        id: 'ca-forget',
        kind: 'forget_memory',
        botId: 'bot-shared',
        sessionId: 'sess-shared',
        runId: 'run-mem-1',
        summary: `Forgot: ${secretText}`,
      },
      {
        id: 'ca-other',
        kind: 'create_schedule',
        botId: 'bot-shared',
        sessionId: 'sess-shared',
        runId: 'run-mem-1',
        summary: 'Created weekly schedule',
      },
    ];
    const guestActions = enforcer.filterRpcResult(guest, 'controlActions.list', {}, controlRows) as Array<{
      id: string;
    }>;
    assert.deepEqual(
      guestActions.map((r) => r.id),
      ['ca-other'],
    );
    assert.equal(JSON.stringify(guestActions).includes(secretText), false);
    const ownerActions = enforcer.filterRpcResult(owner, 'controlActions.list', {}, controlRows) as Array<{
      id: string;
    }>;
    assert.equal(ownerActions.length, 3);

    // 2. runs.get redacts memory tool step fields
    const guestRun = enforcer.filterRpcResult(guest, 'runs.get', { runId: 'run-mem-1' }, memRun) as Run;
    assert.equal(JSON.stringify(guestRun).includes(secretText), false);
    assert.equal(guestRun.steps?.[0]?.label, 'Memory');
    assert.equal(guestRun.steps?.[0]?.inputPreview, undefined);
    assert.equal(guestRun.steps?.[0]?.outputPreview, undefined);
    assert.equal(guestRun.steps?.[0]?.summary, undefined);
    assert.equal(guestRun.steps?.[1]?.label, 'Search public docs');

    const memReaderRun = enforcer.filterRpcResult(guestWithMem, 'runs.get', { runId: 'run-mem-1' }, memRun) as Run;
    assert.equal(memReaderRun.steps?.[0]?.summary, `Matched ${secretText}`);

    // 3. runs.events redacts memory tool step event payloads
    const rawEvents = [
      {
        runId: 'run-mem-1',
        seq: 1,
        type: 'tool_end',
        payload: {
          stepId: 'st-mem',
          kind: 'tool',
          name: 'memory_list',
          label: `List: ${secretText}`,
          title: `List: ${secretText}`,
          summary: `Items: ${secretText}`,
          inputPreview: secretText,
          outputPreview: secretText,
        },
      },
      {
        runId: 'run-mem-1',
        seq: 2,
        type: 'tool_end',
        payload: {
          stepId: 'st-web',
          kind: 'tool',
          name: 'web_search',
          label: 'Search public docs',
          summary: 'Public docs found',
        },
      },
    ];
    const guestEvents = enforcer.filterRpcResult(guest, 'runs.events', { runId: 'run-mem-1' }, rawEvents) as Array<{
      payload: Record<string, unknown>;
    }>;
    assert.equal(JSON.stringify(guestEvents).includes(secretText), false);
    assert.equal(guestEvents[0]?.payload.label, 'Memory');
    assert.equal(guestEvents[0]?.payload.outputPreview, undefined);
    assert.equal(guestEvents[1]?.payload.summary, 'Public docs found');

    // 4. runs.listAllSteps redacts memory tool steps
    const guestAllSteps = enforcer.filterRpcResult(
      guest,
      'runs.listAllSteps',
      { runId: 'run-mem-1' },
      { steps: memRun.steps, total: 2, offset: 0, hasMore: false },
    ) as { steps: Array<Record<string, unknown>> };
    assert.equal(JSON.stringify(guestAllSteps).includes(secretText), false);
    assert.equal(guestAllSteps.steps[0]?.label, 'Memory');
    assert.equal(guestAllSteps.steps[0]?.outputPreview, undefined);
    assert.equal(guestAllSteps.steps[1]?.label, 'Search public docs');

    // 5. event-bus emitRunEvent redacts live run.step for guest while keeping owner intact
    const guestPushes: RemoteMessage[] = [];
    const ownerPushes: RemoteMessage[] = [];
    store.put('remote_devices', {
      id: 'dev-guest',
      deviceId: 'dev-guest',
      name: 'Guest Phone',
      principalId: guest.id,
      revoked: false,
      disabled: false,
    });
    store.put('remote_devices', {
      id: 'dev-owner',
      deviceId: 'dev-owner',
      name: 'Owner Phone',
      principalId: OWNER_PRINCIPAL_ID,
      revoked: false,
      disabled: false,
    });
    const eventBus = createRemoteEventBus({ store, aclStore });
    const guestSink = (msg: RemoteMessage) => guestPushes.push(msg);
    const ownerSink = (msg: RemoteMessage) => ownerPushes.push(msg);
    eventBus.registerSink('dev-guest', guestSink, 'lan', new Set(['delta-sync-v1']));
    eventBus.registerSink('dev-owner', ownerSink, 'lan', new Set(['delta-sync-v1']));
    eventBus.subscribe('dev-guest', guestSink, ['run:run-mem-1']);
    eventBus.subscribe('dev-owner', ownerSink, ['run:run-mem-1']);

    eventBus.emitRunEvent('run-mem-1', 2, 'tool_end', {
      stepId: 'st-mem',
      kind: 'tool',
      name: 'memory_search',
      label: `Search memory: ${secretText}`,
      title: `Search memory: ${secretText}`,
      summary: `Found ${secretText}`,
      inputPreview: secretText,
      outputPreview: secretText,
    });
    assert.equal(guestPushes.length, 1);
    assert.equal(JSON.stringify(guestPushes[0]).includes(secretText), false);
    assert.equal((guestPushes[0] as { payload?: Record<string, unknown> }).payload?.label, 'Memory');
    assert.equal((guestPushes[0] as { payload?: Record<string, unknown> }).payload?.outputPreview, undefined);

    assert.equal(ownerPushes.length, 1);
    assert.equal(JSON.stringify(ownerPushes[0]).includes(secretText), true);
  } finally {
    cleanup();
  }
});

test('Track 3 CR2 (P0-2 & P2-1): namespaced memory step redaction and fail-closed forget_memory attention ACL across list/inbox/payload/events/respond', () => {
  const { store, aclStore, enforcer, owner, cleanup } = createHardeningEnv();
  try {
    // 1. P2-1: Namespace-prefixed memory tool names & secondary payload field scrubbing
    assert.equal(isMemoryToolName('mcp__tidehand__memory_search'), true);
    assert.equal(isMemoryToolName('mcp__custom_srv__forget_memory'), true);
    assert.equal(isMemoryToolName('tidehand.propose_memory'), true);
    assert.equal(isMemoryToolName('mcp__tidehand__read_file'), false);

    const secretText = 'OWNER_SECRET_BANK_ROUTING_778899';
    const redactedNamespaced = redactMemoryStepRecord({
      id: 'st-mcp-mem',
      kind: 'tool',
      name: 'mcp__tidehand__memory_search',
      label: `Search ${secretText}`,
      title: `Title ${secretText}`,
      status: 'confirmed',
      summary: `Found ${secretText}`,
      inputPreview: secretText,
      outputPreview: secretText,
      error: `Err ${secretText}`,
      errorDetail: `ErrDetail ${secretText}`,
      input: { query: secretText },
      output: { hit: secretText },
      args: { q: secretText },
      result: secretText,
      detail: secretText,
    });
    assert.equal(JSON.stringify(redactedNamespaced).includes(secretText), false);
    assert.equal(redactedNamespaced.label, 'Memory');
    assert.equal(redactedNamespaced.title, 'Memory');
    for (const field of [
      'summary',
      'inputPreview',
      'outputPreview',
      'error',
      'errorDetail',
      'input',
      'output',
      'args',
      'result',
      'detail',
    ] as const) {
      assert.equal(redactedNamespaced[field], undefined, `redacted step must strip ${field}`);
    }

    // 2. P0-2: Guest with chat_shared + approvalAuthority:'owner_full' + memoryAccess:'none'
    //    must NEVER see or approve Owner's forget_memory attention cards on ANY surface.
    const guestNoMemFullApproval = aclStore.savePrincipal({
      displayName: 'Guest High Approval No Mem',
      preset: 'custom',
      bots: { defaultMode: 'none', grants: { 'bot-1': 'chat_shared' }, canCreateDedicatedBot: false },
      flows: { defaultMode: 'none', grants: {}, canToggleSchedules: false },
      capabilities: {
        approvalAuthority: 'owner_full',
        workspaceBrowseAndDiff: false,
        workspaceApplyUndo: false,
        artifactDownload: false,
        attachmentUpload: false,
        canSelectBotModel: false,
        memoryAccess: 'none',
        allowHostMcpAndCua: false,
      },
    });
    const guestWithMemFullApproval = aclStore.savePrincipal({
      displayName: 'Guest High Approval Full Mem',
      preset: 'custom',
      bots: { defaultMode: 'none', grants: { 'bot-1': 'chat_shared' }, canCreateDedicatedBot: false },
      flows: { defaultMode: 'none', grants: {}, canToggleSchedules: false },
      capabilities: {
        approvalAuthority: 'owner_full',
        workspaceBrowseAndDiff: false,
        workspaceApplyUndo: false,
        artifactDownload: false,
        attachmentUpload: false,
        canSelectBotModel: false,
        memoryAccess: 'full',
        allowHostMcpAndCua: false,
      },
    });

    const ownerRun: Run = {
      id: 'run-owner-forget-1',
      status: 'waiting_approval',
      lastSeq: 1,
      createdAt: Date.now(),
      text: '',
      request: {
        requestId: 'req-forget-1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-owner-shared' },
        origin: { kind: 'desktop', principalId: OWNER_PRINCIPAL_ID },
      },
    };
    store.put('runs', ownerRun);

    // Card A: standard forget_memory card with requesterOnly + hostOwnedConfirmation
    const flaggedCard = {
      id: 'att-forget-flagged',
      runId: ownerRun.id,
      kind: 'approval',
      status: 'pending',
      createdAt: Date.now(),
      details: {
        toolName: 'forget_memory',
        requesterOnly: true,
        hostOwnedConfirmation: true,
        argumentSummary: JSON.stringify({ memoryId: 'mem-1', text: secretText }),
      },
    };
    // Card B: defense-in-depth unflagged memory card (missing requesterOnly/hostOwnedConfirmation)
    const unflaggedCard = {
      id: 'att-forget-unflagged',
      runId: ownerRun.id,
      kind: 'approval',
      status: 'pending',
      createdAt: Date.now(),
      details: {
        toolName: 'mcp__tidehand__forget_memory',
        argumentSummary: JSON.stringify({ memoryId: 'mem-2', text: secretText }),
      },
    };
    store.put('attention_requests', flaggedCard);
    store.put('attention_requests', unflaggedCard);

    // 2a. attention.list hides BOTH cards from memoryAccess:'none' guest; hides requesterOnly card even from memoryAccess:'full' guest; Owner sees both.
    const guestAttList = enforcer.filterRpcResult(guestNoMemFullApproval, 'attention.list', {}, [
      flaggedCard,
      unflaggedCard,
    ]) as unknown[];
    assert.equal(guestAttList.length, 0);
    assert.equal(JSON.stringify(guestAttList).includes(secretText), false);

    const guestFullMemList = enforcer.filterRpcResult(guestWithMemFullApproval, 'attention.list', {}, [
      flaggedCard,
    ]) as unknown[];
    assert.equal(guestFullMemList.length, 0, 'requesterOnly forget_memory card must be hidden from non-requesters');

    const ownerAttList = enforcer.filterRpcResult(owner, 'attention.list', {}, [
      flaggedCard,
      unflaggedCard,
    ]) as unknown[];
    assert.equal(ownerAttList.length, 2);

    // 2b. inbox.snapshot hides BOTH pending & resolved forget_memory items from memoryAccess:'none' guest
    const nowTs = Date.now();
    const rawSnapshot: UnifiedInboxSnapshot = {
      schemaVersion: 1,
      revision: 1,
      generatedAt: nowTs,
      counts: { totalPending: 2, decide: 2, fix: 0, suggest: 0, actionable: 2, unread: 0 },
      items: [
        {
          id: 'attention_approval:att-forget-flagged',
          kind: 'attention_approval',
          group: 'decide',
          ref: flaggedCard.id,
          fingerprint: 'fp-1',
          availability: 'all',
          blocking: true,
          batchActions: [],
          title: `Forget ${secretText}`,
          summary: secretText,
          createdAt: nowTs,
          updatedAt: nowTs,
          entity: { kind: 'bot', id: 'bot-1', name: 'Main BOT', sessionId: 'sess-owner-shared' },
          payload: { attention: flaggedCard },
        },
        {
          id: 'attention_approval:att-forget-unflagged',
          kind: 'attention_approval',
          group: 'decide',
          ref: unflaggedCard.id,
          fingerprint: 'fp-2',
          availability: 'all',
          blocking: true,
          batchActions: [],
          title: `Forget unflagged ${secretText}`,
          summary: secretText,
          createdAt: nowTs,
          updatedAt: nowTs,
          entity: { kind: 'bot', id: 'bot-1', name: 'Main BOT', sessionId: 'sess-owner-shared' },
          payload: { attention: unflaggedCard },
        },
      ],
      unreadConversations: [],
      resolved: [
        {
          id: 'attention_approval:att-forget-unflagged',
          kind: 'attention_approval',
          ref: unflaggedCard.id,
          status: 'approved',
          title: `Resolved ${secretText}`,
          summary: secretText,
          entity: { kind: 'bot', id: 'bot-1', name: 'Main BOT', sessionId: 'sess-owner-shared' },
          resolvedAt: nowTs,
          restorable: false,
        },
      ],
    };
    const guestSnap = enforcer.filterRpcResult(
      guestNoMemFullApproval,
      'inbox.snapshot',
      {},
      rawSnapshot,
    ) as UnifiedInboxSnapshot;
    assert.equal(guestSnap.items.length, 0);
    assert.equal(guestSnap.resolved.length, 0);
    assert.equal(JSON.stringify(guestSnap).includes(secretText), false);

    // 2c. attention.getFullPayload returns ATTENTION_NOT_FOUND for memoryAccess:'none' guest on BOTH cards
    for (const attId of [flaggedCard.id, unflaggedCard.id]) {
      const payloadRes = enforcer.authorizeRpc(guestNoMemFullApproval, 'attention.getFullPayload', {
        attentionId: attId,
      });
      assert.equal(payloadRes.allowed, false);
      assert.equal(payloadRes.code, 'ATTENTION_NOT_FOUND');
    }
    assert.equal(
      enforcer.authorizeRpc(owner, 'attention.getFullPayload', { attentionId: flaggedCard.id }).allowed,
      true,
    );

    // 2d. attention.respond denies memoryAccess:'none' guest EVEN WITH approvalAuthority:'owner_full'
    for (const attId of [flaggedCard.id, unflaggedCard.id]) {
      const respondRes = enforcer.authorizeRpc(guestNoMemFullApproval, 'attention.respond', {
        attentionId: attId,
        decision: 'allow',
      });
      assert.equal(respondRes.allowed, false);
      assert.equal(respondRes.code, 'ATTENTION_NOT_FOUND');
    }
    const fullMemRespondFlagged = enforcer.authorizeRpc(guestWithMemFullApproval, 'attention.respond', {
      attentionId: flaggedCard.id,
      decision: 'allow',
    });
    assert.equal(fullMemRespondFlagged.allowed, false);
    assert.equal(fullMemRespondFlagged.code, 'ACL_FORBIDDEN');
    assert.equal(
      enforcer.authorizeRpc(owner, 'attention.respond', { attentionId: flaggedCard.id, decision: 'allow' }).allowed,
      true,
    );

    // 2e. attention.created stream hides BOTH cards from memoryAccess:'none' guest while Owner receives them
    const guestAttEvents: RemoteMessage[] = [];
    const ownerAttEvents: RemoteMessage[] = [];
    store.put('remote_devices', {
      id: 'dev-guest-att',
      deviceId: 'dev-guest-att',
      name: 'Guest Phone',
      principalId: guestNoMemFullApproval.id,
      revoked: false,
      disabled: false,
    });
    store.put('remote_devices', {
      id: 'dev-owner-att',
      deviceId: 'dev-owner-att',
      name: 'Owner Phone',
      principalId: OWNER_PRINCIPAL_ID,
      revoked: false,
      disabled: false,
    });
    const eventBus = createRemoteEventBus({ store, aclStore });
    const guestSink = (msg: RemoteMessage) => guestAttEvents.push(msg);
    const ownerSink = (msg: RemoteMessage) => ownerAttEvents.push(msg);
    eventBus.registerSink('dev-guest-att', guestSink, 'lan', new Set(['delta-sync-v1']));
    eventBus.registerSink('dev-owner-att', ownerSink, 'lan', new Set(['delta-sync-v1']));
    eventBus.subscribe('dev-guest-att', guestSink, ['attention:inbox']);
    eventBus.subscribe('dev-owner-att', ownerSink, ['attention:inbox']);

    eventBus.emitAttention('attention.created', flaggedCard as unknown as Record<string, unknown>);
    eventBus.emitAttention('attention.created', unflaggedCard as unknown as Record<string, unknown>);

    assert.equal(
      guestAttEvents.length,
      0,
      'memoryAccess:none guest must receive 0 forget_memory attention.created events',
    );
    assert.equal(ownerAttEvents.length, 2, 'Owner must receive both forget_memory attention.created events');
  } finally {
    cleanup();
  }
});
