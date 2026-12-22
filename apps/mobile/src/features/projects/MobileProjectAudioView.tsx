import { requireOptionalNativeModule } from 'expo-modules-core';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, AppState, Pressable, StyleSheet, Text, View } from 'react-native';
import { Reicon } from '../../components/Reicon';
import { RichMessageContent } from '../../components/RichMessageContent';
import { mobileToast } from '../../components/toast';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileTheme } from '../../theme/tokens';
import type { MobileProjectFileReadResult } from './projectClient';
import {
  formatProjectFileBytes,
  MAX_MOBILE_MEDIA_STREAM_BYTES,
  parseAudioTranscriptLines,
  type MobileAudioTranscriptLine,
} from './projectMediaClient';
import { formatProjectWikiLinksForPreview, stripProjectFrontmatter } from './projectMarkdownHelpers';

const TRANSCRIPT_WINDOW_PAGE_SIZE = 80;

function findActiveTranscriptLineIndex(lines: readonly MobileAudioTranscriptLine[], playSec: number): number {
  if (playSec <= 0 || lines.length === 0) return -1;
  let best = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const sec = lines[i]?.seconds;
    if (sec !== undefined && sec <= playSec + 0.25) best = i;
  }
  return best;
}

const TranscriptLineRow = memo(function TranscriptLineRow(props: {
  line: MobileAudioTranscriptLine;
  isActive: boolean;
  canSeek: boolean;
  onSeek: (seconds: number) => void;
  colors: {
    selected: string;
    accent: string;
    quiet: string;
    border: string;
    onCtaNeutral: string;
    text: string;
  };
}) {
  const { line, isActive, canSeek, onSeek, colors } = props;
  const handlePress = useCallback(() => {
    if (line.seconds !== undefined) {
      onSeek(line.seconds);
    }
  }, [line.seconds, onSeek]);

  return (
    <Pressable
      disabled={!canSeek}
      onPress={handlePress}
      style={[styles.transcriptRow, isActive ? { backgroundColor: colors.selected } : null]}
    >
      {line.label ? (
        <View
          style={[
            styles.tsPill,
            {
              backgroundColor: isActive ? colors.accent : colors.quiet,
              borderColor: isActive ? colors.accent : colors.border,
            },
          ]}
        >
          <Text style={[styles.tsText, { color: isActive ? colors.onCtaNeutral : colors.accent }]}>{line.label}</Text>
        </View>
      ) : null}
      <Text style={[styles.transcriptText, { color: colors.text }]}>{line.text}</Text>
    </Pressable>
  );
});

interface ExpoVideoAudioBridge {
  useVideoPlayer: typeof import('expo-video').useVideoPlayer;
}

function loadExpoVideoForAudio(): ExpoVideoAudioBridge | null {
  try {
    if (!requireOptionalNativeModule('ExpoVideo')) return null;
    const mod = require('expo-video') as Partial<ExpoVideoAudioBridge>;
    return typeof mod.useVideoPlayer === 'function' ? (mod as ExpoVideoAudioBridge) : null;
  } catch {
    return null;
  }
}

