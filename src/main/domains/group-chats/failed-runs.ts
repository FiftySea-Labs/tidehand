import type { Run, Store } from '../../../shared/host';
import { isFailedRunDismissed } from '../../../shared/inbox-triage-state';
import { STORE_TABLES } from '../../../shared/store-tables';
import {
  canWriteGroupSession,
  filterAuthorizedGroupMembers,
  getBotGrantMode,
  getGroupGrantMode,
  isBotReadable,
  isGroupWritable,
  isOwnerPolicy,
  OWNER_PRINCIPAL_ID,
  resolveRunPrincipalId,
  type PrincipalAclPolicy,
} from '../../remote/acl';
import { queryRunsForGroupChat } from '../../storage/indexed-queries';
import type { Bot } from '../bots';
import { readGroupLaneCursor, resolveGroupSessionLane } from '../group-chat-history';
import { GROUP_MESSAGES_TABLE, type GroupChat, type GroupMessage, type GroupSession } from '../group-chat-types';
import { assertGroupRetryEligible } from './retry-eligibility';

const MAX_DISPLAYED_GROUP_FAILED_RUNS = 10;

export type GroupFailedRunRecord = Run & {
  botId: string;
  botName: string;
  triggerMessageId?: string;
  groupRoundId?: string;
  retryable: boolean;
};

function resolveGroupRunTriggerMessageId(run: Run): string | undefined {
  const original =
    typeof run.request.input?.originalUserMessageId === 'string' && run.request.input.originalUserMessageId.trim()
      ? run.request.input.originalUserMessageId.trim()
      : undefined;
  if (original) return original;
  return typeof run.request.input?.messageId === 'string' && run.request.input.messageId.trim()
    ? run.request.input.messageId.trim()
    : undefined;
}

function hasPersistedGroupRunContent(run: Run, persistedRunIds: ReadonlySet<string>): boolean {
  if (persistedRunIds.has(run.id)) return true;
  if (run.status === 'partial') {
    return Boolean(
      run.text?.trim() ||
        (run.uiBlocks?.length ?? 0) > 0 ||
        (Array.isArray(run.result?.attachments) && run.result.attachments.length > 0),
    );
  }
  return false;
}

/**
 * Checks whether a failed/interrupted/empty-partial group member run can be retried
 * via `groupChats.retry` right now for the given caller principal.
 */
export function isGroupRunRetryEligible(params: {
  store: Store;
  groupChat: GroupChat;
  session: GroupSession;
  run: Run;
  callerPrincipalId?: string;
  callerPolicy?: PrincipalAclPolicy;
}): boolean {
  const { store, groupChat, session, run, callerPolicy } = params;
  if (groupChat.archived || session.archived) return false;
  if (run.request.trigger !== 'group_message' || run.request.executor.kind !== 'bot') return false;
  const botId = run.request.executor.id;
  if (!groupChat.memberBotIds.includes(botId)) return false;
  const bot = store.get<Bot>(STORE_TABLES.bots, botId);
  if (!bot || bot.archived) return false;

  const triggerMessageId =
    typeof run.request.input?.messageId === 'string' && run.request.input.messageId.trim()
      ? run.request.input.messageId.trim()
      : undefined;
  if (!triggerMessageId) return false;
  const triggerMessage = store.get<GroupMessage>(GROUP_MESSAGES_TABLE, triggerMessageId);
  if (!triggerMessage || triggerMessage.groupSessionId !== session.id) return false;

  const principalId = params.callerPrincipalId ?? OWNER_PRINCIPAL_ID;
  // Strictly require the caller to match the originating run's principal (even for Owner)
  // so retrying a guest-authored failed run can never escalate a guest prompt onto the owner lane.
  if (resolveRunPrincipalId(run) !== principalId) return false;
  if (callerPolicy && !isOwnerPolicy(callerPolicy)) {
    const groupMode = getGroupGrantMode(callerPolicy, groupChat.id);
    if (!isGroupWritable(groupMode)) return false;
    if (!canWriteGroupSession(callerPolicy, groupMode, session, { store, groupChatId: groupChat.id })) return false;
    const writableMembers = filterAuthorizedGroupMembers(callerPolicy, groupChat.memberBotIds, true);
    if (!writableMembers.includes(botId)) return false;
  }

  const laneInfo = resolveGroupSessionLane(principalId, callerPolicy);
  const cursor = readGroupLaneCursor(session, botId, laneInfo);
  try {
    assertGroupRetryEligible(run, triggerMessage, cursor);
    return true;
  } catch {
    return false;
  }
}

