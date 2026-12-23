import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Image, Pressable, StyleSheet, Text, View } from 'react-native';
import { Reicon } from '../../components/Reicon';
import { usePaneWidth } from '../../components/ResponsiveLayout';
import { mobileToast } from '../../components/toast';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileTheme } from '../../theme/tokens';
import type { MobileProjectFileEntry } from './projectClient';
import {
  getCachedProjectThumb,
  isProjectImageExt,
  setCachedProjectThumb,
  type MobileProjectBatchImageOcrResult,
} from './projectMediaClient';

const MAX_CONCURRENT_THUMBS = 4;
const BATCH_CHUNK_SIZE = 6;

export function MobileProjectGalleryView(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  projectId: string;
  fenceKey: string;
  entries: readonly MobileProjectFileEntry[];
  canEdit?: boolean;
  onLoadThumb: (relPath: string) => Promise<{ dataUrl: string }>;
  onSelectFile: (entry: MobileProjectFileEntry) => void;
  onBatchOcrImages?: (params: {
    relPaths: string[];
    outputMode: 'per_image' | 'merged_note';
    mergedNoteRelPath?: string;
    mergeStrategy?: 'replace_block' | 'append_block';
    startIndex?: number;
  }) => Promise<MobileProjectBatchImageOcrResult>;
  onOpenRelPath?: (relPath: string) => void;
}) {
  const { theme, language, projectId, fenceKey, entries, onLoadThumb, onSelectFile } = props;
  const c = theme.colors;
  const width = usePaneWidth();
  const columns = width >= 900 ? 5 : width < 340 ? 2 : 3;
  const images = entries.filter((e) => e.kind === 'file' && isProjectImageExt(e.ext));

  const [thumbs, setThumbs] = useState<Record<string, string>>(() => {
    const initial: Record<string, string> = {};
    for (const img of images) {
      const hit = getCachedProjectThumb(fenceKey, projectId, img.relPath);
      if (hit) initial[img.relPath] = hit;
    }
    return initial;
  });
  const [selectMode, setSelectMode] = useState(false);
  const [selectedPaths, setSelectedPaths] = useState<string[]>([]);
  const [batchProgress, setBatchProgress] = useState<{ done: number; total: number } | null>(null);
  const cancelledRef = useRef(false);

  const relKey = images.map((i) => i.relPath).join('\u0000');

  useEffect(() => {
    return () => {
      cancelledRef.current = true;
    };
  }, []);

  // Evict component-local thumbnail state immediately whenever the ACL fence or project changes.
  useEffect(() => {
    const next: Record<string, string> = {};
    for (const img of images) {
      const hit = getCachedProjectThumb(fenceKey, projectId, img.relPath);
      if (hit) next[img.relPath] = hit;
    }
    setThumbs(next);
    setSelectMode(false);
    setSelectedPaths([]);
  }, [fenceKey, projectId]);

  useEffect(() => {
    let cancelled = false;
    const pending = images.filter((img) => !getCachedProjectThumb(fenceKey, projectId, img.relPath));
    if (pending.length === 0) return;

    let cursor = 0;
    const worker = async () => {
      while (!cancelled && cursor < pending.length) {
        const entry = pending[cursor++]!;
        try {
          const res = await onLoadThumb(entry.relPath);
          if (!cancelled && res.dataUrl) {
            setCachedProjectThumb(fenceKey, projectId, entry.relPath, res.dataUrl);
            setThumbs((prev) => ({ ...prev, [entry.relPath]: res.dataUrl }));
          }
        } catch {
          // Leave placeholder icon on thumbnail fetch failure.
        }
      }
    };
    const runners = Array.from({ length: Math.min(MAX_CONCURRENT_THUMBS, pending.length) }, () => worker());
    void Promise.all(runners);
    return () => {
      cancelled = true;
    };
  }, [fenceKey, onLoadThumb, projectId, relKey]);

  const toggleSelect = (relPath: string) => {
    setSelectedPaths((prev) => (prev.includes(relPath) ? prev.filter((p) => p !== relPath) : [...prev, relPath]));
  };

  const runBatchOcr = async (outputMode: 'per_image' | 'merged_note') => {
    if (!props.onBatchOcrImages || selectedPaths.length === 0 || batchProgress) return;
    cancelledRef.current = false;
    setBatchProgress({ done: 0, total: selectedPaths.length });
    let totalDone = 0;
    let mergedPath: string | undefined;
    try {
      for (let i = 0; i < selectedPaths.length; i += BATCH_CHUNK_SIZE) {
        if (cancelledRef.current) break;
        const chunk = selectedPaths.slice(i, i + BATCH_CHUNK_SIZE);
        const res = await props.onBatchOcrImages({
          relPaths: chunk,
          outputMode,
          ...(mergedPath ? { mergedNoteRelPath: mergedPath } : {}),
          ...(outputMode === 'merged_note'
            ? {
                mergeStrategy: i === 0 ? 'replace_block' : 'append_block',
                startIndex: i + 1,
              }
            : {}),
        });
        totalDone += res.succeededCount;
        if (res.createdNoteRelPath) mergedPath = res.createdNoteRelPath;
        setBatchProgress({ done: Math.min(selectedPaths.length, i + chunk.length), total: selectedPaths.length });
      }
      if (!cancelledRef.current) {
        if (outputMode === 'merged_note' && mergedPath) {
          mobileToast.success(
            tMobile(language, 'mobile.projects.galleryBatchOcrMergedToast', {
              file: mergedPath.split('/').pop() ?? mergedPath,
            }),
          );
          setSelectMode(false);
          setSelectedPaths([]);
          props.onOpenRelPath?.(mergedPath);
        } else {
          mobileToast.success(tMobile(language, 'mobile.projects.galleryBatchOcrDoneToast', { count: totalDone }));
          setSelectMode(false);
          setSelectedPaths([]);
        }
      }
    } catch (err) {
      mobileToast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBatchProgress(null);
    }
  };

  if (images.length === 0) {
    return <Text style={[styles.empty, { color: c.muted }]}>{tMobile(language, 'mobile.projects.galleryEmpty')}</Text>;
  }

  const tileWidthPct = `${Math.floor(10000 / columns) / 100}%` as `${number}%`;
  const showBatchBar = Boolean(props.canEdit && props.onBatchOcrImages);

  return (
    <View>
      {showBatchBar ? (
        <View style={[styles.batchBar, { borderBottomColor: c.border }]}>
          <Pressable
            onPress={() => {
              if (batchProgress) return;
              const next = !selectMode;
              setSelectMode(next);
              if (!next) setSelectedPaths([]);
            }}
            style={[
              styles.batchBtn,
              { borderColor: c.border, backgroundColor: selectMode ? c.surfaceL3 : c.surfaceL2 },
            ]}
            testID="projectGallery.toggleSelect"
          >
            <Text style={[styles.batchBtnText, { color: c.text }]}>
              {tMobile(language, selectMode ? 'mobile.projects.gallerySelectDone' : 'mobile.projects.gallerySelect')}
            </Text>
          </Pressable>
          {selectMode ? (
            <>
              <Text style={[styles.batchMeta, { color: c.muted }]}>
                {batchProgress
                  ? tMobile(language, 'mobile.projects.galleryBatchOcrProgress', {
                      done: batchProgress.done,
                      total: batchProgress.total,
                    })
                  : tMobile(language, 'mobile.projects.gallerySelectedCount', { count: selectedPaths.length })}
              </Text>
              <View style={styles.batchActions}>
                {batchProgress ? (
                  <Pressable
                    onPress={() => {
                      cancelledRef.current = true;
                    }}
                    style={[styles.batchBtn, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}
                  >
                    <Text style={[styles.batchBtnText, { color: c.text }]}>
                      {tMobile(language, 'common.action.cancel')}
                    </Text>
                  </Pressable>
                ) : (
                  <>
                    <Pressable
                      disabled={selectedPaths.length === 0}
                      onPress={() => void runBatchOcr('per_image')}
                      style={[
                        styles.batchBtn,
                        {
                          borderColor: c.border,
                          backgroundColor: c.surfaceL2,
                          opacity: selectedPaths.length === 0 ? 0.45 : 1,
                        },
                      ]}
                      testID="projectGallery.batchPerImage"
                    >
                      <Text style={[styles.batchBtnText, { color: c.text }]}>
                        {tMobile(language, 'mobile.projects.galleryBatchOcrPerImage')}
                      </Text>
                    </Pressable>
                    <Pressable
                      disabled={selectedPaths.length === 0}
                      onPress={() => void runBatchOcr('merged_note')}
                      style={[
                        styles.batchBtn,
                        {
                          borderColor: c.border,
                          backgroundColor: c.surfaceL2,
                          opacity: selectedPaths.length === 0 ? 0.45 : 1,
                        },
                      ]}
                      testID="projectGallery.batchMerged"
                    >
                      <Text style={[styles.batchBtnText, { color: c.text }]}>
                        {tMobile(language, 'mobile.projects.galleryBatchOcrMerged')}
                      </Text>
                    </Pressable>
                  </>
                )}
              </View>
            </>
          ) : null}
        </View>
      ) : null}

      <View style={styles.grid}>
        {images.map((entry) => {
          const uri = thumbs[entry.relPath] ?? getCachedProjectThumb(fenceKey, projectId, entry.relPath);
          const isSelected = selectedPaths.includes(entry.relPath);
          return (
            <View key={entry.relPath} style={[styles.tileWrap, { width: tileWidthPct }]}>
              <Pressable
                onPress={() => (selectMode ? toggleSelect(entry.relPath) : onSelectFile(entry))}
                style={[
                  styles.tile,
                  {
                    backgroundColor: c.surfaceL2,
                    borderColor: isSelected ? c.accent : c.border,
                  },
                ]}
                testID={`projectGallery.tile.${entry.relPath}`}
              >
                {uri ? (
                  <Image source={{ uri }} style={styles.thumbImg} resizeMode="cover" />
                ) : (
                  <View style={styles.placeholder}>
                    <ActivityIndicator size="small" color={c.muted} />
                  </View>
                )}
                {selectMode ? (
                  <View
                    style={[
                      styles.selectDot,
                      {
                        borderColor: isSelected ? c.ctaNeutral : c.border,
                        backgroundColor: isSelected ? c.ctaNeutral : c.surfaceL3,
                      },
                    ]}
                  >
                    {isSelected ? <Reicon name="check" color={c.onCtaNeutral} size={11} boxSize={12} /> : null}
                  </View>
                ) : null}
                {entry.hasCompanionNotes ? (
                  <View style={[styles.notesBadge, { backgroundColor: c.surfaceL3, borderColor: c.border }]}>
                    <Reicon name="fileText" color={c.text} size={10} boxSize={12} />
                  </View>
                ) : null}
                <Text style={[styles.caption, { color: c.textSecondary }]} numberOfLines={1}>
                  {entry.name}
                </Text>
              </Pressable>
            </View>
          );
        })}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  empty: { paddingVertical: 28, textAlign: 'center', fontSize: 13 },
  batchBar: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 8,
    paddingBottom: 8,
    marginBottom: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  batchMeta: { fontSize: 12, fontVariant: ['tabular-nums'] },
  batchActions: { flexDirection: 'row', alignItems: 'center', gap: 6, marginLeft: 'auto' },
  batchBtn: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  batchBtnText: { fontSize: 12, fontWeight: '500' },
  grid: { flexDirection: 'row', flexWrap: 'wrap', marginHorizontal: -4 },
  tileWrap: { padding: 4 },
  tile: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  thumbImg: { width: '100%', aspectRatio: 1 },
  placeholder: { width: '100%', aspectRatio: 1, alignItems: 'center', justifyContent: 'center' },
  selectDot: {
    position: 'absolute',
    top: 6,
    left: 6,
    width: 20,
    height: 20,
    borderRadius: 10,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  notesBadge: {
    position: 'absolute',
    top: 6,
    right: 6,
    width: 20,
    height: 20,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  caption: { fontSize: 11, paddingHorizontal: 6, paddingVertical: 5 },
});
