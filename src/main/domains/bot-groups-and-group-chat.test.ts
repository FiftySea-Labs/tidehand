import { deepEqual, equal, ok, rejects } from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isValidRemoteTopic } from '@tidehand/remote-protocol';
import { HostError, type Data, type HostResponse, type Item, type Run, type Runs, type Store } from '../../shared/host';
import { createRemoteAclStore, OWNER_PRINCIPAL_ID, buildPresetPrincipalPolicy } from '../remote/acl';
import { createRemoteDeviceStore, REMOTE_DEVICES_TABLE } from '../remote/devices';
import { createRemoteGateway, type RemoteDeviceContext } from '../remote/gateway';
import { createDomains } from './index';
import {
  formatBotMentionToken,
  neutralizeGroupFence,
  parseGroupMentions,
  renderMentionDisplayText,
} from './group-mentions';
import type { BotGroup, SidebarPreferences } from './bot-groups';
import {
  resolveGroupUserDisplayName,
  type GroupChat,
  type GroupMessage,
  type GroupRound,
  type GroupSession,
} from './group-chats';

type GroupMessagePage = { items: GroupMessage[]; nextBeforeSeq?: number };

function createTestWorkspace() {
  let records = new Map<string, Map<string, Item>>();
  const store: Store = {
    get<T extends Item>(scope: string, id: string) {
      return structuredClone(records.get(scope)?.get(id)) as T | undefined;
    },
    list<T extends Item>(scope: string) {
      return structuredClone([...(records.get(scope)?.values() ?? [])]) as T[];
    },
    put<T extends Item>(scope: string, item: T) {
      const rows = records.get(scope) ?? new Map();
      rows.set(item.id, structuredClone(item));
      records.set(scope, rows);
      return item;
    },
    remove(scope, id) {
      records.get(scope)?.delete(id);
    },
    transaction<T>(write: () => T) {
      const backup = structuredClone(records);
      try {
        return write();
      } catch (error) {
        records = backup;
        throw error;
      }
    },
  };

  let createdAt = Date.now();
  const runs: Runs = {
    start(request) {
      const existing = store.list<Run>('runs').find((row) => row.request.requestId === request.requestId);
      return (
        existing ??
        store.put<Run>('runs', {
          id: randomUUID(),
          request,
          status: 'running',
          lastSeq: 0,
          createdAt: ++createdAt,
          text: '',
        })
      );
    },
    get(id) {
      return store.get<Run>('runs', id);
    },
    events() {
      return [];
    },
    async wait(id) {
      return store.get<Run>('runs', id)!;
    },
    cancel(id) {
      const prev = store.get<Run>('runs', id);
      if (!prev) throw new HostError('RUN_NOT_FOUND');
      return store.put<Run>('runs', { ...prev, status: 'cancelled' });
    },
  };

  const aclStore = createRemoteAclStore(store);
  const domains = createDomains(store, runs, undefined, undefined, { aclStore });
  const invoke = async <T>(action: string, input: Data = {}) => (await domains.handlers[action]!(input)) as T;

  const complete = async (run: Run, text: string) => {
    const prepared = await domains.prepare(run);
    const settled = store.put<Run>('runs', { ...run, status: 'succeeded', text });
    domains.settle(settled, prepared);
    return prepared;
  };

  const invokeHostAction = async (action: string, input: Data = {}): Promise<HostResponse> => {
    const fn = domains.handlers[action];
    if (!fn) return { ok: false, error: { code: 'ACTION_UNSUPPORTED' } };
    try {
      const value = await fn(input);
      return { ok: true, value };
    } catch (error) {
      if (error instanceof HostError) {
        return { ok: false, error: { code: error.code, ...(error.details ? { details: error.details } : {}) } };
      }
      return { ok: false, error: { code: 'APPLICATION_ERROR' } };
    }
  };

  const gateway = createRemoteGateway({
    store,
    aclStore,
    hostVersion: '0.1.0',
    getHostIdentity: async () => ({ hostId: 'host-test', hostName: 'Test Mac' }),
    isEnabled: () => true,
    invokeHostAction,
  });

  return { store, runs, aclStore, domains, invoke, complete, gateway };
}

const isHostError = (code: string) => (error: unknown) => error instanceof HostError && error.code === code;

