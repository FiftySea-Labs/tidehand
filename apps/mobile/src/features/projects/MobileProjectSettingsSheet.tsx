import type { ProjectGrantMode } from '@tidehand/remote-protocol';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Alert, Keyboard, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { KeyboardAwareBottomSheet } from '../../components/KeyboardAwareBottomSheet';
import { Reicon, type ReiconName } from '../../components/Reicon';
import { useAdaptiveLayout } from '../../components/ResponsiveLayout';
import { mobileToast } from '../../components/toast';
import { resolveModalBackAction } from '../navigation/useModalStepBack';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileTheme } from '../../theme/tokens';
import type { MobileBotSummary } from '../bots/botChatStore';
import type { MobileFlowSummary } from '../flows/flowStore';
import type { MobileGroupChat } from '../groups/groupChatStore';
import { SettingsNavRow, SettingsSection } from '../settings/components/SettingsPrimitives';
import { MobileProjectDirectoryPickerContent } from './MobileProjectDirectoryPickerSheet';
import { MobileProjectIdentityBadge, resolveMobileProjectTone } from './MobileProjectPrimitives';
import type { MobileProjectDetail, MobileProjectDirResponse } from './projectClient';
import type {
  MobileProjectMemoryFileSummary,
  MobileProjectMemoryProposal,
  MobileProjectUpdateParams,
} from './projectGovernanceClient';
import type { MobileProjectTemplateItem } from './projectV3Client';
import {
  resolveMobileProjectSettingsAccess,
  type MobileProjectSettingsSectionId,
} from './settings/mobile-project-settings-access';
import { MobileProjectIdentityPicker } from './settings/MobileProjectIdentityPicker';
import { MobileProjectAccessSection } from './settings/sections/MobileProjectAccessSection';
import { MobileProjectGeneralSection } from './settings/sections/MobileProjectGeneralSection';
import { MobileProjectMaintenanceSection } from './settings/sections/MobileProjectMaintenanceSection';
import { MobileProjectMembersSection } from './settings/sections/MobileProjectMembersSection';
import { MobileProjectMemorySection } from './settings/sections/MobileProjectMemorySection';
import { MobileProjectWorkflowSection } from './settings/sections/MobileProjectWorkflowSection';

type MobileSectionLabelKey =
  | 'mobile.projects.settingsTabGeneral'
  | 'mobile.projects.settingsTabMembers'
  | 'mobile.projects.settingsTabMemory'
  | 'mobile.projects.settingsTabWorkflow'
  | 'mobile.projects.settingsTabAccess'
  | 'mobile.projects.settingsTabAdvanced';

const SECTION_META: Record<MobileProjectSettingsSectionId, { icon: ReiconName; labelKey: MobileSectionLabelKey }> = {
  general: { icon: 'sliders', labelKey: 'mobile.projects.settingsTabGeneral' },
  members: { icon: 'users', labelKey: 'mobile.projects.settingsTabMembers' },
  memory: { icon: 'library', labelKey: 'mobile.projects.settingsTabMemory' },
  workflow: { icon: 'layers', labelKey: 'mobile.projects.settingsTabWorkflow' },
  access: { icon: 'shieldCheck', labelKey: 'mobile.projects.settingsTabAccess' },
  advanced: { icon: 'database', labelKey: 'mobile.projects.settingsTabAdvanced' },
};

type SubOverlay = 'identity' | 'inbox_picker' | 'immutable_picker' | null;

