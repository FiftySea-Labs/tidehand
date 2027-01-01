import React, { useCallback, useState } from 'react';
import { type LayoutChangeEvent, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import type { MobileBotSummary } from '../../features/bots/botChatStore';
import { MobileProjectIdentityBadge } from '../../features/projects/MobileProjectPrimitives';
import type { IncomingSharePinnedItem, IncomingShareTargetRef } from '../../features/share/sharePinnedTargetsStore';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileTheme } from '../../theme/tokens';
import { MobileBotAvatar } from '../EntityAvatar';

function resolveSharePinnedColumns(width: number): number {
  if (width <= 0) return 4;
  if (width < 320) return 3;
  if (width >= 520) return 5;
  return 4;
}

/**
 * Responsive 48px Companion Dock grid for user-pinned share destinations
 * (writable Projects and BOTs), mirroring `MobilePinnedDock`.
 */
export const IncomingSharePinnedDock = React.memo(function IncomingSharePinnedDock(props: {
  items: readonly IncomingSharePinnedItem[];
  botsById: ReadonlyMap<string, MobileBotSummary>;
  language: MobileLanguage;
  theme: MobileTheme;
  disabled?: boolean;
  onSelectProject: (projectId: string) => void;
  onSelectBot: (botId: string) => void;
  onLongPressItem: (target: IncomingShareTargetRef) => void;
  onOpenManage: () => void;
}) {
  const {
    items,
    botsById,
    language,
    theme,
    disabled = false,
    onSelectProject,
    onSelectBot,
    onLongPressItem,
    onOpenManage,
  } = props;
  const [containerWidth, setContainerWidth] = useState(0);

  const handleLayout = useCallback((event: LayoutChangeEvent) => {
    const nextWidth = Math.round(event.nativeEvent.layout.width);
    setContainerWidth((prev) => (prev === nextWidth ? prev : nextWidth));
  }, []);

  if (items.length === 0) return null;

  const columns = resolveSharePinnedColumns(containerWidth);
  const tileWidthPercent = `${100 / columns}%` as const;
  const pressedBg = theme.scheme === 'dark' ? theme.colors.raised : theme.colors.selected;

  return (
    <View style={styles.section} testID="incomingShare.pinnedSection">
      <View style={styles.headerRow}>
        <View style={styles.headerLeft}>
          <Text style={[styles.sectionLabel, { color: theme.colors.muted }]}>
            {tMobile(language, 'mobile.workspace.sharePinnedSection')}
          </Text>
          <Text style={[styles.countLabel, { color: theme.colors.muted }]}>{items.length}</Text>
        </View>
        <Pressable
          onPress={onOpenManage}
          disabled={disabled}
          hitSlop={8}
          accessibilityRole="button"
          testID="incomingShare.pinnedManage"
          style={({ pressed }) => [styles.manageBtn, pressed && { opacity: 0.65 }]}
        >
          <Text style={[styles.manageLabel, { color: theme.colors.accent }]}>
            {tMobile(language, 'mobile.workspace.shareManageAction')}
          </Text>
        </Pressable>
      </View>

      <View onLayout={handleLayout} style={styles.grid} testID="incomingShare.pinnedDock">
        {items.map((item) => {
          const name = item.kind === 'project' ? item.project.name : item.bot.name;
          const leadBot = item.kind === 'project' ? botsById.get(item.project.leadBotId) : undefined;
          return (
            <View key={`${item.kind}:${item.id}`} style={[styles.tileSlot, { width: tileWidthPercent }]}>
              <Pressable
                disabled={disabled}
                onPress={() => {
                  if (Platform.OS === 'ios') {
                    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {
                      // Ignore haptic failures on simulator or unsupported devices.
                    });
                  }
                  if (item.kind === 'project') onSelectProject(item.id);
                  else onSelectBot(item.id);
                }}
                onLongPress={() => {
                  if (Platform.OS === 'ios') {
                    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {
                      // Ignore haptic failures on simulator or unsupported devices.
                    });
                  }
                  onLongPressItem({ kind: item.kind, id: item.id });
                }}
                accessibilityRole="button"
                accessibilityLabel={name}
                testID={`incomingShare.pinned.${item.kind}.${item.id}`}
                style={({ pressed }) => [
                  styles.tile,
                  {
                    backgroundColor: pressed ? pressedBg : 'transparent',
                    opacity: disabled ? 0.55 : 1,
                  },
                ]}
              >
                <View style={styles.avatarWrap}>
                  {item.kind === 'project' ? (
                    <MobileProjectIdentityBadge
                      theme={theme}
                      projectId={item.project.id}
                      icon={item.project.icon}
                      color={item.project.color}
                      templateId={item.project.templateId}
                      leadBot={leadBot}
                      size="lg"
                    />
                  ) : (
                    <MobileBotAvatar bot={item.bot} size={48} cutoutColor={theme.colors.background} />
                  )}
                </View>

                <Text style={[styles.tileLabel, { color: theme.colors.textSecondary }]} numberOfLines={1}>
                  {name}
                </Text>
              </Pressable>
            </View>
          );
        })}
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  section: {
    gap: 6,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 2,
  },
  headerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  sectionLabel: {
    fontSize: 12.5,
    fontWeight: '600',
  },
  countLabel: {
    fontSize: 12,
    fontVariant: ['tabular-nums'],
  },
  manageBtn: {
    paddingHorizontal: 4,
    paddingVertical: 2,
  },
  manageLabel: {
    fontSize: 12.5,
    fontWeight: '500',
  },
  grid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'flex-start',
    marginHorizontal: -2,
  },
  tileSlot: {
    padding: 2,
  },
  tile: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 8,
    paddingHorizontal: 4,
    borderRadius: 14,
    borderCurve: 'continuous',
  },
  avatarWrap: {
    width: 48,
    height: 48,
    alignItems: 'center',
    justifyContent: 'center',
  },
  tileLabel: {
    marginTop: 6,
    fontSize: 12,
    lineHeight: 15,
    fontWeight: '500',
    textAlign: 'center',
    width: '100%',
  },
});
