import { useEffect, useState } from 'react';
import { AppState, Linking, Platform, StyleSheet, Text, View } from 'react-native';
import type { QuietHoursConfig } from '@tidehand/remote-protocol';
import {
  getLiveActivitySupportInfo,
  openLiveActivityPromotionSettings,
  type LiveActivitySupportInfo,
} from '../../../../modules/tidehand-live-activity';
import { useRemoteActions } from '../../../context/RemoteAppContext';
import { tMobile, translateMobile } from '../../../i18n';
import { useHostSessionStore } from '../../../stores/remoteStores';
import { useMobileTheme } from '../../../theme/ThemeProvider';
import { setLiveActivityEnabled, useLiveActivityEnabled } from '../../notifications/liveActivityController';
import { isOwnerAcl } from '../../security/aclPermissions';
import {
  SettingsActionRow,
  SettingsInfoRow,
  SettingsSection,
  SettingsSegmentedControl,
  SettingsSwitchRow,
} from '../components/SettingsPrimitives';
import { type MobilePushLevel, useSettingsRemoteDataStore, useSyncHostSettingsRemoteData } from '../settingsDataStore';

/**
 * Push notification registration status, host push rules, proactive quiet hours,
 * test push verification, and Android non-GMS background keepalive controls.
 */
export function NotificationsSectionContent() {
  const { theme } = useMobileTheme();
  const language = useHostSessionStore((s) => s.language);
  const effectiveAcl = useHostSessionStore((s) => s.effectiveAcl);
  const hostCapabilities = useHostSessionStore((s) => s.hostCapabilities);
  const pushStatus = useHostSessionStore((s) => s.pushStatus);
  const gmsAvailable = useHostSessionStore((s) => s.gmsAvailable);
  const nonGmsKeepaliveMode = useHostSessionStore((s) => s.nonGmsKeepaliveMode);
  const connectionState = useHostSessionStore((s) => s.connectionState);
  const { setNonGmsKeepaliveMode, setPushNotificationLevel, setQuietHours, sendTestPush } = useRemoteActions();

  useSyncHostSettingsRemoteData();

  const pushLevel = useSettingsRemoteDataStore((s) => s.pushLevel);
  const setPushLevelStore = useSettingsRemoteDataStore((s) => s.setPushLevel);
  const quietHours = useSettingsRemoteDataStore((s) => s.quietHours);
  const setQuietHoursStore = useSettingsRemoteDataStore((s) => s.setQuietHours);

  const [pushTestBusy, setPushTestBusy] = useState(false);
  const [pushFeedback, setPushFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const liveActivityEnabled = useLiveActivityEnabled();
  const [liveActivitySupport, setLiveActivitySupport] = useState<LiveActivitySupportInfo>(() =>
    getLiveActivitySupportInfo(),
  );

  useEffect(() => {
    const refreshSupport = () => setLiveActivitySupport(getLiveActivitySupportInfo());
    refreshSupport();
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') refreshSupport();
    });
    return () => sub.remove();
  }, []);

  const isOnline = connectionState.kind === 'online';
  const ownerAccess = isOwnerAcl(effectiveAcl);
  const isNonGmsAndroid = Platform.OS === 'android' && !gmsAvailable;

  async function handleSelectPushLevel(next: MobilePushLevel) {
    const prev = pushLevel;
    setPushLevelStore(next);
    setPushFeedback(null);
    try {
      await setPushNotificationLevel(next);
    } catch {
      setPushLevelStore(prev);
      setPushFeedback({ ok: false, text: tMobile(language, 'mobile.settings.requestFailedPleaseTryAgain') });
    }
  }

  async function handleToggleQuietHours(nextEnabled: boolean) {
    const prev = quietHours;
    const optimistic: QuietHoursConfig = {
      enabled: nextEnabled,
      start: quietHours?.start ?? '22:30',
      end: quietHours?.end ?? '08:00',
      timeZone: quietHours?.timeZone,
      allowUrgent: quietHours?.allowUrgent ?? true,
    };
    setQuietHoursStore(optimistic);
    setPushFeedback(null);
    try {
      const saved = await setQuietHours({ enabled: nextEnabled });
      if (saved) setQuietHoursStore(saved);
    } catch {
      setQuietHoursStore(prev);
      setPushFeedback({ ok: false, text: tMobile(language, 'mobile.settings.requestFailedPleaseTryAgain') });
    }
  }

  async function handleSendTestPush() {
    setPushTestBusy(true);
    setPushFeedback(null);
    try {
      const res = await sendTestPush();
      if (res.forwarded > 0) {
        setPushFeedback({
          ok: true,
          text: tMobile(language, 'mobile.settings.testPushForwardedWatchFor'),
        });
      } else {
        const reason = res.results[0]?.error || res.results[0]?.outcome || 'unforwarded';
        setPushFeedback({
          ok: false,
          text: tMobile(language, 'mobile.settings.gatewayDidNotForwardPush', { reason }),
        });
      }
    } catch (err) {
      setPushFeedback({
        ok: false,
        text: err instanceof Error ? err.message : tMobile(language, 'mobile.settings.testPushFailed'),
      });
    } finally {
      setPushTestBusy(false);
    }
  }

  const pushChannelStatusText = pushStatus?.registered
    ? translateMobile(language, 'pushRegistered')
    : isNonGmsAndroid
      ? tMobile(language, 'mobile.settings.noGmsDetectedUsingEncrypted')
      : translateMobile(language, 'pushUnavailable');

  return (
    <View style={styles.stack}>
      <SettingsSection title={tMobile(language, 'mobile.settings.sectionPushChannel')}>
        <SettingsInfoRow
          icon="shieldCheck"
          label={translateMobile(language, 'pushSectionTitle')}
          value={pushChannelStatusText}
          valueTone={pushStatus?.registered ? 'success' : 'muted'}
        />
        {!pushStatus?.registered && !isNonGmsAndroid ? (
          <SettingsActionRow
            title={tMobile(language, 'mobile.settings.openSystemSettings')}
            tone="accent"
            onPress={() => {
              void Linking.openSettings().catch(() => {});
            }}
          />
        ) : null}
      </SettingsSection>

      <SettingsSection
        title={tMobile(language, 'mobile.settings.sectionLiveActivity')}
        footer={tMobile(language, 'mobile.settings.liveActivityFooter')}
      >
        <SettingsSwitchRow
          title={tMobile(language, 'mobile.settings.liveActivityToggle')}
          subtitle={tMobile(language, 'mobile.settings.liveActivitySubtitle')}
          value={liveActivityEnabled}
          onValueChange={setLiveActivityEnabled}
        />
        {Platform.OS === 'android' &&
        liveActivityEnabled &&
        liveActivitySupport.promotedSupported &&
        !liveActivitySupport.promotedEnabled ? (
          <SettingsActionRow
            title={tMobile(language, 'mobile.settings.liveActivityOpenAndroidPromotion')}
            tone="accent"
            onPress={() => {
              openLiveActivityPromotionSettings();
            }}
          />
        ) : null}
      </SettingsSection>

      {ownerAccess ? (
        <SettingsSection
          title={tMobile(language, 'mobile.settings.sectionPushRules')}
          footer={
            isOnline
              ? tMobile(language, 'mobile.settings.defaultAlertsOnlyOnApprovals')
              : tMobile(language, 'mobile.settings.hostOfflineReadonlyHint')
          }
          messages={[
            pushFeedback
              ? {
                  text: pushFeedback.text,
                  tone: pushFeedback.ok ? 'success' : 'danger',
                }
              : null,
          ]}
        >
          <View style={styles.blockPad}>
            <Text style={[styles.subLabel, { color: theme.colors.muted }]}>
              {tMobile(language, 'mobile.settings.pushNotificationLevel')}
            </Text>
            <SettingsSegmentedControl<MobilePushLevel>
              value={pushLevel}
              disabled={!isOnline}
              options={[
                { value: 'needs_me', label: tMobile(language, 'mobile.settings.needsMe') },
                { value: 'all', label: tMobile(language, 'mobile.inbox.all') },
                { value: 'off', label: tMobile(language, 'common.state.off') },
              ]}
              onChange={(next) => {
                void handleSelectPushLevel(next);
              }}
            />
          </View>

          {hostCapabilities.has('proactive-v1') && quietHours ? (
            <SettingsSwitchRow
              title={tMobile(language, 'mobile.bots.proactiveQuietHours')}
              subtitle={`${quietHours.start}–${quietHours.end}`}
              value={quietHours.enabled}
              disabled={!isOnline}
              onValueChange={(next) => {
                void handleToggleQuietHours(next);
              }}
            />
          ) : null}

          <SettingsActionRow
            title={
              pushTestBusy
                ? tMobile(language, 'mobile.settings.sending')
                : tMobile(language, 'mobile.settings.testPush')
            }
            tone="accent"
            disabled={!isOnline || pushTestBusy}
            onPress={() => {
              void handleSendTestPush();
            }}
          />
        </SettingsSection>
      ) : null}

      {Platform.OS === 'android' ? (
        <SettingsSection title={tMobile(language, 'mobile.settings.androidBackgroundKeepalive')}>
          <View style={styles.blockPad}>
            <SettingsSegmentedControl<'auto' | 'always' | 'off'>
              value={nonGmsKeepaliveMode}
              options={[
                { value: 'auto', label: tMobile(language, 'mobile.settings.autoNoGms') },
                { value: 'always', label: tMobile(language, 'mobile.settings.alwaysOn') },
                { value: 'off', label: tMobile(language, 'common.state.off') },
              ]}
              onChange={setNonGmsKeepaliveMode}
            />
          </View>
        </SettingsSection>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  stack: { gap: 20 },
  blockPad: {
    paddingHorizontal: 16,
    paddingVertical: 14,
    gap: 10,
  },
  subLabel: { fontSize: 12, fontWeight: '600' },
});
