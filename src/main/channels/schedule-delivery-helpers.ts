import { translateForShared } from '@tidehand/i18n';
import {
  normalizeScheduleChannelDelivery,
  type MessageTriggerMeta,
  type ScheduleChannelDelivery,
} from '@tidehand/remote-protocol';
import { HostError, type Data, type Item, type Run, type Runs, type Store } from '../../shared/host';
import { STORE_TABLES, type ChannelOutboundDeliveryRecord } from '../../shared/store-tables';
import { isDeliveryMarkedSent } from './delivery-ledger';
import { isChannelScheduleBroadcastEnabled, type ChannelSchedulePushScope } from './types';

const MAX_SCHEDULE_LINEAGE_DEPTH = 8;
const MAX_SCHEDULE_PUSH_CHARS = 1800;
const CJK_CHAR_RE = /[\u3400-\u9fff]/;

/**
 * Resolves a human-readable executor label for IM approval/input prompts,
 * looking up `flows` (definition name or top-level name) when `executor.kind === 'flow'`
 * instead of falling back to a raw Flow UUID.
 */
export function resolveChannelExecutorDisplayName(store: Store, executor: { kind: string; id: string }): string {
  if (executor.kind === 'flow') {
    const flow = store.get<Item & { name?: string; definition?: { name?: string } }>(STORE_TABLES.flows, executor.id);
    if (typeof flow?.definition?.name === 'string' && flow.definition.name.trim()) {
      return flow.definition.name.trim();
    }
    if (typeof flow?.name === 'string' && flow.name.trim()) {
      return flow.name.trim();
    }
    return executor.id;
  }
  const bot = store.get<Item & { name?: string }>(STORE_TABLES.bots, executor.id);
  return typeof bot?.name === 'string' && bot.name.trim() ? bot.name.trim() : executor.id;
}

/**
 * Parses a channel DM session `purposeRef` (`channel:<channelId>:dm:<chatId>` or
 * `channel:<channelId>:dm:<chatId>:<threadId>`).
 * Returns `undefined` for group channel sessions or non-channel references.
 */
export function parseChannelDmPurposeRef(
  purposeRef: string | undefined,
): { channelId: string; chatId: string; threadId?: string } | undefined {
  if (typeof purposeRef !== 'string' || !purposeRef.startsWith('channel:')) return undefined;
  const dmMarker = ':dm:';
  const dmIdx = purposeRef.indexOf(dmMarker, 'channel:'.length);
  if (dmIdx <= 'channel:'.length) return undefined;
  const channelId = purposeRef.slice('channel:'.length, dmIdx).trim();
  const rest = purposeRef.slice(dmIdx + dmMarker.length).trim();
  if (!channelId || !rest) return undefined;
  const colonIdx = rest.indexOf(':');
  if (colonIdx === 0) return undefined;
  if (colonIdx > 0) {
    const chatId = rest.slice(0, colonIdx).trim();
    const threadId = rest.slice(colonIdx + 1).trim();
    if (!chatId) return undefined;
    return { channelId, chatId, ...(threadId ? { threadId } : {}) };
  }
  return { channelId, chatId: rest };
}

/**
 * Returns true when `run` itself or any ancestor/root run in its delegation lineage
 * was triggered by a schedule (`trigger === 'schedule'`), ensuring child `object_call`
 * approvals spawned by scheduled BOTs or Flows are forwarded when `pushScheduleApprovals` is enabled.
 */
