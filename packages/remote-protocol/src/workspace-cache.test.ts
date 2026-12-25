import assert from 'node:assert/strict';
import test from 'node:test';
import { UNIFIED_INBOX_SCHEMA_VERSION, type UnifiedInboxSnapshot } from './inbox';
import {
  MAX_CACHED_GROUP_SESSIONS,
  MAX_CACHED_SESSIONS,
  MAX_META_CACHE_BYTES,
  sanitizeInboxSnapshotForCache,
  utf8ByteLength,
  WorkspaceFrameCache,
  type KeyValueStorage,
} from './workspace-cache';

function createTrackedKv(initial?: Record<string, string>) {
  const map = new Map<string, string>(Object.entries(initial ?? {}));
  let reads = 0;
  let writes = 0;
  const kv: KeyValueStorage = {
    getItem(key) {
      reads += 1;
      return map.get(key) ?? null;
    },
    setItem(key, value) {
      writes += 1;
      map.set(key, value);
    },
    removeItem(key) {
      map.delete(key);
    },
    listKeys() {
      return [...map.keys()];
    },
  };
  return {
    kv,
    map,
    get reads() {
      return reads;
    },
    get writes() {
      return writes;
    },
    resetCounts() {
      reads = 0;
      writes = 0;
    },
  };
}

