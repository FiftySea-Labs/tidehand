import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { SessionsOverviewResponseDto } from '@tidehand/remote-protocol';
import { STORE_TABLES } from '../../../shared/store-tables';
import { createRemoteAclEnforcer, createRemoteAclStore } from '../../remote/acl';
import { openWorkspace } from '../../storage/sqlite';
import { buildSessionsOverview } from './overview';

function setupFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-sessions-overview-'));
  const store = openWorkspace(dir);
  const cleanup = () => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  };
  const now = 1_767_000_000_000;

  // Normal BOT + unauthorized BOT
  store.put(STORE_TABLES.bots, {
    id: 'bot-dev',
    version: 1,
    name: 'Dev Assistant',
    role: 'engineer',
    archived: false,
    avatarColor: 'coral',
    selection: { kind: 'direct', connectionId: 'conn-1', modelId: 'google/gemini-4-neon', effort: 'high' },
    createdAt: now - 10_000,
    updatedAt: now - 1_000,
    historyEpoch: 1,
  });
  store.put(STORE_TABLES.bots, {
    id: 'bot-secret',
    version: 1,
    name: 'Private Finance Bot',
    role: 'finance',
    archived: false,
    createdAt: now - 10_000,
    updatedAt: now - 1_000,
    historyEpoch: 1,
  });

  // Group Chat
  store.put(STORE_TABLES.group_chats, {
    id: 'gc-1',
    version: 1,
    name: 'Launch War Room',
    memberBotIds: ['bot-dev'],
    leadBotId: 'bot-dev',
    archived: false,
    createdAt: now - 9_000,
    updatedAt: now - 500,
  });

  // Normal Project + Privacy-Isolated Project
  store.put(STORE_TABLES.projects, {
    id: 'proj-tidehand',
    version: 1,
    name: 'TideHand',
    rootPath: '/tmp/tidehand',
    leadBotId: 'bot-dev',
    memberBotIds: ['bot-dev'],
    archived: false,
    createdAt: now - 8_000,
    updatedAt: now - 400,
  });
  store.put(STORE_TABLES.projects, {
    id: 'proj-diary',
    version: 1,
    name: 'Private Diary',
    rootPath: '/tmp/diary',
    leadBotId: 'bot-dev',
    memberBotIds: ['bot-dev'],
    privacyIsolated: true,
    archived: false,
    createdAt: now - 8_000,
    updatedAt: now - 200,
  });

  // 1. Pinned project session with unread assistant reply & secret redaction check
  store.put(STORE_TABLES.bot_sessions, {
    id: 'sess-proj',
    version: 2,
    botId: 'bot-dev',
    projectId: 'proj-tidehand',
    title: 'Desktop Rail Redesign',
    purpose: 'chat',
    pinned: true,
    archived: false,
    visibility: 'shared',
    lastReadAt: now - 5_000,
    lastAssistantMessageAt: now - 1_000,
    createdAt: now - 6_000,
    updatedAt: now - 1_000,
    nextSeq: 16,
    completedSeq: 8,
  });
  store.put(STORE_TABLES.messages, {
    id: 'msg-proj-1',
    botId: 'bot-dev',
    sessionId: 'sess-proj',
    role: 'assistant',
    text: 'All checks passed. Token sk-1234567890abcdef1234567890abcdef must stay redacted.',
    seq: 16,
    createdAt: now - 1_000,
  });

  // 2. Privacy-isolated project session (MUST NEVER appear)
  store.put(STORE_TABLES.bot_sessions, {
    id: 'sess-diary',
    version: 1,
    botId: 'bot-dev',
    projectId: 'proj-diary',
    title: 'Secret Personal Note',
    purpose: 'chat',
    pinned: true,
    archived: false,
    createdAt: now - 3_000,
    updatedAt: now - 100,
    nextSeq: 2,
    completedSeq: 1,
  });
  store.put(STORE_TABLES.messages, {
    id: 'msg-diary-1',
    botId: 'bot-dev',
    sessionId: 'sess-diary',
    role: 'user',
    text: 'Very private diary entry',
    seq: 1,
    createdAt: now - 100,
  });

  // 3. Read schedule session (hidden by default unless includeAutomation=true)
  store.put(STORE_TABLES.bot_sessions, {
    id: 'sess-sched-read',
    version: 1,
    botId: 'bot-dev',
    title: 'Morning Digest',
    purpose: 'schedule',
    pinned: false,
    archived: false,
    lastReadAt: now,
    lastAssistantMessageAt: now - 2_000,
    createdAt: now - 7_000,
    updatedAt: now - 2_000,
    nextSeq: 4,
    completedSeq: 2,
  });

  // 4. Private bot session (invisible to restricted family member)
  store.put(STORE_TABLES.bot_sessions, {
    id: 'sess-secret-bot',
    version: 1,
    botId: 'bot-secret',
    title: 'Tax Planning',
    purpose: 'chat',
    pinned: false,
    archived: false,
    createdAt: now - 4_000,
    updatedAt: now - 900,
    nextSeq: 4,
    completedSeq: 2,
  });

  // 5. Group Chat session
  store.put(STORE_TABLES.group_sessions, {
    id: 'gs-1',
    version: 1,
    groupChatId: 'gc-1',
    title: 'Release Checklist',
    visibility: 'shared',
    pinned: false,
    archived: false,
    nextSeq: 6,
    completedSeq: 3,
    botCursors: {},
    lastReadAt: now - 4_000,
    lastBotMessageAt: now - 800,
    createdAt: now - 5_000,
    updatedAt: now - 800,
  });
  store.put(STORE_TABLES.group_messages, {
    id: 'gmsg-1',
    groupChatId: 'gc-1',
    groupSessionId: 'gs-1',
    seq: 6,
    sender: { kind: 'user', displayName: 'Owner' },
    text: '[A2UI Action] {"surfaceId":"s1","action":"approve","label":"Confirm Merge"}',
    cardAction: {
      version: 1,
      kind: 'a2ui',
      surfaceId: 's1',
      sourceComponentId: 'btn-1',
      actionName: 'approve',
      actionLabel: 'Confirm Merge',
    },
    createdAt: now - 800,
  });

  return { store, now, cleanup };
}

