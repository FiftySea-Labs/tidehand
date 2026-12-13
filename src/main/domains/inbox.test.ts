import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildLegacyInboxSnapshot,
  formatLocalizedInboxTitle,
  MAX_BATCH_RETRY_RUNS,
  type InboxBatchActionResponse,
  type InboxDismissResponse,
  type InboxMarkAllReadResponse,
  type InboxUndoResponse,
  type UnifiedInboxSnapshot,
} from '@tidehand/remote-protocol';
import { translateForMain } from '@tidehand/i18n/main';
import type { Item } from '../../shared/host';
import { buildAttentionPresentation } from '../runtime/attention-presenter';
import {
  canAccessGroupSession,
  canAccessSession,
  canWriteSession,
  createRemoteAclEnforcer,
  createRemoteAclStore,
  filterAuthorizedGroupMembers,
  getBotGrantMode,
  getFlowGrantMode,
  getGroupGrantMode,
  isBotReadable,
  isBotWritable,
  isGroupReadable,
  isOwnerPolicy,
  OWNER_PRINCIPAL_ID,
} from '../remote/acl';
import { createRemoteEventBus } from '../remote/event-bus';
import { openWorkspace } from '../storage/sqlite';
import { createUnifiedInbox } from './inbox';
import type { BrowserTakeoverSnapshot, CuaPermissionSnapshot, PendingPairingSnapshot } from './inbox-types';

function makeTempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-inbox-test-'));
  const store = openWorkspace(dir);
  return {
    store,
    cleanup() {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('Unified Inbox aggregates sources, enforces D3-A actionable counts, deduplicates browser locks, and isolates failing providers', () => {
  const { store, cleanup } = makeTempStore();
  try {
    const now = 1_750_000_000_000;
    store.put('bots', { id: 'bot-a', name: 'Coder', archived: false, updatedAt: now });
    store.put('flows', { id: 'flow-a', name: 'Nightly', archived: false, updatedAt: now });
    store.put('bot_sessions', {
      id: 'sess-a',
      botId: 'bot-a',
      title: 'Refactor',
      purpose: 'chat',
      archived: false,
      lastAssistantMessageAt: now - 10_000,
      lastReadAt: now - 60_000,
      updatedAt: now - 10_000,
    });
    store.put('messages', {
      id: 'msg-1',
      botId: 'bot-a',
      sessionId: 'sess-a',
      role: 'assistant',
      text: 'All checks passed.',
      createdAt: now - 10_000,
    });

    // 1. Attention approval + interactive browser handoff on profile 'work'
    store.put('runs', {
      id: 'run-att',
      status: 'waiting_approval',
      createdAt: now - 50_000,
      text: '',
      lastSeq: 1,
      request: { executor: { kind: 'bot', id: 'bot-a' }, target: { sessionId: 'sess-a' }, trigger: 'user_message' },
    });
    store.put('attention_requests', {
      id: 'att-1',
      version: 1,
      runId: 'run-att',
      kind: 'approval',
      status: 'pending',
      details: { type: 'browser_handoff', profileKey: 'work', summary: 'Sign in required' },
      createdAt: now - 40_000,
      expiresAt: now + 3_600_000,
    });

    // 2. Failed flow run with browser auth wall
    store.put('runs', {
      id: 'run-flow-fail',
      status: 'failed',
      createdAt: now - 20_000,
      endedAt: now - 15_000,
      text: '',
      lastSeq: 1,
      error: 'LOGIN_WALL',
      result: { browserAuthRequired: { profileKey: 'work', profileName: 'Work', domain: 'github.com' } },
      request: { executor: { kind: 'flow', id: 'flow-a' }, target: {}, trigger: 'schedule' },
    });

    // 3. Model connection: one persistent auth error, one transient 429 (must be suppressed)
    store.put('model_connections', {
      id: 'conn-bad',
      name: 'OpenAI',
      provider: 'openai',
      enabled: true,
      authStatus: { status: 'failed', code: 'INVALID_API_KEY', detail: 'API key missing' },
      updatedAt: now - 120_000,
    });
    store.put('model_connections', {
      id: 'conn-429',
      name: 'RateLimited',
      provider: 'anthropic',
      enabled: true,
      error: 'HTTP 429 rate_limit exceeded',
      updatedAt: now - 5_000,
    });

    // 4. IM channels: one sustained offline (>30s), one brief offline (<30s, suppressed by hysteresis)
    store.put('channels', {
      id: 'ch-down',
      name: 'Feishu',
      platform: 'feishu',
      enabled: true,
      status: 'error',
      errorCode: 'AUTH_EXPIRED',
      updatedAt: now - 60_000,
    });
    store.put('channels', {
      id: 'ch-flap',
      name: 'Telegram',
      platform: 'telegram',
      enabled: true,
      status: 'offline',
      updatedAt: now - 5_000,
    });

    // 5. Pending memory candidate
    store.put('memory_candidates', {
      id: 'cand-1',
      version: 1,
      botId: 'bot-a',
      text: 'Prefer pnpm over npm',
      status: 'pending',
      createdAt: now - 30_000,
    });

    const takeovers: BrowserTakeoverSnapshot[] = [
      // Same profileKey 'work' as pending attention_requests -> must deduplicate!
      { profileKey: 'work', profileName: 'Work', by: 'user', updatedAt: now - 10_000 },
      { profileKey: 'personal', profileName: 'Personal', by: 'user', updatedAt: now - 8_000 },
    ];
    const cua: CuaPermissionSnapshot = { enabled: true, screenRecording: 'denied', accessibility: 'granted' };
    const pairings: PendingPairingSnapshot[] = [
      {
        requestId: 'pair-1',
        source: 'lan',
        deviceId: 'dev-1',
        deviceName: 'iPhone',
        platform: 'ios',
        verifyCode: '123456',
        expiresAt: now + 120_000,
      },
    ];

    const inbox = createUnifiedInbox({
      store,
      now: () => now,
      adapters: {
        getBrowserTakeovers: () => takeovers,
        getCuaPermissions: () => cua,
        getPendingPairings: () => pairings,
      },
    });

    // Register a broken custom source to verify isolation
    inbox.registerSource({
      name: 'broken_plugin',
      collect() {
        throw new Error('boom');
      },
    });

    const snap = inbox.collectSnapshot();
    assert.deepEqual(snap.degradedSources, ['broken_plugin']);

    const ids = snap.items.map((i) => i.id);
    assert.ok(ids.includes('browser_handoff:att-1'));
    assert.ok(!ids.includes('browser_handoff:lock:work'), 'manual takeover on same profileKey should deduplicate');
    assert.ok(ids.includes('browser_handoff:lock:personal'));
    assert.ok(ids.includes('remote_pairing:pair-1'));
    assert.ok(ids.includes('failed_flow_run:flow-a'));
    assert.ok(ids.includes('model_auth_issue:conn-bad'));
    assert.ok(!ids.includes('model_auth_issue:conn-429'), 'transient 429 must be suppressed');
    assert.ok(ids.includes('channel_error:ch-down'));
    assert.ok(!ids.includes('channel_error:ch-flap'), 'channel offline <30s must be suppressed by hysteresis');
    assert.ok(ids.includes('cua_permission_missing:macos_tcc'));
    assert.ok(ids.includes('memory_candidate:cand-1'));

    // Verify D3-A count formula: actionable = decide + fix (excludes suggest)
    assert.equal(snap.counts.decide, 3);
    assert.equal(snap.counts.fix, 4);
    assert.equal(snap.counts.suggest, 1);
    assert.equal(snap.counts.actionable, 7);
    assert.equal(snap.counts.totalPending, 8);
    assert.equal(snap.counts.unread, 1);

    // Verify group ordering: decide -> fix -> suggest, with soon-expiring pairing (<10m) before older 1h-expiry approval
    assert.equal(snap.items[0]?.id, 'remote_pairing:pair-1');
    assert.equal(snap.items[snap.items.length - 1]?.group, 'suggest');
  } finally {
    cleanup();
  }
});

test('Unified Inbox enforces D2-A batch safety, retry cap (5), fingerprinted dismissal resurfacing, and 5s undo', async () => {
  const { store, cleanup } = makeTempStore();
  try {
    let now = 1_750_000_000_000;
    store.put('bots', { id: 'bot-1', name: 'Helper', archived: false, updatedAt: now });

    // Create 6 failed chat sessions to verify MAX_BATCH_RETRY_RUNS = 5 cap
    for (let i = 1; i <= 6; i += 1) {
      store.put('bot_sessions', {
        id: `s-${i}`,
        botId: 'bot-1',
        title: `Topic ${i}`,
        purpose: 'chat',
        archived: false,
        lastAssistantMessageAt: now - i * 1000,
        lastReadAt: now - 100_000,
        updatedAt: now - i * 1000,
      });
      store.put('runs', {
        id: `run-fail-${i}`,
        status: 'failed',
        createdAt: now - i * 1000,
        endedAt: now - i * 1000,
        text: '',
        lastSeq: 1,
        error: 'NETWORK_ERROR',
        request: { executor: { kind: 'bot', id: 'bot-1' }, target: { sessionId: `s-${i}` }, trigger: 'bot_message' },
      });
    }

    // Create 1 pending approval (decide) -> MUST reject batch actions!
    store.put('attention_requests', {
      id: 'att-lock',
      version: 1,
      runId: 'run-fail-1',
      kind: 'approval',
      status: 'pending',
      details: { toolName: 'run_shell', summary: 'rm -rf /tmp/x' },
      createdAt: now - 500,
    });

    const retriedRuns: string[] = [];
    const inbox = createUnifiedInbox({
      store,
      now: () => now,
      adapters: {
        invokeAction: async (action, input) => {
          if (action === 'conversations.retry') {
            retriedRuns.push(String(input.runId));
            return { runId: `retry-${input.runId}` };
          }
          return { ok: true };
        },
      },
    });

    // 1. Strict D2-A: trying to batch-dismiss or batch-retry a decide approval MUST fail with BATCH_ACTION_FORBIDDEN
    const forbiddenRes = (await inbox.handlers['inbox.batchAction']!({
      action: 'dismiss',
      targets: [{ itemId: 'attention_approval:att-lock' }],
    })) as InboxBatchActionResponse;
    assert.equal(forbiddenRes.appliedCount, 0);
    assert.equal(forbiddenRes.failedCount, 1);
    assert.equal(forbiddenRes.results[0]?.errorCode, 'BATCH_ACTION_FORBIDDEN');

    // 2. Batch retry cap (MAX_BATCH_RETRY_RUNS = 5)
    const retryRes = (await inbox.handlers['inbox.batchAction']!({
      action: 'retry_run',
      targets: [1, 2, 3, 4, 5, 6].map((i) => ({ itemId: `failed_bot_turn:s-${i}` })),
    })) as InboxBatchActionResponse;
    assert.equal(retryRes.appliedCount, MAX_BATCH_RETRY_RUNS);
    assert.equal(retriedRuns.length, MAX_BATCH_RETRY_RUNS);
    assert.equal(retryRes.results[5]?.errorCode, 'BATCH_CONCURRENCY_CAPPED');

    // 3. Dismiss a failed turn, verify hidden, then undo via undoToken
    const dismissRes = (await inbox.handlers['inbox.dismiss']!({
      itemIds: ['failed_bot_turn:s-1'],
    })) as InboxDismissResponse;
    assert.deepEqual(dismissRes.dismissedIds, ['failed_bot_turn:s-1']);
    assert.ok(dismissRes.undoToken);
    assert.ok(!inbox.collectSnapshot().items.some((i) => i.id === 'failed_bot_turn:s-1'));

    const undoDismiss = (await inbox.handlers['inbox.undo']!({
      undoToken: dismissRes.undoToken,
    })) as InboxUndoResponse;
    assert.equal(undoDismiss.restoredCount, 1);
    assert.ok(inbox.collectSnapshot().items.some((i) => i.id === 'failed_bot_turn:s-1'));

    // 4. Dismiss again, then record a NEW failure on s-1 -> fingerprint changed -> auto-resurfaces!
    await inbox.handlers['inbox.dismiss']!({ itemIds: ['failed_bot_turn:s-1'] });
    assert.ok(!inbox.collectSnapshot().items.some((i) => i.id === 'failed_bot_turn:s-1'));
    now += 10_000;
    store.put('runs', {
      id: 'run-fail-1-new',
      status: 'failed',
      createdAt: now,
      endedAt: now,
      text: '',
      lastSeq: 1,
      error: 'SECOND_FAILURE',
      request: { executor: { kind: 'bot', id: 'bot-1' }, target: { sessionId: 's-1' }, trigger: 'user_message' },
    });
    assert.ok(
      inbox.collectSnapshot().items.some((i) => i.id === 'failed_bot_turn:s-1'),
      'recurring failure with new runId must auto-resurface',
    );

    // 5. Mark all unread read + undo restores exact prior unread state
    const beforeUnread = inbox.collectSnapshot().counts.unread;
    assert.equal(beforeUnread, 6);
    const readRes = (await inbox.handlers['inbox.markAllRead']!({ scope: 'all' })) as InboxMarkAllReadResponse;
    assert.equal(readRes.markedCount, 6);
    assert.equal(inbox.collectSnapshot().counts.unread, 0);
    assert.ok(readRes.undoToken);

    const undoRead = (await inbox.handlers['inbox.undo']!({
      undoToken: readRes.undoToken,
    })) as InboxUndoResponse;
    assert.equal(undoRead.restoredCount, 6);
    assert.equal(inbox.collectSnapshot().counts.unread, 6);
  } finally {
    cleanup();
  }
});

test('Unified Inbox restart-safe diffing & ACL Tier-D host_local_only stripping + legacy fallback', () => {
  const { store, cleanup } = makeTempStore();
  try {
    const now = 1_750_000_000_000;
    store.put('bots', { id: 'bot-allowed', name: 'PublicBot', archived: false, updatedAt: now });
    store.put('bots', { id: 'bot-private', name: 'PrivateBot', archived: false, updatedAt: now });
    store.put('model_connections', {
      id: 'conn-1',
      name: 'OpenAI',
      provider: 'openai',
      enabled: true,
      disconnected: true,
      updatedAt: now - 10_000,
    });
    store.put('memory_candidates', {
      id: 'cand-pub',
      version: 1,
      botId: 'bot-allowed',
      text: 'Remember style',
      status: 'pending',
      createdAt: now - 5_000,
    });
    store.put('bot_sessions', {
      id: 'sess-priv',
      botId: 'bot-private',
      title: 'Secret',
      purpose: 'chat',
      archived: false,
      updatedAt: now,
    });
    store.put('runs', {
      id: 'run-priv-fail',
      status: 'failed',
      createdAt: now - 1_000,
      endedAt: now - 1_000,
      text: '',
      lastSeq: 1,
      error: 'FAIL',
      request: {
        executor: { kind: 'bot', id: 'bot-private' },
        target: { sessionId: 'sess-priv' },
        trigger: 'user_message',
      },
    });

    const inbox = createUnifiedInbox({
      store,
      now: () => now,
      adapters: {
        getPendingPairings: () => [
          {
            requestId: 'pair-local',
            source: 'lan',
            deviceId: 'dev-x',
            deviceName: 'iPad',
            platform: 'ios',
            verifyCode: '654321',
            expiresAt: now + 60_000,
          },
        ],
      },
    });

    // Restart-safe baseline: first notifyChanged fires zero events
    const added: string[] = [];
    inbox.subscribe({ onItemAdded: (item) => added.push(item.id) });
    inbox.notifyChanged();
    assert.equal(added.length, 0);

    // Adding a new candidate fires onItemAdded once
    store.put('memory_candidates', {
      id: 'cand-new',
      version: 1,
      botId: 'bot-allowed',
      text: 'New suggestion',
      status: 'pending',
      createdAt: now,
    });
    inbox.notifyChanged();
    assert.deepEqual(added, ['memory_candidate:cand-new']);

    // ACL filtering for Owner remote vs Family principal
    const aclStore = createRemoteAclStore(store, () => now);
    const enforcer = createRemoteAclEnforcer({ store, aclStore });
    const fullSnapshot = inbox.collectSnapshot();

    const ownerPolicy = aclStore.resolvePolicy('owner');
    const ownerRemote = enforcer.filterRpcResult(
      ownerPolicy,
      'inbox.snapshot',
      {},
      fullSnapshot,
    ) as UnifiedInboxSnapshot;
    assert.ok(
      !ownerRemote.items.some((i) => i.id === 'remote_pairing:pair-local'),
      'host_local_only pairing must NEVER leave host even for Owner remote',
    );
    assert.ok(
      ownerRemote.items.some((i) => i.id === 'model_auth_issue:conn-1'),
      'Owner remote should still see read_only_remote model alerts',
    );

    const family = aclStore.savePrincipal({
      displayName: 'Family',
      preset: 'family',
      bots: { defaultMode: 'none', grants: { 'bot-allowed': 'chat_isolated' } },
      flows: { defaultMode: 'none', grants: {} },
    });
    const familyRemote = enforcer.filterRpcResult(family, 'inbox.snapshot', {}, fullSnapshot) as UnifiedInboxSnapshot;
    assert.ok(!familyRemote.items.some((i) => i.entity.kind === 'system'), 'non-owner must not see system alerts');
    assert.ok(!familyRemote.items.some((i) => i.entity.id === 'bot-private'), 'non-owner must not see private bots');
    assert.ok(
      !familyRemote.items.some((i) => i.kind === 'memory_candidate'),
      'non-owner must not see memory candidates',
    );

    // Legacy fallback projection sanity check
    const legacy = buildLegacyInboxSnapshot({
      attentions: [
        {
          id: 'att-legacy',
          version: 1,
          runId: 'r-1',
          kind: 'approval',
          status: 'pending',
          details: { botId: 'bot-allowed', summary: 'Run ls' },
          createdAt: now - 1000,
        },
      ],
      botNames: new Map([['bot-allowed', 'PublicBot']]),
      nowMs: now,
    });
    assert.equal(legacy.counts.decide, 1);
    assert.equal(legacy.counts.actionable, 1);
    assert.equal(legacy.items[0]?.entity.name, 'PublicBot');
  } finally {
    cleanup();
  }
});

test('Unified Inbox enforces M18 session-level ACL isolation, non-owner batch denial, and privacy-safe EventBus signals', async () => {
  const { store, cleanup } = makeTempStore();
  try {
    const now = 1_750_000_000_000;
    const aclStore = createRemoteAclStore(store);
    const enforcer = createRemoteAclEnforcer({ store, aclStore });

    // Shared BOT with an owner-private session + an isolated guest session
    store.put('bots', { id: 'bot-shared', version: 1, name: 'SharedBot', role: 'shared' });
    store.put('bot_sessions', {
      id: 'sess-owner-priv',
      version: 1,
      botId: 'bot-shared',
      purpose: 'chat',
      title: 'Owner Payroll Secret',
      ownerPrincipalId: OWNER_PRINCIPAL_ID,
      visibility: 'private',
      lastAssistantMessageAt: now - 10_000,
      lastReadAt: now - 60_000,
      updatedAt: now - 10_000,
    });
    store.put('messages', {
      id: 'm-priv-1',
      version: 1,
      botId: 'bot-shared',
      sessionId: 'sess-owner-priv',
      role: 'assistant',
      text: 'Confidential $500,000 bonus table',
      createdAt: now - 10_000,
    });
    store.put('runs', {
      id: 'run-priv-fail',
      version: 1,
      status: 'failed',
      error: 'SECRET_PRIVATE_ERROR_DETAIL',
      createdAt: now - 8_000,
      endedAt: now - 7_000,
      request: {
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-shared' },
        target: { sessionId: 'sess-owner-priv' },
        input: {},
      },
      steps: [],
    });
    store.put('memory_candidates', {
      id: 'mc-owner-secret',
      version: 1,
      botId: 'bot-shared',
      status: 'pending',
      text: 'Owner secret preference',
      createdAt: now - 5_000,
    });

    const family = aclStore.savePrincipal({
      displayName: 'Family Member',
      preset: 'family',
      bots: { defaultMode: 'none', grants: { 'bot-shared': 'chat_isolated' } },
      flows: { defaultMode: 'none', grants: {} },
    });
    const guest = aclStore.savePrincipal({
      displayName: 'Zero Guest',
      preset: 'custom',
      bots: { defaultMode: 'none', grants: {} },
      flows: { defaultMode: 'none', grants: {} },
    });

    const invoked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const inbox = createUnifiedInbox({
      store,
      now: () => now,
      adapters: {
        invokeAction(action, input) {
          invoked.push({ action, input });
          return { ok: true };
        },
        authorize: {
          canReadItem(principalId, item) {
            if (principalId === OWNER_PRINCIPAL_ID) return true;
            const policy = aclStore.resolvePolicy(principalId);
            if (isOwnerPolicy(policy)) return true;
            if (item.availability === 'host_local_only' || item.kind === 'memory_candidate') return false;
            if (item.entity.kind === 'system') return false;
            if (item.entity.kind === 'bot') {
              const mode = getBotGrantMode(policy, item.entity.id);
              if (!isBotReadable(mode)) return false;
              if (item.entity.sessionId) {
                const sess = store.get<{ id: string; ownerPrincipalId?: string; visibility?: 'private' | 'shared' }>(
                  'bot_sessions',
                  item.entity.sessionId,
                );
                return Boolean(sess && canAccessSession(policy, mode, sess));
              }
              return true;
            }
            if (item.entity.kind === 'flow') return getFlowGrantMode(policy, item.entity.id) !== 'none';
            if (item.entity.kind === 'group') {
              const mode = getGroupGrantMode(policy, item.entity.id);
              if (!isGroupReadable(mode)) return false;
              const gc = store.get<{ id: string; memberBotIds?: string[] }>('group_chats', item.entity.id);
              if (gc && filterAuthorizedGroupMembers(policy, gc.memberBotIds ?? [], false).length === 0) return false;
              if (item.entity.sessionId) {
                const sess = store.get<{ id: string; ownerPrincipalId?: string; visibility?: 'private' | 'shared' }>(
                  'group_sessions',
                  item.entity.sessionId,
                );
                return Boolean(sess && canAccessGroupSession(policy, mode, sess));
              }
              return true;
            }
            return false;
          },
          canActOnItem(principalId, action, item) {
            if (principalId === OWNER_PRINCIPAL_ID) return true;
            const policy = aclStore.resolvePolicy(principalId);
            if (isOwnerPolicy(policy)) return true;
            if (!this.canReadItem(principalId, item)) return false;
            if (action === 'apply_memory' || action === 'reject_memory') return false;
            if (action === 'dismiss') return true;
            if (action === 'retry_run' && item.kind === 'failed_bot_turn') {
              const mode = getBotGrantMode(policy, item.entity.id);
              if (!isBotWritable(mode)) return false;
              const sess = item.entity.sessionId
                ? store.get<{ id: string; ownerPrincipalId?: string; visibility?: 'private' | 'shared' }>(
                    'bot_sessions',
                    item.entity.sessionId,
                  )
                : undefined;
              return Boolean(sess && canWriteSession(policy, mode, sess));
            }
            return false;
          },
          canAccessUnreadSession(principalId, entityKind, entityId, sessionId) {
            if (principalId === OWNER_PRINCIPAL_ID) return true;
            const policy = aclStore.resolvePolicy(principalId);
            if (isOwnerPolicy(policy)) return true;
            if (entityKind === 'bot') {
              const mode = getBotGrantMode(policy, entityId);
              if (!isBotReadable(mode)) return false;
              const sess = store.get<{ id: string; ownerPrincipalId?: string; visibility?: 'private' | 'shared' }>(
                'bot_sessions',
                sessionId,
              );
              return Boolean(sess && canAccessSession(policy, mode, sess));
            }
            return false;
          },
        },
      },
    });

    // 1) chat_isolated member MUST NOT see owner's private session failed turn or unread preview in inbox.snapshot
    const rawSnap = inbox.collectSnapshot({ principalId: family.id, includeResolved: true });
    const filteredForFamily = enforcer.filterRpcResult(family, 'inbox.snapshot', {}, rawSnap) as UnifiedInboxSnapshot;
    assert.equal(
      filteredForFamily.items.some((i) => i.entity.sessionId === 'sess-owner-priv'),
      false,
      'chat_isolated member must not see owner private session failure',
    );
    assert.equal(
      filteredForFamily.unreadConversations.some((u) => u.sessionId === 'sess-owner-priv'),
      false,
      'chat_isolated member must not see owner private session unread preview',
    );

    // 2) Zero-grant guest RPC gate + domain authorize MUST block apply_memory, retry_run, mark_read, markAllRead
    const rpcDecision = enforcer.authorizeRpc(guest, 'inbox.batchAction', {
      action: 'apply_memory',
      targets: [{ itemId: 'memory_candidate:mc-owner-secret' }],
    });
    assert.equal(rpcDecision.allowed, false, 'ACL gate must deny non-owner apply_memory');

    const batchMem = (await inbox.handlers['inbox.batchAction']!({
      action: 'apply_memory',
      targets: [{ itemId: 'memory_candidate:mc-owner-secret' }],
      origin: { principalId: guest.id },
    })) as InboxBatchActionResponse;
    assert.equal(batchMem.appliedCount, 0);
    assert.equal(batchMem.results[0]?.errorCode, 'ACL_FORBIDDEN');
    assert.equal(invoked.length, 0);

    const batchRetry = (await inbox.handlers['inbox.batchAction']!({
      action: 'retry_run',
      targets: [{ itemId: 'failed_bot_turn:sess-owner-priv' }],
      origin: { principalId: family.id },
    })) as InboxBatchActionResponse;
    assert.equal(batchRetry.appliedCount, 0);
    assert.equal(batchRetry.results[0]?.errorCode, 'ACL_FORBIDDEN');

    const markAllGuest = inbox.handlers['inbox.markAllRead']!({
      scope: 'all',
      origin: { principalId: family.id },
    }) as InboxMarkAllReadResponse;
    assert.equal(markAllGuest.markedCount, 0, 'non-owner markAllRead must not mark owner private session read');

    // 3) EventBus privacy & timer cleanup on disconnect
    const bus = createRemoteEventBus({ store, aclStore });
    const receivedFrames: Array<Record<string, unknown>> = [];
    const sink = (frame: unknown) => {
      receivedFrames.push(frame as Record<string, unknown>);
    };
    bus.registerSink('guest-dev-1', sink, 'relay', new Set(['unified-inbox-v1']));
    bus.subscribe('guest-dev-1', sink, ['attention:inbox']);

    bus.emitInboxChanged({
      revision: 9,
      counts: { decide: 3, fix: 2, suggest: 1, actionable: 5, totalPending: 6, unread: 4 },
      changedIds: ['remote_pairing:req-secret-123', 'failed_bot_turn:sess-owner-priv'],
      removedIds: [],
    });
    await new Promise((r) => setTimeout(r, 220));
    assert.equal(receivedFrames.length, 1);
    const payload = receivedFrames[0]?.payload as Record<string, unknown>;
    assert.equal(payload.revision, 9);
    assert.equal('counts' in payload, false, 'inbox.changed must not broadcast owner counts');
    assert.equal('changedIds' in payload, false, 'inbox.changed must not broadcast private/host_local_only IDs');

    // Disconnect while timer is pending must cancel timer cleanly
    const countBeforeDisconnect = receivedFrames.length;
    bus.emitInboxChanged({ revision: 10, counts: {}, changedIds: ['x'], removedIds: [] });
    bus.disconnectDevice('guest-dev-1');
    await new Promise((r) => setTimeout(r, 220));
    assert.equal(
      receivedFrames.length,
      countBeforeDisconnect,
      'disconnectDevice must cancel pending inboxCoalesce timer',
    );
    bus.close();
  } finally {
    cleanup();
  }
});

test('Unified Inbox matches real host schemas, action contracts, degradation receipt safety, and single revision bump', async () => {
  const { store, cleanup } = makeTempStore();
  try {
    const now = 1_750_000_000_000;
    store.put('bots', { id: 'b1', version: 1, name: 'Alpha', role: 'r' });
    store.put('flows', { id: 'f1', version: 1, name: 'InvoiceFlow', goal: 'g' });
    store.put('group_chats', { id: 'g1', version: 1, name: 'TeamGroup', memberBotIds: ['b1'] });
    store.put('bot_sessions', {
      id: 's-chat',
      version: 1,
      botId: 'b1',
      purpose: 'chat',
      title: 'Chat',
      updatedAt: now,
    });
    store.put('bot_sessions', {
      id: 's-sched',
      version: 1,
      botId: 'b1',
      purpose: 'chat',
      title: 'Scheduled',
      updatedAt: now,
    });
    store.put('bot_sessions', {
      id: 's-switch',
      version: 1,
      botId: 'b1',
      purpose: 'chat',
      title: 'SwitchChat',
      updatedAt: now,
    });
    store.put('bot_sessions', {
      id: 's-verify',
      version: 1,
      botId: 'b1',
      purpose: 'chat',
      title: 'VerifyChat',
      updatedAt: now,
    });

    // Real Connection schema: string `authStatus: 'failed'`
    store.put('model_connections', {
      id: 'conn-real',
      version: 1,
      name: 'OpenAI Real',
      provider: 'openai',
      enabled: true,
      authStatus: 'failed',
      updatedAt: now - 5_000,
    });

    // Real GroupMessage schema: `sender: { kind: 'bot' }` + `hiddenNoReply`
    store.put('group_sessions', {
      id: 'gs-1',
      version: 1,
      groupChatId: 'g1',
      title: 'Daily Standup',
      lastBotMessageAt: now - 1_000,
      lastReadAt: now - 60_000,
      updatedAt: now - 1_000,
    });
    store.put('group_messages', {
      id: 'gm-1',
      version: 1,
      groupChatId: 'g1',
      groupSessionId: 'gs-1',
      sender: { kind: 'bot', botId: 'b1' },
      text: 'Visible standup update',
      createdAt: now - 2_000,
    });
    store.put('group_messages', {
      id: 'gm-hidden',
      version: 1,
      groupChatId: 'g1',
      groupSessionId: 'gs-1',
      sender: { kind: 'bot', botId: 'b1' },
      hiddenNoReply: true,
      text: 'NO_REPLY',
      createdAt: now - 1_000,
    });

    // Scheduled trigger failure (NOT retryable via conversations.retry) vs user bot_message failure (retryable)
    store.put('runs', {
      id: 'run-sched-fail',
      version: 1,
      status: 'failed',
      error: 'Cron failed',
      createdAt: now - 3_000,
      endedAt: now - 2_500,
      request: {
        trigger: 'schedule',
        executor: { kind: 'bot', id: 'b1' },
        target: { sessionId: 's-sched' },
        input: {},
      },
      steps: [],
    });
    store.put('runs', {
      id: 'run-chat-fail',
      version: 1,
      status: 'failed',
      error: 'Stream dropped',
      createdAt: now - 3_000,
      endedAt: now - 2_500,
      request: {
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'b1' },
        target: { sessionId: 's-chat' },
        input: {},
      },
      steps: [],
    });
    store.put('runs', {
      id: 'run-flow-fail',
      version: 1,
      status: 'failed',
      error: 'Flow failed',
      createdAt: now - 3_000,
      endedAt: now - 2_500,
      request: {
        trigger: 'manual',
        executor: { kind: 'flow', id: 'f1' },
        target: {},
        input: { month: '2026-12' },
      },
      steps: [],
    });

    // Switch offer: active vs needsVerification (must be excluded)
    store.put('runs', {
      id: 'run-switch-ok',
      version: 1,
      status: 'failed',
      error: '429 primary',
      createdAt: now - 2_000,
      endedAt: now - 1_500,
      switchOffer: {
        routeId: 'rt-1',
        routeName: 'Default Route',
        reason: 'Primary rate limited',
        candidate: {
          modelId: 'gpt-fallback',
          modelName: 'GPT Fallback',
          connectionId: 'conn-2',
          connectionName: 'Backup',
          selection: { mode: 'model', connectionId: 'conn-2', modelId: 'gpt-fallback' },
        },
      },
      request: {
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'b1' },
        target: { sessionId: 's-switch' },
        input: {},
      },
      steps: [],
    });
    store.put('runs', {
      id: 'run-switch-verify',
      version: 1,
      status: 'failed',
      needsVerification: true,
      error: 'Ambiguous write',
      createdAt: now - 2_000,
      endedAt: now - 1_500,
      switchOffer: {
        routeId: 'rt-1',
        routeName: 'Default Route',
        reason: 'Needs verification',
        candidate: {
          modelId: 'gpt-fallback',
          modelName: 'GPT Fallback',
          connectionId: 'conn-2',
          connectionName: 'Backup',
          selection: { mode: 'model', connectionId: 'conn-2', modelId: 'gpt-fallback' },
        },
      },
      request: {
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'b1' },
        target: { sessionId: 's-verify' },
        input: {},
      },
      steps: [],
    });

    const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
    const inbox = createUnifiedInbox({
      store,
      now: () => now,
      adapters: {
        invokeAction(action, input) {
          calls.push({ action, input });
          return { runId: 'new-run-1' };
        },
      },
    });

    // Prime baseline
    inbox.notifyChanged();
    const snap = inbox.collectSnapshot({ includeResolved: true });

    // Real string authStatus: 'failed' surfaced
    assert.ok(snap.items.some((i) => i.id === 'model_auth_issue:conn-real'));

    // Real GroupMessage preview surfaced & hiddenNoReply skipped
    const groupUnread = snap.unreadConversations.find((u) => u.sessionId === 'gs-1');
    assert.equal(groupUnread?.preview, 'Visible standup update');

    // Trigger-aware retryability
    const schedFail = snap.items.find((i) => i.id === 'failed_bot_turn:s-sched');
    const chatFail = snap.items.find((i) => i.id === 'failed_bot_turn:s-chat');
    assert.deepEqual(schedFail?.batchActions, ['dismiss']);
    assert.deepEqual(chatFail?.batchActions, ['dismiss', 'retry_run']);

    // Switch offer: needsVerification excluded, active switch_offer works for accept & decline
    assert.equal(
      snap.items.some((i) => i.id === 'switch_offer:run-switch-verify'),
      false,
    );
    assert.equal(
      snap.items.some((i) => i.id === 'switch_offer:run-switch-ok'),
      true,
    );

    await inbox.handlers['runs.respondSwitchOffer']!({ runId: 'run-switch-ok', accept: true });
    assert.equal(calls[0]?.action, 'conversations.retry');
    assert.deepEqual(calls[0]?.input.modelOverride, {
      mode: 'model',
      connectionId: 'conn-2',
      modelId: 'gpt-fallback',
    });

    const declineRes = (await inbox.handlers['runs.respondSwitchOffer']!({
      runId: 'run-switch-ok',
      accept: false,
    })) as InboxDismissResponse;
    assert.deepEqual(declineRes.dismissedIds, ['switch_offer:run-switch-ok']);

    // Flow rerun forwards reuseInput: true
    await inbox.handlers['inbox.batchAction']!({
      action: 'retry_run',
      targets: [{ itemId: 'failed_flow_run:f1' }],
    });
    const flowCall = calls.find((c) => c.action === 'flows.rerun');
    assert.equal(flowCall?.input.reuseInput, true, 'flows.rerun must forward reuseInput: true');

    // Single revision increment across inbox.dismiss + notifyChanged()
    const revBefore = inbox.collectSnapshot().revision;
    inbox.handlers['inbox.dismiss']!({ itemIds: ['failed_bot_turn:s-chat'] });
    const revAfterDismiss = inbox.collectSnapshot().revision;
    inbox.notifyChanged();
    const revAfterNotify = inbox.collectSnapshot().revision;
    assert.equal(revAfterDismiss, revBefore + 1);
    assert.equal(revAfterNotify, revAfterDismiss, 'notifyChanged must not double-increment revision');

    // Transient provider failure MUST NOT prune inbox_triage receipts for that kind
    let shouldFail = true;
    const unregisterBroken = inbox.registerSource({
      name: 'transient_test_fault',
      collect() {
        if (shouldFail) throw new Error('Simulated transient SQLite busy');
        return [];
      },
    });
    const degradedSnap = inbox.collectSnapshot();
    assert.ok(degradedSnap.degradedSources?.includes('transient_test_fault'));
    shouldFail = false;
    unregisterBroken();
    const recoveredSnap = inbox.collectSnapshot();
    assert.equal(
      recoveredSnap.items.some((i) => i.id === 'failed_bot_turn:s-chat'),
      false,
      'dismissed item must NOT resurrect after transient provider degradation',
    );
  } finally {
    cleanup();
  }
});

