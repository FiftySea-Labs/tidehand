import React, { useMemo, useState } from 'react';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import { type Href, useRouter } from 'expo-router';
import { useShallow } from 'zustand/react/shallow';
import { resolveInboxNavBadge } from '@tidehand/remote-protocol';
import { useRemoteActions } from '../context/RemoteAppContext';
import { formatMobileHostDisplayName } from '../features/hosts/hostDisplayName';
import { tMobile, translateMobile, type MobileLanguage } from '../i18n';
import {
  useAttentionStore,
  useHostSessionStore,
  useInboxUnreadCount,
  usePendingAttentionCount,
} from '../stores/remoteStores';
import { useMobileTheme } from '../theme/ThemeProvider';
import { ConnectionDot } from './ConnectionDot';
import { HostSwitcherModal } from './HostSwitcherModal';
import { MobileWorkspaceToolsButton } from './MobileWorkspaceToolsMenu';
import { Reicon, type ReiconName } from './Reicon';
import { useVisualConnectionIndicator } from './useVisualConnectionIndicator';

export { formatMobileHostDisplayName };

/**
 * Shared Phone top-bar Inbox trigger (`inbox` icon + two-tier coral badge/dot)
 * mirroring Desktop's top-left toolbar Inbox button. Hidden automatically when
 * the Tablet Navigation Rail is active (`showRail === true`).
 */
export const MobileInboxHeaderButton = React.memo(function MobileInboxHeaderButton(props: {
  language: MobileLanguage;
  testID: string;
}) {
  const router = useRouter();
  const { theme } = useMobileTheme();
  const pendingAttentionCount = usePendingAttentionCount();
  const inboxUnreadCount = useInboxUnreadCount();
  const badge = resolveInboxNavBadge({ actionable: pendingAttentionCount, unread: inboxUnreadCount });
  const accessibilityLabel = badge.count
    ? tMobile(props.language, 'inbox.badge.aria', { count: badge.count })
    : badge.dot
      ? tMobile(props.language, 'inbox.badge.unreadAria', { count: badge.unread })
      : translateMobile(props.language, 'tabInbox');

  return (
    <Pressable
      onPress={() => {
        if (Platform.OS === 'ios') {
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
        }
        router.push('/inbox' as Href);
      }}
      hitSlop={6}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      testID={props.testID}
      style={({ pressed }) => [
        styles.iconActionBtn,
        {
          backgroundColor: pressed ? theme.colors.selected : theme.colors.surface,
          borderColor: theme.colors.border,
        },
      ]}
    >
      <Reicon name="inbox" color={theme.colors.text} size={16} boxSize={20} />
      {typeof badge.count === 'number' && badge.count > 0 ? (
        <View
          testID={`${props.testID}.badgeCount`}
          style={[
            styles.badge,
            {
              backgroundColor: theme.colors.action,
              borderColor: theme.colors.background,
            },
          ]}
        >
          <Text style={[styles.badgeText, { color: theme.colors.onAction }]}>
            {badge.count > 99 ? '99+' : String(badge.count)}
          </Text>
        </View>
      ) : badge.dot ? (
        <View
          testID={`${props.testID}.badgeDot`}
          style={[
            styles.badgeDot,
            {
              backgroundColor: theme.colors.action,
              borderColor: theme.colors.background,
            },
          ]}
        />
      ) : null}
    </Pressable>
  );
});

export interface MobileRootHeaderPrimaryAction {
  icon: ReiconName;
  accessibilityLabel: string;
  onPress: () => void;
  testID: string;
  iconSize?: number;
  badgeDot?: boolean;
}

/**
 * Unified root tab header shared by Phone `BOTs`, `Flows`, `Projects`, and `Sessions` tabs:
 * - Upper bare-at-rest host scope eyebrow (`<ConnectionDot>` + active host + chevron)
 * - Lower 32px title row paired with uniform 36×36 circular action buttons
 *   (Inbox with two-tier badge, Workspace tools, Search, and optional Filter/Create).
 */
