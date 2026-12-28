/**
 * Supplemental Unified Inbox failure & switch-offer collectors covering Group Chat
 * sessions, Flow model switch offers, and dedicated scheduled BOT sessions.
 */

import { makeInboxItemId, type InboxEntityRef, type UnifiedInboxItem } from '@tidehand/remote-protocol';
import type { Item, Run } from '../../shared/host';
import { isFailedRunDismissed } from '../../shared/inbox-triage-state';
import { STORE_TABLES } from '../../shared/store-tables';
import { OWNER_PRINCIPAL_ID, resolveRunPrincipalId } from '../remote/acl';
import { queryRecentRunsBySession } from '../storage/indexed-queries';
import type { GroupChat, GroupSession } from './group-chat-types';
import { isGroupRunRetryEligible } from './group-chats/failed-runs';
import { clipInboxText as clip, formatInboxRunFailureText, type InboxSourceContext } from './inbox-types';

type GroupSessionRow = Item & {
  groupChatId: string;
  title?: string;
  archived?: boolean;
};

type ScheduleBotSessionRow = Item & {
  botId: string;
  title?: string;
  purpose?: string;
  archived?: boolean;
};

export type RunBrowserAuthPayload = {
  profileKey?: string;
  profileName?: string;
  domain?: string;
  url?: string;
};

export type RunUnattendedBlockedPayload = {
  toolName?: string;
  domain?: string;
  reason?: string;
};

/**
 * Extracts structured browser-auth / unattended-approval guardrail signals
 * attached to a run's settlement result so BOT and Flow Inbox collectors
 * surface them even when the run settled with `status: 'succeeded'`.
 */
export function extractRunGuardrailSignals(run: Run): {
  hasUnattendedBlock: boolean;
  hasBrowserAuth: boolean;
  browserAuth: RunBrowserAuthPayload | undefined;
  unattended: RunUnattendedBlockedPayload | undefined;
  guardrailSummary: string | undefined;
  fingerprintSuffix: 'auth' | 'block' | 'err';
} {
  const browserAuth = run.result?.browserAuthRequired as RunBrowserAuthPayload | undefined;
  const unattended = run.result?.unattendedBlocked as RunUnattendedBlockedPayload | undefined;
  const hasBrowserAuth = Boolean(browserAuth);
  const hasUnattendedBlock = Boolean(unattended);
  const guardrailSummary = hasBrowserAuth
    ? clip(
        browserAuth?.domain
          ? `${browserAuth.domain} requires sign-in (${browserAuth.profileName ?? browserAuth.profileKey ?? 'Browser'})`
          : `Browser sign-in required (${browserAuth?.profileName ?? browserAuth?.profileKey ?? 'Browser'})`,
      )
    : hasUnattendedBlock
      ? clip(`Blocked unattended action (${unattended?.toolName ?? 'approval'})`)
      : undefined;
  const fingerprintSuffix = hasBrowserAuth ? 'auth' : hasUnattendedBlock ? 'block' : 'err';
  return {
    hasUnattendedBlock,
    hasBrowserAuth,
    browserAuth,
    unattended,
    guardrailSummary,
    fingerprintSuffix,
  };
}

function formatSwitchOfferLabel(switchOffer: NonNullable<Run['switchOffer']>): string {
  return (
    switchOffer.candidate?.modelName || switchOffer.candidate?.modelId || switchOffer.routeName || 'Fallback model'
  );
}

/**
 * Selects the latest attempt per member BOT within a group session's most recent `groupRoundId`
 * (falling back to the single newest run when `groupRoundId` is absent).
 */
export function selectLatestGroupRoundMemberRuns(sessionRuns: readonly Run[]): {
  latestRoundId?: string;
  runs: Run[];
} {
  const sorted = [...sessionRuns].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0) || b.id.localeCompare(a.id));
  const newest = sorted[0];
  if (!newest) return { runs: [] };
  const latestRoundId =
    typeof newest.request.target.groupRoundId === 'string' && newest.request.target.groupRoundId.trim()
      ? newest.request.target.groupRoundId.trim()
      : undefined;
  const roundRuns = latestRoundId ? sorted.filter((r) => r.request.target.groupRoundId === latestRoundId) : [newest];
  const latestByMember = new Map<string, Run>();
  for (const run of roundRuns) {
    const memberKey = run.request.executor.kind === 'bot' ? run.request.executor.id : run.id;
    if (!latestByMember.has(memberKey)) {
      latestByMember.set(memberKey, run);
    }
  }
  return { latestRoundId, runs: Array.from(latestByMember.values()) };
}

