import { WORKSPACE_PREVIEW_CAPABILITY } from '@tidehand/remote-protocol';
import { useMemo, useRef, useState } from 'react';
import { ArtifactPreviewModal, type MobileArtifactPreviewPayload } from '../../components/ArtifactPreviewModal';
import { MobileAmbiguousFileSheet, type MobileAmbiguousFileState } from '../../components/MobileAmbiguousFileSheet';
import { useRemoteActions } from '../../context/RemoteAppContext';
import type { MobileLanguage } from '../../i18n';
import { useMobileLocalFilePreview } from '../files/useMobileLocalFilePreview';
import type { ProjectPadRailTab } from './layout/projectPadLayoutTypes';
import type {
  MobileProjectBacklinkEntry,
  MobileProjectConversationSummary,
  MobileProjectDetail,
  MobileProjectDirResponse,
  MobileProjectFileReadResult,
  MobileProjectSummary,
} from './projectClient';
import type { ProjectCacheSecurityFence } from './projectOfflineCache';
import { useProjectLocalLinkOpener } from './useProjectLocalLinkOpener';

/**
 * Self-contained controller + modal host for Project chat local file links on Mobile:
 * prioritizes in-project file/dir navigation (with offline cache & `projects.files.resolve`)
 * and falls back seamlessly to an `Outside project` modal preview without disturbing active edits.
 */
