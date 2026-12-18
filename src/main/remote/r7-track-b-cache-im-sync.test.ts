import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  REMOTE_PRIVILEGE_ELEVATE_CAPABILITY,
  RemoteProtocolError,
  signDeviceCert,
  WORKSPACE_SKILL_TRUST_CAPABILITY,
  WorkspaceFrameCache,
  type EffectiveAclView,
  type KeyValueStorage,
  type RemoteMessage,
  type WorkspaceFrameDocument,
} from '@tidehand/remote-protocol';
import { nodeCryptoProvider } from '@tidehand/remote-protocol/node';
import type { Data, Item, Store } from '../../shared/host';
import type { RemoteHostPublicEntry } from '../../renderer/features/remote/remote-clients-types';
import {
  clearAllQueryCache,
  getQueryCacheEntry,
  hydrateQueryCacheFromOfflineDocument,
  setQueryCacheHostScope,
  stableQueryKey,
} from '../../renderer/app/query-cache';
import {
  buildRemoteHostAclSignature,
  canElevatePrivilegeForHost,
  canEnableWorkspaceSkillTrustForHost,
  canManageWorkspaceSkillTrustForHost,
} from '../../renderer/app/remote-privilege-gates';
import { reconcileHostQueryError, reconcileHostQueryResponse, type HostQueryState } from '../../renderer/app/host';
import { createChannels } from '../channels';
import type { ChannelDriver, ChannelDriverCallbacks } from '../channels/types';
import { createHostRouter } from '../desktop/host-router';
import { createDomains } from '../domains';
import { persistRemoteCacheSlice } from '../remote-client/conversation-cache';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { projectEffectiveAcl } from './acl/grants';
import { OWNER_PRINCIPAL_ID } from './acl/types';
import { REMOTE_SETTINGS_ID, REMOTE_SETTINGS_TABLE } from './devices';
import { createRemoteGateway, type RemoteDeviceContext } from './gateway';
import { createRemoteService } from './service';

function createMemoryStore(): Store {
  const tables = new Map<string, Map<string, Item>>();
  const ensure = (table: string) => {
    let map = tables.get(table);
    if (!map) {
      map = new Map<string, Item>();
      tables.set(table, map);
    }
    return map;
  };
  return {
    get: ((table: string, id: string) => ensure(table).get(id)) as Store['get'],
    list: ((table: string) => [...ensure(table).values()]) as Store['list'],
    put: ((table: string, item: Item) => {
      ensure(table).set(item.id, item);
      return item;
    }) as Store['put'],
    remove(table: string, id: string) {
      ensure(table).delete(id);
    },
    transaction<T>(write: () => T): T {
      return write();
    },
  };
}

function createMemoryKv(): KeyValueStorage {
  const data = new Map<string, string>();
  return {
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => {
      data.set(k, v);
    },
    removeItem: (k) => {
      data.delete(k);
    },
    listKeys: () => [...data.keys()],
  };
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.fail('Condition timed out');
}

// ---------------------------------------------------------------------------
// R7-09: Offline fallback hydrates rich WorkspaceFrameCache fields, tags
// `offlineFallback: true`, and never clobbers live Desktop SWR cache or state
// ---------------------------------------------------------------------------

