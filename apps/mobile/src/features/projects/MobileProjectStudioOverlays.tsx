import type { Href } from 'expo-router';
import { useRef } from 'react';
import { Alert } from 'react-native';
import { FlowRunInputSheet } from '../../components/FlowRunInputSheet';
import { ScheduleEditorModal } from '../../components/ScheduleEditorModal';
import { mobileToast } from '../../components/toast';
import { useRemoteActions } from '../../context/RemoteAppContext';
import type { MobileBotSummary } from '../bots/botChatStore';
import type { MobileFlowSummary } from '../flows/flowStore';
import type { MobileGroupChat } from '../groups/groupChatStore';
import { formatRemoteErrorMessage } from '../security/aclPermissions';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileTheme } from '../../theme/tokens';
import { MobileConflictSheet } from './editor/MobileConflictSheet';
import { markMobileProjectRemovedForAutoResume } from './layout/projectPadLayoutStore';
import { MobileProjectAudioRecorderSheet } from './MobileProjectAudioRecorderSheet';
import { MobileProjectConversationsSheet } from './MobileProjectConversationsSheet';
import { MobileProjectSettingsSheet } from './MobileProjectSettingsSheet';
import { MobileProjectSharingPanel } from './MobileProjectSharingSheet';
import { MobileProjectModals, type MobileProjectEntryDialogState } from './MobileProjectSheets';
import {
  MobileProjectStructuredCaptureModal,
  type MobileStructuredCaptureState,
} from './MobileProjectStructuredCaptureModal';
import type { ProjectCacheSecurityFence } from './projectOfflineCache';
import type {
  MobileProjectConversationSummary,
  MobileProjectDetail,
  MobileProjectFileEntry,
  MobileProjectFileReadResult,
  MobileProjectSummary,
} from './projectClient';

