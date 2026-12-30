import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildLegacySessionsOverviewFallback,
  LEGACY_DEFAULT_SESSION_SENTINEL,
  type SessionsOverviewResponseDto,
} from '@tidehand/remote-protocol';
import { STORE_TABLES } from '../../../shared/store-tables';
import { createRemoteAclEnforcer, createRemoteAclStore } from '../../remote/acl';
import { openWorkspace } from '../../storage/sqlite';
import { enrichBotsList } from '../entity-list-enrichment';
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

    const raw = buildSessionsOverview({ store, aclStore, now: () => now }, { origin: { principalId: member.id } });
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

test('CR regressions: secondaryLock fencing, query oracle immunity, lastError redaction, non-owner pagination, turnCount, and legacy fallback', () => {
  const { store, now, cleanup } = setupFixture();
  try {
    // 1. secondaryLock project must be fenced from sessions.overview
    store.put(STORE_TABLES.projects, {
      id: 'proj-locked',
      version: 1,
      name: 'Locked Vault',
      rootPath: '/tmp/locked',
      leadBotId: 'bot-dev',
      memberBotIds: ['bot-dev'],
      secondaryLock: true,
      archived: false,
      createdAt: now - 5_000,
      updatedAt: now - 50,
    });
    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-locked',
      version: 1,
      botId: 'bot-dev',
      projectId: 'proj-locked',
      title: 'Confidential Passcode',
      purpose: 'chat',
      pinned: true,
      archived: false,
      createdAt: now - 1_000,
      updatedAt: now - 50,
      nextSeq: 3,
      completedSeq: 1,
    });

    // 2. Empty BOT session (`nextSeq: 1, completedSeq: 0`) must report 0 turns; 1-turn (`nextSeq: 3, completedSeq: 1`) reports 1 turn
    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-empty',
      version: 1,
      botId: 'bot-dev',
      title: 'Fresh Empty',
      purpose: 'chat',
      archived: false,
      createdAt: now - 2_000,
      updatedAt: now - 2_000,
      nextSeq: 1,
      completedSeq: 0,
    });
    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-one-turn',
      version: 1,
      botId: 'bot-dev',
      title: 'Single Turn',
      purpose: 'chat',
      archived: false,
      createdAt: now - 1_500,
      updatedAt: now - 1_500,
      nextSeq: 3,
      completedSeq: 1,
    });

    // 3. Failed run with secret token in error must redact `lastError`
    store.put(STORE_TABLES.runs, {
      id: 'run-err-secret',
      status: 'failed',
      error: 'Auth failed with sk-secret1234567890abcdef1234567890',
      createdAt: now - 200,
      endedAt: now - 100,
      request: {
        executor: { kind: 'bot', id: 'bot-dev' },
        target: { sessionId: 'sess-one-turn' },
      },
    });

    const ownerOverview = buildSessionsOverview({ store, now: () => now }, {});
    const emptyFor = { kind: 'bot', entityId: 'bot-dev' };
    const lookup = (projectId?: string) =>
      buildSessionsOverview(
        { store, now: () => now },
        {
          status: 'active',
          limit: 1,
          emptyFor: { ...emptyFor, projectId },
        },
      ).items.map((row) => row.sessionId);
    assert.deepEqual(lookup(), ['sess-empty']);
    assert.deepEqual(lookup('locked'), []);
    assert.deepEqual(lookup('other'), []);
    assert.equal(
      ownerOverview.items.some((i) => i.sessionId === 'sess-locked'),
      false,
    );
    assert.equal(
      ownerOverview.workspaces.some((w) => w.id === 'proj-locked'),
      false,
    );
    assert.equal(ownerOverview.items.find((i) => i.sessionId === 'sess-empty')?.turnCount, 0);
    assert.equal(ownerOverview.items.find((i) => i.sessionId === 'sess-one-turn')?.turnCount, 1);
    const errSummary = ownerOverview.items.find((i) => i.sessionId === 'sess-one-turn')?.runtimeSummary.lastError;
    assert.ok(errSummary);
    assert.equal(errSummary.includes('sk-secret1234567890'), false);

    // 4. Non-owner query oracle immunity + non-starvation behind 160 owner-only sessions + archived query preserves activeTotal
    store.put(STORE_TABLES.group_chats, {
      id: 'gc-mixed',
      version: 1,
      name: 'Mixed Room',
      memberBotIds: ['bot-dev', 'bot-secret'],
      leadBotId: 'bot-dev',
      archived: false,
      createdAt: now - 5_000,
      updatedAt: now - 100,
    });
    store.put(STORE_TABLES.group_sessions, {
      id: 'gs-mixed',
      version: 1,
      groupChatId: 'gc-mixed',
      title: 'Mixed Session',
      visibility: 'shared',
      archived: false,
      nextSeq: 2,
      completedSeq: 1,
      botCursors: {},
      createdAt: now - 4_000,
      updatedAt: now - 100,
    });
    store.put(STORE_TABLES.group_messages, {
      id: 'gmsg-secret',
      groupChatId: 'gc-mixed',
      groupSessionId: 'gs-mixed',
      seq: 2,
      sender: { kind: 'bot', botId: 'bot-secret', displayName: 'Finance' },
      text: 'Executive bonus is 987654 USD',
      createdAt: now - 100,
    });
    for (let i = 0; i < 160; i++) {
      store.put(STORE_TABLES.bot_sessions, {
        id: `sess-owner-flood-${i}`,
        version: 1,
        botId: 'bot-secret',
        title: `Owner Private ${i}`,
        purpose: 'chat',
        archived: false,
        createdAt: now - 10,
        updatedAt: now + i,
        nextSeq: 1,
        completedSeq: 0,
      });
    }

    const aclStore = createRemoteAclStore(store);
    const member = aclStore.savePrincipal({
      displayName: 'Scoped Member',
      preset: 'family',
      bots: { grants: { 'bot-dev': 'chat_shared' } },
      groups: { grants: { 'gc-mixed': 'chat_shared' } },
      projects: {
        grants: { 'proj-tidehand': 'view_only' },
        scopes: { 'proj-tidehand': { conversationMode: 'shared' } },
      },
      flows: { grants: {} },
    });
    const policy = aclStore.resolvePolicy(member.id);
    const enforcer = createRemoteAclEnforcer({ store, aclStore });

    // Query oracle check: unauthorized member BOT text MUST NOT match non-owner `query`
    const oracleProbe = buildSessionsOverview(
      { store, aclStore, now: () => now },
      { query: '987654', origin: { principalId: member.id } },
    );
    assert.equal(oracleProbe.items.length, 0, 'non-owner query must not oracle-match unauthorized group BOT reply');

    // Non-starvation check: 160 newer owner private sessions MUST NOT crowd out member's authorized sessions
    const memberOverview = buildSessionsOverview(
      { store, aclStore, now: () => now },
      { origin: { principalId: member.id } },
    );
    assert.equal(
      memberOverview.items.some((i) => i.sessionId === 'sess-proj'),
      true,
    );

    // Archived query preserves cross-state activeTotal through result-filter
    const memberArchivedRaw = buildSessionsOverview(
      { store, aclStore, now: () => now },
      { status: 'archived', origin: { principalId: member.id } },
    );
    const memberArchivedFiltered = enforcer.filterRpcResult(
      policy,
      'sessions.overview',
      { status: 'archived' },
      memberArchivedRaw,
    ) as SessionsOverviewResponseDto;
    assert.ok(memberArchivedFiltered.counts.activeTotal >= 2, 'archived query must preserve activeTotal');

    // 5. Legacy fallback handles wrapped `{ projects: [...] }` and entities without `latestSessionId`
    const legacy = buildLegacySessionsOverviewFallback({
      bots: [
        {
          id: 'bot-dev',
          name: 'Dev Assistant',
          selection: { modelId: 'google/gemini-4-neon', effort: 'high' },
          lastMessagePreview: 'Hello legacy',
          unreadCount: 1,
        },
      ],
      projects: {
        projects: [
          { id: 'p1', name: 'Open', leadBotId: 'bot-dev' },
          { id: 'p2', name: 'Locked', secondaryLock: true },
        ],
      },
    });
    assert.equal(legacy.items.length, 1);
    assert.equal(legacy.items[0]!.sessionId, LEGACY_DEFAULT_SESSION_SENTINEL);
    assert.equal(legacy.items[0]!.isLegacyEntityFallback, true);
    assert.equal(legacy.items[0]!.modelLabel, 'gemini-4-neon');
    assert.equal(legacy.items[0]!.reasoningEffort, 'high');
    assert.equal(
      legacy.workspaces.some((w) => w.id === 'p1'),
      true,
    );
    assert.equal(
      legacy.workspaces.some((w) => w.id === 'p2'),
      false,
    );

    // 6. enrichBotsList must fence privacyIsolated & secondaryLock project sessions out of bot previews/unreads
    const enrichedBots = enrichBotsList(store, [{ id: 'bot-dev', updatedAt: now - 100_000 }]);
    assert.equal(enrichedBots.length, 1);
    assert.equal(
      enrichedBots[0]!.lastMessagePreview?.includes('Confidential locked message'),
      false,
      'secondaryLock project message must never leak into bots.list preview',
    );
    assert.equal(
      enrichedBots[0]!.lastMessagePreview?.includes('Personal diary entry'),
      false,
      'privacyIsolated project message must never leak into bots.list preview',
    );
  } finally {
    cleanup();
  }
});

