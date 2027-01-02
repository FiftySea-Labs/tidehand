import { enSharedCatalog, normalizeLocale, translateForShared, type SharedStaticKey } from '@tidehand/i18n';
import { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import { Reicon } from '../../components/Reicon';
import { useAdaptiveLayout } from '../../components/ResponsiveLayout';
import { SafeModal } from '../../components/SafeModal';
import { mobileToast } from '../../components/toast';
import { useModalStepBack } from '../navigation/useModalStepBack';
import { tMobile, type MobileLanguage } from '../../i18n';
import { MOBILE_OVERLAY_COLORS, type MobileTheme } from '../../theme/tokens';
import type { MobileBotSummary } from '../bots/botChatStore';
import { MobileProjectIdentityBadge, resolveMobileProjectIcon } from './MobileProjectPrimitives';
import { MOBILE_PROJECT_ICONS, MOBILE_PROJECT_TONES } from './projectGovernanceClient';
import type {
  MobileHostDirEntry,
  MobileHostDirListResult,
  MobileProjectDirectoryInspection,
  MobileProjectTemplateItem,
} from './projectV3Client';

export function MobileProjectCreateSheet(props: {
  visible: boolean;
  theme: MobileTheme;
  language: MobileLanguage;
  bots: readonly MobileBotSummary[];
  onListHostDirs: (params?: { path?: string }) => Promise<MobileHostDirListResult>;
  onCreateHostDir: (params: { parentPath: string; name: string }) => Promise<{ entry: MobileHostDirEntry }>;
  onInspectDirectory?: (rootPath: string) => Promise<MobileProjectDirectoryInspection | null>;
  onRestoreArchivedProject?: (projectId: string) => Promise<void>;
  onListTemplates: () => Promise<MobileProjectTemplateItem[]>;
  onCreateProject: (params: {
    name: string;
    rootPath: string;
    creationId?: string;
    leadBotId: string;
    templateId?: string;
    focusMode?: string;
    privacyIsolated?: boolean;
    icon?: string;
    color?: string;
    mode?: 'create' | 'import';
    reclaimHistory?: boolean;
  }) => Promise<{ project: { id: string }; reclaimed?: { conversations: number; pdfAnnotationFiles: number } }>;
  onCreated: (projectId: string) => void;
  onClose: () => void;
}) {
  const { theme, language, bots } = props;
  const { width: windowWidth } = useAdaptiveLayout();
  const isWideSheet = windowWidth >= 700;
  const c = theme.colors;
  const activeBots = bots.filter((b) => !b.archived);

  const [step, setStep] = useState<'folder' | 'details'>('folder');
  const [dirState, setDirState] = useState<MobileHostDirListResult | null>(null);
  const [loadingDirs, setLoadingDirs] = useState(false);
  const [selectedPath, setSelectedPath] = useState('');
  const [newFolderName, setNewFolderName] = useState('');
  const [creatingDir, setCreatingDir] = useState(false);
  const [restoringId, setRestoringId] = useState<string | null>(null);

  const [inspection, setInspection] = useState<MobileProjectDirectoryInspection | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [reclaimHistory, setReclaimHistory] = useState(true);

  const [templates, setTemplates] = useState<MobileProjectTemplateItem[]>([]);
  const [templateId, setTemplateId] = useState('blank');
  const [focusMode, setFocusMode] = useState<string | undefined>(undefined);
  const [privacyIsolated, setPrivacyIsolated] = useState(false);
  const [name, setName] = useState('');
  const [icon, setIcon] = useState('folder');
  const [color, setColor] = useState('coral');
  const [leadBotId, setLeadBotId] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const inspectSeqRef = useRef(0);
  const nameManuallyEditedRef = useRef(false);
  const privacyUserTouchedRef = useRef(false);

  const isImportMode = inspection?.kind === 'existing_project';
  const isArchivedHit = inspection?.kind === 'archived_bound' && Boolean(inspection.boundProject);

  const loadDirs = async (targetPath?: string) => {
    setLoadingDirs(true);
    try {
      const res = await props.onListHostDirs(targetPath ? { path: targetPath } : undefined);
      setDirState(res);
    } catch (err) {
      Alert.alert(tMobile(language, 'mobile.projects.addTitle'), err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingDirs(false);
    }
  };

  useEffect(() => {
    if (!props.visible) return;
    inspectSeqRef.current += 1;
    nameManuallyEditedRef.current = false;
    privacyUserTouchedRef.current = false;
    setStep('folder');
    setSelectedPath('');
    setInspection(null);
    setInspecting(false);
    setReclaimHistory(true);
    setRestoringId(null);
    setName('');
    setIcon('folder');
    setColor('coral');
    setTemplateId('blank');
    setFocusMode(undefined);
    setPrivacyIsolated(false);
    setNewFolderName('');
    setLeadBotId(activeBots[0]?.id ?? '');
    void loadDirs();
    void props
      .onListTemplates()
      .then((list) => setTemplates(list))
      .catch(() => setTemplates([{ id: 'blank', name: 'Blank' }]));
  }, [props.visible]);

  const handleRestoreArchived = async (projectId: string) => {
    if (!props.onRestoreArchivedProject || restoringId) return;
    setRestoringId(projectId);
    try {
      await props.onRestoreArchivedProject(projectId);
      mobileToast.success(tMobile(language, 'mobile.projects.projectRestoredToast'));
      props.onClose();
      props.onCreated(projectId);
    } catch (err) {
      Alert.alert(
        tMobile(language, 'mobile.projects.unarchiveProject'),
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      setRestoringId(null);
    }
  };

  const handleSelectBindablePath = (path: string, entryHint?: MobileHostDirEntry) => {
    const seq = ++inspectSeqRef.current;
    nameManuallyEditedRef.current = false;
    privacyUserTouchedRef.current = false;
    setSelectedPath(path);
    setInspection(null);
    setReclaimHistory(true);
    const leaf = path.replace(/\\/g, '/').split('/').filter(Boolean).pop() ?? '';
    const initialName = entryHint?.manifestName?.trim() || leaf;
    setName(initialName);
    setIcon(entryHint?.manifestIcon?.trim() || 'folder');
    setColor(entryHint?.manifestColor?.trim() || 'coral');
    setPrivacyIsolated(false);
    setTemplateId('blank');
    setFocusMode(undefined);
    setStep('details');

    if (props.onInspectDirectory) {
      setInspecting(true);
      void props
        .onInspectDirectory(path)
        .then((res) => {
          if (seq !== inspectSeqRef.current || !res) return;
          setInspection(res);
          if (res.kind === 'existing_project') {
            const p = res.manifestPreview;
            const suggestedName = p?.name || res.reclaimable?.previousName || res.folderLabel;
            if (suggestedName && !nameManuallyEditedRef.current) setName(suggestedName);
            if (p?.icon && MOBILE_PROJECT_ICONS.includes(p.icon as (typeof MOBILE_PROJECT_ICONS)[number])) {
              setIcon(p.icon);
            }
            if (p?.color && MOBILE_PROJECT_TONES.includes(p.color as (typeof MOBILE_PROJECT_TONES)[number])) {
              setColor(p.color);
            }
            if (!privacyUserTouchedRef.current) {
              setPrivacyIsolated(p?.privacyIsolated === true);
            }
            const prevBotId = res.reclaimable?.previousLeadBotId;
            if (prevBotId && res.reclaimable?.previousLeadBotExists && activeBots.some((b) => b.id === prevBotId)) {
              setLeadBotId(prevBotId);
            }
          }
        })
        .catch(() => {
          if (seq !== inspectSeqRef.current) return;
          setInspection(null);
        })
        .finally(() => {
          if (seq === inspectSeqRef.current) setInspecting(false);
        });
    }
  };

  const handleCreateSubfolder = async () => {
    const clean = newFolderName.trim();
    if (!clean || !dirState?.currentPath || creatingDir) return;
    setCreatingDir(true);
    try {
      const res = await props.onCreateHostDir({ parentPath: dirState.currentPath, name: clean });
      setNewFolderName('');
      await loadDirs(dirState.currentPath);
      if (res.entry.canBind) {
        handleSelectBindablePath(res.entry.path, res.entry);
      }
    } catch (err) {
      Alert.alert(tMobile(language, 'mobile.projects.newFolder'), err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingDir(false);
    }
  };

  const creation = useRef<{ key: string; id: string } | null>(null);
  const handleSubmit = async () => {
    if (inspecting) return;
    if (isArchivedHit && inspection?.boundProject) {
      await handleRestoreArchived(inspection.boundProject.id);
      return;
    }
    const cleanName = name.trim();
    if (!cleanName || !selectedPath || !leadBotId || submitting) return;
    setSubmitting(true);
    try {
      const hasReclaimable = Boolean(
        inspection?.reclaimable &&
          (inspection.reclaimable.conversationCount > 0 || inspection.reclaimable.pdfAnnotationFilesCount > 0),
      );
      const shouldReclaim = isImportMode && reclaimHistory && hasReclaimable;
      const includePrivacyField = inspection !== null || privacyUserTouchedRef.current || privacyIsolated;
      const key = JSON.stringify([
        selectedPath,
        cleanName,
        leadBotId,
        isImportMode ? 'import' : templateId,
        isImportMode ? undefined : focusMode,
        includePrivacyField ? privacyIsolated : undefined,
        shouldReclaim,
      ]);
      if (creation.current?.key !== key)
        creation.current = { key, id: 'create-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2) };
      const res = await props.onCreateProject({
        creationId: creation.current.id,
        name: cleanName,
        rootPath: selectedPath,
        leadBotId,
        ...(isImportMode
          ? { mode: 'import' as const, reclaimHistory: shouldReclaim }
          : {
              templateId,
              ...(templateId !== 'blank' && focusMode ? { focusMode } : {}),
            }),
        ...(includePrivacyField ? { privacyIsolated } : {}),
        icon,
        color,
      });
      mobileToast.success(
        tMobile(
          language,
          isImportMode ? 'mobile.projects.projectImportedToast' : 'mobile.projects.projectCreatedToast',
        ),
      );
      props.onClose();
      props.onCreated(res.project.id);
    } catch (err) {
      Alert.alert(
        tMobile(language, isImportMode ? 'mobile.projects.importTitle' : 'mobile.projects.createTitle'),
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      setSubmitting(false);
    }
  };

  const hasReclaimableAssets = Boolean(
    isImportMode &&
      inspection?.reclaimable &&
      (inspection.reclaimable.conversationCount > 0 || inspection.reclaimable.pdfAnnotationFilesCount > 0),
  );

  const headerTitle =
    step === 'folder'
      ? tMobile(language, 'mobile.projects.pickHostFolderTitle')
      : isArchivedHit
        ? tMobile(language, 'mobile.projects.archivedDirBadge')
        : isImportMode
          ? tMobile(language, 'mobile.projects.importTitle')
          : tMobile(language, 'mobile.projects.createTitle');

  const handleRequestClose = useModalStepBack({
    canStepBack: step === 'details',
    onStepBack: () => setStep('folder'),
    onClose: props.onClose,
    busy: submitting,
  });

  return (
    <SafeModal visible={props.visible} transparent animationType="fade" onRequestClose={handleRequestClose}>
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        style={[
          styles.backdrop,
          isWideSheet ? styles.backdropCentered : null,
          { backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet },
        ]}
      >
        <Pressable style={StyleSheet.absoluteFill} onPress={props.onClose} />
        <View
          style={[
            styles.card,
            isWideSheet ? styles.cardWide : null,
            { backgroundColor: c.surfaceL3, borderColor: c.fieldBorder },
          ]}
        >
          <View style={[styles.head, { borderBottomColor: c.border }]}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              {step === 'details' ? (
                <Pressable
                  onPress={() => setStep('folder')}
                  hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel={tMobile(language, 'mobile.onboarding.voyage.previous')}
                >
                  <Reicon name="back" color={c.text} size={15} boxSize={18} />
                </Pressable>
              ) : null}
              <Text style={[styles.title, { color: c.text }]}>{headerTitle}</Text>
            </View>
            <Pressable
              onPress={props.onClose}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={tMobile(language, 'mobile.projects.close')}
            >
              <Reicon name="x" color={c.muted} size={16} boxSize={20} />
            </Pressable>
          </View>

          {step === 'folder' ? (
            <View style={styles.bodyWrap}>
              {(dirState?.roots?.length ?? 0) > 0 ? (
                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipRow}>
                  {dirState?.roots.map((r) => (
                    <Pressable
                      key={r.path}
                      onPress={() => void loadDirs(r.path)}
                      testID={`projectCreate.root.${r.name}`}
                      style={[
                        styles.chip,
                        {
                          backgroundColor: dirState.currentPath === r.path ? c.selected : c.surfaceL2,
                          borderColor: c.border,
                        },
                      ]}
                    >
                      <Text style={[styles.chipText, { color: c.text }]}>{r.name}</Text>
                    </Pressable>
                  ))}
                </ScrollView>
              ) : null}

              <View style={styles.pathBar}>
                {dirState?.parentPath ? (
                  <Pressable
                    onPress={() => void loadDirs(dirState.parentPath!)}
                    style={[styles.pathBtn, { backgroundColor: c.surfaceL2, borderColor: c.border }]}
                  >
                    <Reicon name="back" color={c.text} size={13} boxSize={16} />
                    <Text style={[styles.pathText, { color: c.text }]} numberOfLines={1}>
                      {dirState.currentPath}
                    </Text>
                  </Pressable>
                ) : (
                  <Text style={[styles.meta, { color: c.muted, flex: 1 }]} numberOfLines={1}>
                    {dirState?.currentPath ?? ''}
                  </Text>
                )}
                {dirState?.canBindCurrent ? (
                  <Pressable
                    onPress={() => handleSelectBindablePath(dirState.currentPath)}
                    style={[styles.ctaBtn, { backgroundColor: c.ctaNeutral }]}
                    testID="projectCreate.useCurrentFolder"
                  >
                    <Text style={[styles.ctaText, { color: c.onCtaNeutral }]}>
                      {tMobile(language, 'mobile.projects.selectThisFolder')}
                    </Text>
                  </Pressable>
                ) : null}
              </View>

              <View style={styles.newDirRow}>
                <TextInput
                  value={newFolderName}
                  onChangeText={setNewFolderName}
                  placeholder={tMobile(language, 'mobile.projects.newHostFolderPlaceholder')}
                  placeholderTextColor={c.muted}
                  style={[
                    styles.input,
                    { flex: 1, backgroundColor: c.surfaceL2, borderColor: c.fieldBorder, color: c.text },
                  ]}
                />
                <Pressable
                  disabled={!newFolderName.trim() || creatingDir}
                  onPress={() => void handleCreateSubfolder()}
                  style={[
                    styles.ghostBtn,
                    {
                      borderColor: c.border,
                      backgroundColor: c.surfaceL2,
                      opacity: !newFolderName.trim() || creatingDir ? 0.5 : 1,
                    },
                  ]}
                  testID="projectCreate.createHostDir"
                >
                  <Text style={[styles.chipText, { color: c.text }]}>
                    + {tMobile(language, 'mobile.projects.newFolder')}
                  </Text>
                </Pressable>
              </View>

              {loadingDirs ? (
                <View style={styles.loadingWrap}>
                  <ActivityIndicator color={c.accent} />
                </View>
              ) : (dirState?.entries ?? []).length === 0 ? (
                <View style={styles.emptyDirWrap}>
                  <Text style={[styles.meta, { color: c.muted, textAlign: 'center' }]}>
                    {tMobile(language, 'mobile.projects.noSubfolders')}
                  </Text>
                </View>
              ) : (
                <ScrollView style={styles.list} contentContainerStyle={styles.listPad}>
                  {(dirState?.entries ?? []).map((entry) => {
                    const isExistingConfig = Boolean(entry.hasTidehandManifest && entry.canBind);
                    const isArchivedEntry = Boolean(entry.archivedProjectId);
                    const metaParts = [
                      entry.alreadyBoundProjectId ? tMobile(language, 'mobile.projects.alreadyBound') : null,
                      isArchivedEntry ? tMobile(language, 'mobile.projects.archivedDirBadge') : null,
                      isExistingConfig ? tMobile(language, 'mobile.projects.existingConfigBadge') : null,
                      isExistingConfig && (entry.reclaimableConversationCount ?? 0) > 0
                        ? tMobile(language, 'mobile.projects.reclaimableCountShort', {
                            count: entry.reclaimableConversationCount ?? 0,
                          })
                        : null,
                      !entry.alreadyBoundProjectId && !isArchivedEntry && !isExistingConfig && entry.hasGit
                        ? 'Git'
                        : null,
                      !entry.alreadyBoundProjectId && !isArchivedEntry && !isExistingConfig && entry.isObsidian
                        ? 'Obsidian'
                        : null,
                    ].filter(Boolean);
                    const metaColor = isExistingConfig ? c.success : isArchivedEntry ? c.warning : c.muted;

                    return (
                      <View
                        key={entry.path}
                        style={[
                          styles.dirRow,
                          {
                            backgroundColor: isExistingConfig || isArchivedEntry ? c.surfaceL3 : c.surfaceL2,
                            borderColor: c.border,
                          },
                        ]}
                      >
                        <Pressable
                          onPress={() => void loadDirs(entry.path)}
                          style={styles.dirMain}
                          testID={`projectCreate.dir.${entry.name}`}
                        >
                          <Reicon
                            name={isArchivedEntry ? 'archive' : 'folder'}
                            color={isExistingConfig ? c.text : c.textSecondary}
                            size={15}
                            boxSize={18}
                          />
                          <View style={{ flex: 1, minWidth: 0 }}>
                            <Text style={[styles.rowTitle, { color: c.text }]} numberOfLines={1}>
                              {entry.name}
                            </Text>
                            {metaParts.length > 0 ? (
                              <Text style={[styles.meta, { color: metaColor }]} numberOfLines={1}>
                                {metaParts.join(' · ')}
                              </Text>
                            ) : null}
                          </View>
                        </Pressable>
                        {isArchivedEntry && props.onRestoreArchivedProject ? (
                          <Pressable
                            disabled={restoringId === entry.archivedProjectId}
                            onPress={() => void handleRestoreArchived(entry.archivedProjectId!)}
                            style={[styles.selectPill, { borderColor: c.fieldBorder }]}
                            testID={`projectCreate.restore.${entry.name}`}
                          >
                            <Text style={[styles.chipText, { color: c.text }]}>
                              {tMobile(language, 'mobile.projects.restoreActionPill')}
                            </Text>
                          </Pressable>
                        ) : entry.canBind ? (
                          <Pressable
                            onPress={() => handleSelectBindablePath(entry.path, entry)}
                            style={[
                              styles.selectPill,
                              isExistingConfig
                                ? { backgroundColor: c.ctaNeutral, borderColor: c.ctaNeutral }
                                : { borderColor: c.border },
                            ]}
                            testID={`projectCreate.select.${entry.name}`}
                          >
                            <Text style={[styles.chipText, { color: isExistingConfig ? c.onCtaNeutral : c.text }]}>
                              {tMobile(
                                language,
                                isExistingConfig ? 'mobile.projects.importActionPill' : 'mobile.projects.newActionPill',
                              )}
                            </Text>
                          </Pressable>
                        ) : null}
                      </View>
                    );
                  })}
                </ScrollView>
              )}
            </View>
          ) : (
            <>
              <ScrollView
                style={styles.scroll}
                contentContainerStyle={styles.bodyWrap}
                keyboardShouldPersistTaps="handled"
              >
                <Text style={[styles.meta, { color: c.muted }]} numberOfLines={1}>
                  {selectedPath}
                </Text>

                {inspecting ? (
                  <View style={{ paddingVertical: 8, alignItems: 'center' }}>
                    <ActivityIndicator size="small" color={c.accent} />
                  </View>
                ) : null}

                {isArchivedHit && inspection?.boundProject ? (
                  <View style={[styles.l1Rail, { borderLeftColor: c.warning }]}>
                    <Text style={[styles.rowTitle, { color: c.text }]}>{inspection.boundProject.name}</Text>
                    <Text style={[styles.meta, { color: c.muted }]}>
                      {tMobile(language, 'mobile.projects.archivedFoundDesc', {
                        name: inspection.boundProject.name,
                      })}
                    </Text>
                  </View>
                ) : (
                  <>
                    {isImportMode ? (
                      <View style={[styles.l1Rail, { borderLeftColor: c.success }]} testID="projectCreate.importBanner">
                        <Text style={[styles.rowTitle, { color: c.text }]}>
                          {tMobile(language, 'mobile.projects.importDetectedHeading')}
                        </Text>
                        <Text style={[styles.meta, { color: c.muted }]}>
                          {[
                            inspection?.resolvedInstructionsFile ?? null,
                            (inspection?.memoryFileCount ?? 0) > 0
                              ? tMobile(language, 'mobile.projects.importAssetMemories', {
                                  count: inspection!.memoryFileCount,
                                })
                              : null,
                            (inspection?.manifestPreview?.actionsCount ?? 0) > 0
                              ? tMobile(language, 'mobile.projects.importAssetActions', {
                                  count: inspection!.manifestPreview!.actionsCount ?? 0,
                                })
                              : null,
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </Text>
                      </View>
                    ) : null}

                    <View style={styles.identityRow}>
                      <MobileProjectIdentityBadge
                        theme={theme}
                        projectId="new-project"
                        icon={icon}
                        color={color}
                        templateId={templateId}
                        size="lg"
                      />
                      <TextInput
                        value={name}
                        onChangeText={(nextText) => {
                          nameManuallyEditedRef.current = Boolean(nextText.trim());
                          setName(nextText);
                        }}
                        placeholder={tMobile(language, 'mobile.projects.projectName')}
                        placeholderTextColor={c.muted}
                        style={[
                          styles.input,
                          { flex: 1, backgroundColor: c.surfaceL2, borderColor: c.fieldBorder, color: c.text },
                        ]}
                      />
                    </View>

                    {!isImportMode ? (
                      <>
                        <Text style={[styles.label, { color: c.muted }]}>
                          {tMobile(language, 'mobile.projects.templateLabel')}
                        </Text>
                        <View style={styles.chipWrap}>
                          {(templates.length > 0 ? templates : [{ id: 'blank', name: 'Blank' }]).map((tpl) => {
                            const displayName =
                              tpl.nameKey && Object.hasOwn(enSharedCatalog, tpl.nameKey)
                                ? translateForShared(normalizeLocale(language))(tpl.nameKey as SharedStaticKey)
                                : tpl.name;
                            return (
                              <Pressable
                                key={tpl.id}
                                onPress={() => {
                                  setTemplateId(tpl.id);
                                  const defMode = tpl.focusModes?.find((m) => m.isDefault) ?? tpl.focusModes?.[0];
                                  setFocusMode(defMode?.id);
                                  setPrivacyIsolated(defMode?.privacyIsolated === true);
                                  if (tpl.icon) setIcon(tpl.icon);
                                  if (tpl.color) setColor(tpl.color);
                                }}
                                style={[
                                  styles.chip,
                                  {
                                    backgroundColor: templateId === tpl.id ? c.selected : c.surfaceL2,
                                    borderColor: c.border,
                                  },
                                ]}
                              >
                                <Text style={[styles.chipText, { color: c.text }]}>{displayName}</Text>
                              </Pressable>
                            );
                          })}
                        </View>
                        {(() => {
                          const activeTpl = templates.find((item) => item.id === templateId);
                          const desc =
                            activeTpl && activeTpl.id !== 'blank'
                              ? activeTpl.descriptionKey && Object.hasOwn(enSharedCatalog, activeTpl.descriptionKey)
                                ? translateForShared(normalizeLocale(language))(
                                    activeTpl.descriptionKey as SharedStaticKey,
                                  )
                                : activeTpl.description
                              : undefined;
                          if (!desc) return null;
                          return (
                            <View
                              style={{
                                borderLeftWidth: 1.5,
                                borderLeftColor: c.fieldBorder,
                                paddingLeft: 10,
                                marginTop: -2,
                                marginBottom: 4,
                              }}
                            >
                              <Text style={[styles.meta, { color: c.muted }]}>{desc}</Text>
                            </View>
                          );
                        })()}

                        {(() => {
                          const activeTpl = templates.find((item) => item.id === templateId);
                          const modes = activeTpl?.focusModes ?? [];
                          if (modes.length <= 1) return null;
                          return (
                            <View style={{ gap: 6, marginTop: 4 }}>
                              <Text style={[styles.label, { color: c.muted }]}>
                                {tMobile(language, 'mobile.projects.settingsFocusMode')}
                              </Text>
                              <View style={styles.chipWrap}>
                                {modes.map((m) => {
                                  const modeLabel =
                                    m.labelKey && Object.hasOwn(enSharedCatalog, m.labelKey)
                                      ? translateForShared(normalizeLocale(language))(m.labelKey as SharedStaticKey)
                                      : m.label;
                                  const active = (focusMode ?? modes.find((x) => x.isDefault)?.id) === m.id;
                                  return (
                                    <Pressable
                                      key={m.id}
                                      testID={`projectCreate.focusMode.${m.id}`}
                                      onPress={() => {
                                        setFocusMode(m.id);
                                        setPrivacyIsolated(m.privacyIsolated === true);
                                      }}
                                      style={[
                                        styles.chip,
                                        {
                                          backgroundColor: active ? c.selected : c.surfaceL2,
                                          borderColor: c.border,
                                        },
                                      ]}
                                    >
                                      <Text style={[styles.chipText, { color: c.text }]}>{modeLabel}</Text>
                                    </Pressable>
                                  );
                                })}
                              </View>
                            </View>
                          );
                        })()}
                      </>
                    ) : null}

                    <Text style={[styles.label, { color: c.muted }]}>
                      {tMobile(language, 'mobile.projects.identityColor')}
                    </Text>
                    <View style={styles.chipWrap}>
                      {MOBILE_PROJECT_TONES.map((tone) => {
                        const pal = theme.avatarTones[tone] ?? theme.avatarTones.coral;
                        const selected = color === tone;
                        return (
                          <Pressable
                            key={tone}
                            onPress={() => setColor(tone)}
                            style={[
                              styles.toneDot,
                              {
                                backgroundColor: pal.bg,
                                borderColor: selected ? c.text : c.border,
                                borderWidth: selected ? 2 : 1,
                              },
                            ]}
                          />
                        );
                      })}
                    </View>

                    <Text style={[styles.label, { color: c.muted }]}>
                      {tMobile(language, 'mobile.projects.identityIcon')}
                    </Text>
                    <View style={styles.chipWrap}>
                      {MOBILE_PROJECT_ICONS.map((ic) => (
                        <Pressable
                          key={ic}
                          onPress={() => setIcon(ic)}
                          style={[
                            styles.iconChoice,
                            {
                              backgroundColor: icon === ic ? c.selected : c.surfaceL2,
                              borderColor: icon === ic ? c.text : c.border,
                            },
                          ]}
                        >
                          <Reicon name={resolveMobileProjectIcon(ic)} color={c.text} size={15} boxSize={18} />
                        </Pressable>
                      ))}
                    </View>

                    <Text style={[styles.label, { color: c.muted }]}>
                      {tMobile(language, 'mobile.projects.leadBotLabel')}
                    </Text>
                    <ScrollView
                      horizontal
                      showsHorizontalScrollIndicator={false}
                      contentContainerStyle={styles.chipRow}
                    >
                      {activeBots.map((b) => (
                        <Pressable
                          key={b.id}
                          onPress={() => setLeadBotId(b.id)}
                          style={[
                            styles.chip,
                            { backgroundColor: leadBotId === b.id ? c.selected : c.surfaceL2, borderColor: c.border },
                          ]}
                        >
                          <Text style={[styles.chipText, { color: c.text }]}>{b.name}</Text>
                        </Pressable>
                      ))}
                    </ScrollView>

                    <View style={[styles.reclaimRow, { borderTopColor: c.border }]}>
                      <View style={{ flex: 1, gap: 2 }}>
                        <Text style={[styles.rowTitle, { color: c.text }]}>
                          {tMobile(language, 'mobile.projects.privacyIsolatedLabel')}
                        </Text>
                        <Text style={[styles.meta, { color: c.muted }]}>
                          {tMobile(language, 'mobile.projects.privacyIsolatedDesc')}
                        </Text>
                      </View>
                      <Switch
                        value={privacyIsolated}
                        disabled={submitting || inspecting}
                        onValueChange={(next) => {
                          privacyUserTouchedRef.current = true;
                          setPrivacyIsolated(next);
                        }}
                      />
                    </View>

                    {hasReclaimableAssets ? (
                      <View style={[styles.reclaimRow, { borderTopColor: c.border }]}>
                        <View style={{ flex: 1, gap: 2 }}>
                          <Text style={[styles.rowTitle, { color: c.text }]}>
                            {tMobile(language, 'mobile.projects.importReclaimLabel')}
                          </Text>
                          <Text style={[styles.meta, { color: c.muted }]}>
                            {tMobile(language, 'mobile.projects.importReclaimMeta', {
                              conversations: inspection?.reclaimable?.conversationCount ?? 0,
                              annotations: inspection?.reclaimable?.pdfAnnotationFilesCount ?? 0,
                            })}
                          </Text>
                        </View>
                        <Switch value={reclaimHistory} onValueChange={setReclaimHistory} />
                      </View>
                    ) : null}
                  </>
                )}
              </ScrollView>
              <View style={[styles.footer, { borderTopColor: c.border }]}>
                <Pressable
                  disabled={
                    inspecting ||
                    (isArchivedHit ? Boolean(restoringId) : submitting || !name.trim() || !selectedPath || !leadBotId)
                  }
                  onPress={() => void handleSubmit()}
                  style={[
                    styles.submitBtn,
                    {
                      backgroundColor: c.ctaNeutral,
                      opacity:
                        inspecting ||
                        (isArchivedHit
                          ? Boolean(restoringId)
                          : submitting || !name.trim() || !selectedPath || !leadBotId)
                          ? 0.5
                          : 1,
                    },
                  ]}
                  testID="projectCreate.submit"
                >
                  <Text style={[styles.ctaText, { color: c.onCtaNeutral }]}>
                    {isArchivedHit
                      ? tMobile(language, 'mobile.projects.restoreActionPill')
                      : tMobile(
                          language,
                          submitting
                            ? 'mobile.projects.saving'
                            : isImportMode
                              ? 'mobile.projects.importSubmit'
                              : 'mobile.projects.createSubmit',
                        )}
                  </Text>
                </Pressable>
              </View>
            </>
          )}
        </View>
      </KeyboardAvoidingView>
    </SafeModal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, justifyContent: 'flex-end' },
  backdropCentered: { justifyContent: 'center', alignItems: 'center', padding: 24 },
  card: {
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    maxHeight: '86%',
    paddingBottom: 24,
  },
  cardWide: {
    width: '100%',
    maxWidth: 600,
    borderRadius: 20,
  },
  head: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  title: { fontSize: 16, fontWeight: '600' },
  scroll: { maxHeight: 500 },
  bodyWrap: { padding: 16, paddingBottom: 22, gap: 10 },
  footer: {
    paddingHorizontal: 16,
    paddingTop: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  l1Rail: {
    borderLeftWidth: 2,
    paddingLeft: 10,
    paddingVertical: 2,
    gap: 3,
  },
  reclaimRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingTop: 10,
    marginTop: 4,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  chipRow: { gap: 8 },
  chipWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: {
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  chipText: { fontSize: 12.5, fontWeight: '500' },
  pathBar: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  pathBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  pathText: { fontSize: 12, flex: 1 },
  newDirRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  input: {
    height: 38,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    fontSize: 13.5,
  },
  ghostBtn: {
    height: 38,
    paddingHorizontal: 12,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  loadingWrap: { padding: 28, alignItems: 'center', minHeight: 160, justifyContent: 'center' },
  emptyDirWrap: { minHeight: 160, padding: 24, alignItems: 'center', justifyContent: 'center' },
  list: { minHeight: 160, maxHeight: 310 },
  listPad: { gap: 8 },
  dirRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 9,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  dirMain: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 8, minWidth: 0 },
  rowTitle: { fontSize: 13.5, fontWeight: '500' },
  meta: { fontSize: 11.5 },
  selectPill: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  identityRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  label: { fontSize: 12, fontWeight: '600', marginTop: 2 },
  toneDot: { width: 28, height: 28, borderRadius: 14 },
  iconChoice: {
    width: 34,
    height: 34,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  ctaBtn: { paddingHorizontal: 12, paddingVertical: 7, borderRadius: 999 },
  ctaText: { fontSize: 12.5, fontWeight: '600' },
  submitBtn: { alignSelf: 'flex-end', paddingHorizontal: 18, paddingVertical: 10, borderRadius: 999, marginTop: 6 },
});
