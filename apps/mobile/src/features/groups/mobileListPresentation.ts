/**
 * Shared presentation & 7-state live avatar helpers for Mobile Phone & Tablet
 * Assistant (BOT + Group Chat) and Flow lists.
 */

import { type AvatarLiveState, resolveEntityAvatarState } from '@tidehand/avatar-kit';
import { formatSemanticToolName } from '@tidehand/i18n';
import type { MobileStaticKey } from '@tidehand/i18n/mobile';
import {
  type ActiveEntityRunSummary,
  type EntityAttentionChipKind,
  type EntityAttentionEntry,
  isActiveRunStatus,
} from '@tidehand/remote-protocol';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileActiveRunStream, MobileBotSummary } from '../bots/botChatStore';
import { formatRunStatusLabel } from '../flows/flow-detail-helpers';
import type { MobileFlowSummary } from '../flows/flowStore';
import type { MobileGroupChat } from './groupChatStore';

export const MOBILE_ATTENTION_CHIP_KEY: Readonly<Record<EntityAttentionChipKind, MobileStaticKey>> = {
  approval: 'common.list.chip.approval',
  input: 'common.list.chip.input',
  secret: 'common.list.chip.secret',
  browser_handoff: 'common.list.chip.browserHandoff',
  switch_offer: 'common.list.chip.switchOffer',
  mcp_auth: 'common.list.chip.mcpAuth',
  browser_auth: 'common.list.chip.browserAuth',
  unattended_blocked: 'common.list.chip.unattendedBlocked',
  failed: 'common.list.chip.failed',
  schedule_paused: 'common.list.chip.schedulePaused',
};

export function formatMobileAttentionChip(entry: EntityAttentionEntry, language: MobileLanguage): string {
  const base = tMobile(language, MOBILE_ATTENTION_CHIP_KEY[entry.chipKind]);
  return entry.count > 1 ? `${base} · ${entry.count}` : base;
}

export function formatMobileListTime(
  ts: number | undefined,
  language: MobileLanguage,
  nowMs: number = Date.now(),
): string {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return '';
  const date = new Date(ts);
  const now = new Date(nowMs);
  const sameDay =
    date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  if (sameDay) {
    const hh = String(date.getHours()).padStart(2, '0');
    const mm = String(date.getMinutes()).padStart(2, '0');
    return `${hh}:${mm}`;
  }
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const isYesterday =
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate();
  if (isYesterday) {
    return tMobile(language, 'common.list.yesterday');
  }
  if (date.getFullYear() === now.getFullYear()) {
    return date.toLocaleDateString(language, { month: 'short', day: 'numeric' });
  }
  return `${date.getFullYear()}/${date.getMonth() + 1}`;
}

export function indexActiveEntityRuns(
  runs: readonly ActiveEntityRunSummary[],
): ReadonlyMap<string, ActiveEntityRunSummary> {
  const map = new Map<string, ActiveEntityRunSummary>();
  for (const run of runs) {
    if (!isActiveRunStatus(run.status)) continue;
    const key = `${run.entityKind}:${run.entityId}`;
    const prev = map.get(key);
    if (!prev || (run.updatedAt ?? 0) >= (prev.updatedAt ?? 0)) {
      map.set(key, run);
    }
  }
  return map;
}

export function resolveMobileBotAvatarState(input: {
  bot: Pick<MobileBotSummary, 'archived' | 'unreadCount'>;
  attention?: EntityAttentionEntry;
  activeRun?: ActiveEntityRunSummary;
  isStreamingActive?: boolean;
  hostOnline?: boolean;
}): AvatarLiveState {
  const runs: Array<{ status: string; hasActiveToolStep?: boolean; unreadDone?: boolean }> = [];
  if (input.activeRun) {
    runs.push({ status: input.activeRun.status, hasActiveToolStep: input.activeRun.hasActiveToolStep });
  } else if (input.isStreamingActive) {
    runs.push({ status: 'running', hasActiveToolStep: true });
  }
  if (typeof input.bot.unreadCount === 'number' && input.bot.unreadCount > 0) {
    runs.push({ status: 'succeeded', unreadDone: true });
  }
  return resolveEntityAvatarState({
    runs,
    hasWaitingDecision: Boolean(input.attention && input.attention.decideCount > 0),
    hasActionableError: Boolean(input.attention && input.attention.fixCount > 0),
    archived: input.bot.archived,
    hostOnline: input.hostOnline,
  });
}