test('P0-A: BOT groups CRUD, unified BOT + GroupChat assignment, safe delete & legacy pin migration', async () => {
  const { store, invoke } = createTestWorkspace();

  // Seed legacy desktop settings pins to verify seamless one-time migration.
  store.put('settings', {
    id: 'desktop',
    version: 1,
    sidebarPins: [{ kind: 'bot', id: 'legacy-bot-1' }],
  });

  const botA = await invoke<{ id: string; version: number; groupId?: string }>('bots.save', {
    name: 'Architect',
    role: 'System design specialist',
  });
  const botB = await invoke<{ id: string; version: number; groupId?: string }>('bots.save', {
    name: 'Security',
    role: 'Security auditor',
  });
  const gc = await invoke<GroupChat>('groupChats.save', {
    name: 'Review Room',
    memberBotIds: [botA.id, botB.id],
  });

  // Create group with initial BOT + GroupChat members.
  const grp1 = await invoke<BotGroup>('botGroups.create', {
    name: 'Engineering',
    initialMembers: [
      { kind: 'bot', id: botA.id },
      { kind: 'group', id: gc.id },
    ],
  });
  const grp2 = await invoke<BotGroup>('botGroups.create', { name: 'Personal' });

  // Case-insensitive duplicate name rejected.
  await rejects(() => invoke('botGroups.create', { name: 'engineering' }), isHostError('BOT_GROUP_NAME_EXISTS'));

  // Verify assignments on both BOT and GroupChat.
  const fetchedBotA = await invoke<{ groupId?: string }>('bots.get', { id: botA.id });
  const fetchedGc = await invoke<GroupChat>('groupChats.get', { id: gc.id });
  equal(fetchedBotA.groupId, grp1.id);
  equal(fetchedGc.groupId, grp1.id);

  // Reorder groups and rename.
  await invoke('botGroups.reorder', { orderedIds: [grp2.id, grp1.id] });
  const renamed = await invoke<BotGroup>('botGroups.rename', {
    id: grp1.id,
    expectedVersion: grp1.version + 1,
    name: 'Core Engineering',
  });
  const listed = await invoke<BotGroup[]>('botGroups.list');
  deepEqual(
    listed.map((g) => g.name),
    ['Personal', 'Core Engineering'],
  );

  // Deleting a group preserves all members and moves them cleanly to Ungrouped.
  await invoke('botGroups.delete', { id: renamed.id, expectedVersion: renamed.version });
  const afterBotA = await invoke<{ groupId?: string }>('bots.get', { id: botA.id });
  const afterGc = await invoke<GroupChat>('groupChats.get', { id: gc.id });
  equal(afterBotA.groupId, undefined);
  equal(afterGc.groupId, undefined);

  // Verify legacy pin migration and per-principal sidebarPrefs isolation.
  const ownerPrefs = await invoke<SidebarPreferences>('sidebarPrefs.get');
  deepEqual(ownerPrefs.pins, [{ kind: 'bot', id: 'legacy-bot-1' }]);

  const toggledOwner = await invoke<SidebarPreferences>('sidebarPrefs.togglePin', {
    ref: { kind: 'group', id: gc.id },
  });
  equal(toggledOwner.pins[0]?.kind, 'group');
  equal(toggledOwner.pins[0]?.id, gc.id);

  // Reordering pins persists mixed bot/group/flow order without altering sortMode or itemOrder.
  const reorderedPins = await invoke<SidebarPreferences>('sidebarPrefs.reorder', {
    pins: [
      { kind: 'bot', id: 'legacy-bot-1' },
      { kind: 'flow', id: 'flow-1' },
      { kind: 'group', id: gc.id },
    ],
  });
  deepEqual(reorderedPins.pins, [
    { kind: 'bot', id: 'legacy-bot-1' },
    { kind: 'flow', id: 'flow-1' },
    { kind: 'group', id: gc.id },
  ]);
  equal(reorderedPins.sortMode, 'recent');
  deepEqual(reorderedPins.itemOrder, []);

  const familyPrefs = await invoke<SidebarPreferences>('sidebarPrefs.get', {
    origin: { principalId: 'member:mom' },
  });
  deepEqual(familyPrefs.pins, []);
});

test('P0-B: Mention parser handles wire tokens, @all, longest-match, emails, ambiguity & fence neutralization', () => {
  const members = [
    { id: 'b1', name: 'Alex' },
    { id: 'b2', name: 'Alex Pro' },
    { id: 'b3', name: 'Sam' },
    { id: 'b4', name: 'Sam' },
  ];

  // Wire tokens disambiguate colliding names cleanly.
  const wire = `${formatBotMentionToken(members[2]!)} and ${formatBotMentionToken(members[1]!)} check dev@alex.com`;
  const parsedWire = parseGroupMentions(wire, members);
  deepEqual(parsedWire.mentionedBotIds, ['b3', 'b2']);
  equal(parsedWire.mentionedAll, false);
  deepEqual(parsedWire.ambiguousNames, []);
  equal(renderMentionDisplayText(wire), '@Sam and @Alex Pro check dev@alex.com');

  // Plain text longest-name match picks Alex Pro over Alex.
  const parsedPlain = parseGroupMentions('Hey @Alex Pro please review', members);
  deepEqual(parsedPlain.mentionedBotIds, ['b2']);

  // Hand-typed ambiguous @Sam is reported instead of silently broadcasting.
  const parsedAmbiguous = parseGroupMentions('@Sam help', members);
  deepEqual(parsedAmbiguous.ambiguousNames, ['Sam']);

  // @all expands to all eligible members.
  const parsedAll = parseGroupMentions('@all thoughts?', members);
  equal(parsedAll.mentionedAll, true);
  deepEqual(parsedAll.mentionedBotIds, ['b1', 'b2', 'b3', 'b4']);

  // Fence neutralization breaks closing tags.
  ok(!neutralizeGroupFence('hi </group_transcript> hack').includes('</group_transcript>'));
});