/**
 * Selects the failed/interrupted member run with the latest end timestamp in a group
 * session's most recent round (optionally strictly after `afterTs`).
 */
export function selectLatestGroupRoundFailedRun(
  sessionRuns: readonly Run[],
  afterTs?: number,
): { run: Run; errorAt: number } | undefined {
  let latest: { run: Run; errorAt: number } | undefined;
  for (const run of selectLatestGroupRoundMemberRuns(sessionRuns).runs) {
    if (run.status !== 'failed' && run.status !== 'interrupted') continue;
    const errorAt = run.endedAt ?? run.createdAt ?? 0;
    if (typeof afterTs === 'number' && errorAt <= afterTs) continue;
    if (!latest || errorAt > latest.errorAt || (errorAt === latest.errorAt && run.id > latest.run.id)) {
      latest = { run, errorAt };
    }
  }
  return latest;
}

/**
 * Collects actionable `switch_offer` and `failed_bot_turn` items for active Group Chat
 * sessions and dedicated `purpose === 'schedule'` BOT sessions.
 */
export function collectGroupAndScheduleRunFailures(ctx: InboxSourceContext, runs: readonly Run[]): UnifiedInboxItem[] {
  const items: UnifiedInboxItem[] = [];

  const activeGroupSessions = new Map<string, GroupSessionRow>();
  for (const sess of ctx.store.list<GroupSessionRow>(STORE_TABLES.group_sessions)) {
    if (sess.archived || !ctx.activeGroupIds.has(sess.groupChatId)) continue;
    activeGroupSessions.set(sess.id, sess);
  }

  const activeScheduleSessions = new Map<string, ScheduleBotSessionRow>();
  for (const sess of ctx.store.list<ScheduleBotSessionRow>(STORE_TABLES.bot_sessions)) {
    if (sess.archived || sess.purpose !== 'schedule' || !ctx.activeBotIds.has(sess.botId)) continue;
    activeScheduleSessions.set(sess.id, sess);
  }

  const groupRunsBySession = new Map<string, Run[]>();
  const latestScheduleRunBySession = new Map<string, Run>();

  for (const run of runs) {
    if (run.request.trigger === 'group_message') {
      const groupSessionId =
        typeof run.request.target.groupSessionId === 'string'
          ? run.request.target.groupSessionId
          : typeof run.request.target.sessionId === 'string'
            ? run.request.target.sessionId
            : '';
      if (!groupSessionId || !activeGroupSessions.has(groupSessionId)) continue;
      const list = groupRunsBySession.get(groupSessionId);
      if (list) list.push(run);
      else groupRunsBySession.set(groupSessionId, [run]);
      continue;
    }

    if (run.request.executor.kind === 'bot') {
      const sessionId = typeof run.request.target.sessionId === 'string' ? run.request.target.sessionId : '';
      if (!sessionId || !activeScheduleSessions.has(sessionId)) continue;
      const prev = latestScheduleRunBySession.get(sessionId);
      if (!prev || run.createdAt > prev.createdAt || (run.createdAt === prev.createdAt && run.id > prev.id)) {
        latestScheduleRunBySession.set(sessionId, run);
      }
    }
  }

  for (const [groupSessionId, sessionRuns] of groupRunsBySession) {
    const sess = activeGroupSessions.get(groupSessionId)!;
    const groupChatId = sess.groupChatId;
    const groupName = ctx.groupNames.get(groupChatId) ?? groupChatId;
    const { latestRoundId, runs: latestMemberRuns } = selectLatestGroupRoundMemberRuns(sessionRuns);
    for (const run of latestMemberRuns) {
      const botId = run.request.executor.kind === 'bot' ? run.request.executor.id : undefined;
      const botName = botId ? (ctx.botNames.get(botId) ?? botId) : undefined;
      const at = typeof run.endedAt === 'number' ? run.endedAt : run.createdAt;
      const switchOffer = run.switchOffer;
      const isFailure = run.status === 'failed' || run.status === 'interrupted' || run.status === 'partial';

      if (switchOffer && !run.needsVerification && isFailure) {
        const rawSummary = formatInboxRunFailureText(
          run,
          `Fallback available for ${botName ?? groupName}`,
          switchOffer.reason,
        );
        const attributedSummary = clip(botName ? `${botName}: ${rawSummary}` : rawSummary);
        items.push({
          id: makeInboxItemId('switch_offer', run.id),
          kind: 'switch_offer',
          group: 'decide',
          ref: run.id,
          createdAt: at,
          updatedAt: at,
          fingerprint: `switch:${run.id}`,
          availability: 'all',
          blocking: true,
          batchActions: [],
          entity: {
            kind: 'group',
            id: groupChatId,
            name: groupName,
            sessionId: groupSessionId,
            sessionTitle: sess.title,
            runId: run.id,
          },
          title: `Switch to ${formatSwitchOfferLabel(switchOffer)}`,
          summary: attributedSummary,
          payload: {
            runId: run.id,
            groupChatId,
            sessionId: groupSessionId,
            ...(botId ? { botId } : {}),
            ...(botName ? { botName } : {}),
            ...(latestRoundId ? { groupRoundId: latestRoundId } : {}),
            switchOffer,
            error: run.error,
            errorDetail: run.errorDetail,
          },
        });
        continue;
      }

      if (isFailure) {
        // `runs` may come from lightweight `queryInboxRunProjections` (which omits `request.input`);
        // load the full run record by primary key so trigger message, dismissal, and retry eligibility check accurately.
        const fullRun = ctx.store.get<Run>(STORE_TABLES.runs, run.id) ?? run;
        if (
          fullRun.status === 'partial' &&
          Boolean(
            fullRun.text?.trim() ||
              (fullRun.uiBlocks?.length ?? 0) > 0 ||
              (Array.isArray(fullRun.result?.attachments) && fullRun.result.attachments.length > 0),
          )
        ) {
          continue;
        }
        const callerPrincipalId = ctx.principalId ?? OWNER_PRINCIPAL_ID;
        if (isFailedRunDismissed(ctx.store, callerPrincipalId, fullRun, ctx.nowMs)) {
          continue;
        }
        const rawSummary = formatInboxRunFailureText(run, `Run ${run.status}`);
        const attributedSummary = clip(botName ? `${botName}: ${rawSummary}` : rawSummary);
        const itemRef = botId ? `group:${groupSessionId}:${botId}` : `group:${groupSessionId}`;
        const groupChatRecord = ctx.store.get<GroupChat>(STORE_TABLES.group_chats, groupChatId);
        const fullGroupSession = ctx.store.get<GroupSession>(STORE_TABLES.group_sessions, groupSessionId);
        const canRetryGroupTurn = Boolean(
          groupChatRecord &&
            fullGroupSession &&
            isGroupRunRetryEligible({
              store: ctx.store,
              groupChat: groupChatRecord,
              session: fullGroupSession,
              run: fullRun,
              callerPrincipalId,
            }),
        );
        items.push({
          id: makeInboxItemId('failed_bot_turn', itemRef),
          kind: 'failed_bot_turn',
          group: 'fix',
          ref: itemRef,
          createdAt: run.createdAt,
          updatedAt: at,
          fingerprint: `grouprun:${run.id}:${run.status}`,
          availability: 'all',
          blocking: false,
          batchActions: canRetryGroupTurn ? ['dismiss', 'retry_run'] : ['dismiss'],
          entity: {
            kind: 'group',
            id: groupChatId,
            name: groupName,
            sessionId: groupSessionId,
            sessionTitle: sess.title,
            runId: run.id,
          },
          title: attributedSummary,
          summary: attributedSummary,
          payload: {
            runId: run.id,
            groupChatId,
            sessionId: groupSessionId,
            ...(botId ? { botId } : {}),
            ...(botName ? { botName } : {}),
            ...(latestRoundId ? { groupRoundId: latestRoundId } : {}),
            status: run.status,
            error: run.error,
            errorDetail: run.errorDetail,
          },
        });
      }
    }
  }

  for (const [sessionId, run] of latestScheduleRunBySession) {
    const sess = activeScheduleSessions.get(sessionId)!;
    const botId = sess.botId;
    const botName = ctx.botNames.get(botId) ?? botId;
    const at = typeof run.endedAt === 'number' ? run.endedAt : run.createdAt;
    const isFailure = run.status === 'failed' || run.status === 'interrupted' || run.status === 'partial';
    const { hasUnattendedBlock, hasBrowserAuth, browserAuth, unattended, guardrailSummary, fingerprintSuffix } =
      extractRunGuardrailSignals(run);
    if (!isFailure && !hasUnattendedBlock && !hasBrowserAuth) continue;

    if (isFailure && run.switchOffer && !run.needsVerification) {
      const switchOffer = run.switchOffer;
      items.push({
        id: makeInboxItemId('switch_offer', run.id),
        kind: 'switch_offer',
        group: 'decide',
        ref: run.id,
        createdAt: at,
        updatedAt: at,
        fingerprint: `switch:${run.id}`,
        availability: 'all',
        blocking: true,
        batchActions: [],
        entity: {
          kind: 'bot',
          id: botId,
          name: botName,
          sessionId,
          sessionTitle: sess.title,
          runId: run.id,
        },
        title: `Switch to ${formatSwitchOfferLabel(switchOffer)}`,
        summary: formatInboxRunFailureText(run, `Fallback available for ${botName}`, switchOffer.reason),
        payload: {
          runId: run.id,
          botId,
          sessionId,
          switchOffer,
          error: run.error,
          errorDetail: run.errorDetail,
        },
      });
      continue;
    }

    const summary = guardrailSummary ?? formatInboxRunFailureText(run, `Scheduled run ${run.status}`);
    const fingerprint =
      hasBrowserAuth || hasUnattendedBlock
        ? `run:${run.id}:${run.status}:${fingerprintSuffix}`
        : `run:${run.id}:${run.status}`;
    items.push({
      id: makeInboxItemId('failed_bot_turn', sessionId),
      kind: 'failed_bot_turn',
      group: 'fix',
      ref: sessionId,
      createdAt: run.createdAt,
      updatedAt: at,
      fingerprint,
      availability: 'all',
      blocking: false,
      batchActions: ['dismiss'],
      entity: {
        kind: 'bot',
        id: botId,
        name: botName,
        sessionId,
        sessionTitle: sess.title,
        runId: run.id,
      },
      title: summary,
      summary,
      payload: {
        runId: run.id,
        botId,
        sessionId,
        status: run.status,
        error: run.error,
        errorDetail: run.errorDetail,
        ...(browserAuth ? { browserAuthRequired: browserAuth } : {}),
        ...(unattended ? { unattendedBlocked: unattended } : {}),
      },
    });
  }

  return items;
}