export function hasScheduledRunAncestor(runs: Runs, run: Run, details?: Data): boolean {
  if (run.request.trigger === 'schedule') return true;
  const seen = new Set<string>([run.id]);
  let cursorId =
    typeof run.request.parentRunId === 'string' && run.request.parentRunId.trim()
      ? run.request.parentRunId.trim()
      : undefined;
  let depth = 0;
  while (cursorId && depth < MAX_SCHEDULE_LINEAGE_DEPTH && !seen.has(cursorId)) {
    seen.add(cursorId);
    const ancestor = runs.get(cursorId);
    if (!ancestor) break;
    if (ancestor.request.trigger === 'schedule') return true;
    cursorId =
      typeof ancestor.request.parentRunId === 'string' && ancestor.request.parentRunId.trim()
        ? ancestor.request.parentRunId.trim()
        : undefined;
    depth += 1;
  }
  const lineageIds: string[] = [];
  if (typeof details?.rootRunId === 'string' && details.rootRunId.trim()) {
    lineageIds.push(details.rootRunId.trim());
  }
  if (Array.isArray(details?.ancestorRunIds)) {
    for (const entry of details.ancestorRunIds) {
      if (typeof entry === 'string' && entry.trim()) lineageIds.push(entry.trim());
    }
  }
  for (const candidateId of lineageIds) {
    if (seen.has(candidateId)) continue;
    seen.add(candidateId);
    const ancestor = runs.get(candidateId);
    if (ancestor?.request.trigger === 'schedule') return true;
  }
  return false;
}

const STANDALONE_NO_UPDATE_RE = /^(?:\s*\[\[no-update\]\]\s*)+$/i;
const INLINE_NO_UPDATE_RE = /(?<!`)\[\[no-update\]\](?!`)/gi;

/**
 * Normalizes outbound scheduled/follow-up text:
 * - Returns `''` when `noUpdate` or `deferredToBriefing` is set, or when the trimmed text
 *   consists solely of `[[no-update]]` markers/whitespace.
 * - Otherwise strips standalone `[[no-update]]` lines and unquoted/non-backticked inline markers
 *   while preserving backticked code references (e.g., `` `[[no-update]]` ``) and fenced blocks,
 *   and collapses stray double spaces and excess blank lines cleanly.
 */