test('AC-UX-9: Unified Inbox localizes pending and resolved attention titles to host locale, clips titleTarget, and supports legacy fallbacks', () => {
  const { store, cleanup } = makeTempStore();
  try {
    const now = Date.now();
    store.put('settings', { id: 'desktop', language: 'zh-CN' });
    store.put('bots', { id: 'bot-default', name: '默认助手', archived: false, updatedAt: now });
    store.put('runs', {
      id: 'run-handoff',
      status: 'succeeded',
      request: {
        executor: { kind: 'bot', id: 'bot-default' },
        target: { sessionId: 'sess-main' },
      },
      createdAt: now - 2_000,
    });

    const fallbackPres = buildAttentionPresentation(
      {
        type: 'model_handoff',
        riskLevel: 'low',
        handoffReason: 'fallback',
        from: 'conn-ds',
        fromName: 'DeepSeek',
        destination: { name: 'MiniMax (CN)', modelId: 'MiniMax-M3.1-Flash' },
        data: { messages: 2, categories: ['bot_identity', 'current_input'] },
      },
      'approval',
      { executor: { kind: 'bot', id: 'bot-default' } },
    );
    const providerPres = buildAttentionPresentation(
      {
        type: 'model_handoff',
        riskLevel: 'low',
        handoffReason: 'provider_change',
        from: 'conn-ds',
        fromName: 'DeepSeek',
        destination: { name: 'MiniMax (CN)', modelId: `MiniMax-${'x'.repeat(160)}` },
        data: { messages: 2, categories: ['bot_identity', 'current_input'] },
      },
      'approval',
      { executor: { kind: 'bot', id: 'bot-default' } },
    );

    store.put('attention_requests', {
      id: 'att-pending-switch',
      version: 1,
      runId: 'run-handoff',
      kind: 'approval',
      status: 'pending',
      details: {
        type: 'model_handoff',
        presentation: providerPres.presentation,
      },
      createdAt: now - 1_000,
      expiresAt: now + 60_000,
    });
    store.put('attention_requests', {
      id: 'att-resolved-fallback',
      version: 2,
      runId: 'run-handoff',
      kind: 'approval',
      status: 'approved',
      details: {
        type: 'model_handoff',
        presentation: fallbackPres.presentation,
      },
      createdAt: now - 5_000,
    });
    store.put('attention_requests', {
      id: 'att-legacy-bare',
      version: 1,
      runId: 'run-handoff',
      kind: 'approval',
      status: 'approved',
      details: {},
      createdAt: now - 6_000,
    });

    const inbox = createUnifiedInbox({ store, now: () => now });
    const snap = inbox.collectSnapshot();

    const pendingItem = snap.items.find((i) => i.ref === 'att-pending-switch');
    assert.ok(pendingItem);
    assert.ok(pendingItem.title.startsWith('切换模型供应商 · MiniMax (CN) · MiniMax-'));
    assert.equal(pendingItem.titleLocalized?.key, 'attention.intent.modelProviderSwitch');
    assert.ok(pendingItem.titleTarget && pendingItem.titleTarget.length <= 120);

    const resolvedItem = snap.resolved.find((r) => r.ref === 'att-resolved-fallback');
    assert.ok(resolvedItem);
    assert.equal(resolvedItem.title, '切换到备用模型继续 · MiniMax (CN) · MiniMax-M3.1-Flash');
    assert.equal(resolvedItem.titleLocalized?.key, 'attention.intent.modelHandoff');
    assert.equal(resolvedItem.titleTarget, 'MiniMax (CN) · MiniMax-M3.1-Flash');

    const bareLegacyItem = snap.resolved.find((r) => r.ref === 'att-legacy-bare');
    assert.ok(bareLegacyItem);
    assert.equal(bareLegacyItem.title, '确认执行操作');
    assert.equal(bareLegacyItem.titleLocalized?.key, 'attention.intent.genericApproval');

    // Clients with a different active UI locale can dynamically re-localize via formatLocalizedInboxTitle.
    const tEn = translateForMain('en');
    const enTranslate = (k: string, p?: Record<string, string | number>) =>
      (tEn as (key: string, params?: Record<string, string | number>) => string)(k, p);
    assert.equal(
      formatLocalizedInboxTitle(resolvedItem, enTranslate),
      'Switch to fallback model · MiniMax (CN) · MiniMax-M3.1-Flash',
    );
    assert.equal(formatLocalizedInboxTitle(bareLegacyItem, enTranslate), 'Approve action');

    // Legacy host fallback snapshot preserves titleLocalized and clips titleTarget for client re-localization.
    const legacySnap = buildLegacyInboxSnapshot({
      nowMs: now,
      botNames: new Map([['bot-default', '默认助手']]),
      attentions: [
        {
          id: 'att-legacy-snap',
          version: 1,
          runId: 'run-handoff',
          kind: 'approval',
          status: 'approved',
          createdAt: now - 3_000,
          details: {
            botId: 'bot-default',
            presentation: providerPres.presentation,
          },
        },
      ],
    });
    const legacyResolved = legacySnap.resolved.find((r) => r.ref === 'att-legacy-snap');
    assert.ok(legacyResolved);
    assert.equal(legacyResolved.titleLocalized?.key, 'attention.intent.modelProviderSwitch');
    assert.ok(legacyResolved.titleTarget && legacyResolved.titleTarget.length <= 120);
    const tZh = translateForMain('zh-CN');
    const zhTitle = formatLocalizedInboxTitle(legacyResolved, (k, p) =>
      (tZh as (key: string, params?: Record<string, string | number>) => string)(k, p),
    );
    assert.ok(zhTitle.startsWith('切换模型供应商 · MiniMax (CN) · MiniMax-'));
  } finally {
    cleanup();
  }
});

