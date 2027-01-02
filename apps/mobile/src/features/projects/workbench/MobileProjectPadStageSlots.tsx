import { useMemo } from 'react';
import type { MobileLanguage } from '../../../i18n';
import type { MobileTheme } from '../../../theme/tokens';
import type { MobileBotSummary } from '../../bots/botChatStore';
import type { MobileGroupChat } from '../../groups/groupChatStore';
import { MobileProjectChatHeaderBar } from '../chat/MobileProjectChatHeaderBar';
import type { useMobileProjectFileEditing } from '../editor/useMobileProjectFileEditing';
import type { ProjectQuickOpenDialogState, useProjectPadWorkbench } from '../layout/useProjectPadWorkbench';
import type { ProjectPadChatMode } from '../layout/projectPadLayoutTypes';
import { MobileProjectStudioViewerStage } from '../MobileProjectStudioStages';
import type { MobileProjectDocTab } from '../navigation/useMobileProjectTabs';
import type { useMobileProjectTreeAndTabsSync } from '../navigation/useMobileProjectTreeAndTabsSync';
import type {
  MobileProjectBacklinkEntry,
  MobileProjectConversationSummary,
  MobileProjectDetail,
  MobileProjectDirResponse,
  MobileProjectFileEntry,
  MobileProjectFileReadResult,
  MobileProjectFrontmatterValue,
} from '../projectClient';
import type { MobileProjectBatchImageOcrResult } from '../projectMediaClient';
import type { ProjectCacheSecurityFence } from '../projectOfflineCache';
import type { MobileProjectCompileFormat, MobileProjectTimelineListResult } from '../projectV6Client';
import { MobileProjectFolderStageView } from './MobileProjectFolderStageView';
import { MobileProjectQuickOpenModal } from './MobileProjectQuickOpenModal';

export function MobileProjectPadChatHeader(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  scopeKey: string;
  activeEntity: { kind: 'bot' | 'group'; id: string } | null;
  activeBot?: MobileBotSummary;
  activeGroup?: MobileGroupChat;
  activeGroupMembers: readonly MobileBotSummary[];
  activeName: string;
  boundMembers: ReadonlyArray<{ kind: 'bot' | 'group'; id: string; name: string }>;
  bots: readonly MobileBotSummary[];
  groupChats: readonly MobileGroupChat[];
  conversations: readonly MobileProjectConversationSummary[];
  effectiveSessionId?: string;
  hasActiveStageTarget: boolean;
  canSplitChat: boolean;
  canCreateSession: boolean;
  chatMode: ProjectPadChatMode;
  onSelectMember: (member: { kind: 'bot' | 'group'; id: string }) => void;
  onSelectSession: (sessionId: string) => void;
  onCreateFreshSession: () => void;
  onChangeChatMode: (next: ProjectPadChatMode, persistPref?: boolean) => void;
}) {
  const botsById = useMemo(() => new Map(props.bots.map((b) => [b.id, b])), [props.bots]);
  const groupChatsById = useMemo(() => new Map(props.groupChats.map((g) => [g.id, g])), [props.groupChats]);

  return (
    <MobileProjectChatHeaderBar
      theme={props.theme}
      language={props.language}
      scopeKey={props.scopeKey}
      activeEntity={props.activeEntity}
      activeBot={props.activeBot}
      activeGroup={props.activeGroup}
      activeGroupMembers={props.activeGroupMembers}
      activeName={props.activeName}
      boundMembers={props.boundMembers}
      botsById={botsById}
      groupChatsById={groupChatsById}
      conversations={props.conversations}
      effectiveSessionId={props.effectiveSessionId}
      hasActiveStageTarget={props.hasActiveStageTarget}
      canSplitChat={props.canSplitChat}
      canCreateSession={props.canCreateSession}
      chatMode={props.chatMode}
      onSelectMember={props.onSelectMember}
      onSelectSession={props.onSelectSession}
      onCreateFreshSession={props.onCreateFreshSession}
      onChangeChatMode={props.onChangeChatMode}
    />
  );
}

