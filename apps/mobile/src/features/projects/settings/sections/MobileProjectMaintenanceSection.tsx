import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system';
import { useState } from 'react';
import { Alert, StyleSheet, View } from 'react-native';
import { mobileToast } from '../../../../components/toast';
import { tMobile, type MobileLanguage } from '../../../../i18n';
import { shareFileSafely } from '../../../media/safeSharing';
import {
  SettingsActionRow,
  SettingsInfoRow,
  SettingsSection,
  SettingsSwitchRow,
} from '../../../settings/components/SettingsPrimitives';
import type { MobileProjectSummary } from '../../projectClient';
import type { MobileProjectSettingsAccess } from '../mobile-project-settings-access';

export function MobileProjectMaintenanceSection(props: {
  language: MobileLanguage;
  project: MobileProjectSummary;
  supportsV2: boolean;
  access: MobileProjectSettingsAccess;
  onRebuildIndex?: () => Promise<{ indexedCount: number; updatedCount: number; removedCount: number }>;
  onExportBundle: () => Promise<{ bundle: Record<string, unknown> }>;
  onImportBundle: (bundle: Record<string, unknown>) => Promise<void>;
  onExportScenarioPack?: () => Promise<{ bundle: Record<string, unknown> }>;
  onArchiveProject: (archived: boolean) => Promise<void>;
  onDeleteProject: (removeMetadataDir: boolean) => Promise<void>;
  onClose: () => void;
}) {
  const { language, project, access } = props;
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [removeMetadata, setRemoveMetadata] = useState(false);

  const shareJson = async (prefix: string, bundle: unknown) => {
    if (!FileSystem.cacheDirectory) throw new Error('Cache directory unavailable');
    const slug = project.name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48) || 'project';
    const uri = `${FileSystem.cacheDirectory}${slug}-${prefix}-${Date.now()}.json`;
    await FileSystem.writeAsStringAsync(uri, JSON.stringify(bundle, null, 2), {
      encoding: FileSystem.EncodingType.UTF8,
    });
    await shareFileSafely(uri, { mimeType: 'application/json', dialogTitle: `${slug}-${prefix}.json` });
  };

  const handleRebuildIndex = async () => {
    if (!props.onRebuildIndex || busyAction) return;
    setBusyAction('rebuild');
    try {
      const res = await props.onRebuildIndex();
      mobileToast.success(tMobile(language, 'mobile.projects.indexRebuiltToast', { count: res.indexedCount }));
    } catch (err) {
      Alert.alert(tMobile(language, 'mobile.projects.rebuildIndex'), err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleExportBundle = async () => {
    if (busyAction) return;
    setBusyAction('export');
    try {
      const res = await props.onExportBundle();
      await shareJson('config', res.bundle);
    } catch (err) {
      Alert.alert(tMobile(language, 'mobile.projects.exportBundle'), err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleExportPack = async () => {
    if (!props.onExportScenarioPack || busyAction) return;
    setBusyAction('exportPack');
    try {
      const res = await props.onExportScenarioPack();
      await shareJson('pack', res.bundle);
    } catch (err) {
      Alert.alert(
        tMobile(language, 'mobile.projects.exportScenarioPack'),
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleImportBundle = async () => {
    if (busyAction) return;
    setBusyAction('import');
    try {
      const picked = await DocumentPicker.getDocumentAsync({
        type: ['application/json', '*/*'],
        copyToCacheDirectory: true,
      });
      if (picked.canceled || !picked.assets?.[0]?.uri) return;
      const raw = await FileSystem.readAsStringAsync(picked.assets[0].uri, { encoding: FileSystem.EncodingType.UTF8 });
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      await props.onImportBundle(parsed);
      mobileToast.success(tMobile(language, 'mobile.projects.importBundleDone'));
    } catch (err) {
      Alert.alert(tMobile(language, 'mobile.projects.importBundle'), err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleArchive = () => {
    if (busyAction) return;
    setBusyAction('archive');
    void props
      .onArchiveProject(!project.archived)
      .then(() => {
        mobileToast.success(tMobile(language, 'mobile.projects.saved'));
        props.onClose();
      })
      .catch((err) =>
        Alert.alert(
          tMobile(language, 'mobile.projects.settingsTitle'),
          err instanceof Error ? err.message : String(err),
        ),
      )
      .finally(() => setBusyAction(null));
  };

  const handleDeleteConfirm = () => {
    const buttons: Array<{ text: string; style?: 'cancel' | 'destructive' | 'default'; onPress?: () => void }> = [
      { text: tMobile(language, 'mobile.projects.cancel'), style: 'cancel' },
    ];
    if (access.canArchive && !project.archived) {
      buttons.push({
        text: tMobile(language, 'mobile.projects.archiveInstead'),
        onPress: () => handleArchive(),
      });
    }
    buttons.push({
      text: tMobile(language, 'mobile.projects.deleteProjectConfirm'),
      style: 'destructive',
      onPress: () => {
        setBusyAction('delete');
        void props
          .onDeleteProject(removeMetadata)
          .then(() => props.onClose())
          .catch((err) =>
            Alert.alert(
              tMobile(language, 'mobile.projects.deleteProjectTitle'),
              err instanceof Error ? err.message : String(err),
            ),
          )
          .finally(() => setBusyAction(null));
      },
    });
    Alert.alert(
      tMobile(language, 'mobile.projects.deleteProjectTitle'),
      `${tMobile(language, 'mobile.projects.deleteProjectDesc', { name: project.name })}\n\n${tMobile(language, 'mobile.projects.deleteProjectHintArchive')}`,
      buttons,
    );
  };

  return (
    <View style={styles.root}>
      <SettingsSection
        title={tMobile(language, 'mobile.projects.settingsSearchIndexSection')}
        footer={tMobile(language, 'mobile.projects.settingsFileHistoryDesc')}
      >
        {props.supportsV2 && props.onRebuildIndex && access.canRebuildIndex ? (
          <SettingsActionRow
            icon="refresh"
            title={tMobile(language, 'mobile.projects.rebuildIndex')}
            value={busyAction === 'rebuild' ? tMobile(language, 'mobile.projects.saving') : undefined}
            disabled={Boolean(busyAction)}
            onPress={() => void handleRebuildIndex()}
          />
        ) : null}
        <SettingsInfoRow
          icon="clock"
          label={tMobile(language, 'mobile.projects.settingsFileHistoryTitle')}
          value={tMobile(language, 'mobile.projects.settingsAutomaticLabel')}
        />
      </SettingsSection>

      {access.canExportImport ? (
        <SettingsSection title={tMobile(language, 'mobile.projects.settingsPortabilitySection')}>
          <SettingsActionRow
            icon="share"
            title={tMobile(language, 'mobile.projects.exportBundle')}
            disabled={Boolean(busyAction)}
            onPress={() => void handleExportBundle()}
          />
          <SettingsActionRow
            icon="download"
            title={tMobile(language, 'mobile.projects.importBundle')}
            disabled={Boolean(busyAction)}
            onPress={() => void handleImportBundle()}
          />
          {props.onExportScenarioPack ? (
            <SettingsActionRow
              icon="layers"
              title={tMobile(language, 'mobile.projects.exportScenarioPack')}
              disabled={Boolean(busyAction)}
              onPress={() => void handleExportPack()}
            />
          ) : null}
        </SettingsSection>
      ) : null}

      {access.canArchive || access.canDelete ? (
        <SettingsSection title={tMobile(language, 'mobile.projects.settingsDangerZone')}>
          {access.canArchive ? (
            <SettingsActionRow
              icon="archive"
              title={tMobile(
                language,
                project.archived ? 'mobile.projects.unarchiveProject' : 'mobile.projects.archiveProject',
              )}
              disabled={Boolean(busyAction)}
              onPress={handleArchive}
            />
          ) : null}
          {access.canDelete ? (
            <>
              <SettingsSwitchRow
                title={tMobile(language, 'mobile.projects.removeMetadataDirToggle')}
                value={removeMetadata}
                disabled={Boolean(busyAction)}
                onValueChange={setRemoveMetadata}
              />
              <SettingsActionRow
                icon="trash"
                title={tMobile(language, 'mobile.projects.deleteProjectTitle')}
                tone="danger"
                disabled={Boolean(busyAction)}
                onPress={handleDeleteConfirm}
                testID="projectSettings.deleteProject"
              />
            </>
          ) : null}
        </SettingsSection>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { gap: 18 },
});