test('pure informational proactive_feedback clears once session is read while proposal-backed items stay', () => {
  const { store, cleanup } = makeTempStore();
  try {
    const now = Date.now();
    store.put('bots', { id: 'b1', version: 1, name: 'WatcherBot', updatedAt: now });
    store.put('bot_sessions', {
      id: 's1',
      version: 1,
      botId: 'b1',
      purpose: 'chat',
      title: 'Main',
      lastAssistantMessageAt: now - 5_000,
      lastReadAt: now - 60_000,
      updatedAt: now - 5_000,
    });
    store.put('messages', {
      id: 'm-pure',
      botId: 'b1',
      sessionId: 's1',
      role: 'assistant',
      text: 'All checks passed.',
      createdAt: now - 10_000,
      uiBlocks: [
        {
          id: 'blk-pure',
          kind: 'proactive_feedback',
          sourceKind: 'heartbeat',
          sourceKey: 'heartbeat:b1',
          sourceLabel: 'Morning check',
          dataSources: [],
          actions: [],
          feedbackState: 'active',
          createdAt: now - 10_000,
        },
      ],
    });
    store.put('messages', {
      id: 'm-prop',
      botId: 'b1',
      sessionId: 's1',
      role: 'assistant',
      text: 'Found an outdated dependency.',
      createdAt: now - 8_000,
      uiBlocks: [
        {
          id: 'blk-prop',
          kind: 'proactive_feedback',
          sourceKind: 'heartbeat',
          sourceKey: 'heartbeat:b1',
          sourceLabel: 'Dependency alert',
          dataSources: [],
          actions: [{ id: 'act-1', label: 'Update now', prompt: 'Update the package' }],
          feedbackState: 'active',
          createdAt: now - 8_000,
        },
      ],
    });

    const inbox = createUnifiedInbox({ store, now: () => now });
    const before = inbox.collectSnapshot();
    assert.ok(before.items.some((i) => i.ref === 'm-pure:blk-pure'));
    assert.ok(before.items.some((i) => i.ref === 'm-prop:blk-prop'));
    assert.equal(before.unreadConversations.length, 1);

    // Advance owner's read cursor past both messages (simulating conversations.markRead).
    const sess = store.get<Item & { lastReadAt?: number; readByPrincipal?: Record<string, number> }>(
      'bot_sessions',
      's1',
    )!;
    store.put('bot_sessions', {
      ...sess,
      lastReadAt: now,
      readByPrincipal: { [OWNER_PRINCIPAL_ID]: now },
    });

    const after = inbox.collectSnapshot();
    // Pure informational reminder clears on read; proposal-backed card remains for explicit user decision.
    assert.equal(
      after.items.some((i) => i.ref === 'm-pure:blk-pure'),
      false,
    );
    assert.equal(
      after.items.some((i) => i.ref === 'm-prop:blk-prop'),
      true,
    );
    assert.equal(after.unreadConversations.length, 0);

    // Archiving the read session must NOT resurrect the cleared pure reminder in Unified Inbox.
    store.put('bot_sessions', {
      ...sess,
      lastReadAt: now,
      readByPrincipal: { [OWNER_PRINCIPAL_ID]: now },
      archived: true,
    });
    const afterArchive = inbox.collectSnapshot();
    assert.equal(
      afterArchive.items.some((i) => i.ref === 'm-pure:blk-pure'),
      false,
    );
    assert.equal(
      afterArchive.items.some((i) => i.ref === 'm-prop:blk-prop'),
      false,
    );
  } finally {
    cleanup();
  }
});