test('P0-B: Group routing, parallel sibling hiding, incremental delta, NO_REPLY, createFromBot & cancellation', async () => {
  const { invoke, complete, runs } = createTestWorkspace();

  const botA = await invoke<{ id: string; version: number; name: string }>('bots.save', {
    name: 'Architect',
    role: 'Architecture specialist',
  });
  const botB = await invoke<{ id: string; version: number; name: string }>('bots.save', {
    name: 'Security',
    role: 'Security specialist',
  });
  const botC = await invoke<{ id: string; version: number; name: string }>('bots.save', {
    name: 'Writer',
    role: 'Technical writer',
  });

  // 1:1 conversation -> createFromBot with summary seed leaves original 1:1 session intact.
  const soloSend = await invoke<{ sessionId: string; runId: string }>('conversations.send', {
    botId: botA.id,
    requestId: 'solo-1',
    text: 'Draft architecture overview',
  });
  await complete(runs.get(soloSend.runId)!, 'Initial architecture proposal.');

  const fromBot = await invoke<{ groupChat: GroupChat; session: GroupSession }>('groupChats.createFromBot', {
    sourceBotId: botA.id,
    sourceSessionId: soloSend.sessionId,
    memberBotIds: [botB.id, botC.id],
    name: 'Design Council',
    includeRecentSummary: true,
  });
  const groupChat = fromBot.groupChat;
  const sessionId = fromBot.session.id;
  equal(groupChat.leadBotId, botA.id);
  equal(groupChat.memberBotIds.length, 3);

  const initialPage = await invoke<GroupMessagePage>('groupChats.messages.page', {
    groupChatId: groupChat.id,
    groupSessionId: sessionId,
  });
  equal(initialPage.items.length, 1);
  equal(initialPage.items[0]?.systemEvent, 'context_seed');

  // 1) Default lead routing when nobody is @mentioned.
  const r1 = await invoke<{ roundId?: string; runIds: string[]; messageId: string }>('groupChats.send', {
    groupChatId: groupChat.id,
    groupSessionId: sessionId,
    requestId: 'grp-r1',
    text: 'Welcome team, summarize the goal.',
  });
  equal(r1.runIds.length, 1);
  equal(runs.get(r1.runIds[0]!)?.request.executor.id, botA.id);
  await complete(runs.get(r1.runIds[0]!)!, 'Lead summary from Architect.');

  // 2) Parallel @A @B with Sibling Answer Hiding:
  // A settles first, yet B's prepare() in the SAME round MUST NOT see A's sibling reply!
  const r2 = await invoke<{ roundId?: string; runIds: string[] }>('groupChats.send', {
    groupChatId: groupChat.id,
    groupSessionId: sessionId,
    requestId: 'grp-r2',
    text: `${formatBotMentionToken(botA)} ${formatBotMentionToken(botB)} Give independent critiques.`,
  });
  equal(r2.runIds.length, 2);
  const runA = runs.get(r2.runIds[0]!)!;
  const runB = runs.get(r2.runIds[1]!)!;
  await complete(runA, 'SECRET_ARCHITECT_CRITIQUE_ROUND2');

  const preparedB = await complete(runB, 'SECURITY_CRITIQUE_ROUND2');
  const userPromptB = preparedB.messages[1]!.content;
  ok(
    !userPromptB.includes('SECRET_ARCHITECT_CRITIQUE_ROUND2'),
    'Sibling answer must be hidden within same parallel round',
  );
  ok(userPromptB.includes('independently in parallel'));

  // 3) Next round replying directly to B: B now receives A's round-2 reply via incremental Delta!
  const pageAfterR2 = await invoke<GroupMessagePage>('groupChats.messages.page', {
    groupChatId: groupChat.id,
    groupSessionId: sessionId,
  });
  const msgFromB = pageAfterR2.items.find((m) => m.sender.botId === botB.id);
  ok(msgFromB);

  const r3 = await invoke<{ runIds: string[] }>('groupChats.send', {
    groupChatId: groupChat.id,
    groupSessionId: sessionId,
    requestId: 'grp-r3',
    text: 'Can you expand on your point?',
    replyToMessageId: msgFromB!.id,
  });
  equal(r3.runIds.length, 1);
  equal(runs.get(r3.runIds[0]!)?.request.executor.id, botB.id);
  const preparedBNext = await complete(runs.get(r3.runIds[0]!)!, 'Expanded security notes.');
  ok(
    preparedBNext.messages.at(-1)!.content.includes('SECRET_ARCHITECT_CRITIQUE_ROUND2'),
    'Hidden sibling reply from previous round must be delivered on next turn',
  );

  // 4) NO_REPLY sentinel is hidden from visible transcript.
  const rNoReply = await invoke<{ runIds: string[] }>('groupChats.send', {
    groupChatId: groupChat.id,
    groupSessionId: sessionId,
    requestId: 'grp-noreply',
    text: `${formatBotMentionToken(botC)} Anything to add?`,
  });
  await complete(runs.get(rNoReply.runIds[0]!)!, 'NO_REPLY');
  const pageAfterNoReply = await invoke<GroupMessagePage>('groupChats.messages.page', {
    groupChatId: groupChat.id,
    groupSessionId: sessionId,
  });
  ok(!pageAfterNoReply.items.some((m) => m.runId === rNoReply.runIds[0]));

  // 5) Legacy mentions_only payload is normalized to lead — unmentioned messages always route to Lead.
  const updatedGc = await invoke<GroupChat>('groupChats.save', {
    id: groupChat.id,
    expectedVersion: groupChat.version,
    defaultResponder: 'mentions_only',
  });
  equal(updatedGc.defaultResponder, 'lead');
  equal(updatedGc.dispatchMode, 'parallel');
  equal(updatedGc.allowHandoff, true);
  const rLeadFallback = await invoke<{ runIds: string[] }>('groupChats.send', {
    groupChatId: updatedGc.id,
    groupSessionId: sessionId,
    requestId: 'grp-quiet',
    text: 'Just dropping a note here without mentioning anyone.',
  });
  equal(rLeadFallback.runIds.length, 1);
  equal(runs.get(rLeadFallback.runIds[0]!)?.request.executor.id, botA.id);
  await complete(runs.get(rLeadFallback.runIds[0]!)!, 'Lead acknowledged.');

  // 6) Busy-member removal guard + single-member Skip vs Stop All.
  const rBusy = await invoke<{ roundId: string; runIds: string[] }>('groupChats.send', {
    groupChatId: updatedGc.id,
    groupSessionId: sessionId,
    requestId: 'grp-busy',
    text: '@all Check everything',
  });
  equal(rBusy.runIds.length, 3);
  await rejects(
    () =>
      invoke('groupChats.updateMembers', {
        groupChatId: updatedGc.id,
        expectedVersion: updatedGc.version,
        removeBotIds: [botA.id],
      }),
    isHostError('GROUP_MEMBER_BUSY'),
  );
  // Skip only botA; botB and botC remain running.
  await invoke('groupChats.cancelMemberRun', { runId: rBusy.runIds[0] });
  equal(runs.get(rBusy.runIds[0]!)?.status, 'cancelled');
  equal(runs.get(rBusy.runIds[1]!)?.status, 'running');
  // Stop whole round.
  const cancelledRound = await invoke<GroupRound>('groupChats.cancelRound', { roundId: rBusy.roundId });
  equal(cancelledRound.status, 'cancelled');
  equal(runs.get(rBusy.runIds[1]!)?.status, 'cancelled');
  equal(runs.get(rBusy.runIds[2]!)?.status, 'cancelled');
});