function formatClock(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '00:00';
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

const SPEED_OPTIONS = [1, 1.25, 1.5, 2] as const;

function NativeAudioPlayerBar(props: {
  bridge: ExpoVideoAudioBridge;
  uri: string;
  theme: MobileTheme;
  seekTarget: { seconds: number; seq: number } | null;
  onTimeChange?: (seconds: number) => void;
}) {
  const { bridge, uri, theme, seekTarget, onTimeChange } = props;
  const c = theme.colors;
  const [playing, setPlaying] = useState(false);
  const [speedIdx, setSpeedIdx] = useState(0);
  const [currentSec, setCurrentSec] = useState(0);
  const [durationSec, setDurationSec] = useState(0);

  const player = bridge.useVideoPlayer(uri, (p) => {
    p.loop = false;
  });

  // Pause playback when switching files, unmounting, or backgrounding the app.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state !== 'active') {
        try {
          player.pause();
          setPlaying(false);
        } catch {
          // Ignore pause errors on disposed player.
        }
      }
    });
    return () => {
      sub.remove();
      try {
        player.pause();
      } catch {
        // Ignore cleanup errors.
      }
    };
  }, [player]);

  // Poll progress only while actively playing (syncs once on mount/uri change for initial duration).
  useEffect(() => {
    const sync = () => {
      try {
        const isNowPlaying = Boolean(player.playing);
        const nowSec = Number(player.currentTime) || 0;
        setPlaying(isNowPlaying);
        setCurrentSec(nowSec);
        onTimeChange?.(nowSec);
        setDurationSec(Number(player.duration) || 0);
      } catch {
        // Ignore transient player state reads.
      }
    };
    sync();
    if (!playing) return;
    const timer = setInterval(sync, 400);
    return () => clearInterval(timer);
  }, [onTimeChange, player, playing]);

  useEffect(() => {
    if (!seekTarget) return;
    try {
      player.currentTime = seekTarget.seconds;
      player.play();
      setPlaying(true);
      setCurrentSec(seekTarget.seconds);
      onTimeChange?.(seekTarget.seconds);
    } catch {
      // Ignore seek errors if audio is not ready yet.
    }
  }, [onTimeChange, player, seekTarget]);

  const togglePlay = () => {
    try {
      if (player.playing) {
        player.pause();
        setPlaying(false);
      } else {
        player.play();
        setPlaying(true);
      }
    } catch {
      // Ignore playback toggle errors.
    }
  };

  const stepSeek = (delta: number) => {
    try {
      const next = Math.max(0, Math.min(durationSec || 99999, (Number(player.currentTime) || 0) + delta));
      player.currentTime = next;
      setCurrentSec(next);
      onTimeChange?.(next);
    } catch {
      // Ignore seek errors.
    }
  };

  const cycleSpeed = () => {
    const nextIdx = (speedIdx + 1) % SPEED_OPTIONS.length;
    setSpeedIdx(nextIdx);
    try {
      player.playbackRate = SPEED_OPTIONS[nextIdx]!;
    } catch {
      // Ignore unsupported rate errors.
    }
  };

  const pct = durationSec > 0 ? Math.min(100, Math.max(0, (currentSec / durationSec) * 100)) : 0;

  return (
    <View style={[styles.playerCard, { backgroundColor: c.surfaceL2, borderColor: c.border }]}>
      <View style={styles.playerRow}>
        <Pressable onPress={() => stepSeek(-15)} style={[styles.ctrlBtn, { borderColor: c.border }]}>
          <Text style={[styles.ctrlText, { color: c.textSecondary }]}>-15s</Text>
        </Pressable>
        <Pressable
          onPress={togglePlay}
          style={[styles.playBtn, { backgroundColor: c.ctaNeutral }]}
          testID="projectAudio.playPause"
        >
          <Reicon name={playing ? 'pause' : 'play'} color={c.onCtaNeutral} size={16} boxSize={20} />
        </Pressable>
        <Pressable onPress={() => stepSeek(15)} style={[styles.ctrlBtn, { borderColor: c.border }]}>
          <Text style={[styles.ctrlText, { color: c.textSecondary }]}>+15s</Text>
        </Pressable>
        <View style={styles.progressCol}>
          <View style={[styles.track, { backgroundColor: c.quiet }]}>
            <View style={[styles.trackFill, { backgroundColor: c.accent, width: `${pct}%` }]} />
          </View>
          <View style={styles.timeRow}>
            <Text style={[styles.timeText, { color: c.muted }]}>{formatClock(currentSec)}</Text>
            <Text style={[styles.timeText, { color: c.muted }]}>{formatClock(durationSec)}</Text>
          </View>
        </View>
        <Pressable onPress={cycleSpeed} style={[styles.ctrlBtn, { borderColor: c.border }]}>
          <Text style={[styles.ctrlText, { color: c.text }]}>{SPEED_OPTIONS[speedIdx]}x</Text>
        </Pressable>
      </View>
    </View>
  );
}

