import type { RemoteRpcClient, RemoteTopic, WorkspaceFrameCache } from '@tidehand/remote-protocol';
import type { MobileAttentionItem } from '../../features/attention/attentionStore';
import type {
  createBotChatController,
  MobileActiveRunStream,
  MobileChatMessage,
  MobileConversationItem,
} from '../../features/bots/botChatStore';
import { isRunStatusActive, shouldApplyRunSnapshot, useRunStreamStore } from '../../stores/remoteStores';
import { toCacheableMessages } from './helpers';
import type { RunTarget } from './types';

function nonEmptyString(val: unknown): string | undefined {
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

/**
 * Builds the topic subscription list sent on initial connect and reconnect so
 * actively viewed BOT and Group Chat views immediately recover `sessions.changed`
 * delivery even if `remote.syncSnapshot` or `conversations.openBot` transiently fails.
 */
export function buildReconnectInitialTopics(params: {
  activeRunIds: Iterable<string>;
  subscribedBotIds: Iterable<string>;
  subscribedGroupIds: Iterable<string>;
}): RemoteTopic[] {
  const topics = new Set<RemoteTopic>(['host:status', 'attention:inbox', 'flows:overview']);
  for (const botId of params.subscribedBotIds) {
    if (botId) topics.add(`bot:${botId}:sessions`);
  }
  for (const groupId of params.subscribedGroupIds) {
    if (groupId) topics.add(`group:${groupId}:sessions`);
  }
  for (const runId of params.activeRunIds) {
    if (runId) topics.add(`run:${runId}`);
  }
  return [...topics];
}

/**
 * Registers a newly triggered or resumed BOT run into local stream tracking,
 * subscribes to its run + session topics, and triggers a best-effort page refresh
 * so newly written user prompts and live streaming appear immediately without waiting
 * for `settled`.
 */
export function trackTriggeredBotRun(params: {
  rpc: Pick<RemoteRpcClient, 'subscribe'>;
  botId: string;
  sessionId?: string;
  runId?: string;
  registerRunTarget: (runId: string, target: RunTarget) => void;
  clearFailedRun?: (sessionId: string) => void;
  seedActiveRun?: (runId: string, snapshot: MobileActiveRunStream) => void;
  refreshSessionPage?: (botId: string, sessionId: string) => Promise<void>;
}): void {
  const { rpc, botId, sessionId, runId, registerRunTarget, clearFailedRun, seedActiveRun, refreshSessionPage } = params;
  const topics: RemoteTopic[] = [];
  if (botId) topics.push(`bot:${botId}:sessions`);

  if (runId && botId && sessionId) {
    clearFailedRun?.(sessionId);
    registerRunTarget(runId, { kind: 'bot', botId, sessionId });
    seedActiveRun?.(runId, {
      runId,
      status: 'running',
      text: '',
      reasoningText: '',
      steps: [],
      lastSeq: 0,
    });
    topics.push(`run:${runId}`);
  } else if (runId) {
    topics.push(`run:${runId}`);
  }

  if (topics.length > 0) {
    void rpc.subscribe(topics).catch(() => {});
  }
  if (botId && sessionId && refreshSessionPage) {
    void refreshSessionPage(botId, sessionId).catch(() => {});
  }
}

/**
 * Resolves the BOT or Group Chat target context for a pending attention record so
 * approving/answering a Desktop- or Initiative-originated run on Mobile can take over
 * live streaming immediately.
 */
export function resolveTargetContextForAttention(params: {
  item: MobileAttentionItem | undefined;
  conversationsByBot: Readonly<Record<string, readonly MobileConversationItem[]>>;
  runTargets: Readonly<Record<string, RunTarget>>;
  activeBotSessions?: ReadonlyMap<string, string | undefined>;
}): {
  botId?: string;
  sessionId?: string;
  groupChatId?: string;
  groupSessionId?: string;
  groupRoundId?: string;
} {
  const { item, conversationsByBot, runTargets, activeBotSessions } = params;
  if (!item) return {};
  const existingTarget = runTargets[item.runId];
  if (existingTarget?.kind === 'bot') {
    return { botId: existingTarget.botId, sessionId: existingTarget.sessionId };
  }
  if (existingTarget?.kind === 'group') {
    return {
      groupChatId: existingTarget.groupChatId,
      groupSessionId: existingTarget.groupSessionId,
      ...(existingTarget.botId ? { botId: existingTarget.botId } : {}),
      ...(existingTarget.roundId ? { groupRoundId: existingTarget.roundId } : {}),
    };
  }

  const d = item.details ?? {};
  const groupChatId = nonEmptyString(d.groupChatId) ?? nonEmptyString(d.targetGroupChatId);
  const groupSessionId = nonEmptyString(d.groupSessionId) ?? nonEmptyString(d.targetGroupSessionId);
  if (groupChatId && groupSessionId) {
    const speakerBotId =
      nonEmptyString(d.botId) ??
      nonEmptyString(d.executorId) ??
      (nonEmptyString(d.entityKind) === 'bot' ? nonEmptyString(d.entityId) : undefined);
    const groupRoundId = nonEmptyString(d.groupRoundId) ?? nonEmptyString(d.roundId);
    return {
      groupChatId,
      groupSessionId,
      ...(speakerBotId ? { botId: speakerBotId } : {}),
      ...(groupRoundId ? { groupRoundId } : {}),
    };
  }

  let botId =
    nonEmptyString(d.botId) ??
    nonEmptyString(d.executorId) ??
    (nonEmptyString(d.entityKind) === 'bot' ? nonEmptyString(d.entityId) : undefined);
  let sessionId = nonEmptyString(d.sessionId) ?? nonEmptyString(d.targetSessionId);

  if (!botId && sessionId) {
    for (const [candidateBotId, sessions] of Object.entries(conversationsByBot)) {
      if (sessions.some((s) => s.id === sessionId)) {
        botId = candidateBotId;
        break;
      }
    }
  }
  if (botId && !sessionId && activeBotSessions) {
    sessionId = activeBotSessions.get(botId);
  }
  return { botId, sessionId };
}

/**
 * Extracts newly spawned BOT run info from a `remote.switchOfferRespond` RPC response
 * so accepting a model switch offer on Mobile immediately attaches to the retried run stream.
 */
export function resolveBotRunFromSwitchOfferResponse(params: {
  response: unknown;
  originalRunId: string;
  attentions: readonly MobileAttentionItem[];
  conversationsByBot: Readonly<Record<string, readonly MobileConversationItem[]>>;
  runTargets: Readonly<Record<string, RunTarget>>;
}): { runId?: string; botId?: string; sessionId?: string } {
  const { response, originalRunId, attentions, conversationsByBot, runTargets } = params;
  if (!response || typeof response !== 'object') return {};
  const res = response as Record<string, unknown>;
  const runId = nonEmptyString(res.runId);
  const sessionId = nonEmptyString(res.sessionId);
  let botId = nonEmptyString(res.botId);

  const prevTarget = runTargets[originalRunId];
  if (!botId && prevTarget?.kind === 'bot') {
    botId = prevTarget.botId;
  }
  if (!botId) {
    const matchedAtt = attentions.find((a) => a.runId === originalRunId);
    if (matchedAtt) {
      botId =
        nonEmptyString(matchedAtt.details?.botId) ??
        nonEmptyString(matchedAtt.details?.executorId) ??
        (nonEmptyString(matchedAtt.details?.entityKind) === 'bot'
          ? nonEmptyString(matchedAtt.details?.entityId)
          : undefined);
    }
  }
  if (!botId && sessionId) {
    for (const [candidateBotId, sessions] of Object.entries(conversationsByBot)) {
      if (sessions.some((s) => s.id === sessionId)) {
        botId = candidateBotId;
        break;
      }
    }
  }
  return { runId, botId, sessionId: sessionId ?? (prevTarget?.kind === 'bot' ? prevTarget.sessionId : undefined) };
}

/**
 * Returns true if a session route initialization result came from a live host load
 * (safe to lock with `markInitSettled`) versus an offline/cached fallback.
 */
export function shouldSettleRouteInit(params: { sessionId: string | undefined; isOnline: boolean }): boolean {
  return Boolean(params.sessionId && params.isOnline);
}

/**
 * Returns true when an already-known active run snapshot should not be overwritten
 * with an empty optimistic placeholder.
 */
export function shouldSeedOptimisticRun(existing: MobileActiveRunStream | undefined): boolean {
  return !existing || !isRunStatusActive(existing.status);
}

/**
 * Seeds an optimistic active run snapshot into both `chatCtrl` (preserving internal
 * stream cursors) and `useRunStreamStore` without overwriting an active stream.
 */
export function seedOptimisticActiveRun(
  ctrl: Pick<ReturnType<typeof createBotChatController>, 'seedActiveRun'> | null | undefined,
  runId: string,
  snapshot: MobileActiveRunStream,
): void {
  const merged = ctrl ? ctrl.seedActiveRun(snapshot) : snapshot;
  useRunStreamStore
    .getState()
    .updateActiveRuns((prev) => (shouldSeedOptimisticRun(prev[runId]) ? { ...prev, [runId]: merged } : prev));
}

/**
 * Catches up a tracked run from the host (`runs.events` + `runs.get`), updates
 * `useRunStreamStore`, and reconciles terminal states so fast-settled or fast-failed
 * runs never remain stuck in `running`.
 */
export async function catchUpAndReconcileRun(params: {
  runId: string;
  hostId: string | undefined;
  chatCtrl: Pick<ReturnType<typeof createBotChatController>, 'catchUpRun'> | null | undefined;
  getCurrentHostId: () => string | undefined;
  deleteBatchedRun?: (runId: string) => void;
  reconcileCaughtTerminalRun?: (runId: string, caught: MobileActiveRunStream) => void;
}): Promise<MobileActiveRunStream | undefined> {
  const { runId, hostId, chatCtrl, getCurrentHostId, deleteBatchedRun, reconcileCaughtTerminalRun } = params;
  if (!hostId || !chatCtrl || !runId) return undefined;
  const caught = await chatCtrl.catchUpRun(runId);
  if (!caught || getCurrentHostId() !== hostId) return undefined;
  deleteBatchedRun?.(runId);
  useRunStreamStore
    .getState()
    .updateActiveRuns((prev) => (shouldApplyRunSnapshot(prev[runId], caught) ? { ...prev, [runId]: caught } : prev));
  if (!isRunStatusActive(caught.status)) {
    reconcileCaughtTerminalRun?.(runId, caught);
  }
  return caught;
}

/**
 * Fetches the latest page for a BOT session and commits projected messages, ETag,
 * pagination cursor, and offline cache snapshot when the host/controller remain current.
 */
export async function refreshActiveBotSessionPage(params: {
  botId: string;
  sessionId: string;
  hostId: string | undefined;
  ctrl: ReturnType<typeof createBotChatController> | null;
  getCurrentHostId: () => string | undefined;
  getCurrentCtrl: () => ReturnType<typeof createBotChatController> | null;
  conversationsByBot: Readonly<Record<string, readonly MobileConversationItem[]>>;
  pageEtagBySession: Map<string, string>;
  nextBeforeSeq: Record<string, number | undefined>;
  setHasMoreBySession: (updater: (prev: Record<string, boolean>) => Record<string, boolean>) => void;
  setProjectedSessionMessages: (sessionId: string, incoming: readonly MobileChatMessage[]) => void;
  runPageCacheWrite: (hostId: string, write: () => Promise<void>) => void;
  workspaceCache: WorkspaceFrameCache;
}): Promise<void> {
  const { botId, sessionId, hostId, ctrl } = params;
  if (!ctrl || !hostId || !botId || !sessionId) return;
  const page = await ctrl.loadPage(botId, sessionId);
  if (params.getCurrentHostId() !== hostId || params.getCurrentCtrl() !== ctrl) return;
  if (page.etag) params.pageEtagBySession.set(sessionId, page.etag);
  params.nextBeforeSeq[sessionId] = page.nextBeforeSeq;
  params.setHasMoreBySession((prev) => ({ ...prev, [sessionId]: page.hasMore }));
  params.setProjectedSessionMessages(sessionId, page.messages);
  const sessionMeta = (params.conversationsByBot[botId] ?? []).find((c) => c.id === sessionId);
  params.runPageCacheWrite(hostId, () =>
    params.workspaceCache.saveSessionSnapshot(hostId, {
      botId,
      sessionId,
      title: sessionMeta?.title,
      lastSeq: page.messages.at(-1)?.seq ?? 0,
      updatedAt: Date.now(),
      messages: toCacheableMessages(page.messages),
    }),
  );
}

/**
 * Runs mobile foreground recovery: catches up tracked active runs and refreshes
 * actively viewed BOT and Group Chat sessions so missed Desktop turns or silently
 * dropped session subscriptions recover immediately on resume.
 */
export function runForegroundSessionCatchUp(params: {
  hostId: string | undefined;
  rpc: RemoteRpcClient | null;
  chatCtrl: ReturnType<typeof createBotChatController> | null;
  getCurrentHostId: () => string | undefined;
  runTargets: ReadonlyMap<string, RunTarget>;
  deleteBatchedRun: (runId: string) => void;
  reconcileCaughtTerminalRun: (runId: string, caught: MobileActiveRunStream) => void;
  viewedBotSessions: ReadonlyMap<string, string | undefined>;
  viewedGroupSessions: ReadonlyMap<string, string | undefined>;
  loadBotConversation: (botId: string, sessionId?: string) => Promise<string | undefined>;
  loadGroupConversation?: (groupChatId: string, sessionId?: string) => Promise<string | undefined>;
  flushOutbox?: (hostId: string) => void;
}): void {
  const { hostId, rpc, chatCtrl } = params;
  if (!hostId || !rpc || !chatCtrl) return;
  params.flushOutbox?.(hostId);
  const trackedIds = Object.entries(useRunStreamStore.getState().activeRuns)
    .filter(([runId, stream]) => isRunStatusActive(stream.status) || params.runTargets.has(runId))
    .map(([runId]) => runId);
  for (const runId of trackedIds) {
    void catchUpAndReconcileRun({
      runId,
      hostId,
      chatCtrl,
      getCurrentHostId: params.getCurrentHostId,
      deleteBatchedRun: params.deleteBatchedRun,
      reconcileCaughtTerminalRun: params.reconcileCaughtTerminalRun,
    }).catch(() => {});
  }
  for (const [viewedBotId, viewedSessionId] of params.viewedBotSessions.entries()) {
    void params.loadBotConversation(viewedBotId, viewedSessionId).catch(() => {});
  }
  for (const [viewedGroupId, viewedGroupSessionId] of params.viewedGroupSessions.entries()) {
    void params.loadGroupConversation?.(viewedGroupId, viewedGroupSessionId).catch(() => {});
  }
}

/**
 * Captures currently active local BOT run IDs for `botId` before an async
 * `conversations.openBot` RPC starts so reconciliation never prunes a brand-new run triggered mid-flight.
 */
export function captureActiveBotRunIds(botId: string): string[] {
  if (!botId) return [];
  const { activeRuns, runTargets } = useRunStreamStore.getState();
  const ids: string[] = [];
  for (const [runId, stream] of Object.entries(activeRuns)) {
    if (!isRunStatusActive(stream.status)) continue;
    const target = runTargets[runId];
    if (target?.kind === 'bot' && target.botId === botId) {
      ids.push(runId);
    }
  }
  return ids;
}

/**
 * Force-converges pre-snapshot local runs that remain stuck in an active status
 * after reconnect catch-up (e.g. `catchUpRun` failed or `runs.get` returned null)
 * when the host's authoritative active run set confirms they are no longer running.
 */
export function reconcileStaleActiveRunsAgainstSnapshot(params: {
  preSnapshotRunIds: Iterable<string>;
  authoritativeActiveRunIds: ReadonlySet<string> | undefined;
  chatCtrl: Pick<ReturnType<typeof createBotChatController>, 'reconcileRunSnapshot'> | null | undefined;
  rpc: Pick<RemoteRpcClient, 'unsubscribe'> | null | undefined;
  deleteBatchedRun?: (runId: string) => void;
  clearRunTarget: (runId: string) => void;
  nowMs?: number;
}): string[] {
  const { preSnapshotRunIds, authoritativeActiveRunIds, chatCtrl, rpc, deleteBatchedRun, clearRunTarget } = params;
  if (!authoritativeActiveRunIds) return [];
  const endedAt = params.nowMs ?? Date.now();
  const pruned: string[] = [];
  const topicsToUnsubscribe: RemoteTopic[] = [];

  for (const runId of preSnapshotRunIds) {
    if (!runId || authoritativeActiveRunIds.has(runId)) continue;
    const current = useRunStreamStore.getState().activeRuns[runId];
    if (!current || !isRunStatusActive(current.status)) continue;

    deleteBatchedRun?.(runId);
    const reconciled = chatCtrl?.reconcileRunSnapshot(runId, {
      status: 'succeeded',
      endedAt,
      lastSeq: current.lastSeq,
    });
    const settled: MobileActiveRunStream = {
      ...current,
      ...(reconciled ?? {}),
      status: 'succeeded',
      endedAt,
      lastSeq: Math.max(current.lastSeq ?? 0, reconciled?.lastSeq ?? 0),
    };
    useRunStreamStore.getState().updateActiveRuns((prev) => {
      const latest = prev[runId];
      if (!latest || !isRunStatusActive(latest.status)) return prev;
      return shouldApplyRunSnapshot(latest, settled) ? { ...prev, [runId]: settled } : prev;
    });
    clearRunTarget(runId);
    useRunStreamStore.getState().removeActiveEntityRunByRunId(runId);
    topicsToUnsubscribe.push(`run:${runId}` as RemoteTopic);
    pruned.push(runId);
  }

  if (rpc && topicsToUnsubscribe.length > 0) {
    void rpc.unsubscribe(topicsToUnsubscribe).catch(() => {});
  }
  return pruned;
}

/**
 * Catches up all pre-snapshot tracked runs on reconnect and force-converges any
 * remaining zombie runs confirmed absent from the host's authoritative snapshot.
 */
export async function catchUpAndReconcileReconnectRuns(params: {
  runIds: Iterable<string>;
  hostId: string;
  authoritativeActiveRunIds: ReadonlySet<string> | undefined;
  chatCtrl: ReturnType<typeof createBotChatController>;
  rpc: RemoteRpcClient;
  getCurrentHostId: () => string | undefined;
  deleteBatchedRun: (runId: string) => void;
  clearRunTarget: (runId: string) => void;
  reconcileCaughtTerminalRun: (runId: string, caught: MobileActiveRunStream) => void;
}): Promise<void> {
  const preSnapshotRunIds = [...params.runIds];
  if (preSnapshotRunIds.length === 0 || params.getCurrentHostId() !== params.hostId) return;
  await Promise.all(
    preSnapshotRunIds.map(async (runId) => {
      try {
        const caught = await params.chatCtrl.catchUpRun(runId);
        if (caught && params.getCurrentHostId() === params.hostId) {
          params.deleteBatchedRun(runId);
          useRunStreamStore
            .getState()
            .updateActiveRuns((prev) =>
              shouldApplyRunSnapshot(prev[runId], caught) ? { ...prev, [runId]: caught } : prev,
            );
          params.reconcileCaughtTerminalRun(runId, caught);
        }
      } catch {
        // Run may already have settled on host; snapshot reconciliation below converges stale runs.
      }
    }),
  );
  if (params.getCurrentHostId() === params.hostId && params.authoritativeActiveRunIds) {
    reconcileStaleActiveRunsAgainstSnapshot({
      preSnapshotRunIds,
      authoritativeActiveRunIds: params.authoritativeActiveRunIds,
      chatCtrl: params.chatCtrl,
      rpc: params.rpc,
      deleteBatchedRun: params.deleteBatchedRun,
      clearRunTarget: params.clearRunTarget,
    });
  }
}

/**
 * Wraps post-connect host hydration so durable outbox and project offline queues
 * still flush in `finally` whenever the host remains active on the same live RPC,
 * even if snapshot loading or active-run catch-up throws transiently.
 */
export async function runWithGuaranteedOutboxFlush(params: {
  hostId: string;
  rpc: RemoteRpcClient;
  durableOutbox: { loadHost(hostId: string): Promise<unknown> };
  getCurrentHostId: () => string | undefined;
  getCurrentRpc: () => RemoteRpcClient | null;
  flushOutbox: (hostId: string) => unknown;
  flushProjectOfflineQueue?: () => unknown;
  hydrate: () => Promise<void>;
}): Promise<void> {
  try {
    await params.hydrate();
  } finally {
    void params.durableOutbox
      .loadHost(params.hostId)
      .catch(() => {
        // Best-effort outbox load before guaranteed reconnect flush.
        return [];
      })
      .finally(() => {
        if (params.getCurrentHostId() === params.hostId && params.getCurrentRpc() === params.rpc) {
          void Promise.resolve(params.flushOutbox(params.hostId)).catch(() => {
            // Best-effort outbox flush on connect.
          });
          void Promise.resolve(params.flushProjectOfflineQueue?.()).catch(() => {
            // Best-effort project offline queue flush on connect.
          });
        }
      });
  }
}