test('WorkspaceFrameCache v3 persists groups, pins, group chats, schedules, ACL, and redacted Inbox with split storage', async () => {
  const metaStore = createTrackedKv();
  const pagesStore = createTrackedKv();
  const cache = new WorkspaceFrameCache(metaStore.kv, () => 1_760_000_000_000, pagesStore.kv);

  const rawInbox: UnifiedInboxSnapshot = {
    schemaVersion: UNIFIED_INBOX_SCHEMA_VERSION,
    revision: 7,
    generatedAt: 1_760_000_000_000,
    counts: { decide: 1, fix: 0, suggest: 0, actionable: 1, totalPending: 1, unread: 2 },
    items: [
      {
        id: 'attention_approval:att-1',
        kind: 'attention_approval',
        group: 'decide',
        ref: 'att-1',
        createdAt: 1_760_000_000_000,
        updatedAt: 1_760_000_000_000,
        fingerprint: 'fp-1',
        availability: 'all',
        blocking: true,
        batchActions: [],
        entity: { kind: 'bot', id: 'bot-1', name: 'Coder' },
        title: 'Approve shell tool',
        summary: 'Needs confirmation',
        payload: {
          toolName: 'run_shell',
          rawArguments: 'curl -H "Authorization: Bearer super-secret-token"',
          command: 'rm -rf /tmp/test',
          secret: 'top-secret',
          riskLevel: 'high',
        },
      },
    ],
    unreadConversations: [],
    resolved: [],
  };

  await cache.saveSkeleton('host-a', {
    bots: [
      { id: 'bot-1', name: 'Coder', groupId: 'grp-dev', updatedAt: 200, permissionPolicy: 'workspace_auto' },
      { id: 'bot-2', name: 'Writer', updatedAt: 100 },
    ],
    botGroups: [{ id: 'grp-dev', version: 2, name: 'Engineering', order: 0 }],
    flowGroups: [{ id: 'fgrp-daily', version: 1, name: 'Daily Ops', order: 0 }],
    sidebarPrefs: {
      id: 'default',
      version: 3,
      sortMode: 'manual',
      pins: [{ kind: 'bot', id: 'bot-1' }],
      itemOrder: [
        { kind: 'bot', id: 'bot-1' },
        { kind: 'group', id: 'gc-1' },
      ],
    },
    groupChats: [
      {
        id: 'gc-1',
        version: 1,
        name: 'Team Room',
        groupId: 'grp-dev',
        memberBotIds: ['bot-1', 'bot-2'],
        leadBotId: 'bot-1',
        defaultResponder: 'lead',
        lastActivityAt: 300,
      },
    ],
    flows: [{ id: 'flow-1', name: 'Morning Brief', groupId: 'fgrp-daily', stepsCount: 3, hasInputs: true }],
    schedules: [{ id: 'sch-1', mode: 'flow', targetId: 'flow-1', enabled: true, nextAt: 1_760_001_000_000 }],
    hostMeta: {
      effectiveAcl: {
        aclVersion: 4,
        preset: 'family',
        isOwner: false,
        principalId: 'member-1',
        displayName: 'Guest',
        botModes: { 'bot-1': 'chat_shared' },
        flowModes: { 'flow-1': 'view_results' },
        capabilities: {
          canApproveTools: 'none',
          workspaceBrowseAndDiff: false,
          workspaceApplyUndo: false,
          artifactDownload: false,
          attachmentUpload: false,
          canSelectBotModel: false,
          canToggleSchedules: false,
        },
      },
      hostCapabilities: ['sync-v1', 'bot-groups-v1', 'flow-groups-v1'],
      hostVersion: '0.1.0',
    },
    inboxSnapshot: rawInbox,
  });

  // Saving metadata must NEVER touch pagesStorage.
  assert.equal(pagesStore.reads, 0);
  assert.equal(pagesStore.writes, 0);

  // Synchronous frame-0 read from JSI-capable meta storage succeeds without touching pagesStorage.
  metaStore.resetCounts();
  const fastSync = cache.readSkeletonFastSync('host-a');
  assert.ok(fastSync);
  assert.equal(fastSync.bots[0]?.groupId, 'grp-dev');
  assert.equal(fastSync.botGroups.length, 1);
  assert.equal(fastSync.botGroups[0]?.name, 'Engineering');
  assert.equal(fastSync.flowGroups.length, 1);
  assert.equal(fastSync.sidebarPrefs?.sortMode, 'manual');
  assert.equal(fastSync.sidebarPrefs?.pins.length, 1);
  assert.equal(fastSync.groupChats.length, 1);
  assert.equal(fastSync.flows[0]?.groupId, 'fgrp-daily');
  assert.equal(fastSync.flows[0]?.stepsCount, 3);
  assert.equal(fastSync.schedules.length, 1);
  assert.equal(fastSync.hostMeta?.effectiveAcl?.isOwner, false);
  assert.deepEqual(fastSync.hostMeta?.hostCapabilities, ['sync-v1', 'bot-groups-v1', 'flow-groups-v1']);

  // Inbox redaction stripped sensitive tool arguments while keeping benign metadata.
  const cachedPayload = fastSync.inboxSnapshot?.items[0]?.payload ?? {};
  assert.equal(cachedPayload.toolName, 'run_shell');
  assert.equal(cachedPayload.riskLevel, 'high');
  assert.equal('rawArguments' in cachedPayload, false);
  assert.equal('command' in cachedPayload, false);
  assert.equal('secret' in cachedPayload, false);
  assert.equal(pagesStore.reads, 0);

  // Saving pages (bot sessions, group sessions, conversation lists) must NEVER touch metaStorage.
  metaStore.resetCounts();
  for (let i = 0; i < MAX_CACHED_SESSIONS + 2; i += 1) {
    await cache.saveSessionSnapshot('host-a', {
      botId: 'bot-1',
      sessionId: `sess-${i}`,
      title: `Session ${i}`,
      lastSeq: i + 1,
      updatedAt: 1000 + i,
      messages: [{ id: `m-${i}`, role: 'user', text: `msg ${i}`, createdAt: 1000 + i }],
    });
  }
  for (let i = 0; i < MAX_CACHED_GROUP_SESSIONS + 2; i += 1) {
    await cache.saveGroupSessionSnapshot('host-a', {
      groupChatId: 'gc-1',
      sessionId: `gsess-${i}`,
      title: `Group ${i}`,
      updatedAt: 2000 + i,
      messages: [
        {
          id: `gm-${i}`,
          seq: 1,
          sender: { kind: 'bot', botId: 'bot-1', displayName: 'Coder' },
          text: `group msg ${i}`,
          createdAt: 2000 + i,
        },
      ],
    });
  }
  await cache.saveBotConversations('host-a', {
    'bot-1': [{ id: 'sess-0', botId: 'bot-1', title: 'Session 0', ownerPrincipalId: 'member:alice', updatedAt: 1000 }],
  });
  assert.equal(metaStore.reads, 0);
  assert.equal(metaStore.writes, 0);

  const pages = await cache.readPages('host-a');
  assert.ok(pages);
  assert.equal(pages.recentSessions.length, MAX_CACHED_SESSIONS);
  assert.equal(pages.recentGroupSessions.length, MAX_CACHED_GROUP_SESSIONS);
  assert.equal(pages.conversationsByBot['bot-1']?.length, 1);
  assert.equal(pages.conversationsByBot['bot-1']?.[0]?.ownerPrincipalId, 'member:alice');
});