test('buildSessionsOverview aggregates BOT, Group & Project sessions, redacts secrets/A2UI JSON, and fences privacy-isolated projects', () => {
  const { store, now, cleanup } = setupFixture();
  try {
    const res = buildSessionsOverview({ store, now: () => now }, {});
    assert.equal(res.schemaVersion, 1);

    const ids = res.items.map((i) => i.sessionId);
    assert.ok(ids.includes('sess-proj'));
    assert.ok(ids.includes('gs-1'));
    assert.ok(ids.includes('sess-secret-bot'));

    // Privacy-isolated project session & workspace MUST be completely excluded
    assert.equal(ids.includes('sess-diary'), false);
    assert.equal(
      res.workspaces.some((w) => w.id === 'proj-diary'),
      false,
    );
    assert.equal(
      res.workspaces.some((w) => w.id === 'proj-tidehand'),
      true,
    );

    // Read schedule session suppressed by default
    assert.equal(ids.includes('sess-sched-read'), false);

    const projItem = res.items.find((i) => i.sessionId === 'sess-proj')!;
    assert.equal(projItem.turnCount, 8);
    assert.equal(projItem.modelLabel, 'gemini-4-neon');
    assert.equal(projItem.reasoningEffort, 'high');
    assert.equal(projItem.runtimeSummary.state, 'unread_done');
    assert.equal(projItem.lastMessagePreview?.includes('sk-1234567890'), false);

    const groupItem = res.items.find((i) => i.sessionId === 'gs-1')!;
    assert.equal(groupItem.kind, 'group');
    assert.equal(groupItem.turnCount, 3);
    assert.equal(groupItem.lastMessagePreview?.includes('surfaceId'), false);
    assert.equal(groupItem.lastMessagePreview?.includes('Confirm Merge'), true);

    // Explicit includeAutomation=true surfaces read schedule session
    const withAuto = buildSessionsOverview({ store, now: () => now }, { includeAutomation: true });
    assert.equal(
      withAuto.items.some((i) => i.sessionId === 'sess-sched-read'),
      true,
    );
  } finally {
    cleanup();
  }
});

test('sessions.overview ACL result filter strips unauthorized BOTs, Projects, and recomputes counts/workspaces', () => {
  const { store, now, cleanup } = setupFixture();
  try {
    const aclStore = createRemoteAclStore(store);
    const member = aclStore.savePrincipal({
      displayName: 'Guest Member',
      preset: 'family',
      bots: { grants: { 'bot-dev': 'chat_shared' } },
      groups: { grants: { 'gc-1': 'chat_shared' } },
      projects: {
        grants: { 'proj-tidehand': 'view_only' },
        scopes: { 'proj-tidehand': { conversationMode: 'shared' } },
      },
      flows: { grants: {} },
    });
    const policy = aclStore.resolvePolicy(member.id);
    const enforcer = createRemoteAclEnforcer({ store, aclStore });

    const raw = buildSessionsOverview({ store, now: () => now }, { origin: { principalId: member.id } });
    const filtered = enforcer.filterRpcResult(policy, 'sessions.overview', {}, raw) as SessionsOverviewResponseDto;

    const ids = filtered.items.map((i) => i.sessionId);
    assert.equal(ids.includes('sess-proj'), true);
    assert.equal(ids.includes('gs-1'), true);
    assert.equal(ids.includes('sess-secret-bot'), false, 'unauthorized BOT session must be stripped');
    assert.equal(ids.includes('sess-diary'), false, 'privacy-isolated session must never leak');
    assert.equal(filtered.counts.activeTotal, 2, 'counts must be recomputed after ACL filtering');
  } finally {
    cleanup();
  }
});
