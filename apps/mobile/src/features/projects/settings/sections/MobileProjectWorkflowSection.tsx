import { enSharedCatalog, normalizeLocale, translateForShared, type SharedStaticKey } from '@tidehand/i18n';
import { useEffect, useState } from 'react';
import { Alert, Pressable, StyleSheet, Switch, Text, TextInput, View } from 'react-native';
import { mobileToast } from '../../../../components/toast';
import { tMobile, type MobileLanguage } from '../../../../i18n';
import type { MobileTheme } from '../../../../theme/tokens';
import {
  SettingsActionRow,
  SettingsInfoRow,
  SettingsNavRow,
  SettingsOptionList,
  SettingsSection,
} from '../../../settings/components/SettingsPrimitives';
import type { MobileProjectDetail, MobileProjectDocumentTemplate } from '../../projectClient';
import type { MobileProjectUpdateParams } from '../../projectGovernanceClient';
import { DEFAULT_MOBILE_DAILY_NOTE_PATH_TEMPLATE, isMobileProjectDailyNoteEnabled } from '../../projectV10Client';
import type { MobileProjectTemplateItem } from '../../projectV3Client';
import type { MobileProjectSettingsAccess } from '../mobile-project-settings-access';

interface TemplateDraft {
  editingIndex: number | null;
  id: string;
  label: string;
  defaultDir: string;
  fileNameTemplate: string;
  bodyTemplate: string;
}

