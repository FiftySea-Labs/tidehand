import { useState } from 'react';
import { Alert, Pressable, StyleSheet, Text, View } from 'react-native';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { Reicon } from '../../components/Reicon';
import { MobileDeviceOAuthSheet } from './MobileDeviceOAuthSheet';
import type { MobileModelReadinessSummary } from './onboardingTypes';

/**
 * Calm hairline readiness strip shown when the paired Mac host has zero models connected.
 * Mirrors Desktop D4=B: offers both zero-account free start and connecting own subscription on Mac.
 */
export function HostModelReadinessStrip(props: {
  readiness: MobileModelReadinessSummary | null;
  language: MobileLanguage;
  ownerAccess: boolean;
  hostName?: string;
  onStartFree: () => Promise<void>;
  onOpenMacSettings: () => Promise<void>;
  onModelConnected?: () => void;
  onNotice?: (message: string) => void;
}) {
  const { theme } = useMobileTheme();
  const [busy, setBusy] = useState<'free' | 'mac' | null>(null);
  const [deviceOAuthOpen, setDeviceOAuthOpen] = useState(false);

  const showStrip = Boolean(props.readiness && props.readiness.readyCount === 0);
  const hostLabel = props.hostName || props.readiness?.hostName || 'Mac';

  function confirmStartFree() {
    if (busy || !props.ownerAccess) return;
    Alert.alert(
      tMobile(props.language, 'mobile.onboarding.freeConfirmTitle'),
      tMobile(props.language, 'mobile.onboarding.freeConfirmBody'),
      [
        { text: tMobile(props.language, 'common.action.cancel'), style: 'cancel' },
        {
          text: tMobile(props.language, 'mobile.onboarding.startFreeBtn'),
          onPress: () => {
            setBusy('free');
            void props
              .onStartFree()
              .then(() => props.onNotice?.(tMobile(props.language, 'mobile.onboarding.freeEnabledNotice')))
              .catch(() => {})
              .finally(() => setBusy(null));
          },
        },
      ],
    );
  }

  function handleOpenMac() {
    if (busy || !props.ownerAccess) return;
    setBusy('mac');
    void props
      .onOpenMacSettings()
      .then(() => props.onNotice?.(tMobile(props.language, 'mobile.onboarding.openedMacNotice')))
      .catch(() => {})
      .finally(() => setBusy(null));
  }

  return (
    <>
      {showStrip ? (
        <View
          style={[
            styles.container,
            {
              backgroundColor: theme.colors.quiet,
              borderColor: theme.colors.border,
            },
          ]}
          testID="onboarding.noModelStrip"
        >
          <View style={styles.headerRow}>
            <Reicon name="sparkles" color={theme.colors.accent} size={15} boxSize={18} />
            <Text style={[styles.title, { color: theme.colors.text }]} numberOfLines={1}>
              {tMobile(props.language, 'mobile.onboarding.noModelTitle', { host: hostLabel })}
            </Text>
          </View>
          <Text style={[styles.subtitle, { color: theme.colors.textSecondary }]}>
            {tMobile(props.language, 'mobile.onboarding.noModelSubtitle')}
          </Text>
          {props.ownerAccess ? (
            <View style={styles.actionsRow}>
              <Pressable
                disabled={busy !== null}
                onPress={confirmStartFree}
                style={[
                  styles.btn,
                  {
                    backgroundColor: theme.colors.action,
                    opacity: busy ? 0.6 : 1,
                  },
                ]}
              >
                <Text style={[styles.primaryBtnText, { color: theme.colors.onAction }]}>
                  {tMobile(props.language, 'mobile.onboarding.startFreeBtn')}
                </Text>
              </Pressable>
              <Pressable
                disabled={busy !== null}
                onPress={() => setDeviceOAuthOpen(true)}
                style={[
                  styles.btn,
                  {
                    backgroundColor: theme.colors.surface,
                    borderColor: theme.colors.border,
                    borderWidth: StyleSheet.hairlineWidth,
                    opacity: busy ? 0.6 : 1,
                  },
                ]}
              >
                <Text style={[styles.secondaryBtnText, { color: theme.colors.text }]}>
                  {tMobile(props.language, 'mobile.onboarding.connectPlanBtn')}
                </Text>
              </Pressable>
              <Pressable
                disabled={busy !== null}
                onPress={handleOpenMac}
                style={[
                  styles.btn,
                  {
                    backgroundColor: theme.colors.surface,
                    borderColor: theme.colors.border,
                    borderWidth: StyleSheet.hairlineWidth,
                    opacity: busy ? 0.6 : 1,
                  },
                ]}
              >
                <Text style={[styles.secondaryBtnText, { color: theme.colors.text }]}>
                  {tMobile(props.language, 'mobile.onboarding.openMacSettingsBtn')}
                </Text>
              </Pressable>
            </View>
          ) : null}
        </View>
      ) : null}
      {/* Always keep MobileDeviceOAuthSheet mounted outside the readiness gate so iOS Modal exit animations finish cleanly. */}
      <MobileDeviceOAuthSheet
        visible={deviceOAuthOpen}
        language={props.language}
        hostLabel={hostLabel}
        onClose={() => setDeviceOAuthOpen(false)}
        onConnected={(providerName) => {
          props.onModelConnected?.();
          props.onNotice?.(
            tMobile(props.language, 'mobile.onboarding.deviceOAuthConnected', {
              host: hostLabel,
              provider: providerName,
            }),
          );
        }}
      />
    </>
  );
}

const styles = StyleSheet.create({
  container: {
    marginHorizontal: 16,
    marginBottom: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderRadius: 14,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
    gap: 6,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  title: {
    fontSize: 13.5,
    fontWeight: '600',
    flex: 1,
  },
  subtitle: {
    fontSize: 12.5,
    lineHeight: 18,
  },
  actionsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginTop: 4,
  },
  btn: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 999,
  },
  primaryBtnText: {
    fontSize: 12.5,
    fontWeight: '600',
  },
  secondaryBtnText: {
    fontSize: 12.5,
    fontWeight: '500',
  },
});