test('R7-09: tryOfflineReadFallback hydrates groups/prefs/rich fields and tags offlineFallback:true', async () => {
  const cachedDoc: WorkspaceFrameDocument = {
    v: 1,
    hostId: 'host-remote-1',
    savedAt: 1_760_000_000_000,
    bots: [
      {
        id: 'bot-1',
        version: 4,
        name: 'Researcher',
        role: 'Deep research',
        summary: 'Finds answers',
        avatarColor: 'coral',
        avatar: { kind: 'preset', id: 'fox', tone: 'coral' },
        groupId: 'bg-1',
        archived: false,
        permissionPolicy: 'workspace_auto',
        dedicatedPrincipalId: 'principal-1',
        updatedAt: 500,
      },
      {
        id: 'bot-archived',
        version: 1,
        name: 'Old Bot',
        role: 'Retired',
        archived: true,
        updatedAt: 400,
      },
    ],
    botGroups: [{ id: 'bg-1', version: 2, name: 'Work', order: 1 }],
    flowGroups: [{ id: 'fg-1', version: 3, name: 'Daily', order: 0, createdAt: 100, updatedAt: 200 }],
    sidebarPrefs: {
      id: 'prefs-1',
      version: 5,
      sortMode: 'manual',
      pins: [{ kind: 'bot', id: 'bot-1' }],
      itemOrder: [{ kind: 'bot', id: 'bot-1' }],
    },
    groupChats: [
      {
        id: 'gc-1',
        version: 2,
        name: 'Team Room',
        summary: 'Standup',
        groupId: 'bg-1',
        memberBotIds: ['bot-1'],
        leadBotId: 'bot-1',
        defaultResponder: 'lead',
        archived: false,
        lastActivityAt: 900,
        updatedAt: 950,
      },
      {
        id: 'gc-archived',
        version: 1,
        name: 'Old Room',
        memberBotIds: ['bot-1'],
        leadBotId: 'bot-1',
        defaultResponder: 'lead',
        archived: true,
        updatedAt: 300,
      },
    ],
    flows: [
      {
        id: 'flow-1',
        version: 7,
        name: 'Morning Digest',
        goal: 'Summarize news',
        groupId: 'fg-1',
        paused: true,
        archived: false,
        updatedAt: 600,
      },
      {
        id: 'flow-archived',
        version: 2,
        name: 'Retired Digest',
        goal: 'Old goal',
        archived: true,
        updatedAt: 200,
      },
    ],
    schedules: [],
    hostMeta: null,
    inboxSnapshot: null,
    conversationsByBot: {},
    recentSessions: [
      {
        botId: 'bot-1',
        sessionId: 'sess-1',
        title: 'Daily',
        lastSeq: 1,
        updatedAt: 700,
        messages: [
          {
            id: 'm-1',
            role: 'assistant',
            text: 'Scheduled summary',
            createdAt: 700,
            trigger: { kind: 'schedule', label: 'Morning', sourceId: 'sched-1', scheduledAt: 700 },
          },
        ],
      },
    ],
    recentGroupSessions: [],
  };

  const router = createHostRouter({
    localInvoke: async () => ({ ok: true, value: 'local' }),
    remoteClients: {
      activeHostId: 'host-remote-1',
      getState: () => ({ activeHostId: 'host-remote-1', hosts: [], startupTarget: { mode: 'local' } }),
      invokeHost: async () => {
        throw new RemoteProtocolError('HOST_OFFLINE');
      },
      readOfflineCache: async () => cachedDoc,
      getSession: () => undefined,
    } as unknown as Parameters<typeof createHostRouter>[0]['remoteClients'],
  });

  const botsRes = await router.invoke('bots.list', { includeArchived: false });
  assert.equal(botsRes.ok, true);
  assert.equal(botsRes.offlineFallback, true);
  const bots = botsRes.value as Array<Record<string, unknown>>;
  assert.equal(bots.length, 1);
  assert.equal(bots[0]?.id, 'bot-1');
  assert.equal(bots[0]?.groupId, 'bg-1');
  assert.equal(bots[0]?.version, 4);
  assert.equal(bots[0]?.permissionPolicy, 'workspace_auto');
  assert.deepEqual(bots[0]?.avatar, cachedDoc.bots[0]?.avatar);

  const allBotsRes = await router.invoke('bots.list', { includeArchived: true });
  assert.equal(allBotsRes.ok, true);
  assert.equal((allBotsRes.value as Array<Record<string, unknown>>).length, 2);

  const botGroupsRes = await router.invoke('botGroups.list', {});
  assert.equal(botGroupsRes.ok, true);
  assert.equal(botGroupsRes.offlineFallback, true);
  assert.deepEqual(botGroupsRes.value, [{ id: 'bg-1', version: 2, name: 'Work', order: 1 }]);

  const flowGroupsRes = await router.invoke('flowGroups.list', {});
  assert.equal(flowGroupsRes.ok, true);
  assert.equal(flowGroupsRes.offlineFallback, true);
  assert.deepEqual(flowGroupsRes.value, [
    { id: 'fg-1', version: 3, name: 'Daily', order: 0, createdAt: 100, updatedAt: 200 },
  ]);

  const groupChatsRes = await router.invoke('groupChats.list', { includeArchived: false });
  assert.equal(groupChatsRes.ok, true);
  assert.equal(groupChatsRes.offlineFallback, true);
  assert.equal((groupChatsRes.value as Array<{ id: string }>).length, 1);
  assert.equal((groupChatsRes.value as Array<{ id: string; groupId?: string }>)[0]?.id, 'gc-1');
  assert.equal((groupChatsRes.value as Array<{ id: string; groupId?: string }>)[0]?.groupId, 'bg-1');
  const allGroupChatsRes = await router.invoke('groupChats.list', { includeArchived: true });
  assert.equal(allGroupChatsRes.ok, true);
  assert.equal((allGroupChatsRes.value as Array<{ id: string }>).length, 2);

  const prefsRes = await router.invoke('sidebarPrefs.get', {});
  assert.equal(prefsRes.ok, true);
  assert.equal(prefsRes.offlineFallback, true);
  const prefs = prefsRes.value as { id: string; sortMode: string; pins: unknown[] };
  assert.equal(prefs.id, 'prefs-1');
  assert.equal(prefs.sortMode, 'manual');
  assert.equal(prefs.pins.length, 1);

  const flowsRes = await router.invoke('flows.list', { includeArchived: false });
  assert.equal(flowsRes.ok, true);
  assert.equal(flowsRes.offlineFallback, true);
  const flows = flowsRes.value as Array<Record<string, unknown>>;
  assert.equal(flows.length, 1);
  assert.equal(flows[0]?.id, 'flow-1');
  assert.equal(flows[0]?.groupId, 'fg-1');
  assert.equal(flows[0]?.paused, true);
  assert.equal(flows[0]?.version, 7);
  const allFlowsRes = await router.invoke('flows.list', { includeArchived: true });
  assert.equal(allFlowsRes.ok, true);
  assert.equal((allFlowsRes.value as Array<Record<string, unknown>>).length, 2);

  // R7-20: conversations.page offline fallback also preserves Message.trigger
  const pageRes = await router.invoke('conversations.page', { botId: 'bot-1', sessionId: 'sess-1' });
  assert.equal(pageRes.ok, true);
  assert.equal(pageRes.offlineFallback, true);
  const pageItems = (pageRes.value as { items: Array<{ trigger?: unknown }> }).items;
  assert.deepEqual(pageItems[0]?.trigger, {
    kind: 'schedule',
    label: 'Morning',
    sourceId: 'sched-1',
    scheduledAt: 700,
  });
});