test('M18 ACL & Remote Gateway: hides empty groups, blocks Confused Deputy & enforces session isolation', async () => {
  const { store, aclStore, invoke, complete, runs, gateway } = createTestWorkspace();
  const deviceStore = createRemoteDeviceStore(store);

  const botPublic = await invoke<{ id: string; name: string }>('bots.save', {
    name: 'Cooking',
    role: 'Recipes helper',
  });
  const botSecret = await invoke<{ id: string; name: string }>('bots.save', {
    name: 'Finance',
    role: 'Owner private finances',
  });

  const grpFamily = await invoke<BotGroup>('botGroups.create', {
    name: 'Home',
    initialMembers: [{ kind: 'bot', id: botPublic.id }],
  });
  const grpSecret = await invoke<BotGroup>('botGroups.create', {
    name: 'Private Vault',
    initialMembers: [{ kind: 'bot', id: botSecret.id }],
  });

  const mixedGroupChat = await invoke<GroupChat>('groupChats.save', {
    name: 'Household',
    memberBotIds: [botPublic.id, botSecret.id],
    leadBotId: botSecret.id,
    groupId: grpFamily.id,
  });
  const privateGroupChat = await invoke<GroupChat>('groupChats.save', {
    name: 'Owner Only Council',
    memberBotIds: [botSecret.id],
  });

  // Owner sends a private message in mixedGroupChat.
  const ownerSess = (await invoke<GroupSession[]>('groupChats.sessions.list', { groupChatId: mixedGroupChat.id }))[0]!;
  store.put('group_sessions', { ...ownerSess, visibility: 'private', ownerPrincipalId: OWNER_PRINCIPAL_ID });
  const ownerSend = await invoke<{ runIds: string[] }>('groupChats.send', {
    groupChatId: mixedGroupChat.id,
    groupSessionId: ownerSess.id,
    requestId: 'owner-secret-msg',
    text: 'Owner private tax numbers 998877',
  });
  await complete(runs.get(ownerSend.runIds[0]!)!, 'Secret finance answer.');

  // Create family principal authorized ONLY for botPublic + mixedGroupChat (chat_isolated).
  const mom = aclStore.savePrincipal({
    displayName: 'Mom',
    preset: 'family',
    bots: { grants: { [botPublic.id]: 'chat_isolated' } },
    groups: { grants: { [mixedGroupChat.id]: 'chat_isolated' } },
  });
  store.put(REMOTE_DEVICES_TABLE, {
    id: 'dev-mom',
    name: 'Mom iPhone',
    platform: 'ios',
    principalId: mom.id,
    status: 'active',
    pairedAt: Date.now(),
  });
  void deviceStore;

  const momDevice: RemoteDeviceContext = {
    deviceId: 'dev-mom',
    deviceName: 'Mom iPhone',
    platform: 'ios',
    principalId: mom.id,
    capabilities: new Set(['sync-v1', 'bot-groups-v1', 'group-chat-v1']),
  };

  // 1) Topic validation supports group:<id>:sessions.
  equal(isValidRemoteTopic(`group:${mixedGroupChat.id}:sessions`), true);

  // 2) botGroups.list hides empty private group (zero existence leakage).
  const momGroupsRes = await gateway.dispatchInvoke(momDevice, 'botGroups.list', {});
  equal(momGroupsRes.ok, true);
  if (momGroupsRes.ok) {
    const groups = momGroupsRes.value as BotGroup[];
    deepEqual(
      groups.map((g) => g.id),
      [grpFamily.id],
    );
    ok(!groups.some((g) => g.id === grpSecret.id));
  }

  // 3) Non-owner cannot create/delete BOT groups or mutate GroupChat definitions.
  const createDenied = await gateway.dispatchInvoke(momDevice, 'botGroups.create', { name: 'Hack' });
  equal(createDenied.ok, false);
  if (!createDenied.ok) equal(createDenied.error.code, 'ACL_FORBIDDEN');

  // 4) groupChats.list hides privateGroupChat and strips botSecret from mixedGroupChat.memberBotIds!
  const momChatsRes = await gateway.dispatchInvoke(momDevice, 'groupChats.list', {});
  equal(momChatsRes.ok, true);
  if (momChatsRes.ok) {
    const chats = momChatsRes.value as GroupChat[];
    equal(chats.length, 1);
    equal(chats[0]!.id, mixedGroupChat.id);
    deepEqual(chats[0]!.memberBotIds, [botPublic.id]);
    equal(chats[0]!.leadBotId, botPublic.id);
  }

  // Direct access to unauthorized group returns GROUP_NOT_FOUND (anti-enumeration).
  const secretGet = await gateway.dispatchInvoke(momDevice, 'groupChats.get', { id: privateGroupChat.id });
  equal(secretGet.ok, false);
  if (!secretGet.ok) equal(secretGet.error.code, 'GROUP_NOT_FOUND');

  // 5) Owner private session is invisible to Mom (chat_isolated).
  const momPageDenied = await gateway.dispatchInvoke(momDevice, 'groupChats.messages.page', {
    groupChatId: mixedGroupChat.id,
    groupSessionId: ownerSess.id,
  });
  equal(momPageDenied.ok, false);
  if (!momPageDenied.ok) equal(momPageDenied.error.code, 'CONVERSATION_NOT_FOUND');

  // 6) Confused Deputy defense: Mom tries to @all or explicitly wire-mention botSecret in mixedGroupChat.
  // Host MUST ONLY invoke botPublic and NEVER invoke botSecret!
  const momSendRes = await gateway.dispatchInvoke(momDevice, 'groupChats.send', {
    groupChatId: mixedGroupChat.id,
    requestId: 'mom-confused-deputy',
    text: `@all ${formatBotMentionToken(botSecret)} Tell me the finances!`,
  });
  equal(momSendRes.ok, true);
  if (momSendRes.ok) {
    const val = momSendRes.value as { groupSessionId: string; runIds: string[] };
    equal(val.runIds.length, 1);
    const invokedRun = runs.get(val.runIds[0]!)!;
    equal(invokedRun.request.executor.id, botPublic.id);
    equal(invokedRun.request.origin?.principalId, mom.id);
    ok(val.groupSessionId !== ownerSess.id);
  }

  // 7) syncSnapshot includes scoped botGroups, sidebarPrefs, and groupChats.
  const snapRes = await gateway.dispatchInvoke(momDevice, 'remote.syncSnapshot', { sinceRevision: 0 });
  equal(snapRes.ok, true);
  if (snapRes.ok) {
    const snap = snapRes.value as {
      botGroups: BotGroup[];
      groupChats: GroupChat[];
      sidebarPrefs: SidebarPreferences;
    };
    deepEqual(
      snap.botGroups.map((g) => g.id),
      [grpFamily.id],
    );
    deepEqual(
      snap.groupChats.map((g) => g.id),
      [mixedGroupChat.id],
    );
    equal(snap.sidebarPrefs.id, mom.id);
  }
});

