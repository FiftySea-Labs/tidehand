import * as FileSystem from 'expo-file-system';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Image, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Reicon } from '../../../components/Reicon';
import { RichMessageContent } from '../../../components/RichMessageContent';
import { useRemoteActions } from '../../../context/RemoteAppContext';
import { translateForMobile, type MobileLanguage } from '../../../i18n';
import type { MobileTheme } from '../../../theme/tokens';
import { MobileProjectPdfView } from '../MobileProjectPdfView';
import { MobileProjectCodeView, MobileProjectCsvView, MobileProjectRichPreview } from '../MobileProjectRichPreview';
import type { MobileProjectFileReadResult } from '../projectClient';
import { formatProjectWikiLinksForPreview, stripProjectFrontmatter } from '../projectMarkdownHelpers';
import { isProjectCodeExt, isProjectImageExt } from '../projectMediaClient';
import {
  getSharedProjectOfflineCache,
  isExplicitProjectAccessOrNotFoundError,
  isOfflineOrTransportProjectError,
  readFencedOfflineProjectFile,
  type ProjectCacheSecurityFence,
} from '../projectOfflineCache';
import { resolveProjectEntryIcon } from '../tree/projectPinnedDirsStore';

export function MobileProjectSecondaryDocPane(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  projectId: string;
  cacheFence?: ProjectCacheSecurityFence | null;
  relPath: string;
  isOnline: boolean;
  supportsV2: boolean;
  supportsV9: boolean;
  fsRevision?: unknown;
  onFocusInMain: (relPath: string) => void;
  onClose: () => void;
  onOpenWikiLink?: (target: string) => void;
  onOpenPdfCitation?: (cite: { fileName?: string; page: number; endPage?: number }) => void;
  onDownloadProjectPdf?: (relPath: string, onProgress: (pct: number) => void) => Promise<{ localUri: string }>;
}) {
  const { theme, language, projectId, relPath } = props;
  const c = theme.colors;
  const t = translateForMobile(language);
  const { readProjectFile, previewProjectFile, readProjectSpreadsheetSheet, readProjectSpreadsheetCell } =
    useRemoteActions();

  const [file, setFile] = useState<MobileProjectFileReadResult | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    const offlineCache = getSharedProjectOfflineCache();
    const readCached = async (): Promise<MobileProjectFileReadResult | null> => {
      if (!offlineCache || !props.cacheFence) return null;
      const cached = await readFencedOfflineProjectFile({
        cache: offlineCache,
        fence: props.cacheFence,
        projectId,
        relPath,
      }).catch(() => null);
      if (cached) return cached;
      if (relPath.toLowerCase().endsWith('.pdf')) {
        const pdfMeta = await offlineCache.readPdfMeta(props.cacheFence, projectId, relPath).catch(() => null);
        if (pdfMeta) {
          const diskInfo = await FileSystem.getInfoAsync(pdfMeta.localUri).catch(() => ({ exists: false }));
          if (diskInfo.exists) return pdfMeta.file;
          await offlineCache.removePdfMeta(props.cacheFence, projectId, relPath).catch(() => {
            // Best-effort stale PDF metadata cleanup.
          });
        }
      }
      return null;
    };

    const loadPromise = props.isOnline
      ? readProjectFile(projectId, relPath)
          .then((fresh) => {
            if (offlineCache && props.cacheFence) {
              void offlineCache.saveFile(props.cacheFence, projectId, fresh).catch(() => {
                // Best-effort offline cache update.
              });
            }
            return fresh;
          })
          .catch(async (err) => {
            if (isExplicitProjectAccessOrNotFoundError(err)) {
              if (offlineCache && props.cacheFence) {
                void offlineCache.removeFile(props.cacheFence, projectId, relPath).catch(() => {
                  // Best-effort revoked/deleted file cache purge.
                });
              }
              return null;
            }
            if (isOfflineOrTransportProjectError(err)) {
              return readCached();
            }
            return null;
          })
      : readCached();

    void loadPromise
      .then((res) => {
        if (!cancelled) setFile(res ?? null);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, props.cacheFence, props.fsRevision, props.isOnline, readProjectFile, relPath]);

  const ext = (file?.ext ?? (relPath.includes('.') ? `.${relPath.split('.').pop()!}` : '')).toLowerCase();
  const fileName = file?.name ?? (relPath.split('/').pop() || relPath);
  const isPdf = ext === '.pdf';
  const isMarkdown = ext === '.md' || ext === '.markdown';
  const isCode = !isMarkdown && !isPdf && !file?.csvPreview && isProjectCodeExt(ext);
  const isImage = Boolean(file?.dataUrl) || isProjectImageExt(ext);

  const prose =
    file && isMarkdown
      ? formatProjectWikiLinksForPreview(
          file.frontmatter ? stripProjectFrontmatter(file.content ?? '') : (file.content ?? ''),
        )
      : (file?.content ?? '');

  return (
    <View style={[styles.root, { backgroundColor: c.background }]} testID="projectViewer.secondaryDocPane">
      <View style={[styles.header, { backgroundColor: c.surface, borderBottomColor: c.border }]}>
        <View style={styles.titleCluster}>
          <Reicon
            name={resolveProjectEntryIcon({ kind: 'file', ext })}
            color={c.textSecondary}
            size={14}
            boxSize={17}
          />
          <Text style={[styles.title, { color: c.text }]} numberOfLines={1}>
            {fileName}
          </Text>
        </View>
        <View style={styles.actions}>
          <Pressable
            onPress={() => props.onFocusInMain(relPath)}
            style={[styles.focusBtn, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}
            testID="projectSecondary.focusMainBtn"
          >
            <Text style={[styles.focusBtnText, { color: c.textSecondary }]}>
              {t('mobile.projects.dualDocFocusMain')}
            </Text>
            <Reicon name="arrowUpRight" color={c.textSecondary} size={11} boxSize={13} />
          </Pressable>
          <Pressable
            onPress={props.onClose}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel={t('mobile.projects.dualDocClose')}
            testID="projectSecondary.closeBtn"
          >
            <Reicon name="x" color={c.muted} size={15} boxSize={18} />
          </Pressable>
        </View>
      </View>

      {loading && !file ? (
        <View style={styles.center}>
          <ActivityIndicator color={c.muted} />
        </View>
      ) : !file ? (
        <View style={styles.center}>
          <Text style={{ color: c.muted, fontSize: 12.5 }}>{t('mobile.projects.folderLoadFailed')}</Text>
        </View>
      ) : isPdf && props.onDownloadProjectPdf ? (
        <View style={{ flex: 1, minHeight: 0 }}>
          <MobileProjectPdfView
            theme={theme}
            language={language}
            file={file}
            canEdit={false}
            isWide={false}
            onDownloadProjectPdf={props.onDownloadProjectPdf}
            onOpenPdfCitation={props.onOpenPdfCitation}
            onOpenWikiLink={props.onOpenWikiLink}
          />
        </View>
      ) : (
        <ScrollView contentContainerStyle={styles.bodyPad}>
          {file.csvPreview ? (
            <MobileProjectCsvView theme={theme} language={language} file={file} />
          ) : isMarkdown ? (
            <RichMessageContent
              text={prose}
              language={language}
              selectable
              onOpenWikiLink={props.onOpenWikiLink}
              onOpenPdfCitation={props.onOpenPdfCitation}
            />
          ) : isCode ? (
            <MobileProjectCodeView theme={theme} file={file} />
          ) : isImage && file.dataUrl ? (
            <Image source={{ uri: file.dataUrl }} resizeMode="contain" style={styles.imagePreview} />
          ) : (
            <MobileProjectRichPreview
              theme={theme}
              language={language}
              file={file}
              canEdit={false}
              supportsV2={props.supportsV2}
              supportsV9={props.supportsV9}
              isOnline={props.isOnline}
              onLoadPreview={(rel, sheet, chapter) => previewProjectFile({ projectId, relPath: rel, sheet, chapter })}
              onReadSpreadsheetSheet={(rel, sheetIndex) =>
                readProjectSpreadsheetSheet({ projectId, relPath: rel, sheetIndex })
              }
              onReadSpreadsheetCell={(rel, sheetIndex, row, col) =>
                readProjectSpreadsheetCell({ projectId, relPath: rel, sheetIndex, row, col })
              }
            />
          )}
        </ScrollView>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    minWidth: 260,
  },
  header: {
    height: 36,
    paddingHorizontal: 10,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  titleCluster: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  title: {
    fontSize: 12.5,
    fontWeight: '600',
    flex: 1,
  },
  actions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexShrink: 0,
  },
  focusBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    paddingHorizontal: 7,
    paddingVertical: 3,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
  },
  focusBtnText: {
    fontSize: 11,
    fontWeight: '500',
  },
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
  },
  bodyPad: {
    padding: 16,
    paddingBottom: 56,
  },
  imagePreview: {
    width: '100%',
    height: 340,
  },
});
