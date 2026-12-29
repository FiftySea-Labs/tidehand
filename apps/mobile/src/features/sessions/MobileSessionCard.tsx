import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { formatSessionModelBadge } from '@tidehand/composer-kit';
import type { UnifiedSessionItemDto } from '@tidehand/remote-protocol';
import { Reicon } from '../../components/Reicon';
import { formatMobileError, tMobile, type MobileLanguage } from '../../i18n';
import type { MobileTheme } from '../../theme/tokens';

function formatMobileCompactTime(ts: number, language: MobileLanguage): string {
  const diffMs = Math.max(0, Date.now() - ts);
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 5) return tMobile(language, 'mobile.sessions.justNow');
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d`;
  const date = new Date(ts);
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

export const MobileSessionCard = React.memo(function MobileSessionCard(props: {
  item: UnifiedSessionItemDto;
  selected?: boolean;
  hideOwnerTag?: boolean;
  language: MobileLanguage;
  theme: MobileTheme;
  onPress: (item: UnifiedSessionItemDto) => void;
  onLongPress?: (item: UnifiedSessionItemDto) => void;
}) {
  const { item, selected, hideOwnerTag, language, theme, onPress, onLongPress } = props;
  const state = item.runtimeSummary?.state ?? 'idle';
  const hasState = state !== 'idle';
  const modelBadge = formatSessionModelBadge(item.modelLabel, item.reasoningEffort);
  const metaText = hideOwnerTag
    ? item.projectId && item.entityName
      ? modelBadge
        ? `${item.entityName} · ${modelBadge}`
        : item.entityName
      : (modelBadge ?? item.entityName)
    : (() => {
        const owner = item.projectName ? `${item.projectName} · ${item.entityName}` : item.entityName;
        return modelBadge ? `${owner} · ${modelBadge}` : owner;
      })();

  const turnText =
    item.turnCount > 0
      ? tMobile(language, 'mobile.sessions.turnsCount', { count: item.turnCount })
      : tMobile(language, 'mobile.sessions.newTurn');

  const snippetText =
    state === 'error' && item.runtimeSummary?.lastError
      ? formatMobileError(language, item.runtimeSummary.lastError).message || item.lastMessagePreview
      : item.lastMessagePreview;

  return (
    <Pressable
      testID={`session.card.${item.sessionId}`}
      accessibilityRole="button"
      accessibilityLabel={item.title}
      onPress={() => onPress(item)}
      onLongPress={onLongPress ? () => onLongPress(item) : undefined}
      style={({ pressed }) => [
        styles.card,
        {
          backgroundColor: selected ? theme.colors.selected : pressed ? theme.colors.quiet : 'transparent',
          opacity: item.archived ? 0.72 : 1,
        },
      ]}
    >
      <View style={styles.topRow}>
        {hasState ? (
          <View style={styles.stateSlot}>
            {state === 'error' ? (
              <Reicon name="alertCircle" color={theme.colors.danger} size={13} />
            ) : state === 'awaiting' ? (
              <View style={[styles.dot, { backgroundColor: theme.colors.warning }]} />
            ) : state === 'running' ? (
              <View style={[styles.runningHalo, { backgroundColor: theme.colors.accentWash }]}>
                <View style={[styles.dot, { backgroundColor: theme.colors.accent }]} />
              </View>
            ) : state === 'unread_done' ? (
              <View style={[styles.dot, { backgroundColor: theme.colors.success }]} />
            ) : (
              <Reicon name="edit" color={theme.colors.muted} size={12} />
            )}
          </View>
        ) : null}

        <Text numberOfLines={1} style={[styles.title, { color: theme.colors.text }]}>
          {item.title}
        </Text>

        <View style={styles.topRight}>
          {item.pinned && !item.archived ? <Reicon name="star" color={theme.colors.warning} size={12} /> : null}
          <Text style={[styles.time, { color: theme.colors.muted }]}>
            {formatMobileCompactTime(item.updatedAt, language)}
          </Text>
        </View>
      </View>

      {snippetText ? (
        <Text
          numberOfLines={2}
          style={[styles.snippet, hasState ? styles.indented : null, { color: theme.colors.muted }]}
        >
          {snippetText}
        </Text>
      ) : null}

      <View style={[styles.metaRow, hasState ? styles.indented : null]}>
        <View style={[styles.metaPill, { backgroundColor: theme.colors.quiet }]}>
          {item.kind === 'group' ? <Reicon name="users" color={theme.colors.muted} size={11} /> : null}
          <Text numberOfLines={1} style={[styles.metaText, { color: theme.colors.muted }]}>
            {metaText}
          </Text>
        </View>
        <Text style={[styles.turns, { color: theme.colors.muted }]}>{turnText}</Text>
      </View>
    </Pressable>
  );
});

const styles = StyleSheet.create({
  card: {
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 12,
    borderCurve: 'continuous',
    gap: 4,
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
  },
  stateSlot: {
    width: 14,
    height: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  dot: {
    width: 7,
    height: 7,
    borderRadius: 999,
  },
  runningHalo: {
    width: 13,
    height: 13,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
  title: {
    flex: 1,
    fontSize: 14.5,
    fontWeight: '600',
    lineHeight: 20,
  },
  topRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  time: {
    fontSize: 11.5,
    fontVariant: ['tabular-nums'],
  },
  snippet: {
    fontSize: 12.5,
    lineHeight: 17.5,
  },
  indented: {
    paddingLeft: 21,
  },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    marginTop: 2,
  },
  metaPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 2.5,
    borderRadius: 999,
    maxWidth: '78%',
  },
  metaText: {
    fontSize: 11,
    fontWeight: '500',
  },
  turns: {
    fontSize: 11.5,
    fontVariant: ['tabular-nums'],
  },
});