test('R7-09: reconcileHostQueryResponse preserves live SWR cache and mounted state when offlineFallback arrives, while allowing cold-start offline hydration', () => {
  clearAllQueryCache();
  try {
    // 1. Live response populates SWR cache -> subsequent offlineFallback MUST NOT clobber cache or state.
    const scope = 'host-swr-1';
    const paramsKey = stableQueryKey({});
    const scopedKey = `${scope}\u0000${paramsKey}`;
    setQueryCacheHostScope(scope);

    const liveBots = [{ id: 'bot-live', name: 'Live Bot', groupId: 'g-live' }];
    const afterLive = reconcileHostQueryResponse({
      action: 'bots.list',
      paramsKey,
      scope,
      scopedKey,
      swrEnabled: true,
      raw: liveBots,
      offlineFallback: false,
      prev: { key: scopedKey, loading: true },
    });
    assert.deepEqual(afterLive.data, liveBots);
    const cachedBefore = getQueryCacheEntry<typeof liveBots>('bots.list', paramsKey, scope);
    assert.deepEqual(cachedBefore?.data, liveBots);
    assert.equal(cachedBefore?.fromOfflineDisk, undefined);

    const degradedBots = [{ id: 'bot-degraded', name: 'Stale Skeleton' }];
    const afterOffline = reconcileHostQueryResponse({
      action: 'bots.list',
      paramsKey,
      scope,
      scopedKey,
      swrEnabled: true,
      raw: degradedBots,
      offlineFallback: true,
      prev: afterLive,
    });
    assert.equal(afterOffline, afterLive, 'mounted live state must remain untouched');
    const cachedAfter = getQueryCacheEntry<typeof liveBots>('bots.list', paramsKey, scope);
    assert.deepEqual(cachedAfter?.data, liveBots, 'live SWR cache entry must not be clobbered');
    assert.equal(cachedAfter?.fromOfflineDisk, undefined);

    // Even a newly mounted query component (prev.data === undefined) reading offlineFallback while live cache exists
    // must restore live cache instead of overwriting with degraded offline data.
    const newlyMounted = reconcileHostQueryResponse({
      action: 'bots.list',
      paramsKey,
      scope,
      scopedKey,
      swrEnabled: true,
      raw: degradedBots,
      offlineFallback: true,
      prev: { key: scopedKey, loading: true },
    });
    assert.deepEqual(newlyMounted.data, liveBots);
    assert.deepEqual(getQueryCacheEntry<typeof liveBots>('bots.list', paramsKey, scope)?.data, liveBots);

    // 2. Cold start while offline (no live cache, no prev.data) -> offlineFallback hydrates state & cache with
    //    fromOfflineDisk:true, and subsequent live response supersedes it cleanly.
    const coldScope = 'host-swr-cold';
    const coldScopedKey = `${coldScope}\u0000${paramsKey}`;
    const offlineColdBots = [{ id: 'bot-offline-cold', name: 'Offline Cached Bot' }];
    const afterColdOffline = reconcileHostQueryResponse({
      action: 'bots.list',
      paramsKey,
      scope: coldScope,
      scopedKey: coldScopedKey,
      swrEnabled: true,
      raw: offlineColdBots,
      offlineFallback: true,
      prev: { key: coldScopedKey, loading: true },
    });
    assert.deepEqual(afterColdOffline.data, offlineColdBots);
    assert.equal(afterColdOffline.offlineFallback, true);
    // Transient refetch failure while retaining offlineFallback data MUST preserve offlineFallback: true.
    const afterTransientErr = reconcileHostQueryError({
      scopedKey: coldScopedKey,
      error: new Error('RPC_TIMEOUT'),
      shouldPurgeCached: false,
      prev: afterColdOffline,
    });
    assert.deepEqual(afterTransientErr.data, offlineColdBots);
    assert.equal(afterTransientErr.offlineFallback, true);
    const coldEntry = getQueryCacheEntry<typeof offlineColdBots>('bots.list', paramsKey, coldScope);
    assert.deepEqual(coldEntry?.data, offlineColdBots);
    assert.equal(coldEntry?.fromOfflineDisk, true);

    const freshOnlineBots = [{ id: 'bot-online-fresh', name: 'Fresh Online Bot' }];
    const afterOnlineRecovery = reconcileHostQueryResponse({
      action: 'bots.list',
      paramsKey,
      scope: coldScope,
      scopedKey: coldScopedKey,
      swrEnabled: true,
      raw: freshOnlineBots,
      offlineFallback: false,
      prev: afterColdOffline,
    });
    assert.deepEqual(afterOnlineRecovery.data, freshOnlineBots);
    const recoveredEntry = getQueryCacheEntry<typeof freshOnlineBots>('bots.list', paramsKey, coldScope);
    assert.deepEqual(recoveredEntry?.data, freshOnlineBots);
    assert.equal(recoveredEntry?.fromOfflineDisk, undefined);

    // 3. Non-SWR query with mounted live state.data must also not be overwritten by offlineFallback.
    const liveSchedules = { rules: [{ id: 'rule-live' }], occurrences: [] as unknown[] };
    const prevNonSwr: HostQueryState<typeof liveSchedules> = {
      key: scopedKey,
      data: liveSchedules,
      loading: false,
    };
    const afterNonSwrOffline = reconcileHostQueryResponse({
      action: 'schedules.list',
      paramsKey,
      scope,
      scopedKey,
      swrEnabled: false,
      raw: { rules: [], occurrences: [] },
      offlineFallback: true,
      prev: prevNonSwr,
    });
    assert.equal(afterNonSwrOffline, prevNonSwr);
    assert.deepEqual(afterNonSwrOffline.data, liveSchedules);
  } finally {
    clearAllQueryCache();
  }
});