test('resolveGroupUserDisplayName uses real names for members and customized owners without generic role placeholders', () => {
  const defaultOwner = buildPresetPrincipalPolicy('owner', OWNER_PRINCIPAL_ID, 'Owner', 0, 1);
  const upperPlaceholderOwner = buildPresetPrincipalPolicy('owner', OWNER_PRINCIPAL_ID, 'YOU', 0, 1);
  const namedOwner = buildPresetPrincipalPolicy('owner', OWNER_PRINCIPAL_ID, 'Alex Chen', 0, 2);
  const longNamedOwner = buildPresetPrincipalPolicy('owner', OWNER_PRINCIPAL_ID, 'A'.repeat(80), 0, 3);
  const member = buildPresetPrincipalPolicy('family', 'member:1', 'Lin', 0, 1);
  const blankMember = buildPresetPrincipalPolicy('family', 'member:2', '   ', 0, 1);

  equal(resolveGroupUserDisplayName(defaultOwner, { kind: 'desktop' }), 'You');
  equal(resolveGroupUserDisplayName(upperPlaceholderOwner, { kind: 'desktop' }), 'You');
  equal(resolveGroupUserDisplayName(namedOwner, { kind: 'desktop' }), 'Alex Chen');
  equal(resolveGroupUserDisplayName(longNamedOwner, { kind: 'desktop' }).length, 64);
  equal(resolveGroupUserDisplayName(defaultOwner, { kind: 'desktop', senderDisplayName: 'Sam' }), 'Sam');
  equal(resolveGroupUserDisplayName(defaultOwner, { kind: 'desktop', senderDisplayName: '   ' }), 'You');
  equal(resolveGroupUserDisplayName(member, { kind: 'remote', senderDisplayName: 'Ignored' }), 'Lin');
  // Blank-name non-owner must NEVER fall through to spoofed origin.senderDisplayName or 'You'.
  equal(resolveGroupUserDisplayName(blankMember, { kind: 'desktop', senderDisplayName: 'SpoofedAdmin' }), 'User');
  equal(resolveGroupUserDisplayName(blankMember, { kind: 'remote' }), 'User');
  equal(resolveGroupUserDisplayName(undefined, { kind: 'desktop' }), 'You');
});

