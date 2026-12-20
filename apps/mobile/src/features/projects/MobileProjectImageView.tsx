import { useEffect, useState } from 'react';
import { ActivityIndicator, Alert, Image, Pressable, StyleSheet, Text, View } from 'react-native';
import { Reicon } from '../../components/Reicon';
import { RichMessageContent } from '../../components/RichMessageContent';
import { MobileImageLightbox } from '../../components/rich-content/MobileImageLightbox';
import { mobileToast } from '../../components/toast';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileTheme } from '../../theme/tokens';
import type { MobileProjectFileReadResult } from './projectClient';
import { formatProjectWikiLinksForPreview, stripProjectFrontmatter } from './projectMarkdownHelpers';

export function MobileProjectImageView(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  file: MobileProjectFileReadResult;
  canEdit: boolean;
  isOnline: boolean;
  isWide?: boolean;
  onAnalyzeImage?: (relPath: string) => Promise<{ companionNotesRelPath: string }>;
  onReadCompanionNotes?: (relPath: string) => Promise<MobileProjectFileReadResult | null>;
  onOpenCompanionNotes?: (relPath: string, exists: boolean) => void;
  onOpenWikiLink?: (target: string) => void;
}) {
  const { theme, language, file, canEdit, isOnline, onAnalyzeImage, onReadCompanionNotes } = props;
  const c = theme.colors;
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [tab, setTab] = useState<'source' | 'notes'>('source');
  const [analyzing, setAnalyzing] = useState(false);
  const [notesRelPath, setNotesRelPath] = useState<string | undefined>(file.capability.companionNotesRelPath);
  const [notesDoc, setNotesDoc] = useState<MobileProjectFileReadResult | null>(null);

  useEffect(() => {
    setNotesRelPath(file.capability.companionNotesRelPath);
    setTab('source');
    setNotesDoc(null);
  }, [file.relPath, file.capability.companionNotesRelPath]);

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

  const handleOcr = async () => {
    if (!onAnalyzeImage || analyzing) return;
    setAnalyzing(true);
    try {
      const res = await onAnalyzeImage(file.relPath);
      setNotesRelPath(res.companionNotesRelPath);
      if (onReadCompanionNotes) {
        const fresh = await onReadCompanionNotes(res.companionNotesRelPath);
        setNotesDoc(fresh);
      }
      setTab('notes');
      mobileToast.success(tMobile(language, 'mobile.projects.ocrDoneToast'));
    } catch (err) {
      Alert.alert(
        tMobile(language, 'mobile.projects.extractImageOcr'),
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      setAnalyzing(false);
    }
  };

  const hasNotes = Boolean(notesDoc?.content);
  const showSideBySide = Boolean(props.isWide && hasNotes);

  return (
    <View style={styles.root}>
      <View style={styles.toolbar}>
        {hasNotes && !showSideBySide ? (
          <View style={[styles.tabGroup, { backgroundColor: c.quiet }]}>
            {(['source', 'notes'] as const).map((mode) => (
              <Pressable
                key={mode}
                onPress={() => setTab(mode)}
                style={[styles.tabPill, tab === mode ? { backgroundColor: c.surfaceL3 } : undefined]}
              >
                <Text style={[styles.tabText, { color: tab === mode ? c.text : c.muted }]}>
                  {tMobile(
                    language,
                    mode === 'source' ? 'mobile.projects.pdfSourceTab' : 'mobile.projects.pdfNotesTab',
                  )}
                </Text>
              </Pressable>
            ))}
          </View>
        ) : (
          <View />
        )}
        <View style={styles.actions}>
          {canEdit && isOnline && onAnalyzeImage ? (
            <Pressable
              disabled={analyzing}
              onPress={() => void handleOcr()}
              style={[styles.ctaBtn, { backgroundColor: c.ctaNeutral, opacity: analyzing ? 0.6 : 1 }]}
              testID="projectImage.ocr"
            >
              {analyzing ? (
                <ActivityIndicator size="small" color={c.onCtaNeutral} />
              ) : (
                <Reicon name="sparkles" color={c.onCtaNeutral} size={13} boxSize={16} />
              )}
              <Text style={[styles.ctaText, { color: c.onCtaNeutral }]}>
                {tMobile(language, analyzing ? 'mobile.projects.analyzingImage' : 'mobile.projects.extractImageOcr')}
              </Text>
            </Pressable>
          ) : null}
          {notesRelPath && props.onOpenCompanionNotes ? (
            <Pressable
              onPress={() => props.onOpenCompanionNotes?.(notesRelPath, true)}
              style={[styles.ghostBtn, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}
            >
              <Text style={[styles.ghostText, { color: c.textSecondary }]}>
                {tMobile(language, 'mobile.projects.openCompanionNotes')}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      <View style={showSideBySide ? styles.splitRow : styles.stack}>
        {showSideBySide || tab === 'source' ? (
          <Pressable
            onPress={() => setLightboxOpen(true)}
            style={[
              styles.imageCard,
              { backgroundColor: c.surfaceL2, borderColor: c.border, flex: showSideBySide ? 1 : undefined },
            ]}
            testID="projectImage.preview"
          >
            {file.dataUrl ? (
              <Image source={{ uri: file.dataUrl }} style={styles.previewImage} resizeMode="contain" />
            ) : null}
            <Text style={[styles.zoomHint, { color: c.muted }]}>{tMobile(language, 'mobile.projects.tapToZoom')}</Text>
          </Pressable>
        ) : null}

        {showSideBySide || (tab === 'notes' && hasNotes) ? (
          <View
            style={[
              styles.notesCard,
              { backgroundColor: c.surfaceL2, borderColor: c.border, flex: showSideBySide ? 1 : undefined },
            ]}
          >
            <RichMessageContent
              text={formatProjectWikiLinksForPreview(stripProjectFrontmatter(notesDoc?.content ?? ''))}
              language={language}
              selectable
              onOpenWikiLink={props.onOpenWikiLink}
            />
          </View>
        ) : null}
      </View>

      {file.dataUrl ? (
        <MobileImageLightbox
          visible={lightboxOpen}
          language={language}
          items={[
            {
              id: file.relPath,
              name: file.name,
              mimeType: file.mimeType || 'image/png',
              uri: file.dataUrl,
            },
          ]}
          onClose={() => setLightboxOpen(false)}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { gap: 10 },
  toolbar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 },
  tabGroup: { flexDirection: 'row', borderRadius: 10, padding: 2, gap: 2 },
  tabPill: { paddingHorizontal: 10, paddingVertical: 5, borderRadius: 8 },
  tabText: { fontSize: 12, fontWeight: '600' },
  actions: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  ctaBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 999,
  },
  ctaText: { fontSize: 12, fontWeight: '600' },
  ghostBtn: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  ghostText: { fontSize: 12, fontWeight: '500' },
  splitRow: { flexDirection: 'row', gap: 12, alignItems: 'flex-start' },
  stack: { gap: 10 },
  imageCard: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
    alignItems: 'center',
    gap: 8,
  },
  previewImage: { width: '100%', height: 320, borderRadius: 10 },
  zoomHint: { fontSize: 11 },
  notesCard: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 14,
  },
});