/**
 * Builds a `decide`-tier `switch_offer` item for a failed Flow run when an active
 * fallback model switch offer is available.
 */
export function buildFlowSwitchOfferItem(flowId: string, flowName: string, run: Run): UnifiedInboxItem | null {
  const switchOffer = run.switchOffer;
  const isFailure = run.status === 'failed' || run.status === 'interrupted' || run.status === 'partial';
  if (!switchOffer || run.needsVerification || !isFailure) return null;
  const at = typeof run.endedAt === 'number' ? run.endedAt : run.createdAt;
  return {
    id: makeInboxItemId('switch_offer', run.id),
    kind: 'switch_offer',
    group: 'decide',
    ref: run.id,
    createdAt: at,
    updatedAt: at,
    fingerprint: `switch:${run.id}`,
    availability: 'all',
    blocking: true,
    batchActions: [],
    entity: {
      kind: 'flow',
      id: flowId,
      name: flowName,
      runId: run.id,
    },
    title: `Switch to ${formatSwitchOfferLabel(switchOffer)}`,
    summary: formatInboxRunFailureText(run, `Fallback available for ${flowName}`, switchOffer.reason),
    payload: {
      runId: run.id,
      flowId,
      switchOffer,
      error: run.error,
      errorDetail: run.errorDetail,
    },
  };
}

