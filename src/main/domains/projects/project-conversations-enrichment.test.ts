import assert from 'node:assert/strict';
import { matchesSessionFilter } from '@tidehand/composer-kit';
import { ACTIVE_RUN_STATUS_LIST, TERMINAL_RUN_STATUS_LIST } from '@tidehand/remote-protocol';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { ProjectRecord } from '../../../shared/projects';
import { STORE_TABLES } from '../../../shared/store-tables';
import { createRemoteAclStore } from '../../remote/acl';
import { openWorkspace } from '../../storage/sqlite';
import { listProjectConversations } from './lifecycle';

function makeProject(dir: string): ProjectRecord {
  return {
    id: 'proj-invest',
    version: 1,
    name: 'Invest',
    rootPath: join(dir, 'invest'),
    extraReadPaths: [],
    leadBotId: 'bot-lead',
    memberBotIds: ['bot-lead'],
    groupChatIds: ['grp-desk'],
    flowIds: [],
    status: 'active',
    archived: false,
    lastActivityAt: 100,
    createdAt: 100,
    updatedAt: 100,
  };
}

test('listProjectConversations enriches purpose, archived, pinned, and principal-scoped runtimeSummary for bots and groups', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-proj-conv-'));
  const store = openWorkspace(dir);
  try {
    const project = makeProject(dir);
    store.put(STORE_TABLES.bots, { id: 'bot-lead', name: 'Invest BOT' });
    store.put(STORE_TABLES.group_chats, { id: 'grp-desk', name: 'Research Desk', memberBotIds: ['bot-lead'] });

    const acl = createRemoteAclStore(store);
    const member = acl.savePrincipal({
      displayName: 'Member A',
      preset: 'custom',
      bots: { defaultMode: 'none', grants: { 'bot-lead': 'chat_shared' } },
      groups: { defaultMode: 'none', grants: { 'grp-desk': 'chat_shared' } },
      projects: {
        defaultMode: 'none',
        grants: { [project.id]: 'collaborate' },
        scopes: { [project.id]: { conversationMode: 'shared', excludedSubdirs: ['private'] } },
      },
    });

    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-chat-unread',
      botId: 'bot-lead',
      projectId: project.id,
      title: 'Active thesis',
      purpose: 'chat',
      visibility: 'shared',
      pinned: true,
      archived: false,
      lastAssistantMessageAt: 500,
      lastReadAt: 400,
      readByPrincipal: { owner: 400, [member.id]: 600 },
      referencedRelPaths: ['public/memo.md', 'private/secret-tax.md'],
      createdAt: 100,
      updatedAt: 500,
    });

    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-failed',
      botId: 'bot-lead',
      projectId: project.id,
      title: 'Broken run',
      purpose: 'chat',
      visibility: 'shared',
      archived: false,
      lastReadAt: 100,
      readByPrincipal: { owner: 100, [member.id]: 900 },
      createdAt: 100,
      updatedAt: 450,
    });
    store.put(STORE_TABLES.runs, {
      id: 'run-bot-fail',
      status: 'failed',
      error: 'Upstream timeout',
      createdAt: 800,
      endedAt: 850,
      request: {
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-lead' },
        target: { sessionId: 'sess-failed' },
      },
    });

    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-sched',
      botId: 'bot-lead',
      projectId: project.id,
      title: 'Daily Market Brief',
      purpose: 'schedule',
      archived: false,
      createdAt: 200,
      updatedAt: 700,
    });

    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-archived',
      botId: 'bot-lead',
      projectId: project.id,
      title: 'Archived notes',
      purpose: 'chat',
      visibility: 'shared',
      archived: true,
      createdAt: 150,
      updatedAt: 300,
    });

    store.put(STORE_TABLES.group_sessions, {
      id: 'gsess-running',
      groupChatId: 'grp-desk',
      projectId: project.id,
      title: 'Desk sync',
      visibility: 'shared',
      pinned: false,
      archived: false,
      lastBotMessageAt: 850,
      lastReadAt: 200,
      readByPrincipal: { owner: 200, [member.id]: 900 },
      createdAt: 250,
      updatedAt: 800,
    });
    store.put(STORE_TABLES.group_messages, {
      id: 'gmsg-card',
      groupChatId: 'grp-desk',
      groupSessionId: 'gsess-running',
      sender: { kind: 'user', displayName: 'Owner' },
      text: '[A2UI Action] {"actionId":"submit","secretToken":"raw-json-leak"}',
      cardAction: {
        version: 1,
        kind: 'a2ui',
        surfaceId: 's1',
        sourceComponentId: 'btn-1',
        actionName: 'submit',
        actionLabel: 'Approve Order',
        fields: [],
      },
      createdAt: 805,
    });
    store.put(STORE_TABLES.group_messages, {
      id: 'gmsg-hidden',
      groupChatId: 'grp-desk',
      groupSessionId: 'gsess-running',
      sender: { kind: 'bot', botId: 'bot-lead', displayName: 'Invest BOT' },
      hiddenNoReply: true,
      text: 'NO_REPLY_INTERNAL_SENTINEL',
      createdAt: 806,
    });
    store.put(STORE_TABLES.runs, {
      id: 'run-grp-1',
      status: 'running',
      createdAt: 810,
      request: {
        trigger: 'group_message',
        executor: { kind: 'bot', id: 'bot-lead' },
        target: { groupChatId: 'grp-desk', groupSessionId: 'gsess-running' },
      },
    });

    // Default call keeps includeArchived = false and prioritizes pinned active chat ahead of schedules.
    const defaultRows = listProjectConversations(store, project);
    assert.equal(
      defaultRows.some((r) => r.sessionId === 'sess-archived'),
      false,
    );
    assert.equal(defaultRows[0]?.sessionId, 'sess-chat-unread');
    assert.equal(defaultRows[0]?.purpose, 'chat');
    assert.equal(defaultRows[0]?.pinned, true);
    assert.equal(defaultRows[0]?.runtimeSummary?.state, 'unread_done');
    assert.equal(defaultRows[0]?.runtimeSummary?.hasUnreadMessage, true);

    const ownerFailRow = defaultRows.find((r) => r.sessionId === 'sess-failed');
    assert.equal(ownerFailRow?.runtimeSummary?.state, 'error');
    assert.equal(ownerFailRow?.runtimeSummary?.lastError, 'Upstream timeout');

    const grpRow = defaultRows.find((r) => r.sessionId === 'gsess-running');
    assert.equal(grpRow?.kind, 'group');
    assert.equal(grpRow?.runtimeSummary?.state, 'running');

    // Group search uses msg.sender.kind (strips raw A2UI JSON) and skips hiddenNoReply messages.
    const hiddenSearch = listProjectConversations(store, project, { query: 'NO_REPLY_INTERNAL_SENTINEL' });
    assert.equal(hiddenSearch.length, 0);
    const rawCardSearch = listProjectConversations(store, project, { query: 'raw-json-leak' });
    assert.equal(rawCardSearch.length, 0);
    const cleanCardSearch = listProjectConversations(store, project, { query: 'Approve Order' });
    assert.equal(cleanCardSearch[0]?.sessionId, 'gsess-running');

    // Member principal: isolated read cursors (unread/error not leaked), archived included, excludedSubdirs anti-oracle.
    const memberRows = listProjectConversations(store, project, {
      includeArchived: true,
      callerPrincipalId: member.id,
      excludedSubdirs: ['private'],
    });
    assert.equal(memberRows.find((r) => r.sessionId === 'sess-archived')?.archived, true);
    const memberUnread = memberRows.find((r) => r.sessionId === 'sess-chat-unread');
    assert.equal(memberUnread?.runtimeSummary?.state, 'idle');
    assert.equal(memberUnread?.runtimeSummary?.hasUnreadMessage, false);
    assert.deepEqual(memberUnread?.referencedRelPaths, ['public/memo.md']);

    const memberFail = memberRows.find((r) => r.sessionId === 'sess-failed');
    assert.equal(memberFail?.runtimeSummary?.state, 'idle');
    assert.equal(memberFail?.runtimeSummary?.lastError, undefined);

    // Querying an excluded filename must NOT reveal the session to a restricted caller.
    const oracleProbe = listProjectConversations(store, project, {
      query: 'secret-tax',
      callerPrincipalId: member.id,
      excludedSubdirs: ['private'],
    });
    assert.equal(oracleProbe.length, 0);
  } finally {
    store.close?.();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('listProjectConversations pre-filters ACL before limit truncation and never lets schedules/archives evict pinned chats', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-proj-acl-limit-'));
  const store = openWorkspace(dir);
  try {
    const project = makeProject(dir);
    store.put(STORE_TABLES.bots, { id: 'bot-lead', name: 'Invest BOT' });

    const acl = createRemoteAclStore(store);
    const isolatedMember = acl.savePrincipal({
      displayName: 'Isolated Member',
      preset: 'custom',
      bots: { defaultMode: 'none', grants: { 'bot-lead': 'chat_isolated' } },
      projects: {
        defaultMode: 'none',
        grants: { [project.id]: 'collaborate' },
        scopes: { [project.id]: { conversationMode: 'isolated' } },
      },
    });

    // Seed 115 newer Owner private/archived/schedule sessions (> limit 100) + 1 old pinned Owner chat.
    store.put(STORE_TABLES.bot_sessions, {
      id: 'owner-pinned-old',
      botId: 'bot-lead',
      projectId: project.id,
      title: 'Pinned Core Strategy',
      purpose: 'chat',
      pinned: true,
      archived: false,
      ownerPrincipalId: 'owner',
      visibility: 'private',
      createdAt: 10,
      updatedAt: 10,
    });
    for (let i = 0; i < 60; i++) {
      store.put(STORE_TABLES.bot_sessions, {
        id: `owner-sched-${i}`,
        botId: 'bot-lead',
        projectId: project.id,
        title: `Schedule #${i}`,
        purpose: 'schedule',
        archived: false,
        ownerPrincipalId: 'owner',
        visibility: 'private',
        createdAt: 1000 + i,
        updatedAt: 1000 + i,
      });
    }
    for (let i = 0; i < 60; i++) {
      store.put(STORE_TABLES.bot_sessions, {
        id: `owner-arch-${i}`,
        botId: 'bot-lead',
        projectId: project.id,
        title: `Archived #${i}`,
        purpose: 'chat',
        archived: true,
        ownerPrincipalId: 'owner',
        visibility: 'private',
        createdAt: 2000 + i,
        updatedAt: 2000 + i,
      });
    }

    // Seed 2 older sessions owned by isolatedMember.
    store.put(STORE_TABLES.bot_sessions, {
      id: 'member-chat-1',
      botId: 'bot-lead',
      projectId: project.id,
      title: 'Member Active Chat',
      purpose: 'chat',
      archived: false,
      ownerPrincipalId: isolatedMember.id,
      visibility: 'private',
      createdAt: 50,
      updatedAt: 50,
    });
    store.put(STORE_TABLES.bot_sessions, {
      id: 'member-arch-1',
      botId: 'bot-lead',
      projectId: project.id,
      title: 'Member Archived Chat',
      purpose: 'chat',
      archived: true,
      ownerPrincipalId: isolatedMember.id,
      visibility: 'private',
      createdAt: 40,
      updatedAt: 40,
    });

    // Owner call with limit=100 still keeps old pinned chat at index 0 (never evicted by newer schedules/archives).
    const ownerRows = listProjectConversations(store, project, { includeArchived: true, limit: 100 });
    assert.equal(ownerRows[0]?.sessionId, 'owner-pinned-old');

    // Isolated member call with limit=100 must see BOTH of their own sessions despite 121 newer Owner rows!
    const memberRows = listProjectConversations(store, project, {
      includeArchived: true,
      limit: 100,
      callerPrincipalId: isolatedMember.id,
    });
    assert.deepEqual(
      memberRows.map((r) => r.sessionId),
      ['member-chat-1', 'member-arch-1'],
    );
  } finally {
    store.close?.();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('project list, search and file lookup exclude settled runs even in mixed session history', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-project-activity-'));
  const store = openWorkspace(dir);
  try {
    const project = makeProject(dir);
    const botId = project.leadBotId;
    const groupChatId = 'grp-desk';
    store.put(STORE_TABLES.bots, { id: botId, name: 'Assistant' });
    store.put(STORE_TABLES.group_chats, { id: groupChatId, name: 'Desk', memberBotIds: [botId] });
    const cases: [string[], string, boolean?][] = [
      ...ACTIVE_RUN_STATUS_LIST.map((status): [string[], string] => [
        [status],
        status.startsWith('waiting_') ? 'awaiting' : 'running',
      ]),
      ...TERMINAL_RUN_STATUS_LIST.map((status): [string[], string] => [
        [status],
        ['failed', 'interrupted'].includes(status) ? 'error' : 'idle',
      ]),
      [[], 'idle'],
      [['succeeded'], 'unread_done', true],
      [['succeeded', 'cancelled'], 'idle'],
      [['succeeded', 'running'], 'running'],
    ];
    const expected = new Map<string, string>();
    for (const group of [false, true]) {
      for (const [i, [history, state, unread]] of cases.entries()) {
        const id = (group ? 'group-' : 'bot-') + i;
        expected.set(id, state);
        store.put(group ? STORE_TABLES.group_sessions : STORE_TABLES.bot_sessions, {
          id,
          projectId: project.id,
          title: id + '-' + history.join('-'),
          purpose: 'chat',
          ...(group ? { groupChatId, lastBotMessageAt: 500 } : { botId, lastAssistantMessageAt: 500 }),
          lastReadAt: unread ? 100 : 600,
          referencedRelPaths: ['Reports/a.md'],
          createdAt: 100,
          updatedAt: 600,
        });
        for (const [j, status] of history.entries()) {
          store.put(STORE_TABLES.runs, {
            id: id + '-' + j,
            status,
            createdAt: 710 + j * 10,
            ...(TERMINAL_RUN_STATUS_LIST.some((s) => s === status) ? { endedAt: 715 + j * 10 } : {}),
            request: {
              trigger: group ? 'group_message' : 'bot_message',
              executor: { kind: 'bot', id: botId },
              target: group ? { groupChatId, groupSessionId: id } : { sessionId: id },
            },
          });
        }
      }
    }
    for (const filter of [{}, { relPath: 'Reports/a.md' }, { query: '-succeeded' }]) {
      const rows = listProjectConversations(store, project, filter);
      assert.equal(rows.length, filter.query ? 8 : 32);
      for (const row of rows) assert.equal(row.runtimeSummary?.state, expected.get(row.sessionId), row.title);
      assert.equal(rows.filter((row) => matchesSessionFilter(row, 'active')).length, filter.query ? 2 : 16);
      assert.equal(rows.filter((row) => matchesSessionFilter(row, 'attention')).length, filter.query ? 2 : 10);
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