test('notifyChanged emits invalidation on non-owner read cursor advances without leaking owner diff IDs', () => {
  const { store, cleanup } = makeTempStore();
  try {
    const now = Date.now();
    store.put('bots', { id: 'b1', version: 1, name: 'SharedBot', updatedAt: now });
    store.put('bot_sessions', {
      id: 's-shared',
      version: 1,
      botId: 'b1',
      purpose: 'chat',
      title: 'Shared',
      visibility: 'shared',
      lastAssistantMessageAt: now - 2_000,
      lastReadAt: now,
      readByPrincipal: { [OWNER_PRINCIPAL_ID]: now },
      updatedAt: now - 2_000,
    });

    const inbox = createUnifiedInbox({ store, now: () => now });
    const events: Array<{ revision: number; changedIds: readonly string[]; removedIds: readonly string[] }> = [];
    inbox.subscribe({
      onChanged: (ev) => events.push(ev),
    });

    // Prime baseline.
    inbox.notifyChanged();
    assert.equal(events.length, 0);

    // Non-owner device marks shared session read (owner snapshot is unchanged).
    const sess = store.get<Item & { readByPrincipal?: Record<string, number> }>('bot_sessions', 's-shared')!;
    store.put('bot_sessions', {
      ...sess,
      readByPrincipal: { ...(sess.readByPrincipal ?? {}), 'principal-guest': now },
    });

    inbox.notifyChanged();
    assert.equal(events.length, 1);
    assert.deepEqual(events[0]?.changedIds, []);
    assert.deepEqual(events[0]?.removedIds, []);

    // Calling notifyChanged again with no further mutation does not re-emit.
    inbox.notifyChanged();
    assert.equal(events.length, 1);
  } finally {
    cleanup();
  }
});