// ---------------------------------------------------------------------------
// R7-10: Desktop renderer cross-principal SWR cache signature uses full ACL JSON
// ---------------------------------------------------------------------------

test('R7-10: buildRemoteHostAclSignature differentiates cross-principal switches with matching aclVersion and preset', () => {
  const baseCaps: EffectiveAclView['capabilities'] = {
    canApproveTools: 'none',
    workspaceBrowseAndDiff: false,
    workspaceApplyUndo: false,
    artifactDownload: true,
    attachmentUpload: true,
    canSelectBotModel: false,
    canToggleSchedules: false,
  };
  const principalA: EffectiveAclView = {
    principalId: 'member-a',
    displayName: 'Alice',
    preset: 'family',
    aclVersion: 1,
    isOwner: false,
    botModes: { 'bot-1': 'chat_isolated' },
    flowModes: {},
    capabilities: baseCaps,
  };
  const principalB: EffectiveAclView = {
    principalId: 'member-b',
    displayName: 'Bob',
    preset: 'family',
    aclVersion: 1,
    isOwner: false,
    botModes: { 'bot-2': 'chat_isolated' },
    flowModes: {},
    capabilities: baseCaps,
  };
  assert.notEqual(buildRemoteHostAclSignature(principalA), buildRemoteHostAclSignature(principalB));
  assert.equal(buildRemoteHostAclSignature(undefined), 'null');
});