export function MobileProjectWorkflowSection(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  detail: MobileProjectDetail;
  access: MobileProjectSettingsAccess;
  onListTemplates?: () => Promise<MobileProjectTemplateItem[]>;
  onApplyTemplate?: (params: { templateId: string; focusMode?: string }) => Promise<void>;
  onUpdateProject: (patch: Omit<MobileProjectUpdateParams, 'projectId' | 'expectedVersion'>) => Promise<void>;
  onOpenImmutableDirPicker: () => void;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const { theme, language, detail, access } = props;
  const c = theme.colors;
  const manifest = detail.manifest;
  const locale = normalizeLocale(language);
  const tShared = translateForShared(locale);
  const resolvePackText = (key: string | undefined, fallback: string): string => {
    if (key && Object.hasOwn(enSharedCatalog, key)) {
      return tShared(key as SharedStaticKey);
    }
    return fallback;
  };

  const [templates, setTemplates] = useState<MobileProjectTemplateItem[]>([]);
  const [packPickerOpen, setPackPickerOpen] = useState(false);
  const [focusPickerOpen, setFocusPickerOpen] = useState(false);
  const [applyingPack, setApplyingPack] = useState(false);

  const [dailyEnabled, setDailyEnabled] = useState(isMobileProjectDailyNoteEnabled(manifest?.dailyNote));
  const [dailyRollover, setDailyRollover] = useState(manifest?.dailyNote?.rolloverUnfinishedTasks === true);
  const [dailyPath, setDailyPath] = useState(manifest?.dailyNote?.pathTemplate ?? '');
  const [dailyTitle, setDailyTitle] = useState(manifest?.dailyNote?.titleTemplate ?? '');
  const [assetsDir, setAssetsDir] = useState(manifest?.assetsDir ?? '');
  const [savingAuthoring, setSavingAuthoring] = useState(false);
  const [tplDraft, setTplDraft] = useState<TemplateDraft | null>(null);
  const [savingTpl, setSavingTpl] = useState(false);

  useEffect(() => {
    setDailyEnabled(isMobileProjectDailyNoteEnabled(manifest?.dailyNote));
    setDailyRollover(manifest?.dailyNote?.rolloverUnfinishedTasks === true);
    setDailyPath(manifest?.dailyNote?.pathTemplate ?? '');
    setDailyTitle(manifest?.dailyNote?.titleTemplate ?? '');
    setAssetsDir(manifest?.assetsDir ?? '');
  }, [
    manifest?.assetsDir,
    manifest?.dailyNote?.enabled,
    manifest?.dailyNote?.pathTemplate,
    manifest?.dailyNote?.rolloverUnfinishedTasks,
    manifest?.dailyNote?.titleTemplate,
  ]);

  useEffect(() => {
    if (!access.canApplyScenarioPack || !props.onListTemplates) return;
    let cancelled = false;
    void props
      .onListTemplates()
      .then((list) => {
        if (!cancelled) setTemplates(list);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [access.canEditWorkflow, props.onListTemplates]);

  const currentPackId = manifest?.templateId ?? detail.project.templateId ?? '';
  const currentPack = templates.find((item) => item.id === currentPackId);
  const applicablePacks = templates.filter((item) => item.id !== 'blank');
  const currentFocusMode = manifest?.focusMode ?? '';
  const immutableDirs = manifest?.immutableDirs ?? [];
  const extraReadPaths = detail.project.extraReadPaths ?? [];
  const docTemplates = manifest?.documentTemplates ?? [];

  const authoringDirty =
    access.canEditWorkflow &&
    (dailyEnabled !== isMobileProjectDailyNoteEnabled(manifest?.dailyNote) ||
      dailyRollover !== (manifest?.dailyNote?.rolloverUnfinishedTasks === true) ||
      dailyPath.trim() !== (manifest?.dailyNote?.pathTemplate ?? '') ||
      dailyTitle.trim() !== (manifest?.dailyNote?.titleTemplate ?? '') ||
      assetsDir.trim() !== (manifest?.assetsDir ?? ''));

  useEffect(() => {
    props.onDirtyChange?.(authoringDirty || Boolean(tplDraft));
  }, [authoringDirty, props.onDirtyChange, tplDraft]);

  const handleToggleDailyEnabled = (next: boolean) => {
    setDailyEnabled(next);
    if (next && !dailyPath.trim()) {
      setDailyPath(detail.obsidianConfig?.dailyNotesPathTemplate || DEFAULT_MOBILE_DAILY_NOTE_PATH_TEMPLATE);
      setDailyRollover(true);
    }
  };

  const handleSaveAuthoring = async () => {
    if (!access.canEditWorkflow || savingAuthoring) return;
    setSavingAuthoring(true);
    try {
      const p =
        dailyPath.trim() ||
        (dailyEnabled
          ? (detail.obsidianConfig?.dailyNotesPathTemplate ?? DEFAULT_MOBILE_DAILY_NOTE_PATH_TEMPLATE)
          : '');
      const tt = dailyTitle.trim();
      const ad = assetsDir.trim();
      await props.onUpdateProject({
        dailyNote:
          dailyEnabled || p
            ? {
                enabled: dailyEnabled,
                pathTemplate: p,
                ...(tt ? { titleTemplate: tt } : {}),
                ...(dailyRollover ? { rolloverUnfinishedTasks: true } : {}),
              }
            : null,
        assetsDir: ad ? ad : null,
      });
      mobileToast.success(tMobile(language, 'mobile.projects.saved'));
    } catch (err) {
      Alert.alert(
        tMobile(language, 'mobile.projects.settingsTabWorkflow'),
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      setSavingAuthoring(false);
    }
  };

  const handleApplyPack = async (templateId: string, focusMode?: string) => {
    if (!props.onApplyTemplate || applyingPack) return;
    setApplyingPack(true);
    try {
      await props.onApplyTemplate({ templateId, focusMode });
      setPackPickerOpen(false);
      setFocusPickerOpen(false);
      mobileToast.success(tMobile(language, 'mobile.projects.saved'));
    } catch (err) {
      Alert.alert(
        tMobile(language, 'mobile.projects.settingsTabWorkflow'),
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      setApplyingPack(false);
    }
  };

  const handleSaveTemplates = async (nextList: MobileProjectDocumentTemplate[]) => {
    setSavingTpl(true);
    try {
      await props.onUpdateProject({ documentTemplates: nextList });
      setTplDraft(null);
      mobileToast.success(tMobile(language, 'mobile.projects.saved'));
    } catch (err) {
      Alert.alert(
        tMobile(language, 'mobile.projects.settingsTabWorkflow'),
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      setSavingTpl(false);
    }
  };

  const handleSubmitTemplateDraft = () => {
    if (!tplDraft?.label.trim() || !tplDraft.fileNameTemplate.trim()) return;
    const next = [...docTemplates];
    const existing =
      tplDraft.editingIndex !== null && tplDraft.editingIndex >= 0 && tplDraft.editingIndex < next.length
        ? next[tplDraft.editingIndex]
        : undefined;
    const item: MobileProjectDocumentTemplate = {
      ...(existing ?? {}),
      id: tplDraft.id.trim() || `tpl-${Date.now().toString(36)}`,
      label: tplDraft.label.trim(),
      fileNameTemplate: tplDraft.fileNameTemplate.trim(),
      bodyTemplate: tplDraft.bodyTemplate,
    };
    if (tplDraft.defaultDir.trim()) item.defaultDir = tplDraft.defaultDir.trim();
    else delete item.defaultDir;

    if (existing && tplDraft.editingIndex !== null) {
      next[tplDraft.editingIndex] = item;
    } else {
      next.push(item);
    }
    void handleSaveTemplates(next);
  };

  return (
    <View style={styles.root}>
      <SettingsSection title={tMobile(language, 'mobile.projects.settingsScenarioPackSection')}>
        <SettingsNavRow
          icon="sparkles"
          title={tMobile(language, 'mobile.projects.settingsCurrentPack')}
          value={
            currentPack
              ? resolvePackText(currentPack.nameKey, currentPack.name)
              : tMobile(language, 'mobile.projects.settingsPackBlank')
          }
          chevron={
            access.canApplyScenarioPack && applicablePacks.length > 0 ? (packPickerOpen ? 'down' : 'right') : 'none'
          }
          disabled={!access.canApplyScenarioPack || applyingPack || applicablePacks.length === 0}
          onPress={() => setPackPickerOpen((v) => !v)}
        />
        {packPickerOpen && access.canApplyScenarioPack ? (
          <SettingsOptionList
            options={applicablePacks.map((p) => ({
              value: p.id,
              label: resolvePackText(p.nameKey, p.name),
              subtitle: p.description ? resolvePackText(p.descriptionKey, p.description) : undefined,
            }))}
            selectedValue={currentPackId}
            disabled={applyingPack}
            onSelect={(id) => {
              const pack = applicablePacks.find((p) => p.id === id);
              const defMode = pack?.focusModes?.find((m) => m.isDefault)?.id;
              void handleApplyPack(id, defMode);
            }}
          />
        ) : null}

        {currentPack && (currentPack.focusModes?.length ?? 0) > 1 && access.canApplyScenarioPack ? (
          <>
            <SettingsNavRow
              icon="sliders"
              title={tMobile(language, 'mobile.projects.settingsFocusMode')}
              value={(() => {
                const activeMode =
                  currentPack.focusModes?.find((m) => m.id === currentFocusMode) ??
                  currentPack.focusModes?.find((m) => m.isDefault);
                return activeMode ? resolvePackText(activeMode.labelKey, activeMode.label) : '';
              })()}
              chevron={focusPickerOpen ? 'down' : 'right'}
              disabled={applyingPack}
              onPress={() => setFocusPickerOpen((v) => !v)}
            />
            {focusPickerOpen ? (
              <SettingsOptionList
                options={(currentPack.focusModes ?? []).map((m) => ({
                  value: m.id,
                  label: resolvePackText(m.labelKey, m.label),
                  subtitle: m.description ? resolvePackText(m.descriptionKey, m.description) : undefined,
                }))}
                selectedValue={currentFocusMode || currentPack.focusModes?.find((m) => m.isDefault)?.id || ''}
                disabled={applyingPack}
                onSelect={(modeId) => void handleApplyPack(currentPack.id, modeId)}
              />
            ) : null}
          </>
        ) : null}
      </SettingsSection>

      <SettingsSection title={tMobile(language, 'mobile.projects.settingsAuthoringSection')}>
        <View style={styles.fieldPad}>
          <View
            style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}
          >
            <View style={{ flex: 1, paddingRight: 10 }}>
              <Text style={[styles.fieldLabel, { color: c.text, fontWeight: '600' }]}>
                {tMobile(language, 'mobile.projects.settingsDailyNoteEnable')}
              </Text>
              <Text style={{ color: c.muted, fontSize: 11.5 }}>
                {tMobile(language, 'mobile.projects.settingsDailyNoteEnableHint')}
              </Text>
            </View>
            <Switch
              value={dailyEnabled}
              disabled={!access.canEditWorkflow || savingAuthoring}
              onValueChange={handleToggleDailyEnabled}
            />
          </View>
          {dailyEnabled ? (
            <>
              <Text style={[styles.fieldLabel, { color: c.muted }]}>
                {tMobile(language, 'mobile.projects.settingsDailyNotePath')}
              </Text>
              <TextInput
                value={dailyPath}
                onChangeText={setDailyPath}
                editable={access.canEditWorkflow}
                placeholder="01-Daily/{{YYYY}}/{{YYYY-MM-DD}}.md"
                placeholderTextColor={c.muted}
                style={[styles.input, { backgroundColor: c.surfaceL2, borderColor: c.fieldBorder, color: c.text }]}
              />
              <Text style={[styles.fieldLabel, { color: c.muted }]}>
                {tMobile(language, 'mobile.projects.settingsDailyNoteTitle')}
              </Text>
              <TextInput
                value={dailyTitle}
                onChangeText={setDailyTitle}
                editable={access.canEditWorkflow}
                placeholder="{{YYYY-MM-DD}}"
                placeholderTextColor={c.muted}
                style={[styles.input, { backgroundColor: c.surfaceL2, borderColor: c.fieldBorder, color: c.text }]}
              />
              <View
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  marginVertical: 6,
                }}
              >
                <Text style={{ color: c.textSecondary, fontSize: 12.5, flex: 1, paddingRight: 8 }}>
                  {tMobile(language, 'mobile.projects.settingsDailyNoteRollover')}
                </Text>
                <Switch
                  value={dailyRollover}
                  disabled={!access.canEditWorkflow || savingAuthoring}
                  onValueChange={setDailyRollover}
                />
              </View>
            </>
          ) : null}
          <Text style={[styles.fieldLabel, { color: c.muted }]}>
            {tMobile(language, 'mobile.projects.settingsAssetsDir')}
          </Text>
          <TextInput
            value={assetsDir}
            onChangeText={setAssetsDir}
            editable={access.canEditWorkflow}
            placeholder="assets"
            placeholderTextColor={c.muted}
            style={[styles.input, { backgroundColor: c.surfaceL2, borderColor: c.fieldBorder, color: c.text }]}
          />
          {authoringDirty ? (
            <Pressable
              disabled={savingAuthoring}
              onPress={() => void handleSaveAuthoring()}
              style={[styles.saveBtn, { backgroundColor: c.ctaNeutral, opacity: savingAuthoring ? 0.55 : 1 }]}
            >
              <Text style={[styles.saveBtnText, { color: c.onCtaNeutral }]}>
                {tMobile(language, savingAuthoring ? 'mobile.projects.saving' : 'mobile.projects.save')}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </SettingsSection>

      <SettingsSection title={tMobile(language, 'mobile.projects.settingsDocTemplates')}>
        {docTemplates.map((tpl, idx) => (
          <SettingsNavRow
            key={tpl.id}
            icon="fileText"
            title={tpl.label}
            value={tpl.defaultDir ? `${tpl.defaultDir}/${tpl.fileNameTemplate}` : tpl.fileNameTemplate}
            chevron={access.canEditWorkflow ? 'right' : 'none'}
            disabled={!access.canEditWorkflow}
            onPress={() =>
              setTplDraft({
                editingIndex: idx,
                id: tpl.id,
                label: tpl.label,
                defaultDir: tpl.defaultDir ?? '',
                fileNameTemplate: tpl.fileNameTemplate,
                bodyTemplate: tpl.bodyTemplate,
              })
            }
          />
        ))}
        {access.canEditWorkflow ? (
          <SettingsActionRow
            icon="plus"
            title={tMobile(language, 'mobile.projects.settingsAddDocTemplate')}
            tone="accent"
            onPress={() =>
              setTplDraft({
                editingIndex: null,
                id: `tpl-${Date.now().toString(36)}`,
                label: '',
                defaultDir: '',
                fileNameTemplate: '{{YYYY-MM-DD}}-note.md',
                bodyTemplate: '# {{title}}\n\n',
              })
            }
          />
        ) : null}
      </SettingsSection>

      {tplDraft ? (
        <SettingsSection
          title={
            tplDraft.editingIndex === null
              ? tMobile(language, 'mobile.projects.settingsAddDocTemplate')
              : tMobile(language, 'mobile.projects.settingsEditDocTemplate')
          }
        >
          <View style={styles.fieldPad}>
            <TextInput
              value={tplDraft.label}
              onChangeText={(v) => setTplDraft((d) => (d ? { ...d, label: v } : d))}
              placeholder={tMobile(language, 'mobile.projects.settingsDocTemplateName')}
              placeholderTextColor={c.muted}
              style={[styles.input, { backgroundColor: c.surfaceL2, borderColor: c.fieldBorder, color: c.text }]}
            />
            <TextInput
              value={tplDraft.fileNameTemplate}
              onChangeText={(v) => setTplDraft((d) => (d ? { ...d, fileNameTemplate: v } : d))}
              placeholder="{{YYYY-MM-DD}}-note.md"
              placeholderTextColor={c.muted}
              style={[styles.input, { backgroundColor: c.surfaceL2, borderColor: c.fieldBorder, color: c.text }]}
            />
            <TextInput
              value={tplDraft.defaultDir}
              onChangeText={(v) => setTplDraft((d) => (d ? { ...d, defaultDir: v } : d))}
              placeholder="02-Notes"
              placeholderTextColor={c.muted}
              style={[styles.input, { backgroundColor: c.surfaceL2, borderColor: c.fieldBorder, color: c.text }]}
            />
            <TextInput
              multiline
              value={tplDraft.bodyTemplate}
              onChangeText={(v) => setTplDraft((d) => (d ? { ...d, bodyTemplate: v } : d))}
              textAlignVertical="top"
              style={[styles.textarea, { backgroundColor: c.surfaceL2, borderColor: c.fieldBorder, color: c.text }]}
            />
            <View style={styles.tplActions}>
              {tplDraft.editingIndex !== null ? (
                <Pressable
                  disabled={savingTpl}
                  onPress={() => void handleSaveTemplates(docTemplates.filter((_, i) => i !== tplDraft.editingIndex))}
                  style={[styles.ghostBtn, { borderColor: c.danger }]}
                >
                  <Text style={[styles.ghostText, { color: c.danger }]}>
                    {tMobile(language, 'mobile.projects.delete')}
                  </Text>
                </Pressable>
              ) : null}
              <Pressable onPress={() => setTplDraft(null)} style={[styles.ghostBtn, { borderColor: c.border }]}>
                <Text style={[styles.ghostText, { color: c.textSecondary }]}>
                  {tMobile(language, 'mobile.projects.cancel')}
                </Text>
              </Pressable>
              <Pressable
                disabled={savingTpl || !tplDraft.label.trim() || !tplDraft.fileNameTemplate.trim()}
                onPress={handleSubmitTemplateDraft}
                style={[styles.saveBtn, { backgroundColor: c.ctaNeutral, opacity: savingTpl ? 0.55 : 1 }]}
              >
                <Text style={[styles.saveBtnText, { color: c.onCtaNeutral }]}>
                  {tMobile(language, 'mobile.projects.save')}
                </Text>
              </Pressable>
            </View>
          </View>
        </SettingsSection>
      ) : null}

      <SettingsSection
        title={tMobile(language, 'mobile.projects.settingsBoundariesSection')}
        footer={
          access.canEditOwnerSecurity
            ? tMobile(language, 'mobile.projects.settingsImmutableDirsHint')
            : tMobile(language, 'mobile.projects.settingsOwnerOnlyTag')
        }
      >
        <SettingsNavRow
          icon="lock"
          title={tMobile(language, 'mobile.projects.immutableDirsLabel')}
          value={
            immutableDirs.length > 0 ? immutableDirs.join(', ') : tMobile(language, 'mobile.projects.noneConfigured')
          }
          chevron={access.canEditOwnerSecurity ? 'right' : 'none'}
          disabled={!access.canEditOwnerSecurity}
          onPress={props.onOpenImmutableDirPicker}
        />
        {extraReadPaths.length > 0 ? (
          <SettingsInfoRow
            icon="folder"
            label={tMobile(language, 'mobile.projects.extraReadPathsLabel')}
            value={String(extraReadPaths.length)}
          />
        ) : null}
      </SettingsSection>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { gap: 18 },
  fieldPad: { padding: 14, gap: 8 },
  fieldLabel: { fontSize: 12, fontWeight: '500' },
  input: {
    height: 38,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    fontSize: 13.5,
  },
  textarea: {
    minHeight: 96,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 10,
    fontSize: 13,
  },
  tplActions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 8, marginTop: 4 },
  ghostBtn: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  ghostText: { fontSize: 12.5, fontWeight: '500' },
  saveBtn: { alignSelf: 'flex-end', paddingHorizontal: 14, paddingVertical: 8, borderRadius: 999 },
  saveBtnText: { fontSize: 12.5, fontWeight: '600' },
});
