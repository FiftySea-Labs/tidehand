import {
  extractAttentionPresentation,
  normalizeReadonlyApprovalOutcome,
  resolveLocalizedText,
  type LocalizedText,
  type ReadonlyApprovalOutcome,
} from '@tidehand/remote-protocol';
import React, { useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { MobileAttentionItem } from '../features/attention/attentionStore';
import { tMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';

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

    if (newlySettled.length === 0) return;

    setSettled((prev) => {
      const map = new Map(prev.map((entry) => [entry.item.id, entry]));
      for (const entry of newlySettled) {
        map.set(entry.item.id, entry);
        const existingTimer = timersRef.current.get(entry.item.id);
        if (existingTimer) clearTimeout(existingTimer);
        const holdMs = entry.outcome === 'approved' ? 1_800 : entry.outcome === 'cancelled' ? 2_500 : 4_000;
        const timer = setTimeout(() => {
          timersRef.current.delete(entry.item.id);
          setSettled((curr) => curr.filter((row) => row.item.id !== entry.item.id));
        }, holdMs);
        timersRef.current.set(entry.item.id, timer);
      }
      return [...map.values()];
    });
  }, [allAttentions, scopedReadonlyPending]);

  return settled;
}

export interface MobileReadonlyApprovalBarProps {
  item: MobileAttentionItem;
  language: MobileLanguage;
  outcome?: ReadonlyApprovalOutcome | null;
  onCancelRequest?: (attentionId: string) => Promise<void>;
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
      await props.onCancelRequest!(props.item.id);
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

const styles = StyleSheet.create({
  container: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 6,
    paddingLeft: 12,
    paddingRight: 2,
    borderLeftWidth: 1.5,
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  copyCol: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  primaryText: {
    fontSize: 13,
    fontWeight: '500',
    lineHeight: 18,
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
  },
  cancelText: {
    fontSize: 12,
    fontWeight: '500',
  },
});
