import type { Href } from 'expo-router';
import { useCallback } from 'react';
import type { MobileResolvedLocalImage } from '../../components/rich-content/MobileMarkdownImage';
import { mobileToast } from '../../components/toast';
import { useRemoteActions } from '../../context/RemoteAppContext';
import type { MobileScheduleSummary } from '../flows/flowStore';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileTheme } from '../../theme/tokens';
import type { MobilePropertyFieldSchema } from './editor/MobileFrontmatterEditor';
import { MobileProjectFileViewer } from './MobileProjectFileViewer';
import { MobileProjectTasksView } from './ProjectMobileViews';
import type {
  MobileProjectBacklinkEntry,
  MobileProjectChangeSummary,
  MobileProjectConversationSummary,
  MobileProjectFileReadResult,
  MobileProjectFrontmatterValue,
  MobileProjectSchedulesSummary,
} from './projectClient';
import { persistFencedProjectMediaBytes } from './projectMediaClient';
import type { ProjectCacheSecurityFence } from './projectOfflineCache';

export function MobileProjectStudioViewerStage(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  activeHostId: string;
  cacheFence: ProjectCacheSecurityFence | null;
  projectId?: string;
  file: MobileProjectFileReadResult;
  schemaFields?: readonly MobilePropertyFieldSchema[];
  backlinks?: MobileProjectBacklinkEntry[];
  offlineCached: boolean;
  relatedConversations: MobileProjectConversationSummary[];
  canEdit: boolean;
  canChatInProject: boolean;
  supportsV2: boolean;
  isOnline: boolean;
  uploadingImage: boolean;
  isOwner: boolean;
  wide: boolean;
  saving: boolean;
  resetEditSeq: number;
  pdfJump: { page: number; seq: number } | null;
  padShowSplitChat: boolean;
  onToggleSplit: () => void;
  onBack: () => void;
  onSaveContent: (content: string) => Promise<boolean>;
  onPatchFrontmatter: (patch: Record<string, MobileProjectFrontmatterValue | null>) => Promise<void>;
  onPickInsertImage: (source: 'camera' | 'photos') => Promise<string | null>;
  onResolveLocalImage: (path: string) => Promise<MobileResolvedLocalImage | null>;
  onOpenDraftConflict: (localDraft: string) => void;
  onDirtyChange: (dirty: boolean) => void;
  onToggleTaskCheckbox: (taskIndex: number) => void;
  onOpenLinkedFile: (relPath: string) => void;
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
    analyzeProjectImage,
    transcribeProjectAudio,
    previewProjectFile,
    renderProjectHtml,
    searchProject,
    runProjectAiInlineEdit,
    cancelProjectAiInlineEdit,
  } = useRemoteActions();

  const handleLoadRichPreview = useCallback(
    (rel: string, sheet?: string) => {
      if (!projectId) return Promise.reject(new Error('Missing projectId'));
      return previewProjectFile({ projectId, relPath: rel, sheet });
    },
    [previewProjectFile, projectId],
  );

  const handleRenderHtml = useCallback(
    (rel: string, draftHtml?: string) => {
      if (!projectId) return Promise.reject(new Error('Missing projectId'));
      return renderProjectHtml({ projectId, relPath: rel, draftHtml });
    },
    [projectId, renderProjectHtml],
  );

  const handleDownloadProjectMedia = useCallback(
    async (relPath: string, onProgress: (pct: number) => void): Promise<{ localUri: string }> => {
      if (!projectId) throw new Error('Missing projectId');
      const downloaded = await downloadProjectFile({ projectId, relPath, onProgress });
      const localUri = await persistFencedProjectMediaBytes({
        hostId: activeHostId,
        principalId: cacheFence?.principalId,
        aclVersion: cacheFence?.aclVersion,
        sha256: downloaded.sha256,
        fileName: downloaded.name,
        bytes: downloaded.bytes,
      });
      return { localUri };
    },
    [activeHostId, cacheFence?.aclVersion, cacheFence?.principalId, downloadProjectFile, projectId],
  );

  return (
    <MobileProjectFileViewer
      key={file.relPath}
      theme={theme}
      language={language}
      hostId={activeHostId}
      projectId={projectId}
      file={file}
      schemaFields={props.schemaFields}
      backlinks={props.backlinks}
      offlineCached={props.offlineCached}
      relatedConversations={props.relatedConversations}
      canEdit={props.canEdit}
      canInsertImage={props.canEdit && supportsV2}
      supportsV2={supportsV2}
      isOnline={isOnline}
      uploadingImage={props.uploadingImage}
      isOwner={props.isOwner}
      isWide={wide}
      saving={props.saving}
      resetEditSeq={props.resetEditSeq}
      targetPage={props.pdfJump?.page}
      targetPageSeq={props.pdfJump?.seq}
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
      onPatchFrontmatter={props.onPatchFrontmatter}
      onPickInsertImage={props.onPickInsertImage}
      onResolveLocalImage={props.onResolveLocalImage}
      onOpenDraftConflict={props.onOpenDraftConflict}
      onDirtyChange={props.onDirtyChange}
      onToggleTaskCheckbox={props.onToggleTaskCheckbox}
      onOpenLinkedFile={props.onOpenLinkedFile}
      onOpenCompanionNotes={props.onOpenCompanionNotes}
      onDownloadProjectPdf={props.onDownloadProjectPdf}
      onDownloadProjectMedia={handleDownloadProjectMedia}
      onLoadPdfInfo={projectId && isOnline ? (rel) => getProjectPdfInfo(projectId, rel) : undefined}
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
              onAskAiPrompt(`Regarding this excerpt from \`${file.relPath}\`:\n> ${quoted.replace(/\n/g, '\n> ')}\n\n`);
            }
          : undefined
      }
      onReadCompanionNotes={props.onReadCompanionNotes}
      onSaveCompanionNotes={props.onSaveCompanionNotes}
      onOpenPdfCitation={props.onOpenPdfCitation}
      onOpenWikiLink={props.onOpenWikiLink}
      onSelectConversation={props.onSelectConversation}
    />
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
      isOwner={props.isOwner}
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
