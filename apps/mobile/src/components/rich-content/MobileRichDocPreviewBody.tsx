import { requireOptionalNativeModule } from 'expo-modules-core';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { Reicon } from '../Reicon';

export interface MobileRichSheetData {
  activeSheet: string;
  sheets: string[];
  rows: string[][];
  truncated?: boolean;
}

export interface MobileRichDocxBlock {
  kind: 'heading' | 'paragraph' | 'table' | 'comment';
  level?: number;
  text?: string;
  author?: string;
  rows?: string[][];
}

export interface MobileRichDocxData {
  paragraphs: string[];
  blocks?: MobileRichDocxBlock[];
  truncated?: boolean;
}

export interface MobileRichPptxSlide {
  index: number;
  title: string;
  lines: string[];
  tables?: string[][][];
  notes?: string;
}

export interface MobileRichPptxData {
  slides: MobileRichPptxSlide[];
  truncated?: boolean;
}

export interface MobileRichEpubBlock {
  kind: 'heading' | 'paragraph' | 'blockquote' | 'list_item' | 'table';
  text?: string;
  rows?: string[][];
  hasHeaderRow?: boolean;
}

export interface MobileRichEpubData {
  title?: string;
  totalChapters: number;
  activeChapter: number;
  chapterTitle?: string;
  blocks: MobileRichEpubBlock[];
  truncated?: boolean;
}

interface ExpoVideoBridge {
  useVideoPlayer: typeof import('expo-video').useVideoPlayer;
}

function loadAudioPlayerBridge(): ExpoVideoBridge | null {
  try {
    if (!requireOptionalNativeModule('ExpoVideo')) return null;
    const mod = require('expo-video') as Partial<ExpoVideoBridge>;
    return typeof mod.useVideoPlayer === 'function' ? (mod as ExpoVideoBridge) : null;
  } catch {
    return null;
  }
}

