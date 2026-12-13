import React, { useCallback, useEffect, useRef } from 'react';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import ReanimatedSwipeable, { type SwipeableMethods } from 'react-native-gesture-handler/ReanimatedSwipeable';
import { useReducedMotion } from 'react-native-reanimated';
import type { UnreadConversationItem } from '@tidehand/remote-protocol';
import { formatMobileUnreadTimestamp } from '../features/inbox/inboxListHelpers';
import { tMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { Reicon } from './Reicon';

interface MobileInboxUnreadRowProps {
  item: UnreadConversationItem;
  language: MobileLanguage;
  showHostAlias: boolean;
  isFirst: boolean;
  isLast: boolean;
  selectMode: boolean;
  selected: boolean;
  busy: boolean;
  onOpen: () => void;
  onMarkRead: () => void | Promise<void>;
  onToggleSelect: () => void;
}

/**
 * Lightweight L1 unread conversation row inside Mobile Inbox (`Pending -> Unread replies`):
 * - Visually quieter than L2/L3 triage cards (grouped hairline rows without heavy card headers)
 * - Tap opens the unread conversation directly (auto-marking read on arrival)
 * - Swipe left (`ReanimatedSwipeable`) or tap trailing `Mark read` clears unread in place with undo
 * - In `selectMode`, swipe is disabled and tapping toggles multi-select cleanly
 */
export const MobileInboxUnreadRow = React.memo(function MobileInboxUnreadRow({
  item,
  language,
  showHostAlias,
  isFirst,
  isLast,
  selectMode,
  selected,
  busy,
  onOpen,
  onMarkRead,
  onToggleSelect,
}: MobileInboxUnreadRowProps) {
  const { theme } = useMobileTheme();
  const reducedMotion = useReducedMotion();
  const swipeableRef = useRef<SwipeableMethods | null>(null);
  const swipeTriggeredRef = useRef(false);
  const inFlightRef = useRef(false);

  useEffect(() => {
    swipeTriggeredRef.current = false;
  }, [item.id, selectMode]);

  const markReadLabel = tMobile(language, 'inbox.action.markRead');
  const relativeTime = formatMobileUnreadTimestamp(item.lastMessageAt, language);
  const showSessionTitle = Boolean(item.sessionTitle?.trim() && item.sessionTitle !== item.entityName);

  const triggerMarkRead = useCallback(async () => {
    if (busy || inFlightRef.current) return;
    inFlightRef.current = true;
    swipeableRef.current?.close();
    if (Platform.OS === 'ios') {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    }
    try {
      await onMarkRead();
    } finally {
      inFlightRef.current = false;
      swipeTriggeredRef.current = false;
    }
  }, [busy, onMarkRead]);

  const handleSwipeOpen = useCallback(
    (direction: 'left' | 'right') => {
      // Swiping left reveals the right action panel and emits direction === 'left' in RNGH ReanimatedSwipeable.
      if (direction !== 'left' || swipeTriggeredRef.current || busy || inFlightRef.current) return;
      swipeTriggeredRef.current = true;
      void triggerMarkRead();
    },
    [busy, triggerMarkRead],
  );

  const handleSwipeClose = useCallback(() => {
    swipeTriggeredRef.current = false;
  }, []);

  const renderRightActions = useCallback(
    () => (
      <Pressable
        disabled={busy}
        onPress={() => void triggerMarkRead()}
        accessibilityRole="button"
        accessibilityLabel={markReadLabel}
        style={[
          styles.swipeAction,
          {
            backgroundColor: theme.colors.action,
            borderTopRightRadius: isFirst ? 14 : 0,
            borderBottomRightRadius: isLast ? 14 : 0,
          },
        ]}
      >
        <Reicon name="check" color={theme.colors.onAction} size={14} boxSize={16} />
        <Text style={[styles.swipeActionText, { color: theme.colors.onAction }]} numberOfLines={1}>
          {markReadLabel}
        </Text>
      </Pressable>
    ),
    [busy, isFirst, isLast, markReadLabel, theme.colors.action, theme.colors.onAction, triggerMarkRead],
  );

  const rowSurfaceStyle = [
    styles.row,
    {
      backgroundColor: selected ? theme.colors.selected : theme.colors.surface,
      borderColor: selected ? theme.colors.accent : theme.colors.border,
      borderLeftWidth: StyleSheet.hairlineWidth,
      borderRightWidth: StyleSheet.hairlineWidth,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderBottomWidth: isLast ? StyleSheet.hairlineWidth : 0,
      borderTopLeftRadius: isFirst ? 14 : 0,
      borderTopRightRadius: isFirst ? 14 : 0,
      borderBottomLeftRadius: isLast ? 14 : 0,
      borderBottomRightRadius: isLast ? 14 : 0,
      borderCurve: 'continuous' as const,
    },
  ];

  const rowContent = (
    <Pressable
      onPress={() => {
        if (selectMode) {
          onToggleSelect();
        } else {
          onOpen();
        }
      }}
      accessibilityRole="button"
      accessibilityState={selectMode ? { selected } : undefined}
      style={({ pressed }) => [
        ...rowSurfaceStyle,
        pressed && !selected ? { backgroundColor: theme.colors.quiet } : null,
      ]}
    >
      {selectMode ? (
        <View
          style={[
            styles.checkbox,
            {
              borderColor: selected ? theme.colors.accent : theme.colors.border,
              backgroundColor: selected ? theme.colors.accent : 'transparent',
            },
          ]}
        >
          {selected ? <Reicon name="check" color={theme.colors.onAction} size={11} boxSize={12} /> : null}
        </View>
      ) : null}

      <View style={styles.main}>
        <View style={styles.headRow}>
          <View style={styles.titleCluster}>
            {!selectMode ? <View style={[styles.unreadDot, { backgroundColor: theme.colors.accent }]} /> : null}
            <Reicon
              name={item.entityKind === 'group' ? 'users' : 'messageSquare'}
              color={theme.colors.muted}
              size={13}
              boxSize={16}
            />
            <Text style={[styles.entityName, { color: theme.colors.text }]} numberOfLines={1}>
              {showHostAlias && item.hostAlias ? `${item.hostAlias} · ${item.entityName}` : item.entityName}
            </Text>
            {showSessionTitle ? (
              <Text style={[styles.sessionSub, { color: theme.colors.muted }]} numberOfLines={1}>
                · {item.sessionTitle}
              </Text>
            ) : null}
          </View>
          {relativeTime ? (
            <Text style={[styles.timeLabel, { color: theme.colors.muted }]} numberOfLines={1}>
              {relativeTime}
            </Text>
          ) : null}
        </View>

        {item.preview ? (
          <Text style={[styles.preview, { color: theme.colors.textSecondary }]} numberOfLines={2}>
            {item.preview}
          </Text>
        ) : null}
      </View>

      {!selectMode ? (
        <Pressable
          disabled={busy}
          hitSlop={6}
          onPress={(e) => {
            e.stopPropagation();
            void triggerMarkRead();
          }}
          accessibilityRole="button"
          accessibilityLabel={markReadLabel}
          style={[styles.chipBtn, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
        >
          <Text style={[styles.chipText, { color: theme.colors.textSecondary }]}>{markReadLabel}</Text>
        </Pressable>
      ) : null}
    </Pressable>
  );

  if (selectMode) {
    return <View style={isLast ? styles.lastSpacer : undefined}>{rowContent}</View>;
  }

  return (
    <View style={isLast ? styles.lastSpacer : undefined}>
      <ReanimatedSwipeable
        ref={swipeableRef}
        enabled={!busy}
        friction={2}
        rightThreshold={48}
        dragOffsetFromRightEdge={16}
        dragOffsetFromLeftEdge={9999}
        overshootRight={false}
        animationOptions={reducedMotion ? { duration: 120, dampingRatio: 1 } : undefined}
        renderRightActions={renderRightActions}
        onSwipeableOpen={handleSwipeOpen}
        onSwipeableClose={handleSwipeClose}
      >
        {rowContent}
      </ReanimatedSwipeable>
    </View>
  );
});

const styles = StyleSheet.create({
  lastSpacer: {
    marginBottom: 8,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 11,
  },
  checkbox: {
    width: 20,
    height: 20,
    borderRadius: 10,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  main: {
    flex: 1,
    minWidth: 0,
    gap: 3,
  },
  headRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  titleCluster: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    flex: 1,
    minWidth: 0,
  },
  unreadDot: {
    width: 6,
    height: 6,
    borderRadius: 999,
  },
  entityName: {
    fontSize: 14,
    fontWeight: '600',
    flexShrink: 1,
  },
  sessionSub: {
    fontSize: 12.5,
    flexShrink: 2,
  },
  timeLabel: {
    fontSize: 11.5,
    fontVariant: ['tabular-nums'],
  },
  preview: {
    fontSize: 13,
    lineHeight: 18,
  },
  chipBtn: {
    minHeight: 30,
    paddingHorizontal: 11,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  chipText: {
    fontSize: 12,
    fontWeight: '500',
  },
  swipeAction: {
    minWidth: 88,
    paddingHorizontal: 14,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
  },
  swipeActionText: {
    fontSize: 12.5,
    fontWeight: '600',
  },
});
