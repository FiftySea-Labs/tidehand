import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Item } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { createRemoteAclEnforcer, createRemoteAclStore } from '../remote/acl';
import { openWorkspace } from '../storage/sqlite';
import { createBots } from './bots';
import { applyGroupSessionReadState, countUnreadForBotPrincipal } from './entity-list-enrichment';
import { createGlobalSearch } from './global-search';

test('P1-21b: search.global supports includeArchived filtering (active, archived-only, and all)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-search-archived-'));
  const store = openWorkspace(join(dir, 'store'));
  try {
    store.put(STORE_TABLES.bots, {
      id: 'bot-active',
      version: 1,
      name: 'Orion Active',
      summary: 'Active assistant for Orion telemetry',
      archived: false,
      updatedAt: 1000,
    });
    store.put(STORE_TABLES.bots, {
      id: 'bot-archived',
      version: 1,
      name: 'Orion Legacy',
      summary: 'Archived assistant for Orion telemetry',
      archived: true,
      updatedAt: 900,
    });

    const search = createGlobalSearch(store);

    const activeOnly = search.handlers['search.global']!({ query: 'Orion' }) as {
      items: Array<{ id: string; archived?: boolean }>;
    };
    assert.deepEqual(
      activeOnly.items.map((i) => i.id),
      ['bot-active'],
      'default search must exclude archived items',
    );

    const allRes = search.handlers['search.global']!({ query: 'Orion', includeArchived: true }) as {
      items: Array<{ id: string; archived?: boolean }>;
    };
    assert.ok(
      allRes.items.some((i) => i.id === 'bot-archived') && allRes.items.some((i) => i.id === 'bot-active'),
      'includeArchived: true must return both active and archived items',
    );

    const archivedOnly = search.handlers['search.global']!({ query: 'Orion', includeArchived: 'only' }) as {
      items: Array<{ id: string; archived?: boolean }>;
    };
    assert.deepEqual(
      archivedOnly.items.map((i) => i.id),
      ['bot-archived'],
      'includeArchived: "only" must return only archived items',
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-21c: conversations.markUnread rewinds read cursor so a settled read session becomes unread again', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-mark-unread-'));
  const store = openWorkspace(join(dir, 'store'));
  try {
    const bots = createBots(
      store,
      {
        start: () => {
          throw new Error('unused');
        },
        list: () => [],
      } as never,
      () => ({ items: [] }) as never,
      () => ({ prompt: '' }) as never,
    );
    assert.equal(
      typeof bots.handlers['conversations.markUnread'],
      'function',
      'conversations.markUnread handler must be registered',
    );

    const created = (await bots.handlers['bots.save']!({ name: 'Reader Bot', role: 'Assistant' })) as { id: string };
    const sess = (await bots.handlers['conversations.create']!({ botId: created.id, title: 'Topic A' })) as {
      id: string;
    };
    const storedSess = store.get(STORE_TABLES.bot_sessions, sess.id)!;
    store.put(STORE_TABLES.bot_sessions, {
      ...storedSess,
      lastAssistantMessageAt: 5_000,
      lastReadAt: 6_000,
      readByPrincipal: { owner: 6_000 },
    });
    assert.equal(countUnreadForBotPrincipal(store, created.id), 0);

    await bots.handlers['conversations.markUnread']!({ botId: created.id, sessionId: sess.id });
    assert.equal(
      countUnreadForBotPrincipal(store, created.id),
      1,
      'conversations.markUnread must mark the settled read session as unread for owner',
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR Blocking 2: markUnread ACL authorizes omitted sessionId via bot_read/group_read, isolates owner-private sessions, and strips owner read cursors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-mark-unread-acl-'));
  const store = openWorkspace(join(dir, 'store'));
  try {
    const aclStore = createRemoteAclStore(store);
    const enforcer = createRemoteAclEnforcer({
      store,
      aclStore,
      readUsage: () => ({ dailyTokens: 0, monthlyUsd: 0 }),
    });
    const bots = createBots(
      store,
      {
        start: () => {
          throw new Error('unused');
        },
        list: () => [],
      } as never,
      () => ({ items: [] }) as never,
      () => ({ prompt: '' }) as never,
    );

    const bot = (await bots.handlers['bots.save']!({ name: 'Shared Bot', role: 'Assistant' })) as { id: string };
    store.put(STORE_TABLES.group_chats, {
      id: 'gc-1',
      version: 1,
      name: 'Shared Group',
      memberBotIds: [bot.id],
      archived: false,
      createdAt: 100,
      updatedAt: 100,
    });

    const memberPrincipalId = 'principal-member-1';
    const memberPolicy = aclStore.savePrincipal({
      id: memberPrincipalId,
      preset: 'custom',
      displayName: 'Member 1',
      bots: {
        defaultMode: 'none',
        grants: { [bot.id]: 'chat_isolated' },
        canCreateDedicatedBot: false,
      },
      flows: { defaultMode: 'none', grants: {}, canToggleSchedules: false },
      groups: { defaultMode: 'none', grants: { 'gc-1': 'chat_isolated' } },
      capabilities: {
        workspaceBrowseAndDiff: false,
        workspaceApplyUndo: false,
        artifactDownload: false,
        attachmentUpload: false,
        canSelectBotModel: false,
        allowHostMcpAndCua: false,
        approvalAuthority: 'none',
      },
    });

    // Seed an owner-private session (newer) and a member-owned session (older)
    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-owner-private',
      version: 1,
      botId: bot.id,
      title: 'Owner Private',
      purpose: 'chat',
      visibility: 'private',
      ownerPrincipalId: 'owner',
      archived: false,
      lastAssistantMessageAt: 9_000,
      lastReadAt: 9_500,
      readByPrincipal: { owner: 9_500 },
      createdAt: 100,
      updatedAt: 9_000,
      nextSeq: 2,
      completedSeq: 1,
    });
    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-member-own',
      version: 1,
      botId: bot.id,
      title: 'Member Own',
      purpose: 'chat',
      visibility: 'private',
      ownerPrincipalId: memberPrincipalId,
      archived: false,
      lastAssistantMessageAt: 5_000,
      lastReadAt: 9_999,
      readByPrincipal: { owner: 9_999, [memberPrincipalId]: 6_000 },
      createdAt: 100,
      updatedAt: 5_000,
      nextSeq: 2,
      completedSeq: 1,
    });

    // 1. ACL allows omitted sessionId for readable bot, rejects unreadable bot
    const allowBot = enforcer.authorizeRpc(memberPolicy, 'conversations.markUnread', { botId: bot.id });
    assert.equal(allowBot.allowed, true, 'omitted sessionId must authorize via bot_read');
    const denyBot = enforcer.authorizeRpc(memberPolicy, 'conversations.markUnread', { botId: 'bot-ungranted' });
    assert.equal(denyBot.allowed, false);

    // 2. Omitted-sessionId lookup filters by principal visibility: MUST NOT touch sess-owner-private
    const updatedBotSess = (await bots.handlers['conversations.markUnread']!({
      botId: bot.id,
      origin: { principalId: memberPrincipalId },
    })) as { id: string; lastReadAt?: number; readByPrincipal?: Record<string, number> } | undefined;
    assert.equal(updatedBotSess?.id, 'sess-member-own', 'must pick member-visible session, never owner-private');
    assert.equal(updatedBotSess?.lastReadAt, undefined, 'owner lastReadAt must be stripped for non-owner');
    assert.deepEqual(
      Object.keys(updatedBotSess?.readByPrincipal ?? {}),
      [memberPrincipalId],
      'sibling principal read cursors must be stripped for non-owner',
    );
    const ownerSessAfter = store.get<Item & { readByPrincipal?: Record<string, number> }>(
      STORE_TABLES.bot_sessions,
      'sess-owner-private',
    );
    assert.equal(
      ownerSessAfter?.readByPrincipal?.[memberPrincipalId],
      undefined,
      'owner-private session must stay untouched',
    );

    // 3. Same for groupChats.sessions.markUnread with omitted groupSessionId
    store.put(STORE_TABLES.group_sessions, {
      id: 'gs-owner-private',
      version: 1,
      groupChatId: 'gc-1',
      title: 'Owner Group Private',
      visibility: 'private',
      ownerPrincipalId: 'owner',
      archived: false,
      lastBotMessageAt: 9_000,
      lastReadAt: 9_500,
      readByPrincipal: { owner: 9_500 },
      createdAt: 100,
      updatedAt: 9_000,
    });
    store.put(STORE_TABLES.group_sessions, {
      id: 'gs-member-own',
      version: 1,
      groupChatId: 'gc-1',
      title: 'Member Group Own',
      visibility: 'private',
      ownerPrincipalId: memberPrincipalId,
      archived: false,
      lastBotMessageAt: 4_000,
      lastReadAt: 9_999,
      readByPrincipal: { owner: 9_999, [memberPrincipalId]: 5_000 },
      createdAt: 100,
      updatedAt: 4_000,
    });

    const allowGroup = enforcer.authorizeRpc(memberPolicy, 'groupChats.sessions.markUnread', { groupChatId: 'gc-1' });
    assert.equal(allowGroup.allowed, true, 'omitted groupSessionId must authorize via group_read');
    const denyGroup = enforcer.authorizeRpc(memberPolicy, 'groupChats.sessions.markUnread', {
      groupChatId: 'gc-other',
    });
    assert.equal(denyGroup.allowed, false);

    type GroupSessRow = Item & {
      groupChatId: string;
      archived?: boolean;
      ownerPrincipalId?: string;
      visibility?: 'private' | 'shared';
      lastBotMessageAt?: number;
      lastReadAt?: number;
      readByPrincipal?: Record<string, number>;
    };
    const updatedGroupSess = applyGroupSessionReadState<GroupSessRow>(
      store,
      STORE_TABLES.group_sessions,
      'gc-1',
      undefined,
      (_gcId, sid) => store.get<GroupSessRow>(STORE_TABLES.group_sessions, sid)!,
      memberPrincipalId,
      'unread',
    );
    assert.equal(updatedGroupSess?.id, 'gs-member-own');
    assert.equal(updatedGroupSess?.lastReadAt, undefined);
    assert.deepEqual(Object.keys(updatedGroupSess?.readByPrincipal ?? {}), [memberPrincipalId]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('conversations.list isolates caller-scoped readCursorAt and strips owner/sibling read fields for non-owner principals', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-list-read-isolation-'));
  const store = openWorkspace(join(dir, 'store'));
  try {
    const bots = createBots(
      store,
      {
        start: () => {
          throw new Error('unused');
        },
        list: () => [],
      } as never,
      () => ({ items: [] }) as never,
      () => ({ prompt: '' }) as never,
    );
    const created = (await bots.handlers['bots.save']!({
      name: 'Shared Analyst',
      role: 'Analyst',
    })) as { id: string };
    const memberA = 'principal-member-a';
    const memberB = 'principal-member-b';

    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-shared-1',
      version: 1,
      botId: created.id,
      title: 'Shared Daily Report',
      purpose: 'chat',
      visibility: 'shared',
      ownerPrincipalId: 'owner',
      archived: false,
      lastAssistantMessageAt: 4_000,
      lastReadAt: 2_000,
      readByPrincipal: { owner: 2_000, [memberA]: 5_000, [memberB]: 1_500 },
      updatedAt: 4_000,
    });

    // Owner view: readCursorAt stays 2_000 (unread), NOT polluted by memberA's 5_000.
    const ownerRows = (await bots.handlers['conversations.list']!({
      botId: created.id,
      origin: { principalId: 'owner' },
    })) as Array<{
      id: string;
      lastReadAt?: number;
      readByPrincipal?: Record<string, number>;
      runtimeSummary?: { hasUnreadMessage?: boolean; readCursorAt?: number };
    }>;
    const ownerRow = ownerRows.find((r) => r.id === 'sess-shared-1');
    assert.equal(ownerRow?.runtimeSummary?.hasUnreadMessage, true);
    assert.equal(ownerRow?.runtimeSummary?.readCursorAt, 2_000);

    // Non-owner memberB view: owner lastReadAt and sibling memberA entry MUST be stripped; readCursorAt = 1_500.
    const memberBRows = (await bots.handlers['conversations.list']!({
      botId: created.id,
      origin: { principalId: memberB },
    })) as typeof ownerRows;
    const memberBRow = memberBRows.find((r) => r.id === 'sess-shared-1');
    assert.equal(memberBRow?.lastReadAt, undefined);
    assert.deepEqual(memberBRow?.readByPrincipal, { [memberB]: 1_500 });
    assert.equal(memberBRow?.runtimeSummary?.hasUnreadMessage, true);
    assert.equal(memberBRow?.runtimeSummary?.readCursorAt, 1_500);

    // Non-owner memberA view: already read up to 5_000 -> hasUnreadMessage = false, readCursorAt = 5_000.
    const memberARows = (await bots.handlers['conversations.list']!({
      botId: created.id,
      origin: { principalId: memberA },
    })) as typeof ownerRows;
    const memberARow = memberARows.find((r) => r.id === 'sess-shared-1');
    assert.equal(memberARow?.lastReadAt, undefined);
    assert.deepEqual(memberARow?.readByPrincipal, { [memberA]: 5_000 });
    assert.equal(memberARow?.runtimeSummary?.hasUnreadMessage, false);
    assert.equal(memberARow?.runtimeSummary?.readCursorAt, 5_000);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Message history applies entity, archive and project visibility before pagination', () => {
  const root = mkdtempSync(join(tmpdir(), 'th-message-history-'));
  const store = openWorkspace(root);
  try {
    const search = createGlobalSearch(store);
    store.put(STORE_TABLES.projects, { id: 'hidden', privacyIsolated: true });
    for (const botId of ['a', 'b']) {
      store.put(STORE_TABLES.bots, { id: botId, name: 'Bot ' + botId, archived: false });
      for (const category of ['active', 'archived', 'hidden']) {
        const sessionId = botId + category;
        store.put(STORE_TABLES.bot_sessions, {
          id: sessionId,
          botId,
          title: 'Drafts',
          archived: category !== 'active',
          ...(category === 'hidden' ? { projectId: 'hidden' } : {}),
        });
        const count = category === 'active' ? 120 : 3;
        for (let i = 0; i < count; i++)
          store.put(STORE_TABLES.messages, {
            id: sessionId + i,
            sessionId,
            botId,
            role: 'user',
            text: 'retired phrase',
            seq: i + 1,
          });
      }
    }
    const query = (cursor?: string, entityId = 'a') =>
      search.handlers['search.global']({
        scope: 'message_history',
        query: 'retired phrase',
        entityKind: 'bot',
        entityId,
        archiveFilter: 'archived',
        limit: 2,
        cursor,
      }) as {
        items: Array<{ messageId: string; sessionId: string; archived: boolean }>;
        nextCursor?: string;
        indexState: string;
      };
    const first = query();
    assert.equal(first.items.length, 2);
    assert.ok(first.nextCursor);
    const last = query(first.nextCursor);
    assert.equal(last.nextCursor, undefined);
    const items = [...first.items, ...last.items];
    assert.equal(new Set(items.map((item) => item.messageId)).size, 3);
    assert.ok(items.every((item) => item.sessionId === 'aarchived' && item.archived));
    assert.equal(query(first.nextCursor, 'b').indexState, 'stale');
    const original = store.searchMessageHistory!.bind(store);
    store.searchMessageHistory = (term) => [...original(term)].reverse();
    assert.equal(query(first.nextCursor).indexState, 'stale');
  } finally {
    store.close();
    rmSync(root, { force: true, recursive: true });
  }
});