export function MobileProjectPadQuickOpenHost(props: {
  state: ProjectQuickOpenDialogState;
  theme: MobileTheme;
  language: MobileLanguage;
  projectId?: string;
  activeFolderScope?: string;
  tabs: readonly MobileProjectDocTab[];
  closedTabs: readonly string[];
  canEdit: boolean;
  isOnline: boolean;
  supportsSearch: boolean;
  createProjectEntry: (p: {
    projectId: string;
    parentRelDir?: string;
    name: string;
    kind: 'md';
  }) => Promise<{ relPath: string }>;
  refreshDirAndTree: () => Promise<void>;
  onOpenFile: (relPath: string) => void;
  onOpenConversation: (conv: MobileProjectConversationSummary) => void;
  onClose: () => void;
}) {
  const recentRelPaths = useMemo(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const tab of [...props.tabs].reverse()) {
      if (!seen.has(tab.relPath)) {
        seen.add(tab.relPath);
        out.push(tab.relPath);
      }
    }
    for (const rel of props.closedTabs) {
      if (!seen.has(rel)) {
        seen.add(rel);
        out.push(rel);
      }
    }
    return out;
  }, [props.closedTabs, props.tabs]);

  return (
    <MobileProjectQuickOpenModal
      visible={props.state.open}
      theme={props.theme}
      language={props.language}
      projectId={props.projectId}
      initialQuery={props.state.initialQuery}
      initialMode={props.state.initialMode}
      activeFolderScope={props.activeFolderScope}
      recentRelPaths={recentRelPaths}
      canEdit={props.canEdit}
      isOnline={props.isOnline}
      supportsSearch={props.supportsSearch}
      onOpenFile={props.onOpenFile}
      onOpenConversation={props.onOpenConversation}
      onCreateNote={
        props.projectId && props.canEdit && props.isOnline
          ? async (fileName, parentRelDir) => {
              const created = await props.createProjectEntry({
                projectId: props.projectId!,
                parentRelDir,
                name: fileName,
                kind: 'md',
              });
              await props.refreshDirAndTree();
              props.onOpenFile(created.relPath);
            }
          : undefined
      }
      onClose={props.onClose}
    />
  );
}

