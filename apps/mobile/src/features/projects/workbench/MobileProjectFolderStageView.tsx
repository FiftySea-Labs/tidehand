import { normalizeProjectFolderRelDir } from '@tidehand/composer-kit';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Reicon, type ReiconName } from '../../../components/Reicon';
import { SafeModal } from '../../../components/SafeModal';
import { translateForMobile, type MobileLanguage } from '../../../i18n';
import { MOBILE_OVERLAY_COLORS, type MobileTheme } from '../../../theme/tokens';
import { MobileProjectCalendarView } from '../MobileProjectCalendarView';
import { MobileProjectFolderTable } from '../MobileProjectFolderTable';
import { MobileProjectGalleryView } from '../MobileProjectGalleryView';
import type { MobileProjectDirResponse, MobileProjectFileEntry, MobileProjectFrontmatterValue } from '../projectClient';
import {
  extractMobileProjectHostScope,
  getMobileProjectFolderViewPrefsEpoch,
  readMobileProjectFolderViewPref,
  saveMobileProjectFolderViewPref,
  subscribeMobileProjectFolderViewPrefs,
} from '../projectFolderViewPrefs';
import { isProjectImageExt, type MobileProjectBatchImageOcrResult } from '../projectMediaClient';
import type { MobileProjectCompileFormat, MobileProjectTimelineListResult } from '../projectV6Client';
import { resolveProjectEntryIcon, splitClickablePathSegments } from '../tree/projectPinnedDirsStore';

type FolderBoardMode = 'list' | 'table' | 'gallery' | 'calendar';