export function MobileProjectSettingsSheet(props: {
  visible: boolean;
  theme: MobileTheme;
  language: MobileLanguage;
  detail: MobileProjectDetail | null;
  isOwner?: boolean;
  isOnline?: boolean;
  grantMode?: ProjectGrantMode;
  supportsV2: boolean;
  supportsV3?: boolean;
  allBots: readonly MobileBotSummary[];
  allGroups: readonly MobileGroupChat[];
  allFlows: readonly MobileFlowSummary[];
  sharingSlot?: ReactNode;
  onSubSectionBack?: () => boolean;
  onOpenProjectRules?: (relPath: string) => void;
  onListTemplates?: () => Promise<MobileProjectTemplateItem[]>;
  onApplyTemplate?: (params: { templateId: string; focusMode?: string }) => Promise<void>;
  onExportScenarioPack?: () => Promise<{ bundle: Record<string, unknown> }>;
  onListDir: (relDir: string) => Promise<MobileProjectDirResponse>;
  onUpdateProject: (patch: Omit<MobileProjectUpdateParams, 'projectId' | 'expectedVersion'>) => Promise<void>;
  onLinkEntity: (kind: 'bot' | 'group' | 'flow', entityId: string) => Promise<void>;
  onUnlinkEntity: (kind: 'bot' | 'group' | 'flow', entityId: string) => Promise<void>;
  onReadMemory: (fileName?: string) => Promise<{ content: string; sha256: string }>;
  onWriteMemory: (content: string, expectedSha256?: string, fileName?: string) => Promise<void>;
  onListMemoryFiles: () => Promise<{ files: MobileProjectMemoryFileSummary[] }>;
  onDeleteMemoryFile: (fileName: string) => Promise<void>;
  onListProposals: () => Promise<{ proposals: MobileProjectMemoryProposal[] }>;
  onApplyProposal: (proposalId: string, forceOverwrite?: boolean) => Promise<void>;
  onRejectProposal: (proposalId: string) => Promise<void>;
  onRebuildIndex?: () => Promise<{ indexedCount: number; updatedCount: number; removedCount: number }>;
  onExportBundle: () => Promise<{ bundle: Record<string, unknown> }>;
  onImportBundle: (bundle: Record<string, unknown>) => Promise<void>;
  onArchiveProject: (archived: boolean) => Promise<void>;
  onDeleteProject: (removeMetadataDir: boolean) => Promise<void>;
  onClose: () => void;
}) {
  const { theme, language, detail } = props;
  const c = theme.colors;
  const adaptive = useAdaptiveLayout();
  const isSplit = adaptive.width >= 720;
  const sheetHeight = Math.min(
    isSplit ? 740 : 760,
    Math.max(440, Math.round(adaptive.height * (isSplit ? 0.8 : 0.82))),
  );
  const project = detail?.project;

  const access = useMemo(
    () =>
      resolveMobileProjectSettingsAccess({
        isOnline: props.isOnline !== false,
        isOwner: props.isOwner !== false,
        grantMode: props.grantMode ?? detail?.remoteGrantMode,
      }),
    [detail?.remoteGrantMode, props.grantMode, props.isOnline, props.isOwner],
  );

  // On iPhone (< 720pt), activeSection === null renders the grouped Overview directory;
  // tapping a row pushes the section subpage. On iPad (>= 720pt), a section is always selected.
  const [activeSection, setActiveSection] = useState<MobileProjectSettingsSectionId | null>(isSplit ? 'general' : null);
  const [subOverlay, setSubOverlay] = useState<SubOverlay>(null);
  const [immutableDraft, setImmutableDraft] = useState<string[]>([]);
  const [busyIdentity, setBusyIdentity] = useState(false);
  const [sectionDirty, setSectionDirty] = useState(false);
  const wasVisibleRef = useRef(false);
  const prevProjectIdRef = useRef<string | undefined>(undefined);

  // Reset navigation strictly on sheet open or project switch — never on metadata refresh or split resize.
  useEffect(() => {
    const opening = props.visible && !wasVisibleRef.current;
    const switchedProject = props.visible && prevProjectIdRef.current !== project?.id;
    wasVisibleRef.current = props.visible;
    prevProjectIdRef.current = project?.id;
    if (opening || switchedProject) {
      setSubOverlay(null);
      setSectionDirty(false);
      setActiveSection(isSplit ? 'general' : null);
    }
  }, [isSplit, project?.id, props.visible]);

  useEffect(() => {
    if (isSplit && activeSection === null) {
      setActiveSection('general');
    }
  }, [activeSection, isSplit]);

  const guardDirty = (proceed: () => void) => {
    if (!sectionDirty) {
      proceed();
      return;
    }
    Alert.alert(
      tMobile(language, 'mobile.projects.settingsUnsavedChanges'),
      tMobile(language, 'mobile.projects.settingsUnsavedConfirm'),
      [
        { text: tMobile(language, 'mobile.projects.cancel'), style: 'cancel' },
        {
          text: tMobile(language, 'mobile.projects.settingsDiscardChanges'),
          style: 'destructive',
          onPress: () => {
            setSectionDirty(false);
            proceed();
          },
        },
      ],
    );
  };

  const botNamesById = useMemo(() => new Map(props.allBots.map((b) => [b.id, b.name])), [props.allBots]);

  if (!project || !detail) return null;

  const currentSection: MobileProjectSettingsSectionId =
    activeSection && access.visibleSections.includes(activeSection) ? activeSection : 'general';

  const memberTotalCount =
    new Set([project.leadBotId, ...(project.memberBotIds ?? [])]).size +
    (project.groupChatIds?.length ?? 0) +
    (project.flowIds?.length ?? 0);

  const sectionSummary = (id: MobileProjectSettingsSectionId): string => {
    if (id === 'general') {
      const lead = botNamesById.get(project.leadBotId) ?? '';
      return lead;
    }
    if (id === 'members') return String(memberTotalCount);
    if (id === 'workflow') {
      const count = detail.manifest?.immutableDirs?.length ?? 0;
      return count > 0 ? `${count}` : '';
    }
    if (id === 'access') {
      const parts: string[] = [];
      if (project.privacyIsolated) parts.push(tMobile(language, 'mobile.projects.settingsIsolatedBadge'));
      if (project.secondaryLock) parts.push(tMobile(language, 'mobile.projects.settingsLockedBadge'));
      return parts.join(' · ');
    }
    return '';
  };

  const patchIdentity = async (patch: { color?: string; icon?: string }) => {
    if (!access.canEditGeneral || busyIdentity) return;
    setBusyIdentity(true);
    try {
      await props.onUpdateProject(patch);
    } catch (err) {
      Alert.alert(tMobile(language, 'mobile.projects.settingsTitle'), err instanceof Error ? err.message : String(err));
    } finally {
      setBusyIdentity(false);
    }
  };

  const saveImmutableOnDone = () => {
    setSubOverlay(null);
    const prev = detail.manifest?.immutableDirs ?? [];
    if (JSON.stringify(prev) === JSON.stringify(immutableDraft)) return;
    void props
      .onUpdateProject({ immutableDirs: immutableDraft })
      .then(() => mobileToast.success(tMobile(language, 'mobile.projects.saved')))
      .catch((err) =>
        Alert.alert(
          tMobile(language, 'mobile.projects.immutableDirsLabel'),
          err instanceof Error ? err.message : String(err),
        ),
      );
  };

  const renderSectionBody = (id: MobileProjectSettingsSectionId) => {
    if (subOverlay === 'identity') {
      return (
        <MobileProjectIdentityPicker
          theme={theme}
          language={language}
          projectId={project.id}
          templateId={project.templateId}
          name={project.name}
          icon={project.icon || 'folder'}
          color={resolveMobileProjectTone(project.color, project.id)}
          disabled={busyIdentity}
          onSelectColor={(color) => void patchIdentity({ color })}
          onSelectIcon={(icon) => void patchIdentity({ icon })}
        />
      );
    }
    if (subOverlay === 'inbox_picker') {
      return (
        <MobileProjectDirectoryPickerContent
          theme={theme}
          language={language}
          title={tMobile(language, 'mobile.projects.inboxDirLabel')}
          initialDir={detail.manifest?.inboxDir ?? project.inboxDir ?? ''}
          allowRoot
          onListDir={props.onListDir}
          onSelectSingle={(dir) => {
            setSubOverlay(null);
            void props
              .onUpdateProject({ inboxDir: dir || null })
              .then(() => mobileToast.success(tMobile(language, 'mobile.projects.saved')))
              .catch((err) =>
                Alert.alert(
                  tMobile(language, 'mobile.projects.inboxDirLabel'),
                  err instanceof Error ? err.message : String(err),
                ),
              );
          }}
          onDone={() => setSubOverlay(null)}
        />
      );
    }
    if (subOverlay === 'immutable_picker') {
      return (
        <MobileProjectDirectoryPickerContent
          theme={theme}
          language={language}
          title={tMobile(language, 'mobile.projects.immutableDirsLabel')}
          selectedDirs={immutableDraft}
          multiSelect
          allowRoot={false}
          onListDir={props.onListDir}
          onToggleMulti={(dir) => {
            setImmutableDraft((prev) =>
              prev.some((d) => d.toLowerCase() === dir.toLowerCase())
                ? prev.filter((d) => d.toLowerCase() !== dir.toLowerCase())
                : [...prev, dir],
            );
          }}
          onDone={saveImmutableOnDone}
        />
      );
    }

    if (id === 'general') {
      return (
        <MobileProjectGeneralSection
          theme={theme}
          language={language}
          detail={detail}
          allBots={props.allBots}
          access={access}
          onUpdateProject={props.onUpdateProject}
          onOpenIdentityPicker={() => setSubOverlay('identity')}
          onOpenInboxDirPicker={() => setSubOverlay('inbox_picker')}
          onDirtyChange={setSectionDirty}
          onOpenProjectRules={
            props.onOpenProjectRules
              ? (relPath) => {
                  guardDirty(() => {
                    props.onClose();
                    props.onOpenProjectRules?.(relPath);
                  });
                }
              : undefined
          }
        />
      );
    }
    if (id === 'members') {
      return (
        <MobileProjectMembersSection
          language={language}
          project={project}
          allBots={props.allBots}
          allGroups={props.allGroups}
          allFlows={props.allFlows}
          access={access}
          onLinkEntity={props.onLinkEntity}
          onUnlinkEntity={props.onUnlinkEntity}
        />
      );
    }
    if (id === 'memory') {
      return (
        <MobileProjectMemorySection
          theme={theme}
          language={language}
          detail={detail}
          botNamesById={botNamesById}
          access={access}
          onDirtyChange={setSectionDirty}
          onUpdateProject={props.onUpdateProject}
          onReadMemory={props.onReadMemory}
          onWriteMemory={props.onWriteMemory}
          onListMemoryFiles={props.onListMemoryFiles}
          onDeleteMemoryFile={props.onDeleteMemoryFile}
          onListProposals={props.onListProposals}
          onApplyProposal={props.onApplyProposal}
          onRejectProposal={props.onRejectProposal}
        />
      );
    }
    if (id === 'workflow') {
      return (
        <MobileProjectWorkflowSection
          theme={theme}
          language={language}
          detail={detail}
          access={access}
          onListTemplates={props.onListTemplates}
          onApplyTemplate={props.onApplyTemplate}
          onUpdateProject={props.onUpdateProject}
          onDirtyChange={setSectionDirty}
          onOpenImmutableDirPicker={() => {
            setImmutableDraft([...(detail.manifest?.immutableDirs ?? [])]);
            setSubOverlay('immutable_picker');
          }}
        />
      );
    }
    if (id === 'access') {
      return (
        <MobileProjectAccessSection
          language={language}
          detail={detail}
          access={access}
          sharingSlot={props.sharingSlot}
          onUpdateProject={props.onUpdateProject}
        />
      );
    }
    return (
      <MobileProjectMaintenanceSection
        language={language}
        project={project}
        supportsV2={props.supportsV2}
        access={access}
        onRebuildIndex={props.onRebuildIndex}
        onExportBundle={props.onExportBundle}
        onImportBundle={props.onImportBundle}
        onExportScenarioPack={props.onExportScenarioPack}
        onArchiveProject={props.onArchiveProject}
        onDeleteProject={props.onDeleteProject}
        onClose={props.onClose}
      />
    );
  };

  const modalTitle =
    access.role === 'member_readonly' || access.role === 'offline'
      ? tMobile(language, 'mobile.projects.settingsInfoTitle')
      : tMobile(language, 'mobile.projects.settingsTitle');

  const activeHeaderTitle = (() => {
    if (subOverlay === 'identity') return tMobile(language, 'mobile.projects.identityIcon');
    if (subOverlay === 'inbox_picker') return tMobile(language, 'mobile.projects.inboxDirLabel');
    if (subOverlay === 'immutable_picker') return tMobile(language, 'mobile.projects.immutableDirsLabel');
    if (!isSplit && activeSection === null) return modalTitle;
    return tMobile(language, SECTION_META[currentSection].labelKey);
  })();

  const showBackBtn = subOverlay !== null || (!isSplit && activeSection !== null);
  const handleBack = () => {
    if (subOverlay === 'immutable_picker') {
      saveImmutableOnDone();
      return;
    }
    if (subOverlay !== null) {
      setSubOverlay(null);
      return;
    }
    if (props.onSubSectionBack?.()) {
      return;
    }
    if (!isSplit && activeSection !== null) {
      guardDirty(() => setActiveSection(null));
    }
  };

  const handleRequestClose = () => {
    guardDirty(() => props.onClose());
  };

  const handleHardwareBackOrEscape = () => {
    Keyboard.dismiss();
    if (subOverlay !== null) {
      handleBack();
      return;
    }
    if (props.onSubSectionBack?.()) {
      return;
    }
    const action = resolveModalBackAction({ canStepBack: !isSplit && activeSection !== null, isIosPageSheet: false });
    if (action === 'step_back') {
      handleBack();
      return;
    }
    handleRequestClose();
  };

  return (
    <KeyboardAwareBottomSheet
      visible={props.visible}
      onClose={handleRequestClose}
      onRequestClose={handleHardwareBackOrEscape}
      maxWidth={isSplit ? 820 : 540}
      maxHeightRatio={isSplit ? 0.86 : 0.9}
      sheetStyle={{ backgroundColor: c.background }}
      testID="projectSettings.modal"
    >
      <View style={[styles.container, { height: sheetHeight }, isSplit && styles.containerSplit]}>
        {isSplit ? (
          <View style={[styles.splitRail, { backgroundColor: c.surfaceL2, borderRightColor: c.border }]}>
            <View style={[styles.railProjectHead, { borderBottomColor: c.border }]}>
              <MobileProjectIdentityBadge
                theme={theme}
                projectId={project.id}
                icon={project.icon || 'folder'}
                color={resolveMobileProjectTone(project.color, project.id)}
                templateId={project.templateId}
                size="sm"
              />
              <View style={{ flex: 1 }}>
                <Text style={[styles.railProjectName, { color: c.text }]} numberOfLines={1}>
                  {project.name}
                </Text>
                <Text style={[styles.railProjectFolder, { color: c.muted }]} numberOfLines={1}>
                  {detail.folderLabel}
                </Text>
              </View>
            </View>

            <ScrollView contentContainerStyle={styles.railNavList}>
              {access.visibleSections.map((id) => {
                const selected = currentSection === id;
                const meta = SECTION_META[id];
                const summary = sectionSummary(id);
                return (
                  <Pressable
                    key={id}
                    accessibilityRole="button"
                    testID={`projectSettings.tab.${id}`}
                    onPress={() => {
                      if (id === currentSection && subOverlay === null) return;
                      guardDirty(() => {
                        setSubOverlay(null);
                        setActiveSection(id);
                      });
                    }}
                    style={[styles.railNavItem, selected && { backgroundColor: c.selected }]}
                  >
                    <Reicon name={meta.icon} color={selected ? c.accent : c.textSecondary} size={16} boxSize={20} />
                    <Text
                      style={[
                        styles.railNavLabel,
                        { color: selected ? c.text : c.muted, fontWeight: selected ? '600' : '500' },
                      ]}
                      numberOfLines={1}
                    >
                      {tMobile(language, meta.labelKey)}
                    </Text>
                    {summary ? (
                      <Text style={[styles.railNavSummary, { color: c.muted }]} numberOfLines={1}>
                        {summary}
                      </Text>
                    ) : null}
                  </Pressable>
                );
              })}
            </ScrollView>
          </View>
        ) : null}

        <View style={styles.mainPane}>
          <View style={[styles.header, { borderBottomColor: c.border, backgroundColor: c.surface }]}>
            <View style={styles.headerSide}>
              {showBackBtn ? (
                <Pressable testID="projectSettings.back" onPress={handleBack} hitSlop={10} style={styles.backBtn}>
                  <Reicon name="chevronLeft" color={c.accent} size={18} boxSize={20} />
                  <Text style={[styles.backText, { color: c.accent }]} numberOfLines={1}>
                    {tMobile(language, 'mobile.projects.settingsBack')}
                  </Text>
                </Pressable>
              ) : null}
            </View>
            <Text style={[styles.headerTitle, { color: c.text }]} numberOfLines={1}>
              {activeHeaderTitle}
            </Text>
            <View style={[styles.headerSide, styles.headerRight]}>
              <Pressable onPress={handleRequestClose} hitSlop={10}>
                <Reicon name="x" color={c.muted} size={17} boxSize={22} />
              </Pressable>
            </View>
          </View>

          {access.role === 'offline' ? (
            <View style={[styles.offlineBanner, { borderBottomColor: c.border, backgroundColor: c.surfaceL2 }]}>
              <Text style={[styles.offlineText, { color: c.muted }]}>
                {tMobile(language, 'mobile.projects.settingsOfflineNotice')}
              </Text>
            </View>
          ) : null}

          <ScrollView
            style={styles.scroll}
            contentContainerStyle={[styles.scrollBody, isSplit && styles.scrollBodySplit]}
            keyboardShouldPersistTaps="handled"
          >
            {!isSplit && activeSection === null && subOverlay === null ? (
              <View style={styles.overviewRoot}>
                <SettingsSection>
                  <Pressable onPress={() => setActiveSection('general')} style={styles.overviewHero}>
                    <MobileProjectIdentityBadge
                      theme={theme}
                      projectId={project.id}
                      icon={project.icon || 'folder'}
                      color={resolveMobileProjectTone(project.color, project.id)}
                      templateId={project.templateId}
                      size="lg"
                    />
                    <View style={{ flex: 1 }}>
                      <Text style={[styles.overviewName, { color: c.text }]} numberOfLines={1}>
                        {project.name}
                      </Text>
                      <Text style={[styles.overviewFolder, { color: c.muted }]} numberOfLines={1}>
                        {detail.folderLabel}
                      </Text>
                    </View>
                    <Reicon name="chevronRight" color={c.muted} size={15} boxSize={18} />
                  </Pressable>
                </SettingsSection>

                <SettingsSection>
                  {access.visibleSections.map((id) => {
                    const meta = SECTION_META[id];
                    return (
                      <SettingsNavRow
                        key={id}
                        icon={meta.icon}
                        title={tMobile(language, meta.labelKey)}
                        value={sectionSummary(id) || undefined}
                        testID={`projectSettings.tab.${id}`}
                        onPress={() => setActiveSection(id)}
                      />
                    );
                  })}
                </SettingsSection>
              </View>
            ) : (
              renderSectionBody(currentSection)
            )}
          </ScrollView>
        </View>
      </View>
    </KeyboardAwareBottomSheet>
  );
}

