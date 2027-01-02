import { toggleMarkdownTaskCheckboxAt } from '@tidehand/composer-kit';
import * as Clipboard from 'expo-clipboard';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Keyboard,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Reicon } from '../../components/Reicon';
import { RichMessageContent } from '../../components/RichMessageContent';
import { MobilePdfPreview } from '../../components/rich-content/MobilePdfPreview';
import { SafeModal } from '../../components/SafeModal';
import { mobileToast } from '../../components/toast';
import { tMobile, type MobileLanguage } from '../../i18n';
import { MOBILE_OVERLAY_COLORS, type MobileTheme } from '../../theme/tokens';
import { MobileMarkdownEditor } from './editor/MobileMarkdownEditor';
import {
  computeMobilePdfSplitMetrics,
  extractMobileCitedPdfPages,
  flattenMobilePdfOutline,
  formatMobileClippedPdfQuote,
  type MobilePdfViewMode,
  resolveInitialMobilePdfMode,
} from './mobilePdfLayoutHelpers';
import { mobileProjectPdfViewStyles as styles } from './mobileProjectPdfViewStyles';
import type { MobileProjectFileReadResult } from './projectClient';
import { formatProjectWikiLinksForPreview, stripProjectFrontmatter } from './projectMarkdownHelpers';
import type {
  MobileProjectOcrPdfPagesResult,
  MobileProjectPdfAnnotation,
  MobileProjectPdfHighlightColor,
  MobileProjectPdfHighlightRect,
  MobileProjectPdfInfoResult,
} from './projectMediaClient';
import { MobileProjectPdfAnnotationSheet } from './MobileProjectPdfAnnotationsSheet';