test('buildSessionsOverview falls back to workspace default model, resolves modelRoute names, and prefixes group bot sender', () => {
  const { store, now, cleanup } = setupFixture();
  try {
    // Configure workspace default bot model + a named modelRoute
    store.put(STORE_TABLES.model_connections, {
      id: 'conn-default',
      version: 1,
      kind: 'pi',
      name: 'OpenAI',
      enabled: true,
      createdAt: now - 20_000,
    });
    store.put(STORE_TABLES.model_settings, {
      id: 'bot-default',
      selection: { kind: 'direct', connectionId: 'conn-default', modelId: 'openai/gpt-5.4', effort: 'medium' },
    });
    store.put(STORE_TABLES.model_routes, {
      id: 'route-smart',
      version: 1,
      name: 'Smart Balanced',
      kind: 'modelRoute',
      strategy: 'auto',
      effort: 'high',
      enabled: true,
      autoFallback: true,
      candidates: [{ connectionId: 'conn-default', modelId: 'openai/gpt-5.4' }],
    });
    store.put(STORE_TABLES.bots, {
      id: 'bot-route',
      version: 1,
      name: 'Routed Bot',
      role: 'analyst',
      archived: false,
      selection: { kind: 'modelRoute', routeId: 'route-smart' },
      createdAt: now - 10_000,
      updatedAt: now - 500,
      historyEpoch: 1,
    });
    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-route',
      version: 1,
      botId: 'bot-route',
      title: 'Market Check',
      purpose: 'chat',
      archived: false,
      createdAt: now - 2_000,
      updatedAt: now - 400,
      nextSeq: 3,
      completedSeq: 1,
    });
    // Group bot message should prefix sender displayName
    store.put(STORE_TABLES.group_messages, {
      id: 'gmsg-bot-reply',
      groupChatId: 'gc-1',
      groupSessionId: 'gs-1',
      seq: 7,
      sender: { kind: 'bot', botId: 'bot-dev', displayName: 'Dev Assistant' },
      text: 'Checklist verified and ready.',
      createdAt: now - 200,
    });

    const overview = buildSessionsOverview({ store, now: () => now }, {});
    // bot-secret has no explicit selection -> must inherit workspace default model
    const inherited = overview.items.find((i) => i.sessionId === 'sess-secret-bot')!;
    assert.equal(inherited.modelLabel, 'gpt-5.4');
    assert.equal(inherited.reasoningEffort, 'medium');

    // bot-route uses modelRoute -> must resolve friendly route name & route effort
    const routed = overview.items.find((i) => i.sessionId === 'sess-route')!;
    assert.equal(routed.modelLabel, 'Smart Balanced');
    assert.equal(routed.reasoningEffort, 'high');

    // Group bot message preview includes sender display name prefix
    const groupItem = overview.items.find((i) => i.sessionId === 'gs-1')!;
    assert.equal(groupItem.lastMessageRole, 'assistant');
    assert.equal(groupItem.lastMessagePreview, 'Dev Assistant: Checklist verified and ready.');

    // providerRoute resolves modelKey (respecting model overrides.name), never vendor name or pool hash
    store.put(STORE_TABLES.models, {
      id: 'm-gpt54',
      connectionId: 'conn-default',
      identityEpoch: 1,
      modelId: 'openai/gpt-5.4',
      modelKey: 'openai/gpt-5.4',
      name: 'GPT-5.4 Raw',
      overrides: { name: 'GPT-5.4 Studio' },
      source: 'catalog',
      available: true,
      verified: true,
      tools: true,
      efforts: ['medium', 'high'],
    });
    store.put(STORE_TABLES.model_routes, {
      id: 'pool-openai-1',
      version: 1,
      name: 'OpenAI',
      kind: 'providerRoute',
      strategy: 'auto',
      enabled: true,
      autoFallback: true,
      candidates: [{ connectionId: 'conn-default', modelId: 'openai/gpt-5.4' }],
    });
    store.put(STORE_TABLES.bots, {
      id: 'bot-pool-live',
      version: 1,
      name: 'Pool Live Bot',
      role: 'engineer',
      archived: false,
      selection: { kind: 'providerRoute', routeId: 'pool-openai-1', modelKey: 'openai/gpt-5.4', effort: 'high' },
      createdAt: now - 9_000,
      updatedAt: now - 300,
      historyEpoch: 1,
    });
    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-pool-live',
      version: 1,
      botId: 'bot-pool-live',
      title: 'Pooled Run',
      purpose: 'chat',
      archived: false,
      createdAt: now - 1_000,
      updatedAt: now - 200,
      nextSeq: 3,
      completedSeq: 1,
    });
    store.put(STORE_TABLES.bots, {
      id: 'bot-pool-gone',
      version: 1,
      name: 'Pool Gone Bot',
      role: 'engineer',
      archived: false,
      selection: { kind: 'providerRoute', routeId: 'pool-deadbeef1234567890', modelKey: 'anthropic/claude-sonnet-4' },
      createdAt: now - 9_000,
      updatedAt: now - 300,
      historyEpoch: 1,
    });
    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-pool-gone',
      version: 1,
      botId: 'bot-pool-gone',
      title: 'Stale Pool Run',
      purpose: 'chat',
      archived: false,
      createdAt: now - 1_000,
      updatedAt: now - 150,
      nextSeq: 3,
      completedSeq: 1,
    });
    store.put(STORE_TABLES.bots, {
      id: 'bot-route-gone',
      version: 1,
      name: 'Deleted Route Bot',
      role: 'engineer',
      archived: false,
      selection: { kind: 'modelRoute', routeId: 'route-deleted-999' },
      createdAt: now - 9_000,
      updatedAt: now - 300,
      historyEpoch: 1,
    });
    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-route-gone',
      version: 1,
      botId: 'bot-route-gone',
      title: 'Deleted Route Run',
      purpose: 'chat',
      archived: false,
      createdAt: now - 1_000,
      updatedAt: now - 120,
      nextSeq: 3,
      completedSeq: 1,
    });

    const poolOverview = buildSessionsOverview({ store, now: () => now }, {});
    const livePoolItem = poolOverview.items.find((i) => i.sessionId === 'sess-pool-live')!;
    assert.equal(livePoolItem.modelLabel, 'GPT-5.4 Studio');
    assert.equal(livePoolItem.reasoningEffort, 'high');

    const gonePoolItem = poolOverview.items.find((i) => i.sessionId === 'sess-pool-gone')!;
    assert.equal(gonePoolItem.modelLabel, 'claude-sonnet-4');
    assert.equal(gonePoolItem.modelLabel?.includes('pool-'), false);

    const goneRouteItem = poolOverview.items.find((i) => i.sessionId === 'sess-route-gone')!;
    assert.equal(goneRouteItem.modelLabel, undefined);
  } finally {
    cleanup();
  }
});

