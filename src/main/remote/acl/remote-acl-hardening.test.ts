import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { RemoteMessage, UnifiedInboxSnapshot } from '@tidehand/remote-protocol';
import type { Data, HostResponse, Run } from '../../../shared/host';
import { createGlobalSearch } from '../../domains/global-search';
import { openWorkspace } from '../../storage/sqlite';
import { createRemoteEventBus } from '../event-bus';
import { createRemoteGateway } from '../gateway';
import { createRemoteAclEnforcer, createRemoteAclStore, OWNER_PRINCIPAL_ID } from '../acl';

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
    setOverQuota(true);
    const switchOverQuota = enforcer.authorizeRpc(memberWithModel, 'remote.switchOfferRespond', {
      runId: memberRun.id,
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
