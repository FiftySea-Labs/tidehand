import * as LocalAuthentication from 'expo-local-authentication';
import { useEffect, useState, type ReactNode } from 'react';
import { Alert, StyleSheet, View } from 'react-native';
import { mobileToast } from '../../../../components/toast';
import { tMobile, type MobileLanguage } from '../../../../i18n';
import { SettingsInfoRow, SettingsSection, SettingsSwitchRow } from '../../../settings/components/SettingsPrimitives';
import type { MobileProjectDetail } from '../../projectClient';
import type { MobileProjectUpdateParams } from '../../projectGovernanceClient';
import { captureMobileProjectUnlock, lockMobileProjectNow } from '../../useProjectSecondaryLock';
import type { MobileProjectSettingsAccess } from '../mobile-project-settings-access';

export function MobileProjectAccessSection(props: {
  language: MobileLanguage;
  detail: MobileProjectDetail;
  access: MobileProjectSettingsAccess;
  sharingSlot?: ReactNode;
  onUpdateProject: (patch: Omit<MobileProjectUpdateParams, 'projectId' | 'expectedVersion'>) => Promise<void>;
}) {
  const { language, detail, access } = props;
  const project = detail.project;

  const [deviceAuthEnrolled, setDeviceAuthEnrolled] = useState<boolean | null>(null);
  const [busyField, setBusyField] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void LocalAuthentication.getEnrolledLevelAsync()
      .then((level) => {
        if (!cancelled) setDeviceAuthEnrolled(level !== LocalAuthentication.SecurityLevel.NONE);
      })
      .catch(() => {
        if (!cancelled) setDeviceAuthEnrolled(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const privacyIsolated = project.privacyIsolated === true || detail.manifest?.privacyIsolated === true;
  const allowCloudEmb =
    project.allowCloudEmbeddingsOnIsolated === true || detail.manifest?.allowCloudEmbeddingsOnIsolated === true;
  const secondaryLock = project.secondaryLock === true || detail.manifest?.secondaryLock === true;

  const togglePrivacy = async (next: boolean, revokeExistingShares = false) => {
    if (!access.canEditOwnerSecurity || busyField) return;
    setBusyField('privacy');
    try {
      await props.onUpdateProject({
        privacyIsolated: next,
        ...(revokeExistingShares ? { revokeExistingShares: true } : {}),
      });
      mobileToast.success(tMobile(language, 'mobile.projects.saved'));
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === 'PROJECT_PRIVACY_ISOLATED_HAS_ACTIVE_SHARES' && !revokeExistingShares) {
        Alert.alert(
          tMobile(language, 'mobile.projects.privacyIsolatedRevokeSharesTitle'),
          tMobile(language, 'mobile.projects.privacyIsolatedRevokeSharesDesc'),
          [
            { text: tMobile(language, 'mobile.projects.cancel'), style: 'cancel' },
            {
              text: tMobile(language, 'mobile.projects.privacyIsolatedRevokeSharesAction'),
              style: 'destructive',
              onPress: () => void togglePrivacy(true, true),
            },
          ],
        );
      } else {
        Alert.alert(
          tMobile(language, 'mobile.projects.settingsTabAccess'),
          err instanceof Error ? err.message : String(err),
        );
      }
    } finally {
      setBusyField(null);
    }
  };

  const toggleCloudEmbeddings = async (next: boolean) => {
    if (!access.canEditOwnerSecurity || busyField) return;
    setBusyField('cloudEmb');
    try {
      await props.onUpdateProject({ allowCloudEmbeddingsOnIsolated: next });
      mobileToast.success(tMobile(language, 'mobile.projects.saved'));
    } catch (err) {
      Alert.alert(
        tMobile(language, 'mobile.projects.settingsTabAccess'),
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      setBusyField(null);
    }
  };

  const toggleSecondaryLock = async (next: boolean) => {
    if (!access.canEditOwnerSecurity || busyField) return;
    if (next && deviceAuthEnrolled === false) return;
    setBusyField('lock');
    try {
      const markUnlocked = captureMobileProjectUnlock(project.id);
      await props.onUpdateProject({ secondaryLock: next });
      if (next) markUnlocked();
      else lockMobileProjectNow(project.id);
      mobileToast.success(tMobile(language, 'mobile.projects.saved'));
    } catch (err) {
      Alert.alert(
        tMobile(language, 'mobile.projects.settingsTabAccess'),
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      setBusyField(null);
    }
  };

  if (access.role === 'member_readonly' || access.role === 'offline') {
    const modeLabel =
      access.grantMode === 'collaborate'
        ? tMobile(language, 'mobile.projects.sharingCollaborate')
        : access.grantMode === 'view_only'
          ? tMobile(language, 'mobile.projects.sharingViewOnly')
          : tMobile(language, 'mobile.projects.settingsRoleReadOnly');
    return (
      <View style={styles.root}>
        <SettingsSection
          title={tMobile(language, 'mobile.projects.settingsMyAccessTitle')}
          footer={tMobile(language, 'mobile.projects.settingsReadOnlyMemberNote')}
        >
          <SettingsInfoRow
            icon="shieldCheck"
            label={tMobile(language, 'mobile.projects.settingsAccessRole')}
            value={modeLabel}
          />
          {detail.conversationMode ? (
            <SettingsInfoRow
              icon="messageSquare"
              label={tMobile(language, 'mobile.projects.sharingConvLabel')}
              value={tMobile(
                language,
                detail.conversationMode === 'shared'
                  ? 'mobile.projects.sharingConvShared'
                  : 'mobile.projects.sharingConvIsolated',
              )}
            />
          ) : null}
        </SettingsSection>
      </View>
    );
  }

  return (
    <View style={styles.root}>
      <SettingsSection
        title={tMobile(language, 'mobile.projects.settingsPrivacySection')}
        footer={
          access.canEditOwnerSecurity
            ? deviceAuthEnrolled === false && !secondaryLock
              ? tMobile(language, 'mobile.projects.secondaryLockNeedsDeviceAuth')
              : tMobile(language, 'mobile.projects.privacyIsolatedDesc')
            : tMobile(language, 'mobile.projects.settingsOwnerOnlyTag')
        }
      >
        <SettingsSwitchRow
          icon="shieldCheck"
          title={tMobile(language, 'mobile.projects.privacyIsolatedLabel')}
          value={privacyIsolated}
          disabled={!access.canEditOwnerSecurity || busyField !== null}
          onValueChange={(next) => void togglePrivacy(next)}
        />
        {privacyIsolated ? (
          <SettingsSwitchRow
            icon="sparkles"
            title={tMobile(language, 'mobile.projects.allowCloudEmbeddingsLabel')}
            subtitle={tMobile(language, 'mobile.projects.allowCloudEmbeddingsDesc')}
            value={allowCloudEmb}
            disabled={!access.canEditOwnerSecurity || busyField !== null}
            onValueChange={(next) => void toggleCloudEmbeddings(next)}
          />
        ) : null}
        <SettingsSwitchRow
          icon="lock"
          title={tMobile(language, 'mobile.projects.secondaryLockLabel')}
          subtitle={tMobile(language, 'mobile.projects.secondaryLockDesc')}
          value={secondaryLock}
          disabled={
            !access.canEditOwnerSecurity || busyField !== null || (!secondaryLock && deviceAuthEnrolled === false)
          }
          onValueChange={(next) => void toggleSecondaryLock(next)}
        />
      </SettingsSection>

      {access.canManageSharing && props.sharingSlot ? (
        <View style={styles.sharingWrap}>{props.sharingSlot}</View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { gap: 18 },
  sharingWrap: { gap: 8 },
});