export function MobileProjectPdfView(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  file: MobileProjectFileReadResult;
  canEdit: boolean;
  snippetTarget?: { hostId: string; projectId: string };
  isWide?: boolean;
  targetPage?: number;
  targetPageSeq?: number;
  onDownloadProjectPdf?: (relPath: string, onProgress: (percent: number) => void) => Promise<{ localUri: string }>;
  onLoadPdfInfo?: (relPath: string) => Promise<MobileProjectPdfInfoResult>;
  onOcrPdfPages?: (relPath: string, pages: number[]) => Promise<MobileProjectOcrPdfPagesResult>;
  onExtractTableWithAi?: (relPath: string, page: number) => void;
  onAskPdfPrompt?: (prompt: string) => void;
  onOpenStandaloneNotes?: (relPath: string, exists: boolean) => void;
  onReadCompanionNotes?: (relPath: string) => Promise<MobileProjectFileReadResult | null>;
  onSaveCompanionNotes?: (
    relPath: string,
    content: string,
    expectedSha256?: string,
  ) => Promise<boolean | { ok: boolean; sha256?: string; content?: string }>;
  onOpenPdfCitation?: (cite: { fileName?: string; page: number; endPage?: number }) => void;
  onOpenWikiLink?: (target: string) => void;
  onNotesDirtyChange?: (dirty: boolean) => void;
  annotations?: readonly MobileProjectPdfAnnotation[];
  onCreateHighlight?: (params: {
    page: number;
    quote: string;
    rects: MobileProjectPdfHighlightRect[];
    color: MobileProjectPdfHighlightColor;
  }) => Promise<void>;
  onUpdateHighlight?: (
    ann: MobileProjectPdfAnnotation,
    patch: { color?: MobileProjectPdfHighlightColor; note?: string; syncToCompanionNotes?: boolean },
  ) => Promise<void>;
  onDeleteHighlight?: (ann: MobileProjectPdfAnnotation) => Promise<void>;
}) {
  const { theme, language, file, onDownloadProjectPdf, onLoadPdfInfo, onReadCompanionNotes } = props;
  const insets = useSafeAreaInsets();
  const [pdfMode, setPdfMode] = useState<MobilePdfViewMode>('source');
  const [pdfLocalUri, setPdfLocalUri] = useState<string | null>(null);
  const [pdfDownloadPct, setPdfDownloadPct] = useState(0);
  const [pdfDownloading, setPdfDownloading] = useState(false);
  const [pdfDownloadError, setPdfDownloadError] = useState<string | null>(null);
  const [activePdfPage, setActivePdfPage] = useState<number>(props.targetPage ?? 1);
  const [pdfJumpSeq, setPdfJumpSeq] = useState<number>(props.targetPageSeq ? 1 : 0);
  const [pdfInfo, setPdfInfo] = useState<MobileProjectPdfInfoResult | null>(null);
  const [ocrProgress, setOcrProgress] = useState<{ done: number; total: number } | null>(null);
  const ocrCancelledRef = useRef(false);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [fullscreenOpen, setFullscreenOpen] = useState(false);
  const [editingAnn, setEditingAnn] = useState<MobileProjectPdfAnnotation | null>(null);
  const handleUpdateEditingAnn = async (
    ann: MobileProjectPdfAnnotation,
    patch: { color?: MobileProjectPdfHighlightColor; note?: string; syncToCompanionNotes?: boolean },
  ) => {
    await props.onUpdateHighlight?.(ann, patch);
    if (!patch.syncToCompanionNotes || !mountedRef.current || prevRelPathRef.current !== file.relPath) return;
    const refreshed = onReadCompanionNotes ? await onReadCompanionNotes(companionRelPath).catch(() => null) : null;
    if (mountedRef.current && prevRelPathRef.current === file.relPath) {
      companionNotesRef.current = refreshed;
      setCompanionNotes(refreshed);
    }
  };
  const renderAnnSheet = (inline: boolean) =>
    editingAnn ? (
      <MobileProjectPdfAnnotationSheet
        inline={inline}
        visible
        theme={theme}
        language={language}
        annotation={editingAnn}
        canEdit={props.canEdit}
        onUpdate={handleUpdateEditingAnn}
        onDelete={(ann) => props.onDeleteHighlight?.(ann) ?? Promise.resolve()}
        onClose={() => setEditingAnn(null)}
      />
    ) : null;
  const [companionNotes, setCompanionNotes] = useState<MobileProjectFileReadResult | null>(null);
  const [notesEditing, setNotesEditing] = useState(false);
  const [notesDraft, setNotesDraft] = useState('');
  const [notesSaving, setNotesSaving] = useState(false);
  const [containerWidth, setContainerWidth] = useState(0);
  const [insertSnippet, setInsertSnippet] = useState<{ seq: number; text: string } | null>(null);
  const [keyboardHeight, setKeyboardHeight] = useState(0);

  const mountedRef = useRef(true);
  const activePdfPageRef = useRef(activePdfPage);
  activePdfPageRef.current = activePdfPage;
  const fullscreenEntryPageRef = useRef(activePdfPage);
  const lastPropJumpSeqRef = useRef<number>(props.targetPageSeq ?? 0);
  const notesDraftRef = useRef(notesDraft);
  notesDraftRef.current = notesDraft;
  const notesEditingRef = useRef(notesEditing);
  notesEditingRef.current = notesEditing;
  const companionNotesRef = useRef(companionNotes);
  companionNotesRef.current = companionNotes;
  const writeChainRef = useRef<Promise<unknown>>(Promise.resolve());
  const snippetSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      ocrCancelledRef.current = true;
    };
  }, []);

  useEffect(() => {
    if (!notesEditing) {
      setKeyboardHeight(0);
      return;
    }
    const showEvt = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvt = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const subShow = Keyboard.addListener(showEvt, (e) => {
      setKeyboardHeight(Math.max(0, Math.round(e.endCoordinates?.height ?? 0)));
    });
    const subHide = Keyboard.addListener(hideEvt, () => {
      setKeyboardHeight(0);
    });
    const subDidHide =
      Platform.OS === 'ios'
        ? Keyboard.addListener('keyboardDidHide', () => {
            setKeyboardHeight(0);
          })
        : null;
    return () => {
      subShow.remove();
      subHide.remove();
      subDidHide?.remove();
    };
  }, [notesEditing]);

  const metrics = useMemo(
    () => computeMobilePdfSplitMetrics({ isWide: Boolean(props.isWide), containerWidth }),
    [props.isWide, containerWidth],
  );
  const effectiveMode: MobilePdfViewMode = !metrics.canSplit && pdfMode === 'split' ? 'source' : pdfMode;

  const companionRelPath = file.capability.companionNotesRelPath ?? `${file.relPath.replace(/\.pdf$/i, '')}.notes.md`;
  const hasNotesContent = Boolean(companionNotes?.content?.trim());
  const notesExists = Boolean(file.capability.companionNotesRelPath) || Boolean(companionNotes);
  const notesDirty = notesEditing && notesDraft !== (companionNotes?.content ?? '');

  const activeNotesMarkdown = notesEditing ? notesDraft : (companionNotes?.content ?? '');
  const citedPages = useMemo(
    () => extractMobileCitedPdfPages(activeNotesMarkdown, file.name),
    [activeNotesMarkdown, file.name],
  );

  const prevRelPathRef = useRef(file.relPath);
  const modeInitializedForRef = useRef<string | null>(null);
  const userPickedModeRef = useRef(false);
  const prevCanSplitRef = useRef(metrics.canSplit);

  useEffect(() => {
    props.onNotesDirtyChange?.(notesDirty);
    return () => props.onNotesDirtyChange?.(false);
  }, [notesDirty, props.onNotesDirtyChange]);

  useEffect(() => {
    setNotesEditing(false);
    setInsertSnippet(null);
    setPdfInfo(null);
    setOcrProgress(null);
    ocrCancelledRef.current = true;
    setOutlineOpen(false);
    setFullscreenOpen(false);
    if (prevRelPathRef.current !== file.relPath) {
      prevRelPathRef.current = file.relPath;
      modeInitializedForRef.current = null;
      userPickedModeRef.current = false;
      prevCanSplitRef.current = metrics.canSplit;
      setActivePdfPage(1);
    }
  }, [file.relPath, metrics.canSplit]);

  // Silently probe companion notes when opening the Notes/Split view on a PDF whose notes
  // may have been created by the Lead BOT since the file was opened.
  useEffect(() => {
    if (effectiveMode === 'source' || companionNotes || notesEditing || !onReadCompanionNotes) return;
    let cancelled = false;
    void onReadCompanionNotes(companionRelPath)
      .then((res) => {
        if (!cancelled && res && mountedRef.current) setCompanionNotes(res);
      })
      .catch(() => {
        // Notes file does not exist yet.
      });
    return () => {
      cancelled = true;
    };
  }, [companionNotes, companionRelPath, effectiveMode, notesEditing, onReadCompanionNotes]);

  // Smart default mode once container width is measured for each opened PDF:
  // iPad with existing notes -> PDF-first asymmetric split; otherwise clean full-width PDF.
  // Also auto-upgrade to Split when the iPad container widens across the 720pt threshold
  // (e.g., tapping "Full document" or rotating to landscape) unless the user manually picked a mode.
  useEffect(() => {
    if (containerWidth <= 0) return;
    const wasCanSplit = prevCanSplitRef.current;
    prevCanSplitRef.current = metrics.canSplit;
    if (modeInitializedForRef.current !== file.relPath) {
      modeInitializedForRef.current = file.relPath;
      setPdfMode(
        resolveInitialMobilePdfMode({
          canSplit: metrics.canSplit,
          hasCompanionNotes: notesExists,
        }),
      );
      return;
    }
    if (!userPickedModeRef.current && !wasCanSplit && metrics.canSplit && notesExists) {
      setPdfMode((cur) => (cur === 'source' ? 'split' : cur));
    }
  }, [containerWidth, file.relPath, metrics.canSplit, notesExists]);

  useEffect(() => {
    if (!onLoadPdfInfo) return;
    let cancelled = false;
    void onLoadPdfInfo(file.relPath)
      .then((info) => {
        if (!cancelled) setPdfInfo(info);
      })
      .catch(() => {
        if (!cancelled) setPdfInfo(null);
      });
    return () => {
      cancelled = true;
    };
  }, [file.relPath, onLoadPdfInfo]);

  useEffect(() => {
    if (!props.targetPage || !props.targetPageSeq) return;
    if (props.targetPageSeq === lastPropJumpSeqRef.current) return;
    lastPropJumpSeqRef.current = props.targetPageSeq;
    setActivePdfPage(props.targetPage);
    setPdfJumpSeq((v) => v + 1);
    setPdfMode((cur) => (cur === 'notes' ? (metrics.canSplit ? 'split' : 'source') : cur));
  }, [metrics.canSplit, props.targetPage, props.targetPageSeq]);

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

  const onOpenPdfCitationRef = useRef(props.onOpenPdfCitation);
  onOpenPdfCitationRef.current = props.onOpenPdfCitation;
  const canSplitRef = useRef(metrics.canSplit);
  canSplitRef.current = metrics.canSplit;

  const handleCompanionNoteCitation = useCallback(
    (cite: { fileName?: string; page: number; endPage?: number }) => {
      if (!cite.fileName || cite.fileName.toLowerCase() === file.name.toLowerCase()) {
        setActivePdfPage(cite.page);
        setPdfJumpSeq((v) => v + 1);
        setPdfMode((cur) => (cur === 'notes' ? (canSplitRef.current ? 'split' : 'source') : cur));
        return;
      }
      onOpenPdfCitationRef.current?.(cite);
    },
    [file.name],
  );

  const enqueueWrite = <T,>(task: () => Promise<T>): Promise<T> => {
    const next = writeChainRef.current.then(task, task);
    writeChainRef.current = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const persistCompanionNotes = (
    buildNextContent: () => { submittedBase?: string; nextContent: string } | null,
    opts?: { exitEdit?: boolean; silentToast?: boolean; appendClip?: { page: number; quote: string } },
  ): Promise<boolean> => {
    if (!props.onSaveCompanionNotes) return Promise.resolve(false);
    const targetPdfRel = file.relPath;
    const targetNotesRel = companionRelPath;
    const targetFileName = file.name;
    const headingSuffix = tMobile(language, 'mobile.projects.pdfNotesHeadingSuffix');

    return enqueueWrite(async () => {
      if (!mountedRef.current || prevRelPathRef.current !== targetPdfRel) return false;
      const built = buildNextContent();
      if (!built) return false;
      const { submittedBase, nextContent } = built;
      const wasEditing = notesEditingRef.current;

      setNotesSaving(true);
      try {
        const rawRes = await props.onSaveCompanionNotes!(
          targetNotesRel,
          nextContent,
          companionNotesRef.current?.sha256 ?? '',
        );
        const ok = typeof rawRes === 'boolean' ? rawRes : Boolean(rawRes?.ok);
        if (!mountedRef.current || prevRelPathRef.current !== targetPdfRel) return ok;
        if (ok) {
          const returnedSha = typeof rawRes === 'object' && rawRes ? rawRes.sha256 : undefined;
          const returnedContent =
            typeof rawRes === 'object' && rawRes && typeof rawRes.content === 'string' ? rawRes.content : nextContent;
          const updatedRecord: MobileProjectFileReadResult = companionNotesRef.current
            ? {
                ...companionNotesRef.current,
                content: returnedContent,
                ...(returnedSha ? { sha256: returnedSha } : {}),
              }
            : {
                relPath: targetNotesRel,
                name: targetNotesRel.split('/').pop() ?? `${targetFileName}.notes.md`,
                ext: '.md',
                size: returnedContent.length,
                mtimeMs: Date.now(),
                ...(returnedSha ? { sha256: returnedSha } : {}),
                content: returnedContent,
                capability: { relPath: targetNotesRel, tier: 'editable', editable: true, aiReadOnly: false },
              };
          companionNotesRef.current = updatedRecord;
          setCompanionNotes(updatedRecord);

          const liveDraft = notesDraftRef.current;
          const expectedBeforeWrite = submittedBase ?? nextContent;
          const userTypedInFlight = wasEditing && liveDraft !== expectedBeforeWrite;

          if (opts?.exitEdit && !userTypedInFlight) {
            setNotesEditing(false);
            setInsertSnippet(null);
          } else if (notesEditingRef.current) {
            if (userTypedInFlight && opts?.appendClip) {
              // Preserve keystrokes typed during clip write by appending excerpt onto live draft.
              const merged = formatMobileClippedPdfQuote({
                fileName: targetFileName,
                headingSuffix,
                existingContent: liveDraft,
                page: opts.appendClip.page,
                quote: opts.appendClip.quote,
              });
              setNotesDraft(merged);
            } else if (!userTypedInFlight) {
              setNotesDraft(returnedContent);
            }
          }
          if (!opts?.silentToast) {
            mobileToast.success(tMobile(language, 'mobile.projects.saved'));
          }
        }
        return ok;
      } finally {
        if (mountedRef.current) setNotesSaving(false);
      }
    });
  };

  const handleBeginEdit = () => {
    const stem = file.name.replace(/\.[^/.]+$/, '') || file.name;
    const suffix = tMobile(language, 'mobile.projects.pdfNotesHeadingSuffix');
    setInsertSnippet(null);
    setNotesDraft(companionNotes?.content ?? `# ${stem} ${suffix}\n\n- [p.${activePdfPage}] `);
    setNotesEditing(true);
  };

  const handleCancelEdit = () => {
    if (!notesDirty) {
      setNotesEditing(false);
      setInsertSnippet(null);
      return;
    }
    Alert.alert(tMobile(language, 'mobile.projects.unsavedTitle'), tMobile(language, 'mobile.projects.unsavedDesc'), [
      { text: tMobile(language, 'mobile.projects.unsavedStay'), style: 'cancel' },
      {
        text: tMobile(language, 'mobile.projects.unsavedDiscard'),
        style: 'destructive',
        onPress: () => {
          setNotesEditing(false);
          setInsertSnippet(null);
        },
      },
    ]);
  };

  const handleFinishEdit = () => {
    if (!notesDirty) {
      setNotesEditing(false);
      setInsertSnippet(null);
      return;
    }
    void persistCompanionNotes(() => ({ submittedBase: notesDraftRef.current, nextContent: notesDraftRef.current }), {
      exitEdit: true,
    });
  };

  const handleInsertPageAnchor = () => {
    snippetSeqRef.current += 1;
    setInsertSnippet({ seq: snippetSeqRef.current, text: `[p.${activePdfPage}] ` });
  };

  const handleToggleNotesCheckbox = (taskIndex: number) => {
    if (!props.canEdit) return;
    void persistCompanionNotes(
      () => {
        const cur = companionNotesRef.current?.content;
        if (!cur) return null;
        const next = toggleMarkdownTaskCheckboxAt(cur, taskIndex);
        return next ? { submittedBase: cur, nextContent: next } : null;
      },
      { exitEdit: false, silentToast: true },
    );
  };

  const handleClipPdfSelection = ({ page, quote }: { page: number; quote: string }) => {
    if (!props.canEdit || !props.onSaveCompanionNotes) return;
    void persistCompanionNotes(
      () => {
        const base = notesEditingRef.current ? notesDraftRef.current : companionNotesRef.current?.content;
        const nextContent = formatMobileClippedPdfQuote({
          fileName: file.name,
          headingSuffix: tMobile(language, 'mobile.projects.pdfNotesHeadingSuffix'),
          existingContent: base,
          page,
          quote,
        });
        return { submittedBase: base ?? '', nextContent };
      },
      { exitEdit: false, silentToast: true, appendClip: { page, quote } },
    ).then((ok) => {
      if (ok && mountedRef.current) {
        if (metrics.canSplit && effectiveMode === 'source') setPdfMode('split');
        mobileToast.success(tMobile(language, 'mobile.projects.pdfClippedToast'));
      }
    });
  };

  const handleAskPdfSelection = ({ page, quote }: { page: number; quote: string }) => {
    const clipped = quote.length > 800 ? `${quote.slice(0, 800)}…` : quote;
    props.onAskPdfPrompt?.(`Regarding [${file.name} p.${page}]:\n> ${clipped.replace(/\n/g, '\n> ')}\n\n`);
  };

  const handleOpenFullscreen = () => {
    fullscreenEntryPageRef.current = activePdfPageRef.current;
    setFullscreenOpen(true);
  };

  const handleCloseFullscreen = () => {
    setFullscreenOpen(false);
    if (activePdfPageRef.current !== fullscreenEntryPageRef.current) {
      setPdfJumpSeq((v) => v + 1);
    }
  };

  const handleCopyNotes = () => {
    const text = activeNotesMarkdown.trim();
    if (!text) return;
    void Clipboard.setStringAsync(text)
      .then(() => mobileToast.success(tMobile(language, 'common.action.copied')))
      .catch(() => {
        // Ignore clipboard errors in restricted contexts.
      });
  };

  const handleSummarizeOrRefine = () => {
    if (!props.onAskPdfPrompt) return;
    const prompt = hasNotesContent
      ? tMobile(language, 'mobile.projects.pdfRefineNotesPrompt', {
          pdfPath: file.relPath,
          notesPath: companionRelPath,
        })
      : tMobile(language, 'mobile.projects.pdfSummarizePrompt', {
          pdfPath: file.relPath,
          notesPath: companionRelPath,
        });
    props.onAskPdfPrompt(prompt);
  };

  const handleRunScannedPdfOcr = async () => {
    if (!props.onOcrPdfPages || ocrProgress) return;
    const targets =
      pdfInfo?.lowTextPages && pdfInfo.lowTextPages.length > 0
        ? [...pdfInfo.lowTextPages]
        : Array.from({ length: Math.max(0, pdfInfo?.pageCount ?? 0) }, (_, idx) => idx + 1);
    if (targets.length === 0) return;
    ocrCancelledRef.current = false;
    setOcrProgress({ done: 0, total: targets.length });
    let totalDone = 0;
    const CHUNK = 4;
    try {
      for (let i = 0; i < targets.length; i += CHUNK) {
        if (ocrCancelledRef.current || !mountedRef.current) break;
        const batch = targets.slice(i, i + CHUNK);
        const res = await props.onOcrPdfPages(file.relPath, batch);
        if (!mountedRef.current) return;
        totalDone += res.processedPages.length;
        setPdfInfo((prev) =>
          prev
            ? {
                ...prev,
                lowTextPages: res.lowTextPages,
                isScannedSuspected: res.isScannedSuspected,
                ocrPageNumbers: res.ocrPageNumbers,
              }
            : prev,
        );
        setOcrProgress({ done: Math.min(targets.length, i + batch.length), total: targets.length });
      }
      if (!mountedRef.current) return;
      if (ocrCancelledRef.current) {
        mobileToast.info(tMobile(language, 'mobile.projects.pdfOcrCancelledToast'));
      } else {
        mobileToast.success(tMobile(language, 'mobile.projects.pdfOcrDoneToast', { count: totalDone }));
      }
    } catch (err) {
      if (mountedRef.current) {
        mobileToast.error(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current) setOcrProgress(null);
    }
  };

  const modeTabs: ReadonlyArray<
    readonly [
      MobilePdfViewMode,
      'mobile.projects.pdfSourceTab' | 'mobile.projects.pdfSplitTab' | 'mobile.projects.pdfNotesTab',
    ]
  > = metrics.canSplit
    ? [
        ['source', 'mobile.projects.pdfSourceTab'],
        ['split', 'mobile.projects.pdfSplitTab'],
        ['notes', 'mobile.projects.pdfNotesTab'],
      ]
    : [
        ['source', 'mobile.projects.pdfSourceTab'],
        ['notes', 'mobile.projects.pdfNotesTab'],
      ];

  const notesIsFull = effectiveMode === 'notes';
  const inlinePdfVisible = effectiveMode !== 'notes' && !fullscreenOpen;
  // On Android (3-slot WebView pool), release the inline WebView while Fullscreen Modal is open
  // so two PDF.js WebViews never compete for modal slots and evict visible chat HTML previews.
  const mountInlinePdf = Boolean(pdfLocalUri) && !(Platform.OS === 'android' && fullscreenOpen);
  const flushPhonePdf = !metrics.canSplit;
  const editorBottomPadding =
    keyboardHeight > 0 ? (Platform.OS === 'ios' ? keyboardHeight + 6 : 8) : Math.max(10, insets.bottom);

  return (
    <View
      style={[
        styles.pdfWrap,
        {
          paddingHorizontal: flushPhonePdf ? 0 : metrics.horizontalPadding,
          paddingBottom: flushPhonePdf ? 0 : 8,
        },
      ]}
      onLayout={(e) => {
        const w = Math.round(e.nativeEvent.layout.width);
        if (w > 0 && Math.abs(w - containerWidth) > 8) setContainerWidth(w);
      }}
    >
      <View style={[styles.pdfActionRow, flushPhonePdf && styles.pdfActionRowPhone]}>
        <View
          style={[
            styles.pdfSegWrap,
            {
              flex: metrics.canSplit ? undefined : 1,
              backgroundColor: theme.colors.quiet,
              borderColor: theme.colors.border,
            },
          ]}
        >
          {modeTabs.map(([tab, labelKey]) => {
            const active = effectiveMode === tab;
            return (
              <Pressable
                key={tab}
                onPress={() => {
                  userPickedModeRef.current = true;
                  setPdfMode(tab);
                }}
                style={[
                  styles.pdfSegBtn,
                  metrics.canSplit ? styles.pdfSegBtnWide : undefined,
                  active
                    ? { backgroundColor: theme.scheme === 'dark' ? theme.colors.raised : theme.colors.surface }
                    : undefined,
                ]}
              >
                <View style={styles.segLabelRow}>
                  <Text style={[styles.ghostBtnText, { color: active ? theme.colors.text : theme.colors.muted }]}>
                    {tMobile(language, labelKey)}
                  </Text>
                  {tab === 'notes' && notesDirty ? (
                    <View style={[styles.dirtyDot, { backgroundColor: theme.colors.warning }]} />
                  ) : null}
                </View>
              </Pressable>
            );
          })}
        </View>

        <View style={styles.inlineActions}>
          {(pdfInfo?.outline?.length ?? 0) > 0 && effectiveMode !== 'notes' ? (
            <Pressable
              onPress={() => setOutlineOpen(true)}
              style={[styles.ghostBtn, { borderColor: theme.colors.border, backgroundColor: theme.colors.surfaceL2 }]}
              testID="projectPdf.outline"
            >
              <Text style={[styles.ghostBtnText, { color: theme.colors.text }]}>
                {tMobile(language, 'mobile.projects.pdfOutline')}
              </Text>
            </Pressable>
          ) : null}
          {props.onExtractTableWithAi && effectiveMode !== 'notes' ? (
            <Pressable
              onPress={() => props.onExtractTableWithAi?.(file.relPath, activePdfPage)}
              style={[styles.ghostBtn, { borderColor: theme.colors.border, backgroundColor: theme.colors.surfaceL2 }]}
              testID="projectPdf.extractTable"
            >
              <Text style={[styles.ghostBtnText, { color: theme.colors.text }]}>
                {tMobile(language, 'mobile.projects.pdfExtractTable')}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      {props.canEdit && props.onOcrPdfPages && (pdfInfo?.isScannedSuspected || ocrProgress) ? (
        <View
          style={[
            styles.ocrBanner,
            {
              paddingHorizontal: flushPhonePdf ? 12 : 10,
              borderBottomColor: theme.colors.border,
              borderLeftColor: theme.colors.accent,
              backgroundColor: theme.colors.surface,
            },
          ]}
        >
          <Reicon name="sparkles" color={theme.colors.accent} size={13} boxSize={16} />
          <Text style={[styles.ocrBannerText, { color: theme.colors.muted }]} numberOfLines={1}>
            {ocrProgress
              ? tMobile(language, 'mobile.projects.pdfOcrProgress', {
                  done: ocrProgress.done,
                  total: ocrProgress.total,
                })
              : tMobile(language, 'mobile.projects.pdfScannedNotice', {
                  count: pdfInfo?.lowTextPages?.length || pdfInfo?.pageCount || 0,
                })}
          </Text>
          {ocrProgress ? (
            <Pressable
              onPress={() => {
                ocrCancelledRef.current = true;
              }}
              style={[styles.ghostBtn, { borderColor: theme.colors.border, backgroundColor: theme.colors.surfaceL2 }]}
            >
              <Text style={[styles.ghostBtnText, { color: theme.colors.text }]}>
                {tMobile(language, 'common.action.cancel')}
              </Text>
            </Pressable>
          ) : (
            <Pressable
              onPress={() => void handleRunScannedPdfOcr()}
              style={[styles.ghostBtn, { borderColor: theme.colors.border, backgroundColor: theme.colors.surfaceL2 }]}
              testID="projectPdf.runOcr"
            >
              <Text style={[styles.ghostBtnText, { color: theme.colors.text }]}>
                {tMobile(language, 'mobile.projects.pdfRunOcr')}
              </Text>
            </Pressable>
          )}
        </View>
      ) : null}

      <View style={[styles.pdfBody, effectiveMode === 'split' ? styles.pdfWideRow : styles.pdfSingleCol]}>
        <View
          pointerEvents={inlinePdfVisible ? 'auto' : 'none'}
          accessibilityElementsHidden={!inlinePdfVisible}
          importantForAccessibility={inlinePdfVisible ? 'auto' : 'no-hide-descendants'}
          style={[
            styles.pdfCanvasBox,
            flushPhonePdf
              ? [
                  styles.pdfCanvasFlush,
                  { borderTopColor: theme.colors.border, backgroundColor: theme.colors.background },
                ]
              : { borderColor: theme.colors.border, backgroundColor: theme.colors.background },
            !inlinePdfVisible && styles.pdfCanvasHidden,
          ]}
        >
          {pdfDownloading ? (
            <View style={styles.pdfCenterState}>
              <ActivityIndicator color={theme.colors.accent} />
              <Text style={[styles.metaText, { color: theme.colors.muted, marginTop: 8 }]}>
                {tMobile(language, 'mobile.projects.pdfDownloading', { percent: pdfDownloadPct })}
              </Text>
            </View>
          ) : mountInlinePdf && pdfLocalUri ? (
            <MobilePdfPreview
              localUri={pdfLocalUri}
              name={file.name}
              language={language}
              active={inlinePdfVisible}
              slotPriority="inline"
              bottomInset={flushPhonePdf ? insets.bottom : 0}
              targetPage={activePdfPage}
              targetPageSeq={pdfJumpSeq}
              onPageChange={(pg) => setActivePdfPage(pg)}
              onExpandFullscreen={handleOpenFullscreen}
              onClipSelection={props.canEdit && props.onSaveCompanionNotes ? handleClipPdfSelection : undefined}
              onAskSelection={props.onAskPdfPrompt ? handleAskPdfSelection : undefined}
              highlights={props.annotations}
              onHighlightSelection={
                props.canEdit && props.onCreateHighlight ? (p) => void props.onCreateHighlight?.(p) : undefined
              }
              onTapHighlight={(hit) => setEditingAnn((props.annotations ?? []).find((a) => a.id === hit.id) ?? null)}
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

        {effectiveMode !== 'source' ? (
          <View
            style={[
              styles.notesPaneRoot,
              notesIsFull
                ? [
                    styles.notesPaneFull,
                    {
                      borderTopColor: theme.colors.border,
                      backgroundColor: theme.colors.background,
                      paddingHorizontal: flushPhonePdf ? 10 : 0,
                    },
                  ]
                : [
                    styles.notesPaneSplit,
                    {
                      width: metrics.notesPaneWidth,
                      backgroundColor: theme.colors.surfaceL2,
                      borderColor: theme.colors.border,
                    },
                  ],
            ]}
          >
            <View
              style={[
                styles.pdfNotesHeader,
                {
                  borderBottomColor: theme.colors.border,
                  paddingHorizontal: notesIsFull ? 4 : 12,
                },
              ]}
            >
              <View style={styles.notesTitleWrap}>
                {!(effectiveMode === 'split' && notesEditing && metrics.notesPaneWidth < 330) ? (
                  <Text style={[styles.fileName, { color: theme.colors.text }]} numberOfLines={1}>
                    {companionRelPath.split('/').pop() ?? tMobile(language, 'mobile.projects.companionNotes')}
                  </Text>
                ) : null}
                {notesDirty ? <View style={[styles.dirtyDot, { backgroundColor: theme.colors.warning }]} /> : null}
              </View>

              <View style={styles.inlineActions}>
                {!notesEditing && hasNotesContent ? (
                  <>
                    <Pressable
                      onPress={handleCopyNotes}
                      hitSlop={6}
                      accessibilityLabel={tMobile(language, 'mobile.projects.pdfNotesCopy')}
                      style={styles.iconBtn}
                    >
                      <Reicon name="copy" color={theme.colors.textSecondary} size={14} boxSize={18} />
                    </Pressable>
                    {props.onAskPdfPrompt ? (
                      <Pressable
                        onPress={handleSummarizeOrRefine}
                        hitSlop={6}
                        accessibilityLabel={tMobile(language, 'mobile.projects.pdfNotesRefine')}
                        style={styles.iconBtn}
                      >
                        <Reicon name="sparkles" color={theme.colors.textSecondary} size={14} boxSize={18} />
                      </Pressable>
                    ) : null}
                    {notesExists && props.onOpenStandaloneNotes ? (
                      <Pressable
                        onPress={() => props.onOpenStandaloneNotes?.(companionRelPath, true)}
                        hitSlop={6}
                        accessibilityLabel={tMobile(language, 'mobile.projects.pdfNotesOpenStandalone')}
                        style={styles.iconBtn}
                      >
                        <Reicon name="arrowUpRight" color={theme.colors.textSecondary} size={14} boxSize={18} />
                      </Pressable>
                    ) : null}
                  </>
                ) : null}

                {props.canEdit && props.onSaveCompanionNotes && (hasNotesContent || notesEditing) ? (
                  notesEditing ? (
                    <>
                      <Pressable
                        onPress={handleInsertPageAnchor}
                        style={[styles.ghostBtn, { borderColor: theme.colors.border }]}
                      >
                        <Text style={[styles.ghostBtnText, { color: theme.colors.text }]}>
                          {tMobile(language, 'mobile.projects.pdfInsertPageAnchor', { page: activePdfPage })}
                        </Text>
                      </Pressable>
                      {notesDirty ? (
                        <Pressable
                          disabled={notesSaving}
                          onPress={() =>
                            void persistCompanionNotes(
                              () => ({ submittedBase: notesDraftRef.current, nextContent: notesDraftRef.current }),
                              { exitEdit: false },
                            )
                          }
                          style={[
                            styles.ghostBtn,
                            { borderColor: theme.colors.border, opacity: notesSaving ? 0.5 : 1 },
                          ]}
                        >
                          <Text style={[styles.ghostBtnText, { color: theme.colors.text }]}>
                            {notesSaving
                              ? tMobile(language, 'mobile.projects.saving')
                              : tMobile(language, 'mobile.projects.save')}
                          </Text>
                        </Pressable>
                      ) : null}
                      <Pressable
                        disabled={notesSaving}
                        onPress={handleFinishEdit}
                        style={[
                          styles.neutralCta,
                          { backgroundColor: theme.colors.ctaNeutral, opacity: notesSaving ? 0.5 : 1 },
                        ]}
                      >
                        <Text style={[styles.neutralCtaText, { color: theme.colors.onCtaNeutral }]}>
                          {tMobile(language, 'mobile.projects.pdfNotesDone')}
                        </Text>
                      </Pressable>
                      <Pressable
                        onPress={handleCancelEdit}
                        hitSlop={6}
                        accessibilityLabel={tMobile(language, 'mobile.projects.cancel')}
                        style={styles.iconBtn}
                      >
                        <Reicon name="x" color={theme.colors.muted} size={14} boxSize={18} />
                      </Pressable>
                    </>
                  ) : (
                    <Pressable
                      onPress={handleBeginEdit}
                      style={[styles.ghostBtn, { borderColor: theme.colors.border }]}
                    >
                      <Text style={[styles.ghostBtnText, { color: theme.colors.text }]}>
                        {tMobile(language, 'mobile.projects.edit')}
                      </Text>
                    </Pressable>
                  )
                ) : null}
              </View>
            </View>

            {citedPages.length > 0 ? (
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                style={[styles.citedRailScroll, { borderBottomColor: theme.colors.border }]}
                contentContainerStyle={[styles.citedRail, { paddingHorizontal: notesIsFull ? 4 : 12 }]}
              >
                <Text style={[styles.citedLabel, { color: theme.colors.muted }]}>
                  {tMobile(language, 'mobile.projects.pdfCitedPages')}
                </Text>
                {citedPages.map((pg) => {
                  const isCur = pg === activePdfPage;
                  return (
                    <Pressable
                      key={pg}
                      accessibilityRole="button"
                      accessibilityLabel={`p.${pg}`}
                      onPress={() => handleCompanionNoteCitation({ page: pg })}
                      style={[
                        styles.citedChip,
                        {
                          borderColor: isCur ? theme.colors.accent : theme.colors.border,
                          backgroundColor: isCur ? theme.colors.selected : theme.colors.surface,
                        },
                      ]}
                    >
                      <Text style={[styles.citedChipText, { color: theme.colors.text }]}>{`p.${pg}`}</Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
            ) : null}

            {notesEditing ? (
              <View
                style={[
                  styles.notesEditorWrap,
                  { paddingHorizontal: notesIsFull ? 4 : 12, paddingBottom: editorBottomPadding },
                ]}
              >
                <MobileMarkdownEditor
                  snippetTarget={props.snippetTarget}
                  theme={theme}
                  language={language}
                  value={notesDraft}
                  isMarkdown
                  fillHeight
                  frameless
                  insertSnippet={insertSnippet}
                  onInsertSnippetConsumed={(seq) => setInsertSnippet((cur) => (cur?.seq === seq ? null : cur))}
                  onChange={setNotesDraft}
                  onAskAiSelection={
                    props.onAskPdfPrompt
                      ? (sel) => {
                          const clipped = sel.length > 800 ? `${sel.slice(0, 800)}…` : sel;
                          props.onAskPdfPrompt?.(
                            `Regarding this excerpt from \`${companionRelPath}\`:\n> ${clipped.replace(/\n/g, '\n> ')}\n\n`,
                          );
                        }
                      : undefined
                  }
                />
              </View>
            ) : (
              <ScrollView
                style={styles.notesScroll}
                contentContainerStyle={[
                  styles.notesScrollContent,
                  { paddingHorizontal: notesIsFull ? 6 : 12, paddingBottom: Math.max(28, insets.bottom + 16) },
                ]}
                keyboardShouldPersistTaps="handled"
              >
                {hasNotesContent ? (
                  <RichMessageContent
                    text={formatProjectWikiLinksForPreview(stripProjectFrontmatter(companionNotes?.content ?? ''))}
                    language={language}
                    selectable={true}
                    onOpenPdfCitation={handleCompanionNoteCitation}
                    onOpenWikiLink={props.onOpenWikiLink}
                    onToggleTaskCheckbox={props.canEdit ? handleToggleNotesCheckbox : undefined}
                  />
                ) : (
                  <View style={styles.emptyNotesBox}>
                    <Reicon name="fileText" color={theme.colors.muted} size={24} boxSize={32} />
                    <Text style={[styles.emptyTitle, { color: theme.colors.text }]}>
                      {tMobile(language, 'mobile.projects.pdfNotesEmptyTitle')}
                    </Text>
                    <Text style={[styles.metaText, { color: theme.colors.muted, textAlign: 'center' }]}>
                      {tMobile(language, 'mobile.projects.pdfNotesEmptyDesc')}
                    </Text>
                    <View style={styles.emptyActions}>
                      {props.canEdit && props.onSaveCompanionNotes ? (
                        <Pressable
                          onPress={handleBeginEdit}
                          style={[styles.neutralCta, { backgroundColor: theme.colors.ctaNeutral }]}
                        >
                          <Text style={[styles.neutralCtaText, { color: theme.colors.onCtaNeutral }]}>
                            {tMobile(language, 'mobile.projects.pdfNotesStartWriting')}
                          </Text>
                        </Pressable>
                      ) : null}
                      {props.onAskPdfPrompt ? (
                        <Pressable
                          onPress={handleSummarizeOrRefine}
                          style={[styles.ghostBtn, { borderColor: theme.colors.border }]}
                        >
                          <Text style={[styles.ghostBtnText, { color: theme.colors.text }]}>
                            {tMobile(language, 'mobile.projects.pdfNotesSummarize')}
                          </Text>
                        </Pressable>
                      ) : null}
                    </View>
                  </View>
                )}
              </ScrollView>
            )}
          </View>
        ) : null}
      </View>

      <SafeModal visible={outlineOpen} transparent animationType="fade" onRequestClose={() => setOutlineOpen(false)}>
        <View style={[styles.modalBackdrop, { backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet }]}>
          <Pressable style={StyleSheet.absoluteFill} onPress={() => setOutlineOpen(false)} />
          <View
            style={[
              styles.outlineSheet,
              { backgroundColor: theme.colors.surfaceL3, borderColor: theme.colors.fieldBorder },
            ]}
          >
            <View
              style={[
                styles.pdfNotesHeader,
                {
                  paddingHorizontal: 0,
                  paddingBottom: 10,
                  borderBottomColor: theme.colors.border,
                },
              ]}
            >
              <Text style={[styles.fileName, { color: theme.colors.text }]}>
                {tMobile(language, 'mobile.projects.pdfOutline')}
                {pdfInfo?.pageCount ? ` (${pdfInfo.pageCount})` : ''}
              </Text>
              <Pressable onPress={() => setOutlineOpen(false)} hitSlop={8}>
                <Reicon name="x" color={theme.colors.muted} size={16} boxSize={20} />
              </Pressable>
            </View>
            <ScrollView style={{ maxHeight: 380 }} contentContainerStyle={{ gap: 6, paddingTop: 10 }}>
              {flattenMobilePdfOutline(pdfInfo?.outline ?? []).map((item, idx) => (
                <Pressable
                  key={`${item.title}-${idx}`}
                  onPress={() => {
                    if (item.page) {
                      setActivePdfPage(item.page);
                      setPdfJumpSeq((v) => v + 1);
                      if (effectiveMode === 'notes') setPdfMode(metrics.canSplit ? 'split' : 'source');
                    }
                    setOutlineOpen(false);
                  }}
                  style={[
                    styles.outlineRow,
                    {
                      backgroundColor: theme.colors.surfaceL2,
                      borderColor: theme.colors.border,
                      marginLeft: Math.min(3, item.depth) * 12,
                    },
                  ]}
                >
                  <Text style={[styles.ghostBtnText, { color: theme.colors.text, flex: 1 }]} numberOfLines={1}>
                    {item.title}
                  </Text>
                  {item.page ? (
                    <Text style={[styles.metaText, { color: theme.colors.muted }]}>p.{item.page}</Text>
                  ) : null}
                </Pressable>
              ))}
            </ScrollView>
          </View>
        </View>
      </SafeModal>

      <SafeModal
        visible={fullscreenOpen && Boolean(pdfLocalUri)}
        transparent={false}
        animationType="fade"
        onRequestClose={() => {
          if (editingAnn) setEditingAnn(null);
          else handleCloseFullscreen();
        }}
      >
        <View
          style={[
            styles.fullscreenRoot,
            { backgroundColor: theme.colors.background, paddingTop: Math.max(12, insets.top) },
          ]}
        >
          <View style={[styles.fullscreenBar, { borderBottomColor: theme.colors.border }]}>
            <Text style={[styles.fileName, { color: theme.colors.text, flex: 1 }]} numberOfLines={1}>
              {file.name}
            </Text>
            <Pressable
              onPress={handleCloseFullscreen}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={tMobile(language, 'common.action.close')}
            >
              <Reicon name="x" color={theme.colors.text} size={18} boxSize={22} />
            </Pressable>
          </View>
          {pdfLocalUri ? (
            <View style={{ flex: 1 }}>
              <MobilePdfPreview
                localUri={pdfLocalUri}
                name={file.name}
                language={language}
                active={fullscreenOpen}
                slotPriority="modal"
                bottomInset={insets.bottom}
                targetPage={activePdfPage}
                targetPageSeq={pdfJumpSeq}
                onPageChange={(pg) => setActivePdfPage(pg)}
                onClipSelection={props.canEdit && props.onSaveCompanionNotes ? handleClipPdfSelection : undefined}
                onAskSelection={props.onAskPdfPrompt ? handleAskPdfSelection : undefined}
                highlights={props.annotations}
                onHighlightSelection={
                  props.canEdit && props.onCreateHighlight ? (p) => void props.onCreateHighlight?.(p) : undefined
                }
                onTapHighlight={(hit) => setEditingAnn((props.annotations ?? []).find((a) => a.id === hit.id) ?? null)}
              />
            </View>
          ) : null}
          {fullscreenOpen ? renderAnnSheet(true) : null}
        </View>
      </SafeModal>

      {!fullscreenOpen ? renderAnnSheet(false) : null}
    </View>
  );
}
