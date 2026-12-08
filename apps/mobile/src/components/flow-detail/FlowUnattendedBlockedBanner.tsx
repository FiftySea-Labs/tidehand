import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { MobileUnattendedBlockedInfo } from '../../features/flows/flowPrivilegeHelpers';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { Reicon } from '../Reicon';

/**
 * Calm L2 inline recovery banner displayed when an unattended Flow run stopped
 * because a tool required approval. Lets an authorized Owner elevate to Trusted
 * and immediately rerun in one flow.
 */
export function FlowUnattendedBlockedBanner(props: {
  language: MobileLanguage;
  info: MobileUnattendedBlockedInfo;
  canTrustAndRerun: boolean;
  busy: boolean;
  onTrustAndRerun: () => void;
}) {
  const { theme } = useMobileTheme();
  return (
    <View style={[styles.card, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}>
      <View style={styles.row}>
        <View style={styles.iconWrap}>
          <Reicon name="shieldAlert" color={theme.colors.warningFg} size={17} boxSize={20} />
        </View>
        <View style={styles.body}>
          <Text style={[styles.message, { color: theme.colors.text }]}>
            {props.info.domain
              ? tMobile(props.language, 'mobile.flows.unattendedBlockedNoticeWithDomain', {
                  tool: props.info.toolName,
                  domain: props.info.domain,
                })
              : tMobile(props.language, 'mobile.flows.unattendedBlockedNotice', {
                  tool: props.info.toolName,
                })}
          </Text>
          {props.canTrustAndRerun && props.info.canUpgradeToTrusted !== false ? (
            <Pressable
              disabled={props.busy}
              onPress={props.onTrustAndRerun}
              testID="flowRun.trustAndRerunButton"
              style={[
                styles.cta,
                {
                  backgroundColor: theme.colors.ctaNeutral,
                  borderColor: theme.colors.ctaNeutral,
                  opacity: props.busy ? 0.55 : 1,
                },
              ]}
            >
              <Text style={[styles.ctaText, { color: theme.colors.onCtaNeutral }]}>
                {tMobile(props.language, 'mobile.flows.enableTrustedAndRerun')}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
    paddingHorizontal: 14,
    paddingVertical: 12,
    gap: 10,
  },
  row: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
  iconWrap: { paddingTop: 2 },
  body: { flex: 1, gap: 8 },
  message: { fontSize: 13.5, fontWeight: '500', lineHeight: 19 },
  cta: {
    alignSelf: 'flex-start',
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 999,
    paddingHorizontal: 14,
    paddingVertical: 7,
  },
  ctaText: { fontSize: 12.5, fontWeight: '600' },
});