export function useMobileProjectLocalLinkPreview(params: {
  projectId?: string;
  sessionId?: string;
  detail: MobileProjectDetail | null;
  rosterSummary: MobileProjectSummary | null;
  activeEntity: { kind: 'bot' | 'group'; id: string } | null;
  cacheFence: ProjectCacheSecurityFence | null;
  fileFilter: 'all' | 'md' | 'pdf' | 'media' | 'sheet';
  fileSort: 'name' | 'recent';
  isOnline: boolean;
  supportsV2: boolean;
  hostCapabilities: ReadonlySet<string>;
  useWideSplit: boolean;
  language: MobileLanguage;
  confirmLeaveIfDirty: (action: () => void) => void;
  openFileRelPath: (relPath: string, allowOffline: boolean) => Promise<unknown>;
  setOpenedFile: (file: MobileProjectFileReadResult | null) => void;
  setOpenedOffline: (offline: boolean) => void;
  setRelatedConvs: (convs: MobileProjectConversationSummary[]) => void;
  setBacklinks: (links: MobileProjectBacklinkEntry[]) => void;
  setRelDir: (relDir: string) => void;
  setDirData: (dir: MobileProjectDirResponse | null) => void;
  setPhoneTab: (tab: 'chat' | 'files' | 'flows' | 'tasks') => void;
  setPadRailTab: (tab: ProjectPadRailTab) => void;
  onOpenPhoneFile?: (params: {
    file: MobileProjectFileReadResult;
    relatedConvs: MobileProjectConversationSummary[];
    backlinks: MobileProjectBacklinkEntry[];
    offline?: boolean;
    lineStart?: number;
    lineEnd?: number;
  }) => void;
  onOpenAmbiguousPhoneFile?: (relPath: string, lineStart?: number, lineEnd?: number) => void;
}) {
  const {
    listProjectDir,
    resolveProjectFile,
    readProjectFile,
    listProjectConversations,
    listProjectBacklinks,
    readWorkspaceFile,
    readWorkspaceImage,
    resolveWorkspaceFile,
    previewWorkspaceFile,
    downloadWorkspaceFile,
  } = useRemoteActions();

  const [outsidePreviewPayload, setOutsidePreviewPayload] = useState<MobileArtifactPreviewPayload | null>(null);
  const [projectAmbiguous, setProjectAmbiguous] = useState<MobileAmbiguousFileState | null>(null);
  const [lineJump, setLineJump] = useState<{
    relPath: string;
    lineStart: number;
    lineEnd?: number;
    seq: number;
  } | null>(null);
  const lineJumpSeqRef = useRef(0);
  const triggerLineJump = (relPath: string, lineStart: number, lineEnd?: number) => {
    lineJumpSeqRef.current += 1;
    setLineJump({ relPath, lineStart, ...(lineEnd ? { lineEnd } : {}), seq: lineJumpSeqRef.current });
  };

  const projectMemberBotIds = useMemo(() => {
    const ids: string[] = [];
    const lead = params.detail?.project.leadBotId ?? params.rosterSummary?.leadBotId;
    if (lead) ids.push(lead);
    for (const id of params.detail?.project.memberBotIds ?? params.rosterSummary?.memberBotIds ?? []) {
      if (!ids.includes(id)) ids.push(id);
    }
    return ids;
  }, [
    params.detail?.project.leadBotId,
    params.detail?.project.memberBotIds,
    params.rosterSummary?.leadBotId,
    params.rosterSummary?.memberBotIds,
  ]);

  // Intentionally omit `sessionId` here: the project-scoped session binds `workspace.resolveFile`
  // to the Project root, whereas outside-project fallback must resolve against the BOT's own workspace.
  const outsideProjectPreview = useMobileLocalFilePreview({
    botId: params.activeEntity?.kind === 'bot' ? params.activeEntity.id : projectMemberBotIds[0],
    fallbackBotIds: projectMemberBotIds,
    language: params.language,
    hostCapabilities: params.hostCapabilities,
    isOutsideProject: true,
    setArtifactPreview: setOutsidePreviewPayload,
    resolveWorkspaceFile,
    previewWorkspaceFile,
    downloadWorkspaceFile,
    readWorkspaceFile,
    readWorkspaceImage,
  });

  const handleOpenProjectLocalPath = useProjectLocalLinkOpener({
    projectId: params.projectId,
    sessionId: params.sessionId,
    folderLabel: params.detail?.folderLabel ?? params.detail?.project.folderLabel ?? params.rosterSummary?.folderLabel,
    cacheFence: params.cacheFence,
    pinnedFiles: params.detail?.manifest?.pinnedFiles,
    fileFilter: params.fileFilter,
    fileSort: params.fileSort,
    isOnline: params.isOnline,
    supportsV2: params.supportsV2,
    supportsWorkspacePreviewV1: params.hostCapabilities.has(WORKSPACE_PREVIEW_CAPABILITY),
    useWideSplit: params.useWideSplit,
    confirmLeaveIfDirty: params.confirmLeaveIfDirty,
    resolveProjectFile,
    readProjectFile,
    listProjectDir,
    listProjectConversations,
    listProjectBacklinks,
    setOpenedFile: params.setOpenedFile,
    setOpenedOffline: params.setOpenedOffline,
    setRelatedConvs: params.setRelatedConvs,
    setBacklinks: params.setBacklinks,
    setRelDir: params.setRelDir,
    setDirData: params.setDirData,
    setPhoneTab: params.setPhoneTab,
    setPadRailTab: params.setPadRailTab,
    onLineJump: triggerLineJump,
    onOpenPhoneFile: params.onOpenPhoneFile,
    onAmbiguousCandidates: ({ queryName, candidates, lineStart, lineEnd }) => {
      setProjectAmbiguous({ queryName, candidates, lineStart, lineEnd });
    },
    onFallbackOutsideProject: (rawPath, senderBotId) => outsideProjectPreview.openLocalPath(rawPath, senderBotId),
  });

  const overlays = (
    <>
      <ArtifactPreviewModal
        payload={outsidePreviewPayload}
        language={params.language}
        onClose={() => setOutsidePreviewPayload(null)}
      />
      <MobileAmbiguousFileSheet
        state={projectAmbiguous ?? outsideProjectPreview.ambiguousState}
        language={params.language}
        onSelect={(cand, state) => {
          if (projectAmbiguous) {
            setProjectAmbiguous(null);
            params.confirmLeaveIfDirty(() => {
              if (!params.useWideSplit && params.onOpenAmbiguousPhoneFile) {
                params.onOpenAmbiguousPhoneFile(cand.relativePath, state.lineStart, state.lineEnd);
                return;
              }
              void params.openFileRelPath(cand.relativePath, false).then(() => {
                if (!params.useWideSplit) params.setPhoneTab('files');
                if (state.lineStart && state.lineStart >= 1) {
                  triggerLineJump(cand.relativePath, state.lineStart, state.lineEnd);
                }
              });
            });
          } else {
            outsideProjectPreview.handleSelectAmbiguousCandidate(cand, state);
          }
        }}
        onClose={() => {
          setProjectAmbiguous(null);
          outsideProjectPreview.closeAmbiguous();
        }}
      />
    </>
  );

  return { handleOpenProjectLocalPath, lineJump, triggerLineJump, overlays };
}