const styles = StyleSheet.create({
  container: { width: '100%' },
  containerSplit: { flexDirection: 'row' },
  splitRail: {
    width: 220,
    borderRightWidth: StyleSheet.hairlineWidth,
  },
  railProjectHead: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  railProjectName: { fontSize: 14, fontWeight: '600' },
  railProjectFolder: { fontSize: 11.5 },
  railNavList: { padding: 10, gap: 2 },
  railNavItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 9,
    paddingHorizontal: 10,
    paddingVertical: 9,
    borderRadius: 10,
  },
  railNavLabel: { flex: 1, fontSize: 13.5 },
  railNavSummary: { fontSize: 11.5, maxWidth: 64 },
  mainPane: { flex: 1, minWidth: 0 },
  header: {
    height: 50,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerSide: { width: 76, flexDirection: 'row', alignItems: 'center' },
  headerRight: { justifyContent: 'flex-end' },
  backBtn: { flexDirection: 'row', alignItems: 'center', gap: 2, maxWidth: 76 },
  backText: { fontSize: 14, fontWeight: '500', flexShrink: 1 },
  headerTitle: { flex: 1, textAlign: 'center', fontSize: 15, fontWeight: '600' },
  offlineBanner: {
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  offlineText: { fontSize: 12, textAlign: 'center' },
  scroll: { flex: 1 },
  scrollBody: { padding: 16, paddingBottom: 32 },
  scrollBodySplit: { paddingHorizontal: 26, paddingVertical: 20, paddingBottom: 36 },
  overviewRoot: { gap: 18 },
  overviewHero: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 14,
  },
  overviewName: { fontSize: 16, fontWeight: '600' },
  overviewFolder: { fontSize: 12.5, marginTop: 2 },
});
