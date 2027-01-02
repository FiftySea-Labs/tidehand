import type { Data, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import type { ApprovalCardBinding, ChannelRuntimeHooks } from './channel-helpers';
import type { ApprovalCardSpec, ChannelPlatform } from './types';

/**
 * Per-platform safe single-message summary character budgets (in Unicode code points).
 * Keeps every approval card within a single unchunked message/card envelope with
 * generous headroom for header lines, executor metadata, and the truncation warning.
 */
export const IM_APPROVAL_SUMMARY_BUDGETS: Readonly<Record<ChannelPlatform, number>> = {
  feishu: 4_000,
  telegram: 3_200,
  slack: 2_400,
  discord: 1_500,
  dingtalk: 2_800,
  weixin: 1_400,
  wecom: 900,
};

export const IM_APPROVAL_TRUNCATION_NOTICE =
  '[Truncated in IM — Allow is disabled for safety. Open TideHand Desktop or Mobile to inspect the full payload before approving, or Decline here.]';

const MAX_TRACKED_DISABLED_KEYS = 2_000;

export interface NormalizedImApprovalCardSpec extends ApprovalCardSpec {
  readonly truncated: boolean;
  readonly allowDisabled: boolean;
}

/**
 * Breaks every consecutive 3+ backtick fence (`\`\`\`` -> `\`\u200B\`\``) iteratively
 * so untrusted command payloads cannot prematurely close Markdown code blocks in IM clients.
 */
export function breakTripleBackticks(value: string): string {
  if (!value || !value.includes('```')) return value;
  let out = value;
  while (out.includes('```')) {
    out = out.replace(/```/g, '`\u200B``');
  }
  return out;
}

/**
 * Detects whether an F10 attention record's `details` indicates upstream payload truncation.
 */
export function isAttentionRecordPayloadTruncated(details: Data | undefined): boolean {
  if (!details || typeof details !== 'object') return false;
  if (details.payloadTruncated === true || details.truncated === true) return true;
  const technical =
    details.technical && typeof details.technical === 'object'
      ? (details.technical as Record<string, unknown>)
      : undefined;
  if (technical?.truncated === true) return true;
  const presentation =
    details.presentation && typeof details.presentation === 'object'
      ? (details.presentation as Record<string, unknown>)
      : undefined;
  const presTech =
    presentation?.technical && typeof presentation.technical === 'object'
      ? (presentation.technical as Record<string, unknown>)
      : undefined;
  return presTech?.truncated === true;
}

/**
 * Normalizes an `ApprovalCardSpec` for a specific IM platform:
 * 1. Escapes all triple-backtick sequences in `title`, `executorName`, `sourceLabel`, and `summary`;
 * 2. Detects truncation against `IM_APPROVAL_SUMMARY_BUDGETS[platform]` (and upstream `spec.truncated`);
 * 3. When truncated, sets `allowDisabled = true`, forces `sessionApprovalEligible = false`,
 *    clamps `summary` safely along Unicode code-point boundaries, and appends `IM_APPROVAL_TRUNCATION_NOTICE`
 *    idempotently.
 */
export function normalizeImApprovalCardSpec(
  platform: ChannelPlatform,
  spec: ApprovalCardSpec,
): NormalizedImApprovalCardSpec {
  const budget = IM_APPROVAL_SUMMARY_BUDGETS[platform] ?? 1_400;
  const safeTitle = breakTripleBackticks(spec.title || 'Tool action');
  const safeExecutorName = breakTripleBackticks(spec.executorName || 'BOT');
  const safeSourceLabel = spec.sourceLabel ? breakTripleBackticks(spec.sourceLabel) : undefined;

  const rawSummary = spec.summary ?? '';
  const hasNoticeAlready = rawSummary.includes(IM_APPROVAL_TRUNCATION_NOTICE);
  const rawWithoutNotice = hasNoticeAlready
    ? rawSummary.slice(0, rawSummary.indexOf(IM_APPROVAL_TRUNCATION_NOTICE)).replace(/\s+$/u, '')
    : rawSummary;

  const summaryCodePoints = Array.from(rawWithoutNotice);
  const exceedsBudget = summaryCodePoints.length > budget;
  const allowDisabled = Boolean(spec.allowDisabled || spec.truncated || hasNoticeAlready || exceedsBudget);

  let finalSummary: string;
  if (!allowDisabled) {
    finalSummary = breakTripleBackticks(rawSummary);
  } else {
    const noticeCodePointLen = Array.from(IM_APPROVAL_TRUNCATION_NOTICE).length + 6;
    const maxPreviewPoints = Math.max(48, budget - noticeCodePointLen);
    const clampedPoints =
      summaryCodePoints.length > maxPreviewPoints
        ? `${summaryCodePoints.slice(0, maxPreviewPoints).join('')}…`
        : rawWithoutNotice;
    const escapedPreview = breakTripleBackticks(clampedPoints);
    finalSummary = escapedPreview
      ? `${escapedPreview}\n\n${IM_APPROVAL_TRUNCATION_NOTICE}`
      : IM_APPROVAL_TRUNCATION_NOTICE;
  }

  return {
    ...spec,
    title: safeTitle,
    executorName: safeExecutorName,
    ...(safeSourceLabel !== undefined ? { sourceLabel: safeSourceLabel } : {}),
    summary: finalSummary,
    sessionApprovalEligible: allowDisabled ? false : spec.sessionApprovalEligible,
    truncated: allowDisabled,
    allowDisabled,
  };
}

export interface ImApprovalAllowGuard {
  markAllowDisabled: (channelId: string, attentionId: string) => void;
  clearAttention: (attentionId: string) => void;
  isAllowDisabled: (params: {
    store?: Store;
    channelId?: string;
    attentionId: string;
    getAttention?: ChannelRuntimeHooks['getAttention'];
  }) => boolean;
}

/**
 * Fail-closed registry tracking IM approval deliveries whose `Allow` action was disabled
 * due to payload truncation. Consults both live in-memory state, persisted
 * `channel_approval_cards` bindings, and upstream attention `details`.
 */
export function createImApprovalAllowGuard(): ImApprovalAllowGuard {
  const disabledKeys = new Map<string, string>();

  function recordKey(key: string, attentionId: string): void {
    disabledKeys.delete(key);
    while (disabledKeys.size >= MAX_TRACKED_DISABLED_KEYS) {
      const oldest = disabledKeys.keys().next().value;
      if (oldest === undefined) break;
      disabledKeys.delete(oldest);
    }
    disabledKeys.set(key, attentionId);
  }

  return {
    markAllowDisabled(channelId, attentionId) {
      if (!attentionId) return;
      recordKey(`${channelId}\0${attentionId}`, attentionId);
    },
    clearAttention(attentionId) {
      if (!attentionId) return;
      for (const [key, trackedAttentionId] of disabledKeys.entries()) {
        if (trackedAttentionId === attentionId) {
          disabledKeys.delete(key);
        }
      }
    },
    isAllowDisabled({ store, channelId, attentionId, getAttention }) {
      if (!attentionId) return false;
      if (channelId) {
        if (disabledKeys.has(`${channelId}\0${attentionId}`)) return true;
      } else {
        for (const trackedAttentionId of disabledKeys.values()) {
          if (trackedAttentionId === attentionId) return true;
        }
      }

      const liveAttention = getAttention?.(attentionId);
      if (isAttentionRecordPayloadTruncated(liveAttention?.details)) {
        return true;
      }

      if (store) {
        const bindings = store.list<ApprovalCardBinding & { allowDisabled?: boolean }>(
          STORE_TABLES.channel_approval_cards,
        );
        for (const row of bindings) {
          if (row.attentionId !== attentionId) continue;
          if (channelId && row.channelId !== channelId) continue;
          if (row.allowDisabled === true) return true;
        }
      }
      return false;
    },
  };
}
