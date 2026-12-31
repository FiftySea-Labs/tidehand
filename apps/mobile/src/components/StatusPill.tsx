import { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useRouter } from 'expo-router';
import { resolveClientConnectionIndicator, type ConnectionState } from '@tidehand/remote-protocol';
import { useShallow } from 'zustand/react/shallow';
import { isHostUpdateRestarting, useHostUpdateStore } from '../features/updates/hostUpdateStore';
import { tMobile, translateMobile, type MobileLanguage } from '../i18n';
import { useHostSessionStore } from '../stores/remoteStores';
import { useMobileTheme } from '../theme/ThemeProvider';
import { ConnectionDot } from './ConnectionDot';
import { isWithinQuietConnectionGrace } from './useVisualConnectionIndicator';

const REPEATED_CONNECT_ERROR_REASONS = new Set([
  'RELAY_CONNECT_TIMEOUT',
  'RELAY_CONNECT_ERROR',
  'CONNECT_TIMEOUT',
  'HANDSHAKE_TIMEOUT',
  'RATE_LIMITED',
]);

export function StatusPill(props: {
  state: ConnectionState;
  language: MobileLanguage;
  onRetry?: () => void;
  onRepair?: () => void;
}) {
  const { theme } = useMobileTheme();
  const router = useRouter();
  const { state, language } = props;
  const { activeHostId, hydrationState, quietStartUntil, quietFallbackRoute } = useHostSessionStore(
    useShallow((s) => ({
      activeHostId: s.activeHost?.hostId ?? null,
      hydrationState: s.hydrationState,
      quietStartUntil: s.quietStartUntil,
      quietFallbackRoute: s.quietFallbackRoute,
    })),
  );
  const hostUpdateEntry = useHostUpdateStore((s) => (activeHostId ? s.byHost[activeHostId] : undefined));
  const isHostRestarting = isHostUpdateRestarting(hostUpdateEntry);
  const [quietTick, setQuietTick] = useState(0);

  const inQuietGrace = isWithinQuietConnectionGrace({
    state,
    hydrationState,
    quietStartUntil,
    quietFallbackRoute,
  });

  useEffect(() => {
    if (!inQuietGrace) return;
    const remaining = Math.max(50, quietStartUntil - Date.now() + 20);
    const timer = setTimeout(() => setQuietTick((t) => t + 1), remaining);
    return () => clearTimeout(timer);
  }, [inQuietGrace, quietStartUntil, quietTick]);

  if (
    isHostRestarting &&
    hostUpdateEntry?.restartTracker &&
    (state.kind === 'connecting' || state.kind === 'reconnecting' || state.kind === 'host_offline')
  ) {
    return (
      <View
        style={[
          styles.pill,
          {
            backgroundColor: theme.colors.quiet,
            borderRadius: theme.radius.pill,
            paddingHorizontal: theme.space.md,
            paddingVertical: theme.space.sm,
          },
        ]}
        testID="status-pill-host-restarting"
      >
        <ConnectionDot status="connecting" size={8} />
        <Text
          style={[
            styles.label,
            { color: theme.colors.text, fontSize: theme.typography.caption, fontFamily: theme.typography.fontMedium },
          ]}
          numberOfLines={1}
        >
          {tMobile(language, 'mobile.settings.hostUpdateStatusRestarting', {
            version: hostUpdateEntry.restartTracker.targetVersion,
          })}
        </Text>
      </View>
    );
  }

  // Stay unobtrusive when healthy online, unpaired, or during brief cold-start / foreground quiet grace window.
  if (state.kind === 'online' || state.kind === 'unpaired' || inQuietGrace) return null;

  let label = translateMobile(language, 'statusConnecting');
  let bg = theme.colors.quiet;
  let fg = theme.colors.text;
  let actionLabel: string | undefined;
  let onAction: (() => void) | undefined;

  switch (state.kind) {
    case 'connecting':
      label = translateMobile(language, 'statusConnecting');
      break;
    case 'reconnecting':
      label = translateMobile(language, 'statusReconnecting');
      actionLabel = translateMobile(language, 'retryNow');
      onAction = props.onRetry;
      break;
    case 'host_offline':
      label =
        state.reason === 'remote_disabled'
          ? translateMobile(language, 'statusRemoteDisabled')
          : state.reason === 'sleeping'
            ? translateMobile(language, 'statusHostSleeping')
            : translateMobile(language, 'statusHostOffline');
      bg = theme.colors.warningBg;
      fg = theme.colors.warningFg;
      actionLabel = translateMobile(language, 'retryNow');
      onAction = props.onRetry;
      break;
    case 'network_offline':
      label = translateMobile(language, 'statusNetworkOffline');
      bg = theme.colors.warningBg;
      fg = theme.colors.warningFg;
      break;
    case 'protocol_incompatible':
      if (state.direction === 'upgrade_desktop' && state.requiredVersion) {
        label = translateMobile(language, 'statusIncompatibleDesktop').replace('{version}', state.requiredVersion);
      } else if (state.requiredVersion) {
        label = translateMobile(language, 'statusIncompatibleMobile').replace('{version}', state.requiredVersion);
      } else {
        label = translateMobile(language, 'statusIncompatible');
      }
      bg = theme.colors.dangerBg;
      fg = theme.colors.dangerFg;
      break;
    case 'revoked':
      label = translateMobile(language, 'statusRevoked');
      bg = theme.colors.dangerBg;
      fg = theme.colors.dangerFg;
      actionLabel = translateMobile(language, 'repairAction');
      onAction = props.onRepair;
      break;
  }

  const indicator = resolveClientConnectionIndicator(state);
  const normalizedReason = state.kind === 'reconnecting' ? state.reason?.toUpperCase() : undefined;
  const showDiagnosticsShortcut =
    state.kind === 'reconnecting' &&
    state.attempt >= 2 &&
    (!normalizedReason || REPEATED_CONNECT_ERROR_REASONS.has(normalizedReason));

  return (
    <View
      style={[
        styles.pill,
        {
          backgroundColor: bg,
          borderRadius: theme.radius.pill,
          paddingHorizontal: theme.space.md,
          paddingVertical: theme.space.sm,
        },
      ]}
    >
      <ConnectionDot status={indicator.status} size={8} />
      <Text
        style={[
          styles.label,
          { color: fg, fontSize: theme.typography.caption, fontFamily: theme.typography.fontMedium },
        ]}
        numberOfLines={1}
      >
        {label}
      </Text>
      <View style={styles.actions}>
        {showDiagnosticsShortcut ? (
          <Pressable
            onPress={() => router.push('/settings/diagnostics?autocheck=1')}
            hitSlop={8}
            testID="status-pill-check-network"
          >
            <Text
              style={[
                styles.action,
                {
                  color: theme.colors.textSecondary,
                  fontSize: theme.typography.caption,
                  fontFamily: theme.typography.fontMedium,
                },
              ]}
            >
              {tMobile(language, 'mobile.settings.checkNetworkShort')}
            </Text>
          </Pressable>
        ) : null}
        {actionLabel && onAction ? (
          <Pressable onPress={onAction} hitSlop={8}>
            <Text
              style={[
                styles.action,
                {
                  color: theme.colors.accent,
                  fontSize: theme.typography.caption,
                  fontFamily: theme.typography.fontSemiBold,
                },
              ]}
            >
              {actionLabel}
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    alignSelf: 'stretch',
  },
  label: {
    flex: 1,
  },
  actions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    flexShrink: 0,
  },
  action: {
    flexShrink: 0,
  },
});
