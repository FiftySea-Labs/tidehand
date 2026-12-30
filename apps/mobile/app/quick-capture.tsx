import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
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
import { type Href, useLocalSearchParams, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useShallow } from 'zustand/react/shallow';
import { useAppLockLocked } from '../src/components/AppLockGate';
import { Reicon } from '../src/components/Reicon';
import { SafeModal } from '../src/components/SafeModal';
import { mobileToast } from '../src/components/toast';
import { useRemoteActions } from '../src/context/RemoteAppContext';
import { MobileProjectAudioRecorderSheet } from '../src/features/projects/MobileProjectAudioRecorderSheet';
import { MobileSlidingSegmentedControl } from '../src/features/projects/MobileProjectPrimitives';
import type { MobileProjectSummary } from '../src/features/projects/projectClient';
import { hasProjectsV7Capability } from '../src/features/projects/projectMediaClient';
import { resolveProjectCacheFence } from '../src/features/projects/projectOfflineCache';
import { OfflineProjectItems } from '../src/features/projects/quick-capture/OfflineProjectItems';
import { scanAndImportProjectDocument } from '../src/features/projects/quick-capture/projectScannerService';
import {
  listQuickCaptureWritableProjects,
  resolveQuickCaptureTargetProject,
  shouldAutoLaunchQuickCaptureMode,
  submitQuickCaptureText,
} from '../src/features/projects/quick-capture/quickCaptureActions';
import {
  getQuickCaptureDefaultProjectId,
  markQuickCaptureDoneToday,
  setQuickCaptureDefaultProjectId,
} from '../src/features/projects/quick-capture/widgetSnapshotSync';
import { tMobile } from '../src/i18n';
import { useHostSessionStore, useRosterStore } from '../src/stores/remoteStores';
import { MOBILE_OVERLAY_COLORS } from '../src/theme/tokens';
import { useMobileTheme } from '../src/theme/ThemeProvider';
import type { QuickCaptureDeepLinkMode } from '../src/transport/pairIntentStore';

const VALID_MODES = new Set<QuickCaptureDeepLinkMode>(['daily', 'note', 'voice', 'scan']);

function parseModeParam(raw: string | string[] | undefined): QuickCaptureDeepLinkMode {
  const value = (Array.isArray(raw) ? raw[0] : raw)?.trim().toLowerCase() as QuickCaptureDeepLinkMode | undefined;
  return value && VALID_MODES.has(value) ? value : 'daily';
}

function parseSingleParam(raw: string | string[] | undefined): string {
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' ? value : '';
}

/**
 * OS-level zero-friction Quick Capture screen launched from iOS/Android widgets,
 * Siri App Intents, or `tidehand://quick-capture?mode=daily|note|voice|scan`.
 *
 * Works immediately during cold-start hydration or when the paired Mac is offline/sleeping
 * by routing mutations into the encrypted `projectOfflineQueue`.
 */