export function sanitizeScheduledPushText(run: Run): string {
  if (run.result?.noUpdate === true || run.result?.deferredToBriefing === true) return '';
  const trimmed = run.text.trim();
  if (!trimmed || STANDALONE_NO_UPDATE_RE.test(trimmed)) return '';

  let inFence = false;
  const cleanedLines: string[] = [];
  for (const line of run.text.split(/\r?\n/)) {
    const lineTrim = line.trim();
    if (/^(?:```|~~~)/u.test(lineTrim)) {
      inFence = !inFence;
      cleanedLines.push(line);
      continue;
    }
    if (inFence) {
      cleanedLines.push(line);
      continue;
    }
    if (STANDALONE_NO_UPDATE_RE.test(line)) {
      continue;
    }
    if (INLINE_NO_UPDATE_RE.test(line)) {
      INLINE_NO_UPDATE_RE.lastIndex = 0;
      const match = line.match(/^([ \t]*)(.*)$/);
      const indent = match?.[1] ?? '';
      const rest = (match?.[2] ?? line)
        .replace(INLINE_NO_UPDATE_RE, '')
        .replace(/[ \t]{2,}/g, ' ')
        .trim();
      if (rest) {
        cleanedLines.push(`${indent}${rest}`);
      }
      continue;
    }
    cleanedLines.push(line);
  }
  return cleanedLines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export interface ScheduledPushChannelCandidate {
  id: string;
  name?: string;
  platform?: string;
  enabled: boolean;
  defaultBotId?: string;
  ownerDmChatId?: string;
  pushSchedules?: boolean;
  pushSchedulesScope?: ChannelSchedulePushScope;
  pushFollowUps?: boolean;
}

export interface ResolvedScheduledPushTarget {
  channel: ScheduledPushChannelCandidate;
  chatId: string;
  /** Optional DM topic/thread identifier when bound to a threaded channel session. */
  threadId?: string;
  /** True when the run's bound session is already this channel's DM session (no mirror needed). */
  isOriginSession: boolean;
}

interface StoredScheduleForDelivery extends Item {
  name?: string;
  mode?: 'bot' | 'flow';
  targetId?: string;
  sessionId?: string;
  channelDelivery?: ScheduleChannelDelivery;
}

interface StoredSessionForDelivery extends Item {
  botId?: string;
  purpose?: string;
  purposeRef?: string;
}

export interface BlockedScheduledPushTarget {
  channel: ScheduledPushChannelCandidate;
  chatId: string;
  errorCode: 'CHANNEL_REBOUND';
}

/**
 * Resolves the exact list of external IM channels eligible to receive an outbound
 * push for a settled scheduled or follow-up run, plus any blocked deliveries that
 * should be persisted as structured failures (such as a rebound `bound_channel` DM).
 */
export function resolveScheduledPushTargetsWithDiagnostics(params: {
  store: Store;
  run: Run;
  channels: ReadonlyArray<ScheduledPushChannelCandidate>;
}): {
  targets: ResolvedScheduledPushTarget[];
  blocked: BlockedScheduledPushTarget[];
} {
  const { store, run, channels } = params;
  const isSchedule = run.request.trigger === 'schedule';
  const isFollowUp = run.request.trigger === 'follow_up' && run.result?.followUpPublished !== false;
  if (!isSchedule && !isFollowUp) return { targets: [], blocked: [] };

  const botId = run.request.executor.kind === 'bot' ? run.request.executor.id : undefined;

  if (isFollowUp) {
    if (!botId) return { targets: [], blocked: [] };
    const targets: ResolvedScheduledPushTarget[] = [];
    for (const channel of channels) {
      if (!channel.enabled || channel.defaultBotId !== botId || !channel.ownerDmChatId) continue;
      if (channel.pushFollowUps !== true) continue;
      targets.push({ channel, chatId: channel.ownerDmChatId, isOriginSession: false });
    }
    return { targets, blocked: [] };
  }

  const scheduleId =
    typeof run.request.origin?.scheduleId === 'string' && run.request.origin.scheduleId.trim()
      ? run.request.origin.scheduleId.trim()
      : undefined;
  const schedule = scheduleId ? store.get<StoredScheduleForDelivery>(STORE_TABLES.schedules, scheduleId) : undefined;
  const delivery = normalizeScheduleChannelDelivery(schedule?.channelDelivery);

  const sessionId =
    typeof run.request.target?.sessionId === 'string' && run.request.target.sessionId.trim()
      ? run.request.target.sessionId.trim()
      : undefined;
  const boundSession = sessionId
    ? store.get<StoredSessionForDelivery>(STORE_TABLES.bot_sessions, sessionId)
    : undefined;
  const boundChannelDm =
    boundSession?.purpose === 'channel' ? parseChannelDmPurposeRef(boundSession.purposeRef) : undefined;

  const byId = new Map<string, ScheduledPushChannelCandidate>();
  for (const ch of channels) byId.set(ch.id, ch);

  if (delivery?.mode === 'none') {
    return { targets: [], blocked: [] };
  }

  if (delivery?.mode === 'selected') {
    const seen = new Set<string>();
    const targets: ResolvedScheduledPushTarget[] = [];
    for (const channelId of delivery.channelIds) {
      if (seen.has(channelId)) continue;
      seen.add(channelId);
      const channel = byId.get(channelId);
      if (!channel || !channel.enabled || !channel.ownerDmChatId) continue;
      const isOriginSession = Boolean(
        boundChannelDm && boundChannelDm.channelId === channel.id && boundChannelDm.chatId === channel.ownerDmChatId,
      );
      targets.push({
        channel,
        chatId: channel.ownerDmChatId,
        ...(isOriginSession && boundChannelDm?.threadId ? { threadId: boundChannelDm.threadId } : {}),
        isOriginSession,
      });
    }
    return { targets, blocked: [] };
  }

  if (delivery?.mode === 'bound_channel' || (!delivery && boundChannelDm)) {
    if (!boundChannelDm) return { targets: [], blocked: [] };
    const channel = byId.get(boundChannelDm.channelId);
    if (!channel || !channel.enabled || !channel.ownerDmChatId) return { targets: [], blocked: [] };
    if (channel.ownerDmChatId !== boundChannelDm.chatId) {
      return {
        targets: [],
        blocked: [{ channel, chatId: boundChannelDm.chatId, errorCode: 'CHANNEL_REBOUND' }],
      };
    }
    return {
      targets: [
        {
          channel,
          chatId: channel.ownerDmChatId,
          ...(boundChannelDm.threadId ? { threadId: boundChannelDm.threadId } : {}),
          isOriginSession: true,
        },
      ],
      blocked: [],
    };
  }

  // Legacy schedule with `channelDelivery === undefined` on a non-channel session:
  // only broadcast to channels that explicitly opted into `broadcast_default_bot`.
  if (!botId) return { targets: [], blocked: [] };
  const targets: ResolvedScheduledPushTarget[] = [];
  for (const channel of channels) {
    if (!channel.enabled || channel.defaultBotId !== botId || !channel.ownerDmChatId) continue;
    if (
      !isChannelScheduleBroadcastEnabled({
        pushSchedules: Boolean(channel.pushSchedules),
        pushSchedulesScope: channel.pushSchedulesScope,
      })
    ) {
      continue;
    }
    targets.push({ channel, chatId: channel.ownerDmChatId, isOriginSession: false });
  }
  return { targets, blocked: [] };
}

export function resolveScheduledPushTargets(params: {
  store: Store;
  run: Run;
  channels: ReadonlyArray<ScheduledPushChannelCandidate>;
}): ResolvedScheduledPushTarget[] {
  return resolveScheduledPushTargetsWithDiagnostics(params).targets;
}

/**
 * Formats an outbound scheduled push body, clipping to the platform-safe budget and
 * appending a concise fallback note when the run includes interactive UI blocks that
 * cannot be rendered natively on the target IM channel.
 */
export function buildScheduledPushPayload(params: {
  prefix: string;
  textBody: string;
  hasInteractiveBlocks: boolean;
  hasDeliverableAttachments?: boolean;
  supportsInteractiveCards?: boolean;
}): string {
  const needsCardNote = params.hasInteractiveBlocks && params.supportsInteractiveCards !== true;
  const needsAttachmentNote = params.hasDeliverableAttachments === true;
  const preferZh = CJK_CHAR_RE.test(params.prefix) || CJK_CHAR_RE.test(params.textBody);
  const locale = preferZh ? 'zh-CN' : 'en';
  const notes: string[] = [];
  if (needsCardNote) notes.push(translateForShared(locale)('common.trigger.scheduleInteractiveCardNote'));
  if (needsAttachmentNote) notes.push(translateForShared(locale)('common.trigger.scheduleAttachmentNote'));
  const footer = notes.length > 0 ? `\n\n${notes.join('\n')}` : '';
  const bodyBudget = Math.max(200, MAX_SCHEDULE_PUSH_CHARS - footer.length);
  const clipped = params.textBody.slice(0, bodyBudget);
  return `${params.prefix}\n${clipped}${footer}`;
}

export interface ScheduledPushDeliveryTracker {
  claim(params: {
    channelId: string;
    channelName?: string;
    platform?: string;
    chatId: string;
    runId: string;
    scheduleId?: string;
    kind?: ChannelOutboundDeliveryRecord['kind'];
  }): boolean;
  markDelivered(params: {
    channelId: string;
    channelName?: string;
    platform?: string;
    chatId: string;
    runId: string;
    scheduleId?: string;
    mirroredMessageId?: string;
    kind?: ChannelOutboundDeliveryRecord['kind'];
  }): void;
  markFailed?(params: {
    channelId: string;
    channelName?: string;
    platform?: string;
    chatId: string;
    runId: string;
    scheduleId?: string;
    kind?: ChannelOutboundDeliveryRecord['kind'];
    errorCode: string;
  }): void;
  rollback(runId: string, channelId: string): void;
}

/**
 * Claims outbound delivery transactionally before sending a scheduled or follow-up push,
 * recording structured failure codes on send errors instead of silently discarding them,
 * and optionally mirroring successfully pushed messages into the target channel session.
 */
export function deliverScheduledChannelPush(params: {
  store: Store;
  tracker: ScheduledPushDeliveryTracker;
  channelId: string;
  channelName?: string;
  platform?: string;
  chatId: string;
  runId: string;
  scheduleId?: string;
  payload: string;
  sendText: (chatId: string, text: string) => Promise<unknown>;
  onDelivered?: () => string | undefined;
  onSettled?: (result: { status: 'sent' | 'failed'; errorCode?: string }) => void;
}): boolean {
  const legacyDelivery = params.store.get<ChannelOutboundDeliveryRecord>(
    STORE_TABLES.channel_outbound_deliveries,
    `${params.runId}:${params.channelId}`,
  );
  if (isDeliveryMarkedSent(legacyDelivery)) return false;
  const deliveryMeta = {
    kind: 'schedule_push' as const,
    channelId: params.channelId,
    ...(params.channelName ? { channelName: params.channelName } : {}),
    ...(params.platform ? { platform: params.platform } : {}),
    chatId: params.chatId,
    runId: params.runId,
    ...(params.scheduleId ? { scheduleId: params.scheduleId } : {}),
  };
  if (!params.tracker.claim(deliveryMeta)) return false;
  void (async () => {
    try {
      await params.sendText(params.chatId, params.payload);
      let mirroredMessageId: string | undefined;
      try {
        mirroredMessageId = params.onDelivered?.();
      } catch {
        // Mirror write failure must never revert a confirmed external send.
      }
      params.tracker.markDelivered({
        ...deliveryMeta,
        ...(mirroredMessageId ? { mirroredMessageId } : {}),
      });
      params.onSettled?.({ status: 'sent' });
    } catch (error) {
      const errorCode = error instanceof HostError ? error.code : 'CHANNEL_SEND_FAILED';
      if (params.tracker.markFailed) {
        params.tracker.markFailed({ ...deliveryMeta, errorCode });
      } else {
        params.tracker.rollback(params.runId, params.channelId);
      }
      params.onSettled?.({ status: 'failed', errorCode });
    }
  })();
  return true;
}

export interface MirrorScheduledPushParams {
  botId: string;
  channelId: string;
  chatId: string;
  sessionKey: string;
  sessionTitle: string;
  text: string;
  runId: string;
  trigger: MessageTriggerMeta;
}

/**
 * Fans out a settled scheduled (BOT or Flow) or follow-up BOT run to all eligible
 * enabled channels using explicit per-schedule delivery targets and transactional
 * delivery claims while skipping `noUpdate`, `deferredToBriefing`, and bare `[[no-update]]`.
 */
export function fanOutScheduledChannelPushes(params: {
  store: Store;
  run: Run;
  channels: ReadonlyArray<ScheduledPushChannelCandidate>;
  getDriver: (channelId: string) =>
    | {
        supportsInteractiveCards?: boolean;
        sendText: (
          chatId: string,
          text: string,
          replyToMessageId?: string,
          options?: { threadId?: string },
        ) => Promise<unknown>;
      }
    | undefined;
  redactForChannel: (channelId: string, text: string) => string;
  tracker: ScheduledPushDeliveryTracker;
  hasDeliverableAttachments?: boolean;
  mirrorToChannelSession?: (mirror: MirrorScheduledPushParams) => string | undefined;
  onDeliverySettled?: (params: {
    runId: string;
    scheduleId?: string;
    channelId: string;
    status: 'sent' | 'failed';
    errorCode?: string;
  }) => void;
}): void {
  const {
    store,
    run,
    channels,
    getDriver,
    redactForChannel,
    tracker,
    hasDeliverableAttachments,
    mirrorToChannelSession,
    onDeliverySettled,
  } = params;
  const isSchedule = run.request.trigger === 'schedule';
  const isFollowUp = run.request.trigger === 'follow_up' && run.result?.followUpPublished !== false;
  if (!isSchedule && !isFollowUp) return;
  if (run.status !== 'succeeded' && run.status !== 'partial') return;
  const textBody = sanitizeScheduledPushText(run);
  if (!textBody) return;

  const { targets, blocked } = resolveScheduledPushTargetsWithDiagnostics({ store, run, channels });
  const scheduleId =
    typeof run.request.origin?.scheduleId === 'string' && run.request.origin.scheduleId.trim()
      ? run.request.origin.scheduleId.trim()
      : undefined;

  for (const item of blocked) {
    if (tracker.markFailed) {
      tracker.markFailed({
        kind: 'schedule_push',
        channelId: item.channel.id,
        ...(item.channel.name ? { channelName: item.channel.name } : {}),
        ...(item.channel.platform ? { platform: item.channel.platform } : {}),
        chatId: item.chatId,
        runId: run.id,
        ...(scheduleId ? { scheduleId } : {}),
        errorCode: item.errorCode,
      });
      onDeliverySettled?.({
        runId: run.id,
        ...(scheduleId ? { scheduleId } : {}),
        channelId: item.channel.id,
        status: 'failed',
        errorCode: item.errorCode,
      });
    }
  }
  if (targets.length === 0) return;

  const executorName = resolveChannelExecutorDisplayName(store, run.request.executor);
  const sourceLabel =
    typeof run.request.origin?.sourceLabel === 'string' && run.request.origin.sourceLabel.trim()
      ? run.request.origin.sourceLabel.trim()
      : executorName;
  const scheduledAt =
    typeof run.request.origin?.scheduledForUtc === 'number' && Number.isFinite(run.request.origin.scheduledForUtc)
      ? run.request.origin.scheduledForUtc
      : undefined;
  const hasInteractiveBlocks = Array.isArray(run.uiBlocks) && run.uiBlocks.length > 0;
  const prefix = isSchedule ? `[Scheduled · ${executorName}]` : `[Follow-up · ${executorName}]`;

  for (const target of targets) {
    const { channel, chatId, threadId, isOriginSession } = target;
    const driver = getDriver(channel.id);
    if (!driver) continue;
    const rawPayload = buildScheduledPushPayload({
      prefix,
      textBody,
      hasInteractiveBlocks,
      hasDeliverableAttachments,
      supportsInteractiveCards: driver.supportsInteractiveCards,
    });
    const payload = redactForChannel(channel.id, rawPayload);
    // Always mirror into the channel's default BOT (the single BOT that receives inbound 1:1 DMs on
    // this channel) so follow-up replies in external IM retain full context without spawning orphan sessions.
    const mirrorBotId = channel.defaultBotId;
    const isCrossExecutor = run.request.executor.kind !== 'bot' || run.request.executor.id !== mirrorBotId;
    const mirrorTriggerLabel =
      isCrossExecutor && !sourceLabel.includes(executorName) ? `${executorName} · ${sourceLabel}` : sourceLabel;
    deliverScheduledChannelPush({
      store,
      tracker,
      channelId: channel.id,
      channelName: channel.name,
      platform: channel.platform,
      chatId,
      runId: run.id,
      scheduleId,
      payload,
      sendText: (targetChatId, body) =>
        driver.sendText(targetChatId, body, undefined, threadId ? { threadId } : undefined),
      onDelivered:
        isSchedule && !isOriginSession && mirrorToChannelSession && mirrorBotId
          ? () => {
              const mirroredBody = redactForChannel(channel.id, textBody.slice(0, MAX_SCHEDULE_PUSH_CHARS));
              return mirrorToChannelSession({
                botId: mirrorBotId,
                channelId: channel.id,
                chatId,
                sessionKey: `channel:${channel.id}:dm:${chatId}`,
                sessionTitle: `${channel.name || channel.platform || 'Channel'} · Direct`,
                text: mirroredBody,
                runId: run.id,
                trigger: {
                  kind: 'schedule_push',
                  label: mirrorTriggerLabel,
                  ...(scheduleId ? { sourceId: scheduleId } : {}),
                  ...(scheduledAt !== undefined ? { scheduledAt } : {}),
                },
              });
            }
          : undefined,
      onSettled: (res) =>
        onDeliverySettled?.({
          runId: run.id,
          ...(scheduleId ? { scheduleId } : {}),
          channelId: channel.id,
          status: res.status,
          ...(res.errorCode ? { errorCode: res.errorCode } : {}),
        }),
    });
  }
}