export function MobileProjectAudioView(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  file: MobileProjectFileReadResult;
  canEdit: boolean;
  isOnline: boolean;
  transcribeProgress?: {
    relPath: string;
    completedSegments: number;
    totalSegments: number;
    percent: number;
  };
  onDownloadMedia?: (relPath: string, onProgress: (pct: number) => void) => Promise<{ localUri: string }>;
  onTranscribeAudio?: (relPath: string) => Promise<{ companionNotesRelPath: string }>;
  onReadCompanionNotes?: (relPath: string) => Promise<MobileProjectFileReadResult | null>;
  onOpenCompanionNotes?: (relPath: string, exists: boolean) => void;
  onOpenWikiLink?: (target: string) => void;
}) {
  const { theme, language, file, canEdit, isOnline, onDownloadMedia, onTranscribeAudio, onReadCompanionNotes } = props;
  const c = theme.colors;
  const bridge = useMemo(() => loadExpoVideoForAudio(), []);
  const oversized = file.size > MAX_MOBILE_MEDIA_STREAM_BYTES;

  const [localUri, setLocalUri] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [downloadPct, setDownloadPct] = useState(0);
  const [downloadErr, setDownloadErr] = useState<string | null>(null);
  const [transcribing, setTranscribing] = useState(false);
  const [notesRelPath, setNotesRelPath] = useState<string | undefined>(file.capability.companionNotesRelPath);
  const [notesDoc, setNotesDoc] = useState<MobileProjectFileReadResult | null>(null);
  const [seekTarget, setSeekTarget] = useState<{ seconds: number; seq: number } | null>(null);
  const [activeLineIndex, setActiveLineIndex] = useState(-1);
  const [visibleLineCount, setVisibleLineCount] = useState(TRANSCRIPT_WINDOW_PAGE_SIZE);

  useEffect(() => {
    setNotesRelPath(file.capability.companionNotesRelPath);
    setNotesDoc(null);
    setLocalUri(null);
    setDownloadErr(null);
    setSeekTarget(null);
    setActiveLineIndex(-1);
    setVisibleLineCount(TRANSCRIPT_WINDOW_PAGE_SIZE);
  }, [file.relPath, file.capability.companionNotesRelPath]);

  useEffect(() => {
    if (oversized || !onDownloadMedia || !bridge) return;
    let cancelled = false;
    setDownloading(true);
    setDownloadPct(0);
    setDownloadErr(null);
    void onDownloadMedia(file.relPath, (pct) => {
      if (!cancelled) setDownloadPct(pct);
    })
      .then((res) => {
        if (!cancelled) setLocalUri(res.localUri);
      })
      .catch((err) => {
        if (!cancelled) setDownloadErr(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setDownloading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [bridge, file.relPath, onDownloadMedia, oversized]);

  useEffect(() => {
    if (!notesRelPath || !onReadCompanionNotes) return;
    let cancelled = false;
    void onReadCompanionNotes(notesRelPath)
      .then((doc) => {
        if (!cancelled) setNotesDoc(doc);
      })
      .catch(() => {
        if (!cancelled) setNotesDoc(null);
      });
    return () => {
      cancelled = true;
    };
  }, [notesRelPath, onReadCompanionNotes]);

  const transcriptLines = useMemo(() => parseAudioTranscriptLines(notesDoc?.content ?? ''), [notesDoc?.content]);
  const hasTimestampedLines = useMemo(
    () => transcriptLines.some((line) => line.seconds !== undefined),
    [transcriptLines],
  );
  const transcriptLinesRef = useRef(transcriptLines);
  const hasTimestampedLinesRef = useRef(hasTimestampedLines);
  transcriptLinesRef.current = transcriptLines;
  hasTimestampedLinesRef.current = hasTimestampedLines;

  // Only update React state when the highlighted sentence index actually changes (avoids 400ms full-list re-renders).
  const handlePlayerTimeChange = useCallback((nowSec: number) => {
    if (!hasTimestampedLinesRef.current) return;
    const nextIdx = findActiveTranscriptLineIndex(transcriptLinesRef.current, nowSec);
    setActiveLineIndex((prev) => (prev === nextIdx ? prev : nextIdx));
  }, []);

  useEffect(() => {
    if (activeLineIndex >= visibleLineCount) {
      setVisibleLineCount(activeLineIndex + TRANSCRIPT_WINDOW_PAGE_SIZE);
    }
  }, [activeLineIndex, visibleLineCount]);

  const handleSeekToSeconds = useCallback((seconds: number) => {
    setSeekTarget({ seconds, seq: Date.now() });
  }, []);

  const rowColors = useMemo(
    () => ({
      selected: c.selected,
      accent: c.accent,
      quiet: c.quiet,
      border: c.border,
      onCtaNeutral: c.onCtaNeutral,
      text: c.text,
    }),
    [c.accent, c.border, c.onCtaNeutral, c.quiet, c.selected, c.text],
  );

  const visibleTranscriptLines = useMemo(
    () => transcriptLines.slice(0, visibleLineCount),
    [transcriptLines, visibleLineCount],
  );
  const remainingTranscriptCount = Math.max(0, transcriptLines.length - visibleTranscriptLines.length);

  const activeProgress =
    transcribing &&
    props.transcribeProgress &&
    props.transcribeProgress.relPath === file.relPath &&
    props.transcribeProgress.totalSegments > 0
      ? props.transcribeProgress
      : null;

  const handleTranscribe = async () => {
    if (!onTranscribeAudio || transcribing) return;
    setTranscribing(true);
    try {
      const res = await onTranscribeAudio(file.relPath);
      setNotesRelPath(res.companionNotesRelPath);
      if (onReadCompanionNotes) {
        setNotesDoc(await onReadCompanionNotes(res.companionNotesRelPath));
      }
      mobileToast.success(tMobile(language, 'mobile.projects.transcribeDoneToast'));
    } catch (err) {
      Alert.alert(
        tMobile(language, 'mobile.projects.transcribeAudio'),
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      setTranscribing(false);
    }
  };

  return (
    <View style={styles.root}>
      <View style={[styles.headerCard, { backgroundColor: c.surfaceL2, borderColor: c.border }]}>
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text style={[styles.fileTitle, { color: c.text }]} numberOfLines={1}>
            {file.name}
          </Text>
          <Text style={[styles.meta, { color: c.muted }]}>{formatProjectFileBytes(file.size)}</Text>
        </View>
        {canEdit && isOnline && onTranscribeAudio ? (
          <Pressable
            disabled={transcribing}
            onPress={() => void handleTranscribe()}
            style={[styles.ctaBtn, { backgroundColor: c.ctaNeutral, opacity: transcribing ? 0.6 : 1 }]}
            testID="projectAudio.transcribe"
          >
            {transcribing ? (
              <ActivityIndicator size="small" color={c.onCtaNeutral} />
            ) : (
              <Reicon name="mic" color={c.onCtaNeutral} size={13} boxSize={16} />
            )}
            <Text style={[styles.ctaText, { color: c.onCtaNeutral }]}>
              {tMobile(
                language,
                transcribing ? 'mobile.projects.transcribingAudio' : 'mobile.projects.transcribeAudio',
              )}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {activeProgress ? (
        <View style={[styles.noticeRail, { borderLeftColor: c.accent }]}>
          <View style={styles.progressRow}>
            <Text style={[styles.meta, { color: c.textSecondary }]}>
              {tMobile(language, 'mobile.projects.transcribingProgress', {
                completed: activeProgress.completedSegments,
                total: activeProgress.totalSegments,
              })}
            </Text>
            <Text style={[styles.meta, { color: c.text, fontWeight: '600' }]}>{`${activeProgress.percent}%`}</Text>
          </View>
        </View>
      ) : null}

      {oversized ? (
        <View style={[styles.noticeRail, { borderLeftColor: c.warning }]}>
          <Text style={[styles.meta, { color: c.textSecondary }]}>
            {tMobile(language, 'mobile.projects.mediaTooLargeHint')}
          </Text>
        </View>
      ) : downloading ? (
        <View
          style={[styles.playerCard, { backgroundColor: c.surfaceL2, borderColor: c.border, alignItems: 'center' }]}
        >
          <ActivityIndicator size="small" color={c.accent} />
          <Text style={[styles.meta, { color: c.muted }]}>
            {tMobile(language, 'mobile.projects.mediaDownloading', { percent: downloadPct })}
          </Text>
        </View>
      ) : downloadErr ? (
        <View style={[styles.noticeRail, { borderLeftColor: c.danger }]}>
          <Text style={[styles.meta, { color: c.textSecondary }]}>{downloadErr}</Text>
        </View>
      ) : localUri && bridge ? (
        <NativeAudioPlayerBar
          bridge={bridge}
          uri={localUri}
          theme={theme}
          seekTarget={seekTarget}
          onTimeChange={handlePlayerTimeChange}
        />
      ) : null}

      {notesDoc?.content ? (
        <View style={[styles.notesCard, { backgroundColor: c.surfaceL2, borderColor: c.border }]}>
          <View style={styles.notesHead}>
            <Text style={[styles.notesTitle, { color: c.muted }]}>
              {tMobile(language, 'mobile.projects.audioTranscriptTitle')}
            </Text>
            {notesRelPath && props.onOpenCompanionNotes ? (
              <Pressable onPress={() => props.onOpenCompanionNotes?.(notesRelPath, true)}>
                <Text style={[styles.editLink, { color: c.accent }]}>
                  {tMobile(language, 'mobile.projects.openCompanionNotes')}
                </Text>
              </Pressable>
            ) : null}
          </View>
          {hasTimestampedLines ? (
            <View style={styles.transcriptList}>
              {visibleTranscriptLines.map((line, idx) => (
                <TranscriptLineRow
                  key={`${idx}-${line.label ?? 'txt'}`}
                  line={line}
                  isActive={idx === activeLineIndex}
                  canSeek={line.seconds !== undefined && Boolean(localUri)}
                  onSeek={handleSeekToSeconds}
                  colors={rowColors}
                />
              ))}
              {remainingTranscriptCount > 0 ? (
                <Pressable
                  onPress={() => setVisibleLineCount((prev) => prev + TRANSCRIPT_WINDOW_PAGE_SIZE)}
                  style={[styles.loadMoreBtn, { borderColor: c.border }]}
                >
                  <Text style={[styles.loadMoreText, { color: c.accent }]}>
                    {tMobile(language, 'mobile.bots.showMoreLines', { p0: remainingTranscriptCount })}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          ) : (
            <RichMessageContent
              text={formatProjectWikiLinksForPreview(stripProjectFrontmatter(notesDoc.content))}
              language={language}
              selectable
              onOpenWikiLink={props.onOpenWikiLink}
            />
          )}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { gap: 10 },
  headerCard: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    padding: 12,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  fileTitle: { fontSize: 14, fontWeight: '600' },
  meta: { fontSize: 12, fontVariant: ['tabular-nums'] },
  ctaBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 999,
  },
  ctaText: { fontSize: 12, fontWeight: '600' },
  noticeRail: { borderLeftWidth: 2, paddingLeft: 10, paddingVertical: 4 },
  progressRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 },
  playerCard: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
    gap: 8,
  },
  playerRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  playBtn: { width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center' },
  ctrlBtn: {
    paddingHorizontal: 8,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  ctrlText: { fontSize: 11, fontWeight: '600', fontVariant: ['tabular-nums'] },
  progressCol: { flex: 1, gap: 4 },
  track: { height: 4, borderRadius: 2, overflow: 'hidden' },
  trackFill: { height: 4, borderRadius: 2 },
  timeRow: { flexDirection: 'row', justifyContent: 'space-between' },
  timeText: { fontSize: 10, fontVariant: ['tabular-nums'] },
  transcriptList: { gap: 4 },
  transcriptRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    paddingVertical: 6,
    paddingHorizontal: 6,
    borderRadius: 10,
  },
  tsPill: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    marginTop: 1,
  },
  tsText: { fontSize: 11, fontWeight: '600', fontVariant: ['tabular-nums'] },
  transcriptText: { flex: 1, fontSize: 13.5, lineHeight: 20 },
  loadMoreBtn: {
    alignSelf: 'center',
    marginTop: 6,
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  loadMoreText: { fontSize: 12, fontWeight: '500' },
  notesCard: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 14,
    gap: 10,
  },
  notesHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  notesTitle: { fontSize: 11, fontWeight: '600', textTransform: 'uppercase' },
  editLink: { fontSize: 12, fontWeight: '500' },
});