export default function QuickCaptureScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{ mode?: string; projectId?: string; text?: string }>();
  const { theme } = useMobileTheme();
  const c = theme.colors;

  const {
    appendProjectFile,
    createProjectEntry,
    uploadProjectFile,
    transcribeProjectAudio,
    analyzeProjectImagesBatch,
  } = useRemoteActions();

  const { bootReady, language, activeHost, effectiveAcl, hostCapabilities, connectionState, hydrationState } =
    useHostSessionStore(
      useShallow((s) => ({
        bootReady: s.bootReady,
        language: s.language,
        activeHost: s.activeHost,
        effectiveAcl: s.effectiveAcl,
        hostCapabilities: s.hostCapabilities,
        connectionState: s.connectionState,
        hydrationState: s.hydrationState,
      })),
    );
  const appLocked = useAppLockLocked();
  const projects = useRosterStore((s) => s.projects);

  const initialMode = parseModeParam(params.mode);
  const requestedProjectId = parseSingleParam(params.projectId).trim() || null;
  const initialText = parseSingleParam(params.text).replace(/\0/g, '').slice(0, 2000);

  const [mode, setMode] = useState<QuickCaptureDeepLinkMode>(initialMode);
  const [text, setText] = useState(initialText);
  const [manualProjectId, setManualProjectId] = useState<string | null>(requestedProjectId);
  const [projectPickerOpen, setProjectPickerOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [scanFormat, setScanFormat] = useState<'images' | 'pdf'>('images');
  const [scanAutoOcr, setScanAutoOcr] = useState(true);
  const [scanProgress, setScanProgress] = useState<{ fileName: string; percent: number } | null>(null);
  const [voiceRecorderOpen, setVoiceRecorderOpen] = useState(false);

  const pendingDeepLinkAutoLaunchRef = useRef<'voice' | 'scan' | null>(
    initialMode === 'voice' || initialMode === 'scan' ? initialMode : null,
  );

  // Sync incoming deep-link parameter updates if the route is already mounted.
  useEffect(() => {
    const nextMode = parseModeParam(params.mode);
    setMode(nextMode);
    const nextProjectId = parseSingleParam(params.projectId).trim() || null;
    if (nextProjectId) setManualProjectId(nextProjectId);
    const nextText = parseSingleParam(params.text).replace(/\0/g, '').slice(0, 2000);
    if (nextText) setText(nextText);
    pendingDeepLinkAutoLaunchRef.current = nextMode === 'voice' || nextMode === 'scan' ? nextMode : null;
  }, [params.mode, params.projectId, params.text]);

  const handleModeChange = useCallback((nextMode: QuickCaptureDeepLinkMode) => {
    // Manual segmented control switches never hijack the screen with auto-launch.
    pendingDeepLinkAutoLaunchRef.current = null;
    setMode(nextMode);
  }, []);

  const isOnline = connectionState.kind === 'online';
  const isHydrating = !bootReady || (hydrationState === 'empty' && Boolean(activeHost));
  const supportsV7 = hasProjectsV7Capability(hostCapabilities);
  const cacheFence = useMemo(
    () => resolveProjectCacheFence(activeHost?.hostId, effectiveAcl),
    [activeHost?.hostId, effectiveAcl],
  );

  const writableProjects = useMemo(
    () => listQuickCaptureWritableProjects(projects, effectiveAcl),
    [effectiveAcl, projects],
  );

  const targetProject: MobileProjectSummary | null = useMemo(
    () =>
      resolveQuickCaptureTargetProject({
        projects,
        effectiveAcl,
        requestedProjectId: manualProjectId,
        preferredDefaultProjectId: getQuickCaptureDefaultProjectId(),
      }),
    [effectiveAcl, manualProjectId, projects],
  );

  const modeOptions = useMemo(
    () => [
      { value: 'daily' as const, label: tMobile(language, 'mobile.quickCapture.modeDaily') },
      { value: 'note' as const, label: tMobile(language, 'mobile.quickCapture.modeNote') },
      { value: 'voice' as const, label: tMobile(language, 'mobile.quickCapture.modeVoice') },
      { value: 'scan' as const, label: tMobile(language, 'mobile.quickCapture.modeScan') },
    ],
    [language],
  );

  const navigateDone = useCallback(
    (projectId?: string) => {
      if (router.canGoBack()) {
        router.back();
      } else if (projectId) {
        router.replace(`/projects/${encodeURIComponent(projectId)}` as Href);
      } else {
        router.replace('/(tabs)/projects');
      }
    },
    [router],
  );

  const handleSelectProject = (project: MobileProjectSummary) => {
    setManualProjectId(project.id);
    setProjectPickerOpen(false);
    // Strict privacy fence: never store a privacyIsolated project as the OS widget default.
    if (project.privacyIsolated !== true) {
      setQuickCaptureDefaultProjectId(project.id);
    }
  };

  const handleSaveText = async () => {
    if (!targetProject || !text.trim() || submitting || (mode !== 'daily' && mode !== 'note')) return;
    setSubmitting(true);
    try {
      const outcome = await submitQuickCaptureText({
        mode,
        project: targetProject,
        text,
        isOnline,
        cacheFence,
        appendProjectFile,
        createProjectEntry,
      });
      if (outcome.queuedOffline) {
        mobileToast.success(tMobile(language, 'mobile.quickCapture.queuedOfflineToast'));
      } else if (mode === 'daily') {
        mobileToast.success(tMobile(language, 'mobile.quickCapture.savedDailyToast'));
      } else {
        mobileToast.success(tMobile(language, 'mobile.quickCapture.savedNoteToast', { name: targetProject.name }));
      }
      setText('');
      navigateDone(targetProject.id);
    } catch (err) {
      mobileToast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleStartScan = useCallback(async () => {
    if (appLocked || !targetProject || submitting) return;
    setSubmitting(true);
    try {
      const outcome = await scanAndImportProjectDocument({
        projectId: targetProject.id,
        projectName: targetProject.name,
        targetRelDir: targetProject.inboxDir ?? '',
        isOnline,
        hostId: activeHost?.hostId,
        cacheFence,
        outputFormat: scanFormat,
        uploadProjectFile,
        onProgress: setScanProgress,
      });
      if (outcome.cancelled) return;
      markQuickCaptureDoneToday();

      if (outcome.queuedOffline) {
        mobileToast.success(tMobile(language, 'mobile.projects.scanQueuedOffline'));
        navigateDone(targetProject.id);
        return;
      }

      if (scanFormat === 'images' && scanAutoOcr && supportsV7 && outcome.uploadedRelPaths.length > 0) {
        mobileToast.info(
          tMobile(language, 'mobile.projects.scanSavedAndOcr', { count: outcome.uploadedRelPaths.length }),
        );
        void analyzeProjectImagesBatch({
          projectId: targetProject.id,
          relPaths: outcome.uploadedRelPaths,
          outputMode: 'merged_note',
          language,
        }).then(
          (res) => {
            if (res?.createdNoteRelPath) {
              mobileToast.success(
                tMobile(language, 'mobile.projects.galleryBatchOcrMergedToast', { file: res.createdNoteRelPath }),
              );
            }
          },
          () => {
            // Scanned pages are already uploaded; user can retry OCR from gallery.
          },
        );
      } else {
        mobileToast.success(tMobile(language, 'mobile.projects.savedToProject', { name: targetProject.name }));
      }
      navigateDone(targetProject.id);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === 'CAMERA_PERMISSION_DENIED') {
        mobileToast.error(tMobile(language, 'mobile.quickCapture.cameraPermissionDenied'));
      } else if (msg !== 'TRANSFER_CANCELLED') {
        mobileToast.error(msg);
      }
    } finally {
      setScanProgress(null);
      setSubmitting(false);
    }
  }, [
    activeHost?.hostId,
    analyzeProjectImagesBatch,
    appLocked,
    cacheFence,
    isOnline,
    language,
    navigateDone,
    scanAutoOcr,
    scanFormat,
    submitting,
    supportsV7,
    targetProject,
    uploadProjectFile,
  ]);

  // Auto-open voice recorder or native scanner once when deep-linked directly to `mode=voice` or `mode=scan`,
  // strictly after AppLockGate is unlocked and hydration completes.
  useEffect(() => {
    const action = shouldAutoLaunchQuickCaptureMode({
      appLocked,
      isHydrating,
      hasTargetProject: Boolean(targetProject),
      mode,
      pendingDeepLinkAutoLaunch: pendingDeepLinkAutoLaunchRef.current,
    });
    if (!action) return;
    pendingDeepLinkAutoLaunchRef.current = null;
    if (action === 'voice') {
      setVoiceRecorderOpen(true);
    } else if (action === 'scan') {
      void handleStartScan();
    }
  }, [appLocked, handleStartScan, isHydrating, mode, targetProject]);

  const canSaveText = Boolean(!appLocked && targetProject && text.trim().length > 0 && !submitting);

  return (
    <SafeAreaView style={[styles.root, { backgroundColor: c.background }]} edges={['top', 'bottom']}>
      <View style={[styles.header, { borderBottomColor: c.border }]}>
        <Pressable
          onPress={() => navigateDone()}
          hitSlop={10}
          accessibilityRole="button"
          accessibilityLabel={tMobile(language, 'mobile.projects.close')}
          style={styles.headerBtn}
        >
          <Reicon name="x" color={c.textSecondary} size={18} boxSize={24} />
        </Pressable>
        <Text style={[styles.headerTitle, { color: c.text }]} numberOfLines={1}>
          {tMobile(language, 'mobile.quickCapture.title')}
        </Text>
        <View style={styles.headerBtn} />
      </View>

      <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <ScrollView
          style={styles.flex}
          contentContainerStyle={styles.scrollContent}
          keyboardShouldPersistTaps="handled"
        >
          <MobileSlidingSegmentedControl theme={theme} options={modeOptions} value={mode} onChange={handleModeChange} />

          {/* Status rail for cold-start hydration or offline host */}
          {isHydrating ? (
            <View style={[styles.statusRail, { borderLeftColor: c.accent }]}>
              <ActivityIndicator size="small" color={c.accent} />
              <Text style={[styles.statusRailText, { color: c.textSecondary }]}>
                {tMobile(language, 'mobile.quickCapture.hydratingNotice')}
              </Text>
            </View>
          ) : !isOnline ? (
            <View style={[styles.statusRail, { borderLeftColor: c.fieldBorder }]}>
              <Text style={[styles.statusRailText, { color: c.muted }]}>
                {tMobile(language, 'mobile.quickCapture.offlineNotice')}
              </Text>
            </View>
          ) : null}

          {/* Target Project Selector */}
          <View style={styles.section}>
            <Text style={[styles.sectionLabel, { color: c.muted }]}>
              {tMobile(language, 'mobile.quickCapture.targetProject')}
            </Text>
            {targetProject ? (
              <Pressable
                onPress={() => writableProjects.length > 1 && setProjectPickerOpen(true)}
                style={[styles.projectRow, { backgroundColor: c.surfaceL2, borderColor: c.fieldBorder }]}
              >
                <Reicon
                  name={targetProject.privacyIsolated ? 'lock' : 'folder'}
                  color={c.textSecondary}
                  size={15}
                  boxSize={18}
                />
                <Text style={[styles.projectName, { color: c.text }]} numberOfLines={1}>
                  {targetProject.name}
                </Text>
                {writableProjects.length > 1 ? (
                  <Reicon name="chevronDown" color={c.muted} size={14} boxSize={18} />
                ) : null}
              </Pressable>
            ) : (
              <View style={[styles.statusRail, { borderLeftColor: c.warning }]}>
                <Text style={[styles.statusRailText, { color: c.textSecondary }]}>
                  {tMobile(language, 'mobile.quickCapture.noWritableProject')}
                </Text>
              </View>
            )}
            {!appLocked && !isHydrating && targetProject && cacheFence ? (
              <OfflineProjectItems
                key={JSON.stringify([
                  cacheFence.hostId,
                  cacheFence.principalId,
                  cacheFence.aclVersion,
                  targetProject.id,
                ])}
                project={targetProject}
                fence={cacheFence}
                online={isOnline}
              />
            ) : null}
            {targetProject?.privacyIsolated ? (
              <Text style={[styles.helperCaption, { color: c.muted }]}>
                {tMobile(language, 'mobile.quickCapture.privacyIsolatedHiddenHint')}
              </Text>
            ) : null}
          </View>

          {/* Daily / Note Composer */}
          {mode === 'daily' || mode === 'note' ? (
            <View style={styles.section}>
              <TextInput
                multiline
                autoFocus={!appLocked}
                value={text}
                onChangeText={setText}
                placeholder={tMobile(
                  language,
                  mode === 'daily' ? 'mobile.quickCapture.dailyPlaceholder' : 'mobile.quickCapture.notePlaceholder',
                )}
                placeholderTextColor={c.muted}
                textAlignVertical="top"
                style={[
                  styles.composerInput,
                  {
                    backgroundColor: c.surfaceL2,
                    borderColor: c.fieldBorder,
                    color: c.text,
                  },
                ]}
              />
              <Pressable
                disabled={!canSaveText}
                onPress={() => void handleSaveText()}
                style={[
                  styles.primaryBtn,
                  {
                    backgroundColor: c.ctaNeutral,
                    opacity: canSaveText ? 1 : 0.45,
                  },
                ]}
              >
                {submitting ? (
                  <ActivityIndicator size="small" color={c.onCtaNeutral} />
                ) : (
                  <Text style={[styles.primaryBtnText, { color: c.onCtaNeutral }]}>
                    {tMobile(language, isOnline ? 'mobile.quickCapture.save' : 'mobile.quickCapture.saveOffline')}
                  </Text>
                )}
              </Pressable>
            </View>
          ) : null}

          {/* Voice Capture Panel */}
          {mode === 'voice' ? (
            <View style={[styles.actionPanel, { backgroundColor: c.surfaceL2, borderColor: c.fieldBorder }]}>
              <Text style={[styles.actionHint, { color: c.textSecondary }]}>
                {tMobile(language, 'mobile.quickCapture.voiceHint')}
              </Text>
              <Pressable
                disabled={!targetProject}
                onPress={() => setVoiceRecorderOpen(true)}
                style={[styles.primaryBtn, { backgroundColor: c.ctaNeutral, opacity: targetProject ? 1 : 0.45 }]}
              >
                <Reicon name="mic" color={c.onCtaNeutral} size={16} boxSize={18} />
                <Text style={[styles.primaryBtnText, { color: c.onCtaNeutral }]}>
                  {tMobile(language, 'mobile.quickCapture.voiceStartBtn')}
                </Text>
              </Pressable>
            </View>
          ) : null}

          {/* Document Scanner Panel */}
          {mode === 'scan' ? (
            <View style={[styles.actionPanel, { backgroundColor: c.surfaceL2, borderColor: c.fieldBorder }]}>
              <Text style={[styles.actionHint, { color: c.textSecondary }]}>
                {tMobile(language, 'mobile.quickCapture.scanHint')}
              </Text>
              <View style={styles.chipRow}>
                {(
                  [
                    ['images', 'mobile.quickCapture.scanFormatImages'],
                    ['pdf', 'mobile.quickCapture.scanFormatPdf'],
                  ] as const
                ).map(([fmt, key]) => (
                  <Pressable
                    key={fmt}
                    onPress={() => setScanFormat(fmt)}
                    style={[
                      styles.formatChip,
                      {
                        borderColor: c.fieldBorder,
                        backgroundColor: scanFormat === fmt ? c.selected : c.surface,
                      },
                    ]}
                  >
                    <Text style={[styles.formatChipText, { color: c.text }]}>{tMobile(language, key)}</Text>
                  </Pressable>
                ))}
              </View>
              {scanFormat === 'images' && isOnline && supportsV7 ? (
                <View style={styles.switchRow}>
                  <Text style={[styles.switchLabel, { color: c.text }]}>
                    {tMobile(language, 'mobile.quickCapture.scanAutoOcr')}
                  </Text>
                  <Switch value={scanAutoOcr} onValueChange={setScanAutoOcr} />
                </View>
              ) : null}
              {scanProgress ? (
                <Text style={[styles.helperCaption, { color: c.muted }]}>
                  {`${scanProgress.fileName} · ${scanProgress.percent}%`}
                </Text>
              ) : null}
              <Pressable
                disabled={!targetProject || submitting}
                onPress={() => void handleStartScan()}
                style={[
                  styles.primaryBtn,
                  { backgroundColor: c.ctaNeutral, opacity: targetProject && !submitting ? 1 : 0.45 },
                ]}
              >
                {submitting ? (
                  <ActivityIndicator size="small" color={c.onCtaNeutral} />
                ) : (
                  <>
                    <Reicon name="camera" color={c.onCtaNeutral} size={16} boxSize={18} />
                    <Text style={[styles.primaryBtnText, { color: c.onCtaNeutral }]}>
                      {tMobile(language, 'mobile.quickCapture.scanStartBtn')}
                    </Text>
                  </>
                )}
              </Pressable>
            </View>
          ) : null}
        </ScrollView>
      </KeyboardAvoidingView>

      {/* Project Switcher Modal */}
      <SafeModal
        visible={projectPickerOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setProjectPickerOpen(false)}
      >
        <View style={[styles.sheetBackdrop, { backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet }]}>
          <Pressable style={StyleSheet.absoluteFill} onPress={() => setProjectPickerOpen(false)} />
          <View
            style={[
              styles.sheetCard,
              {
                backgroundColor: c.surfaceL3,
                borderColor: c.fieldBorder,
                shadowColor: MOBILE_OVERLAY_COLORS.shadow,
              },
            ]}
          >
            <Text style={[styles.sheetTitle, { color: c.text }]}>
              {tMobile(language, 'mobile.projects.switchProject')}
            </Text>
            <ScrollView style={{ maxHeight: 360 }}>
              {writableProjects.map((project) => (
                <Pressable
                  key={project.id}
                  onPress={() => handleSelectProject(project)}
                  style={[
                    styles.sheetRow,
                    {
                      backgroundColor: project.id === targetProject?.id ? c.selected : 'transparent',
                    },
                  ]}
                >
                  <Reicon
                    name={project.privacyIsolated ? 'lock' : 'folder'}
                    color={c.textSecondary}
                    size={15}
                    boxSize={18}
                  />
                  <Text style={[styles.sheetRowText, { color: c.text }]} numberOfLines={1}>
                    {project.name}
                  </Text>
                </Pressable>
              ))}
            </ScrollView>
          </View>
        </View>
      </SafeModal>

      {/* Voice Recorder Sheet */}
      {targetProject ? (
        <MobileProjectAudioRecorderSheet
          visible={voiceRecorderOpen && !appLocked}
          theme={theme}
          language={language}
          hostId={activeHost?.hostId ?? 'default'}
          projectId={targetProject.id}
          projectName={targetProject.name}
          targetRelDir={targetProject.inboxDir ?? ''}
          isOnline={isOnline}
          cacheFence={cacheFence}
          onUploadAudio={(p) => uploadProjectFile(p)}
          onTranscribeAudio={(relPath) => transcribeProjectAudio({ projectId: targetProject.id, relPath })}
          onSaved={async () => {
            markQuickCaptureDoneToday();
          }}
          onClose={() => setVoiceRecorderOpen(false)}
        />
      ) : null}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  flex: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerBtn: { width: 32, height: 32, alignItems: 'center', justifyContent: 'center' },
  headerTitle: { fontSize: 16, fontWeight: '600' },
  scrollContent: {
    padding: 16,
    gap: 16,
    maxWidth: 600,
    width: '100%',
    alignSelf: 'center',
  },
  statusRail: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderLeftWidth: 2,
    paddingLeft: 10,
    paddingVertical: 2,
  },
  statusRailText: { flex: 1, fontSize: 12.5, lineHeight: 18 },
  section: { gap: 8 },
  sectionLabel: { fontSize: 12, fontWeight: '600' },
  projectRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 11,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  projectName: { flex: 1, fontSize: 14.5, fontWeight: '500' },
  helperCaption: { fontSize: 12, lineHeight: 17 },
  composerInput: {
    minHeight: 170,
    padding: 14,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    fontSize: 15,
    lineHeight: 22,
  },
  actionPanel: {
    padding: 16,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 12,
  },
  actionHint: { fontSize: 13.5, lineHeight: 20 },
  chipRow: { flexDirection: 'row', gap: 8 },
  formatChip: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  formatChipText: { fontSize: 13, fontWeight: '500' },
  switchRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
  switchLabel: { flex: 1, fontSize: 13.5, fontWeight: '500' },
  primaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    minHeight: 44,
    borderRadius: 999,
    paddingHorizontal: 18,
  },
  primaryBtnText: { fontSize: 14.5, fontWeight: '600' },
  sheetBackdrop: { flex: 1, justifyContent: 'center', padding: 20 },
  sheetCard: {
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 16,
    maxWidth: 420,
    width: '100%',
    alignSelf: 'center',
    shadowOpacity: 0.14,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 8 },
    elevation: 6,
  },
  sheetTitle: { fontSize: 16, fontWeight: '600', marginBottom: 10 },
  sheetRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 10,
    paddingVertical: 10,
    borderRadius: 10,
  },
  sheetRowText: { flex: 1, fontSize: 14, fontWeight: '500' },
});
