import { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { resolveClientConnectionIndicator, type ConnectionState } from '@tidehand/remote-protocol';
import { useShallow } from 'zustand/react/shallow';
import { translateMobile, type MobileLanguage } from '../i18n';
import { useHostSessionStore } from '../stores/remoteStores';
import { useMobileTheme } from '../theme/ThemeProvider';
import { ConnectionDot } from './ConnectionDot';

export function StatusPill(props: {
  state: ConnectionState;
  language: MobileLanguage;
  onRetry?: () => void;
  onRepair?: () => void;
}) {
  const { theme } = useMobileTheme();
  const { state, language } = props;
  const { hydrationState, quietStartUntil } = useHostSessionStore(
    useShallow((s) => ({
      hydrationState: s.hydrationState,
      quietStartUntil: s.quietStartUntil,
    })),
  );
  const [quietTick, setQuietTick] = useState(0);

  const inQuietGrace =
    hydrationState === 'cached' &&
    (state.kind === 'connecting' || (state.kind === 'reconnecting' && state.attempt <= 1)) &&
    quietStartUntil > Date.now();

  useEffect(() => {
    if (!inQuietGrace) return;
    const remaining = Math.max(50, quietStartUntil - Date.now() + 20);
    const timer = setTimeout(() => setQuietTick((t) => t + 1), remaining);
    return () => clearTimeout(timer);
  }, [inQuietGrace, quietStartUntil, quietTick]);

  // Stay unobtrusive when healthy online, unpaired, or during brief cached cold-start grace window.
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
  action: {
    flexShrink: 0,
  },
});