export function resolveMobileGroupAvatarState(input: {
  groupChat: Pick<MobileGroupChat, 'archived' | 'unreadCount'>;
  attention?: EntityAttentionEntry;
  activeRun?: ActiveEntityRunSummary;
  hasLiveGroupRun?: boolean;
  hostOnline?: boolean;
}): AvatarLiveState {
  const runs: Array<{ status: string; hasActiveToolStep?: boolean; unreadDone?: boolean }> = [];
  if (input.activeRun) {
    runs.push({ status: input.activeRun.status, hasActiveToolStep: input.activeRun.hasActiveToolStep });
  } else if (input.hasLiveGroupRun) {
    runs.push({ status: 'running', hasActiveToolStep: true });
  }
  if (typeof input.groupChat.unreadCount === 'number' && input.groupChat.unreadCount > 0) {
    runs.push({ status: 'succeeded', unreadDone: true });
  }
  return resolveEntityAvatarState({
    runs,
    hasWaitingDecision: Boolean(input.attention && input.attention.decideCount > 0),
    hasActionableError: Boolean(input.attention && input.attention.fixCount > 0),
    archived: input.groupChat.archived,
    hostOnline: input.hostOnline,
  });
}

export function resolveMobileFlowAvatarState(input: {
  flow: Pick<MobileFlowSummary, 'archived' | 'paused' | 'latestRunStatus' | 'latestRunId' | 'activeRunStatus'>;
  attention?: EntityAttentionEntry;
  activeRun?: ActiveEntityRunSummary;
  liveFlowStream?: MobileActiveRunStream;
  isStarting?: boolean;
  hostOnline?: boolean;
}): AvatarLiveState {
  const runs: Array<{ status: string; hasActiveToolStep?: boolean }> = [];
  const activeRunStaleForFlow =
    Boolean(input.activeRun) &&
    !isActiveRunStatus(input.flow.activeRunStatus) &&
    Boolean(input.flow.latestRunStatus && !isActiveRunStatus(input.flow.latestRunStatus)) &&
    (!input.flow.latestRunId || input.flow.latestRunId === input.activeRun?.runId);
  if (input.liveFlowStream && isActiveRunStatus(input.liveFlowStream.status)) {
    // A Flow can be executing an instruction without an active nested tool call.
    const hasRunningStep =
      Object.values(input.liveFlowStream.stepResults ?? {}).some((step) => step.status === 'running') ||
      (input.liveFlowStream.steps ?? []).some((step) => step.status === 'running');
    runs.push({ status: input.liveFlowStream.status, hasActiveToolStep: hasRunningStep });
  } else if (input.activeRun && !activeRunStaleForFlow) {
    runs.push({ status: input.activeRun.status, hasActiveToolStep: input.activeRun.hasActiveToolStep });
  } else if (input.isStarting) {
    runs.push({ status: 'preparing', hasActiveToolStep: false });
  } else if (input.flow.activeRunStatus && isActiveRunStatus(input.flow.activeRunStatus)) {
    runs.push({
      status: input.flow.activeRunStatus,
      hasActiveToolStep: input.flow.activeRunStatus === 'running',
    });
  } else if (input.flow.latestRunStatus && isActiveRunStatus(input.flow.latestRunStatus)) {
    runs.push({
      status: input.flow.latestRunStatus,
      hasActiveToolStep: input.flow.latestRunStatus === 'running',
    });
  }
  return resolveEntityAvatarState({
    runs,
    hasWaitingDecision: Boolean(input.attention && input.attention.decideCount > 0),
    hasActionableError: Boolean(input.attention && input.attention.fixCount > 0),
    archived: input.flow.archived,
    paused: input.flow.paused,
    hostOnline: input.hostOnline,
  });
}

