import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { makeInboxItemId, type UnifiedInboxItem } from '@tidehand/remote-protocol';
import type { Item, Run } from '../../shared/host';
import { isFailedRunDismissed } from '../../shared/inbox-triage-state';
import { STORE_TABLES } from '../../shared/store-tables';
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
      name: 'Invest Room',
      memberBotIds: [botA.id, botB.id],
      leadBotId: botA.id,
    }) as GroupChat;
    const session = domains.handlers['groupChats.sessions.create']!({
      groupChatId: groupChat.id,
      title: 'Main Thread',
    }) as GroupSession;

    // Bind group to a shared project for a family member.
    store.put(STORE_TABLES.projects, {
      id: 'prj-invest',
      version: 1,
      name: 'Invest',
      rootPath: dir,
      leadBotId: botA.id,
      memberBotIds: [botA.id],
      groupChatIds: [groupChat.id],
      archived: false,
    });
    const guest = aclStore.savePrincipal({
      displayName: 'MT',
      preset: 'family',
      bots: { grants: { [botA.id]: 'chat_shared' } },
      groups: { grants: { [groupChat.id]: 'chat_shared' } },
      projects: {
        grants: { 'prj-invest': 'collaborate' },
        scopes: { 'prj-invest': { conversationMode: 'shared' } },
      },
    });

    // 1. Owner sees sharingSummary on groupChats.get and groupChats.list; guest ACL filter strips it.
    const ownerGet = domains.handlers['groupChats.get']!({ groupChatId: groupChat.id }) as GroupChat;
    assert.equal(ownerGet.sharingSummary?.isShared, true);
    assert.ok(
      ownerGet.sharingSummary?.sources.some((s) => s.kind === 'project_shared' && s.projectName === 'Invest'),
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
          label: 'GET invest.example.com',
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

    // Guest ACL filter drops unauthorized botHidden's failed run.
    const guestPolicy = aclStore.resolvePolicy(guest.id);
    const guestPage = enforcer.filterRpcResult(
      guestPolicy,
      'groupChats.messages.page',
      { groupChatId: groupChat.id, groupSessionId: session.id },
      ownerPage,
    ) as { failedRuns?: Array<{ id: string }> };
    assert.equal(guestPage.failedRuns?.length, 1);
    assert.equal(guestPage.failedRuns?.[0]?.id, failedRunA.id);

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
