import type { Href } from 'expo-router';
import { type ReactNode, useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { normalizeLocale } from '@tidehand/i18n';
import { enSharedCatalog, translateForShared, type SharedStaticKey } from '@tidehand/i18n/shared';
import type { StructuredContextRef } from '@tidehand/composer-kit';
import type { MobileResolvedLocalImage } from '../../components/rich-content/MobileMarkdownImage';
import { mobileToast } from '../../components/toast';
import { useRemoteActions } from '../../context/RemoteAppContext';
import type { MobileBotSummary } from '../bots/botChatStore';
import { EmbeddedBotChatView } from '../bots/EmbeddedBotChatView';
import type { MobileScheduleSummary } from '../flows/flowStore';
import type { MobileGroupChat } from '../groups/groupChatStore';
import { EmbeddedGroupChatView } from '../groups/EmbeddedGroupChatView';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileTheme } from '../../theme/tokens';
import type { MobileProjectSaveResult } from './editor/mobileEditorDomainHelpers';
import type { MobilePropertyFieldSchema } from './editor/MobileFrontmatterEditor';
import { MobileProjectComposerCollar, MobileProjectRolloverNotice } from './MobileProjectDetailHeader';
import { MobileProjectFileViewer } from './MobileProjectFileViewer';
import { MobileProjectStudioLanding } from './MobileProjectPrimitives';
import { MobileProjectTasksView } from './ProjectMobileViews';
import type { MobileProjectDocTab } from './navigation/useMobileProjectTabs';
import type {
  MobileProjectBacklinkEntry,
  MobileProjectChangeSummary,
  MobileProjectConversationSummary,
  MobileProjectCrossTopicNudge,
  MobileProjectDetail,
  MobileProjectDirResponse,
  MobileProjectFileReadResult,
  MobileProjectFrontmatterValue,
  MobileProjectQuickAction,
  MobileProjectSchedulesSummary,
} from './projectClient';
import {
  encodeProjectMediaBytesBase64,
  lookupFencedProjectMediaUri,
  persistFencedProjectMediaBytes,
  type MobileProjectPdfAnnotation,
  type MobileProjectPdfHighlightColor,
  type MobileProjectPdfHighlightRect,
} from './projectMediaClient';
import type { ProjectCacheSecurityFence } from './projectOfflineCache';

