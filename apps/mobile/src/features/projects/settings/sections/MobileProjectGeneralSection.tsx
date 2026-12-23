import * as Clipboard from 'expo-clipboard';
import { useEffect, useState } from 'react';
import { Alert, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { Reicon } from '../../../../components/Reicon';
import { mobileToast } from '../../../../components/toast';
import { tMobile, type MobileLanguage } from '../../../../i18n';
import type { MobileTheme } from '../../../../theme/tokens';
import type { MobileBotSummary } from '../../../bots/botChatStore';
import {
  SettingsActionRow,
  SettingsInfoRow,
  SettingsNavRow,
  SettingsOptionList,
  SettingsSection,
} from '../../../settings/components/SettingsPrimitives';
import type { MobileProjectDetail } from '../../projectClient';
import type { MobileProjectUpdateParams } from '../../projectGovernanceClient';
import { MobileProjectIdentityBadge, resolveMobileProjectTone } from '../../MobileProjectPrimitives';
import type { MobileProjectSettingsAccess } from '../mobile-project-settings-access';

const INSTRUCTIONS_OPTIONS = [
  { value: 'PROJECT.md', label: 'PROJECT.md' },
  { value: 'AGENTS.md', label: 'AGENTS.md' },
  { value: 'CLAUDE.md', label: 'CLAUDE.md' },
] as const;

export function MobileProjectGeneralSection(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  detail: MobileProjectDetail;
  allBots: readonly MobileBotSummary[];
  access: MobileProjectSettingsAccess;
  onUpdateProject: (patch: Omit<MobileProjectUpdateParams, 'projectId' | 'expectedVersion'>) => Promise<void>;
  onOpenIdentityPicker: () => void;
  onOpenInboxDirPicker: () => void;
  onOpenProjectRules?: (relPath: string) => void;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const { theme, language, detail, access } = props;
  const c = theme.colors;
  const project = detail.project;

  const [nameDraft, setNameDraft] = useState(project.name);
  const [savingName, setSavingName] = useState(false);
  const [busyInstant, setBusyInstant] = useState(false);
  const [leadPickerOpen, setLeadPickerOpen] = useState(false);
  const [rulesPickerOpen, setRulesPickerOpen] = useState(false);

  useEffect(() => {
    setNameDraft(project.name);
  }, [project.name]);

  const activeBots = props.allBots.filter((b) => !b.archived);
  const leadBotName = activeBots.find((b) => b.id === project.leadBotId)?.name ?? project.leadBotId;
  const inboxDir = detail.manifest?.inboxDir ?? project.inboxDir ?? '';
  const instructionsFile = detail.manifest?.instructionsFile ?? detail.resolvedInstructionsFile ?? 'PROJECT.md';
  const nameDirty = access.canEditGeneral && nameDraft.trim().length > 0 && nameDraft.trim() !== project.name;

  useEffect(() => {
    props.onDirtyChange?.(nameDirty);
  }, [nameDirty, props.onDirtyChange]);

  const syncEnvParts: string[] = [];
  if (project.syncEnvFlags?.isGitRepo) syncEnvParts.push('Git');
  if (project.syncEnvFlags?.isCloudSynced === 'icloud') syncEnvParts.push('iCloud');
  else if (project.syncEnvFlags?.isCloudSynced === 'dropbox') syncEnvParts.push('Dropbox');
  else if (project.syncEnvFlags?.isCloudSynced === 'onedrive') syncEnvParts.push('OneDrive');
  if (project.syncEnvFlags?.isObsidianVault) syncEnvParts.push('Obsidian');

  const patchInstant = async (patch: Omit<MobileProjectUpdateParams, 'projectId' | 'expectedVersion'>) => {
    if (!access.canEditGeneral || busyInstant) return;
    setBusyInstant(true);
    try {
      await props.onUpdateProject(patch);
      mobileToast.success(tMobile(language, 'mobile.projects.saved'));
    } catch (err) {
      Alert.alert(tMobile(language, 'mobile.projects.settingsTitle'), err instanceof Error ? err.message : String(err));
    } finally {
      setBusyInstant(false);
    }
  };

  const handleSaveName = async () => {
    const clean = nameDraft.trim();
    if (!clean || !access.canEditGeneral || savingName) return;
    setSavingName(true);
    try {
      await props.onUpdateProject({ name: clean });
      mobileToast.success(tMobile(language, 'mobile.projects.saved'));
    } catch (err) {
      Alert.alert(tMobile(language, 'mobile.projects.settingsTitle'), err instanceof Error ? err.message : String(err));
    } finally {
      setSavingName(false);
    }
  };

  return (
    <View style={styles.root}>
      <SettingsSection>
        <View style={styles.heroRow}>
          <Pressable disabled={!access.canEditGeneral} onPress={props.onOpenIdentityPicker} style={styles.badgeTrigger}>
            <MobileProjectIdentityBadge
              theme={theme}
              projectId={project.id}
              icon={project.icon || 'folder'}
              color={resolveMobileProjectTone(project.color, project.id)}
              templateId={project.templateId}
              size="lg"
            />
            {access.canEditGeneral ? (
              <View style={[styles.editBadge, { backgroundColor: c.surfaceL3, borderColor: c.fieldBorder }]}>
                <Reicon name="edit" color={c.muted} size={10} boxSize={14} />
              </View>
            ) : null}
          </Pressable>
          <TextInput
            value={nameDraft}
            onChangeText={setNameDraft}
            editable={access.canEditGeneral}
            placeholder={tMobile(language, 'mobile.projects.projectName')}
            placeholderTextColor={c.muted}
            returnKeyType="done"
            onSubmitEditing={() => {
              if (nameDirty) void handleSaveName();
            }}
            style={[styles.nameInput, { color: c.text }]}
          />
          {nameDirty ? (
            <Pressable
              disabled={savingName}
              onPress={() => void handleSaveName()}
              style={[styles.saveChip, { backgroundColor: c.ctaNeutral, opacity: savingName ? 0.55 : 1 }]}
              testID="projectSettings.saveGeneral"
            >
              <Text style={[styles.saveChipText, { color: c.onCtaNeutral }]}>
                {tMobile(language, savingName ? 'mobile.projects.saving' : 'mobile.projects.save')}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </SettingsSection>

      <SettingsSection>
        <SettingsNavRow
          icon="bots"
          title={tMobile(language, 'mobile.projects.leadBotLabel')}
          value={leadBotName}
          chevron={access.canEditGeneral ? (leadPickerOpen ? 'down' : 'right') : 'none'}
          disabled={!access.canEditGeneral || busyInstant}
          onPress={() => setLeadPickerOpen((v) => !v)}
        />
        {leadPickerOpen && access.canEditGeneral ? (
          <SettingsOptionList
            options={activeBots.map((b) => ({ value: b.id, label: b.name }))}
            selectedValue={project.leadBotId}
            disabled={busyInstant}
            onSelect={(botId) => {
              setLeadPickerOpen(false);
              if (botId !== project.leadBotId) void patchInstant({ leadBotId: botId });
            }}
          />
        ) : null}

        <SettingsInfoRow
          icon="folder"
          label={tMobile(language, 'mobile.projects.settingsFolderLabel')}
          value={syncEnvParts.length > 0 ? `${detail.folderLabel} · ${syncEnvParts.join(' · ')}` : detail.folderLabel}
          onPress={() => {
            void Clipboard.setStringAsync(detail.folderLabel).then(() =>
              mobileToast.success(tMobile(language, 'common.action.copied')),
            );
          }}
        />

        <SettingsNavRow
          icon="inbox"
          title={tMobile(language, 'mobile.projects.inboxDirLabel')}
          value={inboxDir ? `/${inboxDir}` : tMobile(language, 'mobile.projects.backToRoot')}
          chevron={access.canEditGeneral ? 'right' : 'none'}
          disabled={!access.canEditGeneral || busyInstant}
          onPress={props.onOpenInboxDirPicker}
        />
      </SettingsSection>

      <SettingsSection
        title={tMobile(language, 'mobile.projects.settingsRulesSection')}
        footer={tMobile(language, 'mobile.projects.settingsInstructionsFileHint')}
      >
        <SettingsNavRow
          icon="fileText"
          title={tMobile(language, 'mobile.projects.settingsInstructionsFile')}
          value={instructionsFile}
          chevron={access.canEditGeneral ? (rulesPickerOpen ? 'down' : 'right') : 'none'}
          disabled={!access.canEditGeneral || busyInstant}
          onPress={() => setRulesPickerOpen((v) => !v)}
        />
        {rulesPickerOpen && access.canEditGeneral ? (
          <SettingsOptionList
            options={INSTRUCTIONS_OPTIONS}
            selectedValue={instructionsFile}
            disabled={busyInstant}
            onSelect={(nextFile) => {
              setRulesPickerOpen(false);
              if (nextFile !== instructionsFile) void patchInstant({ instructionsFile: nextFile });
            }}
          />
        ) : null}
        {props.onOpenProjectRules ? (
          <SettingsActionRow
            icon="edit"
            title={tMobile(language, 'mobile.projects.settingsOpenRules')}
            value={instructionsFile}
            tone="accent"
            onPress={() => props.onOpenProjectRules?.(instructionsFile)}
          />
        ) : null}
      </SettingsSection>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { gap: 18 },
  heroRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  badgeTrigger: { position: 'relative' },
  editBadge: {
    position: 'absolute',
    right: -3,
    bottom: -3,
    width: 18,
    height: 18,
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  nameInput: {
    flex: 1,
    fontSize: 16,
    fontWeight: '600',
    paddingVertical: 6,
  },
  saveChip: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
  },
  saveChipText: {
    fontSize: 12.5,
    fontWeight: '600',
  },
});
