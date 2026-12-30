import { Pressable, Text, View } from 'react-native';
import { tMobile } from '../../i18n';
import { useMobileLanguage } from '../../stores/remoteStores';
import { useMobileTheme } from '../../theme/ThemeProvider';

const noticeKeys = {
  offline: 'mobile.sessions.statusOffline',
  failed: 'mobile.sessions.statusFailed',
  legacy: 'mobile.sessions.statusLegacy',
  searching: 'mobile.sessions.searching',
} as const;

export function SessionOverviewNotice(props: {
  notice: keyof typeof noticeKeys | 'stale';
  lastUpdatedAt?: number;
  retry: () => void;
}) {
  const { theme } = useMobileTheme();
  const language = useMobileLanguage();
  return (
    <View style={{ flexDirection: 'row', gap: 8, paddingHorizontal: 16, alignItems: 'center', minHeight: 40 }}>
      <Text accessibilityLiveRegion="polite" style={{ flex: 1, color: theme.colors.muted }}>
        {props.notice === 'stale'
          ? tMobile(language, 'mobile.sessions.statusStale', {
              time: new Date(props.lastUpdatedAt ?? 0).toLocaleString(),
            })
          : tMobile(language, noticeKeys[props.notice])}
      </Text>
      {props.notice === 'offline' || props.notice === 'failed' || props.notice === 'stale' ? (
        <Pressable accessibilityRole="button" onPress={props.retry} style={{ paddingVertical: 9 }}>
          <Text style={{ color: theme.colors.accent }}>{tMobile(language, 'common.action.retry')}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}
