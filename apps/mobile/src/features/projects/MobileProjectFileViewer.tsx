import { ProjectReading } from './ProjectReading';
import { useProjectReaderViewport } from './useProjectReaderViewport';
import * as Clipboard from 'expo-clipboard';
import * as FileSystem from 'expo-file-system';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Reicon } from '../../components/Reicon';
import { RichMessageContent } from '../../components/RichMessageContent';
import { SafeModal } from '../../components/SafeModal';
import {
  MobileTextSelectionSheet,
  type MobileTextSelectionRequest,
} from '../../components/selection/MobileTextSelectionSheet';
import { MobileLineNumberedCodeBody } from '../../components/rich-content/MobileRichDocPreviewBody';
import type { MobileResolvedLocalImage } from '../../components/rich-content/MobileMarkdownImage';
import { mobileToast } from '../../components/toast';
import { translateForMobile, type MobileLanguage } from '../../i18n';
import { MOBILE_OVERLAY_COLORS, type MobileTheme } from '../../theme/tokens';
import {
  isMobileSpeechTtsSupported,
  speakMobileProjectFile,
  stopMobileSpeechTts,
  useMobileSpeechTtsStore,
} from '../media/mobileSpeechTts';
import { shareFileSafely } from '../media/safeSharing';
import { createModalTransitionController, type ModalTransitionController } from '../ui/modalTransition';
import {
  deleteMobileProjectDraft,
  loadMobileProjectDraft,
  parseMobileDraftFrontmatter,
  patchMobileDraftFrontmatter,
  persistMobileProjectEdit,
  refreshedDraftBase,
  showMobileUnsavedAlert,
} from './editor/mobileDraftStore';
import { MobileDocOutlineSheet } from './editor/MobileDocOutlineSheet';
import { MobileFrontmatterEditor, type MobilePropertyFieldSchema } from './editor/MobileFrontmatterEditor';
import { type MobileEditorSelectionSnapshot, MobileMarkdownEditor } from './editor/MobileMarkdownEditor';
import { MobileProjectAiInlineEditSheet } from './editor/MobileProjectAiInlineEditSheet';
import { MobileProjectAudioView } from './MobileProjectAudioView';
import { MobileProjectHtmlView } from './MobileProjectHtmlView';
import { MobileProjectImageView } from './MobileProjectImageView';
import { MobileProjectPdfView } from './MobileProjectPdfView';
import { MobileProjectCodeView, MobileProjectCsvView, MobileProjectRichPreview } from './MobileProjectRichPreview';
import type {
  MobileProjectBacklinkEntry,
  MobileProjectConversationSummary,
  MobileProjectFileReadResult,
  MobileProjectFrontmatterValue,
} from './projectClient';
import {
  formatProjectWikiLinksForPreview,
  joinProjectFrontmatter,
  splitProjectFrontmatter,
  stripProjectFrontmatter,
} from './projectMarkdownHelpers';
import {
  buildStandaloneProjectExportHtml,
  isProjectAudioExt,
  isProjectCodeExt,
  isProjectHtmlExt,
  isProjectImageExt,
  type MobileProjectHtmlRenderResult,
  type MobileProjectOcrPdfPagesResult,
  type MobileProjectPdfAnnotation,
  type MobileProjectPdfHighlightColor,
  type MobileProjectPdfHighlightRect,
  type MobileProjectPdfInfoResult,
  type MobileProjectRichPreviewResult,
  type MobileProjectSpreadsheetCellReadResult,
  type MobileProjectSpreadsheetEditCellResult,
  type MobileProjectSpreadsheetSheetResult,
} from './projectMediaClient';
import { projectMobileViewStyles as styles } from './projectMobileViewStyles';