export function MobileProjectStudioViewerStage(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  scopeKey?: string;
  activeHostId: string;
  cacheFence: ProjectCacheSecurityFence | null;
  projectId?: string;
  projectName?: string;
  file: MobileProjectFileReadResult;
  zenMode?: boolean;
  tabs?: readonly MobileProjectDocTab[];
  closedTabs?: readonly string[];
  secondaryRelPath?: string | null;
  canDualDocSplit?: boolean;
  dualDocRatio?: number;
  pdfNotesWidth?: number;
  contextRailOpen?: boolean;
  showDockedContextRail?: boolean;
  showContextAsSheet?: boolean;
  contextRailWidth?: number;
  supportsV10?: boolean;
  fsRevision?: unknown;
  canHistoryBack?: boolean;
  canHistoryForward?: boolean;
  historyBackName?: string;
  historyForwardName?: string;
  onHistoryBack?: () => void;
  onHistoryForward?: () => void;
  onSelectTab?: (relPath: string) => void;
  onCloseTab?: (relPath: string) => void;
  onOpenSecondary?: (relPath: string) => void;
  onCloseSecondary?: () => void;
  onCloseOtherTabs?: (keepRelPath: string) => void;
  onCloseTabsToRight?: (anchorRelPath: string) => void;
  onCloseAllTabs?: () => void;
  onReopenClosedTab?: () => void;
  onChangeDualDocRatio?: (nextRatio: number) => void;
  onChangePdfNotesWidth?: (nextWidth: number) => void;
  onToggleContextRail?: () => void;
  onReloadCurrentFile?: () => void;
  onOpenFileAtLine?: (relPath: string, lineNumber?: number) => void;
  onOpenFolderView?: (relDir: string) => void;
  onRevealInTree?: (relPath: string) => void;
  onCreateInDir?: (relDir: string) => void;
  onRenameCurrentFile?: () => void;
  dailyNoteEnabled?: boolean;
  dailyNotePathTemplate?: string;
  activeAssistantName?: string;
  activeBot?: MobileBotSummary;
  activeGroup?: MobileGroupChat;
  activeGroupMembers?: readonly MobileBotSummary[];
  padChatFloating?: boolean;
  floatingChatClearance?: boolean;
  transcribeProgress?: {
    relPath: string;
    completedSegments: number;
    totalSegments: number;
    percent: number;
  };
  schemaFields?: readonly MobilePropertyFieldSchema[];
  backlinks?: MobileProjectBacklinkEntry[];
  offlineCached: boolean;
  relatedConversations: MobileProjectConversationSummary[];
  canEdit: boolean;
  canChatInProject: boolean;
  supportsV2: boolean;
  supportsV7?: boolean;
  supportsV9?: boolean;
  isOnline: boolean;
  uploadingImage: boolean;
  isOwner: boolean;
  isFocused?: boolean;
  wide: boolean;
  saving: boolean;
  resetEditSeq: number;
  pdfJump: { page: number; seq: number } | null;
  lineJump?: { relPath: string; lineStart: number; lineEnd?: number; seq: number } | null;
  padShowSplitChat: boolean;
  onToggleSplit: () => void;
  onBack: () => void;
  onSaveContent: (content: string, baseSha256: string) => Promise<boolean | MobileProjectSaveResult>;
  onRegisterLeaveGuard?: (guard: ((proceed: () => void) => void) | null) => void;
  onPatchFrontmatter: (
    patch: Record<string, MobileProjectFrontmatterValue | null>,
    targetRelPath?: string,
  ) => Promise<boolean | undefined>;
  onPickInsertImage: (source: 'camera' | 'photos') => Promise<string | null>;
  onResolveLocalImage: (path: string) => Promise<MobileResolvedLocalImage | null>;
  onOpenDraftConflict: (localDraft: string) => void;
  onDirtyChange: (dirty: boolean) => void;
  onToggleTaskCheckbox: (taskIndex: number) => void;
  onOpenLinkedFile: (relPath: string) => void;
  onOpenSiblingFile?: (relPath: string) => void;
  onOpenCompanionNotes: (relPath: string, exists: boolean) => void;
  onDownloadProjectPdf: (relPath: string, onProgress: (pct: number) => void) => Promise<{ localUri: string }>;
  onReadCompanionNotes: (relPath: string) => Promise<MobileProjectFileReadResult | null>;
  onSaveCompanionNotes: (
    relPath: string,
    content: string,
    expectedSha256?: string,
  ) => Promise<boolean | { ok: boolean; sha256?: string; content?: string }>;
  onOpenPdfCitation: (cite: { fileName?: string; page: number; endPage?: number }) => void;
  onOpenWikiLink: (target: string) => void;
  onAskAiPrompt: (prompt: string) => void;
  onRefreshDir: () => Promise<void>;
  onSelectConversation: (conv: MobileProjectConversationSummary) => void;
}) {
  const {
    theme,
    language,
    activeHostId,
    cacheFence,
    projectId,
    file,
    supportsV2,
    isOnline,
    wide,
    onAskAiPrompt,
    onRefreshDir,
  } = props;
  const {
    downloadProjectFile,
    getProjectPdfInfo,
    ocrProjectPdfPages,
    analyzeProjectImage,
    transcribeProjectAudio,
    previewProjectFile,
    listProjectPdfAnnotations,
    upsertProjectPdfAnnotation,
    deleteProjectPdfAnnotation,
    readProjectSpreadsheetSheet,
    readProjectSpreadsheetCell,
    editProjectSpreadsheetCell,
    renderProjectHtml,
    searchProject,
    listProjectDir,
    createProjectEntry,
    appendProjectFile,
    openOrCreateProjectJournal,
    runProjectAiInlineEdit,
    cancelProjectAiInlineEdit,
  } = useRemoteActions();

  const [pdfAnnotations, setPdfAnnotations] = useState<MobileProjectPdfAnnotation[]>([]);
  const isPdfFile = file.ext.toLowerCase() === '.pdf';

  useEffect(() => {
    if (!projectId || !isPdfFile || !isOnline) {
      setPdfAnnotations([]);
      return;
    }
    let cancelled = false;
    void listProjectPdfAnnotations(projectId, file.relPath)
      .then((res) => {
        if (!cancelled) setPdfAnnotations(res.annotations ?? []);
      })
      .catch(() => {
        if (!cancelled) setPdfAnnotations([]);
      });
    return () => {
      cancelled = true;
    };
  }, [file.relPath, isOnline, isPdfFile, listProjectPdfAnnotations, projectId]);

  const handleCreatePdfHighlight = useCallback(
    async (p: {
      page: number;
      quote: string;
      rects: MobileProjectPdfHighlightRect[];
      color: MobileProjectPdfHighlightColor;
    }) => {
      if (!projectId) return;
      try {
        const res = await upsertProjectPdfAnnotation({
          projectId,
          relPath: file.relPath,
          annotation: p,
        });
        setPdfAnnotations(res.annotations ?? []);
        mobileToast.success(tMobile(language, 'mobile.projects.pdfHighlightSaved'));
      } catch (err) {
        mobileToast.error(err instanceof Error ? err.message : String(err));
      }
    },
    [file.relPath, language, projectId, upsertProjectPdfAnnotation],
  );

  const handleUpdatePdfHighlight = useCallback(
    async (
      ann: MobileProjectPdfAnnotation,
      patch: { color?: MobileProjectPdfHighlightColor; note?: string; syncToCompanionNotes?: boolean },
    ) => {
      if (!projectId) return;
      try {
        const res = await upsertProjectPdfAnnotation({
          projectId,
          relPath: file.relPath,
          annotation: {
            id: ann.id,
            page: ann.page,
            color: patch.color ?? ann.color,
            rects: ann.rects,
            quote: ann.quote,
            note: patch.note !== undefined ? patch.note : ann.note,
          },
          ...(patch.syncToCompanionNotes ? { syncToCompanionNotes: true } : {}),
        });
        setPdfAnnotations(res.annotations ?? []);
        if (res.syncedCompanionRelPath) {
          await onRefreshDir();
          mobileToast.success(tMobile(language, 'mobile.projects.pdfAnnotationSyncedToast'));
        }
      } catch (err) {
        mobileToast.error(err instanceof Error ? err.message : String(err));
      }
    },
    [file.relPath, language, onRefreshDir, projectId, upsertProjectPdfAnnotation],
  );

  const handleDeletePdfHighlight = useCallback(
    async (ann: MobileProjectPdfAnnotation) => {
      if (!projectId) return;
      try {
        const res = await deleteProjectPdfAnnotation({
          projectId,
          relPath: file.relPath,
          annotationId: ann.id,
        });
        setPdfAnnotations(res.annotations ?? []);
      } catch (err) {
        mobileToast.error(err instanceof Error ? err.message : String(err));
      }
    },
    [deleteProjectPdfAnnotation, file.relPath, projectId],
  );

  const handleLoadRichPreview = useCallback(
    (rel: string, sheet?: string, chapter?: number) => {
      if (!projectId) return Promise.reject(new Error('Missing projectId'));
      return previewProjectFile({ projectId, relPath: rel, sheet, chapter });
    },
    [previewProjectFile, projectId],
  );

  const handleReadSpreadsheetSheet = useCallback(
    (rel: string, sheetIndex?: number) => {
      if (!projectId) return Promise.reject(new Error('Missing projectId'));
      return readProjectSpreadsheetSheet({ projectId, relPath: rel, sheetIndex });
    },
    [projectId, readProjectSpreadsheetSheet],
  );

  const handleReadSpreadsheetCell = useCallback(
    (rel: string, sheetIndex: number, row: number, col: number) => {
      if (!projectId) return Promise.reject(new Error('Missing projectId'));
      return readProjectSpreadsheetCell({ projectId, relPath: rel, sheetIndex, row, col });
    },
    [projectId, readProjectSpreadsheetCell],
  );

  const handleEditSpreadsheetCell = useCallback(
    async (p: {
      relPath: string;
      sheetIndex: number;
      row: number;
      col: number;
      input: string;
      expectedSha256: string;
    }) => {
      if (!projectId) throw new Error('Missing projectId');
      const res = await editProjectSpreadsheetCell({ projectId, ...p });
      await onRefreshDir();
      return res;
    },
    [editProjectSpreadsheetCell, onRefreshDir, projectId],
  );

  const handleRenderHtml = useCallback(
    (rel: string, draftHtml?: string) => {
      if (!projectId) return Promise.reject(new Error('Missing projectId'));
      return renderProjectHtml({ projectId, relPath: rel, draftHtml });
    },
    [projectId, renderProjectHtml],
  );

  const handleDownloadProjectMedia = useCallback(
    async (
      relPath: string,
      onProgress: (pct: number) => void,
      cacheHint?: { sha256?: string; fileName?: string; signal?: AbortSignal },
    ): Promise<{ localUri: string; base64?: string }> => {
      if (!projectId) throw new Error('Missing projectId');
      if (cacheHint?.signal?.aborted) throw new Error('ABORTED');
      if (cacheHint?.sha256) {
        const cachedUri = await lookupFencedProjectMediaUri({
          hostId: activeHostId,
          principalId: cacheFence?.principalId,
          aclVersion: cacheFence?.aclVersion,
          sha256: cacheHint.sha256,
          fileName: cacheHint.fileName || relPath.split('/').pop() || 'asset',
        });
        if (cachedUri) return { localUri: cachedUri };
      }
      const downloaded = await downloadProjectFile({
        projectId,
        relPath,
        signal: cacheHint?.signal,
        onProgress,
      });
      if (cacheHint?.signal?.aborted) throw new Error('ABORTED');
      const base64 = encodeProjectMediaBytesBase64(downloaded.bytes);
      const localUri = await persistFencedProjectMediaBytes({
        hostId: activeHostId,
        principalId: cacheFence?.principalId,
        aclVersion: cacheFence?.aclVersion,
        sha256: downloaded.sha256,
        fileName: downloaded.name,
        bytes: downloaded.bytes,
        precomputedBase64: base64,
      });
      return { localUri, base64 };
    },
    [activeHostId, cacheFence?.aclVersion, cacheFence?.principalId, downloadProjectFile, projectId],
  );

  const showFloatingChatPill = Boolean(
    props.floatingChatClearance ?? (wide && !props.padShowSplitChat && props.canChatInProject),
  );

  return (
    <View style={{ flex: 1, position: 'relative' }}>
      <MobileProjectFileViewer
        key={file.relPath}
        theme={theme}
        language={language}
        scopeKey={props.scopeKey}
        hostId={activeHostId}
        cacheFence={cacheFence}
        projectId={projectId}
        projectName={props.projectName}
        file={file}
        zenMode={props.zenMode}
        tabs={props.tabs}
        closedTabs={props.closedTabs}
        secondaryRelPath={props.secondaryRelPath}
        canDualDocSplit={props.canDualDocSplit}
        dualDocRatio={props.dualDocRatio}
        pdfNotesWidth={props.pdfNotesWidth}
        contextRailOpen={props.contextRailOpen}
        showDockedContextRail={props.showDockedContextRail}
        showContextAsSheet={props.showContextAsSheet}
        contextRailWidth={props.contextRailWidth}
        supportsV10={props.supportsV10}
        fsRevision={props.fsRevision}
        canHistoryBack={props.canHistoryBack}
        canHistoryForward={props.canHistoryForward}
        historyBackName={props.historyBackName}
        historyForwardName={props.historyForwardName}
        onHistoryBack={props.onHistoryBack}
        onHistoryForward={props.onHistoryForward}
        onSelectTab={props.onSelectTab}
        onCloseTab={props.onCloseTab}
        onOpenSecondary={props.onOpenSecondary}
        onCloseSecondary={props.onCloseSecondary}
        onCloseOtherTabs={props.onCloseOtherTabs}
        onCloseTabsToRight={props.onCloseTabsToRight}
        onCloseAllTabs={props.onCloseAllTabs}
        onReopenClosedTab={props.onReopenClosedTab}
        onChangeDualDocRatio={props.onChangeDualDocRatio}
        onChangePdfNotesWidth={props.onChangePdfNotesWidth}
        onToggleContextRail={props.onToggleContextRail}
        onReloadCurrentFile={props.onReloadCurrentFile}
        onOpenFileAtLine={props.onOpenFileAtLine}
        onListDir={
          projectId && isOnline
            ? (d: string): Promise<MobileProjectDirResponse> => listProjectDir({ projectId, relDir: d })
            : undefined
        }
        onOpenFolderView={props.onOpenFolderView}
        onRevealInTree={props.onRevealInTree}
        onCreateInDir={props.onCreateInDir}
        onRenameCurrentFile={props.onRenameCurrentFile}
        onQuoteCurrentDocInChat={
          props.canChatInProject
            ? () => {
                onAskAiPrompt(`@${file.relPath} `);
              }
            : undefined
        }
        padShowSplitChat={props.padShowSplitChat}
        padChatFloating={props.padChatFloating}
        floatingChatClearance={showFloatingChatPill}
        dailyNoteEnabled={props.dailyNoteEnabled}
        onExtractSelectionToNewNote={
          projectId && isOnline && props.canEdit
            ? async ({ parentRelDir, fileName, content }) => {
                const created = await createProjectEntry({
                  projectId,
                  parentRelDir,
                  name: fileName,
                  kind: 'md',
                  initialContent: content,
                });
                await onRefreshDir();
                return { relPath: created.relPath };
              }
            : undefined
        }
        onAppendSelectionToDaily={
          projectId && isOnline && props.canEdit && props.dailyNoteEnabled
            ? async (sel) => {
                const journal = await openOrCreateProjectJournal({ projectId });
                const quoteBlock = `\n\n> ${sel.trim().replace(/\n/g, '\n> ')} — [[${file.relPath.replace(/\.(md|markdown)$/i, '')}]]`;
                await appendProjectFile({
                  projectId,
                  relPath: journal.relPath,
                  content: quoteBlock,
                });
                await onRefreshDir();
                mobileToast.success(tMobile(language, 'mobile.quickCapture.savedDailyToast'));
              }
            : undefined
        }
        onFactCheckSelection={
          props.canChatInProject
            ? (sel) => {
                const quoted = sel.length > 800 ? `${sel.slice(0, 800)}…` : sel;
                onAskAiPrompt(
                  `Please fact-check the claims, figures, and consistency in this excerpt from \`${file.relPath}\`:\n> ${quoted.replace(/\n/g, '\n> ')}\n\n`,
                );
              }
            : undefined
        }
        transcribeProgress={props.transcribeProgress}
        schemaFields={props.schemaFields}
        backlinks={props.backlinks}
        offlineCached={props.offlineCached}
        relatedConversations={props.relatedConversations}
        canEdit={props.canEdit}
        canInsertImage={props.canEdit && supportsV2}
        supportsV2={supportsV2}
        supportsV9={Boolean(props.supportsV9)}
        isOnline={isOnline}
        uploadingImage={props.uploadingImage}
        isOwner={props.isOwner}
        isFocused={props.isFocused}
        isWide={wide}
        saving={props.saving}
        resetEditSeq={props.resetEditSeq}
        targetPage={props.pdfJump?.page}
        targetPageSeq={props.pdfJump?.seq}
        targetLine={props.lineJump?.relPath === file.relPath ? props.lineJump.lineStart : undefined}
        targetLineEnd={props.lineJump?.relPath === file.relPath ? props.lineJump.lineEnd : undefined}
        targetLineSeq={props.lineJump?.relPath === file.relPath ? props.lineJump.seq : undefined}
        splitToggleLabel={
          wide
            ? tMobile(
                language,
                props.padShowSplitChat ? 'mobile.projects.hideSplitChat' : 'mobile.projects.showSplitChat',
              )
            : undefined
        }
        onToggleSplit={wide ? props.onToggleSplit : undefined}
        onBack={props.onBack}
        onSaveContent={props.onSaveContent}
        onRegisterLeaveGuard={props.onRegisterLeaveGuard}
        onPatchFrontmatter={props.onPatchFrontmatter}
        onPickInsertImage={props.onPickInsertImage}
        onResolveLocalImage={props.onResolveLocalImage}
        onOpenDraftConflict={props.onOpenDraftConflict}
        onDirtyChange={props.onDirtyChange}
        onToggleTaskCheckbox={props.onToggleTaskCheckbox}
        onOpenLinkedFile={props.onOpenLinkedFile}
        onOpenSiblingFile={props.onOpenSiblingFile}
        onOpenCompanionNotes={props.onOpenCompanionNotes}
        onDownloadProjectPdf={props.onDownloadProjectPdf}
        onDownloadProjectMedia={handleDownloadProjectMedia}
        onLoadPdfInfo={projectId && isOnline ? (rel) => getProjectPdfInfo(projectId, rel) : undefined}
        pdfAnnotations={pdfAnnotations}
        onCreatePdfHighlight={projectId && isOnline ? handleCreatePdfHighlight : undefined}
        onUpdatePdfHighlight={projectId && isOnline ? handleUpdatePdfHighlight : undefined}
        onDeletePdfHighlight={projectId && isOnline ? handleDeletePdfHighlight : undefined}
        onOcrPdfPages={
          projectId && isOnline && props.supportsV7
            ? async (rel, pages) => {
                const res = await ocrProjectPdfPages({
                  projectId,
                  relPath: rel,
                  pages,
                  syncCompanionNotes: true,
                  language,
                });
                await onRefreshDir();
                return res;
              }
            : undefined
        }
        onExtractPdfTableWithAi={
          props.canChatInProject
            ? (rel, page) => {
                const name = rel.split('/').pop() ?? rel;
                onAskAiPrompt(
                  `Extract all structured tables from [${name} p.${page}] (${rel}, renderPages: [${page}]) into clean Markdown tables.`,
                );
              }
            : undefined
        }
        onAskPdfPrompt={props.canChatInProject ? onAskAiPrompt : undefined}
        onAnalyzeImage={
          projectId
            ? async (rel) => {
                const res = await analyzeProjectImage({ projectId, relPath: rel, language });
                await onRefreshDir();
                return res;
              }
            : undefined
        }
        onTranscribeAudio={
          projectId
            ? async (rel) => {
                const res = await transcribeProjectAudio({ projectId, relPath: rel });
                await onRefreshDir();
                return res;
              }
            : undefined
        }
        onLoadRichPreview={projectId && supportsV2 && isOnline ? handleLoadRichPreview : undefined}
        onReadSpreadsheetSheet={projectId && props.supportsV9 && isOnline ? handleReadSpreadsheetSheet : undefined}
        onReadSpreadsheetCell={projectId && props.supportsV9 && isOnline ? handleReadSpreadsheetCell : undefined}
        onEditSpreadsheetCell={projectId && props.supportsV9 && isOnline ? handleEditSpreadsheetCell : undefined}
        onRenderHtml={projectId && supportsV2 && isOnline ? handleRenderHtml : undefined}
        onSearchWikiTargets={
          projectId && supportsV2 && isOnline
            ? async (q) => {
                const res = await searchProject({ projectId, query: q || '.md', limit: 10 });
                return (res.files ?? []).map((f) => ({ relPath: f.relPath, title: f.title }));
              }
            : undefined
        }
        onRunAiInlineEdit={
          projectId && supportsV2 && isOnline ? (p) => runProjectAiInlineEdit({ projectId, ...p, language }) : undefined
        }
        onCancelAiInlineEdit={
          projectId && supportsV2
            ? async (requestId) => {
                await cancelProjectAiInlineEdit({ projectId, requestId });
              }
            : undefined
        }
        onAskAiSelection={
          props.canChatInProject
            ? (sel) => {
                const quoted = sel.length > 800 ? `${sel.slice(0, 800)}…` : sel;
                onAskAiPrompt(
                  `Regarding this excerpt from \`${file.relPath}\`:\n> ${quoted.replace(/\n/g, '\n> ')}\n\n`,
                );
              }
            : undefined
        }
        onReadCompanionNotes={props.onReadCompanionNotes}
        onSaveCompanionNotes={props.onSaveCompanionNotes}
        onOpenPdfCitation={props.onOpenPdfCitation}
        onOpenWikiLink={props.onOpenWikiLink}
        onRefreshDir={onRefreshDir}
        onSelectConversation={props.onSelectConversation}
      />
    </View>
  );
}

