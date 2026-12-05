/**
 * Non-blocking slim first-run privacy notice pill for official Mobile builds.
 *
 * Completely hidden on community open-source builds (`!anyConfigured`) and once
 * acknowledged (`noticeAcknowledged === true`).
 */

import { Pressable, StyleSheet, Text, View } from 'react-native';
import { usePathname, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { resolveTabReturnAction } from '../features/navigation/tabletShell';
import { tMobile } from '../i18n';
import { acknowledgeMobileTelemetryNotice, useMobileTelemetryState } from '../features/telemetry/runtime';
import { useMobileTheme } from '../theme/ThemeProvider';
import { useTabletShell } from './AdaptiveTabletShell';
import { FLOATING_TAB_BAR_CLEARANCE } from './FloatingGlassTabBar';

export function MobileTelemetryNoticePill({ language }: { language: 'en' | 'zh-CN' }) {
  const { theme } = useMobileTheme();
  const router = useRouter();
  const pathname = usePathname();
  const shell = useTabletShell();
  const insets = useSafeAreaInsets();
  const telemetry = useMobileTelemetryState();

  if (!telemetry.hydrated || !telemetry.anyConfigured || telemetry.noticeAcknowledged) {
    return null;
  }

  return (
    <View
      pointerEvents="box-none"
      style={[
        styles.dock,
        {
          bottom: insets.bottom + FLOATING_TAB_BAR_CLEARANCE + 8,
        },
      ]}
    >
      <View
        style={[
          styles.pill,
          {
            backgroundColor: theme.colors.surface,
            borderColor: theme.colors.border,
          },
        ]}
      >
        <Text style={[styles.copy, { color: theme.colors.textSecondary }]}>
          {telemetry.regionRestricted
            ? tMobile(language, 'mobile.settings.telemetryNoticeEea')
            : tMobile(language, 'mobile.settings.telemetryNoticeNonEea')}
        </Text>
        <View style={styles.actions}>
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              void acknowledgeMobileTelemetryNotice();
              if (shell.geometry.sizeClass === 'expanded') {
                const action = resolveTabReturnAction(pathname, router.canDismiss());
                const href = '/(tabs)/settings?section=privacy' as never;
                if (action === 'dismissTo') {
                  router.dismissTo(href);
                } else if (action === 'replace') {
                  router.replace(href);
                } else {
                  router.navigate(href);
                }
              } else {
                router.push('/settings/privacy');
              }
            }}
            style={styles.actionBtn}
          >
            <Text style={[styles.linkText, { color: theme.colors.accent }]}>
              {tMobile(language, 'mobile.settings.telemetryNoticeSettings')}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              void acknowledgeMobileTelemetryNotice();
            }}
            style={[styles.dismissBtn, { backgroundColor: theme.colors.quiet }]}
          >
            <Text style={[styles.dismissText, { color: theme.colors.text }]}>
              {tMobile(language, 'mobile.settings.telemetryNoticeGotIt')}
            </Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  dock: {
    position: 'absolute',
    left: 16,
    right: 16,
    alignItems: 'center',
    zIndex: 40,
  },
  pill: {
    width: '100%',
    maxWidth: 560,
    borderRadius: 18,
    borderWidth: 1,
    paddingHorizontal: 16,
    paddingVertical: 12,
    gap: 10,
  },
  copy: {
    fontSize: 12.5,
    lineHeight: 17,
  },
  actions: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 10,
  },
  actionBtn: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 999,
  },
  dismissBtn: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
  },
  linkText: {
    fontSize: 12.5,
    fontWeight: '600',
  },
  dismissText: {
    fontSize: 12.5,
    fontWeight: '600',
  },
});
