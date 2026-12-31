import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { makeInboxItemId, type UnifiedInboxItem } from '@tidehand/remote-protocol';
import { HostError, type Item, type Run } from '../../shared/host';
import { isFailedRunDismissed } from '../../shared/inbox-triage-state';
import { STORE_TABLES } from '../../shared/store-tables';
import { removeSessionWorkspaceDocSnapshots } from '../context/workspace-instructions-snapshot';
import { createHostInboxAdapters } from '../core/host/inbox-adapters';
import { createRemoteAclStore } from '../remote/acl';
import { createRemoteAclEnforcer } from '../remote/acl/enforcer';
import { projectRemoteResult } from '../remote/projector';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { formatGroupTranscriptJsonlRow } from './group-mentions';
import { stripInternalGroupSessionFields } from './group-chat-history';
import { createDomains } from './index';
import { collectGroupAndScheduleRunFailures } from './inbox-group-and-flow-failures';
import { createUnifiedInbox } from './inbox';
import { removeSessionMemorySnapshots } from './memory-prompt';
import { maybeAutoRolloverGroupSession } from './projects/rollover';
import type { GroupChat, GroupMessage, GroupSession } from './group-chat-types';

test('group chat owner and guest lanes isolate cursors, mark guest transcript rows untrusted, and project sharingSummary owner-only', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-group-lanes-'));
  const store = openWorkspace(dir);
  const aclStore = createRemoteAclStore(store);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir, aclStore });
  const enforcer = createRemoteAclEnforcer({ store, aclStore });

  try {
    aclStore.ensureOwnerPrincipal();
    const botA = domains.handlers['bots.save']!({
      name: 'Lead Bot',
      role: 'Lead',
      permissionPolicy: 'trusted',
      allowShell: true,
    }) as Item & { id: string };
    const botB = domains.handlers['bots.save']!({
      name: 'Hidden Bot',
      role: 'Private',
      permissionPolicy: 'trusted',
    }) as Item & { id: string };
    const groupChat = domains.handlers['groupChats.save']!({
      name: 'Shared Room',
      memberBotIds: [botA.id, botB.id],
      leadBotId: botA.id,
    }) as GroupChat;
    const session = domains.handlers['groupChats.sessions.create']!({
      groupChatId: groupChat.id,
      title: 'Main Thread',
    }) as GroupSession;

    // Bind group to a shared project for a family member.
    store.put(STORE_TABLES.projects, {
      id: 'prj-alpha',
      version: 1,
      name: 'Project Alpha',
      rootPath: realpathSync(dir),
      leadBotId: botA.id,
      memberBotIds: [botA.id],
      groupChatIds: [groupChat.id],
      archived: false,
    });
    const guest = aclStore.savePrincipal({
      displayName: 'Member A',
      preset: 'family',
      bots: { grants: { [botA.id]: 'chat_shared' } },
      groups: { grants: { [groupChat.id]: 'chat_shared' } },
      projects: {
        grants: { 'prj-alpha': 'collaborate' },
        scopes: { 'prj-alpha': { conversationMode: 'shared' } },
      },
    });

    // 1. Owner sees sharingSummary on groupChats.get and groupChats.list; guest ACL filter strips it.
    const ownerGet = domains.handlers['groupChats.get']!({ groupChatId: groupChat.id }) as GroupChat;
    assert.equal(ownerGet.sharingSummary?.isShared, true);
    assert.ok(
      ownerGet.sharingSummary?.sources.some((s) => s.kind === 'project_shared' && s.projectName === 'Project Alpha'),
      'owner should see linked shared project source',
    );
    const guestPolicy = aclStore.resolvePolicy(guest.id);
    const guestGet = enforcer.filterRpcResult(guestPolicy, 'groupChats.get', { groupChatId: groupChat.id }, ownerGet) as
      | GroupChat
      | undefined;
    assert.equal(guestGet?.sharingSummary, undefined, 'non-owner must not receive sharingSummary');

    // 2. Owner and guest turns settle into separate lane cursors & separate harness sessionRefs.
    const ownerSend = domains.handlers['groupChats.send']!({
      groupChatId: groupChat.id,
      groupSessionId: session.id,
      requestId: 'req-owner-1',
      text: 'Owner turn 1',
      origin: { kind: 'desktop', principalId: 'owner' },
    }) as { runIds: string[]; messageId: string };
    const ownerRun = store.get<Run>(STORE_TABLES.runs, ownerSend.runIds[0]!)!;
    const ownerPrepared = await domains.prepare(ownerRun);
    assert.equal(ownerPrepared.metadata?.groupLane, 'owner');
    await domains.settle?.({ ...ownerRun, status: 'succeeded', text: 'Owner reply 1' }, ownerPrepared);

    const guestSend = domains.handlers['groupChats.send']!({
      groupChatId: groupChat.id,
      groupSessionId: session.id,
      requestId: 'req-guest-1',
      text: 'Guest turn 1',
      origin: { kind: 'remote_mobile', principalId: guest.id },
    }) as { runIds: string[]; messageId: string };
    const guestRun = store.get<Run>(STORE_TABLES.runs, guestSend.runIds[0]!)!;
    const guestPrepared = await domains.prepare(guestRun);
    assert.equal(guestPrepared.metadata?.groupLane, 'guest');
    assert.notEqual(guestPrepared.sessionRef, ownerPrepared.sessionRef);
    await domains.settle?.({ ...guestRun, status: 'succeeded', text: 'Guest reply 1' }, guestPrepared);

    const updatedSession = store.get<GroupSession>(STORE_TABLES.group_sessions, session.id)!;
    assert.ok(updatedSession.botCursors[botA.id], 'owner lane cursor should be recorded');
    assert.ok(updatedSession.guestBotCursors?.[guest.id]?.[botA.id], 'guest lane cursor should be recorded separately');
    assert.notEqual(
      updatedSession.botCursors[botA.id]!.lastDeliveredSeq,
      updatedSession.guestBotCursors![guest.id]![botA.id]!.lastDeliveredSeq,
      'guest settlement must not overwrite owner delivery cursor',
    );

    const publicSession = stripInternalGroupSessionFields(updatedSession) as Record<string, unknown>;
    assert.equal('botCursors' in publicSession, false);
    assert.equal('guestBotCursors' in publicSession, false);
    assert.equal('guestBotCompactions' in publicSession, false);

    // 3. Guest user transcript rows carry `"trust":"guest"` framing while owner rows do not.
    const guestMsg = store.get<GroupMessage>(STORE_TABLES.group_messages, guestSend.messageId)!;
    const ownerMsg = store.get<GroupMessage>(STORE_TABLES.group_messages, ownerSend.messageId)!;
    const guestRow = JSON.parse(formatGroupTranscriptJsonlRow(guestMsg)) as Record<string, unknown>;
    const ownerRow = JSON.parse(formatGroupTranscriptJsonlRow(ownerMsg)) as Record<string, unknown>;
    assert.equal(guestRow.trust, 'guest');
    assert.equal('trust' in ownerRow, false);
  } finally {
    await domains.close?.();
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('groupChats.messages.page returns failedRuns with steps, syncs dismissal with Inbox, and Inbox retry_run routes to groupChats.retry with ACL', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-group-failures-'));
  const store = openWorkspace(dir);
  const aclStore = createRemoteAclStore(store);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir, aclStore });
  const enforcer = createRemoteAclEnforcer({ store, aclStore });

  try {
    aclStore.ensureOwnerPrincipal();
    const botA = domains.handlers['bots.save']!({ name: 'Analyst', role: 'Analyst' }) as Item & {
      id: string;
      name: string;
    };
    const botHidden = domains.handlers['bots.save']!({ name: 'SecretBot', role: 'Secret' }) as Item & {
      id: string;
      name: string;
    };
    const groupChat = domains.handlers['groupChats.save']!({
      name: 'Research Group',
      memberBotIds: [botA.id, botHidden.id],
      leadBotId: botA.id,
    }) as GroupChat;
    const session = domains.handlers['groupChats.sessions.create']!({
      groupChatId: groupChat.id,
      title: 'Check Holdings',
    }) as GroupSession;

    const guest = aclStore.savePrincipal({
      displayName: 'Collaborator',
      preset: 'family',
      bots: { grants: { [botA.id]: 'chat_shared' } },
      groups: { grants: { [groupChat.id]: 'chat_shared' } },
    });

    const sent = domains.handlers['groupChats.send']!({
      groupChatId: groupChat.id,
      groupSessionId: session.id,
      requestId: 'req-fail-1',
      text: '@all Check my holdings',
      origin: { kind: 'desktop', principalId: 'owner' },
    }) as { runIds: string[]; messageId: string };
    assert.equal(sent.runIds.length, 2);

    const runA = store.get<Run>(STORE_TABLES.runs, sent.runIds[0]!)!;
    const runHidden = store.get<Run>(STORE_TABLES.runs, sent.runIds[1]!)!;
    const failedRunA: Run = {
      ...runA,
      status: 'failed',
      error: 'MODEL_TOOL_DENIED',
      errorDetail: { reason: 'ACP_PERMISSION_REJECTED', protocolMessage: 'ACP_PERMISSION_REJECTED: run_command' },
      steps: [
        {
          id: 'step-1',
          kind: 'tool',
          name: 'http_request',
          label: 'GET api.example.com',
          status: 'confirmed',
          startedAt: Date.now() - 2000,
          endedAt: Date.now() - 1000,
        },
      ],
      reasoning: 'Fetched 10 pages of records.',
      endedAt: Date.now(),
    };
    const failedRunHidden: Run = {
      ...runHidden,
      status: 'failed',
      error: 'MODEL_PROVIDER_FAILED',
      endedAt: Date.now(),
    };
    store.put(STORE_TABLES.runs, failedRunA);
    store.put(STORE_TABLES.runs, failedRunHidden);

    // 1. groupChats.messages.page returns both failedRuns for owner, preserving steps & triggerMessageId.
    const ownerPage = domains.handlers['groupChats.messages.page']!({
      groupChatId: groupChat.id,
      groupSessionId: session.id,
    }) as {
      items: GroupMessage[];
      failedRuns?: Array<Run & { botId: string; triggerMessageId?: string; retryable?: boolean }>;
    };
    assert.equal(ownerPage.failedRuns?.length, 2);
    const projectedOwnerPage = projectRemoteResult('groupChats.messages.page', ownerPage) as {
      failedRuns?: Array<{ id: string; steps?: unknown[]; triggerMessageId?: string; retryable?: boolean }>;
    };
    const projA = projectedOwnerPage.failedRuns?.find((r) => r.id === failedRunA.id);
    assert.ok(projA, 'projected page must include failedRunA');
    assert.equal(projA!.triggerMessageId, sent.messageId);
    assert.equal(projA!.retryable, true);
    assert.equal(projA!.steps?.length, 1, 'pre-failure tool steps must survive remote projection');

    // Guest ACL filter MUST drop owner-lane failed runs completely (no cross-lane reasoning/step leak).
    const guestPolicy = aclStore.resolvePolicy(guest.id);
    const guestPage = enforcer.filterRpcResult(
      guestPolicy,
      'groupChats.messages.page',
      { groupChatId: groupChat.id, groupSessionId: session.id },
      ownerPage,
    ) as { failedRuns?: Array<{ id: string }> };
    assert.equal(guestPage.failedRuns?.length, 0, 'guest must never see owner-lane failed runs or reasoning/steps');

    // 2. Unified Inbox collector emits retry_run for retryable group failures, and inbox.batch routes to groupChats.retry.
    const botNames = new Map<string, string>([
      [botA.id, botA.name],
      [botHidden.id, botHidden.name],
    ]);
    const groupNames = new Map<string, string>([[groupChat.id, groupChat.name]]);
    const inboxItems = collectGroupAndScheduleRunFailures(
      {
        store,
        activeBotIds: new Set([botA.id, botHidden.id]),
        activeGroupIds: new Set([groupChat.id]),
        botNames,
        groupNames,
        nowMs: Date.now(),
      } as never,
      [failedRunA, failedRunHidden],
    );
    const itemA = inboxItems.find((it) => it.payload.runId === failedRunA.id) as UnifiedInboxItem;
    assert.ok(itemA, 'expected inbox item for failed group member run');
    assert.deepEqual(itemA.batchActions, ['dismiss', 'retry_run']);

    // ACL adapter allows owner to retry, blocks guest from retrying owner's failed group run.
    const retriedCalls: Array<{ action: string; input: Record<string, unknown> }> = [];
    const adapters = createHostInboxAdapters({
      store,
      domains,
      remoteAcl: aclStore,
      getRemoteService: () => undefined,
      invokeAction: async (action, input) => {
        retriedCalls.push({ action, input });
        const handler = domains.handlers[action];
        if (!handler) return { ok: false, error: { code: 'UNKNOWN_ACTION' } };
        return { ok: true, value: await handler(input) };
      },
      warn: () => {},
    });
    assert.equal(adapters.authorize!.canActOnItem('owner', 'retry_run', itemA), true);
    assert.equal(adapters.authorize!.canActOnItem(guest.id, 'retry_run', itemA), false);

    // Dismissing failedRunHidden in Inbox marks it dismissed in isFailedRunDismissed AND hides it from groupChats.messages.page.
    const inbox = createUnifiedInbox({ store, adapters });
    const hiddenItemId = makeInboxItemId('failed_bot_turn', `group:${session.id}:${botHidden.id}`);
    await inbox.handlers['inbox.dismiss']!({ itemIds: [hiddenItemId] });
    assert.equal(isFailedRunDismissed(store, 'owner', failedRunHidden), true);
    const afterDismissPage = domains.handlers['groupChats.messages.page']!({
      groupChatId: groupChat.id,
      groupSessionId: session.id,
    }) as { failedRuns?: Array<{ id: string }> };
    assert.equal(
      afterDismissPage.failedRuns?.some((r) => r.id === failedRunHidden.id),
      false,
      'dismissed failed run must disappear from groupChats.messages.page',
    );

    // Executing inbox.batchAction retry_run dispatches groupChats.retry and supersedes the old failure card.
    const batchRes = (await inbox.handlers['inbox.batchAction']!({
      action: 'retry_run',
      targets: [{ itemId: itemA.id }],
    })) as { appliedCount: number; retryRunIds?: string[] };
    assert.equal(batchRes.appliedCount, 1, JSON.stringify(batchRes));
    assert.equal(retriedCalls[0]?.action, 'groupChats.retry');
    assert.equal(retriedCalls[0]?.input.runId, failedRunA.id);
    assert.ok((batchRes.retryRunIds?.length ?? 0) === 1);

    const afterRetryPage = domains.handlers['groupChats.messages.page']!({
      groupChatId: groupChat.id,
      groupSessionId: session.id,
    }) as { failedRuns?: Array<{ id: string }> };
    assert.equal(
      afterRetryPage.failedRuns?.some((r) => r.id === failedRunA.id),
      false,
      'retried failed run must be superseded immediately',
    );
  } finally {
    await domains.close?.();
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR security regressions: cross-lane retry forbidden for Owner, guest failedRuns isolation & cap ordering, rollover lane isolation, non-latest-round dismiss persistence, and guest snapshot cleanup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-group-cr-regressions-'));
  const store = openWorkspace(dir);
  const aclStore = createRemoteAclStore(store);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir, aclStore });

  try {
    aclStore.ensureOwnerPrincipal();
    const botA = domains.handlers['bots.save']!({
      name: 'Public Bot',
      role: 'Analyst',
      permissionPolicy: 'trusted',
    }) as Item & { id: string; name: string };
    const botSecret = domains.handlers['bots.save']!({
      name: 'Private Bot',
      role: 'Private',
      permissionPolicy: 'trusted',
    }) as Item & { id: string; name: string };
    const groupChat = domains.handlers['groupChats.save']!({
      name: 'Shared Workspace Group',
      memberBotIds: [botA.id, botSecret.id],
      leadBotId: botA.id,
    }) as GroupChat;
    const session = domains.handlers['groupChats.sessions.create']!({
      groupChatId: groupChat.id,
      title: 'Main Topic',
      visibility: 'shared',
    }) as GroupSession;
    store.put(STORE_TABLES.projects, {
      id: 'prj-shared',
      version: 1,
      name: 'Project Beta',
      rootPath: realpathSync(dir),
      leadBotId: botA.id,
      memberBotIds: [botA.id],
      groupChatIds: [groupChat.id],
      archived: false,
    });
    const guest = aclStore.savePrincipal({
      displayName: 'Member B',
      preset: 'family',
      bots: { grants: { [botA.id]: 'chat_shared' } },
      groups: { grants: { [groupChat.id]: 'chat_shared' } },
      projects: {
        grants: { 'prj-shared': 'collaborate' },
        scopes: { 'prj-shared': { conversationMode: 'shared' } },
      },
    });
    const guestPolicy = aclStore.resolvePolicy(guest.id);

    // 1. P0-1: Guest turn fails -> Owner MUST NOT be able to retry guest's failed run (prevents guest-to-owner lane escalation).
    const guestSend = domains.handlers['groupChats.send']!({
      groupChatId: groupChat.id,
      groupSessionId: session.id,
      requestId: 'req-guest-fail',
      text: 'Guest prompt that should stay on guest lane',
      origin: { kind: 'remote_mobile', principalId: guest.id },
      __callerPolicy: guestPolicy,
    }) as { runIds: string[]; messageId: string };
    const guestRun = store.get<Run>(STORE_TABLES.runs, guestSend.runIds[0]!)!;
    const guestFailedRun: Run = {
      ...guestRun,
      status: 'failed',
      error: 'MODEL_TOOL_DENIED',
      endedAt: Date.now() - 20_000,
    };
    store.put(STORE_TABLES.runs, guestFailedRun);

    const ownerPageWithGuestFail = domains.handlers['groupChats.messages.page']!({
      groupChatId: groupChat.id,
      groupSessionId: session.id,
    }) as { failedRuns?: Array<Run & { retryable?: boolean }> };
    const guestFailOnOwnerPage = ownerPageWithGuestFail.failedRuns?.find((r) => r.id === guestFailedRun.id);
    assert.equal(guestFailOnOwnerPage?.retryable, false, 'owner must see retryable=false for guest failed run');

    assert.throws(
      () =>
        domains.handlers['groupChats.retry']!({
          runId: guestFailedRun.id,
          requestId: 'req-owner-escalate-retry',
        }),
      (err: unknown) => err instanceof HostError && err.code === 'ACL_FORBIDDEN',
      'owner retrying guest failed run must throw ACL_FORBIDDEN',
    );

    const adapters = createHostInboxAdapters({
      store,
      domains,
      remoteAcl: aclStore,
      getRemoteService: () => undefined,
      invokeAction: async (action, input) => {
        const handler = domains.handlers[action];
        if (!handler) return { ok: false, error: { code: 'UNKNOWN_ACTION' } };
        return { ok: true, value: await handler(input) };
      },
      warn: () => {},
    });
    const guestInboxItem = collectGroupAndScheduleRunFailures(
      {
        store,
        activeBotIds: new Set([botA.id, botSecret.id]),
        activeGroupIds: new Set([groupChat.id]),
        botNames: new Map([
          [botA.id, botA.name],
          [botSecret.id, botSecret.name],
        ]),
        groupNames: new Map([[groupChat.id, groupChat.name]]),
        nowMs: Date.now(),
      } as never,
      [guestFailedRun],
    ).find((it) => it.payload.runId === guestFailedRun.id) as UnifiedInboxItem;
    assert.ok(guestInboxItem);
    assert.equal(
      adapters.authorize!.canActOnItem('owner', 'retry_run', guestInboxItem),
      false,
      'inbox adapter must block owner from retrying guest failed run',
    );
    assert.equal(
      adapters.authorize!.canActOnItem(guest.id, 'retry_run', guestInboxItem),
      true,
      'inbox adapter must allow originating guest to retry their own failed run',
    );

    // 2. P0-2: 10 newer owner/hidden-BOT failures MUST NOT evict the guest's own failed run OR leak owner reasoning/steps.
    for (let i = 0; i < 10; i += 1) {
      const ownerTurn = domains.handlers['groupChats.send']!({
        groupChatId: groupChat.id,
        groupSessionId: session.id,
        requestId: `req-owner-noise-${i}`,
        text: `Owner noise ${i}`,
        origin: { kind: 'desktop', principalId: 'owner' },
      }) as { runIds: string[] };
      const r = store.get<Run>(STORE_TABLES.runs, ownerTurn.runIds[0]!)!;
      store.put(STORE_TABLES.runs, {
        ...r,
        status: 'failed',
        error: 'MODEL_PROVIDER_FAILED',
        reasoning: `OWNER_SECRET_REASONING_${i}`,
        steps: [
          {
            id: `owner-step-${i}`,
            kind: 'tool',
            name: 'read_file',
            label: '/Users/owner/private/secret.txt',
            status: 'confirmed',
            startedAt: Date.now() - 5000 + i,
            endedAt: Date.now() - 4000 + i,
          },
        ],
        createdAt: Date.now() + 1000 + i,
        endedAt: Date.now() + 2000 + i,
      } satisfies Run);
    }
    const guestOwnPage = domains.handlers['groupChats.messages.page']!({
      groupChatId: groupChat.id,
      groupSessionId: session.id,
      origin: { kind: 'remote_mobile', principalId: guest.id },
    }) as { failedRuns?: Array<Run & { retryable?: boolean }> };
    assert.equal(
      guestOwnPage.failedRuns?.length,
      1,
      'guest must see only their own failed run, not evicted by 10 owner fails',
    );
    assert.equal(guestOwnPage.failedRuns?.[0]?.id, guestFailedRun.id);
    assert.equal(guestOwnPage.failedRuns?.[0]?.retryable, true);
    assert.equal(
      JSON.stringify(guestOwnPage.failedRuns).includes('OWNER_SECRET_REASONING'),
      false,
      'owner reasoning must never leak to guest page',
    );

    // 3. P0-5: Dismissing a non-latest-round failed run persists via grouprun:<runId> without colliding with another round.
    const inbox = createUnifiedInbox({ store, adapters });
    const round1OwnerSend = domains.handlers['groupChats.send']!({
      groupChatId: groupChat.id,
      groupSessionId: session.id,
      requestId: 'req-r1-dismiss',
      text: 'Round 1 prompt',
      origin: { kind: 'desktop', principalId: 'owner' },
    }) as { runIds: string[] };
    const r1Run = store.get<Run>(STORE_TABLES.runs, round1OwnerSend.runIds[0]!)!;
    const r1Failed: Run = {
      ...r1Run,
      status: 'failed',
      error: 'MODEL_PROVIDER_FAILED',
      createdAt: Date.now() + 5000,
      endedAt: Date.now() + 5500,
    };
    store.put(STORE_TABLES.runs, r1Failed);

    const round2OwnerSend = domains.handlers['groupChats.send']!({
      groupChatId: groupChat.id,
      groupSessionId: session.id,
      requestId: 'req-r2-latest',
      text: 'Round 2 prompt',
      origin: { kind: 'desktop', principalId: 'owner' },
    }) as { runIds: string[] };
    const r2Run = store.get<Run>(STORE_TABLES.runs, round2OwnerSend.runIds[0]!)!;
    const r2Failed: Run = {
      ...r2Run,
      status: 'failed',
      error: 'MODEL_PROVIDER_FAILED',
      createdAt: Date.now() + 6000,
      endedAt: Date.now() + 6500,
    };
    store.put(STORE_TABLES.runs, r2Failed);

    // Dismiss ONLY the older non-latest round r1Failed using per-run item ID.
    const dismissRes = (await inbox.handlers['inbox.dismiss']!({
      itemIds: [`failed_bot_turn:grouprun:${r1Failed.id}`],
    })) as { dismissedIds: string[]; skippedIds: string[] };
    assert.equal(dismissRes.dismissedIds.length, 1, 'non-latest round dismiss must persist, not skip');
    // Calling collectSnapshot() (as the Desktop Sidebar does immediately after dismiss) must NOT prune grouprun receipts!
    const snapAfterR1Dismiss = inbox.collectSnapshot({ principalId: 'owner' });
    assert.equal(isFailedRunDismissed(store, 'owner', r1Failed), true, 'r1 dismiss must survive collectSnapshot()');
    assert.equal(isFailedRunDismissed(store, 'owner', r2Failed), false, 'dismissing round 1 must not hide round 2');
    assert.ok(
      snapAfterR1Dismiss.items.some((it) => it.payload.runId === r2Failed.id),
      'round 2 latest failure must remain visible in Unified Inbox after dismissing round 1',
    );

    // 4. P0-3: Project auto-rollover for guest MUST NOT leak owner botCompactions or hidden BOT summaries.
    const currentSess = store.get<GroupSession>(STORE_TABLES.group_sessions, session.id)!;
    store.put(STORE_TABLES.group_sessions, {
      ...currentSess,
      projectId: 'prj-shared',
      botCompactions: {
        [botA.id]: { summary: 'OWNER_PRIVATE_COMPACTION_SUMMARY', coveredUntilSeq: 1, updatedAt: Date.now() },
        [botSecret.id]: { summary: 'HIDDEN_BOT_SECRET_SUMMARY', coveredUntilSeq: 1, updatedAt: Date.now() },
      },
      guestBotCompactions: {
        [guest.id]: {
          [botSecret.id]: { summary: 'HIDDEN_BOT_GUEST_SUMMARY', coveredUntilSeq: 1, updatedAt: Date.now() },
          [botA.id]: { summary: 'GUEST_SAFE_SUMMARY', coveredUntilSeq: 1, updatedAt: Date.now() },
        },
      },
    } satisfies GroupSession);
    let capturedHandoffText = '';
    const updatedSessionForRollover = store.get<GroupSession>(STORE_TABLES.group_sessions, session.id)!;
    const rollover = maybeAutoRolloverGroupSession({
      store,
      groupChat,
      existingSession: updatedSessionForRollover,
      session: updatedSessionForRollover,
      input: {},
      principalId: guest.id,
      callerPolicy: guestPolicy,
      defaultVisibility: 'shared',
      newSessionTitle: 'Rolled Topic',
      nowMs: Date.now() + 48 * 60 * 60 * 1000,
      listMessages: (sid) =>
        store
          .list<GroupMessage>(STORE_TABLES.group_messages)
          .filter((m) => m.groupSessionId === sid)
          .sort((a, b) => a.seq - b.seq),
      createSessionRecord: (_gcId, title, _ownerPrincipalId, visibility, meta) =>
        domains.handlers['groupChats.sessions.create']!({
          groupChatId: groupChat.id,
          title,
          projectId: meta?.projectId,
          visibility,
        }) as GroupSession,
      writeHandoffMessage: (nextSess, text) => {
        capturedHandoffText = text;
        store.put(STORE_TABLES.group_messages, {
          id: `handoff-${nextSess.id}`,
          version: 1,
          groupChatId: groupChat.id,
          groupSessionId: nextSess.id,
          seq: 1,
          sender: { kind: 'system', displayName: 'System' },
          systemEvent: 'handoff',
          text,
          createdAt: Date.now(),
        } as GroupMessage);
      },
      reloadSession: (sid) => store.get<GroupSession>(STORE_TABLES.group_sessions, sid)!,
    });
    assert.equal(
      rollover.rolledOverFromSessionId,
      session.id,
      'guest rollover should trigger after daily idle threshold',
    );
    assert.ok(capturedHandoffText.includes('GUEST_SAFE_SUMMARY'));
    assert.equal(capturedHandoffText.includes('OWNER_PRIVATE_COMPACTION_SUMMARY'), false);
    assert.equal(capturedHandoffText.includes('HIDDEN_BOT_SECRET_SUMMARY'), false);
    assert.equal(capturedHandoffText.includes('HIDDEN_BOT_GUEST_SUMMARY'), false);

    // 5. P1-1: Session snapshot cleanup removes both owner and `:guest:<principalId>` scoped snapshots.
    const guestLaneKey = `${session.id}:guest:${guest.id}`;
    store.put(STORE_TABLES.workspace_doc_snapshots, {
      id: `ws-snap-guest`,
      version: 1,
      sessionId: guestLaneKey,
      workspaceKey: dir,
      renderedPrompt: 'snapshot',
      createdAt: Date.now(),
    });
    store.put(STORE_TABLES.memory_session_snapshots, {
      id: `mem-snap-guest`,
      version: 1,
      sessionId: guestLaneKey,
      botId: botA.id,
      renderedPrompt: 'snapshot',
      createdAt: Date.now(),
    });
    removeSessionWorkspaceDocSnapshots(store, session.id);
    removeSessionMemorySnapshots(store, session.id);
    assert.equal(
      store
        .list<Item & { sessionId: string }>(STORE_TABLES.workspace_doc_snapshots)
        .some((r) => r.sessionId === guestLaneKey),
      false,
      'guest workspace snapshot must be deleted with parent group session',
    );
    assert.equal(
      store
        .list<Item & { sessionId: string }>(STORE_TABLES.memory_session_snapshots)
        .some((r) => r.sessionId === guestLaneKey),
      false,
      'guest memory snapshot must be deleted with parent group session',
    );
  } finally {
    await domains.close?.();
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