import { ViewerGhostBtn, ViewerNeutralCta } from './ViewerActions';
import { CachedNoteAction } from './quick-capture/CachedNoteAction';
export function MobileProjectFileViewer(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  hostId?: string;
  projectId?: string;
  projectName?: string;
  file: MobileProjectFileReadResult;
  transcribeProgress?: {
    relPath: string;
    completedSegments: number;
    totalSegments: number;
    percent: number;
  };
  schemaFields?: readonly MobilePropertyFieldSchema[];
  backlinks?: MobileProjectBacklinkEntry[];
  offlineCached?: boolean;
  relatedConversations: MobileProjectConversationSummary[];
  canEdit: boolean;
  canInsertImage?: boolean;
  supportsV2?: boolean;
  supportsV9?: boolean;
  isOnline?: boolean;
  uploadingImage?: boolean;
  isOwner?: boolean;
  isWide?: boolean;
  isFocused?: boolean;
  saving: boolean;
  resetEditSeq?: number;
  targetPage?: number;
  targetPageSeq?: number;
  targetLine?: number;
  targetLineEnd?: number;
  targetLineSeq?: number;
  splitToggleLabel?: string;
  onToggleSplit?: () => void;
  onBack: () => void;
  onSaveContent: (content: string, baseSha256: string) => Promise<boolean>;
  onPatchFrontmatter?: (
    patch: Record<string, MobileProjectFrontmatterValue | null>,
    targetRelPath?: string,
  ) => Promise<boolean | void>;
  onPickInsertImage?: (source: 'camera' | 'photos') => Promise<string | null>;
  onResolveLocalImage?: (path: string) => Promise<MobileResolvedLocalImage | null>;
  onOpenDraftConflict?: (localDraft: string) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onToggleTaskCheckbox?: (taskIndex: number) => void;
  onOpenCompanionNotes?: (relPath: string, exists: boolean) => void;
  onDownloadProjectPdf?: (relPath: string, onProgress: (percent: number) => void) => Promise<{ localUri: string }>;
  onDownloadProjectMedia?: (relPath: string, onProgress: (percent: number) => void) => Promise<{ localUri: string }>;
  onLoadPdfInfo?: (relPath: string) => Promise<MobileProjectPdfInfoResult>;
  pdfAnnotations?: readonly MobileProjectPdfAnnotation[];
  onCreatePdfHighlight?: (params: {
    page: number;
    quote: string;
    rects: MobileProjectPdfHighlightRect[];
    color: MobileProjectPdfHighlightColor;
  }) => Promise<void>;
  onUpdatePdfHighlight?: (
    ann: MobileProjectPdfAnnotation,
    patch: { color?: MobileProjectPdfHighlightColor; note?: string; syncToCompanionNotes?: boolean },
  ) => Promise<void>;
  onDeletePdfHighlight?: (ann: MobileProjectPdfAnnotation) => Promise<void>;
  onOcrPdfPages?: (relPath: string, pages: number[]) => Promise<MobileProjectOcrPdfPagesResult>;
  onExtractPdfTableWithAi?: (relPath: string, page: number) => void;
  onAskPdfPrompt?: (prompt: string) => void;
  onAnalyzeImage?: (relPath: string) => Promise<{ companionNotesRelPath: string }>;
  onTranscribeAudio?: (relPath: string) => Promise<{ companionNotesRelPath: string }>;
  onLoadRichPreview?: (relPath: string, sheet?: string, chapter?: number) => Promise<MobileProjectRichPreviewResult>;
  onReadSpreadsheetSheet?: (relPath: string, sheetIndex?: number) => Promise<MobileProjectSpreadsheetSheetResult>;
  onReadSpreadsheetCell?: (
    relPath: string,
    sheetIndex: number,
    row: number,
    col: number,
  ) => Promise<MobileProjectSpreadsheetCellReadResult>;
  onEditSpreadsheetCell?: (params: {
    relPath: string;
    sheetIndex: number;
    row: number;
    col: number;
    input: string;
    expectedSha256: string;
  }) => Promise<MobileProjectSpreadsheetEditCellResult>;
  onRenderHtml?: (relPath: string, draftHtml?: string) => Promise<MobileProjectHtmlRenderResult>;
  onSearchWikiTargets?: (query: string) => Promise<Array<{ relPath: string; title: string }>>;
  onRunAiInlineEdit?: (params: {
    relPath: string;
    selectionText: string;
    instruction: string;
    prefixContext?: string;
    suffixContext?: string;
    requestId: string;
  }) => Promise<{ rewrittenText: string }>;
  onCancelAiInlineEdit?: (requestId: string) => Promise<void>;
  onAskAiSelection?: (selectedText: string) => void;
  onReadCompanionNotes?: (relPath: string) => Promise<MobileProjectFileReadResult | null>;
  onSaveCompanionNotes?: (
    relPath: string,
    content: string,
    expectedSha256?: string,
  ) => Promise<boolean | { ok: boolean; sha256?: string; content?: string }>;
  onOpenPdfCitation?: (cite: { fileName?: string; page: number; endPage?: number }) => void;
  onOpenWikiLink?: (target: string) => void;
  onOpenLinkedFile?: (relPath: string) => void;
  onSelectConversation: (conv: MobileProjectConversationSummary) => void;
}) {
  const { theme, language, file } = props;
  const c = theme.colors;
  const t = translateForMobile(language);
  const insets = useSafeAreaInsets();
  const [editing, setEditing] = useState(false);
  const [previewDraft, setPreviewDraft] = useState(false);
  const [htmlSourceMode, setHtmlSourceMode] = useState(false);
  const bundledHtmlRef = useRef<string | null>(null);
  const [draft, setDraft] = useState(file.content ?? '');
  const [showRelated, setShowRelated] = useState(false);
  const [moreSheetOpen, setMoreSheetOpen] = useState(false);
  const [selectionSheetRequest, setSelectionSheetRequest] = useState<MobileTextSelectionRequest | null>(null);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [jumpToOffset, setJumpToOffset] = useState<{ offset: number; length?: number; seq: number } | null>(null);
  const [aiSelection, setAiSelection] = useState<MobileEditorSelectionSnapshot | null>(null);
  const [pdfNotesDirty, setPdfNotesDirty] = useState(false);
  const prevRelPathRef = useRef(file.relPath);
  const prevResetSeqRef = useRef(props.resetEditSeq ?? 0);
  const base = useRef({ content: file.content ?? '', sha256: file.sha256 ?? '' });
  const userTypedSinceBeginEditRef = useRef(false);
  const mountedRef = useRef(true);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const fileRelPathRef = useRef(file.relPath);
  fileRelPathRef.current = file.relPath;
  const onPatchFrontmatterRef = useRef(props.onPatchFrontmatter);
  onPatchFrontmatterRef.current = props.onPatchFrontmatter;
  const moreModalTransitionRef = useRef<ModalTransitionController | null>(null);
  if (!moreModalTransitionRef.current) moreModalTransitionRef.current = createModalTransitionController();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      moreModalTransitionRef.current?.cancel();
      props.onDirtyChange?.(false);
    };
  }, []);

  useEffect(() => {
    if (props.isFocused === false) {
      moreModalTransitionRef.current?.cancel();
      setMoreSheetOpen(false);
      setOutlineOpen(false);
      setSelectionSheetRequest(null);
    }
  }, [props.isFocused]);

  const runAfterMoreSheetDismiss = (action: () => void) => {
    moreModalTransitionRef.current?.scheduleAfterDismiss(action);
    setMoreSheetOpen(false);
  };

  useEffect(() => {
    const fileChanged = prevRelPathRef.current !== file.relPath;
    const resetTriggered = prevResetSeqRef.current !== (props.resetEditSeq ?? 0);
    const disk = { content: file.content ?? '', sha256: file.sha256 ?? '' };
    base.current = refreshedDraftBase(base.current, disk, draft, !editing || fileChanged || resetTriggered);
    prevRelPathRef.current = file.relPath;
    prevResetSeqRef.current = props.resetEditSeq ?? 0;
    if (fileChanged || resetTriggered) {
      setEditing(false);
      setPreviewDraft(false);
      setHtmlSourceMode(false);
      bundledHtmlRef.current = null;
      setDraft(file.content ?? '');
      setShowRelated(false);
      moreModalTransitionRef.current?.cancel();
      setMoreSheetOpen(false);
      setOutlineOpen(false);
      setSelectionSheetRequest(null);
    } else if (base.current === disk) {
      setDraft(file.content ?? '');
    }
  }, [file.relPath, file.sha256, file.content, props.resetEditSeq, editing]);

  const isMarkdown = file.ext === '.md' || file.ext === '.markdown';
  const isHtml = isProjectHtmlExt(file.ext);
  const isPdf = file.ext.toLowerCase() === '.pdf';
  const isAudio = isProjectAudioExt(file.ext);
  const isImage = Boolean(file.dataUrl) || isProjectImageExt(file.ext);
  const isCode = !isMarkdown && !file.csvPreview && isProjectCodeExt(file.ext);
  const isOnline = props.isOnline ?? !props.offlineCached;
  const csvTruncated = Boolean(file.csvPreview?.truncated);
  const canReadDocAloud =
    isMobileSpeechTtsSupported() &&
    Boolean(props.projectId) &&
    file.capability.tier === 'editable' &&
    !file.csvPreview &&
    !isHtml &&
    !isCode &&
    (editing ? draft : (file.content ?? '')).trim().length > 0;
  const isReadingThisDoc = useMobileSpeechTtsStore(
    (s) =>
      s.status !== 'idle' &&
      s.targetKind === 'project_file' &&
      s.projectId === props.projectId &&
      s.relPath === file.relPath,
  );

  const handleToggleReadDocAloud = () => {
    if (!props.projectId) return;
    if (isReadingThisDoc) {
      stopMobileSpeechTts();
      return;
    }
    const content = editing ? draft : (file.content ?? '');
    const ok = speakMobileProjectFile(
      {
        projectId: props.projectId,
        projectName: props.projectName,
        relPath: file.relPath,
        title: file.name,
      },
      content,
    );
    if (!ok) {
      mobileToast.warning(t('mobile.bots.readAloudUnavailable'));
    }
  };

  const handleBundledHtmlChange = useRef((bundled: string | null) => {
    bundledHtmlRef.current = bundled;
  }).current;

  const handleShareHtmlDoc = () => {
    if (!isHtml || !FileSystem.cacheDirectory) return;
    const rawContent = editing ? draft : (bundledHtmlRef.current ?? file.content ?? '');
    const stem = file.name.replace(/\.html?$/i, '') || 'page';
    void (async () => {
      try {
        const uri = `${FileSystem.cacheDirectory}${stem.replace(/[^a-zA-Z0-9._-]/g, '_')}-${Date.now()}.html`;
        await FileSystem.writeAsStringAsync(uri, rawContent, { encoding: FileSystem.EncodingType.UTF8 });
        const shared = await shareFileSafely(uri, { mimeType: 'text/html', dialogTitle: file.name });
        if (!shared.ok && shared.reason !== 'busy') {
          mobileToast.error(shared.reason || t('mobile.projects.exportShare'));
        }
      } catch (err) {
        mobileToast.error(err instanceof Error ? err.message : String(err));
      }
    })();
  };

  const shareMarkdownFormat = async (format: 'md' | 'html') => {
    if (!isMarkdown || !FileSystem.cacheDirectory) return;
    const rawContent = editing ? draft : (file.content ?? '');
    const stem = file.name.replace(/\.(md|markdown)$/i, '') || 'document';
    try {
      const ext = format === 'html' ? 'html' : 'md';
      const mime = format === 'html' ? 'text/html' : 'text/markdown';
      const body =
        format === 'html'
          ? buildStandaloneProjectExportHtml(stem, rawContent, { text: c.text, background: c.background })
          : rawContent;
      const uri = `${FileSystem.cacheDirectory}${stem.replace(/[^a-zA-Z0-9._-]/g, '_')}-${Date.now()}.${ext}`;
      await FileSystem.writeAsStringAsync(uri, body, { encoding: FileSystem.EncodingType.UTF8 });
      const shared = await shareFileSafely(uri, { mimeType: mime, dialogTitle: `${stem}.${ext}` });
      if (!shared.ok && shared.reason !== 'busy') {
        mobileToast.error(shared.reason || t('mobile.projects.exportShare'));
      }
    } catch (err) {
      mobileToast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCopyMarkdownDoc = () => {
    const rawContent = editing ? draft : (file.content ?? '');
    void Clipboard.setStringAsync(rawContent)
      .then(() => {
        mobileToast.success(t('mobile.projects.copiedMarkdownToast'));
      })
      .catch((err) => {
        mobileToast.error(err instanceof Error ? err.message : String(err));
      });
  };

  const editable =
    !props.offlineCached &&
    props.canEdit &&
    file.capability.editable &&
    file.capability.tier === 'editable' &&
    !csvTruncated &&
    (props.isOwner === true || !file.capability.aiReadOnly);
  const dirty = (editing && draft !== (file.content ?? '')) || pdfNotesDirty;
  useEffect(() => {
    props.onDirtyChange?.(dirty);
  }, [dirty, props.onDirtyChange]);

  const effectiveFrontmatter = editing && isMarkdown && dirty ? parseMobileDraftFrontmatter(draft) : file.frontmatter;
  const rawDisplayProse =
    isMarkdown && file.frontmatter ? stripProjectFrontmatter(file.content ?? '') : (file.content ?? '');
  const displayProse = isMarkdown ? formatProjectWikiLinksForPreview(rawDisplayProse) : rawDisplayProse;
  const writing = editing && !previewDraft;
  const viewport = useProjectReaderViewport(file, language, displayProse, writing);
  const autoStart = useRef(file.focusNewMarkdown === true);
  const cardL2 = [styles.cardL2, { backgroundColor: c.surfaceL2, borderColor: c.border }];
  const snippetTarget =
    props.hostId && props.projectId && props.isFocused !== false
      ? { hostId: props.hostId, projectId: props.projectId, relPath: file.relPath }
      : undefined;
  const hostScope = props.hostId ?? 'default';

  const handleDraftChange = (next: string) => {
    userTypedSinceBeginEditRef.current = true;
    draftRef.current = next;
    setDraft(next);
    if (props.projectId) {
      const current = file.content ?? '';
      if (next === current) base.current = { content: current, sha256: file.sha256 ?? '' };
      void persistMobileProjectEdit(hostScope, props.projectId, file.relPath, next, current, base.current.sha256);
    }
  };
  const handleDraftChangeRef = useRef(handleDraftChange);
  handleDraftChangeRef.current = handleDraftChange;

  const handleFrontmatterPatch = useCallback(
    async (patch: Record<string, MobileProjectFrontmatterValue | null>): Promise<boolean> => {
      if (editingRef.current && isMarkdown) {
        const nextDraft = patchMobileDraftFrontmatter(draftRef.current, patch);
        draftRef.current = nextDraft;
        handleDraftChangeRef.current(nextDraft);
        return true;
      }
      const patcher = onPatchFrontmatterRef.current;
      if (!patcher) return false;
      const ok = await patcher(patch, fileRelPathRef.current);
      return ok !== false;
    },
    [isMarkdown],
  );

  const clearDraftStorage = () => {
    if (props.projectId) void deleteMobileProjectDraft(hostScope, props.projectId, file.relPath);
  };

  const beginEdit = () => {
    const initial = file.content ?? '';
    const openRelPath = file.relPath;
    const openSha = file.sha256 ?? '';
    base.current = { content: initial, sha256: openSha };
    userTypedSinceBeginEditRef.current = false;
    setDraft(initial);
    setEditing(true);
    setPreviewDraft(false);
    if (!props.projectId) return;
    void loadMobileProjectDraft(hostScope, props.projectId, openRelPath).then((stored) => {
      if (!mountedRef.current || prevRelPathRef.current !== openRelPath || userTypedSinceBeginEditRef.current) return;
      if (!stored || stored.draft === initial) return;
      if (base.current.sha256 !== openSha) return;
      base.current = { content: initial, sha256: stored.baseSha256 };
      setDraft(stored.draft);
      if (stored.baseSha256 !== openSha) props.onOpenDraftConflict?.(stored.draft);
    });
  };

  const [firstInput, setFirstInput] = useState(false);
  useEffect(() => {
    if (!autoStart.current || !editable || !isMarkdown) return;
    autoStart.current = false;
    setFirstInput(true);
    beginEdit();
  }, [editable, isMarkdown]);
  const confirmLeaveOrAction = (onProceedDiscard: () => void, onSaveAndProceed?: () => void) => {
    if (!dirty) return onProceedDiscard();
    showMobileUnsavedAlert({
      Alert,
      title: t('mobile.projects.unsavedTitle'),
      message: t('mobile.projects.unsavedDesc'),
      stayLabel: t('mobile.projects.unsavedStay'),
      discardLabel: t('mobile.projects.unsavedDiscard'),
      saveAndLeaveLabel: t('mobile.projects.unsavedSaveAndLeave'),
      onDiscard: () => {
        clearDraftStorage();
        onProceedDiscard();
      },
      onSaveAndLeave: onSaveAndProceed
        ? () =>
            void props.onSaveContent(draft, base.current.sha256).then((ok) => {
              if (ok && draftRef.current === draft && mountedRef.current) {
                onSaveAndProceed();
              }
            })
        : undefined,
    });
  };

  return (
    <View style={styles.viewerRoot}>
      <View style={[styles.viewerBar, { borderBottomColor: c.border, backgroundColor: c.background }]}>
        <Pressable
          onPress={() =>
            confirmLeaveOrAction(
              () => {
                setEditing(false);
                setPdfNotesDirty(false);
                props.onBack();
              },
              isPdf
                ? undefined
                : () => {
                    setEditing(false);
                    props.onBack();
                  },
            )
          }
          hitSlop={8}
          style={styles.inlineBtn}
        >
          <Reicon name="back" color={c.text} size={15} boxSize={18} />
          <Text style={[styles.fileName, { color: c.text }]} numberOfLines={1}>
            {file.name}
          </Text>
        </Pressable>
        <View style={styles.inlineActions}>
          {!editing && isReadingThisDoc ? (
            <Pressable
              onPress={stopMobileSpeechTts}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={t('mobile.projects.stopReadAloudDoc')}
              style={[styles.viewerIconBtn, { borderColor: c.border, backgroundColor: c.selected }]}
              testID="projectViewer.speakingIndicator"
            >
              <Reicon name="volume" color={c.accent} size={15} boxSize={18} />
            </Pressable>
          ) : null}
          {!editing && props.isWide && props.onToggleSplit && props.splitToggleLabel ? (
            <ViewerGhostBtn theme={theme} label={props.splitToggleLabel} onPress={props.onToggleSplit} />
          ) : null}
          {editable ? (
            editing ? (
              <>
                {isMarkdown ? (
                  <Pressable
                    onPress={() => setOutlineOpen(true)}
                    hitSlop={6}
                    style={[styles.viewerIconBtn, { borderColor: c.border }]}
                    accessibilityLabel={t('mobile.projects.pdfOutline')}
                  >
                    <Reicon name="list" color={c.textSecondary} size={15} boxSize={18} />
                  </Pressable>
                ) : null}
                {isMarkdown || isHtml ? (
                  <ViewerGhostBtn
                    theme={theme}
                    label={t(previewDraft ? 'mobile.projects.edit' : 'mobile.projects.preview')}
                    onPress={() => setPreviewDraft((v) => !v)}
                  />
                ) : null}
                <ViewerGhostBtn
                  theme={theme}
                  label={t('mobile.projects.cancel')}
                  onPress={() =>
                    confirmLeaveOrAction(() => {
                      setDraft(file.content ?? '');
                      setEditing(false);
                      setPreviewDraft(false);
                    })
                  }
                />
                <ViewerNeutralCta
                  theme={theme}
                  disabled={props.saving}
                  label={t(props.saving ? 'mobile.projects.saving' : 'mobile.projects.save')}
                  onPress={() =>
                    void props.onSaveContent(draft, base.current.sha256).then((ok) => {
                      if (ok && draftRef.current === draft && mountedRef.current) {
                        setEditing(false);
                        setPreviewDraft(false);
                      }
                    })
                  }
                />
              </>
            ) : (
              <ViewerGhostBtn theme={theme} primary label={t('mobile.projects.edit')} onPress={beginEdit} />
            )
          ) : null}
          {!editing ? (
            <Pressable
              testID="projectViewer.more"
              onPress={() => setMoreSheetOpen(true)}
              hitSlop={6}
              accessibilityLabel={t('mobile.projects.docMoreTitle')}
              style={[
                styles.viewerIconBtn,
                { borderColor: c.border, backgroundColor: showRelated ? c.selected : undefined },
              ]}
            >
              <Reicon name="moreHorizontal" color={c.textSecondary} size={16} boxSize={18} />
              {props.relatedConversations.length > 0 ? (
                <View style={[styles.viewerMoreDot, { backgroundColor: c.accent }]} />
              ) : null}
            </Pressable>
          ) : null}
        </View>
      </View>

      {isPdf && file.capability.tier !== 'editable' ? (
        <View style={styles.viewerRoot}>
          {props.offlineCached ? (
            <View style={{ paddingHorizontal: 10, paddingTop: 8 }}>
              <View style={[styles.frontmatterRail, { borderLeftColor: c.warning }]}>
                <Text style={[styles.metaText, { color: c.muted }]}>{t('mobile.projects.offlineReadOnly')}</Text>
              </View>
            </View>
          ) : null}
          {showRelated ? (
            <View style={{ paddingHorizontal: 10, paddingTop: 8 }}>
              <View style={cardL2}>
                {props.relatedConversations.length === 0 ? (
                  <Text style={[styles.metaText, { color: c.muted }]}>
                    {t('mobile.projects.noRelatedConversations')}
                  </Text>
                ) : (
                  props.relatedConversations.map((conv) => (
                    <Pressable
                      key={conv.sessionId}
                      onPress={() =>
                        confirmLeaveOrAction(() => {
                          setPdfNotesDirty(false);
                          props.onSelectConversation(conv);
                        })
                      }
                      style={styles.relatedRow}
                    >
                      <Text style={[styles.fileName, { color: c.text }]} numberOfLines={1}>
                        {conv.title}
                      </Text>
                      <Text style={[styles.metaText, { color: c.muted }]}>{conv.entityName}</Text>
                    </Pressable>
                  ))
                )}
              </View>
            </View>
          ) : null}
          <MobileProjectPdfView
            snippetTarget={snippetTarget}
            theme={theme}
            language={language}
            file={file}
            canEdit={Boolean(
              props.canEdit &&
                !props.offlineCached &&
                isOnline &&
                (props.isOwner === true || !file.capability.aiReadOnly),
            )}
            isWide={props.isWide}
            targetPage={props.targetPage}
            targetPageSeq={props.targetPageSeq}
            onDownloadProjectPdf={props.onDownloadProjectPdf}
            onLoadPdfInfo={props.onLoadPdfInfo}
            annotations={props.pdfAnnotations}
            onCreateHighlight={props.onCreatePdfHighlight}
            onUpdateHighlight={props.onUpdatePdfHighlight}
            onDeleteHighlight={props.onDeletePdfHighlight}
            onOcrPdfPages={props.onOcrPdfPages}
            onExtractTableWithAi={props.onExtractPdfTableWithAi}
            onAskPdfPrompt={props.onAskPdfPrompt}
            onOpenStandaloneNotes={props.onOpenCompanionNotes}
            onReadCompanionNotes={props.onReadCompanionNotes}
            onSaveCompanionNotes={props.onSaveCompanionNotes}
            onOpenPdfCitation={props.onOpenPdfCitation}
            onOpenWikiLink={props.onOpenWikiLink}
            onNotesDirtyChange={setPdfNotesDirty}
          />
        </View>
      ) : (
        <ScrollView
          ref={viewport.reader}
          onScroll={({ nativeEvent: e }) => {
            viewport.progress.current = e.contentOffset.y / Math.max(1, e.contentSize.height);
          }}
          scrollEventThrottle={100}
          onContentSizeChange={viewport.onContentSizeChange}
          onLayout={(e) => viewport.setHeight(e.nativeEvent.layout.height)}
          onScrollBeginDrag={viewport.cancel}
          style={writing ? { marginBottom: viewport.keyboard } : undefined}
          contentContainerStyle={[
            styles.viewerPad,
            writing ? { height: viewport.height || undefined, minHeight: 180, paddingVertical: 8, gap: 8 } : undefined,
          ]}
          keyboardShouldPersistTaps="handled"
        >
          {props.offlineCached ? (
            <View style={[styles.frontmatterRail, { borderLeftColor: c.warning }]}>
              {props.projectId && props.hostId && isMarkdown && file.capability.editable && file.sha256 ? (
                <CachedNoteAction file={file} hostId={props.hostId} projectId={props.projectId} />
              ) : null}
              <Text style={[styles.metaText, { color: c.muted }]}>{t('mobile.projects.offlineReadOnly')}</Text>
            </View>
          ) : null}

          {showRelated ? (
            <View style={cardL2}>
              {props.relatedConversations.length === 0 ? (
                <Text style={[styles.metaText, { color: c.muted }]}>{t('mobile.projects.noRelatedConversations')}</Text>
              ) : (
                props.relatedConversations.map((conv) => (
                  <Pressable
                    key={conv.sessionId}
                    onPress={() => props.onSelectConversation(conv)}
                    style={styles.relatedRow}
                  >
                    <Text style={[styles.fileName, { color: c.text }]} numberOfLines={1}>
                      {conv.title}
                    </Text>
                    <Text style={[styles.metaText, { color: c.muted }]}>{conv.entityName}</Text>
                  </Pressable>
                ))
              )}
            </View>
          ) : null}

          {isMarkdown &&
          (effectiveFrontmatter || (editable && props.onPatchFrontmatter)) &&
          props.onPatchFrontmatter ? (
            <MobileFrontmatterEditor
              theme={theme}
              language={language}
              frontmatter={effectiveFrontmatter}
              schemaFields={props.schemaFields}
              editable={editable}
              onPatchFrontmatter={handleFrontmatterPatch}
            />
          ) : null}

          {file.capability.tier === 'editable' ? (
            editing ? (
              previewDraft && isMarkdown ? (
                <RichMessageContent
                  text={formatProjectWikiLinksForPreview(stripProjectFrontmatter(draft))}
                  language={language}
                  selectable={true}
                  onResolveLocalImage={props.onResolveLocalImage}
                  onOpenPdfCitation={props.onOpenPdfCitation}
                  onOpenWikiLink={props.onOpenWikiLink}
                />
              ) : previewDraft && isHtml ? (
                <MobileProjectHtmlView
                  theme={theme}
                  language={language}
                  file={file}
                  rawHtml={draft}
                  draftMode={true}
                  isWide={props.isWide}
                  supportsV2={Boolean(props.supportsV2)}
                  isOnline={isOnline}
                  onRenderHtml={props.onRenderHtml}
                  onRenderedHtmlChange={handleBundledHtmlChange}
                  onShareHtml={handleShareHtmlDoc}
                />
              ) : (
                (() => {
                  const split = isMarkdown ? splitProjectFrontmatter(draft) : { frontmatterBlock: '', body: draft };
                  return (
                    <MobileMarkdownEditor
                      fillHeight
                      focusAtEnd={firstInput}
                      onInitialFocus={() => setFirstInput(false)}
                      snippetTarget={snippetTarget}
                      theme={theme}
                      language={language}
                      value={split.body}
                      isMarkdown={isMarkdown}
                      canInsertImage={Boolean(props.canInsertImage && isMarkdown)}
                      canAiInlineEdit={Boolean(props.supportsV2 && isOnline && props.onRunAiInlineEdit && isMarkdown)}
                      uploadingImage={props.uploadingImage}
                      jumpToOffset={jumpToOffset}
                      onChange={(nextBody) =>
                        handleDraftChange(
                          isMarkdown ? joinProjectFrontmatter(split.frontmatterBlock, nextBody) : nextBody,
                        )
                      }
                      onPickInsertImage={props.onPickInsertImage}
                      onSearchWikiTargets={props.onSearchWikiTargets}
                      onRequestAiInlineEdit={setAiSelection}
                      onAskAiSelection={props.onAskAiSelection}
                    />
                  );
                })()
              )
            ) : file.csvPreview ? (
              <MobileProjectCsvView theme={theme} language={language} file={file} />
            ) : isHtml ? (
              htmlSourceMode ? (
                <MobileProjectCodeView theme={theme} file={file} />
              ) : (
                <MobileProjectHtmlView
                  theme={theme}
                  language={language}
                  file={file}
                  rawHtml={file.content ?? ''}
                  isWide={props.isWide}
                  supportsV2={Boolean(props.supportsV2)}
                  isOnline={isOnline}
                  onRenderHtml={props.onRenderHtml}
                  onRenderedHtmlChange={handleBundledHtmlChange}
                  onShareHtml={handleShareHtmlDoc}
                />
              )
            ) : isMarkdown ? (
              <RichMessageContent
                text={displayProse}
                {...viewport.headings}
                language={language}
                selectable={true}
                onResolveLocalImage={props.onResolveLocalImage}
                onOpenPdfCitation={props.onOpenPdfCitation}
                onOpenWikiLink={props.onOpenWikiLink}
                onToggleTaskCheckbox={editable ? props.onToggleTaskCheckbox : undefined}
              />
            ) : isCode ? (
              props.targetLine && props.targetLine >= 1 ? (
                <MobileLineNumberedCodeBody
                  text={file.content ?? ''}
                  lineStart={props.targetLine}
                  lineEnd={props.targetLineEnd}
                  targetLineSeq={props.targetLineSeq}
                  language={language}
                  embedded={true}
                  onTargetLineOffset={viewport.lineOffset}
                />
              ) : (
                <MobileProjectCodeView theme={theme} file={file} />
              )
            ) : (
              <View style={{ gap: 12 }}>
                {file.sidecarSummary ? (
                  <View
                    style={{
                      borderLeftWidth: 1.5,
                      borderLeftColor: c.fieldBorder,
                      paddingLeft: 10,
                    }}
                  >
                    <Text selectable style={[styles.proseText, { color: c.text }]}>
                      {file.sidecarSummary}
                    </Text>
                  </View>
                ) : null}
                {(() => {
                  const MAX_INLINE_LINES = 300;
                  const MAX_INLINE_CHARS = 32_000;
                  const lines = displayProse.split('\n');
                  const clippedByLines = lines.length > MAX_INLINE_LINES;
                  const joined = clippedByLines ? lines.slice(0, MAX_INLINE_LINES).join('\n') : displayProse;
                  const clippedText =
                    joined.length > MAX_INLINE_CHARS ? `${joined.slice(0, MAX_INLINE_CHARS)}…` : joined;
                  const wasClipped = clippedByLines || joined.length > MAX_INLINE_CHARS || Boolean(file.truncated);
                  return (
                    <>
                      <Text selectable style={[styles.proseText, { color: c.text }]}>
                        {clippedText}
                      </Text>
                      {wasClipped ? (
                        <Text style={[styles.metaText, { color: c.muted }]}>
                          {`… ${Math.min(lines.length, MAX_INLINE_LINES)} / ${lines.length}`}
                        </Text>
                      ) : null}
                    </>
                  );
                })()}
              </View>
            )
          ) : isImage && file.dataUrl ? (
            <MobileProjectImageView
              theme={theme}
              language={language}
              file={file}
              canEdit={props.canEdit}
              isOnline={isOnline}
              isWide={props.isWide}
              onAnalyzeImage={props.onAnalyzeImage}
              onReadCompanionNotes={props.onReadCompanionNotes}
              onOpenCompanionNotes={props.onOpenCompanionNotes}
              onOpenWikiLink={props.onOpenWikiLink}
            />
          ) : isAudio ? (
            <MobileProjectAudioView
              theme={theme}
              language={language}
              file={file}
              canEdit={props.canEdit}
              isOnline={isOnline}
              transcribeProgress={props.transcribeProgress}
              onDownloadMedia={props.onDownloadProjectMedia}
              onTranscribeAudio={props.onTranscribeAudio}
              onReadCompanionNotes={props.onReadCompanionNotes}
              onOpenCompanionNotes={props.onOpenCompanionNotes}
              onOpenWikiLink={props.onOpenWikiLink}
            />
          ) : isHtml ? (
            htmlSourceMode ? (
              <MobileProjectCodeView theme={theme} file={file} />
            ) : (
              <MobileProjectHtmlView
                theme={theme}
                language={language}
                file={file}
                rawHtml={file.content ?? ''}
                isWide={props.isWide}
                supportsV2={Boolean(props.supportsV2)}
                isOnline={isOnline}
                onRenderHtml={props.onRenderHtml}
                onRenderedHtmlChange={handleBundledHtmlChange}
                onShareHtml={handleShareHtmlDoc}
              />
            )
          ) : (
            <MobileProjectRichPreview
              theme={theme}
              language={language}
              file={file}
              canEdit={props.canEdit}
              supportsV2={Boolean(props.supportsV2)}
              supportsV9={Boolean(props.supportsV9)}
              isOnline={isOnline}
              onLoadPreview={props.onLoadRichPreview}
              onReadSpreadsheetSheet={props.onReadSpreadsheetSheet}
              onReadSpreadsheetCell={props.onReadSpreadsheetCell}
              onEditSpreadsheetCell={props.onEditSpreadsheetCell}
              onDownloadMedia={props.onDownloadProjectMedia}
            />
          )}

          {!editing && isMarkdown && (props.backlinks?.length ?? 0) > 0 ? (
            <View style={cardL2}>
              <Text style={[styles.sectionLabel, { color: c.muted }]}>
                {t('mobile.projects.backlinksTitle', { count: props.backlinks?.length ?? 0 })}
              </Text>
              {props.backlinks?.map((bl) => (
                <Pressable
                  key={bl.relPath}
                  onPress={() => props.onOpenLinkedFile?.(bl.relPath)}
                  style={styles.relatedRow}
                >
                  <Text style={[styles.fileName, { color: c.text }]}>{bl.title}</Text>
                  <Text style={[styles.metaText, { color: c.muted }]} numberOfLines={1}>
                    {bl.relPath}
                  </Text>
                </Pressable>
              ))}
            </View>
          ) : null}
        </ScrollView>
      )}

      {isMarkdown ? (
        <MobileDocOutlineSheet
          visible={outlineOpen}
          theme={theme}
          language={language}
          content={editing ? splitProjectFrontmatter(draft).body : rawDisplayProse}
          onJumpToOffset={(offset, length) => {
            if (!editing && editable) beginEdit();
            setJumpToOffset({ offset, length, seq: Date.now() });
          }}
          onClose={() => setOutlineOpen(false)}
        />
      ) : null}

      {isMarkdown && props.onRunAiInlineEdit ? (
        <MobileProjectAiInlineEditSheet
          visible={Boolean(aiSelection)}
          theme={theme}
          language={language}
          selectionText={aiSelection?.text ?? ''}
          onRunInlineEdit={(instruction, requestId) => {
            const split = splitProjectFrontmatter(draft);
            const start = aiSelection?.start ?? 0;
            const end = aiSelection?.end ?? 0;
            return props.onRunAiInlineEdit!({
              relPath: file.relPath,
              selectionText: aiSelection?.text ?? '',
              instruction,
              prefixContext: split.body.slice(Math.max(0, start - 600), start),
              suffixContext: split.body.slice(end, Math.min(split.body.length, end + 600)),
              requestId,
            });
          }}
          onCancelInlineEdit={props.onCancelAiInlineEdit}
          onAcceptReplacement={(replacement) => {
            if (!aiSelection) return;
            const split = splitProjectFrontmatter(draft);
            const nextBody = `${split.body.slice(0, aiSelection.start)}${replacement}${split.body.slice(aiSelection.end)}`;
            handleDraftChange(joinProjectFrontmatter(split.frontmatterBlock, nextBody));
            setAiSelection(null);
          }}
          onClose={() => setAiSelection(null)}
        />
      ) : null}
      <SafeModal
        visible={moreSheetOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setMoreSheetOpen(false)}
        onDismiss={() => moreModalTransitionRef.current?.notifyDismissed()}
      >
        <View style={[styles.viewerSheetBackdrop, { backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet }]}>
          <Pressable style={StyleSheet.absoluteFill} onPress={() => setMoreSheetOpen(false)} />
          <View
            style={[
              styles.viewerSheetCard,
              props.isWide
                ? {
                    width: '100%',
                    maxWidth: 520,
                    alignSelf: 'center',
                    borderRadius: 20,
                    marginBottom: Math.max(20, insets.bottom + 8),
                  }
                : null,
              {
                backgroundColor: c.surfaceL3,
                borderColor: c.fieldBorder,
                shadowColor: MOBILE_OVERLAY_COLORS.shadow,
                paddingBottom: Math.max(24, insets.bottom + 12),
              },
            ]}
          >
            <View style={[styles.viewerSheetGrabber, { backgroundColor: c.fieldBorder }]} />
            <View style={[styles.viewerSheetHead, { borderBottomColor: c.border }]}>
              <Text style={[styles.fileName, { color: c.text }]} numberOfLines={1}>
                {file.name}
              </Text>
              <Pressable
                onPress={() => setMoreSheetOpen(false)}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel={t('mobile.projects.close')}
              >
                <Reicon name="x" color={c.muted} size={16} boxSize={20} />
              </Pressable>
            </View>
            <View style={styles.viewerSheetBody}>
              {moreSheetOpen && props.projectId && isMarkdown && !editing && !props.offlineCached ? (
                <ProjectReading
                  projectId={props.projectId}
                  file={file}
                  progress={() => viewport.progress.current}
                  close={() => setMoreSheetOpen(false)}
                />
              ) : null}
              {canReadDocAloud ? (
                <Pressable
                  onPress={() => {
                    setMoreSheetOpen(false);
                    handleToggleReadDocAloud();
                  }}
                  style={styles.viewerSheetRow}
                  testID="projectViewer.more.readAloud"
                >
                  <Reicon
                    name={isReadingThisDoc ? 'stop' : 'volume'}
                    color={isReadingThisDoc ? c.accent : c.textSecondary}
                    size={16}
                    boxSize={20}
                  />
                  <Text style={[styles.viewerSheetRowText, { color: c.text }]}>
                    {t(isReadingThisDoc ? 'mobile.projects.stopReadAloudDoc' : 'mobile.projects.readAloudDoc')}
                  </Text>
                </Pressable>
              ) : null}
              {(isMarkdown || isCode || (file.capability.tier === 'editable' && !file.csvPreview && !isHtml)) &&
              displayProse.trim().length > 0 ? (
                <Pressable
                  onPress={() =>
                    runAfterMoreSheetDismiss(() =>
                      setSelectionSheetRequest({
                        text: isCode ? (file.content ?? displayProse) : displayProse,
                        title: file.name,
                        mode: isCode ? 'code' : isMarkdown ? 'markdown' : 'plain',
                        surface: 'project_file',
                        canAskAi: Boolean(props.onAskAiSelection && isOnline),
                      }),
                    )
                  }
                  style={styles.viewerSheetRow}
                  testID="projectViewer.more.selectText"
                >
                  <Reicon name="textCursor" color={c.textSecondary} size={16} boxSize={20} />
                  <Text style={[styles.viewerSheetRowText, { color: c.text }]}>{t('mobile.bots.selectText')}</Text>
                </Pressable>
              ) : null}
              {isMarkdown ? (
                <>
                  <Pressable
                    onPress={() => runAfterMoreSheetDismiss(() => setOutlineOpen(true))}
                    style={styles.viewerSheetRow}
                  >
                    <Reicon name="list" color={c.textSecondary} size={16} boxSize={20} />
                    <Text style={[styles.viewerSheetRowText, { color: c.text }]}>
                      {t('mobile.projects.pdfOutline')}
                    </Text>
                  </Pressable>
                  <Pressable
                    onPress={() => {
                      setMoreSheetOpen(false);
                      handleCopyMarkdownDoc();
                    }}
                    style={styles.viewerSheetRow}
                  >
                    <Reicon name="copy" color={c.textSecondary} size={16} boxSize={20} />
                    <Text style={[styles.viewerSheetRowText, { color: c.text }]}>
                      {t('mobile.projects.copyMarkdown')}
                    </Text>
                  </Pressable>
                  <Pressable
                    onPress={() => runAfterMoreSheetDismiss(() => void shareMarkdownFormat('md'))}
                    style={styles.viewerSheetRow}
                  >
                    <Reicon name="share" color={c.textSecondary} size={16} boxSize={20} />
                    <Text style={[styles.viewerSheetRowText, { color: c.text }]}>
                      {t('mobile.projects.exportMarkdown')}
                    </Text>
                  </Pressable>
                  <Pressable
                    onPress={() => runAfterMoreSheetDismiss(() => void shareMarkdownFormat('html'))}
                    style={styles.viewerSheetRow}
                  >
                    <Reicon name="fileCode" color={c.textSecondary} size={16} boxSize={20} />
                    <Text style={[styles.viewerSheetRowText, { color: c.text }]}>
                      {t('mobile.projects.exportHtml')}
                    </Text>
                  </Pressable>
                </>
              ) : null}
              {isHtml ? (
                <>
                  <Pressable
                    onPress={() => {
                      setMoreSheetOpen(false);
                      setHtmlSourceMode((v) => !v);
                    }}
                    style={styles.viewerSheetRow}
                  >
                    <Reicon name="fileCode" color={c.textSecondary} size={16} boxSize={20} />
                    <Text style={[styles.viewerSheetRowText, { color: c.text }]}>
                      {t(htmlSourceMode ? 'mobile.inbox.preview' : 'mobile.inbox.source')}
                    </Text>
                  </Pressable>
                  <Pressable
                    onPress={() => runAfterMoreSheetDismiss(() => handleShareHtmlDoc())}
                    style={styles.viewerSheetRow}
                  >
                    <Reicon name="share" color={c.textSecondary} size={16} boxSize={20} />
                    <Text style={[styles.viewerSheetRowText, { color: c.text }]}>
                      {t('mobile.projects.exportShare')}
                    </Text>
                  </Pressable>
                </>
              ) : null}
              {!isPdf && !isImage && !isAudio && file.capability.companionNotesRelPath && props.onOpenCompanionNotes ? (
                <Pressable
                  onPress={() => {
                    setMoreSheetOpen(false);
                    props.onOpenCompanionNotes?.(file.capability.companionNotesRelPath!, true);
                  }}
                  style={styles.viewerSheetRow}
                >
                  <Reicon name="fileText" color={c.textSecondary} size={16} boxSize={20} />
                  <Text style={[styles.viewerSheetRowText, { color: c.text }]}>
                    {t('mobile.projects.companionNotes')}
                  </Text>
                </Pressable>
              ) : null}
              <Pressable
                onPress={() => {
                  setMoreSheetOpen(false);
                  setShowRelated((v) => !v);
                }}
                style={styles.viewerSheetRow}
              >
                <Reicon name="clock" color={c.textSecondary} size={16} boxSize={20} />
                <Text style={[styles.viewerSheetRowText, { color: c.text }]}>
                  {t('mobile.projects.relatedConversations', { count: props.relatedConversations.length })}
                </Text>
              </Pressable>
              {!props.isWide && props.onToggleSplit && props.splitToggleLabel ? (
                <Pressable
                  onPress={() => {
                    setMoreSheetOpen(false);
                    props.onToggleSplit?.();
                  }}
                  style={styles.viewerSheetRow}
                >
                  <Reicon name="sidebar" color={c.textSecondary} size={16} boxSize={20} />
                  <Text style={[styles.viewerSheetRowText, { color: c.text }]}>{props.splitToggleLabel}</Text>
                </Pressable>
              ) : null}
            </View>
          </View>
        </View>
      </SafeModal>
      <MobileTextSelectionSheet
        request={selectionSheetRequest}
        language={language}
        onClose={() => setSelectionSheetRequest(null)}
        onDismiss={() => moreModalTransitionRef.current?.notifyDismissed()}
        onAskAiSelection={props.onAskAiSelection ? (selectedText) => props.onAskAiSelection?.(selectedText) : undefined}
      />
    </View>
  );
}