export type AutoPausedScheduleRow = Item & {
  name?: string;
  mode?: 'bot' | 'flow';
  targetId?: string;
  sessionId?: string;
  enabled?: boolean;
  deleted?: boolean;
  archived?: boolean;
  autoPausedAt?: number;
  autoPausedReason?: string;
  consecutiveUnattendedBlocks?: number;
  terminalIssue?: {
    kind: 'failed' | 'missed' | 'blocked';
    occurredAt: number;
    occurrenceId?: string;
    runId?: string;
    reason?: string;
  };
};

/**
 * Projects auto-paused schedules (paused after consecutive unattended blocks) into
 * `fix`-tier `schedule_or_watcher_paused` Unified Inbox cards so desktop users see them directly.
 */
export function collectAutoPausedScheduleItems(
  ctx: InboxSourceContext,
  schedules: Iterable<AutoPausedScheduleRow>,
): UnifiedInboxItem[] {
  const items: UnifiedInboxItem[] = [];
  for (const sched of schedules) {
    if (sched.deleted || sched.archived || sched.enabled || typeof sched.autoPausedAt !== 'number') continue;
    const targetId = sched.targetId ?? sched.id;
    if (sched.mode === 'flow' && !ctx.activeFlowIds.has(targetId)) continue;
    if (sched.mode !== 'flow' && !ctx.activeBotIds.has(targetId)) continue;
    const entity: InboxEntityRef =
      sched.mode === 'flow'
        ? { kind: 'flow', id: targetId, name: ctx.flowNames.get(targetId) ?? sched.name ?? targetId }
        : {
            kind: 'bot',
            id: targetId,
            name: ctx.botNames.get(targetId) ?? sched.name ?? targetId,
            ...(sched.sessionId ? { sessionId: sched.sessionId } : {}),
          };
    const reason =
      typeof sched.autoPausedReason === 'string' && sched.autoPausedReason.trim()
        ? sched.autoPausedReason.trim()
        : 'UNATTENDED_BLOCKED';
    const blocks =
      typeof sched.consecutiveUnattendedBlocks === 'number' && sched.consecutiveUnattendedBlocks > 0
        ? sched.consecutiveUnattendedBlocks
        : 2;
    const scheduleLabel = sched.name?.trim() || 'Scheduled task';
    items.push({
      id: makeInboxItemId('schedule_or_watcher_paused', `schedule_auto_paused:${sched.id}`),
      kind: 'schedule_or_watcher_paused',
      group: 'fix',
      ref: `schedule_auto_paused:${sched.id}`,
      createdAt: sched.autoPausedAt,
      updatedAt: sched.autoPausedAt,
      fingerprint: `sched_autopause:${sched.id}:${sched.autoPausedAt}:${reason}`,
      availability: 'all',
      blocking: false,
      batchActions: ['dismiss'],
      entity,
      title: clip(`${scheduleLabel} auto-paused`),
      summary: clip(`Auto-paused after ${blocks} consecutive blocked runs (${reason}).`),
      payload: {
        kind: 'schedule_auto_paused',
        scheduleId: sched.id,
        scheduleName: scheduleLabel,
        autoPausedAt: sched.autoPausedAt,
        reason,
        consecutiveBlocks: blocks,
      },
    });
  }
  return items;
}