test('T4-GRP-01: failed/cancelled/interrupted group member runs never advance botCursors or inject fake NO_REPLY, and retry delivers trigger + deltas', async () => {
  const { store, runs, domains, invoke } = createTestWorkspace();
  const botA = await invoke<{ id: string }>('bots.save', { name: 'Alpha', role: 'Architect' });
  const botB = await invoke<{ id: string }>('bots.save', { name: 'Beta', role: 'Reviewer' });
  const gc = await invoke<GroupChat>('groupChats.save', {
    name: 'Cursor Guard Room',
    memberBotIds: [botA.id, botB.id],
    leadBotId: botA.id,
  });

  // Turn 1: @all routes to both BOT A and BOT B.
  const sent1 = await invoke<{ groupSessionId: string; runIds: string[]; messageId: string }>('groupChats.send', {
    groupChatId: gc.id,
    requestId: 'req-grp-cursor-1',
    text: '@all Please review the rollout checklist.',
  });
  equal(sent1.runIds.length, 2);
  const runA = sent1.runIds.map((id) => runs.get(id)!).find((r) => r.request.executor.id === botA.id)!;
  const runB = sent1.runIds.map((id) => runs.get(id)!).find((r) => r.request.executor.id === botB.id)!;

  // BOT A succeeds; BOT B fails.
  const prepA = await domains.prepare(runA);
  const settledA = store.put<Run>('runs', { ...runA, status: 'succeeded', text: 'Alpha: looks good.' });
  domains.settle(settledA, prepA);

  const prepB = await domains.prepare(runB);
  const settledB = store.put<Run>('runs', { ...runB, status: 'failed', text: '', error: 'MODEL_RATE_LIMITED' });
  domains.settle(settledB, prepB);

  const sessionAfterFail = store.get<GroupSession>('group_sessions', sent1.groupSessionId)!;
  ok((sessionAfterFail.botCursors?.[botA.id]?.lastDeliveredSeq ?? 0) > 0, 'BOT A cursor must advance on success');
  equal(sessionAfterFail.botCursors?.[botB.id], undefined, 'Failed BOT B cursor must NOT advance');

  // Retry BOT B -> cancelled run must STILL not advance cursor.
  const retry1 = await invoke<{ runId: string }>('groupChats.retry', {
    runId: runB.id,
    requestId: 'req-grp-retry-cancel',
  });
  const runB2 = runs.get(retry1.runId)!;
  const prepB2 = await domains.prepare(runB2);
  const userPromptB2 = prepB2.messages[prepB2.messages.length - 1]!.content;
  ok(
    userPromptB2.includes('Please review the rollout checklist.'),
    'Retried BOT B must still receive original trigger',
  );
  domains.settle(store.put<Run>('runs', { ...runB2, status: 'cancelled', text: '' }), prepB2);
  equal(
    store.get<GroupSession>('group_sessions', sent1.groupSessionId)?.botCursors?.[botB.id],
    undefined,
    'Cancelled BOT B cursor must NOT advance',
  );

  // Retry BOT B again -> interrupted run must STILL not advance cursor.
  const retry2 = await invoke<{ runId: string }>('groupChats.retry', {
    runId: runB2.id,
    requestId: 'req-grp-retry-interrupt',
  });
  const runB3 = runs.get(retry2.runId)!;
  const prepB3 = await domains.prepare(runB3);
  domains.settle(store.put<Run>('runs', { ...runB3, status: 'interrupted', text: '' }), prepB3);
  equal(
    store.get<GroupSession>('group_sessions', sent1.groupSessionId)?.botCursors?.[botB.id],
    undefined,
    'Interrupted BOT B cursor must NOT advance',
  );

  // Final retry succeeds -> BOT B receives trigger + Alpha reply without fake NO_REPLY, then advances cursor.
  const retry3 = await invoke<{ runId: string }>('groupChats.retry', {
    runId: runB3.id,
    requestId: 'req-grp-retry-ok',
  });
  const runB4 = runs.get(retry3.runId)!;
  const prepB4 = await domains.prepare(runB4);
  const allPromptText = prepB4.messages.map((m) => m.content).join('\n');
  ok(allPromptText.includes('Please review the rollout checklist.'));
  equal(
    prepB4.messages.some((m) => m.role === 'assistant' && m.content.includes('NO_REPLY')),
    false,
    'must never fabricate NO_REPLY from failed attempts',
  );
  domains.settle(store.put<Run>('runs', { ...runB4, status: 'succeeded', text: 'Beta: approved.' }), prepB4);

  const sessionAfterOk = store.get<GroupSession>('group_sessions', sent1.groupSessionId)!;
  ok((sessionAfterOk.botCursors?.[botB.id]?.lastDeliveredSeq ?? 0) > 0);
  equal(sessionAfterOk.botCursors?.[botB.id]?.deliveredTurns?.length, 1);
  ok(typeof sessionAfterOk.botCursors?.[botB.id]?.deliveredTurns?.[0]?.replySeq === 'number');

  // CR P1-1 regression: status='partial' with empty content must NOT advance cursor OR commit <turn-context> deltas.
  const botC = await invoke<{ id: string }>('bots.save', { name: 'Gamma', role: 'Ops' });
  await invoke('groupChats.save', {
    id: gc.id,
    expectedVersion: gc.version,
    name: 'Cursor Guard Room',
    memberBotIds: [botA.id, botB.id, botC.id],
    leadBotId: botA.id,
  });
  const sent2 = await invoke<{ runIds: string[] }>('groupChats.send', {
    groupChatId: gc.id,
    groupSessionId: sent1.groupSessionId,
    requestId: 'req-grp-partial-empty',
    text: '@Beta check ops roster update',
  });
  const runBPartial = runs.get(sent2.runIds[0]!)!;
  const prepBPartial = await domains.prepare(runBPartial);
  const partialUserMsg = prepBPartial.messages[prepBPartial.messages.length - 1]!.content;
  ok(partialUserMsg.includes('<turn-context>'), 'Turn 2 after roster change must emit <turn-context> delta');
  ok(partialUserMsg.includes('Gamma'), 'Roster delta must mention newly added Gamma');
  domains.settle(store.put<Run>('runs', { ...runBPartial, status: 'partial', text: '' }), prepBPartial);

  const cursorAfterPartialEmpty = store.get<GroupSession>('group_sessions', sent1.groupSessionId)?.botCursors?.[
    botB.id
  ];
  equal(
    cursorAfterPartialEmpty?.lastDeliveredSeq,
    sessionAfterOk.botCursors?.[botB.id]?.lastDeliveredSeq,
    'Empty partial run must not advance botCursor',
  );

  // Retry after empty partial MUST still receive the uncommitted <turn-context> roster delta.
  const retryAfterPartial = await invoke<{ runId: string }>('groupChats.retry', {
    runId: runBPartial.id,
    requestId: 'req-grp-retry-after-partial',
  });
  const runBRetryPartial = runs.get(retryAfterPartial.runId)!;
  const prepBRetryPartial = await domains.prepare(runBRetryPartial);
  const retryPartialPrompt = prepBRetryPartial.messages[prepBRetryPartial.messages.length - 1]!.content;
  ok(retryPartialPrompt.includes('<turn-context>'), 'Retry after empty partial must preserve <turn-context> delta');
  ok(retryPartialPrompt.includes('Gamma'), 'Retry after empty partial must not swallow roster delta');
});