test('searches older archived titles and exposes only the live run, even after newer queued or terminal runs', () => {
  const { store, now, cleanup } = setupFixture();
  try {
    store.transaction(() => {
      for (let i = 0; i < 405; i++) {
        store.put(STORE_TABLES.bot_sessions, {
          id: 'arch-' + i,
          version: 1,
          botId: 'bot-dev',
          title: i === 0 ? 'needle' : 'other',
          purpose: 'chat',
          archived: true,
          pinned: false,
          createdAt: now + i,
          updatedAt: now + i,
        });
      }
      for (let i = 0; i < 35; i++) {
        store.put(STORE_TABLES.runs, {
          id: 'job-' + i,
          status: i === 0 ? 'running' : i === 1 ? 'queued' : 'succeeded',
          request: { executor: { kind: 'bot', id: 'bot-dev' }, target: { sessionId: 'sess-proj' } },
          createdAt: now + i,
        });
      }
    });
    const overview = { store, now: () => now };
    assert.deepEqual(
      buildSessionsOverview(overview, { status: 'archived', query: 'needle' }).items.map((i) => i.sessionId),
      ['arch-0'],
    );
    assert.equal(
      buildSessionsOverview(overview, {}).items.find((i) => i.sessionId === 'sess-proj')?.activeRunId,
      'job-0',
    );
  } finally {
    cleanup();
  }
});

test('a re-imported directory with a stricter manifest never contributes session titles or project names', () => {
  const { store, cleanup } = setupFixture();
  const root = mkdtempSync(join(tmpdir(), 'th-directory-lock-'));
  try {
    const record = store.get(STORE_TABLES.projects, 'proj-tidehand')!;
    store.put(STORE_TABLES.projects, { ...record, rootPath: root });
    mkdirSync(join(root, '.tidehand'));
    for (const field of ['secondaryLock', 'privacyIsolated']) {
      writeFileSync(join(root, '.tidehand/project.json'), JSON.stringify({ schemaVersion: 1, [field]: true }));
      const data = buildSessionsOverview({ store }, {});
      assert.ok(!data.workspaces.some((w) => w.id === 'proj-tidehand'));
      assert.ok(!data.items.some((r) => r.projectId === 'proj-tidehand'));
    }
  } finally {
    cleanup();
    rmSync(root, { recursive: true, force: true });
  }
});
