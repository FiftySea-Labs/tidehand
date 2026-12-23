import {
  extractAttentionPresentation,
  isReadonlyDelegatedApproval,
  normalizeReadonlyApprovalOutcome,
  resolveLocalizedText,
  type LocalizedText,
  type ReadonlyApprovalOutcome,
} from '@tidehand/remote-protocol';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { MobileAttentionItem } from '../features/attention/attentionStore';
import { formatRemoteErrorMessage } from '../features/security/aclPermissions';
import { tMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { AttentionCard } from './AttentionCard';
import { mobileToast } from './toast';

export interface MobileReadonlyApprovalTransition {
  item: MobileAttentionItem;
  outcome: ReadonlyApprovalOutcome;
}

/**
 * Tracks recently settled read-only delegated approvals so the L1 waiting bar
 * transitions smoothly (`approved` -> 1.8s, `cancelled` -> 2.5s, `denied`/`expired` -> 4s)
 * before gently clearing out of the conversation stream.
 */
export function useMobileReadonlyApprovalTransitions(
  allAttentions: readonly MobileAttentionItem[],
  scopedReadonlyPending: readonly MobileAttentionItem[],
  resetKey?: string,
): MobileReadonlyApprovalTransition[] {
  const [settled, setSettled] = useState<MobileReadonlyApprovalTransition[]>([]);
  const seenRef = useRef<Map<string, MobileAttentionItem>>(new Map());
  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  useEffect(() => {
    seenRef.current.clear();
    for (const timer of timersRef.current.values()) clearTimeout(timer);
    timersRef.current.clear();
    setSettled([]);
  }, [resetKey]);

  useEffect(() => {
    return () => {
      for (const timer of timersRef.current.values()) clearTimeout(timer);
      timersRef.current.clear();
    };
  }, []);

  useEffect(() => {
    const activeIds = new Set(scopedReadonlyPending.map((item) => item.id));
    for (const item of scopedReadonlyPending) {
      seenRef.current.set(item.id, item);
    }

    const byId = new Map(allAttentions.map((item) => [item.id, item]));
    const newlySettled: MobileReadonlyApprovalTransition[] = [];
    for (const [id, prevItem] of [...seenRef.current.entries()]) {
      if (activeIds.has(id)) continue;
      seenRef.current.delete(id);
      const latest = byId.get(id);
      const outcome = normalizeReadonlyApprovalOutcome(latest?.status);
      if (!outcome) continue;
      newlySettled.push({ item: latest ?? prevItem, outcome });
    }

    if (newlySettled.length === 0) {
      if (scopedReadonlyPending.length > 0 && timersRef.current.size > 0) {
        for (const timer of timersRef.current.values()) clearTimeout(timer);
        timersRef.current.clear();
        setSettled([]);
      }
      return;
    }

    // Keep only the latest settled transition bar so consecutive settlements do not stack vertically.
    const latestEntry = newlySettled[newlySettled.length - 1]!;
    for (const timer of timersRef.current.values()) clearTimeout(timer);
    timersRef.current.clear();
    const holdMs = latestEntry.outcome === 'approved' ? 1_800 : latestEntry.outcome === 'cancelled' ? 2_500 : 4_000;
    const timer = setTimeout(() => {
      timersRef.current.delete(latestEntry.item.id);
      setSettled((curr) => curr.filter((row) => row.item.id !== latestEntry.item.id));
    }, holdMs);
    timersRef.current.set(latestEntry.item.id, timer);
    setSettled([latestEntry]);
  }, [allAttentions, scopedReadonlyPending]);

  return settled;
}

export interface MobileReadonlyApprovalBarProps {
  item: MobileAttentionItem;
  language: MobileLanguage;
  outcome?: ReadonlyApprovalOutcome | null;
  onCancelRequest?: (
    attentionId: string,
  ) => Promise<{ cancelled: boolean; status: 'cancelled' | 'already_settled'; errorCode?: string } | undefined>;
}

/**
 * Calm L1 frameless left-rail status bar shown on Mobile when a shared member
 * lacks approval authority. Replaces the L3 decision card with a redacted
 * category-level waiting notice and an optional requester-only cancel action.
 */
export const MobileReadonlyApprovalBar = React.memo(function MobileReadonlyApprovalBar(
  props: MobileReadonlyApprovalBarProps,
) {
  const { theme } = useMobileTheme();
  const [cancelling, setCancelling] = useState(false);

  const translateAny = (key: string, params?: Record<string, string | number>) =>
    (tMobile as (lang: MobileLanguage, k: string, p?: Record<string, string | number>) => string)(
      props.language,
      key,
      params,
    );
  const trLoc = (text: LocalizedText | undefined) => resolveLocalizedText(text, translateAny);

  const pres = extractAttentionPresentation(props.item.details);
  const categoryLabel =
    (pres?.intentTitle ? trLoc(pres.intentTitle).trim() : '') || translateAny('attention.redacted.category.restricted');

  const primaryCopy = (() => {
    switch (props.outcome) {
      case 'approved':
        return translateAny('attention.ui.waitingAdminApproved');
      case 'denied':
        return translateAny('attention.ui.waitingAdminDenied');
      case 'cancelled':
        return translateAny('attention.ui.waitingAdminCancelled');
      case 'expired':
        return translateAny('attention.ui.waitingAdminExpired');
      default:
        return translateAny('attention.ui.waitingAdminPrompt');
    }
  })();

  const dotColor =
    props.outcome === 'approved'
      ? theme.colors.success
      : props.outcome === 'cancelled'
        ? theme.colors.muted
        : theme.colors.warning;
  const railColor =
    props.outcome === 'approved'
      ? theme.colors.success
      : props.outcome === 'denied' || props.outcome === 'expired'
        ? theme.colors.warning
        : theme.colors.border;

  const canCancel =
    !props.outcome && props.item.canCancelRequest === true && typeof props.onCancelRequest === 'function';

  const handleCancel = async () => {
    if (!canCancel || cancelling) return;
    setCancelling(true);
    try {
      const res = await props.onCancelRequest!(props.item.id);
      if (!res || res.cancelled) {
        mobileToast.info(translateAny('attention.ui.cancelOwnRequestDone'));
      }
    } catch (err) {
      mobileToast.error(formatRemoteErrorMessage(err, props.language));
    } finally {
      setCancelling(false);
    }
  };

  return (
    <View
      testID={`readonlyApprovalBar.${props.outcome ?? 'waiting'}`}
      accessibilityRole="text"
      accessibilityLiveRegion="polite"
      style={[styles.container, { borderLeftColor: railColor }]}
    >
      <View style={[styles.dot, { backgroundColor: dotColor }]} />
      <View style={styles.copyCol}>
        <Text style={[styles.primaryText, { color: theme.colors.text }]}>{primaryCopy}</Text>
        {!props.outcome ? (
          <Text style={[styles.metaText, { color: theme.colors.muted }]}>
            {translateAny('attention.ui.waitingAdminCategory', { category: categoryLabel })}
          </Text>
        ) : null}
      </View>
      {canCancel ? (
        <Pressable
          testID="readonlyApprovalBar.cancelBtn"
          disabled={cancelling}
          onPress={() => void handleCancel()}
          hitSlop={8}
          style={[
            styles.cancelBtn,
            {
              borderColor: theme.colors.border,
              opacity: cancelling ? 0.5 : 1,
            },
          ]}
        >
          <Text style={[styles.cancelText, { color: theme.colors.textSecondary }]}>
            {cancelling
              ? translateAny('attention.ui.cancellingOwnRequest')
              : translateAny('attention.ui.cancelOwnRequest')}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
});

export interface MobileInlineAttentionListProps {
  allAttentions: readonly MobileAttentionItem[];
  pendingItems: readonly MobileAttentionItem[];
  resetKey?: string;
  language: MobileLanguage;
  compact?: boolean;
  onRespond: (
    attentionId: string,
    decision: 'allow' | 'deny',
    options?: { answer?: string; confirmedHighRisk?: boolean; rememberForRun?: boolean; rememberForSession?: boolean },
  ) => Promise<void>;
  onLoadFullPayload?: (attentionId: string) => Promise<{
    attentionId: string;
    rawArguments: string;
    fullByteLength: number;
    truncated: boolean;
    capped?: boolean;
  } | null>;
  onCancelRequest?: MobileReadonlyApprovalBarProps['onCancelRequest'];
  onRespondSwitchOffer?: (params: { runId: string; accept: boolean; candidateIndex?: number }) => Promise<void>;
  getUpgradeTrustedHandler?: (item: MobileAttentionItem) => (() => Promise<void>) | undefined;
}

/**
 * Shared inline attention renderer for Mobile Flow and Run Detail screens:
 * routes delegated read-only approvals to the calm L1 `MobileReadonlyApprovalBar`
 * with real-time settled transitions, while keeping actionable approvals/inputs on `AttentionCard`.
 */
export const MobileInlineAttentionList = React.memo(function MobileInlineAttentionList(
  props: MobileInlineAttentionListProps,
) {
  const readonlyPending = useMemo(
    () => props.pendingItems.filter((item) => isReadonlyDelegatedApproval(item)),
    [props.pendingItems],
  );
  const actionablePending = useMemo(
    () => props.pendingItems.filter((item) => !isReadonlyDelegatedApproval(item)),
    [props.pendingItems],
  );
  const settledTransitions = useMobileReadonlyApprovalTransitions(props.allAttentions, readonlyPending, props.resetKey);

  if (readonlyPending.length === 0 && settledTransitions.length === 0 && actionablePending.length === 0) {
    return null;
  }

  return (
    <>
      {readonlyPending.map((item) => (
        <MobileReadonlyApprovalBar
          key={item.id}
          item={item}
          language={props.language}
          onCancelRequest={item.canCancelRequest ? props.onCancelRequest : undefined}
        />
      ))}
      {settledTransitions.map((entry) => (
        <MobileReadonlyApprovalBar
          key={`settled-${entry.item.id}`}
          item={entry.item}
          language={props.language}
          outcome={entry.outcome}
        />
      ))}
      {actionablePending.map((item) => (
        <AttentionCard
          key={item.id}
          item={item}
          language={props.language}
          compact={props.compact}
          onRespond={props.onRespond}
          onLoadFullPayload={props.onLoadFullPayload}
          onRespondSwitchOffer={props.onRespondSwitchOffer}
          onUpgradeTrusted={props.getUpgradeTrustedHandler?.(item)}
        />
      ))}
    </>
  );
});

const styles = StyleSheet.create({
  container: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 6,
    paddingLeft: 10,
    paddingRight: 2,
    borderLeftWidth: 1.5,
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    flexShrink: 0,
  },
  copyCol: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  primaryText: {
    fontSize: 13,
    fontWeight: '500',
    lineHeight: 17,
  },
  metaText: {
    fontSize: 12,
    lineHeight: 16,
  },
  cancelBtn: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 5,
    flexShrink: 0,
  },
  cancelText: {
    fontSize: 12,
    fontWeight: '500',
  },
});
