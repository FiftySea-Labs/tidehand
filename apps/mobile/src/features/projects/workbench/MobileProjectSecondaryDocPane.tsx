import { useEffect, useState } from 'react';
import { ActivityIndicator, Image, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Reicon } from '../../../components/Reicon';
import { RichMessageContent } from '../../../components/RichMessageContent';
import { useRemoteActions } from '../../../context/RemoteAppContext';
import { translateForMobile, type MobileLanguage } from '../../../i18n';
import type { MobileTheme } from '../../../theme/tokens';
import { MobileProjectCodeView, MobileProjectCsvView, MobileProjectRichPreview } from '../MobileProjectRichPreview';
import type { MobileProjectFileReadResult } from '../projectClient';
import { formatProjectWikiLinksForPreview, stripProjectFrontmatter } from '../projectMarkdownHelpers';
import { isProjectCodeExt, isProjectImageExt } from '../projectMediaClient';
import { resolveProjectEntryIcon } from '../tree/projectPinnedDirsStore';

export function MobileProjectSecondaryDocPane(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  projectId: string;
  relPath: string;
  isOnline: boolean;
  supportsV2: boolean;
  supportsV9: boolean;
  fsRevision?: unknown;
  onFocusInMain: (relPath: string) => void;
  onClose: () => void;
  onOpenWikiLink?: (target: string) => void;
  onOpenPdfCitation?: (cite: { fileName?: string; page: number; endPage?: number }) => void;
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
    void readProjectFile(projectId, relPath)
      .then((res) => {
        if (!cancelled) setFile(res);
      })
      .catch(() => {
        if (!cancelled) setFile(null);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, readProjectFile, relPath, props.fsRevision]);

  const ext = file?.ext ?? (relPath.includes('.') ? `.${relPath.split('.').pop()!.toLowerCase()}` : '');
  const fileName = file?.name ?? (relPath.split('/').pop() || relPath);
  const isMarkdown = ext === '.md' || ext === '.markdown';
  const isCode = !isMarkdown && !file?.csvPreview && isProjectCodeExt(ext);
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