export function resolveMobileBotSubtitle(input: {
  attention?: EntityAttentionEntry;
  avatarState: AvatarLiveState;
  activeRun?: ActiveEntityRunSummary;
  lastMessagePreview?: string;
  language: MobileLanguage;
}): string {
  if (input.attention) {
    return input.attention.title || input.attention.summary;
  }
  if (input.avatarState === 'working') {
    const rawTool = input.activeRun?.activeToolLabel;
    const tool = rawTool ? formatSemanticToolName(rawTool, input.language) : '';
    return tool
      ? `${tMobile(input.language, 'common.list.working')} · ${tool}`
      : tMobile(input.language, 'common.list.working');
  }
  if (input.avatarState === 'thinking') {
    return tMobile(input.language, 'common.list.thinking');
  }
  return input.lastMessagePreview?.trim() || '';
}

function currentFlowStep(
  flow: Pick<MobileFlowSummary, 'steps' | 'cachedStepCount'>,
  stream?: MobileActiveRunStream,
): string | undefined {
  if (stream?.status !== 'running' || !stream.stepResults) return;
  const results = Object.values(stream.stepResults);
  if (!results.some((step) => step.status === 'running')) return;
  const total = flow.steps?.length || flow.cachedStepCount || results.length;
  const completed = results.filter(
    (step) => step.status === 'succeeded' || step.status === 'skipped' || step.status === 'cached',
  ).length;
  return `${Math.min(total, completed + 1)}/${total}`;
}

export function resolveMobileFlowSubtitle(input: {
  liveFlowStream?: MobileActiveRunStream;
  flow: Pick<
    MobileFlowSummary,
    'paused' | 'latestRunStatus' | 'latestRunAt' | 'activeStepProgress' | 'steps' | 'cachedStepCount'
  >;
  attention?: EntityAttentionEntry;
  avatarState: AvatarLiveState;
  activeRun?: ActiveEntityRunSummary;
  scheduleCount?: number;
  language: MobileLanguage;
}): string {
  if (input.attention) {
    return input.attention.title || input.attention.summary;
  }
  if (input.avatarState === 'working') {
    const progress =
      currentFlowStep(input.flow, input.liveFlowStream) ??
      input.flow.activeStepProgress ??
      (typeof input.activeRun?.stepIndex === 'number' && typeof input.activeRun?.stepCount === 'number'
        ? `${input.activeRun.stepIndex}/${input.activeRun.stepCount}`
        : undefined);
    return progress
      ? tMobile(input.language, 'common.list.runningStep', { progress })
      : tMobile(input.language, 'common.list.working');
  }
  if (input.avatarState === 'thinking') {
    return tMobile(input.language, 'common.list.preparing');
  }

  const parts: string[] = [];
  if (input.flow.latestRunStatus) {
    const statusText = formatRunStatusLabel(input.flow.latestRunStatus, input.language);
    const timeText = formatMobileListTime(input.flow.latestRunAt, input.language);
    parts.push(timeText ? `${timeText} · ${statusText}` : statusText);
  }
  const schedCount = input.scheduleCount ?? 0;
  if (schedCount > 0) {
    parts.push(
      tMobile(input.language, schedCount === 1 ? 'mobile.flows.schedulesCountOne' : 'mobile.flows.schedulesCount', {
        count: schedCount,
      }),
    );
  }
  if (parts.length === 0) {
    const stepCount = input.flow.steps?.length ?? input.flow.cachedStepCount ?? 0;
    if (stepCount > 0) {
      parts.push(
        tMobile(input.language, stepCount === 1 ? 'mobile.flows.stepsShortOne' : 'mobile.flows.stepsShort', {
          count: stepCount,
        }),
      );
    }
  }
  return parts.join(' · ');
}