export function MobileProjectStudioTasksStage(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  projectId?: string;
  schedules: MobileProjectSchedulesSummary | null;
  changes: MobileProjectChangeSummary[];
  globalSchedules: readonly MobileScheduleSummary[];
  isOwner: boolean;
  isFocused?: boolean;
  canEdit: boolean;
  canRun: boolean;
  onApprove: (key: string, sha256: string) => Promise<void>;
  onRunNow: (scheduleId: string, expectedVersion?: number) => Promise<void>;
  onNewSchedule: () => void;
  onPushRoute: (href: Href) => void;
  onOpenChangedFile: (relPath: string) => void;
  onOpenChangeConversation: (botId: string, sessionId: string) => void;
  onRefreshMetadata: () => Promise<void>;
  onRefreshDir: () => Promise<void>;
}) {
  const { theme, language, projectId } = props;
  const { toggleSchedule, getProjectChange, undoProjectChange, reapplyProjectChange, revertProjectChangeHunk } =
    useRemoteActions();

  return (
    <MobileProjectTasksView
      theme={theme}
      language={language}
      summary={props.schedules}
      changes={props.changes}
      globalSchedules={props.globalSchedules}
      isOwner={props.isOwner}
      isFocused={props.isFocused}
      canEdit={props.canEdit}
      canRun={props.canRun}
      onApprove={props.onApprove}
      onRunNow={props.onRunNow}
      onToggleScheduleEnabled={async (scheduleId) => {
        const rule = props.globalSchedules.find((s) => s.id === scheduleId);
        if (!rule) return;
        await toggleSchedule(rule);
        await props.onRefreshMetadata();
      }}
      onOpenScheduleDetail={(scheduleId) => {
        props.onPushRoute(`/schedules/${encodeURIComponent(scheduleId)}` as Href);
      }}
      onNewSchedule={props.onNewSchedule}
      onLoadChangeDetail={(changeSetId) => getProjectChange(projectId!, changeSetId)}
      onUndoChangeSet={async (changeSetId) => {
        await undoProjectChange(projectId!, changeSetId);
        mobileToast.success(tMobile(language, 'mobile.projects.changeUndoneToast'));
        await props.onRefreshMetadata();
        await props.onRefreshDir();
      }}
      onReapplyChangeSet={async (changeSetId) => {
        await reapplyProjectChange(projectId!, changeSetId);
        mobileToast.success(tMobile(language, 'mobile.projects.changeReappliedToast'));
        await props.onRefreshMetadata();
        await props.onRefreshDir();
      }}
      onRevertChangeHunk={async (changeSetId, path, hunkIndex) => {
        const updated = await revertProjectChangeHunk({ projectId: projectId!, changeSetId, path, hunkIndex });
        mobileToast.success(tMobile(language, 'mobile.projects.hunkRevertedToast'));
        await props.onRefreshMetadata();
        await props.onRefreshDir();
        return updated;
      }}
      onOpenChangedFile={props.onOpenChangedFile}
      onOpenChangeConversation={props.onOpenChangeConversation}
    />
  );
}

