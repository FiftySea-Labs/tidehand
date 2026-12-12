import React, { useEffect, useState } from 'react';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import { formatProactiveSourceHeading } from '@tidehand/i18n';
import type { ProactiveFeedbackUiBlock, ProactiveProposalAction } from '@tidehand/remote-protocol';
import { tMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';

/**
 * Calm borderless mobile renderer for `kind: 'proactive_feedback'` UI blocks.
 * Mirrors the desktop editorial bar: eyebrow provenance + proposal buttons + quiet micro actions.
 */
export const ProactiveFeedbackBlockCard = React.memo(function ProactiveFeedbackBlockCard(props: {
  block: ProactiveFeedbackUiBlock;
  language: MobileLanguage;
  onFeedbackAction?: (input: {
    blockId: string;
    action: 'act' | 'dismiss' | 'throttle' | 'pause';
    actionId?: string;
    prompt?: string;
  }) => Promise<void>;
}) {
  const { theme } = useMobileTheme();
  const { block, language, onFeedbackAction } = props;
  const [busy, setBusy] = useState(false);
  const [localState, setLocalState] = useState(block.feedbackState ?? 'active');
  const [actedId, setActedId] = useState<string | undefined>(block.actedActionId);

  useEffect(() => {
    setLocalState(block.feedbackState ?? 'active');
    setActedId(block.actedActionId);
  }, [block.feedbackState, block.actedActionId]);

  const canInteract =
    Boolean(onFeedbackAction) && localState !== 'acted' && localState !== 'paused' && localState !== 'dismissed';
  const canThrottle =
    block.sourceKind === 'heartbeat' || block.sourceKind === 'watcher' || block.sourceKind === 'webhook';
  const canPause =
    block.sourceKind === 'heartbeat' ||
    block.sourceKind === 'watcher' ||
    block.sourceKind === 'webhook' ||
    block.sourceKind === 'schedule';

  async function trigger(kind: 'act' | 'dismiss' | 'throttle' | 'pause', item?: ProactiveProposalAction) {
    if (!onFeedbackAction || busy) return;
    setBusy(true);
    if (Platform.OS === 'ios') {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    }
    try {
      await onFeedbackAction({
        blockId: block.id,
        action: kind,
        ...(item ? { actionId: item.id, prompt: item.prompt } : {}),
      });
      if (kind === 'act' && item) {
        setLocalState('acted');
        setActedId(item.id);
      } else if (kind === 'throttle') {
        setLocalState('throttled');
      } else if (kind === 'pause') {
        setLocalState('paused');
        setActedId(undefined);
      } else if (kind === 'dismiss') {
        setLocalState('dismissed');
        setActedId(undefined);
      }
    } finally {
      setBusy(false);
    }
  }

  const terminalBadgeLabel =
    localState === 'acted'
      ? tMobile(language, 'mobile.bots.proactiveActed')
      : localState === 'paused'
        ? tMobile(language, 'mobile.bots.proactivePaused')
        : localState === 'dismissed'
          ? tMobile(language, 'mobile.bots.proactiveDismissed')
          : localState === 'throttled'
            ? tMobile(language, 'mobile.bots.proactiveThrottled')
            : null;

  return (
    <View style={[styles.root, { borderTopColor: theme.colors.border }]}>
      <View style={styles.eyebrow}>
        <View style={[styles.dot, { backgroundColor: theme.colors.accent }]} />
        <Text style={[styles.sourceText, { color: theme.colors.text }]} numberOfLines={1}>
          {formatProactiveSourceHeading(
            tMobile(language, 'mobile.bots.proactiveFeedback'),
            block.sourceKind,
            block.sourceLabel,
            language,
          )}
        </Text>
        {terminalBadgeLabel ? (
          <Text style={[styles.stateBadge, { color: theme.colors.muted }]} numberOfLines={1}>
            · {terminalBadgeLabel}
          </Text>
        ) : null}
      </View>

      {block.actions.length > 0 ? (
        <View style={styles.proposalsRow}>
          {block.actions.map((item) => {
            const isPrimary = item.style === 'primary';
            const done = localState === 'acted' && actedId === item.id;
            return (
              <Pressable
                key={item.id}
                disabled={!canInteract || busy}
                onPress={() => void trigger('act', item)}
                style={[
                  styles.proposalBtn,
                  {
                    borderColor: isPrimary ? 'transparent' : theme.colors.border,
                    backgroundColor: isPrimary ? theme.colors.ctaNeutral : 'transparent',
                    opacity: !canInteract || busy ? 0.55 : 1,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.proposalBtnText,
                    {
                      color: isPrimary ? theme.colors.onCtaNeutral : theme.colors.text,
                      fontWeight: isPrimary ? '600' : '500',
                    },
                  ]}
                  numberOfLines={1}
                >
                  {done ? `✓ ${item.label}` : item.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}

      {canInteract ? (
        <View style={styles.microRow}>
          {canThrottle ? (
            <Pressable disabled={busy} onPress={() => void trigger('throttle')} hitSlop={6}>
              <Text style={[styles.microText, { color: theme.colors.muted }]}>
                {tMobile(language, 'mobile.bots.proactiveThrottle')}
              </Text>
            </Pressable>
          ) : null}
          {canPause ? (
            <Pressable disabled={busy} onPress={() => void trigger('pause')} hitSlop={6}>
              <Text style={[styles.microText, { color: theme.colors.muted }]}>
                {tMobile(language, 'mobile.bots.proactivePause')}
              </Text>
            </Pressable>
          ) : null}
          <Pressable disabled={busy} onPress={() => void trigger('dismiss')} hitSlop={6}>
            <Text style={[styles.microText, { color: theme.colors.muted }]}>
              {tMobile(language, 'mobile.bots.proactiveDismiss')}
            </Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  root: {
    marginTop: 10,
    paddingTop: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  eyebrow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  sourceText: {
    fontSize: 12,
    fontWeight: '500',
    flexShrink: 1,
  },
  stateBadge: {
    fontSize: 11.5,
    fontWeight: '500',
  },
  sourcesText: {
    fontSize: 11.5,
  },
  proposalsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  proposalBtn: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  proposalBtnText: {
    fontSize: 12.5,
    fontWeight: '500',
  },
  microRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
  },
  microText: {
    fontSize: 11.5,
  },
});