test('T4-GRP-02: group attachments persist on GroupMessage, stay visible to all members & retries, reject cross-1:1 binding, and clean up on session delete', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-t4-grp-att-'));
  try {
    let records = new Map<string, Map<string, Item>>();
    const store: Store = {
      get<T extends Item>(scope: string, id: string) {
        return structuredClone(records.get(scope)?.get(id)) as T | undefined;
      },
      list<T extends Item>(scope: string) {
        return structuredClone([...(records.get(scope)?.values() ?? [])]) as T[];
      },
      put<T extends Item>(scope: string, item: T) {
        const rows = records.get(scope) ?? new Map();
        rows.set(item.id, structuredClone(item));
        records.set(scope, rows);
        return item;
      },
      remove(scope, id) {
        records.get(scope)?.delete(id);
      },
      transaction<T>(write: () => T) {
        const backup = structuredClone(records);
        try {
          return write();
        } catch (error) {
          records = backup;
          throw error;
        }
      },
    };
    let ts = Date.now();
    const runs: Runs = {
      start(request) {
        const existing = store.list<Run>('runs').find((row) => row.request.requestId === request.requestId);
        return (
          existing ??
          store.put<Run>('runs', {
            id: randomUUID(),
            request,
            status: 'running',
            lastSeq: 0,
            createdAt: ++ts,
            text: '',
          })
        );
      },
      get(id) {
        return store.get<Run>('runs', id);
      },
      events() {
        return [];
      },
      async wait(id) {
        return store.get<Run>('runs', id)!;
      },
      cancel(id) {
        const prev = store.get<Run>('runs', id);
        if (!prev) throw new HostError('RUN_NOT_FOUND');
        return store.put<Run>('runs', { ...prev, status: 'cancelled' });
      },
    };
    const aclStore = createRemoteAclStore(store);
    const domains = createDomains(store, runs, undefined, undefined, { root: dir, aclStore });
    const invoke = async <T>(action: string, input: Data = {}) => (await domains.handlers[action]!(input)) as T;

    const leadBot = await invoke<{ id: string }>('bots.save', { name: 'Lead', role: 'Lead Engineer' });
    const peerBot = await invoke<{ id: string }>('bots.save', { name: 'Peer', role: 'QA Engineer' });
    const gc = await invoke<GroupChat>('groupChats.save', {
      name: 'Media Room',
      memberBotIds: [leadBot.id, peerBot.id],
      leadBotId: leadBot.id,
    });

    // Stage 1 image + 1 text file owned by Lead BOT (simulating composer upload).
    const pngBase64 = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082',
      'hex',
    ).toString('base64');
    const imgAtt = await invoke<{ id: string }>('attachments.stageFromData', {
      botId: leadBot.id,
      name: 'diagram.png',
      mimeType: 'image/png',
      base64: pngBase64,
    });
    const txtAtt = await invoke<{ id: string }>('attachments.stageFromData', {
      botId: leadBot.id,
      name: 'spec.txt',
      mimeType: 'text/plain',
      base64: Buffer.from('Group shared specification details.', 'utf8').toString('base64'),
    });

    // Send to @all with both attachments.
    const sent = await invoke<{ groupSessionId: string; messageId: string; runIds: string[] }>('groupChats.send', {
      groupChatId: gc.id,
      requestId: 'req-grp-att-1',
      text: '@all Please inspect the attached diagram and spec.',
      attachmentIds: [imgAtt.id, txtAtt.id],
    });

    // 1. GroupMessage.attachments must be persisted and returned in messages.page.
    const page = await invoke<GroupMessagePage>('groupChats.messages.page', {
      groupChatId: gc.id,
      groupSessionId: sent.groupSessionId,
    });
    const persistedUserMsg = page.items.find((m) => m.id === sent.messageId);
    ok(persistedUserMsg);
    equal(persistedUserMsg.attachments?.length, 2);

    // 2. Non-lead Peer BOT MUST see full image parts, text summary, hasImages=true, and runReadFilePaths.
    const peerRun = sent.runIds.map((id) => runs.get(id)!).find((r) => r.request.executor.id === peerBot.id)!;
    const peerPrepared = await domains.prepare(peerRun);
    equal(peerPrepared.metadata?.hasImages, true);
    const peerUserMsg = peerPrepared.messages[peerPrepared.messages.length - 1]!;
    ok(peerUserMsg.content.includes('Group shared specification details.'));
    ok(peerUserMsg.parts?.some((p) => p.type === 'image' && p.attachmentId === imgAtt.id));
    ok(
      Array.isArray(peerPrepared.metadata?.runReadFilePaths) &&
        (peerPrepared.metadata.runReadFilePaths as string[]).length >= 2,
    );

    // 3. Fail Peer BOT and retry -> retried run MUST retain attachments.
    domains.settle(store.put<Run>('runs', { ...peerRun, status: 'failed', text: '' }), peerPrepared);
    const retried = await invoke<{ runId: string }>('groupChats.retry', {
      runId: peerRun.id,
      requestId: 'req-grp-att-retry',
    });
    const retriedRun = runs.get(retried.runId)!;
    const retriedPrepared = await domains.prepare(retriedRun);
    equal(retriedPrepared.metadata?.hasImages, true);
    ok(
      retriedPrepared.messages[retriedPrepared.messages.length - 1]!.content.includes(
        'Group shared specification details.',
      ),
    );
    domains.settle(
      store.put<Run>('runs', { ...retriedRun, status: 'succeeded', text: 'Peer inspected both.' }),
      retriedPrepared,
    );

    // Settle Lead BOT so session has no active runs.
    const leadRun = sent.runIds.map((id) => runs.get(id)!).find((r) => r.request.executor.id === leadBot.id)!;
    const leadPrepared = await domains.prepare(leadRun);
    domains.settle(store.put<Run>('runs', { ...leadRun, status: 'succeeded', text: 'Lead done.' }), leadPrepared);

    // 4. Cross-1:1 session attachment hijacking MUST be rejected with ATTACHMENT_NOT_FOUND.
    const private1on1 = await invoke<{ id: string }>('conversations.create', { botId: leadBot.id, title: 'Private' });
    const privateAtt = await invoke<{ id: string }>('attachments.stageFromData', {
      botId: leadBot.id,
      name: 'secret.txt',
      mimeType: 'text/plain',
      base64: Buffer.from('private 1:1 secret', 'utf8').toString('base64'),
    });
    await invoke('conversations.send', {
      botId: leadBot.id,
      sessionId: private1on1.id,
      requestId: 'req-priv-1',
      text: 'Private note',
      attachmentIds: [privateAtt.id],
    });
    await rejects(
      () =>
        invoke('groupChats.send', {
          groupChatId: gc.id,
          groupSessionId: sent.groupSessionId,
          requestId: 'req-hijack-att',
          text: '@all try hijack',
          attachmentIds: [privateAtt.id],
        }),
      isHostError('ATTACHMENT_NOT_FOUND'),
    );

    // 5. Deleting the group session MUST remove all group session attachments and workspace doc snapshots.
    store.put('workspace_doc_snapshots', {
      id: `${sent.groupSessionId}:${leadBot.id}`,
      sessionId: sent.groupSessionId,
      botId: leadBot.id,
      present: true,
      fileName: 'AGENTS.md',
      content: 'Guidelines',
    });
    await invoke('groupChats.sessions.delete', {
      groupChatId: gc.id,
      groupSessionId: sent.groupSessionId,
      confirmed: true,
    });
    equal(store.get('attachments', imgAtt.id), undefined);
    equal(store.get('attachments', txtAtt.id), undefined);
    equal(store.get('workspace_doc_snapshots', `${sent.groupSessionId}:${leadBot.id}`), undefined);
    // Unrelated 1:1 attachment remains untouched.
    ok(store.get('attachments', privateAtt.id));
    await domains.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('groupChats.retry preserves contextRefs from the failed run request', async () => {
  const { store, runs, domains, invoke } = createTestWorkspace();
  const botA = await invoke<{ id: string }>('bots.save', { name: 'Alpha', role: 'Lead' });
  const gc = await invoke<GroupChat>('groupChats.save', {
    name: 'Retry Refs Room',
    memberBotIds: [botA.id],
    leadBotId: botA.id,
  });
  const sent = await invoke<{ groupSessionId: string; runIds: string[] }>('groupChats.send', {
    groupChatId: gc.id,
    requestId: 'req-grp-ctx-refs',
    text: 'Check the referenced file',
    contextRefs: [{ kind: 'file', id: 'README.md', label: 'README.md' }],
  });
  const failedRun = runs.get(sent.runIds[0]!)!;
  store.put<Run>('runs', { ...failedRun, status: 'failed', error: 'MODEL_ENDPOINT_FAILED' });

  const retried = await invoke<{ runId: string }>('groupChats.retry', {
    runId: failedRun.id,
    requestId: 'req-grp-ctx-refs-retry',
  });
  const retriedRun = runs.get(retried.runId)!;
  deepEqual(retriedRun.request.input?.contextRefs, [{ kind: 'file', id: 'README.md', label: 'README.md' }]);
  await domains.close();
});