test('Unified Inbox formats failed_bot_turn, failed_flow_run, and switch_offer titles via formatHostError without leaking raw protocolMessage or enum codes', async () => {
  const { store, cleanup } = makeTempStore();
  try {
    const now = Date.now();
    store.put('bots', { id: 'b-mc', version: 1, name: '我的世界助手', updatedAt: now });
    store.put('bots', { id: 'b-read', version: 1, name: '阿斗爱阅读', updatedAt: now });
    store.put('bot_sessions', {
      id: 's-mc',
      version: 1,
      botId: 'b-mc',
      purpose: 'chat',
      title: 'Main',
      updatedAt: now,
    });
    store.put('bot_sessions', {
      id: 's-read',
      version: 1,
      botId: 'b-read',
      purpose: 'chat',
      title: 'Main',
      updatedAt: now,
    });
    store.put('flows', {
      id: 'f-daily',
      version: 1,
      name: 'Daily Sync',
      updatedAt: now,
    });
    store.put('group_chats', {
      id: 'g-1',
      version: 1,
      name: 'Reading Club',
      memberBotIds: ['b-read'],
      updatedAt: now,
    });
    store.put('group_sessions', {
      id: 'gs-1',
      version: 1,
      groupChatId: 'g-1',
      title: 'Main',
      updatedAt: now,
    });

    store.put('runs', {
      id: 'run-mc-stream',
      status: 'interrupted',
      error: 'EXECUTION_UNKNOWN',
      errorDetail: {
        errRef: 'runtime/EXECUTION_UNKNOWN',
        reason: 'UPSTREAM_STREAM_INTERRUPTED (TimeoutError)',
        protocolMessage:
          'Upstream stream interrupted before completion (43307 bytes forwarded): Stream idle timeout | ECONNRESET',
      },
      request: {
        trigger: 'schedule',
        executor: { kind: 'bot', id: 'b-mc' },
        target: { sessionId: 's-mc' },
      },
      createdAt: now - 5_000,
      endedAt: now - 4_000,
    });
    store.put('runs', {
      id: 'run-read-loop',
      status: 'failed',
      error: 'MODEL_TOOL_LOOP_DETECTED',
      errorDetail: {
        errRef: 'runtime/MODEL_TOOL_LOOP_DETECTED',
        toolLoop: { kind: 'contract', count: 3, toolName: 'http_request' },
      },
      request: {
        trigger: 'schedule',
        executor: { kind: 'bot', id: 'b-read' },
        target: { sessionId: 's-read' },
      },
      createdAt: now - 3_000,
      endedAt: now - 2_000,
    });
    store.put('runs', {
      id: 'run-flow-stream',
      status: 'failed',
      error: 'MODEL_STREAM_INTERRUPTED',
      errorDetail: {
        errRef: 'runtime/MODEL_STREAM_INTERRUPTED',
        protocolMessage: 'Upstream stream interrupted before completion (100 bytes forwarded): ECONNRESET',
      },
      request: {
        trigger: 'flow_manual',
        executor: { kind: 'flow', id: 'f-daily' },
        target: {},
      },
      createdAt: now - 2_500,
      endedAt: now - 2_000,
    });
    store.put('runs', {
      id: 'run-group-loop',
      status: 'failed',
      error: 'MODEL_TOOL_LOOP_DETECTED',
      errorDetail: {
        errRef: 'runtime/MODEL_TOOL_LOOP_DETECTED',
        toolLoop: { kind: 'contract', count: 3, toolName: 'http_request' },
      },
      request: {
        trigger: 'group_message',
        executor: { kind: 'bot', id: 'b-read' },
        target: { groupSessionId: 'gs-1', groupRoundId: 'round-1' },
      },
      createdAt: now - 1_500,
      endedAt: now - 1_000,
    });

    const inbox = createUnifiedInbox({ store, now: () => now });
    const snap = inbox.collectSnapshot();

    const mcItem = snap.items.find((i) => i.id === 'failed_bot_turn:s-mc');
    assert.ok(mcItem);
    assert.ok(!mcItem.title.includes('43307 bytes forwarded'), 'must not leak raw protocolMessage in card title');
    assert.ok(!mcItem.title.includes('EXECUTION_UNKNOWN'), 'must not leak raw error code in card title');
    assert.equal(mcItem.payload.error, 'EXECUTION_UNKNOWN');
    assert.match(String((mcItem.payload.errorDetail as { protocolMessage?: string })?.protocolMessage), /43307/);

    const readItem = snap.items.find((i) => i.id === 'failed_bot_turn:s-read');
    assert.ok(readItem);
    assert.ok(!readItem.title.includes('MODEL_TOOL_LOOP_DETECTED'), 'must not leak raw loop enum in card title');
    assert.match(readItem.title, /3 times|invalid tool arguments/iu);

    const flowItem = snap.items.find((i) => i.id === 'failed_flow_run:f-daily');
    assert.ok(flowItem);
    assert.ok(!flowItem.title.includes('100 bytes forwarded'));
    assert.match(flowItem.title, /stream was interrupted/iu);

    const groupItem = snap.items.find((i) => i.id === 'failed_bot_turn:group:gs-1:b-read');
    assert.ok(groupItem);
    assert.equal(groupItem.payload.botName, '阿斗爱阅读');
    assert.ok(groupItem.title.startsWith('阿斗爱阅读: '));
    assert.ok(!groupItem.title.includes('MODEL_TOOL_LOOP_DETECTED'));

    // Dismissing a failed run on an archived session (inbox.dismiss fallback path) also stores formatted title in Handled.
    store.put('bot_sessions', {
      id: 's-archived-fail',
      version: 1,
      botId: 'b-mc',
      purpose: 'chat',
      title: 'Archived',
      archived: true,
      updatedAt: now,
    });
    store.put('runs', {
      id: 'run-archived-fail',
      status: 'interrupted',
      error: 'EXECUTION_UNKNOWN',
      errorDetail: {
        errRef: 'runtime/EXECUTION_UNKNOWN',
        protocolMessage: 'Upstream stream interrupted before completion (999 bytes forwarded): Stream idle timeout',
      },
      request: {
        trigger: 'schedule',
        executor: { kind: 'bot', id: 'b-mc' },
        target: { sessionId: 's-archived-fail' },
      },
      createdAt: now - 500,
      endedAt: now - 400,
    });
    const dismissRes = (await inbox.handlers['inbox.dismiss']!({
      itemIds: ['failed_bot_turn:s-archived-fail', 'failed_bot_turn:s-mc'],
    })) as { dismissedIds: string[] };
    assert.deepEqual(dismissRes.dismissedIds, ['failed_bot_turn:s-archived-fail', 'failed_bot_turn:s-mc']);
    const archivedTriage = store
      .list<{ id: string; itemId?: string; title?: string; summary?: string }>('inbox_triage')
      .find((r) => r.itemId === 'failed_bot_turn:s-archived-fail');
    assert.ok(archivedTriage);
    assert.ok(archivedTriage.title && !archivedTriage.title.includes('999 bytes forwarded'));
    assert.ok(!archivedTriage.title.includes('EXECUTION_UNKNOWN'));
    assert.ok(archivedTriage.summary && !archivedTriage.summary.includes('999 bytes forwarded'));

    const afterDismiss = inbox.collectSnapshot();
    const resolvedLive = afterDismiss.resolved.find((r) => r.ref === 's-mc' || r.id === 'failed_bot_turn:s-mc');
    assert.ok(resolvedLive);
    assert.ok(!resolvedLive.title.includes('43307 bytes forwarded'));
    assert.ok(!resolvedLive.title.includes('EXECUTION_UNKNOWN'));
    assert.equal(resolvedLive.kindLabelKey, undefined);

    // Dismissing a browserAuthRequired BOT turn preserves specialized `kindLabelKey` in Handled history.
    store.put('bot_sessions', {
      id: 's-auth-dismiss',
      version: 1,
      botId: 'b-mc',
      purpose: 'chat',
      title: 'Auth Check',
      archived: false,
      updatedAt: now - 100,
    });
    store.put('runs', {
      id: 'run-auth-dismiss',
      status: 'succeeded',
      text: 'Need login on example.com.',
      result: { browserAuthRequired: { profileKey: 'default', profileName: 'Default', domain: 'example.com' } },
      request: {
        trigger: 'schedule',
        executor: { kind: 'bot', id: 'b-mc' },
        target: { sessionId: 's-auth-dismiss' },
      },
      createdAt: now - 200,
      endedAt: now - 100,
    });
    const authDismiss = (await inbox.handlers['inbox.dismiss']!({
      itemIds: ['failed_bot_turn:s-auth-dismiss'],
    })) as { dismissedIds: string[] };
    assert.deepEqual(authDismiss.dismissedIds, ['failed_bot_turn:s-auth-dismiss']);
    const afterAuthDismiss = inbox.collectSnapshot();
    const resolvedAuth = afterAuthDismiss.resolved.find((r) => r.id === 'failed_bot_turn:s-auth-dismiss');
    assert.ok(resolvedAuth);
    assert.equal(resolvedAuth.kindLabelKey, 'inbox.kind.browser_auth_required');
  } finally {
    cleanup();
  }
});

