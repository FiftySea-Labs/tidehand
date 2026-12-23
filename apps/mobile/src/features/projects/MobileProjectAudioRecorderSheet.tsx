import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Switch, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Reicon } from '../../components/Reicon';
import { SafeModal } from '../../components/SafeModal';
import { mobileToast } from '../../components/toast';
import { tMobile, type MobileLanguage } from '../../i18n';
import { MOBILE_OVERLAY_COLORS, type MobileTheme } from '../../theme/tokens';
import { readLocalFileBytes } from '../media/nativeFileIo';
import {
  createProjectAudioRecorderController,
  deleteAudioDraftSafe,
  estimateAacRecordingBytes,
  formatRecordingFileName,
  isNativeProjectAudioRecorderAvailable,
  listRecoverableAudioDrafts,
  PROJECT_AUDIO_WARN_DURATION_SEC,
  type PersistedAudioDraft,
  type ProjectAudioRecorderController,
} from '../media/projectAudioRecorder';
import type { MobileProjectFileUploadParams, MobileProjectFileUploadResult } from '../media/transferClient';
import { formatProjectFileBytes } from './projectMediaClient';
import type { ProjectCacheSecurityFence } from './projectOfflineCache';
import {
  getSharedProjectOfflineQueue,
  rollbackStagedOfflineEntryDir,
  stageOfflineShareFilesToDocumentDir,
} from './projectOfflineQueueRuntime';

type RecorderUiState = 'idle' | 'recording' | 'paused' | 'saving';

const METER_BAR_COUNT = 12;

