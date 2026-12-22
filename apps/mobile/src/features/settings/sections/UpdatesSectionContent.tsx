import { StyleSheet, View } from 'react-native';
import { useRouter } from 'expo-router';
import { HOST_UPDATE_CAPABILITY } from '@tidehand/remote-protocol';
import { useMobileUpdates } from '../../../context/MobileUpdateContext';
import { tMobile, translateMobile } from '../../../i18n';
import { useHostSessionStore } from '../../../stores/remoteStores';
import { formatMobileClientBuild, formatRemoteHostBuild } from '../../diagnostics/buildInfo';
import { canManageHostUpdatesOnHost } from '../../security/aclPermissions';
import { isHostUpdateRestarting, useHostUpdateStore } from '../../updates/hostUpdateStore';
import {
  formatApkInstallStageLabel,
  resolveUpdatesInlineMessage,
  showApplyUpdateFeedbackToast,
  showManualUpdateCheckToast,
} from '../../updates/updateToastFeedback';
import {
  SettingsActionRow,
  SettingsInfoRow,
  SettingsSection,
  SettingsSwitchRow,
} from '../components/SettingsPrimitives';

/**
 * Software version, OTA bundle status, manual update check/apply, and auto-OTA preference.
 */
export function UpdatesSectionContent() {
  const router = useRouter();
  const language = useHostSessionStore((s) => s.language);
  const activeHost = useHostSessionStore((s) => s.activeHost);
  const hostSummary = useHostSessionStore((s) => s.hostSummary);
  const effectiveAcl = useHostSessionStore((s) => s.effectiveAcl);
  const hostCapabilities = useHostSessionStore((s) => s.hostCapabilities);
  const hostUpdateEntry = useHostUpdateStore((s) => (activeHost?.hostId ? s.byHost[activeHost.hostId] : undefined));
  const canManageHostUpdate =
    Boolean(activeHost?.hostId) &&
    canManageHostUpdatesOnHost(effectiveAcl) &&
    hostCapabilities.has(HOST_UPDATE_CAPABILITY);
  const {
    snapshot: updateSnapshot,
    checkNow: checkMobileUpdates,
    applyUpdate: applyMobileUpdate,
    setPreferences: setMobileUpdatePrefs,
  } = useMobileUpdates();

  const clientBuildLabel = formatMobileClientBuild({
    appVersion: updateSnapshot.appVersion,
    buildNumber: updateSnapshot.buildNumber,
    gitCommit: updateSnapshot.gitCommit,
  });
  const otaTagLabel =
    updateSnapshot.currentUpdateId && !updateSnapshot.isEmbeddedLaunch
      ? `${translateMobile(language, 'updateOtaPatch')} ${updateSnapshot.currentUpdateId.slice(0, 8)}`
      : translateMobile(language, 'updateOtaEmbedded');
  const remoteHostBuildLabel = formatRemoteHostBuild(hostSummary);
  const hostAvailableVersion =
    hostUpdateEntry?.state?.downloadedRelease?.version ?? hostUpdateEntry?.state?.availableRelease?.version;
  const hostUpdateBadge = isHostUpdateRestarting(hostUpdateEntry)
    ? tMobile(language, 'mobile.settings.hostUpdateStatusRestartingBadge')
    : hostAvailableVersion
      ? tMobile(language, 'mobile.settings.hostUpdateManageHint', { version: hostAvailableVersion })
      : undefined;
  const inlineStatusMessage = resolveUpdatesInlineMessage(language, updateSnapshot);

  return (
    <View style={styles.stack}>
      <SettingsSection title={tMobile(language, 'mobile.settings.sectionAppInfo')}>
        <SettingsInfoRow
          label={tMobile(language, 'mobile.settings.clientVersionLabel')}
          value={clientBuildLabel}
          valueTone="text"
        />
        <SettingsInfoRow label={tMobile(language, 'mobile.settings.otaChannelLabel')} value={otaTagLabel} />
        {remoteHostBuildLabel ? (
          canManageHostUpdate ? (
            <SettingsActionRow
              title={tMobile(language, 'mobile.settings.connectedHostVersionLabel')}
              value={hostUpdateBadge ? `${remoteHostBuildLabel} · ${hostUpdateBadge}` : remoteHostBuildLabel}
              tone={hostUpdateBadge ? 'accent' : 'default'}
              onPress={() => router.push('/settings/host')}
              testID="settings.updates.hostVersionAction"
            />
          ) : (
            <SettingsInfoRow
              label={tMobile(language, 'mobile.settings.connectedHostVersionLabel')}
              value={remoteHostBuildLabel}
            />
          )
        ) : null}
      </SettingsSection>

      <SettingsSection
        title={translateMobile(language, 'updateSectionTitle')}
        footer={tMobile(language, 'mobile.settings.updatesFooter')}
        messages={[inlineStatusMessage]}
      >
        {updateSnapshot.pendingUpdate ? (
          <SettingsActionRow
            icon="download"
            title={
              (updateSnapshot.installingApk ? formatApkInstallStageLabel(language, updateSnapshot) : null) ??
              (updateSnapshot.pendingUpdate.kind === 'ota_ready'
                ? translateMobile(language, 'updateRestartNow')
                : `${translateMobile(language, 'updateNowAction')} (v${updateSnapshot.pendingUpdate.version})`)
            }
            tone="accent"
            disabled={updateSnapshot.installingApk}
            onPress={() => {
              void applyMobileUpdate()
                .then((result) => {
                  showApplyUpdateFeedbackToast(language, result);
                })
                .catch(() => {});
            }}
          />
        ) : (
          <SettingsActionRow
            icon="refresh"
            title={
              updateSnapshot.checking
                ? translateMobile(language, 'updateChecking')
                : translateMobile(language, 'updateCheckNow')
            }
            tone="accent"
            disabled={updateSnapshot.checking}
            onPress={() => {
              void checkMobileUpdates()
                .then((next) => {
                  showManualUpdateCheckToast(language, next);
                })
                .catch(() => {});
            }}
          />
        )}

        <SettingsSwitchRow
          title={translateMobile(language, 'updateAutoOtaLabel')}
          value={updateSnapshot.preferences.autoOtaEnabled}
          onValueChange={(next) => {
            void setMobileUpdatePrefs({ autoOtaEnabled: next });
          }}
        />
      </SettingsSection>
    </View>
  );
}

const styles = StyleSheet.create({
  stack: { gap: 20 },
});