test('proactive_feedback preserves full unclipped text in payload for briefings and feedback_block messages', () => {
  const { store, cleanup } = makeTempStore();
  try {
    const now = Date.now();
    store.put('bots', { id: 'b-pro', version: 1, name: 'Ops BOT', updatedAt: now });
    store.put('bot_sessions', {
      id: 's-pro',
      version: 1,
      botId: 'b-pro',
      purpose: 'chat',
      title: 'Main',
      lastAssistantMessageAt: now - 5_000,
      lastReadAt: now - 60_000,
      updatedAt: now - 5_000,
    });

    const longBriefingText = `${'Briefing line 1 with detailed portfolio analysis.\n'.repeat(10)}Final actionable tail.`;
    store.put('pending_briefings', {
      id: 'br-long',
      botId: 'b-pro',
      sessionId: 's-pro',
      sourceKind: 'heartbeat',
      sourceKey: 'heartbeat:b-pro',
      sourceLabel: 'Initiative',
      title: 'Initiative',
      summary: longBriefingText,
      dataSources: [],
      createdAt: now - 10_000,
      deliverAfterMs: now + 60_000,
    });

    const longFeedbackMsg = `${'Paragraph A of proactive reminder.\n'.repeat(10)}Final feedback tail.`;
    store.put('messages', {
      id: 'm-long-fb',
      botId: 'b-pro',
      sessionId: 's-pro',
      role: 'assistant',
      text: longFeedbackMsg,
      createdAt: now - 8_000,
      uiBlocks: [
        {
          id: 'blk-long-fb',
          kind: 'proactive_feedback',
          sourceKind: 'heartbeat',
          sourceKey: 'heartbeat:b-pro',
          sourceLabel: 'Initiative',
          dataSources: [],
          actions: [{ id: 'a1', label: 'Inspect', prompt: 'Inspect now' }],
          feedbackState: 'active',
          createdAt: now - 8_000,
        },
      ],
    });

    const inbox = createUnifiedInbox({ store, now: () => now });
    const snap = inbox.collectSnapshot();

    const briefingItem = snap.items.find((i) => i.ref === 'briefing:br-long');
    assert.ok(briefingItem);
    assert.ok(briefingItem.summary.length <= 260);
    assert.equal((briefingItem.payload.briefing as { summary?: string }).summary, longBriefingText);

    const fbItem = snap.items.find((i) => i.ref === 'm-long-fb:blk-long-fb');
    assert.ok(fbItem);
    assert.ok(fbItem.summary.length <= 260);
    assert.equal(fbItem.payload.messageText, longFeedbackMsg.trim());

    // Redundant messageText already covered by block.reason is omitted.
    store.put('messages', {
      id: 'm-dup-fb',
      botId: 'b-pro',
      sessionId: 's-pro',
      role: 'assistant',
      text: 'Exact duplicate notice.',
      createdAt: now - 7_000,
      uiBlocks: [
        {
          id: 'blk-dup-fb',
          kind: 'proactive_feedback',
          sourceKind: 'heartbeat',
          sourceKey: 'heartbeat:b-pro',
          sourceLabel: 'Initiative',
          reason: 'Exact duplicate notice.',
          dataSources: [],
          actions: [{ id: 'a2', label: 'Ack', prompt: 'Ack' }],
          feedbackState: 'active',
          createdAt: now - 7_000,
        },
      ],
    });

    // Cumulative messageText budget caps total bytes well below Relay's 700 KiB frame ceiling.
    const bigCjkMsg = '详'.repeat(2_000);
    for (let idx = 0; idx < 60; idx += 1) {
      store.put('messages', {
        id: `m-budget-${idx}`,
        botId: 'b-pro',
        sessionId: 's-pro',
        role: 'assistant',
        text: bigCjkMsg,
        createdAt: now - 10_000 - idx * 10,
        uiBlocks: [
          {
            id: `blk-budget-${idx}`,
            kind: 'proactive_feedback',
            sourceKind: 'heartbeat',
            sourceKey: 'heartbeat:b-pro',
            sourceLabel: 'Initiative',
            dataSources: [],
            actions: [{ id: `act-${idx}`, label: 'Check', prompt: 'Check' }],
            feedbackState: 'active',
            createdAt: now - 10_000 - idx * 10,
          },
        ],
      });
    }

    const budgetedSnap = inbox.collectSnapshot();
    const dupItem = budgetedSnap.items.find((i) => i.ref === 'm-dup-fb:blk-dup-fb');
    assert.ok(dupItem);
    assert.equal(dupItem.payload.messageText, undefined);

    let totalAttachedBytes = 0;
    let omittedCount = 0;
    for (const it of budgetedSnap.items) {
      if (it.kind !== 'proactive_feedback' || it.payload.subkind !== 'feedback_block') continue;
      if (typeof it.payload.messageText === 'string') {
        totalAttachedBytes += Buffer.byteLength(it.payload.messageText, 'utf8');
      } else if (it.ref.startsWith('m-budget-')) {
        omittedCount += 1;
      }
    }
    assert.ok(totalAttachedBytes <= 180 * 1024, `expected <= 180 KiB, got ${totalAttachedBytes}`);
    assert.ok(omittedCount > 0, 'expected older feedback_block items beyond budget to omit messageText');
  } finally {
    cleanup();
  }
});
