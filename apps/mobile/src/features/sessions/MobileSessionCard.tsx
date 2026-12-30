import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { EntityAvatarConfig } from '@tidehand/avatar-kit';
import {
  formatSessionCardTime,
  formatSessionModelBadge,
  normalizeSessionModelLabel,
  resolveSessionCardSnippet,
  type SessionHubDensity,
} from '@tidehand/composer-kit';
import type { UnifiedSessionItemDto } from '@tidehand/remote-protocol';
import { MobileBotAvatar } from '../../components/EntityAvatar';
import { Reicon, type ReiconName } from '../../components/Reicon';
import { SessionStateIndicator } from '../../components/SessionStateIndicator';
import { formatMobileError, tMobile, type MobileLanguage } from '../../i18n';
import type { MobileTheme } from '../../theme/tokens';

function resolveOriginIcon(item: UnifiedSessionItemDto): ReiconName | undefined {
  if (item.purpose === 'schedule') return 'clock';
  if (item.purpose === 'channel') return 'globe';
  if (item.purpose === 'call') return 'mic';
  if (item.kind === 'group') return 'users';
  return undefined;
}

export const MobileSessionCard = React.memo(function MobileSessionCard(props: {
  item: UnifiedSessionItemDto;
  selected?: boolean;
  cached?: boolean;
  density?: SessionHubDensity;
  hideProjectTag?: boolean;
  hideEntityTag?: boolean;
  /** Omit reasoning effort suffix in narrow tablet sidebars to preserve model name legibility. */
  compactModelLabel?: boolean;
  /** True when rendered inside the `Needs you` zone so redundant `Needs you` text badges are omitted. */
  inAttentionZone?: boolean;
  nowMs?: number;
  language: MobileLanguage;
  theme: MobileTheme;
  onPress: (item: UnifiedSessionItemDto) => void;
  onLongPress?: (item: UnifiedSessionItemDto) => void;
}) {
  const {
    item,
    selected,
    density = 'comfortable',
    hideProjectTag = false,
    hideEntityTag = false,
    compactModelLabel = false,
    inAttentionZone = false,
    nowMs = Date.now(),
    language,
    theme,
    onPress,
    onLongPress,
  } = props;

  const state = item.runtimeSummary?.state ?? 'idle';
  const hasState = state !== 'idle';
  const originIcon = resolveOriginIcon(item);

  const formattedError =
    state === 'error' && item.runtimeSummary?.lastError
      ? formatMobileError(language, item.runtimeSummary.lastError).message
      : undefined;

  const snippet = resolveSessionCardSnippet(item, {
    youPrefix: tMobile(language, 'mobile.sessions.youPrefix'),
    sentNoReply: tMobile(language, 'mobile.sessions.sentNoReply'),
    generatingReply: tMobile(language, 'mobile.sessions.generatingReply'),
    waitingForYou: tMobile(language, 'mobile.sessions.waitingForYou'),
    ...(formattedError ? { formattedError } : {}),
  });

  const compactTime = formatSessionCardTime(item.updatedAt, nowMs, {
    justNow: tMobile(language, 'mobile.sessions.justNow'),
    yesterday: tMobile(language, 'mobile.sessions.yesterday'),
  });

  const queuedCount = item.runtimeSummary?.queuedCount ?? 0;
  const statusBadge: { label: string; bg: string; fg: string } | undefined =
    state === 'awaiting' && !inAttentionZone
      ? {
          label: tMobile(language, 'mobile.sessions.needsYou'),
          bg: theme.colors.warningBg,
          fg: theme.colors.warningFg,
        }
      : state === 'running' && queuedCount > 0
        ? {
            label: tMobile(language, 'mobile.sessions.queuedCount', { count: queuedCount }),
            bg: theme.colors.accentWash,
            fg: theme.colors.accent,
          }
        : item.runtimeSummary?.planMode
          ? {
              label: tMobile(language, 'mobile.sessions.planModeBadge'),
              bg: theme.colors.quiet,
              fg: theme.colors.muted,
            }
          : undefined;

  const hasEntity = !hideEntityTag && Boolean(item.entityName);
  const hasProject = !hideProjectTag && Boolean(item.projectName);
  const hasBadge = Boolean(statusBadge);
  const showEntity = hasEntity;
  // Narrow tablet pane (`compactModelLabel`): drop project when entity + project + badge all compete on one line.
  const showProject = hasProject && !(compactModelLabel && hasEntity && hasBadge);
  // Information budget: prevent 3-way cramping into 1-char stubs or dangling `·…` suffixes.
  const suppressModelForBudget = compactModelLabel
    ? (hasEntity && hasProject) || hasBadge
    : hasEntity && hasProject && hasBadge;
  const modelText = suppressModelForBudget
    ? undefined
    : compactModelLabel || (hasEntity && hasProject)
      ? normalizeSessionModelLabel(item.modelLabel)
      : formatSessionModelBadge(item.modelLabel, item.reasoningEffort);

  const turnText =
    item.turnCount > 0
      ? tMobile(language, 'mobile.sessions.turnsCount', { count: item.turnCount })
      : tMobile(language, 'mobile.sessions.newTurn');

  const isCompact = density === 'compact';

  return (
    <Pressable
      testID={`session.card.${item.sessionId}`}
      accessibilityRole="button"
      accessibilityLabel={item.title}
      onPress={() => onPress(item)}
      onLongPress={onLongPress ? () => onLongPress(item) : undefined}
      style={({ pressed }) => [
        styles.card,
        isCompact ? styles.cardCompact : null,
        {
          backgroundColor: selected ? theme.colors.selected : pressed ? theme.colors.quiet : 'transparent',
          opacity: item.archived ? 0.72 : 1,
        },
      ]}
    >
      <View style={styles.topRow}>
        {hasState ? (
          <View style={styles.stateSlot}>
            <SessionStateIndicator state={state} />
          </View>
        ) : null}

        {originIcon ? (
          <View style={styles.originSlot}>
            <Reicon name={originIcon} color={theme.colors.muted} size={13} boxSize={14} />
          </View>
        ) : null}

        <Text
          numberOfLines={1}
          style={[styles.title, { color: theme.colors.text, opacity: item.titleNaming ? 0.72 : 1 }]}
        >
          {item.title}
        </Text>

        <View style={styles.topRight}>
          {item.pinned && !item.archived ? (
            <Reicon name="star" color={theme.colors.warning} size={12} boxSize={14} />
          ) : null}
          <Text style={[styles.time, { color: theme.colors.muted }]}>{compactTime}</Text>
        </View>
      </View>

      {!isCompact && snippet ? (
        <Text
          numberOfLines={2}
          style={[
            styles.snippet,
            hasState ? styles.indented : null,
            {
              color:
                snippet.tone === 'error'
                  ? theme.colors.danger
                  : snippet.tone === 'muted'
                    ? theme.colors.muted
                    : theme.colors.textSecondary,
              opacity: snippet.tone === 'muted' ? 0.8 : 1,
            },
          ]}
        >
          {snippet.text}
        </Text>
      ) : null}

      <View style={[styles.metaRow, hasState ? styles.indented : null]}>
        <View style={styles.metaLeft}>
          {showEntity ? (
            <View style={styles.metaEntity}>
              {item.kind === 'bot' ? (
                <MobileBotAvatar
                  bot={{
                    id: item.entityId,
                    name: item.entityName,
                    avatarColor: item.entityAvatarColor,
                    avatar: item.entityAvatar as EntityAvatarConfig | undefined,
                  }}
                  size={14}
                />
              ) : (
                <Reicon name="users" color={theme.colors.muted} size={11} boxSize={14} />
              )}
              <Text numberOfLines={1} style={[styles.metaEntityText, { color: theme.colors.textSecondary }]}>
                {item.entityName}
              </Text>
            </View>
          ) : null}

          {showProject ? (
            <View style={styles.metaProject}>
              <Reicon name="folder" color={theme.colors.muted} size={11} boxSize={13} />
              <Text numberOfLines={1} style={[styles.metaProjectText, { color: theme.colors.muted }]}>
                {item.projectName}
              </Text>
            </View>
          ) : null}

          {modelText ? (
            <View style={styles.metaModel}>
              {showEntity || showProject ? (
                <Text style={[styles.metaDot, { color: theme.colors.muted }]}>·</Text>
              ) : null}
              <Text numberOfLines={1} style={[styles.metaModelText, { color: theme.colors.muted }]}>
                {modelText}
              </Text>
            </View>
          ) : null}
        </View>

        <View style={styles.metaRight}>
          {statusBadge ? (
            <View style={[styles.statusBadge, { backgroundColor: statusBadge.bg }]}>
              <Text style={[styles.statusBadgeText, { color: statusBadge.fg }]}>{statusBadge.label}</Text>
            </View>
          ) : null}
          {!props.cached && <Text style={[styles.turns, { color: theme.colors.muted }]}>{turnText}</Text>}
        </View>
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
  cardCompact: {
    paddingVertical: 7,
    gap: 3,
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  stateSlot: {
    width: 14,
    height: 14,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  originSlot: {
    width: 14,
    height: 14,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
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
    flexShrink: 0,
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
    paddingLeft: 20,
  },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    marginTop: 2,
  },
  metaLeft: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    overflow: 'hidden',
  },
  metaEntity: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    flexShrink: 1,
    minWidth: 0,
  },
  metaEntityText: {
    fontSize: 11.5,
    fontWeight: '500',
    flexShrink: 1,
  },
  metaProject: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    flexShrink: 2,
    minWidth: 0,
  },
  metaProjectText: {
    fontSize: 11.5,
    flexShrink: 1,
  },
  metaModel: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    flexShrink: 4,
    minWidth: 0,
  },
  metaDot: {
    fontSize: 11,
    opacity: 0.6,
  },
  metaModelText: {
    fontSize: 11,
    opacity: 0.85,
    flexShrink: 1,
  },
  metaRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexShrink: 0,
  },
  statusBadge: {
    paddingHorizontal: 6,
    paddingVertical: 1.5,
    borderRadius: 999,
  },
  statusBadgeText: {
    fontSize: 10.5,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  turns: {
    fontSize: 11.5,
    fontVariant: ['tabular-nums'],
  },
});