export const MobileRootTabHeader = React.memo(function MobileRootTabHeader(props: {
  title: string;
  language: MobileLanguage;
  horizontalPadding: number;
  maxContentWidth?: number;
  showRail: boolean;
  testIDPrefix: 'sessions' | 'bots' | 'flows' | 'projects';
  onOpenWorkspaceTools: () => void;
  showSearch?: boolean;
  onOpenSearch?: () => void;
  secondaryAction?: MobileRootHeaderPrimaryAction;
  primaryAction?: MobileRootHeaderPrimaryAction;
}) {
  const router = useRouter();
  const { theme } = useMobileTheme();
  const { switchHost, renameHost, removeHost } = useRemoteActions();
  const { connectionState, activeHost, hostPoolEntries, demoMode } = useHostSessionStore(
    useShallow((s) => ({
      connectionState: s.connectionState,
      activeHost: s.activeHost,
      hostPoolEntries: s.hostPoolEntries,
      demoMode: s.demoMode,
    })),
  );
  const unifiedInboxByHost = useAttentionStore((s) => s.unifiedInboxByHost);
  const [showHostSwitcher, setShowHostSwitcher] = useState(false);

  const otherHostPending = useMemo(
    () =>
      hostPoolEntries.some(
        (entry) =>
          entry.profile.hostId !== activeHost?.hostId &&
          (unifiedInboxByHost[entry.profile.hostId]?.counts.actionable ?? entry.pendingAttentionCount) > 0,
      ),
    [activeHost?.hostId, hostPoolEntries, unifiedInboxByHost],
  );

  const hostLabel =
    demoMode && !activeHost
      ? tMobile(props.language, 'mobile.demo.hostAlias')
      : formatMobileHostDisplayName(activeHost?.hostName);

  const visualIndicator = useVisualConnectionIndicator(connectionState);

  return (
    <>
      <View
        style={[
          styles.headerShell,
          {
            paddingHorizontal: props.horizontalPadding,
            maxWidth: props.maxContentWidth,
          },
        ]}
      >
        <View style={styles.eyebrowRow}>
          <Pressable
            onPress={() => {
              if (Platform.OS === 'ios') {
                void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
              }
              setShowHostSwitcher(true);
            }}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel={translateMobile(props.language, 'hostSwitchManage')}
            testID={`${props.testIDPrefix}.headerHostButton`}
            style={({ pressed }) => [styles.hostEyebrowBtn, pressed ? { backgroundColor: theme.colors.quiet } : null]}
          >
            <ConnectionDot status={visualIndicator.status} size={7.5} />
            <Text style={[styles.hostEyebrowText, { color: theme.colors.textSecondary }]} numberOfLines={1}>
              {hostLabel}
            </Text>
            {otherHostPending ? <View style={[styles.otherHostDot, { backgroundColor: theme.colors.action }]} /> : null}
            <Reicon name="chevronDown" color={theme.colors.muted} size={12} boxSize={14} />
          </Pressable>
        </View>

        <View style={styles.titleRow}>
          <Text numberOfLines={1} style={[styles.title, { color: theme.colors.text }]}>
            {props.title}
          </Text>

          <View style={styles.actionsRow}>
            {!props.showRail ? (
              <MobileInboxHeaderButton language={props.language} testID={`${props.testIDPrefix}.headerInboxButton`} />
            ) : null}

            {!props.showRail ? (
              <MobileWorkspaceToolsButton
                language={props.language}
                testID={`${props.testIDPrefix}.headerWorkspaceButton`}
                onPress={props.onOpenWorkspaceTools}
              />
            ) : null}

            {props.showSearch && props.onOpenSearch ? (
              <Pressable
                onPress={() => {
                  if (Platform.OS === 'ios') {
                    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
                  }
                  props.onOpenSearch?.();
                }}
                hitSlop={6}
                accessibilityRole="button"
                accessibilityLabel={tMobile(props.language, 'mobile.bots.globalSearch')}
                testID={`${props.testIDPrefix}.headerSearchButton`}
                style={({ pressed }) => [
                  styles.iconActionBtn,
                  {
                    backgroundColor: pressed ? theme.colors.selected : theme.colors.surface,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <Reicon name="search" color={theme.colors.text} size={16} boxSize={20} />
              </Pressable>
            ) : null}

            {props.secondaryAction ? (
              <Pressable
                onPress={() => {
                  if (Platform.OS === 'ios') {
                    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
                  }
                  props.secondaryAction?.onPress();
                }}
                hitSlop={6}
                accessibilityRole="button"
                accessibilityLabel={props.secondaryAction.accessibilityLabel}
                testID={props.secondaryAction.testID}
                style={({ pressed }) => [
                  styles.iconActionBtn,
                  {
                    backgroundColor: pressed ? theme.colors.selected : theme.colors.surface,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <Reicon
                  name={props.secondaryAction.icon}
                  color={theme.colors.text}
                  size={props.secondaryAction.iconSize ?? 16}
                  boxSize={20}
                />
                {props.secondaryAction.badgeDot ? (
                  <View
                    style={[
                      styles.badgeDot,
                      {
                        backgroundColor: theme.colors.action,
                        borderColor: theme.colors.background,
                      },
                    ]}
                  />
                ) : null}
              </Pressable>
            ) : null}

            {props.primaryAction ? (
              <Pressable
                onPress={() => {
                  if (Platform.OS === 'ios') {
                    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
                  }
                  props.primaryAction?.onPress();
                }}
                hitSlop={6}
                accessibilityRole="button"
                accessibilityLabel={props.primaryAction.accessibilityLabel}
                testID={props.primaryAction.testID}
                style={({ pressed }) => [
                  styles.iconActionBtn,
                  {
                    backgroundColor: pressed ? theme.colors.selected : theme.colors.surface,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <Reicon
                  name={props.primaryAction.icon}
                  color={theme.colors.text}
                  size={props.primaryAction.iconSize ?? 17}
                  boxSize={20}
                />
                {props.primaryAction.badgeDot ? (
                  <View
                    style={[
                      styles.badgeDot,
                      {
                        backgroundColor: theme.colors.action,
                        borderColor: theme.colors.background,
                      },
                    ]}
                  />
                ) : null}
              </Pressable>
            ) : null}
          </View>
        </View>
      </View>

      <HostSwitcherModal
        visible={showHostSwitcher}
        language={props.language}
        entries={hostPoolEntries}
        activeHostId={activeHost?.hostId ?? null}
        onSwitch={(hostId) => {
          setShowHostSwitcher(false);
          void switchHost(hostId);
        }}
        onRename={renameHost}
        onRemove={async (hostId) => {
          const empty = await removeHost(hostId);
          setShowHostSwitcher(false);
          if (empty) router.replace('/pair');
        }}
        onAddNew={() => router.push('/pair')}
        onClose={() => setShowHostSwitcher(false)}
      />
    </>
  );
});

const styles = StyleSheet.create({
  headerShell: {
    width: '100%',
    alignSelf: 'center',
    paddingTop: 6,
    paddingBottom: 8,
    gap: 2,
  },
  eyebrowRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  hostEyebrowBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 6,
    paddingVertical: 3,
    marginLeft: -6,
    borderRadius: 999,
    maxWidth: 220,
  },
  hostEyebrowText: {
    fontSize: 12.5,
    fontWeight: '500',
    flexShrink: 1,
  },
  otherHostDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  title: {
    fontSize: 32,
    fontWeight: '700',
    letterSpacing: -0.7,
    flexShrink: 1,
  },
  actionsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flexShrink: 0,
  },
  iconActionBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
    position: 'relative',
  },
  badge: {
    position: 'absolute',
    top: -3,
    right: -4,
    minWidth: 16,
    height: 16,
    borderRadius: 8,
    paddingHorizontal: 4,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1.5,
  },
  badgeText: {
    fontSize: 9.5,
    fontWeight: '700',
    lineHeight: 11,
  },
  badgeDot: {
    position: 'absolute',
    top: 1,
    right: 1,
    width: 9,
    height: 9,
    borderRadius: 999,
    borderWidth: 1.5,
  },
});
