import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { resolveClientConnectionIndicator, type ConnectionState } from '@tidehand/remote-protocol';
import { tMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { ClaspTideMark } from './ClaspTideMark';
import { ConnectionDot } from './ConnectionDot';
import { Reicon } from './Reicon';

/**
 * Calm TideHand Stone empty detail stage shown on the right pane of `(tabs)/bots` and
 * `(tabs)/flows` when the docked Master column is visible in `expanded` tablet layout,
 * preventing duplicate side-by-side lists while keeping sidebar re-expansion reachable.
 */
export const TabletEmptyDetailStage = React.memo(function TabletEmptyDetailStage(props: {
  domain: 'sessions' | 'bots' | 'flows' | 'schedules' | 'runs';
  language: MobileLanguage;
  hostLabel?: string;
  isOnline: boolean;
  connectionState?: ConnectionState;
  showSidebarToggle: boolean;
  onToggleSidebar: () => void;
  canCreate?: boolean;
  onDescribeCreate?: () => void;
  onManualCreate?: () => void;
}) {
  const { theme } = useMobileTheme();
  const insets = useSafeAreaInsets();
  const promptKey =
    props.domain === 'sessions'
      ? 'mobile.base.tabletSelectSessionPrompt'
      : props.domain === 'flows'
        ? 'mobile.base.tabletSelectFlowPrompt'
        : props.domain === 'schedules'
          ? 'mobile.base.tabletSelectSchedulePrompt'
          : props.domain === 'runs'
            ? 'mobile.base.tabletSelectRunPrompt'
            : 'mobile.base.tabletSelectBotPrompt';

  return (
    <View
      testID={`tablet.emptyStage.${props.domain}`}
      style={[
        styles.container,
        {
          backgroundColor: theme.colors.background,
          paddingTop: insets.top + 16,
          paddingBottom: Math.max(insets.bottom, 24),
        },
      ]}
    >
      {props.showSidebarToggle ? (
        <Pressable
          onPress={props.onToggleSidebar}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={tMobile(props.language, 'mobile.base.tabletToggleSidebar')}
          style={[
            styles.sidebarBtn,
            {
              top: insets.top + 12,
              backgroundColor: theme.colors.surface,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <Reicon name="sidebar" color={theme.colors.text} size={18} />
        </Pressable>
      ) : null}

      <View style={styles.center}>
        <ClaspTideMark size={40} />
        <Text style={[styles.prompt, { color: theme.colors.textSecondary }]}>{tMobile(props.language, promptKey)}</Text>
        {props.hostLabel ? (
          <View
            style={[
              styles.hostPill,
              {
                backgroundColor: theme.colors.surface,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <ConnectionDot
              status={
                props.connectionState
                  ? resolveClientConnectionIndicator(props.connectionState).status
                  : props.isOnline
                    ? 'lan'
                    : 'disconnected'
              }
              size={8}
            />
            <Text style={[styles.hostText, { color: theme.colors.textSecondary }]} numberOfLines={1}>
              {props.hostLabel}
            </Text>
          </View>
        ) : null}
        {props.canCreate && (props.onDescribeCreate || props.onManualCreate) ? (
          <View style={styles.ctaRow}>
            {props.onDescribeCreate ? (
              <Pressable
                onPress={props.onDescribeCreate}
                accessibilityRole="button"
                style={[styles.primaryCta, { backgroundColor: theme.colors.action }]}
              >
                <Text style={[styles.primaryCtaText, { color: theme.colors.onAction }]}>
                  {tMobile(props.language, 'mobile.onboarding.describeCreateBtn')}
                </Text>
              </Pressable>
            ) : null}
            {props.onManualCreate ? (
              <Pressable
                onPress={props.onManualCreate}
                accessibilityRole="button"
                style={[
                  styles.secondaryCta,
                  { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
                ]}
              >
                <Text style={[styles.secondaryCtaText, { color: theme.colors.text }]}>
                  {tMobile(props.language, 'mobile.onboarding.fromTemplateOrBlankBtn')}
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}
        <Text style={[styles.hints, { color: theme.colors.muted }]}>
          {tMobile(props.language, 'mobile.base.tabletShortcutHints')}
        </Text>
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  container: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 32,
  },
  sidebarBtn: {
    position: 'absolute',
    left: 16,
    width: 38,
    height: 38,
    borderRadius: 12,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  center: {
    alignItems: 'center',
    gap: 14,
    maxWidth: 360,
  },
  prompt: {
    fontSize: 15,
    fontWeight: '500',
    textAlign: 'center',
    lineHeight: 22,
  },
  hostPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  statusDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  hostText: {
    fontSize: 12.5,
    fontWeight: '500',
  },
  hints: {
    fontSize: 12,
    marginTop: 4,
    textAlign: 'center',
  },
  ctaRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'center',
    gap: 10,
    marginTop: 4,
  },
  primaryCta: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: 999,
  },
  primaryCtaText: {
    fontSize: 13.5,
    fontWeight: '600',
  },
  secondaryCta: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  secondaryCtaText: {
    fontSize: 13.5,
    fontWeight: '500',
  },
});
