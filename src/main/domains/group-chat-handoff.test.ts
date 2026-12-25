import { deepEqual, equal, ok } from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HostError, type Data, type Item, type PreparedRun, type Run, type Runs, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { buildPresetPrincipalPolicy, createRemoteAclEnforcer, createRemoteAclStore } from '../remote/acl';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createUsageService } from '../usage/index';
import {
  GROUP_CHATS_TABLE,
  GROUP_MESSAGES_TABLE,
  GROUP_ROUNDS_TABLE,
  GROUP_SESSIONS_TABLE,
  type GroupChat,
  type GroupMessage,
  type GroupRound,
  type GroupSession,
} from './group-chat-types';
import { formatBotMentionToken, parseBotReplyMentions } from './group-mentions';
import { createDomains } from './index';

function createHandoffTestHarness(options?: {
  onStartRun?: (request: Run['request']) => void;
  sqliteStore?: Store;
  seedBeforeDomains?: (store: Store) => void;
}) {
  let records = new Map<string, Map<string, Item>>();
  let txDepth = 0;
  let afterCommitQueue: Array<() => void> = [];

  const memStore: Store = {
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
    afterCommit(cb: () => void) {
      if (txDepth === 0) {
        cb();
        return;
      }
      afterCommitQueue.push(cb);
    },
    transaction<T>(write: () => T) {
      const backup = structuredClone(records);
      const prevQueueLen = afterCommitQueue.length;
      txDepth += 1;
      let result: T;
      try {
        result = write();
      } catch (error) {
        txDepth -= 1;
        records = backup;
        afterCommitQueue = afterCommitQueue.slice(0, prevQueueLen);
        throw error;
      }
      txDepth -= 1;
      if (txDepth === 0 && afterCommitQueue.length > 0) {
        const callbacks = afterCommitQueue;
        afterCommitQueue = [];
        for (const cb of callbacks) cb();
      }
      return result;
    },
  };
  const store: Store = options?.sqliteStore ?? memStore;
  options?.seedBeforeDomains?.(store);

  let createdAt = Date.now();
  const startedRuns: Run[] = [];
  const runs: Runs = {
    start(request) {
      options?.onStartRun?.(request);
      const existing = store.list<Run>('runs').find((row) => row.request.requestId === request.requestId);
      if (existing) return existing;
      const created = store.put<Run>('runs', {
        id: randomUUID(),
        request,
        status: 'running',
        lastSeq: 0,
        createdAt: ++createdAt,
        text: '',
      });
      startedRuns.push(created);
      return created;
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

  const createBot = async (name: string, role = `Specialist ${name}`) =>
    invoke<{ id: string; name: string }>('bots.save', { name, role });

  const completeRun = async (
    runId: string,
    text: string,
    opts?: { status?: Run['status']; beforeSettle?: (prepared: PreparedRun, run: Run) => Promise<void> | void },
  ): Promise<{ prepared: PreparedRun; settled: Run }> => {
    const run = store.get<Run>('runs', runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    const prepared = await domains.prepare(run);
    await opts?.beforeSettle?.(prepared, run);
    const status = opts?.status ?? 'succeeded';
    const settled = store.transaction(() => {
      const next = store.put<Run>('runs', { ...run, status, text });
      domains.settle(next, prepared);
      return next;
    });
    return { prepared, settled };
  };

  const listMessages = (groupChatId: string, groupSessionId: string) =>
    store
      .list<GroupMessage>(GROUP_MESSAGES_TABLE)
      .filter((m) => m.groupChatId === groupChatId && m.groupSessionId === groupSessionId)
      .sort((a, b) => a.seq - b.seq);

  return { store, runs, startedRuns, aclStore, domains, invoke, createBot, completeRun, listMessages };
}

test('parseBotReplyMentions strips code blocks, inline code, blockquotes, links, emails, @all, self, and ambiguous names', () => {
  const members = [
    { id: 'bot-lead', name: 'Lead' },
    { id: 'bot-fe', name: 'Frontend' },
    { id: 'bot-be', name: 'Backend' },
    { id: 'bot-dup-1', name: 'Helper' },
    { id: 'bot-dup-2', name: 'Helper' },
  ];

  const reply = [
    'Please ignore code block mentions:',
    '```ts',
    '@Frontend @Backend',
    '```',
    '1. Indented list fence:',
    '    ~~~markdown',
    '    @Frontend',
    '    ~~~',
    'Inline `@Frontend` and ``@Backend`` should also be ignored.',
    '> @Frontend said something earlier in a quote.',
    'Link URL [profile](https://example.com/@Frontend), titled link [docs](https://example.com/@Frontend "User profile"), bare URL https://x.com/@Frontend, autolink <https://x.com/@Frontend>, and email dev@Backend.com ignored.',
    'Paths packages/@Frontend/Button.tsx, scoped package @Frontend/core, and escaped \\@Frontend ignored.',
    'Broadcast @all @everyone @所有人 and self @Lead and ambiguous @Helper ignored.',
    `Real mentions: @Backend please check API, then ${formatBotMentionToken(members[1]!)} verify UI, and @Backend again.`,
  ].join('\n');

  deepEqual(parseBotReplyMentions(reply, members, 'bot-lead'), ['bot-be', 'bot-fe']);
});

test('Defaults & Parallel dispatch: new groups enable BOT @mentions (maxHops=4), always route unmentioned to Lead, and dispatch @all in parallel', async () => {
  const h = createHandoffTestHarness();
  const botA = await h.createBot('LeadArchitect', 'Lead coordinator');
  const botB = await h.createBot('FrontendDev', 'UI specialist');
  const botC = await h.createBot('BackendDev', 'API specialist');

  const gc = await h.invoke<GroupChat>('groupChats.save', {
    name: 'Product Squad',
    memberBotIds: [botA.id, botB.id, botC.id],
    leadBotId: botA.id,
  });
  equal(gc.defaultResponder, 'lead');
  equal(gc.dispatchMode, 'parallel');
  equal(gc.allowHandoff, true);
  equal(gc.maxHops, 4);

  // Even if legacy clients pass `dispatchMode: 'sequential'` or `defaultResponder: 'mentions_only'`,
  // unmentioned messages still go to Lead and multi-member sends run in parallel.
  const sentAll = await h.invoke<{ groupSessionId: string; roundId: string; runIds: string[] }>('groupChats.send', {
    groupChatId: gc.id,
    requestId: 'par-all-1',
    text: '@all Share your initial takes',
    dispatchMode: 'sequential',
  });
  equal(sentAll.runIds.length, 3, '@all must always dispatch all members in parallel');
  const round = h.store.get<GroupRound>(GROUP_ROUNDS_TABLE, sentAll.roundId)!;
  equal(round.dispatchMode, 'parallel');
  equal(round.hopCount, 1);
  deepEqual(round.botTurnCounts, { [botA.id]: 1, [botB.id]: 1, [botC.id]: 1 });
});

test('BOT-to-BOT @mention relay supports parallel multi-@ wakeups, A -> B -> A return synthesis, and 2-turn per-BOT cap', async () => {
  const h = createHandoffTestHarness();
  const botLead = await h.createBot('HostLead', 'Coordinates and synthesizes');
  const botFe = await h.createBot('Frontend', 'UI specialist');
  const botBe = await h.createBot('Backend', 'API specialist');

  const gc = await h.invoke<GroupChat>('groupChats.save', {
    name: 'Collab Room',
    memberBotIds: [botLead.id, botFe.id, botBe.id],
    leadBotId: botLead.id,
    maxHops: 4,
  });

  // Step 1: User sends unmentioned prompt -> Lead responds and mentions BOTH @Frontend and @Backend in parallel.
  const sent = await h.invoke<{ groupSessionId: string; roundId: string; runIds: string[] }>('groupChats.send', {
    groupChatId: gc.id,
    requestId: 'relay-multi-1',
    text: 'Evaluate launching dark mode v2.',
  });
  equal(sent.runIds.length, 1);

  const step1 = await h.completeRun(
    sent.runIds[0]!,
    'Breaking this down: @Frontend check tokens, @Backend check preferences API.',
  );
  const segments = step1.prepared.systemSegments!;
  ok(
    segments.context.some((b) => b.id === 'group:handoff_guidance'),
    'Guidance stays in context tier',
  );
  ok(!segments.stable.some((b) => b.id === 'group:handoff_guidance'));
  // Ensure retired group_handoff tool is NOT exposed.
  ok(!(step1.prepared.tools ?? []).some((t) => t.name === 'group_handoff'));

  // Steps 2 & 3 run in parallel for Frontend and Backend!
  const roundAfter1 = h.store.get<GroupRound>(GROUP_ROUNDS_TABLE, sent.roundId)!;
  equal(roundAfter1.hopCount, 3);
  equal(roundAfter1.activeRunIds.length, 2);
  deepEqual(roundAfter1.visitedBotIds, [botLead.id, botFe.id, botBe.id]);
  deepEqual(roundAfter1.botTurnCounts, { [botLead.id]: 1, [botFe.id]: 1, [botBe.id]: 1 });

  const feRunId = roundAfter1.activeRunIds.find((rid) => roundAfter1.runBotIds?.[rid] === botFe.id)!;
  const beRunId = roundAfter1.activeRunIds.find((rid) => roundAfter1.runBotIds?.[rid] === botBe.id)!;

  // Frontend finishes without extra mentions; Backend finishes and @HostLead to return for final synthesis (Step 4/4)!
  const feSettled = await h.completeRun(feRunId, 'Tokens are ready.');
  const fePrompt = feSettled.prepared.messages[feSettled.prepared.messages.length - 1]!.content;
  ok(fePrompt.includes('Evaluate launching dark mode v2.'), 'Woken BOT must receive original user prompt');
  ok(fePrompt.includes('check tokens'), 'Woken BOT must read prior-hop reply');

  await h.completeRun(beRunId, 'Preferences API ready. @HostLead please summarize the final plan.');
  const roundAfterBe = h.store.get<GroupRound>(GROUP_ROUNDS_TABLE, sent.roundId)!;
  equal(roundAfterBe.hopCount, 4);
  equal(roundAfterBe.activeRunIds.length, 1);
  deepEqual(roundAfterBe.visitedBotIds, [botLead.id, botFe.id, botBe.id, botLead.id]);
  deepEqual(roundAfterBe.botTurnCounts, { [botLead.id]: 2, [botFe.id]: 1, [botBe.id]: 1 });

  // Step 4: Lead synthesizes and tries to @Frontend again -> hits maxHops (4) and emits round_capped once!
  const leadReturnRunId = roundAfterBe.activeRunIds[0]!;
  const leadReturn = await h.completeRun(leadReturnRunId, 'Final summary ready. @Frontend one more thing.');
  const leadReturnPrompt = leadReturn.prepared.messages[leadReturn.prepared.messages.length - 1]!.content;
  ok(leadReturnPrompt.includes('Preferences API ready.'), 'Return synthesis must see Backend reply');

  const finalRound = h.store.get<GroupRound>(GROUP_ROUNDS_TABLE, sent.roundId)!;
  equal(finalRound.status, 'completed');
  const msgs = h.listMessages(gc.id, sent.groupSessionId);
  equal(msgs.filter((m) => m.systemEvent === 'round_capped').length, 1);
  ok(
    msgs.every((m) => m.systemEvent !== 'handoff'),
    'BOT relay must never emit systemEvent: "handoff"',
  );

  const returnMsg = msgs.find((m) => m.runId === leadReturnRunId)!;
  deepEqual(returnMsg.routingMeta, { reason: 'handoff', fromBotId: botBe.id, hopIndex: 4, maxHops: 4 });
});

test('Per-BOT 2-turn cap prevents A <-> B ping-pong even when maxHops allows more steps', async () => {
  const h = createHandoffTestHarness();
  const botA = await h.createBot('Alpha');
  const botB = await h.createBot('Beta');

  const gc = await h.invoke<GroupChat>('groupChats.save', {
    name: 'PingPong Guard',
    memberBotIds: [botA.id, botB.id],
    leadBotId: botA.id,
    maxHops: 5,
  });

  const sent = await h.invoke<{ roundId: string; runIds: string[] }>('groupChats.send', {
    groupChatId: gc.id,
    requestId: 'pingpong-1',
    text: 'Coordinate with Beta',
  });
  // Turn 1: Alpha (1) -> @Beta (1)
  await h.completeRun(sent.runIds[0]!, '@Beta please check');
  const r2 = h.store.get<GroupRound>(GROUP_ROUNDS_TABLE, sent.roundId)!;
  equal(r2.hopCount, 2);
  // Turn 2: Beta (1) -> @Alpha (2)
  await h.completeRun(r2.activeRunIds[0]!, '@Alpha looks good');
  const r3 = h.store.get<GroupRound>(GROUP_ROUNDS_TABLE, sent.roundId)!;
  equal(r3.hopCount, 3);
  // Turn 3: Alpha (2) -> @Beta (2)
  await h.completeRun(r3.activeRunIds[0]!, '@Beta confirm final');
  const r4 = h.store.get<GroupRound>(GROUP_ROUNDS_TABLE, sent.roundId)!;
  equal(r4.hopCount, 4);
  // Turn 4: Beta (2) -> @Alpha (already at 2 turns -> blocked cleanly, does NOT wake Alpha a 3rd time!)
  await h.completeRun(r4.activeRunIds[0]!, '@Alpha confirmed!');
  const rFinal = h.store.get<GroupRound>(GROUP_ROUNDS_TABLE, sent.roundId)!;
  equal(rFinal.status, 'completed');
  equal(h.startedRuns.length, 4, 'Neither bot may exceed 2 turns in one round');
});

test('allowHandoff: false disables BOT-to-BOT @mention wakeups and omits context guidance', async () => {
  const h = createHandoffTestHarness();
  const botA = await h.createBot('SoloLead');
  const botB = await h.createBot('QuietPeer');

  const gc = await h.invoke<GroupChat>('groupChats.save', {
    name: 'Disabled Relay',
    memberBotIds: [botA.id, botB.id],
    leadBotId: botA.id,
    allowHandoff: false,
  });
  equal(gc.allowHandoff, false);

  const sent = await h.invoke<{ roundId: string; runIds: string[] }>('groupChats.send', {
    groupChatId: gc.id,
    requestId: 'disabled-1',
    text: 'Check status',
  });
  const step1 = await h.completeRun(sent.runIds[0]!, '@QuietPeer please take a look.');
  ok(!step1.prepared.systemSegments!.context.some((b) => b.id === 'group:handoff_guidance'));
  equal(h.startedRuns.length, 1, 'Disabled allowHandoff must not wake mentioned teammates');
  equal(h.store.get<GroupRound>(GROUP_ROUNDS_TABLE, sent.roundId)!.status, 'completed');
});

test('One-time legacy migration upgrades existing group chats once and preserves subsequent explicit opt-out', async () => {
  const legacyGroupId = 'gchat_legacy_1';
  const legacySessionId = 'gsess_legacy_1';
  const h = createHandoffTestHarness({
    seedBeforeDomains: (store) => {
      store.put<GroupChat>(GROUP_CHATS_TABLE, {
        id: legacyGroupId,
        version: 1,
        name: 'Legacy Group',
        memberBotIds: ['bot_1', 'bot_2'],
        leadBotId: 'bot_1',
        defaultResponder: 'mentions_only',
        dispatchMode: 'sequential',
        allowHandoff: false,
        maxHops: 1,
        archived: false,
        createdAt: 1000,
        updatedAt: 1000,
        lastActivityAt: 1000,
      });
      store.put<GroupSession>(GROUP_SESSIONS_TABLE, {
        id: legacySessionId,
        version: 1,
        groupChatId: legacyGroupId,
        title: 'Legacy Topic',
        nextSeq: 1,
        completedSeq: 1,
        botCursors: {
          bot_1: { lastDeliveredSeq: 1, summaryVersion: 0, harnessEpoch: 2 },
        },
        archived: false,
        createdAt: 1000,
        updatedAt: 1000,
      });
    },
  });

  const migrated = h.store.get<GroupChat>(GROUP_CHATS_TABLE, legacyGroupId)!;
  equal(migrated.defaultResponder, 'lead');
  equal(migrated.dispatchMode, 'parallel');
  equal(migrated.allowHandoff, true);
  equal(migrated.maxHops, 4);
  equal(migrated.version, 2);
  ok(h.store.get(STORE_TABLES.host_migrations, 'group-bot-mentions-v1'), 'Migration marker must be recorded');

  const migratedSession = h.store.get<GroupSession>(GROUP_SESSIONS_TABLE, legacySessionId)!;
  equal(migratedSession.botCursors.bot_1!.harnessEpoch, 3, 'Migration must bump session harnessEpoch');

  // Passing explicit `allowHandoff: undefined` (as Electron IPC structured clone can produce)
  // during unrelated edits MUST preserve existing `allowHandoff: true` without bumping session epochs.
  const epochBeforeRename = h.store.get<GroupSession>(GROUP_SESSIONS_TABLE, legacySessionId)!.botCursors.bot_1!
    .harnessEpoch;
  const renamed = await h.invoke<GroupChat>('groupChats.save', {
    id: legacyGroupId,
    expectedVersion: migrated.version,
    name: 'Legacy Group Renamed',
    allowHandoff: undefined,
  });
  equal(renamed.allowHandoff, true, 'allowHandoff: undefined must preserve existing allowHandoff: true');
  equal(
    h.store.get<GroupSession>(GROUP_SESSIONS_TABLE, legacySessionId)!.botCursors.bot_1!.harnessEpoch,
    epochBeforeRename,
    'Unrelated rename with allowHandoff: undefined must not bust prompt cache epochs',
  );

  // User explicitly disables allowHandoff after migration -> re-initializing domains must NOT overwrite it.
  const optedOut = await h.invoke<GroupChat>('groupChats.save', {
    id: legacyGroupId,
    expectedVersion: renamed.version,
    allowHandoff: false,
  });
  equal(optedOut.allowHandoff, false);

  createDomains(h.store, h.runs, undefined, undefined, { aclStore: h.aclStore });
  equal(
    h.store.get<GroupChat>(GROUP_CHATS_TABLE, legacyGroupId)!.allowHandoff,
    false,
    'Explicit user opt-out after migration must persist across restarts',
  );
});

test('Anti-Confused-Deputy ACL blocks unauthorized BOT wakeups and mid-round group write revocation stops relay', async () => {
  const h = createHandoffTestHarness();
  const botA = await h.createBot('PublicLead');
  const botB = await h.createBot('PublicPeer');
  const botSecret = await h.createBot('PrivateSecret');

  const gc = await h.invoke<GroupChat>('groupChats.save', {
    name: 'Mixed ACL Group',
    memberBotIds: [botA.id, botB.id, botSecret.id],
    leadBotId: botA.id,
    maxHops: 4,
  });

  const guest = buildPresetPrincipalPolicy('family', 'principal_guest', 'Guest Member', Date.now());
  guest.bots = {
    defaultMode: 'none',
    canCreateDedicatedBot: false,
    grants: { [botA.id]: 'chat_shared', [botB.id]: 'chat_shared' },
  };
  guest.groups = { defaultMode: 'none', grants: { [gc.id]: 'chat_shared' } };
  h.aclStore.savePrincipal(guest);

  const sent = await h.invoke<{ roundId: string; runIds: string[] }>('groupChats.send', {
    groupChatId: gc.id,
    requestId: 'acl-mention-1',
    text: 'Analyze this',
    origin: { kind: 'remote', principalId: guest.id },
  });

  // BotA mentions both unauthorized @PrivateSecret and authorized @PublicPeer -> ONLY PublicPeer wakes!
  await h.completeRun(sent.runIds[0]!, 'Checking with @PrivateSecret and @PublicPeer.');
  const roundAfter1 = h.store.get<GroupRound>(GROUP_ROUNDS_TABLE, sent.roundId)!;
  equal(roundAfter1.activeRunIds.length, 1);
  equal(roundAfter1.runBotIds?.[roundAfter1.activeRunIds[0]!], botB.id);

  // Revoke guest's group write permission mid-round -> BotB mentioning @PublicLead must NOT start a next hop.
  const runsBeforeRevoke = h.startedRuns.length;
  await h.completeRun(roundAfter1.activeRunIds[0]!, '@PublicLead ready to summarize', {
    beforeSettle: () => {
      h.aclStore.savePrincipal({
        ...h.aclStore.resolvePolicy(guest.id),
        groups: { defaultMode: 'none', grants: { [gc.id]: 'read_only' } },
      });
    },
  });
  equal(h.startedRuns.length, runsBeforeRevoke, 'Mid-round ACL revocation must block next-hop wakeup');
});

test('Per-hop non-owner daily quota caps BOT @mention relay cleanly on real createRuntime + createUsageService', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-group-mention-quota-'));
  const sqliteStore = openWorkspace(dir);
  const aclStore = createRemoteAclStore(sqliteStore);
  const runtime = createRuntime(sqliteStore);
  const usage = createUsageService(sqliteStore, { root: dir });
  const domains = createDomains(sqliteStore, runtime.runs, undefined, undefined, { root: dir, aclStore });
  const executedBotIds: string[] = [];

  runtime.configure(domains, {
    handlers: {},
    async execute(execution) {
      executedBotIds.push(execution.run.request.executor.id);
      const attemptId = execution.attempt({ modelId: 'gpt-5' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      execution.phase(attemptId, 'terminal');
      return {
        text: 'Done with my part, @RealQuotaB please take over.',
        data: { usage: { inputTokens: 800, outputTokens: 400, totalTokens: 1200 } },
      };
    },
  });
  runtime.onSettled((run) => usage.onRunSettled(run));
  runtime.resume();

  try {
    const invoke = async <T>(action: string, input: Data = {}) =>
      (await (runtime.handlers[action] ?? domains.handlers[action])!(input)) as T;
    const botA = await invoke<{ id: string }>('bots.save', { name: 'RealQuotaA', role: 'Lead' });
    const botB = await invoke<{ id: string }>('bots.save', { name: 'RealQuotaB', role: 'Peer' });
    const gc = await invoke<GroupChat>('groupChats.save', {
      name: 'Quota Relay Group',
      memberBotIds: [botA.id, botB.id],
      leadBotId: botA.id,
      maxHops: 4,
    });
    const guest = buildPresetPrincipalPolicy('family', 'principal_rt_quota', 'RT Quota Guest', Date.now());
    guest.bots = {
      defaultMode: 'none',
      canCreateDedicatedBot: false,
      grants: { [botA.id]: 'chat_shared', [botB.id]: 'chat_shared' },
    };
    guest.groups = { defaultMode: 'none', grants: { [gc.id]: 'chat_shared' } };
    guest.quota = { dailyTokenLimit: 1000 };
    aclStore.savePrincipal(guest);

    const sent = await invoke<{ groupSessionId: string; roundId: string; runIds: string[] }>('groupChats.send', {
      groupChatId: gc.id,
      requestId: 'rt-quota-mention-1',
      text: 'Kick off review',
      origin: { kind: 'remote', principalId: guest.id },
    });
    const hop1 = await runtime.runs.wait(sent.runIds[0]!);
    equal(hop1.status, 'succeeded');
    await new Promise((resolve) => setTimeout(resolve, 25));

    deepEqual(executedBotIds, [botA.id], 'Hop 2 must be blocked immediately when Hop 1 exceeds dailyTokenLimit');
    const msgs = sqliteStore
      .list<GroupMessage>(GROUP_MESSAGES_TABLE)
      .filter((m) => m.groupChatId === gc.id && m.groupSessionId === sent.groupSessionId);
    equal(msgs.filter((m) => m.systemEvent === 'round_capped').length, 1);
  } finally {
    usage.close();
    await runtime.shutdown();
    await domains.close();
    sqliteStore.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Atomic cancelRound, post-commit error isolation, and single-hop retry invariants hold for BOT @mention relay', async () => {
  // 1. Atomic cancelRound prevents late-settling reply from waking mentioned BOTs.
  const hCancel = createHandoffTestHarness();
  const cA = await hCancel.createBot('CancelA');
  const cB = await hCancel.createBot('CancelB');
  const gcCancel = await hCancel.invoke<GroupChat>('groupChats.save', {
    name: 'Cancel Room',
    memberBotIds: [cA.id, cB.id],
    leadBotId: cA.id,
  });
  const sentCancel = await hCancel.invoke<{ roundId: string; runIds: string[] }>('groupChats.send', {
    groupChatId: gcCancel.id,
    requestId: 'cancel-mention-1',
    text: 'Start',
  });
  const cancelled = await hCancel.invoke<GroupRound>('groupChats.cancelRound', { roundId: sentCancel.roundId });
  equal(cancelled.cancelled, true);
  await hCancel.completeRun(sentCancel.runIds[0]!, '@CancelB late mention');
  equal(hCancel.startedRuns.length, 1, 'Cancelled round must never dispatch subsequent @mention hops');

  // 2. Post-commit error isolation & zero-orphan partial multi-target failure:
  // When Lead mentions @IsoB and @IsoC in parallel and the 2nd runs.start throws,
  // @IsoB's already-started run MUST still be committed to GroupRound so cancelRound cancels it cleanly.
  let starts = 0;
  const hIso = createHandoffTestHarness({
    onStartRun: () => {
      starts += 1;
      if (starts === 3) throw new HostError('BOT_BUSY', { reason: 'Simulated second-target start failure' });
    },
  });
  const iA = await hIso.createBot('IsoA');
  const iB = await hIso.createBot('IsoB');
  const iC = await hIso.createBot('IsoC');
  const gcIso = await hIso.invoke<GroupChat>('groupChats.save', {
    name: 'Iso Room',
    memberBotIds: [iA.id, iB.id, iC.id],
    leadBotId: iA.id,
  });
  const sentIso = await hIso.invoke<{ groupSessionId: string; roundId: string; runIds: string[] }>('groupChats.send', {
    groupChatId: gcIso.id,
    requestId: 'iso-mention-1',
    text: 'Test isolation',
  });
  await hIso.completeRun(sentIso.runIds[0]!, 'Committed reply mentioning @IsoB and @IsoC.');
  const isoMsgs = hIso.listMessages(gcIso.id, sentIso.groupSessionId);
  equal(isoMsgs.length, 2);
  equal(isoMsgs[1]!.text, 'Committed reply mentioning @IsoB and @IsoC.');
  const isoRound = hIso.store.get<GroupRound>(GROUP_ROUNDS_TABLE, sentIso.roundId)!;
  equal(isoRound.status, 'running');
  equal(isoRound.activeRunIds.length, 1, 'First started sibling run must be tracked on GroupRound');
  equal(isoRound.hopCount, 2);
  deepEqual(isoRound.botTurnCounts, { [iA.id]: 1, [iB.id]: 1 });
  const cancelledIso = await hIso.invoke<GroupRound>('groupChats.cancelRound', { roundId: sentIso.roundId });
  equal(cancelledIso.status, 'cancelled');
  equal(hIso.store.get<Run>('runs', isoRound.activeRunIds[0]!)!.status, 'cancelled');

  // 3. Single-hop retry on a failed @mention relay preserves fromBotId, hopIndex, maxHops, and prior-hop visibility.
  const hRetry = createHandoffTestHarness();
  const rA = await hRetry.createBot('RetryLead');
  const rB = await hRetry.createBot('RetryPeer');
  const gcRetry = await hRetry.invoke<GroupChat>('groupChats.save', {
    name: 'Retry Room',
    memberBotIds: [rA.id, rB.id],
    leadBotId: rA.id,
    maxHops: 4,
  });
  const sentRetry = await hRetry.invoke<{ groupSessionId: string; roundId: string; runIds: string[] }>(
    'groupChats.send',
    {
      groupChatId: gcRetry.id,
      requestId: 'retry-mention-1',
      text: 'Inspect deployment plan',
    },
  );
  await hRetry.completeRun(sentRetry.runIds[0]!, 'Lead approved DB migration. @RetryPeer verify rollout.');
  const roundAfter1 = hRetry.store.get<GroupRound>(GROUP_ROUNDS_TABLE, sentRetry.roundId)!;
  const failedHop2Id = roundAfter1.activeRunIds[0]!;
  await hRetry.completeRun(failedHop2Id, '', { status: 'failed' });

  const retried = await hRetry.invoke<{ runId: string }>('groupChats.retry', {
    runId: failedHop2Id,
    requestId: 'retry-mention-hop2',
  });
  const retryRun = hRetry.store.get<Run>('runs', retried.runId)!;
  equal(retryRun.request.executor.id, rB.id);
  equal(retryRun.request.input?.fromBotId, rA.id);
  equal(retryRun.request.input?.hopIndex, 2);
  equal(retryRun.request.input?.maxHops, 4);

  const retrySettled = await hRetry.completeRun(retried.runId, 'Rollout verified.');
  const retryPrompt = retrySettled.prepared.messages[retrySettled.prepared.messages.length - 1]!.content;
  ok(retryPrompt.includes('Lead approved DB migration.'), 'Retried hop must see prior-hop reply');
  ok(retryPrompt.includes('Inspect deployment plan'), 'Retried hop must see original user prompt');

  // Changing allowHandoff / maxHops bumps harnessEpoch for group session cursors.
  const beforeSess = hRetry.store.get<GroupSession>(GROUP_SESSIONS_TABLE, sentRetry.groupSessionId)!;
  const epochBefore = beforeSess.botCursors[rA.id]!.harnessEpoch;
  await hRetry.invoke<GroupChat>('groupChats.save', {
    id: gcRetry.id,
    expectedVersion: gcRetry.version,
    maxHops: 5,
  });
  const afterSess = hRetry.store.get<GroupSession>(GROUP_SESSIONS_TABLE, sentRetry.groupSessionId)!;
  equal(afterSess.botCursors[rA.id]!.harnessEpoch, epochBefore + 1);
  equal(hRetry.store.get<GroupChat>(GROUP_CHATS_TABLE, gcRetry.id)!.maxHops, 5);
});

test('ACL result filters redact unreadable bots from botTurnCounts, visitedBotIds, runBotIds, and routingMeta', async () => {
  const h = createHandoffTestHarness();
  const botPublic = await h.createBot('PublicBot');
  const botSecret = await h.createBot('SecretBot');
  const gc = await h.invoke<GroupChat>('groupChats.save', {
    name: 'Mixed ACL Filter Group',
    memberBotIds: [botPublic.id, botSecret.id],
    leadBotId: botPublic.id,
  });
  const guest = buildPresetPrincipalPolicy('family', 'principal_acl_filter', 'ACL Filter Guest', Date.now());
  guest.bots = {
    defaultMode: 'none',
    canCreateDedicatedBot: false,
    grants: { [botPublic.id]: 'chat_shared' },
  };
  guest.groups = { defaultMode: 'none', grants: { [gc.id]: 'chat_shared' } };
  h.aclStore.savePrincipal(guest);

  const enforcer = createRemoteAclEnforcer({ store: h.store, aclStore: h.aclStore });
  const pubRun = h.runs.start({
    requestId: 'acl-pub-run',
    trigger: 'group_message',
    executor: { kind: 'bot', id: botPublic.id },
    target: { groupChatId: gc.id, groupSessionId: 'gs-1', sessionId: 'gs-1' },
    origin: { kind: 'remote', principalId: guest.id },
  });
  const secretRun = h.runs.start({
    requestId: 'acl-secret-run',
    trigger: 'group_message',
    executor: { kind: 'bot', id: botSecret.id },
    target: { groupChatId: gc.id, groupSessionId: 'gs-1', sessionId: 'gs-1' },
    origin: { kind: 'desktop' },
  });

  const filteredMixedRound = enforcer.filterRpcResult(
    guest,
    'groupChats.rounds.get',
    { roundId: 'r-mixed' },
    {
      id: 'r-mixed',
      groupChatId: gc.id,
      groupSessionId: 'gs-1',
      targetBotIds: [botPublic.id, botSecret.id],
      activeRunIds: [pubRun.id, secretRun.id],
      completedRunIds: [],
      runBotIds: { [pubRun.id]: botPublic.id, [secretRun.id]: botSecret.id },
      visitedBotIds: [botSecret.id, botPublic.id],
      botTurnCounts: { [botPublic.id]: 1, [botSecret.id]: 2 },
      pendingBotIds: [],
      handoffNote: 'Confidential note',
    },
  ) as Record<string, unknown>;
  deepEqual(filteredMixedRound.targetBotIds, [botPublic.id]);
  deepEqual(filteredMixedRound.visitedBotIds, [botPublic.id]);
  deepEqual(filteredMixedRound.runBotIds, { [pubRun.id]: botPublic.id });
  deepEqual(filteredMixedRound.botTurnCounts, { [botPublic.id]: 1 });
  equal('handoffNote' in filteredMixedRound, false);

  const filteredPage = enforcer.filterRpcResult(
    guest,
    'groupChats.messages.page',
    { groupChatId: gc.id, groupSessionId: 'gs-1' },
    {
      items: [
        {
          id: 'm-secret-sender',
          sender: { kind: 'bot', botId: botSecret.id, displayName: 'SecretBot' },
          text: 'Hidden message',
        },
        {
          id: 'm-from-secret',
          sender: { kind: 'bot', botId: botPublic.id, displayName: 'PublicBot' },
          text: 'Visible reply',
          routingMeta: {
            reason: 'handoff',
            fromBotId: botSecret.id,
            hopIndex: 2,
            maxHops: 4,
            handoffNote: 'Secret note',
          },
        },
      ],
    },
  ) as { items: Array<{ id: string; routingMeta?: Record<string, unknown> }> };
  equal(filteredPage.items.length, 1);
  deepEqual(filteredPage.items[0]!.routingMeta, { reason: 'handoff', hopIndex: 2, maxHops: 4 });
});
