import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useRemoteActions } from '../../context/RemoteAppContext';
import type { MobileFlowSummary } from '../../features/flows/flowStore';
import { formatRemoteErrorMessage } from '../../features/security/aclPermissions';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { Reicon } from '../Reicon';

/**
 * Calm L2 banner displayed at the top of an archived Flow detail screen so
 * owners can restore the Flow directly without leaving the detail view.
 */
export function FlowArchivedBanner(props: {
  flow: MobileFlowSummary;
  language: MobileLanguage;
  canRestore: boolean;
  onRestored: () => void;
  onError: (message: string) => void;
}) {
  const { theme } = useMobileTheme();
  const { restoreFlow } = useRemoteActions();
  const [restoring, setRestoring] = useState(false);

  async function handleRestore() {
    if (restoring) return;
    setRestoring(true);
    try {
      await restoreFlow(props.flow.id, props.flow.version);
      props.onRestored();
    } catch (err) {
      props.onError(formatRemoteErrorMessage(err, props.language));
    } finally {
      setRestoring(false);
    }
  }

  return (
    <View
      testID="flow.archivedBanner"
      style={[
        styles.banner,
        {
          backgroundColor: theme.colors.surfaceL2,
          borderColor: theme.colors.border,
        },
      ]}
    >
      <Reicon name="archive" color={theme.colors.muted} size={15} boxSize={18} />
      <Text style={{ color: theme.colors.textSecondary, fontSize: 13, fontWeight: '500', flex: 1 }} numberOfLines={2}>
        {tMobile(props.language, 'mobile.flows.archivedBannerTitle')}
      </Text>
      {props.canRestore ? (
        <Pressable
          testID="flow.restoreBannerBtn"
          disabled={restoring}
          onPress={() => void handleRestore()}
          style={[
            styles.btn,
            {
              backgroundColor: theme.colors.ctaNeutral,
              opacity: restoring ? 0.55 : 1,
            },
          ]}
        >
          <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 12.5, fontWeight: '600' }}>
            {restoring ? '…' : tMobile(props.language, 'mobile.flows.restoreFlow')}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  banner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginHorizontal: 16,
    marginTop: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  btn: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
  },
});
