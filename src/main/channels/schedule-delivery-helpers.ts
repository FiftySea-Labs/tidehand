import type { Data, Item, Run, Runs, Store } from '../../shared/host';
import { STORE_TABLES, type ChannelOutboundDeliveryRecord } from '../../shared/store-tables';
import { isDeliveryMarkedSent } from './delivery-ledger';

const MAX_SCHEDULE_LINEAGE_DEPTH = 8;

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

export interface ScheduledPushDeliveryTracker {
  claim(params: {
    channelId: string;
    chatId: string;
    runId: string;
    kind?: ChannelOutboundDeliveryRecord['kind'];
  }): boolean;
  markDelivered(params: {
    channelId: string;
    chatId: string;
    runId: string;
    kind?: ChannelOutboundDeliveryRecord['kind'];
  }): void;
  rollback(runId: string, channelId: string): void;
}

/**
 * Claims outbound delivery transactionally before sending a scheduled or follow-up push,
 * marking it delivered only after `sendText` resolves and rolling back on transient failures.
 */
export function deliverScheduledChannelPush(params: {
  store: Store;
  tracker: ScheduledPushDeliveryTracker;
  channelId: string;
  chatId: string;
  runId: string;
  payload: string;
  sendText: (chatId: string, text: string) => Promise<unknown>;
}): boolean {
  const legacyDelivery = params.store.get<ChannelOutboundDeliveryRecord>(
    STORE_TABLES.channel_outbound_deliveries,
    `${params.runId}:${params.channelId}`,
  );
  if (isDeliveryMarkedSent(legacyDelivery)) return false;
  const deliveryMeta = {
    kind: 'schedule_push' as const,
    channelId: params.channelId,
    chatId: params.chatId,
    runId: params.runId,
  };
  if (!params.tracker.claim(deliveryMeta)) return false;
  void (async () => {
    try {
      await params.sendText(params.chatId, params.payload);
      params.tracker.markDelivered(deliveryMeta);
    } catch {
      params.tracker.rollback(params.runId, params.channelId);
    }
  })();
  return true;
}

/**
 * Fans out a settled scheduled or follow-up BOT run to all eligible enabled channels
 * using transactional delivery claims while skipping `noUpdate`, `deferredToBriefing`,
 * and bare `[[no-update]]` outputs.
 */
export function fanOutScheduledChannelPushes(params: {
  store: Store;
  run: Run;
  channels: ReadonlyArray<{
    id: string;
    enabled: boolean;
    defaultBotId?: string;
    ownerDmChatId?: string;
    pushSchedules?: boolean;
    pushFollowUps?: boolean;
  }>;
  getDriver: (channelId: string) => { sendText: (chatId: string, text: string) => Promise<unknown> } | undefined;
  redactForChannel: (channelId: string, text: string) => string;
  tracker: ScheduledPushDeliveryTracker;
}): void {
  const { store, run, channels, getDriver, redactForChannel, tracker } = params;
  const isSchedule = run.request.trigger === 'schedule';
  const isFollowUp = run.request.trigger === 'follow_up' && run.result?.followUpPublished !== false;
  if (!isSchedule && !isFollowUp) return;
  if (run.status !== 'succeeded' && run.status !== 'partial') return;
  const textBody = sanitizeScheduledPushText(run);
  if (!textBody) return;

  const botId = run.request.executor.kind === 'bot' ? run.request.executor.id : undefined;
  if (!botId) return;
  const bot = store.get<Item & { name?: string }>(STORE_TABLES.bots, botId);
  const botName = typeof bot?.name === 'string' ? bot.name : 'BOT';

  for (const channel of channels) {
    if (!channel.enabled || channel.defaultBotId !== botId || !channel.ownerDmChatId) continue;
    if ((isSchedule && !channel.pushSchedules) || (isFollowUp && !channel.pushFollowUps)) continue;
    const driver = getDriver(channel.id);
    if (!driver) continue;
    const prefix = isSchedule ? `[Scheduled · ${botName}]` : `[Follow-up · ${botName}]`;
    const payload = redactForChannel(channel.id, `${prefix}\n${textBody.slice(0, 1800)}`);
    deliverScheduledChannelPush({
      store,
      tracker,
      channelId: channel.id,
      chatId: channel.ownerDmChatId,
      runId: run.id,
      payload,
      sendText: (targetChatId, body) => driver.sendText(targetChatId, body),
    });
  }
}