test('WorkspaceFrameCache fences in-flight writes across wipeHost and garbage-collects orphan hosts', async () => {
  const map = new Map<string, string>();
  let releaseFirstRead!: () => void;
  const firstReadGate = new Promise<void>((resolve) => {
    releaseFirstRead = resolve;
  });
  let delayedOnce = false;

  const asyncKv: KeyValueStorage = {
    async getItem(key) {
      if (!delayedOnce && key.includes('host-revoked')) {
        delayedOnce = true;
        await firstReadGate;
      }
      return map.get(key) ?? null;
    },
    async setItem(key, value) {
      map.set(key, value);
    },
    async removeItem(key) {
      map.delete(key);
    },
    async listKeys() {
      return [...map.keys()];
    },
  };

  const cache = new WorkspaceFrameCache(asyncKv, () => 1_760_000_000_000);
  // Start a save that blocks on getItem; trigger wipeHost before it resumes.
  const inFlightSave = cache.saveSkeleton('host-revoked', {
    bots: [{ id: 'b-ghost', name: 'Ghost' }],
    botGroups: [{ id: 'g-ghost', version: 1, name: 'Ghost Group', order: 0 }],
  });
  const wipePromise = cache.wipeHost('host-revoked');
  releaseFirstRead();
  await Promise.all([inFlightSave, wipePromise]);

  // Ghost write must NOT resurrect data after wipeHost.
  assert.equal(await cache.readSkeletonFast('host-revoked'), null);

  // Orphan host GC retains valid hosts and wipes removed hosts.
  await cache.saveSkeleton('host-keep', { bots: [{ id: 'b1', name: 'Keep' }] });
  await cache.saveSkeleton('host-orphan', { bots: [{ id: 'b2', name: 'Orphan' }] });
  const removed = await cache.retainHosts(['host-keep']);
  assert.equal(removed, 1);
  assert.ok(await cache.readSkeletonFast('host-keep'));
  assert.equal(await cache.readSkeletonFast('host-orphan'), null);
});

test('WorkspaceFrameCache enforces UTF-8 byte budget on oversized metadata snapshots', async () => {
  const store = createTrackedKv();
  const cache = new WorkspaceFrameCache(store.kv, () => 1_760_000_000_000);
  const bigItems = Array.from({ length: 100 }, (_, i) => ({
    id: `failed_bot_turn:r-${i}`,
    kind: 'failed_bot_turn' as const,
    group: 'fix' as const,
    ref: `r-${i}`,
    createdAt: 1000 + i,
    updatedAt: 1000 + i,
    fingerprint: `fp-${i}`,
    availability: 'all' as const,
    blocking: false,
    batchActions: [] as [],
    entity: { kind: 'bot' as const, id: `b-${i}`, name: '中文助手'.repeat(20) },
    title: '很长的中文标题'.repeat(30),
    summary: '很长的中文摘要'.repeat(40),
    payload: { note: '中文内容'.repeat(60) },
  }));
  const sanitized = sanitizeInboxSnapshotForCache({
    schemaVersion: UNIFIED_INBOX_SCHEMA_VERSION,
    revision: 1,
    generatedAt: 1000,
    counts: { decide: 0, fix: 100, suggest: 0, actionable: 100, totalPending: 100, unread: 0 },
    items: bigItems,
    unreadConversations: [],
    resolved: [],
  });
  assert.ok(sanitized);
  assert.ok(sanitized.items.length <= 60);

  await cache.saveSkeleton('host-big', {
    bots: Array.from({ length: 120 }, (_, i) => ({
      id: `b-${i}`,
      name: `机器人-${i}`,
      summary: '说明文案'.repeat(40),
      groupId: 'g-1',
    })),
    botGroups: [{ id: 'g-1', version: 1, name: '核心分组', order: 0 }],
    inboxSnapshot: sanitized,
  });

  const raw = store.map.get('tidehand:workspace-meta:v2:host-big') ?? '';
  assert.ok(utf8ByteLength(raw) <= MAX_META_CACHE_BYTES);
  const readBack = cache.readSkeletonFastSync('host-big');
  assert.equal(readBack?.botGroups.length, 1);
  assert.equal(readBack?.bots.length, 120);
});