/**
 * Selects active, non-dismissed, non-superseded failed/interrupted/empty-partial member runs
 * for a group session so Desktop and Mobile render calm L2 inline error cards directly below
 * the triggering user message with pre-failure tool steps and retry actions intact.
 */
export function selectGroupSessionFailedRuns(params: {
  store: Store;
  groupChat: GroupChat;
  session: GroupSession;
  sessionMessages: readonly GroupMessage[];
  callerPrincipalId?: string;
  callerPolicy?: PrincipalAclPolicy;
  nowMs?: number;
}): GroupFailedRunRecord[] {
  const { store, groupChat, session, sessionMessages, callerPolicy } = params;
  const callerPrincipalId = params.callerPrincipalId ?? OWNER_PRINCIPAL_ID;
  const nowMs = params.nowMs ?? Date.now();
  const persistedRunIds = new Set<string>();
  for (const msg of sessionMessages) {
    if (msg.runId) persistedRunIds.add(msg.runId);
  }

  const sessionRuns = queryRunsForGroupChat(store, groupChat.id)
    .filter((r) => {
      if (r.request.trigger !== 'group_message' || r.request.executor.kind !== 'bot') return false;
      const sid = r.request.target.groupSessionId ?? r.request.target.sessionId;
      return sid === session.id;
    })
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0) || b.id.localeCompare(a.id));

  const isGuestCaller = Boolean(
    (callerPolicy && !isOwnerPolicy(callerPolicy)) || callerPrincipalId !== OWNER_PRINCIPAL_ID,
  );
  // Track the latest run per (triggerMessageId, botId, runPrincipalId) so retrying or succeeding
  // supersedes earlier failures on the same lane without hiding another lane's status.
  const latestKeySeen = new Set<string>();
  const out: GroupFailedRunRecord[] = [];
  for (const run of sessionRuns) {
    const botId = run.request.executor.id;
    const runPrincipalId = resolveRunPrincipalId(run);
    // Enforce lane & ACL isolation BEFORE capping at MAX_DISPLAYED_GROUP_FAILED_RUNS so:
    // 1. Non-owners never see owner-lane (or another guest's) failed run reasoning/steps/errors.
    // 2. Failures from unauthorized member BOTs can never evict a guest's own visible failures.
    if (isGuestCaller) {
      if (runPrincipalId !== callerPrincipalId) continue;
      if (callerPolicy && !isBotReadable(getBotGrantMode(callerPolicy, botId))) continue;
    }

    const triggerMessageId = resolveGroupRunTriggerMessageId(run);
    const dedupeKey = `${triggerMessageId ?? run.request.target.groupRoundId ?? run.id}:${botId}:${runPrincipalId}`;
    if (latestKeySeen.has(dedupeKey)) continue;
    latestKeySeen.add(dedupeKey);

    const isDisplayFailure =
      run.status === 'failed' ||
      run.status === 'interrupted' ||
      (run.status === 'partial' && !hasPersistedGroupRunContent(run, persistedRunIds));
    if (!isDisplayFailure) continue;
    if (hasPersistedGroupRunContent(run, persistedRunIds)) continue;
    if (isFailedRunDismissed(store, callerPrincipalId, run, nowMs)) continue;

    const bot = store.get<Bot>(STORE_TABLES.bots, botId);
    const retryable = isGroupRunRetryEligible({
      store,
      groupChat,
      session,
      run,
      callerPrincipalId,
      callerPolicy,
    });

    out.push({
      ...run,
      botId,
      botName: bot?.name ?? botId,
      ...(triggerMessageId ? { triggerMessageId } : {}),
      ...(run.request.target.groupRoundId ? { groupRoundId: run.request.target.groupRoundId } : {}),
      retryable,
    });
    if (out.length >= MAX_DISPLAYED_GROUP_FAILED_RUNS) break;
  }

  // Return chronologically so older failed turns appear above newer ones in the transcript.
  out.reverse();
  return out;
}