export function MobileProjectStudioChatStage(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  projectId?: string;
  detail: MobileProjectDetail | null;
  activeEntity: { kind: 'bot' | 'group'; id: string } | null;
  effectiveSessionId?: string;
  extraContextRefs: StructuredContextRef[];
  actions: readonly MobileProjectQuickAction[];
  activeFocusRelPath?: string;
  nudge: MobileProjectCrossTopicNudge | null;
  showRolloverNotice: boolean;
  rolloverFromSessionId?: string;
  headerSlot?: ReactNode;
  onTriggerAction: (qa: MobileProjectQuickAction) => void;
  onDismissFocus: (relPath: string) => void;
  onAcceptNudge: (newRelPath?: string) => void;
  onDismissNudge: (newRelPath?: string) => void;
  onViewPreviousRollover: (sessionId: string) => void;
  onOpenPinnedFile: (relPath: string) => void;
  onSessionResolved: (
    sessionId: string,
    meta?: { rolledOverFromSessionId?: string; rolloverReason?: 'daily_idle' | 'context_threshold' },
  ) => void;
  onOpenPdfCitation: (cite: { fileName?: string; page: number; endPage?: number }) => void;
  onOpenLocalPath?: (path: string, senderBotId?: string) => Promise<boolean> | boolean;
  onRegisterDraftSetter: (setter: (value: string) => void) => void;
  onDraftCleared?: () => void;
}) {
  const { theme, language, activeEntity, projectId } = props;
  if (!activeEntity) {
    return (
      <View style={stageStyles.centerWrap}>
        <ActivityIndicator color={theme.colors.accent} />
      </View>
    );
  }
  const quickActionsSlot =
    props.actions.length > 0 ? (
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={stageStyles.chipsRow}>
        {props.actions.map((qa) => (
          <Pressable
            key={qa.id}
            onPress={() => props.onTriggerAction(qa)}
            style={[stageStyles.chipBtn, { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border }]}
          >
            <Text style={[stageStyles.chipText, { color: theme.colors.textSecondary }]}>
              {qa.labelKey && Object.hasOwn(enSharedCatalog, qa.labelKey)
                ? translateForShared(normalizeLocale(language))(qa.labelKey as SharedStaticKey)
                : qa.label}
            </Text>
          </Pressable>
        ))}
      </ScrollView>
    ) : null;

  const composerCollarSlot = (focused: boolean) =>
    props.activeFocusRelPath ? (
      <MobileProjectComposerCollar
        theme={theme}
        language={language}
        activeFocusRelPath={props.activeFocusRelPath}
        nudge={focused ? props.nudge : null}
        onDismissFocus={props.onDismissFocus}
        onAcceptNudge={props.onAcceptNudge}
        onDismissNudge={props.onDismissNudge}
      />
    ) : null;

  const rolloverNoticeSlot = props.showRolloverNotice ? (
    <MobileProjectRolloverNotice
      theme={theme}
      language={language}
      rolloverFromSessionId={props.rolloverFromSessionId}
      onViewPrevious={props.onViewPreviousRollover}
    />
  ) : null;

  const emptyStateSlot = props.detail ? (
    <MobileProjectStudioLanding
      theme={theme}
      language={language}
      detail={props.detail}
      actions={props.actions}
      onTriggerAction={props.onTriggerAction}
      onOpenPinnedFile={props.onOpenPinnedFile}
    />
  ) : null;

  const shared = {
    sessionId: props.effectiveSessionId,
    embedded: true,
    projectId,
    extraContextRefs: props.extraContextRefs,
    composerCollarSlot,
    quickActionsSlot,
    rolloverNoticeSlot,
    emptyStateSlot,
    onSessionResolved: props.onSessionResolved,
    onOpenPdfCitation: props.onOpenPdfCitation,
    onOpenLocalPath: props.onOpenLocalPath,
    onRegisterDraftSetter: props.onRegisterDraftSetter,
  };
  const chatNode =
    activeEntity.kind === 'group' ? (
      <EmbeddedGroupChatView
        key={`${projectId ?? ''}:group:${activeEntity.id}`}
        groupId={activeEntity.id}
        onDraftCleared={props.onDraftCleared}
        {...shared}
      />
    ) : (
      <EmbeddedBotChatView key={`${projectId ?? ''}:bot:${activeEntity.id}`} botId={activeEntity.id} {...shared} />
    );

  return props.headerSlot ? (
    <View style={{ flex: 1, minHeight: 0 }}>
      {props.headerSlot}
      <View style={{ flex: 1, minHeight: 0 }}>{chatNode}</View>
    </View>
  ) : (
    chatNode
  );
}

const stageStyles = StyleSheet.create({
  centerWrap: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  chipsRow: { flexDirection: 'row', gap: 6, paddingHorizontal: 12, paddingVertical: 6 },
  chipBtn: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 999, borderWidth: StyleSheet.hairlineWidth },
  chipText: { fontSize: 12.5, fontWeight: '500' },
});