// ---------------------------------------------------------------------------
// R7-11: External IM outbound media gated behind textDelivered (media-only still works)
// ---------------------------------------------------------------------------

test('R7-11: External IM gates outbound deliverables behind textDelivered while preserving media-only delivery', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-r7-11-'));
  const store = openWorkspace(root);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root });
  let replyText = 'Primary report text';
  runtime.configure(domains, {
    handlers: {},
    execute: async () => ({ text: replyText }),
  });
  runtime.resume();

  let failText = true;
  let textAttempts = 0;
  const deliveredTexts: string[] = [];
  const deliveredMedia: string[] = [];
  let callbacksRef: ChannelDriverCallbacks | undefined;

  const fakeDriver: ChannelDriver = {
    supportsInteractiveCards: false,
    async start(_creds, _cfg, callbacks) {
      callbacksRef = callbacks;
      callbacks.onStatus('connected');
      return { botIdentity: { id: 'im-bot', name: 'IM Bot' } };
    },
    async stop() {},
    async sendText(_chatId, body) {
      textAttempts += 1;
      if (failText) throw new Error('network_blip');
      deliveredTexts.push(body);
      return { messageId: `txt-${deliveredTexts.length}` };
    },
    async sendMedia(_chatId, media) {
      deliveredMedia.push(media.fileName);
      return { messageId: `med-${deliveredMedia.length}` };
    },
    async sendApprovalCard() {
      return { messageId: 'card-1' };
    },
  };

  const secretMap = new Map<string, string>();
  const secrets = {
    get: async (ref: string) => secretMap.get(ref),
    set: async (ref: string, val: string) => {
      secretMap.set(ref, val);
    },
    remove: async (ref: string) => {
      secretMap.delete(ref);
    },
  };

  try {
    const bot = (await domains.handlers['bots.save']!({ name: 'Report Bot', role: 'Reporter' })) as { id: string };
    const channels = createChannels(
      store,
      runtime.runs,
      secrets as never,
      {
        submitBotMessage: (params) => domains.submitChannelMessage!(params),
        getAttention: (id) => runtime.getAttention(id),
        respondAttention: (input) => runtime.handlers['attention.respond']!(input),
        listRunAttachments: () => [
          {
            id: 'att-pdf',
            botId: bot.id,
            name: 'report.pdf',
            mimeType: 'application/pdf',
            bytes: 16,
            kind: 'file',
            sha256: 'sha-pdf',
            createdAt: Date.now(),
          },
        ],
        readAttachmentBytes: () => ({
          bytes: Buffer.from('%PDF-1.4 sample'),
          name: 'report.pdf',
          mimeType: 'application/pdf',
        }),
      },
      () => fakeDriver,
    );

    const saved = (await channels.handlers['channels.save']!({
      platform: 'feishu',
      name: 'Feishu R7-11',
      enabled: true,
      defaultBotId: bot.id,
      credentials: { appId: 'app-r7', appSecret: 'secret-12345678' },
    })) as { id: string };

    // 1. Main text fails -> media MUST NOT be sent, and retry delivers both text & media exactly once.
    await callbacksRef!.onMessage({
      channelId: saved.id,
      platform: 'feishu',
      messageId: 'msg-r7-11-1',
      chatId: 'dm-r7',
      chatType: 'dm',
      senderId: 'owner-1',
      text: 'Send report',
      mentionedBot: true,
    });
    await waitForCondition(() => textAttempts >= 1);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(deliveredMedia.length, 0, 'media must not be sent when main text delivery failed');

    failText = false;
    await callbacksRef!.onMessage({
      channelId: saved.id,
      platform: 'feishu',
      messageId: 'msg-r7-11-1',
      chatId: 'dm-r7',
      chatType: 'dm',
      senderId: 'owner-1',
      text: 'Send report',
      mentionedBot: true,
    });
    await waitForCondition(() => deliveredTexts.length === 1 && deliveredMedia.length === 1);
    assert.deepEqual(deliveredMedia, ['report.pdf']);

    // 2. Media-only reply (empty textToSend) still delivers media cleanly.
    replyText = '';
    await callbacksRef!.onMessage({
      channelId: saved.id,
      platform: 'feishu',
      messageId: 'msg-r7-11-2',
      chatId: 'dm-r7',
      chatType: 'dm',
      senderId: 'owner-1',
      text: 'Only file please',
      mentionedBot: true,
    });
    await waitForCondition(() => deliveredMedia.length === 2);
    assert.deepEqual(deliveredMedia, ['report.pdf', 'report.pdf']);

    await channels.close();
  } finally {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// R7-17: conversations.openBot forwards authoritative origin to conversations.list
// and requires ifNoneMatchSessionId === activeSessionId for 304 pageUnchanged
// ---------------------------------------------------------------------------

test('R7-17: conversations.openBot forwards authoritative origin and rejects ETag 304 when ifNoneMatchSessionId is omitted', async () => {
  const store = createMemoryStore();
  store.put('bots', { id: 'bot-1', version: 1, name: 'Helper', role: 'Assist' });

  let capturedListInput: Data | undefined;
  const gateway = createRemoteGateway({
    store,
    hostVersion: '0.2.0',
    getHostIdentity: async () => ({ hostId: 'host-open-r7', hostName: 'Mac' }),
    isEnabled: () => true,
    invokeHostAction: async (action, input) => {
      if (action === 'conversations.list') {
        capturedListInput = input;
        return {
          ok: true,
          value: [
            { id: 'sess-empty-a', botId: 'bot-1', title: 'Empty A', purpose: 'chat', archived: false, updatedAt: 200 },
            { id: 'sess-empty-b', botId: 'bot-1', title: 'Empty B', purpose: 'chat', archived: false, updatedAt: 100 },
          ],
        };
      }
      if (action === 'conversations.page') {
        return { ok: true, value: { items: [], hasMore: false } };
      }
      if (action === 'runs.list' || action === 'turnChanges.list' || action === 'controlActions.list') {
        return { ok: true, value: [] };
      }
      return { ok: true, value: null };
    },
  });

  const device: RemoteDeviceContext = {
    deviceId: 'dev-r7-17',
    deviceName: 'iPhone',
    platform: 'ios',
    clientKind: 'mobile',
    principalId: OWNER_PRINCIPAL_ID,
    transportMode: 'relay',
    capabilities: new Set(['delta-sync-v1', 'sync-v1']),
  };

  try {
    const first = await gateway.dispatchInvoke(device, 'conversations.openBot', {
      botId: 'bot-1',
      sessionId: 'sess-empty-a',
      limit: 30,
    });
    assert.equal(first.ok, true);
    assert.ok(capturedListInput?.origin && typeof capturedListInput.origin === 'object');
    const origin = capturedListInput!.origin as Record<string, unknown>;
    assert.equal(origin.kind, 'remote_mobile');
    assert.equal(origin.deviceId, 'dev-r7-17');
    assert.equal(origin.principalId, OWNER_PRINCIPAL_ID);

    const firstVal = first.value as { activeSessionId: string; etag: string; page: { items: unknown[] } | null };
    assert.equal(firstVal.activeSessionId, 'sess-empty-a');
    assert.ok(firstVal.etag);

    // Omitting ifNoneMatchSessionId with an identical empty-session ETag must NOT return pageUnchanged:true!
    const withoutSessionId = await gateway.dispatchInvoke(device, 'conversations.openBot', {
      botId: 'bot-1',
      sessionId: 'sess-empty-b',
      limit: 30,
      ifNoneMatch: firstVal.etag,
    });
    assert.equal(withoutSessionId.ok, true);
    const withoutVal = withoutSessionId.value as {
      activeSessionId: string;
      pageUnchanged?: boolean;
      page: { items: unknown[] } | null;
    };
    assert.equal(withoutVal.activeSessionId, 'sess-empty-b');
    assert.equal(withoutVal.pageUnchanged, undefined);
    assert.deepEqual(withoutVal.page, { items: [], hasMore: false });

    // Providing matching ifNoneMatchSessionId returns 304 pageUnchanged:true cleanly.
    const withMatchingSessionId = await gateway.dispatchInvoke(device, 'conversations.openBot', {
      botId: 'bot-1',
      sessionId: 'sess-empty-b',
      limit: 30,
      ifNoneMatch: firstVal.etag,
      ifNoneMatchSessionId: 'sess-empty-b',
    });
    assert.equal(withMatchingSessionId.ok, true);
    const matchedVal = withMatchingSessionId.value as { pageUnchanged?: boolean; page: unknown };
    assert.equal(matchedVal.pageUnchanged, true);
    assert.equal(matchedVal.page, null);
  } finally {
    gateway.close();
  }
});

// ---------------------------------------------------------------------------
// R7-18: allowRemotePrivilegeElevation projected in EffectiveAclView + pushed via notifyAclChanged
// ---------------------------------------------------------------------------

test('R7-18: allowRemotePrivilegeElevation is projected in EffectiveAclView, pushed on toggle, and honored by Desktop RemoteContext', async () => {
  const store = createMemoryStore();
  const hostSeed = nodeCryptoProvider.randomBytes(32);
  const hostPub = nodeCryptoProvider.ed25519PublicKey(hostSeed);
  const gateway = createRemoteGateway({
    store,
    hostVersion: '0.2.0',
    getHostIdentity: async () => ({ hostId: 'host-r7-18', hostName: 'Host R7-18' }),
    isEnabled: () => true,
    invokeHostAction: async () => ({ ok: true, value: [] }),
  });

  const receivedEvents: RemoteMessage[] = [];
  gateway.eventBus.registerSink('dev-owner-1', (msg) => {
    receivedEvents.push(msg);
  });

  const service = createRemoteService({
    store,
    gateway,
    advertiseMdns: false,
    getIdentity: async () => ({
      hostId: 'host-r7-18',
      hostName: 'Host R7-18',
      hostPubKey: hostPub,
      hostPubKeyB64u: Buffer.from(hostPub).toString('base64url'),
      fingerprint: 'fp',
      getSeed: async () => new Uint8Array(hostSeed),
      signCertificate: async (deviceId, devicePubKey, authEpoch, issuedAt = Date.now()) =>
        signDeviceCert(nodeCryptoProvider, hostSeed, {
          hostId: 'host-r7-18',
          deviceId,
          devicePubKey,
          authEpoch,
          issuedAt,
        }),
    }),
  });

  try {
    const ownerPolicy = gateway.aclStore.resolvePolicy(OWNER_PRINCIPAL_ID);
    assert.equal(projectEffectiveAcl(ownerPolicy, store).allowRemotePrivilegeElevation, true);

    await service.handlers['remote.setAllowPrivilegeElevation']!({ enabled: false });
    assert.equal(projectEffectiveAcl(ownerPolicy, store).allowRemotePrivilegeElevation, false);

    const aclEventsAfterDisable = receivedEvents.filter(
      (msg) => msg.kind === 'topic.event' && msg.type === 'acl.updated',
    );
    assert.ok(aclEventsAfterDisable.length >= 1, 'remote.setAllowPrivilegeElevation must notify connected devices');
    const lastDisablePayload = (aclEventsAfterDisable.at(-1) as { payload?: { effectiveAcl?: EffectiveAclView } })
      ?.payload;
    assert.equal(lastDisablePayload?.effectiveAcl?.allowRemotePrivilegeElevation, false);

    await service.handlers['remote.setAllowPrivilegeElevation']!({ enabled: true });
    assert.equal(projectEffectiveAcl(ownerPolicy, store).allowRemotePrivilegeElevation, true);
    const aclEventsAfterEnable = receivedEvents.filter(
      (msg) => msg.kind === 'topic.event' && msg.type === 'acl.updated',
    );
    const lastEnablePayload = (aclEventsAfterEnable.at(-1) as { payload?: { effectiveAcl?: EffectiveAclView } })
      ?.payload;
    assert.equal(lastEnablePayload?.effectiveAcl?.allowRemotePrivilegeElevation, true);

    // Confirm remote_settings reflects the persisted state cleanly.
    const stored = store.get<Item & { allowRemotePrivilegeElevation?: boolean }>(
      REMOTE_SETTINGS_TABLE,
      REMOTE_SETTINGS_ID,
    );
    assert.equal(stored?.allowRemotePrivilegeElevation, true);

    // Desktop privilege gate helpers honor effectiveAcl.allowRemotePrivilegeElevation !== false
    // while keeping revoking existing workspace skill trust enabled.
    const makeRemoteHost = (allowRemotePrivilegeElevation?: boolean): RemoteHostPublicEntry =>
      ({
        hostId: 'host-1',
        alias: 'Mac',
        status: 'connected',
        capabilities: [REMOTE_PRIVILEGE_ELEVATE_CAPABILITY, WORKSPACE_SKILL_TRUST_CAPABILITY],
        effectiveAcl: {
          ...projectEffectiveAcl(ownerPolicy, store),
          ...(allowRemotePrivilegeElevation !== undefined ? { allowRemotePrivilegeElevation } : {}),
        },
      }) as unknown as RemoteHostPublicEntry;

    assert.equal(canElevatePrivilegeForHost(makeRemoteHost(true), true), true);
    assert.equal(canManageWorkspaceSkillTrustForHost(makeRemoteHost(true), true), true);
    assert.equal(canEnableWorkspaceSkillTrustForHost(makeRemoteHost(true), true), true);

    assert.equal(canElevatePrivilegeForHost(makeRemoteHost(false), true), false);
    // Revoking an already-trusted workspace remains allowed even when elevation is disabled on the host.
    assert.equal(canManageWorkspaceSkillTrustForHost(makeRemoteHost(false), true), true);
    assert.equal(canEnableWorkspaceSkillTrustForHost(makeRemoteHost(false), true), false);
  } finally {
    await service.close();
    gateway.close();
  }
});

// ---------------------------------------------------------------------------
// R7-20: Preserve Message.trigger in Desktop offline cache persistence and SWR hydration
// ---------------------------------------------------------------------------

test('R7-20: extractSessionMessagesForCache and hydrateQueryCacheFromOfflineDocument preserve Message.trigger', async () => {
  clearAllQueryCache();
  const storage = createMemoryKv();
  const fixedNow = 1_760_000_000_000;
  const workspaceCache = new WorkspaceFrameCache(storage, () => fixedNow);
  await workspaceCache.saveSkeleton('host-trigger', {
    bots: [{ id: 'bot-1', name: 'Helper' }],
  });

  await persistRemoteCacheSlice(
    workspaceCache,
    'host-trigger',
    'conversations.page',
    { botId: 'bot-1', sessionId: 'sess-1', limit: 50 },
    {
      items: [
        { id: 'm-user', seq: 1, role: 'user', text: 'Hi', createdAt: 100 },
        {
          id: 'm-sched',
          seq: 2,
          role: 'assistant',
          text: 'Scheduled check-in',
          createdAt: 200,
          trigger: {
            kind: 'schedule',
            label: 'Nightly Check',
            sourceId: 'sched-9',
            scheduledAt: 1_760_000_000_000,
          },
        },
        {
          id: 'm-bad-trigger',
          seq: 3,
          role: 'assistant',
          text: 'Normal reply',
          createdAt: 300,
          trigger: { kind: 'not_a_real_kind' },
        },
      ],
      hasMore: false,
    },
    () => fixedNow,
  );

  const savedDoc = await workspaceCache.read('host-trigger');
  assert.ok(savedDoc);
  const cachedMsgs = savedDoc.recentSessions[0]?.messages ?? [];
  assert.equal(cachedMsgs.length, 3);
  assert.equal(cachedMsgs[0]?.trigger, undefined);
  assert.deepEqual(cachedMsgs[1]?.trigger, {
    kind: 'schedule',
    label: 'Nightly Check',
    sourceId: 'sched-9',
    scheduledAt: 1_760_000_000_000,
  });
  assert.equal(cachedMsgs[2]?.trigger, undefined);

  // Hydrate into Desktop SWR query-cache and verify trigger survives intact.
  hydrateQueryCacheFromOfflineDocument('host-trigger', savedDoc);
  const hydratedPage = getQueryCacheEntry<{
    items: Array<{ id: string; trigger?: unknown }>;
    hasMore: boolean;
  }>('conversations.page', stableQueryKey({ botId: 'bot-1', sessionId: 'sess-1', limit: 50 }), 'host-trigger');
  assert.ok(hydratedPage);
  assert.equal(hydratedPage.data.items.length, 3);
  assert.deepEqual(hydratedPage.data.items[1]?.trigger, {
    kind: 'schedule',
    label: 'Nightly Check',
    sourceId: 'sched-9',
    scheduledAt: 1_760_000_000_000,
  });
  assert.equal(hydratedPage.data.items[2]?.trigger, undefined);

  clearAllQueryCache();
});
