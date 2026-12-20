import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { RichMessageContent } from '../../components/RichMessageContent';
import { MobilePdfPreview } from '../../components/rich-content/MobilePdfPreview';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileTheme } from '../../theme/tokens';
import type { MobileProjectFileReadResult } from './projectClient';
import { formatProjectWikiLinksForPreview, stripProjectFrontmatter } from './projectMarkdownHelpers';

export function MobileProjectPdfView(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  file: MobileProjectFileReadResult;
  canEdit: boolean;
  isWide?: boolean;
  targetPage?: number;
  targetPageSeq?: number;
  onDownloadProjectPdf?: (relPath: string, onProgress: (percent: number) => void) => Promise<{ localUri: string }>;
  onReadCompanionNotes?: (relPath: string) => Promise<MobileProjectFileReadResult | null>;
  onSaveCompanionNotes?: (relPath: string, content: string, expectedSha256?: string) => Promise<boolean>;
  onOpenPdfCitation?: (cite: { fileName?: string; page: number; endPage?: number }) => void;
}) {
  const { theme, language, file, onDownloadProjectPdf, onReadCompanionNotes } = props;
  const [pdfTab, setPdfTab] = useState<'source' | 'notes'>('source');
  const [pdfLocalUri, setPdfLocalUri] = useState<string | null>(null);
  const [pdfDownloadPct, setPdfDownloadPct] = useState(0);
  const [pdfDownloading, setPdfDownloading] = useState(false);
  const [pdfDownloadError, setPdfDownloadError] = useState<string | null>(null);
  const [activePdfPage, setActivePdfPage] = useState<number>(props.targetPage ?? 1);
  const [pdfJumpSeq, setPdfJumpSeq] = useState<number>(props.targetPageSeq ?? 0);
  const [companionNotes, setCompanionNotes] = useState<MobileProjectFileReadResult | null>(null);
  const [notesEditing, setNotesEditing] = useState(false);
  const [notesDraft, setNotesDraft] = useState('');
  const [notesSaving, setNotesSaving] = useState(false);
  const [containerWidth, setContainerWidth] = useState(0);

  const effectiveWide = Boolean(props.isWide) && containerWidth >= 760;

  const companionRelPath = file.capability.companionNotesRelPath ?? `${file.relPath.replace(/\.pdf$/i, '')}.notes.md`;
  const prevRelPathRef = useRef(file.relPath);

  useEffect(() => {
    setNotesEditing(false);
    setPdfTab('source');
    if (prevRelPathRef.current !== file.relPath) {
      prevRelPathRef.current = file.relPath;
      setActivePdfPage(1);
      setPdfJumpSeq(0);
    }
  }, [file.relPath]);

  useEffect(() => {
    if (!props.targetPage || !props.targetPageSeq) return;
    setActivePdfPage(props.targetPage);
    setPdfJumpSeq(props.targetPageSeq);
    setPdfTab('source');
  }, [props.targetPage, props.targetPageSeq]);

  useEffect(() => {
    if (!onDownloadProjectPdf) {
      setPdfLocalUri(null);
      setPdfDownloading(false);
      setPdfDownloadError(null);
      return;
    }
    let cancelled = false;
    setPdfLocalUri(null);
    setPdfDownloadPct(0);
    setPdfDownloadError(null);
    setPdfDownloading(true);
    void onDownloadProjectPdf(file.relPath, (pct) => {
      if (!cancelled) setPdfDownloadPct(pct);
    })
      .then((res) => {
        if (!cancelled) setPdfLocalUri(res.localUri);
      })
      .catch((err) => {
        if (!cancelled) {
          setPdfDownloadError(
            err instanceof Error ? err.message : tMobile(language, 'mobile.projects.pdfDownloadFailed'),
          );
        }
      })
      .finally(() => {
        if (!cancelled) setPdfDownloading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [file.relPath, language, onDownloadProjectPdf]);

  useEffect(() => {
    if (!file.capability.companionNotesRelPath || !onReadCompanionNotes) {
      setCompanionNotes(null);
      return;
    }
    let cancelled = false;
    void onReadCompanionNotes(companionRelPath)
      .then((res) => {
        if (!cancelled) setCompanionNotes(res);
      })
      .catch(() => {
        if (!cancelled) setCompanionNotes(null);
      });
    return () => {
      cancelled = true;
    };
  }, [companionRelPath, file.capability.companionNotesRelPath, onReadCompanionNotes]);

  const handleCompanionNoteCitation = (cite: { fileName?: string; page: number; endPage?: number }) => {
    if (!cite.fileName || cite.fileName.toLowerCase() === file.name.toLowerCase()) {
      setActivePdfPage(cite.page);
      setPdfJumpSeq((v) => v + 1);
      setPdfTab('source');
      return;
    }
    props.onOpenPdfCitation?.(cite);
  };

  const handleSaveNotes = async () => {
    if (!props.onSaveCompanionNotes) return;
    setNotesSaving(true);
    try {
      const ok = await props.onSaveCompanionNotes(companionRelPath, notesDraft, companionNotes?.sha256 ?? '');
      if (ok) {
        setNotesEditing(false);
        if (onReadCompanionNotes) {
          const reloaded = await onReadCompanionNotes(companionRelPath).catch(() => null);
          setCompanionNotes(reloaded);
        }
      }
    } finally {
      setNotesSaving(false);
    }
  };

  return (
    <View
      style={styles.pdfWrap}
      onLayout={(e) => {
        const w = Math.round(e.nativeEvent.layout.width);
        if (w > 0 && Math.abs(w - containerWidth) > 8) setContainerWidth(w);
      }}
    >
      {!effectiveWide ? (
        <View style={[styles.pdfSegWrap, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}>
          {(
            [
              ['source', 'mobile.projects.pdfSourceTab'],
              ['notes', 'mobile.projects.pdfNotesTab'],
            ] as const
          ).map(([tab, labelKey]) => (
            <Pressable
              key={tab}
              onPress={() => setPdfTab(tab)}
              style={[
                styles.pdfSegBtn,
                pdfTab === tab
                  ? { backgroundColor: theme.scheme === 'dark' ? theme.colors.raised : theme.colors.surface }
                  : undefined,
              ]}
            >
              <Text style={[styles.ghostBtnText, { color: pdfTab === tab ? theme.colors.text : theme.colors.muted }]}>
                {tMobile(language, labelKey)}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : null}

      <View style={effectiveWide ? styles.pdfWideRow : styles.pdfStack}>
        {effectiveWide || pdfTab === 'source' ? (
          <View
            style={[
              styles.pdfCanvasBox,
              effectiveWide ? styles.pdfWidePane : undefined,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface },
            ]}
          >
            {pdfDownloading ? (
              <View style={styles.pdfCenterState}>
                <ActivityIndicator color={theme.colors.accent} />
                <Text style={[styles.metaText, { color: theme.colors.muted, marginTop: 8 }]}>
                  {tMobile(language, 'mobile.projects.pdfDownloading', { percent: pdfDownloadPct })}
                </Text>
              </View>
            ) : pdfLocalUri ? (
              <MobilePdfPreview
                localUri={pdfLocalUri}
                name={file.name}
                language={language}
                targetPage={activePdfPage}
                targetPageSeq={pdfJumpSeq}
                onPageChange={(pg) => setActivePdfPage(pg)}
              />
            ) : (
              <View style={styles.pdfCenterState}>
                <Text style={[styles.fileName, { color: theme.colors.text }]}>{file.name}</Text>
                <Text style={[styles.metaText, { color: theme.colors.muted, marginTop: 6, textAlign: 'center' }]}>
                  {pdfDownloadError ?? tMobile(language, 'mobile.projects.readOnlyHint')}
                </Text>
              </View>
            )}
          </View>
        ) : null}

        {effectiveWide || pdfTab === 'notes' ? (
          <View
            style={[
              styles.cardL2,
              effectiveWide ? styles.pdfWidePane : undefined,
              { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border },
            ]}
          >
            <View style={styles.pdfNotesHeader}>
              <Text style={[styles.fileName, { color: theme.colors.text }]} numberOfLines={1}>
                {companionRelPath.split('/').pop() ?? tMobile(language, 'mobile.projects.companionNotes')}
              </Text>
              {props.canEdit && props.onSaveCompanionNotes ? (
                notesEditing ? (
                  <View style={styles.inlineActions}>
                    <Pressable
                      onPress={() => setNotesEditing(false)}
                      style={[styles.ghostBtn, { borderColor: theme.colors.border }]}
                    >
                      <Text style={[styles.ghostBtnText, { color: theme.colors.textSecondary }]}>
                        {tMobile(language, 'mobile.projects.cancel')}
                      </Text>
                    </Pressable>
                    <Pressable
                      disabled={notesSaving}
                      onPress={() => void handleSaveNotes()}
                      style={[
                        styles.neutralCta,
                        { backgroundColor: theme.colors.ctaNeutral, opacity: notesSaving ? 0.5 : 1 },
                      ]}
                    >
                      <Text style={[styles.neutralCtaText, { color: theme.colors.onCtaNeutral }]}>
                        {notesSaving
                          ? tMobile(language, 'mobile.projects.saving')
                          : tMobile(language, 'mobile.projects.save')}
                      </Text>
                    </Pressable>
                  </View>
                ) : (
                  <Pressable
                    onPress={() => {
                      setNotesDraft(companionNotes?.content ?? `# ${file.name} Notes\n\n- [p.${activePdfPage}] `);
                      setNotesEditing(true);
                    }}
                    style={[styles.ghostBtn, { borderColor: theme.colors.border }]}
                  >
                    <Text style={[styles.ghostBtnText, { color: theme.colors.text }]}>
                      {tMobile(
                        language,
                        companionNotes ? 'mobile.projects.edit' : 'mobile.projects.openCompanionNotes',
                      )}
                    </Text>
                  </Pressable>
                )
              ) : null}
            </View>
            {notesEditing ? (
              <TextInput
                multiline
                value={notesDraft}
                onChangeText={setNotesDraft}
                textAlignVertical="top"
                style={[
                  styles.editorInput,
                  {
                    backgroundColor: theme.colors.surface,
                    borderColor: theme.colors.fieldBorder,
                    color: theme.colors.text,
                    marginTop: 8,
                  },
                ]}
              />
            ) : companionNotes?.content ? (
              <View style={{ marginTop: 8 }}>
                <RichMessageContent
                  text={formatProjectWikiLinksForPreview(stripProjectFrontmatter(companionNotes.content))}
                  language={language}
                  onOpenPdfCitation={handleCompanionNoteCitation}
                />
              </View>
            ) : (
              <Text style={[styles.metaText, { color: theme.colors.muted, marginTop: 8 }]}>
                {tMobile(language, 'mobile.projects.openCompanionNotes')}
              </Text>
            )}
          </View>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  pdfWrap: { gap: 10 },
  pdfSegWrap: {
    flexDirection: 'row',
    padding: 3,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  pdfSegBtn: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 6,
    borderRadius: 8,
  },
  pdfStack: { gap: 10 },
  pdfWideRow: { flexDirection: 'row', alignItems: 'stretch', gap: 12 },
  pdfWidePane: { flex: 1, flexBasis: 0, minWidth: 0 },
  pdfCanvasBox: {
    height: 520,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  pdfCenterState: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 20 },
  pdfNotesHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  cardL2: { padding: 14, borderRadius: 14, borderWidth: StyleSheet.hairlineWidth },
  fileName: { fontSize: 14, fontWeight: '600', flexShrink: 1 },
  metaText: { fontSize: 12, lineHeight: 17 },
  inlineActions: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  ghostBtn: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  ghostBtnText: { fontSize: 12, fontWeight: '500' },
  neutralCta: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 8 },
  neutralCtaText: { fontSize: 12, fontWeight: '600' },
  editorInput: {
    minHeight: 220,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
    fontSize: 13.5,
    lineHeight: 20,
  },
});
