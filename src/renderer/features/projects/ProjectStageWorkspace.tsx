import type { TabCloseMode } from './useProjectTabs';
import { ProjectSelectionScope } from './editor/ProjectSelectionWorkflows';
import type { DocumentMemory, DraftActions } from './projectDocumentState';
import { Show } from 'solid-js';
import type { ProjectFsDeltaEvent, ProjectManifestV1 } from '../../../shared/projects';
import type { ProjectActiveSelection, ProjectConversationSummary, ProjectRecord } from './live-types';
import { ProjectFileStage } from './ProjectFileStage';
import { ProjectSecondaryDocPane } from './ProjectSecondaryDocPane';
import { ProjectTabsBar } from './ProjectTabsBar';

export function ProjectStageWorkspace(props: {
  memory?: DocumentMemory;
  registerDraftActions?: (actions: DraftActions | undefined) => void;
  project: ProjectRecord;
  manifest?: ProjectManifestV1;
  selection: ProjectActiveSelection;
  closed?: readonly ProjectActiveSelection[];
  tabs: readonly ProjectActiveSelection[];
  secondary?: ProjectActiveSelection;
  activeDirty: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  prevEntry?: ProjectActiveSelection;
  nextEntry?: ProjectActiveSelection;
  isFullWidth: boolean;
  canWrite: boolean;
  canManage: boolean;
  dailyJournalEnabled: boolean;
  obsidianNewFileFolder?: string;
  obsidianDailyNotesPathTemplate?: string;
  zenMode: boolean;
  outlineOpen: boolean;
  lastFsDelta?: { seq: number; event: ProjectFsDeltaEvent };
  pdfTargetPage?: number;
  pdfTargetPageSeq?: number;
  lineJump?: { relPath: string; lineStart: number; lineEnd?: number; seq: number };
  onBack: () => void;
  onForward: () => void;
  onSelectEntry: (sel: ProjectActiveSelection | undefined) => void;
  onCloseTab: (relPath: string, mode?: TabCloseMode) => void;
  onOpenSecondary: (sel: ProjectActiveSelection) => void;
  onCloseSecondary: () => void;
  onOutlineOpenChange: (next: boolean) => void;
  onToggleZenMode: () => void;
  onOpenConversation: (conv: ProjectConversationSummary) => void;
  onOpenSearchWithQuery: (q: string) => void;
  onAskAiSelection: (payload: { relPath: string; selectedText: string; promptPrefix: string }) => void;
  onQuoteFileToChat: (relPath: string, kind?: 'file' | 'dir') => void;
  onDirtyChange: (dirty: boolean, companion?: string) => void;
  onFileMutated: () => void;
  onOpenPdfCitation: (cite: { fileName?: string; page: number; endPage?: number }) => void;
  onAskPdfPrompt: (params: { prompt: string; sendImmediately?: boolean }) => void;
}) {
  return (
    <div
      class="project-document-workspace"
      style={{ display: 'flex', 'flex-direction': 'column', flex: 1, 'min-width': 0, 'min-height': 0 }}
    >
      <ProjectTabsBar
        projectId={props.project.id}
        tabs={props.tabs}
        closed={props.closed}
        active={props.selection}
        secondary={props.secondary}
        activeDirty={props.activeDirty}
        canGoBack={props.canGoBack}
        canGoForward={props.canGoForward}
        prevEntry={props.prevEntry}
        nextEntry={props.nextEntry}
        onBack={props.onBack}
        onForward={props.onForward}
        onSelectTab={(tab) => props.onSelectEntry(tab)}
        onCloseTab={props.onCloseTab}
        onOpenSecondary={props.onOpenSecondary}
        onCloseSecondary={props.onCloseSecondary}
      />
      <div
        class={props.secondary ? 'project-split-documents' : undefined}
        style={{ display: 'flex', flex: 1, 'min-width': 0, 'min-height': 0 }}
      >
        <ProjectSelectionScope value={props}>
          <ProjectFileStage
            memory={props.memory}
            registerDraftActions={props.registerDraftActions}
            project={props.project}
            manifest={props.manifest}
            selection={props.selection}
            isFullWidth={props.isFullWidth}
            canWrite={props.canWrite}
            canManage={props.canManage}
            dailyJournalEnabled={props.dailyJournalEnabled}
            obsidianNewFileFolder={props.obsidianNewFileFolder}
            zenMode={props.zenMode}
            outlineOpen={props.outlineOpen}
            onOutlineOpenChange={props.onOutlineOpenChange}
            onToggleZenMode={props.onToggleZenMode}
            lastFsDelta={props.lastFsDelta}
            pdfTargetPage={props.pdfTargetPage}
            pdfTargetPageSeq={props.pdfTargetPageSeq}
            lineJump={props.lineJump}
            onSelectEntry={props.onSelectEntry}
            onOpenConversation={props.onOpenConversation}
            onOpenSearchWithQuery={props.onOpenSearchWithQuery}
            onAskAiSelection={props.onAskAiSelection}
            onQuoteFileToChat={props.onQuoteFileToChat}
            onDirtyChange={props.onDirtyChange}
            onFileMutated={props.onFileMutated}
            onOpenPdfCitation={props.onOpenPdfCitation}
            onAskPdfPrompt={props.onAskPdfPrompt}
          />
        </ProjectSelectionScope>
        <Show when={props.secondary}>
          {(sec) => (
            <ProjectSecondaryDocPane
              projectId={props.project.id}
              selection={sec()}
              canWrite={props.canWrite}
              canManage={props.canManage}
              lastFsDelta={props.lastFsDelta}
              onFocusInMain={(s) => props.onSelectEntry(s)}
              onClose={props.onCloseSecondary}
              onAskAiSelection={props.onAskAiSelection}
              onQuoteFileToChat={props.onQuoteFileToChat}
              onFileMutated={props.onFileMutated}
              onOpenExtractedFile={(relPath) => props.onSelectEntry({ kind: 'file', relPath })}
            />
          )}
        </Show>
      </div>
    </div>
  );
}