function formatClock(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '00:00';
  const total = Math.floor(sec);
  const mins = Math.floor(total / 60);
  const rem = total % 60;
  return `${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

function MobileNativeAudioInner(props: { uri: string; name: string; bridge: ExpoVideoBridge }) {
  const { theme } = useMobileTheme();
  const [playing, setPlaying] = useState(false);
  const [currentSec, setCurrentSec] = useState(0);
  const [durationSec, setDurationSec] = useState(0);
  const player = props.bridge.useVideoPlayer(props.uri, (p) => {
    p.loop = false;
    p.timeUpdateEventInterval = 0.25;
  });

  useEffect(() => {
    const subPlay = player.addListener('playingChange', (e: { isPlaying: boolean }) => {
      setPlaying(Boolean(e?.isPlaying));
    });
    const subTime = player.addListener('timeUpdate', (e: { currentTime: number }) => {
      if (typeof e?.currentTime === 'number') setCurrentSec(e.currentTime);
      if (typeof player.duration === 'number' && Number.isFinite(player.duration) && player.duration > 0) {
        setDurationSec(player.duration);
      }
    });
    return () => {
      subPlay.remove();
      subTime.remove();
    };
  }, [player]);

  const progressPct = durationSec > 0 ? Math.max(0, Math.min(100, (currentSec / durationSec) * 100)) : 0;

  return (
    <View style={styles.audioStage}>
      <View style={[styles.audioCard, { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border }]}>
        <Reicon name="fileAudio" color={theme.colors.accent} size={32} boxSize={44} />
        <Text style={[styles.audioTitle, { color: theme.colors.text }]} numberOfLines={2}>
          {props.name}
        </Text>
        <View style={[styles.audioTrack, { backgroundColor: theme.colors.border }]}>
          <View style={[styles.audioFill, { backgroundColor: theme.colors.accent, width: `${progressPct}%` }]} />
        </View>
        <View style={styles.audioTimeRow}>
          <Text style={[styles.audioTime, { color: theme.colors.muted }]}>{formatClock(currentSec)}</Text>
          <Text style={[styles.audioTime, { color: theme.colors.muted }]}>{formatClock(durationSec)}</Text>
        </View>
        <Pressable
          onPress={() => {
            if (playing) player.pause();
            else player.play();
          }}
          style={[styles.playBtn, { backgroundColor: theme.colors.ctaNeutral }]}
        >
          <Reicon name={playing ? 'pause' : 'play'} color={theme.colors.onCtaNeutral} size={18} boxSize={22} />
        </Pressable>
      </View>
    </View>
  );
}

/**
 * Reusable mobile audio preview player backed by native `expo-video` audio playback.
 */
export function MobileAudioPreviewBody(props: { uri: string; name: string; language: MobileLanguage }) {
  const { theme } = useMobileTheme();
  const bridge = useMemo(() => loadAudioPlayerBridge(), []);
  if (!bridge) {
    return (
      <View style={styles.audioStage}>
        <Reicon name="fileAudio" color={theme.colors.muted} size={32} boxSize={44} />
        <Text style={[styles.audioTitle, { color: theme.colors.text }]}>{props.name}</Text>
        <Text style={{ color: theme.colors.muted, fontSize: 13, textAlign: 'center', marginTop: 6 }}>
          {tMobile(props.language, 'mobile.workspace.useTheShareButtonAbove')}
        </Text>
      </View>
    );
  }
  return <MobileNativeAudioInner uri={props.uri} name={props.name} bridge={bridge} />;
}

/**
 * Reusable mobile line-numbered code preview supporting `:line` / `:start-end` anchor scrolling
 * and temporary line range highlight.
 */
export function MobileLineNumberedCodeBody(props: {
  text: string;
  lineStart?: number;
  lineEnd?: number;
  targetLineSeq?: number;
  truncated?: boolean;
  language: MobileLanguage;
  embedded?: boolean;
  onTargetLineOffset?: (y: number) => void;
}) {
  const { theme } = useMobileTheme();
  const scrollRef = useRef<ScrollView | null>(null);
  const lines = useMemo(() => props.text.split(/\r?\n/), [props.text]);
  const LINE_HEIGHT = 20;

  useEffect(() => {
    if (!props.lineStart || props.lineStart < 1) return;
    const y = Math.max(0, (props.lineStart - 4) * LINE_HEIGHT);
    const timer = setTimeout(() => {
      if (props.embedded) {
        props.onTargetLineOffset?.(y);
      } else {
        scrollRef.current?.scrollTo({ y, animated: true });
      }
    }, 80);
    return () => clearTimeout(timer);
  }, [props.embedded, props.lineStart, props.onTargetLineOffset, props.targetLineSeq, props.text]);

  const highlightEnd =
    props.lineStart && props.lineEnd && props.lineEnd >= props.lineStart ? props.lineEnd : props.lineStart;

  const codeRows = (
    <ScrollView horizontal showsHorizontalScrollIndicator>
      <View style={props.embedded ? { paddingVertical: 10 } : undefined}>
        {lines.map((lineText, idx) => {
          const lineNo = idx + 1;
          const isHighlighted =
            Boolean(props.lineStart) && lineNo >= (props.lineStart ?? 0) && lineNo <= (highlightEnd ?? 0);
          return (
            <View key={idx} style={[styles.codeRow, isHighlighted ? { backgroundColor: theme.colors.selected } : null]}>
              <Text style={[styles.codeLineNo, { color: theme.colors.muted, fontFamily: theme.typography.fontMono }]}>
                {lineNo}
              </Text>
              <Text
                selectable
                style={[styles.codeLineText, { color: theme.colors.codeText, fontFamily: theme.typography.fontMono }]}
              >
                {lineText || ' '}
              </Text>
            </View>
          );
        })}
      </View>
    </ScrollView>
  );

  return (
    <View
      style={[
        props.embedded
          ? {
              borderRadius: 12,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: theme.colors.border,
              overflow: 'hidden',
            }
          : { flex: 1 },
        { backgroundColor: theme.colors.codeBg },
      ]}
    >
      {props.truncated ? (
        <View
          style={[styles.truncBar, { backgroundColor: theme.colors.quiet, borderBottomColor: theme.colors.border }]}
        >
          <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
            {tMobile(props.language, 'mobile.workspace.previewTruncated')}
          </Text>
        </View>
      ) : null}
      {props.embedded ? (
        codeRows
      ) : (
        <ScrollView ref={scrollRef} style={{ flex: 1 }} contentContainerStyle={{ paddingVertical: 10 }}>
          {codeRows}
        </ScrollView>
      )}
    </View>
  );
}

/**
 * Reusable mobile rich-document body rendering XLSX/CSV sheets, DOCX blocks,
 * PPTX slide decks, and chapter-paginated EPUB books without project coupling.
 */
export function MobileRichDocPreviewBody(props: {
  kind: 'sheet' | 'docx' | 'pptx' | 'epub';
  language: MobileLanguage;
  sheet?: MobileRichSheetData;
  onSelectSheet?: (sheet: string) => void;
  docx?: MobileRichDocxData;
  pptx?: MobileRichPptxData;
  epub?: MobileRichEpubData;
  onSelectChapter?: (chapter: number) => void;
}) {
  const { theme } = useMobileTheme();
  const c = theme.colors;

  if (props.kind === 'sheet' && props.sheet) {
    const sheet = props.sheet;
    return (
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 14, gap: 10, paddingBottom: 32 }}>
        {sheet.sheets.length > 1 ? (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6 }}>
            {sheet.sheets.map((name) => {
              const active = name === sheet.activeSheet;
              return (
                <Pressable
                  key={name}
                  onPress={() => props.onSelectSheet?.(name)}
                  style={[
                    styles.sheetTab,
                    {
                      backgroundColor: active ? c.ctaNeutral : c.quiet,
                      borderColor: active ? c.ctaNeutral : c.border,
                    },
                  ]}
                >
                  <Text style={{ color: active ? c.onCtaNeutral : c.textSecondary, fontSize: 12.5, fontWeight: '600' }}>
                    {name}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
        ) : null}
        {sheet.truncated ? (
          <Text style={{ color: c.muted, fontSize: 12 }}>
            {tMobile(props.language, 'mobile.workspace.previewTruncated')}
          </Text>
        ) : null}
        <ScrollView horizontal showsHorizontalScrollIndicator>
          <View style={[styles.tableCard, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}>
            {sheet.rows.map((row, rIdx) => (
              <View
                key={rIdx}
                style={[
                  styles.tableRow,
                  {
                    borderBottomColor: c.border,
                    backgroundColor: rIdx === 0 ? c.quiet : 'transparent',
                  },
                ]}
              >
                {row.map((cell, cIdx) => (
                  <Text
                    key={cIdx}
                    style={[
                      styles.tableCell,
                      {
                        color: rIdx === 0 ? c.text : c.proseBody,
                        fontWeight: rIdx === 0 ? '600' : '400',
                      },
                    ]}
                  >
                    {String(cell ?? '')}
                  </Text>
                ))}
              </View>
            ))}
          </View>
        </ScrollView>
      </ScrollView>
    );
  }

  if (props.kind === 'docx' && props.docx) {
    const blocks = props.docx.blocks;
    return (
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 18, gap: 10, paddingBottom: 36 }}>
        {props.docx.truncated ? (
          <Text style={{ color: c.muted, fontSize: 12 }}>
            {tMobile(props.language, 'mobile.workspace.previewTruncated')}
          </Text>
        ) : null}
        {blocks && blocks.length > 0
          ? blocks.map((b, idx) => {
              if (b.kind === 'heading') {
                return (
                  <Text key={idx} selectable style={{ color: c.text, fontSize: 16.5, fontWeight: '700', marginTop: 6 }}>
                    {b.text ?? ''}
                  </Text>
                );
              }
              if (b.kind === 'table' && b.rows) {
                return (
                  <ScrollView key={idx} horizontal showsHorizontalScrollIndicator>
                    <View style={[styles.tableCard, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}>
                      {b.rows.map((row, rIdx) => (
                        <View key={rIdx} style={[styles.tableRow, { borderBottomColor: c.border }]}>
                          {row.map((cell, cIdx) => (
                            <Text key={cIdx} style={[styles.tableCell, { color: c.proseBody }]}>
                              {cell}
                            </Text>
                          ))}
                        </View>
                      ))}
                    </View>
                  </ScrollView>
                );
              }
              return (
                <Text key={idx} selectable style={{ color: c.proseBody, fontSize: 15, lineHeight: 24 }}>
                  {b.text ?? ''}
                </Text>
              );
            })
          : props.docx.paragraphs.map((p, idx) => (
              <Text key={idx} selectable style={{ color: c.proseBody, fontSize: 15, lineHeight: 24 }}>
                {p}
              </Text>
            ))}
      </ScrollView>
    );
  }

  if (props.kind === 'pptx' && props.pptx) {
    return (
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 16, gap: 12, paddingBottom: 36 }}>
        {props.pptx.slides.map((slide, idx) => (
          <View
            key={slide.index ?? idx}
            style={[styles.slideCard, { backgroundColor: c.surfaceL2, borderColor: c.border }]}
          >
            <Text style={{ color: c.text, fontSize: 15.5, fontWeight: '700' }}>
              {idx + 1}. {slide.title || `Slide ${idx + 1}`}
            </Text>
            {slide.lines.map((line, lIdx) => (
              <Text key={lIdx} selectable style={{ color: c.proseBody, fontSize: 14.5, lineHeight: 22 }}>
                • {line}
              </Text>
            ))}
            {slide.notes ? (
              <Text selectable style={{ color: c.muted, fontSize: 12.5, lineHeight: 19, marginTop: 4 }}>
                {slide.notes}
              </Text>
            ) : null}
          </View>
        ))}
      </ScrollView>
    );
  }

  if (props.kind === 'epub' && props.epub) {
    const epub = props.epub;
    const total = Math.max(1, epub.totalChapters || 1);
    const active = Math.max(1, Math.min(total, epub.activeChapter || 1));
    return (
      <View style={{ flex: 1 }}>
        <View style={[styles.epubNav, { borderBottomColor: c.border, backgroundColor: c.quiet }]}>
          <Pressable
            disabled={active <= 1}
            onPress={() => props.onSelectChapter?.(active - 1)}
            style={[styles.epubBtn, { opacity: active <= 1 ? 0.4 : 1, borderColor: c.border }]}
          >
            <Text style={{ color: c.text, fontSize: 14, fontWeight: '600' }}>‹</Text>
          </Pressable>
          <Text style={{ color: c.textSecondary, fontSize: 12.5, flex: 1, textAlign: 'center' }} numberOfLines={1}>
            {epub.chapterTitle ? `${epub.chapterTitle} · ` : ''}
            {active} / {total}
          </Text>
          <Pressable
            disabled={active >= total}
            onPress={() => props.onSelectChapter?.(active + 1)}
            style={[styles.epubBtn, { opacity: active >= total ? 0.4 : 1, borderColor: c.border }]}
          >
            <Text style={{ color: c.text, fontSize: 14, fontWeight: '600' }}>›</Text>
          </Pressable>
        </View>
        <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 18, gap: 10, paddingBottom: 36 }}>
          {epub.blocks.map((b, idx) =>
            b.kind === 'heading' ? (
              <Text key={idx} selectable style={{ color: c.text, fontSize: 16.5, fontWeight: '700', marginTop: 6 }}>
                {b.text ?? ''}
              </Text>
            ) : b.kind === 'table' && b.rows ? (
              <ScrollView key={idx} horizontal showsHorizontalScrollIndicator>
                <View style={[styles.tableCard, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}>
                  {b.rows.map((row, rIdx) => (
                    <View key={rIdx} style={[styles.tableRow, { borderBottomColor: c.border }]}>
                      {row.map((cell, cIdx) => (
                        <Text key={cIdx} style={[styles.tableCell, { color: c.proseBody }]}>
                          {cell}
                        </Text>
                      ))}
                    </View>
                  ))}
                </View>
              </ScrollView>
            ) : (
              <Text key={idx} selectable style={{ color: c.proseBody, fontSize: 15, lineHeight: 24 }}>
                {b.text ?? ''}
              </Text>
            ),
          )}
        </ScrollView>
      </View>
    );
  }

  return null;
}

const styles = StyleSheet.create({
  audioStage: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
  audioCard: {
    width: '100%',
    maxWidth: 340,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 22,
    alignItems: 'center',
    gap: 12,
  },
  audioTitle: { fontSize: 15, fontWeight: '600', textAlign: 'center' },
  audioTrack: { width: '100%', height: 4, borderRadius: 999, overflow: 'hidden' },
  audioFill: { height: '100%', borderRadius: 999 },
  audioTimeRow: { width: '100%', flexDirection: 'row', justifyContent: 'space-between' },
  audioTime: { fontSize: 12, fontVariant: ['tabular-nums'] },
  playBtn: { width: 46, height: 46, borderRadius: 23, alignItems: 'center', justifyContent: 'center', marginTop: 4 },
  truncBar: { paddingHorizontal: 14, paddingVertical: 8, borderBottomWidth: StyleSheet.hairlineWidth },
  codeRow: { flexDirection: 'row', alignItems: 'flex-start', paddingHorizontal: 10, minHeight: 20 },
  codeLineNo: {
    width: 40,
    textAlign: 'right',
    paddingRight: 10,
    fontSize: 12,
    lineHeight: 20,
    fontVariant: ['tabular-nums'],
  },
  codeLineText: { fontSize: 12.5, lineHeight: 20, paddingRight: 14 },
  sheetTab: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 999, borderWidth: StyleSheet.hairlineWidth },
  tableCard: { borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  tableRow: { flexDirection: 'row', borderBottomWidth: StyleSheet.hairlineWidth },
  tableCell: {
    minWidth: 88,
    maxWidth: 220,
    paddingHorizontal: 10,
    paddingVertical: 7,
    fontSize: 13,
    fontVariant: ['tabular-nums'],
  },
  slideCard: { borderRadius: 14, borderWidth: StyleSheet.hairlineWidth, padding: 14, gap: 6 },
  epubNav: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  epubBtn: {
    width: 32,
    height: 28,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