export function MobileProjectFolderStageView(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  projectId: string;
  hostId: string;
  fenceKey: string;
  relDir: string;
  canEdit: boolean;
  canChatInProject: boolean;
  isOwner: boolean;
  isOnline: boolean;
  supportsV6: boolean;
  dailyNotePathTemplate?: string;
  fsRevision?: unknown;
  listDir: (relDir: string) => Promise<MobileProjectDirResponse>;
  onNavigateFolder: (relDir: string) => void;
  onSelectFile: (entry: MobileProjectFileEntry) => void;
  onOpenRelPath: (relPath: string) => void;
  onCreateInFolder: (relDir: string) => void;
  onQuoteFolderInChat?: (relDir: string) => void;
  onCompileShare?: (format: MobileProjectCompileFormat, relDir: string) => Promise<void>;
  onLoadThumb?: (relPath: string) => Promise<{ dataUrl: string }>;
  onLoadTimeline?: (params: {
    projectId: string;
    relDir: string;
    dateField?: string;
    dateFrom?: string;
    dateTo?: string;
  }) => Promise<MobileProjectTimelineListResult>;
  onCreateDailyForDate?: (isoDate: string) => Promise<void>;
  onBatchOcrImages?: (params: {
    relPaths: string[];
    outputMode: 'per_image' | 'merged_note';
    mergedNoteRelPath?: string;
    mergeStrategy?: 'replace_block' | 'append_block';
    startIndex?: number;
  }) => Promise<MobileProjectBatchImageOcrResult>;
  onPatchFrontmatter?: (
    entry: MobileProjectFileEntry,
    key: string,
    value: MobileProjectFrontmatterValue | null,
  ) => Promise<void>;
  onCloseStage: () => void;
}) {
  const { theme, language, projectId, relDir } = props;
  const c = theme.colors;
  const t = translateForMobile(language);
  const insets = useSafeAreaInsets();

  const [dirData, setDirData] = useState<MobileProjectDirResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [modePickerOpen, setModePickerOpen] = useState(false);
  const [compileOpen, setCompileOpen] = useState(false);
  const [compiling, setCompiling] = useState(false);
  const [galleryShowAll, setGalleryShowAll] = useState(false);

  const prefsEpoch = useSyncExternalStore(subscribeMobileProjectFolderViewPrefs, getMobileProjectFolderViewPrefsEpoch);
  const hostScope = extractMobileProjectHostScope(props.hostId, props.fenceKey);
  const savedPref = useMemo(
    () => readMobileProjectFolderViewPref(hostScope, projectId, relDir),
    [hostScope, prefsEpoch, projectId, relDir],
  );

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void props
      .listDir(relDir)
      .then((res) => {
        if (!cancelled) setDirData(res);
      })
      .catch(() => {
        if (!cancelled) setDirData(null);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [props.fsRevision, props.listDir, relDir]);

  const entries = dirData?.entries ?? [];
  const fmColumns = useMemo(() => {
    const keys = new Set<string>();
    for (const entry of entries) {
      for (const k of Object.keys(entry.frontmatter ?? {})) {
        if (k !== 'title') keys.add(k);
      }
    }
    return [...keys].slice(0, 8);
  }, [entries]);

  const imageCount = useMemo(
    () => entries.filter((e) => e.kind === 'file' && isProjectImageExt(e.ext)).length,
    [entries],
  );
  const hasCalendar = Boolean(props.supportsV6 && props.onLoadTimeline);
  const defaultMode: FolderBoardMode = savedPref?.viewMode
    ? savedPref.viewMode
    : fmColumns.length > 0
      ? 'table'
      : imageCount > 0
        ? 'gallery'
        : 'list';
  const activeMode: FolderBoardMode = defaultMode === 'calendar' && !hasCalendar ? 'list' : defaultMode;

  const modeOptions: Array<{ id: FolderBoardMode; label: string; icon: ReiconName }> = [
    { id: 'list', label: t('mobile.projects.viewList'), icon: 'list' },
    { id: 'table', label: t('mobile.projects.viewTable'), icon: 'table' },
    { id: 'gallery', label: t('mobile.projects.viewGallery'), icon: 'grid' },
    ...(hasCalendar
      ? [{ id: 'calendar' as const, label: t('mobile.projects.viewCalendar'), icon: 'calendar' as const }]
      : []),
  ];
  const currentModeSpec = modeOptions.find((m) => m.id === activeMode) ?? modeOptions[0]!;
  const segments = useMemo(() => splitClickablePathSegments(relDir), [relDir]);

  const pickMode = (next: FolderBoardMode) => {
    setModePickerOpen(false);
    saveMobileProjectFolderViewPref(hostScope, projectId, relDir, { viewMode: next });
  };

  return (
    <View style={[styles.root, { backgroundColor: c.background }]} testID="projectPad.folderStage">
      {/* Single-row 42pt Folder Stage Header aligned with Desktop */}
      <View style={[styles.toolbar, { borderBottomColor: c.border }]}>
        <View style={styles.crumbs}>
          <Pressable onPress={() => props.onNavigateFolder('')} style={styles.crumbBtn}>
            <Reicon name="folder" color={c.textSecondary} size={14} boxSize={17} />
            <Text
              style={[
                styles.crumbText,
                { color: segments.length === 0 ? c.text : c.muted, fontWeight: segments.length === 0 ? '600' : '500' },
              ]}
            >
              {t('mobile.projects.backToRoot')}
            </Text>
          </Pressable>
          {segments.map((seg, idx) => {
            const isLast = idx === segments.length - 1;
            return (
              <View key={seg.relDir} style={styles.crumbWrap}>
                <Text style={[styles.slash, { color: c.muted }]}>/</Text>
                <Pressable onPress={() => props.onNavigateFolder(seg.relDir)} style={styles.crumbBtn}>
                  <Text
                    style={[styles.crumbText, { color: isLast ? c.text : c.muted, fontWeight: isLast ? '600' : '500' }]}
                    numberOfLines={1}
                  >
                    {seg.label}
                  </Text>
                </Pressable>
              </View>
            );
          })}
        </View>

        <View style={styles.actions}>
          <Pressable
            onPress={() => setModePickerOpen(true)}
            style={[styles.modePill, { backgroundColor: c.surfaceL2, borderColor: c.border }]}
            testID="projectFolderStage.modePill"
          >
            <Reicon name={currentModeSpec.icon} color={c.text} size={13} boxSize={16} />
            <Text style={[styles.modePillText, { color: c.text }]}>{currentModeSpec.label}</Text>
            <Reicon name="chevronDown" color={c.muted} size={11} boxSize={13} />
          </Pressable>

          {props.supportsV6 && props.onCompileShare ? (
            <Pressable
              disabled={compiling}
              onPress={() => setCompileOpen(true)}
              accessibilityLabel={t('mobile.projects.compileAndShare')}
              style={[styles.iconPill, { borderColor: c.border, opacity: compiling ? 0.5 : 1 }]}
            >
              <Reicon name="share" color={c.textSecondary} size={13} boxSize={17} />
            </Pressable>
          ) : null}

          {props.canChatInProject && props.onQuoteFolderInChat ? (
            <Pressable
              onPress={() => props.onQuoteFolderInChat?.(normalizeProjectFolderRelDir(relDir))}
              accessibilityLabel={t('mobile.projects.quoteFolderInChat')}
              style={[styles.iconPill, { borderColor: c.border }]}
              testID="projectFolderStage.quoteBtn"
            >
              <Reicon name="atSign" color={c.textSecondary} size={14} boxSize={17} />
            </Pressable>
          ) : null}

          {props.canEdit && props.isOnline ? (
            <Pressable
              onPress={() => props.onCreateInFolder(relDir)}
              accessibilityLabel={t('mobile.projects.createInThisFolder')}
              style={[styles.iconPill, { borderColor: c.border }]}
            >
              <Reicon name="plus" color={c.text} size={14} boxSize={17} />
            </Pressable>
          ) : null}

          <Pressable
            onPress={props.onCloseStage}
            accessibilityLabel={t('mobile.projects.close')}
            style={[styles.iconPill, { borderColor: c.border }]}
          >
            <Reicon name="x" color={c.muted} size={14} boxSize={17} />
          </Pressable>
        </View>
      </View>

      {/* Wide Stage Body (maxWidth: 1080pt) */}
      <ScrollView contentContainerStyle={styles.stageScroll} keyboardShouldPersistTaps="handled">
        <View style={styles.wideContainer}>
          {loading && !dirData ? (
            <ActivityIndicator style={{ marginTop: 32 }} color={c.muted} />
          ) : activeMode === 'calendar' && props.onLoadTimeline ? (
            <MobileProjectCalendarView
              theme={theme}
              language={language}
              hostId={hostScope}
              projectId={projectId}
              relDir={relDir}
              dailyNotePathTemplate={props.dailyNotePathTemplate}
              canEdit={props.canEdit}
              onLoadTimeline={props.onLoadTimeline}
              onOpenFile={props.onOpenRelPath}
              onCreateDailyForDate={props.onCreateDailyForDate}
            />
          ) : entries.length === 0 ? (
            <Text style={[styles.emptyText, { color: c.muted }]}>{t('mobile.projects.emptyFolder')}</Text>
          ) : activeMode === 'table' ? (
            <MobileProjectFolderTable
              theme={theme}
              language={language}
              entries={entries}
              columns={fmColumns.length > 0 ? fmColumns : ['tags']}
              canEdit={props.canEdit}
              isOwner={props.isOwner}
              onNavigateDir={props.onNavigateFolder}
              onSelectFile={props.onSelectFile}
              onPatchFrontmatter={props.onPatchFrontmatter}
            />
          ) : activeMode === 'gallery' && props.onLoadThumb ? (
            <View style={{ gap: 10 }}>
              {imageCount > 0 && imageCount < entries.length ? (
                <View style={styles.galleryFilterRow}>
                  <Pressable
                    onPress={() => setGalleryShowAll(false)}
                    style={[
                      styles.filterChip,
                      {
                        backgroundColor: !galleryShowAll ? c.selected : c.surfaceL2,
                        borderColor: c.border,
                      },
                    ]}
                  >
                    <Text style={[styles.filterChipText, { color: !galleryShowAll ? c.text : c.muted }]}>
                      {t('mobile.projects.galleryFilterImages', { count: imageCount })}
                    </Text>
                  </Pressable>
                  <Pressable
                    onPress={() => setGalleryShowAll(true)}
                    style={[
                      styles.filterChip,
                      {
                        backgroundColor: galleryShowAll ? c.selected : c.surfaceL2,
                        borderColor: c.border,
                      },
                    ]}
                  >
                    <Text style={[styles.filterChipText, { color: galleryShowAll ? c.text : c.muted }]}>
                      {t('mobile.projects.galleryFilterAll', { count: entries.length })}
                    </Text>
                  </Pressable>
                </View>
              ) : null}

              {imageCount > 0 ? (
                <MobileProjectGalleryView
                  theme={theme}
                  language={language}
                  projectId={projectId}
                  fenceKey={props.fenceKey}
                  entries={entries}
                  canEdit={props.canEdit}
                  onLoadThumb={props.onLoadThumb}
                  onSelectFile={props.onSelectFile}
                  onBatchOcrImages={props.onBatchOcrImages}
                  onOpenRelPath={props.onOpenRelPath}
                />
              ) : null}

              {galleryShowAll || imageCount === 0 ? (
                <View style={styles.nonImageGrid}>
                  {entries
                    .filter((e) => !(e.kind === 'file' && isProjectImageExt(e.ext)))
                    .map((entry) => (
                      <Pressable
                        key={entry.relPath}
                        onPress={() =>
                          entry.kind === 'dir' ? props.onNavigateFolder(entry.relPath) : props.onSelectFile(entry)
                        }
                        style={[styles.nonImageCard, { backgroundColor: c.surfaceL2, borderColor: c.border }]}
                      >
                        <Reicon name={resolveProjectEntryIcon(entry)} color={c.textSecondary} size={18} boxSize={22} />
                        <Text style={[styles.rowTitle, { color: c.text }]} numberOfLines={2}>
                          {entry.name}
                        </Text>
                      </Pressable>
                    ))}
                </View>
              ) : null}
            </View>
          ) : (
            <View style={[styles.listCard, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}>
              {entries.map((entry, idx) => (
                <Pressable
                  key={entry.relPath}
                  onPress={() =>
                    entry.kind === 'dir' ? props.onNavigateFolder(entry.relPath) : props.onSelectFile(entry)
                  }
                  style={({ pressed }) => [
                    styles.listRow,
                    idx > 0 ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: c.border } : null,
                    pressed ? { backgroundColor: c.selected } : null,
                  ]}
                >
                  <Reicon name={resolveProjectEntryIcon(entry)} color={c.textSecondary} size={15} boxSize={20} />
                  <Text style={[styles.rowTitle, { color: c.text, flex: 1 }]} numberOfLines={1}>
                    {entry.name}
                  </Text>
                  {typeof entry.wordCount === 'number' && entry.wordCount > 0 ? (
                    <Text style={[styles.wordMeta, { color: c.muted }]}>
                      {t('mobile.projects.wordCountCompact', { words: entry.wordCount.toLocaleString() })}
                    </Text>
                  ) : null}
                  {entry.kind === 'dir' ? <Reicon name="chevronRight" color={c.muted} size={13} boxSize={16} /> : null}
                </Pressable>
              ))}
            </View>
          )}
        </View>
      </ScrollView>

      {/* Folder View Mode Picker */}
      <SafeModal
        visible={modePickerOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setModePickerOpen(false)}
      >
        <View style={[styles.backdrop, { backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet }]}>
          <Pressable style={StyleSheet.absoluteFill} onPress={() => setModePickerOpen(false)} />
          <View
            style={[
              styles.sheetCard,
              {
                backgroundColor: c.surfaceL3,
                borderColor: c.fieldBorder,
                marginBottom: Math.max(20, insets.bottom + 8),
              },
            ]}
          >
            {modeOptions.map((opt) => {
              const selected = opt.id === activeMode;
              return (
                <Pressable
                  key={opt.id}
                  onPress={() => pickMode(opt.id)}
                  style={[styles.sheetRow, selected ? { backgroundColor: c.selected } : null]}
                >
                  <Reicon name={opt.icon} color={selected ? c.text : c.textSecondary} size={15} boxSize={18} />
                  <Text style={[styles.sheetRowText, { color: c.text, fontWeight: selected ? '600' : '500' }]}>
                    {opt.label}
                  </Text>
                  {selected ? <Reicon name="check" color={c.accent} size={14} boxSize={16} /> : null}
                </Pressable>
              );
            })}
          </View>
        </View>
      </SafeModal>

      {/* Compile & Share Picker */}
      <SafeModal visible={compileOpen} transparent animationType="fade" onRequestClose={() => setCompileOpen(false)}>
        <View style={[styles.backdrop, { backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet }]}>
          <Pressable style={StyleSheet.absoluteFill} onPress={() => setCompileOpen(false)} />
          <View
            style={[
              styles.sheetCard,
              {
                backgroundColor: c.surfaceL3,
                borderColor: c.fieldBorder,
                marginBottom: Math.max(20, insets.bottom + 8),
              },
            ]}
          >
            <Text style={[styles.sheetHeading, { color: c.text }]}>{t('mobile.projects.compileAndShare')}</Text>
            {(
              [
                ['docx', 'mobile.projects.compileFormatDocx'],
                ['epub', 'mobile.projects.compileFormatEpub'],
                ['html', 'mobile.projects.compileFormatHtml'],
                ['md', 'mobile.projects.compileFormatMd'],
              ] as const
            ).map(([fmt, key]) => (
              <Pressable
                key={fmt}
                onPress={() => {
                  setCompileOpen(false);
                  if (!props.onCompileShare || compiling) return;
                  setCompiling(true);
                  void props.onCompileShare(fmt, relDir).finally(() => setCompiling(false));
                }}
                style={styles.sheetRow}
              >
                <Text style={[styles.sheetRowText, { color: c.text }]}>{t(key)}</Text>
              </Pressable>
            ))}
          </View>
        </View>
      </SafeModal>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    minWidth: 0,
  },
  toolbar: {
    minHeight: 42,
    paddingHorizontal: 14,
    paddingVertical: 5,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  crumbs: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
  },
  crumbWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    flexShrink: 1,
  },
  crumbBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 4,
    paddingVertical: 3,
    borderRadius: 6,
  },
  crumbText: {
    fontSize: 13,
  },
  slash: {
    fontSize: 12,
  },
  actions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexShrink: 0,
  },
  modePill: {
    height: 28,
    paddingHorizontal: 9,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  modePillText: {
    fontSize: 12,
    fontWeight: '600',
  },
  iconPill: {
    width: 28,
    height: 28,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  stageScroll: {
    padding: 20,
    paddingBottom: 72,
  },
  wideContainer: {
    width: '100%',
    maxWidth: 1080,
    alignSelf: 'center',
  },
  emptyText: {
    fontSize: 13,
    textAlign: 'center',
    paddingVertical: 28,
  },
  listCard: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  listRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 9,
    paddingHorizontal: 14,
    paddingVertical: 11,
  },
  rowTitle: {
    fontSize: 13.5,
    fontWeight: '500',
  },
  wordMeta: {
    fontSize: 11.5,
    fontVariant: ['tabular-nums'],
  },
  galleryFilterRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  filterChip: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  filterChipText: {
    fontSize: 12,
    fontWeight: '600',
  },
  nonImageGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
  },
  nonImageCard: {
    width: 170,
    padding: 12,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  backdrop: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 20,
  },
  sheetCard: {
    width: '100%',
    maxWidth: 360,
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
    gap: 4,
  },
  sheetHeading: {
    fontSize: 14,
    fontWeight: '600',
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  sheetRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 9,
    paddingHorizontal: 10,
    paddingVertical: 10,
    borderRadius: 10,
  },
  sheetRowText: {
    flex: 1,
    fontSize: 13.5,
  },
});