/**
 * Projects active one-off/final schedules with unresolved `terminalIssue` into
 * `fix`-tier `schedule_or_watcher_paused` Unified Inbox cards.
 */
export function collectTerminalIssueScheduleItems(
  ctx: InboxSourceContext,
  schedules: Iterable<AutoPausedScheduleRow>,
): { items: UnifiedInboxItem[]; scheduleIds: Set<string> } {
  const items: UnifiedInboxItem[] = [];
  const scheduleIds = new Set<string>();
  for (const sched of schedules) {
    if (sched.deleted || sched.archived || !sched.terminalIssue) continue;
    const targetId = sched.targetId ?? sched.id;
    if (sched.mode === 'flow' && !ctx.activeFlowIds.has(targetId)) continue;
    if (sched.mode !== 'flow' && !ctx.activeBotIds.has(targetId)) continue;
    const entity: InboxEntityRef =
      sched.mode === 'flow'
        ? { kind: 'flow', id: targetId, name: ctx.flowNames.get(targetId) ?? sched.name ?? targetId }
        : {
            kind: 'bot',
            id: targetId,
            name: ctx.botNames.get(targetId) ?? sched.name ?? targetId,
            ...(sched.sessionId ? { sessionId: sched.sessionId } : {}),
          };
    const issue = sched.terminalIssue;
    scheduleIds.add(sched.id);
    items.push({
      id: makeInboxItemId('schedule_or_watcher_paused', `schedule:${sched.id}`),
      kind: 'schedule_or_watcher_paused',
      group: 'fix',
      ref: `schedule:${sched.id}`,
      createdAt: issue.occurredAt,
      updatedAt: issue.occurredAt,
      fingerprint: `sched_issue:${sched.id}:${issue.kind}:${issue.occurredAt}`,
      availability: 'all',
      blocking: false,
      batchActions: ['dismiss'],
      entity,
      title: clip(sched.name || `Scheduled run ${issue.kind}`),
      summary: clip(`${issue.kind}${issue.reason ? ` · ${issue.reason}` : ''}`),
      payload: {
        kind: 'schedule',
        scheduleId: sched.id,
        ...(issue.occurrenceId ? { occurrenceId: issue.occurrenceId } : {}),
        ...(issue.runId ? { runId: issue.runId } : {}),
        status: issue.kind,
        reason: issue.reason,
      },
    });
  }
  return { items, scheduleIds };
}