export function MobileProjectStudioOverlays(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  activeHostId?: string;
  hostPrincipalScope?: string;
  cacheFence?: ProjectCacheSecurityFence | null;
  relDir?: string;
  projectId?: string;
  detail: MobileProjectDetail | null;
  isOwner: boolean;
  isOnline: boolean;
  supportsV2: boolean;
  supportsV3: boolean;
  canChatInProject: boolean;
  savingFile: boolean;
  bots: readonly MobileBotSummary[];
  groupChats: readonly MobileGroupChat[];
  flows: readonly MobileFlowSummary[];
  projects: readonly MobileProjectSummary[];
  boundMembers: Array<{ kind: 'bot' | 'group'; id: string; name: string }>;
  activeEntity: { kind: 'bot' | 'group'; id: string } | null;
  allConvs: readonly MobileProjectConversationSummary[];
  effectiveSessionId?: string;
  openedFile: MobileProjectFileReadResult | null;
  switcherOpen: boolean;
  projectSwitcherOpen: boolean;
  settingsOpen: boolean;
  historySheetOpen: boolean;
  scheduleEditorOpen: boolean;
  runInputFlow: MobileFlowSummary | null;
  captureSheet: { title: string; targetDir: string; text: string } | null;
  structuredCapture?: MobileStructuredCaptureState | null;
  onCloseStructuredCapture?: () => void;
  onStructuredCaptureSaved?: (relPath: string) => void;
  entryMenuTarget: MobileProjectFileEntry | null;
  isEntryMenuTargetPinned?: boolean;
  useWideSplit?: boolean;
  onTogglePinDir?: (relDir: string) => void;
  onOpenFolderView?: (entry: MobileProjectFileEntry) => void;
  onCreateInFolder?: (entry: MobileProjectFileEntry) => void;
  onEntryDeleted?: (deletedRelPath: string) => void;
  entryDialog: MobileProjectEntryDialogState;
  conflictSheetProps: {
    visible: boolean;
    relPath: string;
    diskContent: string;
    localContent: string;
    onReloadDisk: () => void;
    onSaveCopy: () => void;
    onOverwriteDisk: () => void;
    onClose: () => void;
  };
  onCloseSwitcher: () => void;
  onSelectMember: (member: { kind: 'bot' | 'group'; id: string }) => void;
  onCloseProjectSwitcher: () => void;
  onSelectProject: (nextId: string) => void;
  onOpenAllProjectsOverview?: () => void;
  onChangeCaptureText: (text: string) => void;
  onCloseCapture: () => void;
  onSubmitCapture: () => void;
  onCloseEntryMenu: () => void;
  onStartRename: (target: MobileProjectFileEntry) => void;
  onStartMove: (target: MobileProjectFileEntry) => void;
  onClearOpenedFile: () => void;
  onChangeEntryDialog: (next: MobileProjectEntryDialogState) => void;
  onSubmitEntryDialog: (afterDismiss: (action: () => void) => void) => void;
  onCloseSettings: () => void;
  onCloseRunInputFlow: () => void;
  onCloseScheduleEditor: () => void;
  onCloseHistorySheet: () => void;
  onSelectHistoryConversation: (conv: MobileProjectConversationSummary) => void;
  onCreateFreshSession: () => void;
  canEditFiles?: boolean;
  onAddFiles?: (source: 'camera' | 'photos' | 'files' | 'scan') => void;
  audioRecorderOpen?: boolean;
  onOpenAudioRecorder?: () => void;
  onCloseAudioRecorder?: () => void;
  uploadingFiles?: boolean;
  convActions?: {
    enrichConversations?: (rows: readonly MobileProjectConversationSummary[]) => MobileProjectConversationSummary[];
    handleSearchProjectConversations?: (query: string) => Promise<MobileProjectConversationSummary[]>;
    handleStopConversation?: (conv: MobileProjectConversationSummary) => Promise<void> | void;
    handleTogglePinConversation?: (conv: MobileProjectConversationSummary, nextPinned: boolean) => Promise<void> | void;
    handleRenameConversation?: (conv: MobileProjectConversationSummary, title: string) => Promise<void> | void;
    handleMarkConversationRead?: (conv: MobileProjectConversationSummary) => Promise<void> | void;
    handleCompactConversation?: (conv: MobileProjectConversationSummary) => Promise<void> | void;
    handleExportConversation?: (conv: MobileProjectConversationSummary) => Promise<void> | void;
    handleSaveConversationToNote?: (
      conv: MobileProjectConversationSummary,
      options?: { suppressToast?: boolean },
    ) => Promise<string | undefined> | undefined;
    handleOpenInFullPage?: (conv: MobileProjectConversationSummary) => void;
    handleArchiveConversation?: (
      conv: MobileProjectConversationSummary,
      options?: { suppressToast?: boolean },
    ) => Promise<void> | void;
    handleRestoreConversation?: (
      conv: MobileProjectConversationSummary,
      options?: { suppressToast?: boolean },
    ) => Promise<void> | void;
    handleDeleteConversation?: (conv: MobileProjectConversationSummary) => Promise<void> | void;
    handleCleanupEmptyConversations?: (
      targets: readonly MobileProjectConversationSummary[],
      options?: { suppressToast?: boolean },
    ) => Promise<{ removed: number; failed: number } | undefined> | undefined;
  };
  onOpenRefFile?: (relPath: string) => void;
  onRefreshMetadata: () => Promise<void>;
  onRefreshDir: () => Promise<void>;
  onNavigateBack: () => void;
  onPushRoute: (href: Href) => void;
}) {
  const { theme, language, projectId, detail } = props;
  const sharingBackHandlerRef = useRef<(() => boolean) | null>(null);
  const {
    updateProject,
    applyProjectTemplate,
    exportProjectScenarioPack,
    listProjectTemplates,
    archiveProject,
    deleteProject,
    linkProjectEntity,
    unlinkProjectEntity,
    listProjectMemoryFiles,
    deleteProjectMemoryFile,
    listProjectMemoryProposals,
    applyProjectMemoryProposal,
    rejectProjectMemoryProposal,
    exportProjectConfigBundle,
    importProjectConfigBundle,
    rebuildProjectIndex,
    listProjectSharing,
    updateProjectSharing,
    listProjectDir,
    readProjectMemory,
    writeProjectMemory,
    trashProjectEntry,
    togglePinProjectFile,
    appendProjectFile,
    createProjectEntry,
    listBotConversations,
    uploadAttachment,
    uploadProjectFile,
    transcribeProjectAudio,
    previewSchedule,
    saveSchedule,
    startFlow,
  } = useRemoteActions();

  return (
    <>
      <MobileProjectModals
        relDir={props.relDir}
        theme={theme}
        language={language}
        isOwner={props.isOwner && props.isOnline}
        supportsV2={props.supportsV2}
        switcherOpen={props.switcherOpen}
        onCloseSwitcher={props.onCloseSwitcher}
        boundMembers={props.boundMembers}
        activeEntity={props.activeEntity}
        onSelectMember={props.onSelectMember}
        projectSwitcherOpen={props.projectSwitcherOpen}
        onCloseProjectSwitcher={props.onCloseProjectSwitcher}
        allProjects={props.projects.filter((p) => !p.archived || p.id === projectId)}
        currentProjectId={projectId}
        onSelectProject={props.onSelectProject}
        onOpenAllProjectsOverview={props.onOpenAllProjectsOverview}
        captureSheet={props.captureSheet}
        onChangeCaptureText={props.onChangeCaptureText}
        onCloseCapture={props.onCloseCapture}
        onSubmitCapture={props.onSubmitCapture}
        entryMenuTarget={props.entryMenuTarget}
        isEntryMenuTargetPinned={props.isEntryMenuTargetPinned}
        useWideSplit={props.useWideSplit}
        canCreateInDir={Boolean(props.canEditFiles && props.isOnline)}
        onCloseEntryMenu={props.onCloseEntryMenu}
        onOpenFolderView={props.onOpenFolderView}
        onCreateInFolder={props.onCreateInFolder}
        onPinToggle={(target) => {
          if (target.kind === 'dir') {
            props.onTogglePinDir?.(target.relPath);
            return;
          }
          if (projectId) {
            void togglePinProjectFile({ projectId, relPath: target.relPath })
              .then(() => props.onRefreshDir())
              .catch((err) => {
                mobileToast.error(formatRemoteErrorMessage(err, language));
              });
          }
        }}
        onStartRename={props.onStartRename}
        onStartMove={props.onStartMove}
        onListDir={projectId && props.isOnline ? (d) => listProjectDir({ projectId, relDir: d }) : undefined}
        onDeleteEntry={(target) => {
          if (!projectId) return;
          Alert.alert(
            tMobile(language, 'mobile.projects.deleteConfirmTitle'),
            tMobile(language, 'mobile.projects.deleteConfirmDesc', { name: target.name }),
            [
              { text: tMobile(language, 'mobile.projects.cancel'), style: 'cancel' },
              {
                text: tMobile(language, 'mobile.projects.delete'),
                style: 'destructive',
                onPress: () => {
                  void trashProjectEntry({ projectId, relPath: target.relPath })
                    .then(() => {
                      if (
                        props.openedFile?.relPath === target.relPath ||
                        props.openedFile?.relPath.startsWith(`${target.relPath}/`)
                      ) {
                        props.onClearOpenedFile();
                      }
                      props.onEntryDeleted?.(target.relPath);
                      return props.onRefreshDir();
                    })
                    .catch((err) => {
                      mobileToast.error(formatRemoteErrorMessage(err, language));
                    });
                },
              },
            ],
          );
        }}
        entryDialog={props.entryDialog}
        documentTemplates={detail?.manifest?.documentTemplates}
        onChangeEntryDialog={props.onChangeEntryDialog}
        onSubmitEntryDialog={props.onSubmitEntryDialog}
        onAddFiles={props.onAddFiles}
        onRecordAudio={props.canEditFiles ? props.onOpenAudioRecorder : undefined}
        uploadingFiles={props.uploadingFiles}
      />

      {projectId && props.onCloseAudioRecorder ? (
        <MobileProjectAudioRecorderSheet
          visible={Boolean(props.audioRecorderOpen)}
          theme={theme}
          language={language}
          hostId={props.activeHostId ?? 'default'}
          projectId={projectId}
          projectName={detail?.project.name}
          targetRelDir={detail?.manifest?.inboxDir ?? props.relDir ?? ''}
          isOnline={props.isOnline}
          cacheFence={props.cacheFence ?? null}
          onUploadAudio={(p) => uploadProjectFile(p)}
          onTranscribeAudio={(relPath) => transcribeProjectAudio({ projectId, relPath })}
          onSaved={props.onRefreshDir}
          onClose={props.onCloseAudioRecorder}
        />
      ) : null}

      <MobileProjectSettingsSheet
        visible={props.settingsOpen}
        theme={theme}
        language={language}
        detail={detail}
        isOwner={props.isOwner}
        isOnline={props.isOnline}
        grantMode={detail?.remoteGrantMode}
        supportsV2={props.supportsV2}
        supportsV3={props.supportsV3}
        allBots={props.bots}
        allGroups={props.groupChats}
        allFlows={props.flows}
        onOpenProjectRules={props.onOpenRefFile}
        onListTemplates={listProjectTemplates}
        onApplyTemplate={async (p) => {
          if (!projectId) return;
          await applyProjectTemplate({ projectId, ...p });
          await props.onRefreshMetadata();
          await props.onRefreshDir();
        }}
        onExportScenarioPack={() => exportProjectScenarioPack(projectId!)}
        onSubSectionBack={() => sharingBackHandlerRef.current?.() ?? false}
        sharingSlot={
          projectId && props.supportsV3 && props.isOwner && props.isOnline ? (
            <MobileProjectSharingPanel
              theme={theme}
              language={language}
              projectId={projectId}
              onRegisterBackHandler={(handler) => {
                sharingBackHandlerRef.current = handler;
              }}
              onListDir={(d) => listProjectDir({ projectId, relDir: d })}
              onListSharing={() => listProjectSharing(projectId)}
              onUpdateSharing={(params) => updateProjectSharing({ projectId, ...params })}
            />
          ) : undefined
        }
        onListDir={(d) => listProjectDir({ projectId: projectId!, relDir: d })}
        onUpdateProject={async (patch) => {
          if (!projectId || !detail) return;
          await updateProject({ projectId, expectedVersion: detail.project.version, ...patch });
          await props.onRefreshMetadata();
        }}
        onLinkEntity={async (kind, entityId) => {
          if (!projectId) return;
          await linkProjectEntity({ projectId, kind, entityId });
          await props.onRefreshMetadata();
        }}
        onUnlinkEntity={async (kind, entityId) => {
          if (!projectId) return;
          await unlinkProjectEntity({ projectId, kind, entityId });
          await props.onRefreshMetadata();
        }}
        onReadMemory={(fileName) => readProjectMemory(projectId!, fileName)}
        onWriteMemory={async (content, expectedSha256, fileName) => {
          await writeProjectMemory({ projectId: projectId!, content, expectedSha256, fileName });
        }}
        onListMemoryFiles={() => listProjectMemoryFiles(projectId!)}
        onDeleteMemoryFile={async (fileName) => {
          await deleteProjectMemoryFile(projectId!, fileName);
        }}
        onListProposals={() => listProjectMemoryProposals(projectId!, 'pending')}
        onApplyProposal={async (proposalId, forceOverwrite) => {
          await applyProjectMemoryProposal({ projectId: projectId!, proposalId, forceOverwrite });
          await props.onRefreshMetadata();
        }}
        onRejectProposal={async (proposalId) => {
          await rejectProjectMemoryProposal({ projectId: projectId!, proposalId });
          await props.onRefreshMetadata();
        }}
        onRebuildIndex={props.supportsV2 ? () => rebuildProjectIndex(projectId!) : undefined}
        onExportBundle={() => exportProjectConfigBundle(projectId!)}
        onImportBundle={async (bundle) => {
          await importProjectConfigBundle({ projectId: projectId!, bundle });
          await props.onRefreshMetadata();
        }}
        onArchiveProject={async (archived) => {
          await archiveProject({ projectId: projectId!, archived });
          if (archived && props.hostPrincipalScope && projectId) {
            markMobileProjectRemovedForAutoResume(props.hostPrincipalScope, projectId);
          }
          props.onNavigateBack();
        }}
        onDeleteProject={async (removeMetadataDir) => {
          await deleteProject({ projectId: projectId!, removeMetadataDir });
          if (props.hostPrincipalScope && projectId) {
            markMobileProjectRemovedForAutoResume(props.hostPrincipalScope, projectId);
          }
          props.onNavigateBack();
        }}
        onClose={props.onCloseSettings}
      />

      <FlowRunInputSheet
        visible={Boolean(props.runInputFlow)}
        language={language}
        flow={props.runInputFlow}
        onUploadAttachment={uploadAttachment}
        onStartFlow={(flowId, payload, fields, opts) => startFlow(flowId, payload, fields, opts)}
        onStarted={(runId) => {
          props.onCloseRunInputFlow();
          props.onPushRoute(`/runs/${encodeURIComponent(runId)}` as Href);
        }}
        onClose={props.onCloseRunInputFlow}
      />

      <ScheduleEditorModal
        visible={props.scheduleEditorOpen}
        language={language}
        bots={props.bots}
        flows={props.flows}
        sessions={[]}
        onLoadBotSessions={listBotConversations}
        defaultTarget={detail?.project.leadBotId ? { mode: 'bot', targetId: detail.project.leadBotId } : undefined}
        onPreview={previewSchedule}
        onSave={async (input) => {
          const saved = await saveSchedule({ ...input, ...(projectId ? { projectId } : {}) });
          await props.onRefreshMetadata();
          return saved;
        }}
        onClose={props.onCloseScheduleEditor}
      />

      <MobileProjectConversationsSheet
        visible={props.historySheetOpen}
        theme={theme}
        language={language}
        conversations={props.allConvs}
        enrichConversations={props.convActions?.enrichConversations}
        boundMembers={props.boundMembers}
        activeSessionId={props.effectiveSessionId}
        openedFileRelPath={props.openedFile?.relPath}
        canCreateNewChat={props.canChatInProject}
        canExportSessions={props.isOnline}
        canSaveToNote={Boolean(props.canEditFiles && props.isOnline)}
        onSelectConversation={props.onSelectHistoryConversation}
        onCreateNewChat={props.onCreateFreshSession}
        onSearchConversations={props.convActions?.handleSearchProjectConversations}
        onStop={props.convActions?.handleStopConversation}
        onTogglePin={props.convActions?.handleTogglePinConversation}
        onRename={props.convActions?.handleRenameConversation}
        onMarkRead={props.convActions?.handleMarkConversationRead}
        onCompact={props.convActions?.handleCompactConversation}
        onExport={props.convActions?.handleExportConversation}
        onSaveToNote={props.convActions?.handleSaveConversationToNote}
        onOpenInFullPage={props.convActions?.handleOpenInFullPage}
        onOpenRefFile={props.onOpenRefFile}
        onArchive={props.convActions?.handleArchiveConversation}
        onRestore={props.convActions?.handleRestoreConversation}
        onDelete={props.convActions?.handleDeleteConversation}
        onCleanupEmpty={props.convActions?.handleCleanupEmptyConversations}
        onClose={props.onCloseHistorySheet}
      />

      {projectId && props.structuredCapture && props.onCloseStructuredCapture ? (
        <MobileProjectStructuredCaptureModal
          state={props.structuredCapture}
          projectId={projectId}
          dailyNotePathTemplate={detail?.manifest?.dailyNote?.pathTemplate}
          theme={theme}
          language={language}
          onAppendFile={appendProjectFile}
          onCreateEntry={createProjectEntry}
          onSaved={(relPath) => {
            void props.onRefreshDir();
            props.onStructuredCaptureSaved?.(relPath);
          }}
          onClose={props.onCloseStructuredCapture}
        />
      ) : null}

      <MobileConflictSheet theme={theme} language={language} busy={props.savingFile} {...props.conflictSheetProps} />
    </>
  );
}
