import { useEffect, useState } from 'react';
import { ActivityIndicator, Image, Pressable, StyleSheet, Text, View } from 'react-native';
import { Reicon } from '../../components/Reicon';
import { usePaneWidth } from '../../components/ResponsiveLayout';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileTheme } from '../../theme/tokens';
import type { MobileProjectFileEntry } from './projectClient';
import { getCachedProjectThumb, isProjectImageExt, setCachedProjectThumb } from './projectMediaClient';

const MAX_CONCURRENT_THUMBS = 4;

export function MobileProjectGalleryView(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  projectId: string;
  fenceKey: string;
  entries: readonly MobileProjectFileEntry[];
  onLoadThumb: (relPath: string) => Promise<{ dataUrl: string }>;
  onSelectFile: (entry: MobileProjectFileEntry) => void;
}) {
  const { theme, language, projectId, fenceKey, entries, onLoadThumb, onSelectFile } = props;
  const c = theme.colors;
  const width = usePaneWidth();
  const columns = width >= 900 ? 5 : 3;
  const images = entries.filter((e) => e.kind === 'file' && isProjectImageExt(e.ext));

  const [thumbs, setThumbs] = useState<Record<string, string>>(() => {
    const initial: Record<string, string> = {};
    for (const img of images) {
      const hit = getCachedProjectThumb(fenceKey, projectId, img.relPath);
      if (hit) initial[img.relPath] = hit;
    }
    return initial;
  });

  const relKey = images.map((i) => i.relPath).join('\u0000');

  // Evict component-local thumbnail state immediately whenever the ACL fence or project changes.
  useEffect(() => {
    const next: Record<string, string> = {};
    for (const img of images) {
      const hit = getCachedProjectThumb(fenceKey, projectId, img.relPath);
      if (hit) next[img.relPath] = hit;
    }
    setThumbs(next);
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

  if (images.length === 0) {
    return <Text style={[styles.empty, { color: c.muted }]}>{tMobile(language, 'mobile.projects.galleryEmpty')}</Text>;
  }

  const tileWidthPct = `${Math.floor(10000 / columns) / 100}%` as `${number}%`;

  return (
    <View style={styles.grid}>
      {images.map((entry) => {
        const uri = thumbs[entry.relPath] ?? getCachedProjectThumb(fenceKey, projectId, entry.relPath);
        return (
          <View key={entry.relPath} style={[styles.tileWrap, { width: tileWidthPct }]}>
            <Pressable
              onPress={() => onSelectFile(entry)}
              style={[styles.tile, { backgroundColor: c.surfaceL2, borderColor: c.border }]}
              testID={`projectGallery.tile.${entry.relPath}`}
            >
              {uri ? (
                <Image source={{ uri }} style={styles.thumbImg} resizeMode="cover" />
              ) : (
                <View style={styles.placeholder}>
                  <ActivityIndicator size="small" color={c.muted} />
                </View>
              )}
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
  );
}

const styles = StyleSheet.create({
  empty: { paddingVertical: 28, textAlign: 'center', fontSize: 13 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', marginHorizontal: -4 },
  tileWrap: { padding: 4 },
  tile: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  thumbImg: { width: '100%', aspectRatio: 1 },
  placeholder: { width: '100%', aspectRatio: 1, alignItems: 'center', justifyContent: 'center' },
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