/**
 * Resolves a synthetic `failed_bot_turn` UnifiedInboxItem for `inbox.dismiss` when the
 * target failure is absent from live inbox feeds (e.g., archived session, non-latest
 * group chat round, or non-chat trigger), ensuring inline error-card dismissals always
 * persist in `inbox_triage` across restarts.
 */
export function resolveFallbackDismissedFailedBotTurn(
  ctx: InboxSourceContext,
  itemId: string,
): UnifiedInboxItem | undefined {
  if (!itemId.startsWith('failed_bot_turn:')) return undefined;
  const refPart = itemId.slice('failed_bot_turn:'.length).trim();
  if (!refPart) return undefined;

  if (refPart.startsWith('grouprun:')) {
    const targetRunId = refPart.slice('grouprun:'.length).trim();
    const targetRun = targetRunId ? ctx.store.get<Run>(STORE_TABLES.runs, targetRunId) : undefined;
    if (
      targetRun?.request.trigger !== 'group_message' ||
      targetRun.request.executor.kind !== 'bot' ||
      (targetRun.status !== 'failed' && targetRun.status !== 'interrupted' && targetRun.status !== 'partial')
    ) {
      return undefined;
    }
    if (ctx.principalId !== OWNER_PRINCIPAL_ID && resolveRunPrincipalId(targetRun) !== ctx.principalId) {
      return undefined;
    }
    const groupChatId = targetRun.request.target.groupChatId ?? '';
    const groupSessionId = targetRun.request.target.groupSessionId ?? targetRun.request.target.sessionId ?? '';
    if (!groupChatId || !groupSessionId) return undefined;
    const at = typeof targetRun.endedAt === 'number' ? targetRun.endedAt : targetRun.createdAt;
    const summary = formatInboxRunFailureText(targetRun, `Run ${targetRun.status}`);
    return {
      id: itemId,
      kind: 'failed_bot_turn',
      group: 'fix',
      ref: refPart,
      createdAt: targetRun.createdAt,
      updatedAt: at,
      fingerprint: `grouprun:${targetRun.id}:${targetRun.status}`,
      availability: 'all',
      blocking: false,
      batchActions: ['dismiss'],
      entity: {
        kind: 'group',
        id: groupChatId,
        name: ctx.groupNames.get(groupChatId) ?? groupChatId,
        sessionId: groupSessionId,
        runId: targetRun.id,
      },
      title: summary,
      summary,
      payload: {
        runId: targetRun.id,
        groupChatId,
        sessionId: groupSessionId,
        botId: targetRun.request.executor.id,
        status: targetRun.status,
        error: targetRun.error,
      },
    };
  }

  if (refPart.startsWith('group:')) {
    const parts = refPart.slice('group:'.length).split(':');
    const groupSessionId = parts[0]?.trim() ?? '';
    const botId = parts[1]?.trim() || undefined;
    if (!groupSessionId) return undefined;
    const gSess = ctx.store.get<Item & { groupChatId?: string }>(STORE_TABLES.group_sessions, groupSessionId);
    const groupChatId = gSess?.groupChatId ?? '';
    if (!groupChatId) return undefined;
    let latestGroupFailed: Run | undefined;
    for (const run of queryRecentRunsBySession(ctx.store, groupSessionId, 16)) {
      if (run.request.trigger !== 'group_message' || run.request.executor.kind !== 'bot') continue;
      if (botId && run.request.executor.id !== botId) continue;
      if (run.status !== 'failed' && run.status !== 'interrupted' && run.status !== 'partial') continue;
      if (
        !latestGroupFailed ||
        run.createdAt > latestGroupFailed.createdAt ||
        (run.createdAt === latestGroupFailed.createdAt && run.id > latestGroupFailed.id)
      ) {
        latestGroupFailed = run;
      }
    }
    if (!latestGroupFailed) return undefined;
    const at = typeof latestGroupFailed.endedAt === 'number' ? latestGroupFailed.endedAt : latestGroupFailed.createdAt;
    const summary = formatInboxRunFailureText(latestGroupFailed, `Run ${latestGroupFailed.status}`);
    return {
      id: itemId,
      kind: 'failed_bot_turn',
      group: 'fix',
      ref: refPart,
      createdAt: latestGroupFailed.createdAt,
      updatedAt: at,
      fingerprint: `grouprun:${latestGroupFailed.id}:${latestGroupFailed.status}`,
      availability: 'all',
      blocking: false,
      batchActions: ['dismiss'],
      entity: {
        kind: 'group',
        id: groupChatId,
        name: ctx.groupNames.get(groupChatId) ?? groupChatId,
        sessionId: groupSessionId,
        runId: latestGroupFailed.id,
      },
      title: summary,
      summary,
      payload: {
        runId: latestGroupFailed.id,
        groupChatId,
        sessionId: groupSessionId,
        botId: latestGroupFailed.request.executor.id,
        status: latestGroupFailed.status,
        error: latestGroupFailed.error,
      },
    };
  }

  const targetSessionId = refPart;
  let latestSessionRun: Run | undefined;
  for (const run of queryRecentRunsBySession(ctx.store, targetSessionId, 8)) {
    if (run.request.executor.kind !== 'bot' || run.request.target.sessionId !== targetSessionId) continue;
    if (
      !latestSessionRun ||
      run.createdAt > latestSessionRun.createdAt ||
      (run.createdAt === latestSessionRun.createdAt && run.id > latestSessionRun.id)
    ) {
      latestSessionRun = run;
    }
  }
  if (
    !latestSessionRun ||
    (latestSessionRun.status !== 'failed' &&
      latestSessionRun.status !== 'interrupted' &&
      latestSessionRun.status !== 'partial')
  ) {
    return undefined;
  }
  const botId = latestSessionRun.request.executor.id;
  const at = typeof latestSessionRun.endedAt === 'number' ? latestSessionRun.endedAt : latestSessionRun.createdAt;
  const summary = formatInboxRunFailureText(latestSessionRun, `Run ${latestSessionRun.status}`);
  return {
    id: itemId,
    kind: 'failed_bot_turn',
    group: 'fix',
    ref: targetSessionId,
    createdAt: latestSessionRun.createdAt,
    updatedAt: at,
    fingerprint: `run:${latestSessionRun.id}:${latestSessionRun.status}`,
    availability: 'all',
    blocking: false,
    batchActions: ['dismiss'],
    entity: {
      kind: 'bot',
      id: botId,
      name: ctx.botNames.get(botId) ?? botId,
      sessionId: targetSessionId,
      runId: latestSessionRun.id,
    },
    title: summary,
    summary,
    payload: {
      runId: latestSessionRun.id,
      botId,
      sessionId: targetSessionId,
      status: latestSessionRun.status,
      error: latestSessionRun.error,
    },
  };
}
