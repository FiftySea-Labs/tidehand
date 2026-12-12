/**
 * Pure presentation helpers shared by Desktop Sidebar rows:
 * - Semantic attention chip label lookup (`common.list.chip.*`)
 * - Compact tabular relative timestamps
 * - Live phase subtitle derivation for BOT, Group Chat, and Flow rows
 */

import { formatSemanticToolName } from '@tidehand/i18n';
import type { AvatarLiveState } from '@tidehand/avatar-kit';
import type { DesktopStaticKey, DesktopTranslate } from '@tidehand/i18n/desktop';
import type { EntityAttentionChipKind, EntityAttentionEntry } from '@tidehand/remote-protocol';
import { statusLabel } from '../ui/live';

type Language = 'en' | 'zh-CN';

export const ATTENTION_CHIP_KEY: Readonly<Record<EntityAttentionChipKind, DesktopStaticKey>> = {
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

export function formatAttentionChipLabel(entry: EntityAttentionEntry, t: DesktopTranslate): string {
  const base = t(ATTENTION_CHIP_KEY[entry.chipKind]);
  return entry.count > 1 ? `${base} · ${entry.count}` : base;
}

export function formatCompactListTime(
  ts: number | undefined,
  language: Language,
  t: DesktopTranslate,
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
    return t('common.list.yesterday');
  }
  if (date.getFullYear() === now.getFullYear()) {
    return date.toLocaleDateString(language, { month: 'short', day: 'numeric' });
  }
  return `${date.getFullYear()}/${date.getMonth() + 1}`;
}

export function resolveBotRowSubtitle(input: {
  attention?: EntityAttentionEntry;
  state: AvatarLiveState;
  activeToolLabel?: string;
  lastMessagePreview?: string;
  language?: Language;
  t: DesktopTranslate;
}): string {
  if (input.attention) {
    return input.attention.title || input.attention.summary;
  }
  if (input.state === 'working') {
    const toolText = input.activeToolLabel ? formatSemanticToolName(input.activeToolLabel, input.language ?? 'en') : '';
    return toolText ? `${input.t('common.list.working')} · ${toolText}` : input.t('common.list.working');
  }
  if (input.state === 'thinking') {
    return input.t('common.list.thinking');
  }
  return input.lastMessagePreview?.trim() || '';
}

export function resolveFlowRowSubtitle(input: {
  attention?: EntityAttentionEntry;
  state: AvatarLiveState;
  paused?: boolean;
  latestRunStatus?: string;
  latestRunAt?: number;
  activeStepProgress?: string;
  fallbackTitle?: string;
  language: Language;
  t: DesktopTranslate;
}): string {
  if (input.attention) {
    return input.attention.title || input.attention.summary;
  }
  if (input.state === 'working') {
    return input.activeStepProgress
      ? input.t('common.list.runningStep', { progress: input.activeStepProgress })
      : input.t('common.list.working');
  }
  if (input.state === 'thinking') {
    return input.t('common.list.preparing');
  }
  if (input.paused) {
    return input.t('common.state.paused');
  }
  if (input.latestRunStatus) {
    const label = statusLabel(input.latestRunStatus, input.language);
    const time = formatCompactListTime(input.latestRunAt, input.language, input.t);
    return time ? `${time} · ${label}` : label;
  }
  return input.fallbackTitle || input.t('desktop.base.noRecentRun');
}