test('workspace avatars keep V2 choices but discard references from older offline snapshots', async () => {
  const storage = createTrackedKv();
  const cache = new WorkspaceFrameCache(storage.kv, () => 1_760_000_000_000);
  const image = { kind: 'image', version: 2, assetId: 'a'.repeat(64), mimeType: 'image/webp', tone: 'sage' } as const;
  const badge = { kind: 'preset', id: 'webhook', tone: 'violet' } as const;
  await cache.saveSkeleton('avatar-host', {
    bots: [{ id: 'b', name: 'Bot', avatar: image }],
    flows: [{ id: 'f', name: 'Flow', avatar: badge }],
  });
  const live = cache.readSkeletonFastSync('avatar-host');
  assert.deepEqual(live?.bots[0]?.avatar, image);
  assert.deepEqual(live?.flows[0]?.avatar, badge);
  for (const [key, raw] of storage.map) {
    const document = JSON.parse(raw);
    if (!document.bots?.length) continue;
    delete document.bots[0].avatar.version;
    document.flows[0].avatar = { kind: 'symbol', symbol: 'clock', tone: 'sage' };
    storage.map.set(key, JSON.stringify(document));
  }
  const restored = await new WorkspaceFrameCache(storage.kv, () => 1_760_000_000_000).readSkeletonFast('avatar-host');
  assert.deepEqual(restored?.bots[0]?.avatar, { kind: 'preset', id: 'breaker', tone: 'coral' });
  assert.deepEqual(restored?.flows[0]?.avatar, { kind: 'preset', id: 'sequence', tone: 'cobalt' });
  assert.equal(JSON.stringify(restored).includes(image.assetId), false);
});

test('sanitizeInboxSnapshotForCache preserves attention presentation risk reasons while stripping raw commands and arguments', () => {
  const sanitized = sanitizeInboxSnapshotForCache({
    schemaVersion: UNIFIED_INBOX_SCHEMA_VERSION,
    revision: 7,
    generatedAt: 5000,
    counts: { decide: 1, fix: 0, suggest: 0, actionable: 1, totalPending: 1, unread: 0 },
    items: [
      {
        id: 'attention_approval:att-env',
        kind: 'attention_approval',
        group: 'decide',
        ref: 'att-env',
        createdAt: 4000,
        updatedAt: 4000,
        fingerprint: 'att-env:1',
        availability: 'all',
        blocking: true,
        batchActions: [],
        entity: { kind: 'bot', id: 'bot-1', name: 'Printer Helper' },
        title: 'Run terminal command',
        summary: 'printenv',
        payload: {
          attention: {
            id: 'att-env',
            version: 1,
            runId: 'run-1',
            kind: 'approval',
            status: 'pending',
            createdAt: 4000,
            details: {
              type: 'controlled_shell',
              toolName: 'run_shell',
              command: 'printenv && echo secret-token',
              reason: 'ENV_DUMP_CONFIRM',
              presentation: {
                schemaVersion: 1,
                category: 'shell',
                icon: 'terminal',
                intentTitle: { key: 'attention.intent.runShell', fallback: 'Run terminal command' },
                targetLabel: '.',
                actorLabel: 'Printer Helper',
                risk: {
                  level: 'high',
                  destructive: true,
                  reasons: [
                    {
                      key: 'attention.reason.envDumpConfirm',
                      fallback:
                        'Dumps full process environment variables and may expose injected tokens. Requires explicit confirmation each time.',
                    },
                  ],
                },
                preview: {
                  kind: 'shell',
                  command: 'printenv && echo secret-token',
                  directory: '.',
                  sandboxed: true,
                  allowNetwork: false,
                },
                technical: {
                  toolName: 'run_shell',
                  rawArguments: '{"command":"printenv && echo secret-token"}',
                  truncated: false,
                },
                capabilities: {
                  requireStrongConfirm: true,
                },
              },
            },
          },
        },
      },
    ],
    unreadConversations: [],
    resolved: [],
  });

  assert.ok(sanitized);
  const cachedAtt = sanitized.items[0]?.payload?.attention as { details?: Record<string, unknown> } | undefined;
  assert.ok(cachedAtt?.details);
  assert.equal('command' in cachedAtt.details, false);
  const pres = cachedAtt.details.presentation as Record<string, unknown> | undefined;
  assert.ok(pres, 'privacy-safe presentation metadata must survive offline cache sanitization');
  assert.equal(pres.schemaVersion, 1);
  assert.equal((pres.risk as { level?: string }).level, 'high');
  assert.equal(
    (pres.risk as { reasons?: Array<{ key?: string }> }).reasons?.[0]?.key,
    'attention.reason.envDumpConfirm',
  );
  assert.equal((pres.capabilities as { requireStrongConfirm?: boolean }).requireStrongConfirm, true);
  assert.equal('rawArguments' in ((pres.technical as Record<string, unknown>) ?? {}), false);
  assert.equal(JSON.stringify(sanitized).includes('secret-token'), false);
});