export function MobileProjectPrimaryStageDispatcher(props: {
  wide: boolean;
  theme: MobileTheme;
  language: MobileLanguage;
  activeHostId: string;
  fenceKey: string;
  cacheFence: ProjectCacheSecurityFence | null;
  projectId?: string;
  detail: MobileProjectDetail | null;
  openedFile: MobileProjectFileReadResult | null;
  openedOffline: boolean;
  dailyJournalVisible: boolean;
  activeName: string;
  activeBot?: MobileBotSummary;
  activeGroup?: MobileGroupChat;
  activeGroupMembers: readonly MobileBotSummary[];
  projectFsEvent?: {
    revision?: unknown;
    transcribeProgress?: { relPath: string; completedSegments: number; totalSegments: number; percent: number };
  };
  backlinks: MobileProjectBacklinkEntry[];
  relatedConvs: MobileProjectConversationSummary[];
  perms: {
    canEdit: boolean;
    canChatInProject: boolean;
    isOwner: boolean;
    isOnline: boolean;
    isFocused: boolean;
  };
  caps: {
    supportsV2: boolean;
    supportsV6: boolean;
    supportsV7: boolean;
    supportsV9: boolean;
    supportsV10: boolean;
  };
  savingFile: boolean;
  pdfJump: { page: number; seq: number } | null;
  lineJump: { relPath: string; lineStart: number; lineEnd?: number; seq: number } | null;
  padWorkbench: ReturnType<typeof useProjectPadWorkbench>;
  treeSync: ReturnType<typeof useMobileProjectTreeAndTabsSync>;
  fileEditing: ReturnType<typeof useMobileProjectFileEditing>;
  listProjectDir: (input: {
    projectId: string;
    relDir?: string;
    includeFrontmatter?: boolean;
  }) => Promise<MobileProjectDirResponse>;
  openFileRelPath: (relPath: string, createNotesIfMissing?: boolean) => Promise<boolean>;
  setOpenedFile: (file: MobileProjectFileReadResult | null) => void;
  setWideDocDirty: (dirty: boolean) => void;
  onSelectFile: (entry: MobileProjectFileEntry) => void;
  onOpenFileAtLine: (relPath: string, lineNumber?: number) => void;
  onReloadOpenedFile: (relPath: string) => void;
  onAskAiPrompt: (prompt: string) => void;
  onViewerPatchFrontmatter: (
    patch: Record<string, MobileProjectFrontmatterValue | null>,
    targetRelPath?: string,
  ) => Promise<boolean | undefined>;
  onTablePatchFrontmatter: (
    entry: MobileProjectFileEntry,
    key: string,
    value: MobileProjectFrontmatterValue | null,
  ) => Promise<void>;
  onCompileShare?: (format: MobileProjectCompileFormat, relDir?: string) => Promise<void>;
  onLoadThumb?: (relPath: string) => Promise<{ dataUrl: string }>;
  onLoadTimeline?: (p: {
    projectId: string;
    relDir: string;
    dateField?: string;
    dateFrom?: string;
    dateTo?: string;
  }) => Promise<MobileProjectTimelineListResult>;
  onCreateDailyForDate?: (isoDate: string) => Promise<void>;
  onBatchOcrImages?: (params: {
    relPaths: string[];
    outputMode: 'per_image' | 'merged_note';
    mergedNoteRelPath?: string;
    mergeStrategy?: 'replace_block' | 'append_block';
    startIndex?: number;
  }) => Promise<MobileProjectBatchImageOcrResult>;
  onDownloadProjectPdf: (relPath: string, onProgress: (pct: number) => void) => Promise<{ localUri: string }>;
  onReadCompanionNotes: (relPath: string) => Promise<MobileProjectFileReadResult | null>;
  onSaveCompanionNotes: (
    relPath: string,
    content: string,
    expectedSha256?: string,
  ) => Promise<boolean | { ok: boolean; sha256?: string; content?: string }>;
  onOpenPdfCitation: (cite: { fileName?: string; page: number; endPage?: number }) => Promise<void>;
  onOpenWikiLink: (target: string) => Promise<void>;
  onOpenConversationTarget: (kind: 'bot' | 'group', entityId: string, sessionId: string) => void;
}) {
  const { padWorkbench, treeSync, fileEditing, openedFile, projectId } = props;
  const { canEdit, canChatInProject, isOwner, isOnline, isFocused } = props.perms;
  const { supportsV2, supportsV6, supportsV7, supportsV9, supportsV10 } = props.caps;

  if (props.wide && treeSync.stageFolderRelDir !== null && projectId) {
    return (
      <MobileProjectFolderStageView
        theme={props.theme}
        language={props.language}
        projectId={projectId}
        hostId={props.activeHostId}
        fenceKey={props.fenceKey}
        relDir={treeSync.stageFolderRelDir}
        canEdit={canEdit}
        canChatInProject={canChatInProject}
        isOwner={isOwner}
        isOnline={isOnline}
        supportsV6={supportsV6 && isOnline}
        dailyNotePathTemplate={props.dailyJournalVisible ? props.detail?.manifest?.dailyNote?.pathTemplate : undefined}
        fsRevision={props.projectFsEvent?.revision}
        listDir={(d) => props.listProjectDir({ projectId, relDir: d, includeFrontmatter: true })}
        onNavigateFolder={(nextDir) => treeSync.setStageFolderRelDir(nextDir)}
        onSelectFile={(entry) => fileEditing.confirmLeaveIfDirty(() => props.onSelectFile(entry))}
        onOpenRelPath={(rel) => props.onOpenFileAtLine(rel)}
        onCreateInFolder={(dir) => treeSync.handleCreateInDir(dir)}
        onQuoteFolderInChat={(dir) => props.onAskAiPrompt(dir ? `@${dir}/ ` : '@./ ')}
        onCompileShare={supportsV6 && isOnline ? props.onCompileShare : undefined}
        onLoadThumb={projectId && isOnline ? props.onLoadThumb : undefined}
        onLoadTimeline={supportsV6 && isOnline ? props.onLoadTimeline : undefined}
        onCreateDailyForDate={canEdit ? props.onCreateDailyForDate : undefined}
        onBatchOcrImages={props.onBatchOcrImages}
        onPatchFrontmatter={props.onTablePatchFrontmatter}
        onCloseStage={() => treeSync.setStageFolderRelDir(null)}
      />
    );
  }

  if (!openedFile) return null;

  return (
    <MobileProjectStudioViewerStage
      theme={props.theme}
      language={props.language}
      {...treeSync.viewerNavProps}
      zenMode={padWorkbench.zenMode}
      canDualDocSplit={padWorkbench.geometry.canDualDocSplit}
      dualDocRatio={padWorkbench.layoutPrefs.dualDocRatio}
      pdfNotesWidth={padWorkbench.layoutPrefs.pdfNotesWidth}
      contextRailOpen={padWorkbench.layoutPrefs.contextRailOpen}
      showDockedContextRail={padWorkbench.geometry.showDockedContextRail}
      showContextAsSheet={padWorkbench.geometry.showContextAsSheet}
      contextRailWidth={padWorkbench.geometry.effectiveContextRailWidth}
      supportsV10={supportsV10}
      fsRevision={props.projectFsEvent?.revision}
      onChangeDualDocRatio={(nextRatio) => padWorkbench.patchLayoutPrefs({ dualDocRatio: nextRatio })}
      onChangePdfNotesWidth={(nextWidth) => padWorkbench.patchLayoutPrefs({ pdfNotesWidth: nextWidth })}
      onToggleContextRail={padWorkbench.toggleContextRail}
      onReloadCurrentFile={() => props.onReloadOpenedFile(openedFile.relPath)}
      onOpenFileAtLine={props.onOpenFileAtLine}
      activeHostId={props.activeHostId}
      cacheFence={props.cacheFence}
      projectId={projectId}
      projectName={props.detail?.project.name}
      file={openedFile}
      dailyNoteEnabled={props.dailyJournalVisible}
      dailyNotePathTemplate={props.detail?.manifest?.dailyNote?.pathTemplate}
      activeAssistantName={props.activeName}
      activeBot={props.activeBot}
      activeGroup={props.activeGroup}
      activeGroupMembers={props.activeGroupMembers}
      padChatFloating={padWorkbench.geometry.displayedChatMode === 'floating'}
      floatingChatClearance={
        props.wide &&
        canChatInProject &&
        (padWorkbench.geometry.displayedChatMode === 'minimized' ||
          padWorkbench.geometry.displayedChatMode === 'floating')
      }
      transcribeProgress={props.projectFsEvent?.transcribeProgress}
      schemaFields={fileEditing.activeFileSchemaFields}
      backlinks={props.backlinks}
      offlineCached={props.openedOffline}
      relatedConversations={props.relatedConvs}
      canEdit={canEdit}
      canChatInProject={canChatInProject}
      supportsV2={supportsV2}
      supportsV7={supportsV7}
      supportsV9={supportsV9}
      isOnline={isOnline}
      uploadingImage={fileEditing.uploadingEditorImage}
      isOwner={isOwner}
      isFocused={isFocused}
      wide={props.wide}
      saving={props.savingFile}
      resetEditSeq={fileEditing.resetEditSeq}
      pdfJump={props.pdfJump}
      lineJump={props.lineJump}
      padShowSplitChat={padWorkbench.geometry.displayedChatMode === 'split'}
      onToggleSplit={padWorkbench.toggleAssistantFromViewerHeader}
      onBack={() => fileEditing.confirmLeaveIfDirty(() => props.setOpenedFile(null))}
      onSaveContent={fileEditing.handleSaveFile}
      onRegisterLeaveGuard={fileEditing.registerViewerLeaveGuard}
      onPatchFrontmatter={props.onViewerPatchFrontmatter}
      onPickInsertImage={fileEditing.handlePickInsertMarkdownImage}
      onResolveLocalImage={fileEditing.handleResolveLocalImage}
      onOpenDraftConflict={fileEditing.handleOpenDraftConflict}
      onDirtyChange={(dirty) => {
        props.setWideDocDirty(dirty);
        treeSync.handleDirtyChange(dirty);
      }}
      onToggleTaskCheckbox={fileEditing.handleToggleReadCheckbox}
      onOpenLinkedFile={(rel) => fileEditing.confirmLeaveIfDirty(() => void props.openFileRelPath(rel, false))}
      onOpenCompanionNotes={(rel, exists) =>
        fileEditing.confirmLeaveIfDirty(() => void props.openFileRelPath(rel, !exists))
      }
      onDownloadProjectPdf={props.onDownloadProjectPdf}
      onReadCompanionNotes={props.onReadCompanionNotes}
      onSaveCompanionNotes={props.onSaveCompanionNotes}
      onOpenPdfCitation={(cite) => void props.onOpenPdfCitation(cite)}
      onOpenWikiLink={(target) => void props.onOpenWikiLink(target)}
      onAskAiPrompt={props.onAskAiPrompt}
      onRefreshDir={treeSync.refreshDirAndTree}
      onSelectConversation={(conv) => props.onOpenConversationTarget(conv.kind, conv.entityId, conv.sessionId)}
    />
  );
}