function formatTimerClock(totalSec: number): string {
  const safe = Math.max(0, Math.floor(totalSec));
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function MobileProjectAudioRecorderSheet(props: {
  visible: boolean;
  theme: MobileTheme;
  language: MobileLanguage;
  hostId: string;
  projectId: string;
  projectName?: string;
  targetRelDir: string;
  isOnline: boolean;
  cacheFence: ProjectCacheSecurityFence | null;
  onUploadAudio: (params: MobileProjectFileUploadParams) => Promise<MobileProjectFileUploadResult>;
  onTranscribeAudio?: (relPath: string) => Promise<unknown>;
  onSaved: () => Promise<void>;
  onClose: () => void;
}) {
  const { theme, language, visible } = props;
  const c = theme.colors;
  const insets = useSafeAreaInsets();
  const nativeAvailable = useMemo(() => isNativeProjectAudioRecorderAvailable(), []);

  const [uiState, setUiState] = useState<RecorderUiState>('idle');
  const [durationSec, setDurationSec] = useState(0);
  const [levels, setLevels] = useState<number[]>(() => Array.from({ length: METER_BAR_COUNT }, () => 0.12));
  const [autoTranscribe, setAutoTranscribe] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [recoveredDraft, setRecoveredDraft] = useState<PersistedAudioDraft | null>(null);
  const controllerRef = useRef<ProjectAudioRecorderController | null>(null);
  const uiStateRef = useRef<RecorderUiState>('idle');
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    uiStateRef.current = uiState;
  }, [uiState]);

  const clearPollTimer = () => {
    if (pollTimerRef.current !== null) {
      clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

  useEffect(() => {
    if (!visible) {
      clearPollTimer();
      const ctrl = controllerRef.current;
      if (ctrl && (uiStateRef.current === 'recording' || uiStateRef.current === 'paused')) {
        void ctrl.cancelAndCleanup();
      }
      setUiState('idle');
      setDurationSec(0);
      setErrorMsg(null);
      return;
    }
    setErrorMsg(null);
    let cancelled = false;
    void listRecoverableAudioDrafts().then((drafts) => {
      if (!cancelled && drafts.length > 0) {
        setRecoveredDraft(drafts[0]!);
      } else if (!cancelled) {
        setRecoveredDraft(null);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [visible]);

  useEffect(() => {
    if (uiState !== 'recording') {
      clearPollTimer();
      return;
    }
    const timer = setInterval(() => {
      const ctrl = controllerRef.current;
      if (!ctrl) return;
      const st = ctrl.pollStatus();
      setDurationSec(st.durationSeconds);
      setLevels((prev) => [...prev.slice(1), st.level]);
    }, 180);
    pollTimerRef.current = timer;
    return () => {
      clearInterval(timer);
      if (pollTimerRef.current === timer) {
        pollTimerRef.current = null;
      }
    };
  }, [uiState]);

  useEffect(
    () => () => {
      clearPollTimer();
      const ctrl = controllerRef.current;
      controllerRef.current = null;
      if (ctrl) {
        void ctrl.cancelAndCleanup();
      }
    },
    [],
  );

  const handleStart = async () => {
    setErrorMsg(null);
    const ctrl = controllerRef.current ?? createProjectAudioRecorderController();
    controllerRef.current = ctrl;
    const res = await ctrl.start();
    if (!res.ok) {
      if (res.reason === 'NATIVE_MODULE_UNAVAILABLE') {
        setErrorMsg(tMobile(language, 'mobile.projects.recordAudioUnavailable'));
      } else if (res.reason === 'PERMISSION_DENIED') {
        setErrorMsg(tMobile(language, 'mobile.projects.recordAudioPermissionDenied'));
      } else {
        setErrorMsg(res.detail || tMobile(language, 'mobile.projects.recordAudioUnavailable'));
      }
      return;
    }
    setDurationSec(0);
    setLevels(Array.from({ length: METER_BAR_COUNT }, () => 0.12));
    setUiState('recording');
  };

  const handleTogglePause = () => {
    const ctrl = controllerRef.current;
    if (!ctrl) return;
    if (uiState === 'recording') {
      ctrl.pause();
      setUiState('paused');
    } else if (uiState === 'paused') {
      ctrl.resume();
      setUiState('recording');
    }
  };

  const persistAudioDraftToProject = async (draft: PersistedAudioDraft) => {
    const fileName = formatRecordingFileName();
    if (props.isOnline) {
      const bytes = await readLocalFileBytes(draft.uri);
      const uploaded = await props.onUploadAudio({
        projectId: props.projectId,
        name: fileName,
        mimeType: 'audio/mp4',
        bytes,
        targetRelDir: props.targetRelDir,
      });
      await deleteAudioDraftSafe(draft.uri);
      await props.onSaved();
      if (autoTranscribe && props.onTranscribeAudio && uploaded?.relPath) {
        mobileToast.info(tMobile(language, 'mobile.projects.recordAudioSavedAndTranscribing'));
        void props.onTranscribeAudio(uploaded.relPath).then(
          () => {
            mobileToast.success(tMobile(language, 'mobile.projects.transcribeDoneToast'));
            void props.onSaved();
          },
          () => {
            // Audio file is safely committed; user can retry transcription from the file viewer.
          },
        );
      } else {
        mobileToast.success(
          tMobile(language, 'mobile.projects.savedToProject', {
            name: props.projectName ?? tMobile(language, 'mobile.projects.title'),
          }),
        );
      }
      return;
    }

    const queue = getSharedProjectOfflineQueue();
    if (!queue || !props.cacheFence?.principalId) {
      throw new Error(tMobile(language, 'mobile.projects.offlineReadOnlyBanner'));
    }
    const entryKey = `rec-${Date.now().toString(36)}`;
    const staged = await stageOfflineShareFilesToDocumentDir({
      hostId: props.hostId,
      entryKey,
      files: [{ id: 'audio-0', name: fileName, mimeType: 'audio/mp4', uri: draft.uri, size: draft.bytes }],
    });
    try {
      await queue.enqueue({
        hostId: props.hostId,
        principalId: props.cacheFence.principalId,
        aclVersion: props.cacheFence.aclVersion,
        projectId: props.projectId,
        projectName: props.projectName,
        kind: 'share_drop',
        parentRelDir: props.targetRelDir,
        files: staged,
        autoTranscribeAfterSync: autoTranscribe,
      });
    } catch (err) {
      await rollbackStagedOfflineEntryDir(props.hostId, entryKey);
      throw err;
    }
    await deleteAudioDraftSafe(draft.uri);
    mobileToast.success(tMobile(language, 'mobile.projects.recordAudioQueuedOffline'));
  };

  const handleSaveRecording = async () => {
    const ctrl = controllerRef.current;
    if (!ctrl || uiState === 'saving') return;
    setUiState('saving');
    setErrorMsg(null);
    let draft: PersistedAudioDraft | null = null;
    try {
      draft = await ctrl.stopAndPersistDraft();
      if (!draft) {
        setUiState('idle');
        return;
      }
      await persistAudioDraftToProject(draft);
      setRecoveredDraft(null);
      setUiState('idle');
      setDurationSec(0);
      props.onClose();
    } catch (err) {
      if (draft) {
        setRecoveredDraft(draft);
      }
      setErrorMsg(err instanceof Error ? err.message : String(err));
      setUiState('idle');
    }
  };

  const handleSaveRecoveredDraft = async () => {
    if (!recoveredDraft || uiState === 'saving') return;
    setUiState('saving');
    setErrorMsg(null);
    try {
      await persistAudioDraftToProject(recoveredDraft);
      setRecoveredDraft(null);
      setUiState('idle');
      props.onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
      setUiState('idle');
    }
  };

  const handleDiscardRecoveredDraft = async () => {
    if (!recoveredDraft) return;
    await deleteAudioDraftSafe(recoveredDraft.uri);
    setRecoveredDraft(null);
  };

  const handleCancel = async () => {
    if (uiState === 'saving') return;
    if (controllerRef.current && (uiState === 'recording' || uiState === 'paused')) {
      await controllerRef.current.cancelAndCleanup();
    }
    setUiState('idle');
    setDurationSec(0);
    setErrorMsg(null);
    props.onClose();
  };

  const estimatedBytes = estimateAacRecordingBytes(durationSec);
  const showLongWarning = durationSec >= PROJECT_AUDIO_WARN_DURATION_SEC;

  return (
    <SafeModal visible={visible} transparent animationType="fade" onRequestClose={() => void handleCancel()}>
      <View style={[styles.backdrop, { backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet }]}>
        <Pressable style={StyleSheet.absoluteFill} onPress={() => void handleCancel()} />
        <View
          style={[
            styles.sheet,
            {
              backgroundColor: c.surfaceL3,
              borderColor: c.fieldBorder,
              shadowColor: MOBILE_OVERLAY_COLORS.shadow,
              paddingBottom: Math.max(24, insets.bottom + 14),
            },
          ]}
        >
          <View style={[styles.grabber, { backgroundColor: c.fieldBorder }]} />
          <View style={[styles.header, { borderBottomColor: c.border }]}>
            <View style={styles.headerTitleWrap}>
              <Reicon name="mic" color={uiState === 'recording' ? c.accent : c.textSecondary} size={16} boxSize={20} />
              <Text style={[styles.title, { color: c.text }]}>
                {tMobile(language, 'mobile.projects.recordAudioTitle')}
              </Text>
            </View>
            <Pressable
              onPress={() => void handleCancel()}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={tMobile(language, 'mobile.projects.close')}
            >
              <Reicon name="x" color={c.muted} size={16} boxSize={20} />
            </Pressable>
          </View>

          {!nativeAvailable ? (
            <View style={[styles.rail, { borderLeftColor: c.warning }]}>
              <Text style={[styles.railText, { color: c.textSecondary }]}>
                {tMobile(language, 'mobile.projects.recordAudioUnavailable')}
              </Text>
            </View>
          ) : null}

          {recoveredDraft && uiState === 'idle' ? (
            <View style={[styles.rail, { borderLeftColor: c.accent }]}>
              <View style={styles.recoveredRow}>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text style={[styles.railText, { color: c.text, fontWeight: '500' }]}>
                    {tMobile(language, 'mobile.projects.recordAudioDraftRecovered')}
                  </Text>
                  <Text style={[styles.subMeta, { color: c.muted }]}>
                    {`${formatTimerClock(recoveredDraft.durationSeconds)} · ${formatProjectFileBytes(recoveredDraft.bytes)}`}
                  </Text>
                </View>
                <Pressable
                  onPress={() => void handleDiscardRecoveredDraft()}
                  style={[styles.smallBtn, { borderColor: c.border }]}
                >
                  <Text style={[styles.smallBtnText, { color: c.textSecondary }]}>
                    {tMobile(language, 'mobile.projects.cancel')}
                  </Text>
                </Pressable>
                <Pressable
                  onPress={() => void handleSaveRecoveredDraft()}
                  style={[styles.smallBtn, { backgroundColor: c.ctaNeutral, borderColor: c.ctaNeutral }]}
                >
                  <Text style={[styles.smallBtnText, { color: c.onCtaNeutral }]}>
                    {tMobile(language, 'mobile.projects.recordAudioSave')}
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : null}

          <View style={styles.meterStage}>
            <Text style={[styles.clock, { color: c.text }]}>{formatTimerClock(durationSec)}</Text>
            <Text style={[styles.subMeta, { color: c.muted }]}>
              {`AAC · 64 kbps · ${formatProjectFileBytes(estimatedBytes)}`}
            </Text>
            <View style={styles.meterBars}>
              {levels.map((lv, idx) => (
                <View
                  key={idx}
                  style={[
                    styles.meterBar,
                    {
                      height: Math.round(6 + lv * 28),
                      backgroundColor: uiState === 'recording' ? c.accent : c.fieldBorder,
                    },
                  ]}
                />
              ))}
            </View>
          </View>

          {showLongWarning ? (
            <View style={[styles.rail, { borderLeftColor: c.warning }]}>
              <Text style={[styles.railText, { color: c.textSecondary }]}>
                {tMobile(language, 'mobile.projects.recordAudioLongWarning')}
              </Text>
            </View>
          ) : null}

          {errorMsg ? (
            <View style={[styles.rail, { borderLeftColor: c.danger }]}>
              <Text style={[styles.railText, { color: c.textSecondary }]}>{errorMsg}</Text>
            </View>
          ) : null}

          <View style={[styles.toggleRow, { borderTopColor: c.border }]}>
            <Text style={[styles.toggleLabel, { color: c.text }]}>
              {tMobile(language, 'mobile.projects.recordAudioAutoTranscribe')}
            </Text>
            <Switch
              value={autoTranscribe}
              onValueChange={setAutoTranscribe}
              disabled={uiState === 'saving'}
              trackColor={{ false: c.quiet, true: c.accent }}
            />
          </View>

          <View style={styles.actionsRow}>
            <Pressable
              disabled={uiState === 'saving'}
              onPress={() => void handleCancel()}
              style={[styles.ghostBtn, { borderColor: c.border, opacity: uiState === 'saving' ? 0.5 : 1 }]}
            >
              <Text style={[styles.ghostText, { color: c.textSecondary }]}>
                {tMobile(language, 'mobile.projects.cancel')}
              </Text>
            </Pressable>

            {uiState === 'idle' ? (
              <Pressable
                disabled={!nativeAvailable}
                onPress={() => void handleStart()}
                style={[styles.ctaBtn, { backgroundColor: c.ctaNeutral, opacity: nativeAvailable ? 1 : 0.45 }]}
                testID="projectAudioRecorder.start"
              >
                <Reicon name="mic" color={c.onCtaNeutral} size={14} boxSize={16} />
                <Text style={[styles.ctaText, { color: c.onCtaNeutral }]}>
                  {tMobile(language, 'mobile.projects.recordAudioStart')}
                </Text>
              </Pressable>
            ) : (
              <>
                <Pressable
                  disabled={uiState === 'saving'}
                  onPress={handleTogglePause}
                  style={[styles.ghostBtn, { borderColor: c.border, opacity: uiState === 'saving' ? 0.5 : 1 }]}
                  testID="projectAudioRecorder.pauseResume"
                >
                  <Reicon name={uiState === 'paused' ? 'play' : 'pause'} color={c.text} size={13} boxSize={16} />
                  <Text style={[styles.ghostText, { color: c.text }]}>
                    {tMobile(
                      language,
                      uiState === 'paused' ? 'mobile.projects.recordAudioResume' : 'mobile.projects.recordAudioPause',
                    )}
                  </Text>
                </Pressable>
                <Pressable
                  disabled={uiState === 'saving'}
                  onPress={() => void handleSaveRecording()}
                  style={[styles.ctaBtn, { backgroundColor: c.ctaNeutral, opacity: uiState === 'saving' ? 0.65 : 1 }]}
                  testID="projectAudioRecorder.save"
                >
                  {uiState === 'saving' ? <ActivityIndicator size="small" color={c.onCtaNeutral} /> : null}
                  <Text style={[styles.ctaText, { color: c.onCtaNeutral }]}>
                    {tMobile(
                      language,
                      uiState === 'saving' ? 'mobile.projects.recordAudioSaving' : 'mobile.projects.recordAudioSave',
                    )}
                  </Text>
                </Pressable>
              </>
            )}
          </View>
        </View>
      </View>
    </SafeModal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, justifyContent: 'flex-end' },
  sheet: {
    width: '100%',
    maxWidth: 520,
    alignSelf: 'center',
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 18,
    paddingTop: 10,
    gap: 14,
    shadowOpacity: 0.14,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: -4 },
    elevation: 8,
  },
  grabber: {
    alignSelf: 'center',
    width: 36,
    height: 4,
    borderRadius: 2,
    marginBottom: 2,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingBottom: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerTitleWrap: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  title: { fontSize: 16, fontWeight: '600' },
  meterStage: { alignItems: 'center', paddingVertical: 10, gap: 6 },
  clock: { fontSize: 36, fontWeight: '600', fontVariant: ['tabular-nums'], letterSpacing: 0.5 },
  subMeta: { fontSize: 12, fontVariant: ['tabular-nums'] },
  meterBars: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    height: 38,
    marginTop: 6,
  },
  meterBar: { width: 4, borderRadius: 2 },
  rail: { borderLeftWidth: 2, paddingLeft: 10, paddingVertical: 2 },
  railText: { fontSize: 12.5, lineHeight: 18 },
  recoveredRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  smallBtn: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  smallBtnText: { fontSize: 12, fontWeight: '500' },
  toggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingTop: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  toggleLabel: { fontSize: 14, fontWeight: '500' },
  actionsRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', gap: 8, paddingTop: 4 },
  ghostBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  ghostText: { fontSize: 13.5, fontWeight: '500' },
  ctaBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 16,
    paddingVertical: 9,
    borderRadius: 999,
  },
  ctaText: { fontSize: 13.5, fontWeight: '600' },
});
