import { useProjectPartition } from './project-file-query';
import {
  chatWithDocuments,
  readingChatMode,
  resolveExpandedProjectChatMode,
  writePreferredExpandedChatMode,
} from './project-reading';
import { projectDraftScope } from './editor/projectDraftStore';
import { ProjectWorkHistory } from './ProjectWorkHistory';
import { createMemo, createSignal, For, Match, onCleanup, Show, Switch, untrack } from 'solid-js';
import { ChatLocalFilePreviewHost, createChatLocalFilePreview } from '../bots/files/ChatLocalFilePreviewHost';
import {
  isProjectDailyNoteEnabled,
  type ProjectFsDeltaEvent,
  type ProjectMemoryProposalRecord,
} from '../../../shared/projects';
import { consumeProjectDraft, useProjectDraftVersion } from '../../app/deep-link-intake';
import { createHostQuery, desktopBridge, invoke, refreshHostViews } from '../../app/host';
import { go } from '../../app/navigation';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { AnchoredMenuPortal } from '../../ui/AnchoredMenuPortal';
import { Icon } from '../../ui/icons';
import { createKeyedEffect } from '../../ui/reactivity';
import { toast } from '../../ui/toast';
import type { Bot } from '../bots/live-types';
import type { Flow } from '../flows/live-types';
import type { GroupChat } from '../groups/live-types';
import type {
  ProjectActiveEntity,
  ProjectActiveSelection,
  ProjectChatMode,
  ProjectConversationSummary,
  ProjectDetailResponse,
  ProjectLeftRailTab,
  ProjectListItem,
  ProjectTopTab,
} from './live-types';
import { createProjectWorkspace } from './project-workspace';
import { createProjectChatVisit } from './project-chat-visit';
import { ProjectChatPane } from './ProjectChatPane';
import { ProjectFlowsView } from './ProjectFlowsView';
import { ProjectIdentityBadge } from './ProjectIdentityBadge';
import { ProjectLeftRail } from './ProjectLeftRail';
import { ProjectSchedulesView } from './ProjectSchedulesView';
import { ProjectSearchModal } from './ProjectSearchModal';
import { ProjectAmbiguousFileModal } from './ProjectStageDialogs';
import { ProjectStageWorkspace } from './ProjectStageWorkspace';
import {
  clearAllUnlockedProjectsInSession,
  isProjectUnlockedInSession,
  lockProjectInSession,
  ProjectSecondaryLockGate,
} from './ProjectSecondaryLockGate';
import { ProjectSettingsModal } from './settings/ProjectSettingsModal';
import { SlidingSegmentedControl } from './SlidingSegmentedControl';
import { createProjectConversation } from './create-project-conversation';
import {
  attachProjectPageShortcutsAndCommands,
  createNoteFromSearchDesktop,
  openOrCreateTodayJournalDesktop,
  openProjectLocalPathDesktop,
  resolveProjectPdfByNameDesktop,
} from './useProjectPageCommands';
import { createProjectNavigationGuard } from './project-navigation-guard';
import { useProjectFileWatch } from './useProjectFileWatch';
import { useProjectPaneResize, RAIL_WIDTH_KEY, SPLIT_WIDTH_KEY } from './useProjectPaneResize';
import { ProjectNavigationScope } from './ProjectNavigationScope';
import type { ProjectSearchMode } from '../../../shared/projects';
import { useProjectTabs, tabsToClose, type TabCloseMode } from './useProjectTabs';
import './projects.css';
import './projects-motion.css';
import './projects-studio.css';
import './projects-writing-calendar.css';
import './projects-workbench.css';
import './styles/editor-workbench.css';

export function ProjectPage(props: {
  project: ProjectListItem;
  projects?: readonly ProjectListItem[];
  bots: readonly Bot[];
  groupChats: readonly GroupChat[];
  flows: readonly Flow[];
  canManage: boolean;
  isGlobalSidebarCollapsed?: boolean;
  setGlobalSidebarCollapsed?: (collapsed: boolean) => void;
  onCollapseGlobalSidebar?: () => void;
  onZenModeChange?: (zen: boolean) => void;
}) {
  const { t } = usePreferences();
  const [topTab, setTopTab] = createSignal<ProjectTopTab>('home');
  const [railOpen, setRailOpen] = createSignal(true);
  const { railWidth, setRailWidth, splitChatWidth, setSplitChatWidth, resizingTarget, startPaneResize } =
    useProjectPaneResize();
  const [railTab, setRailTab] = createSignal<ProjectLeftRailTab>('files');
  const [selection, setSelection] = createSignal<ProjectActiveSelection>();
  const remote = useRemoteContext();
  const partition = useProjectPartition(() => props.project.id);
  const projectTabs = useProjectTabs({
    scope: () => [projectDraftScope(remote.activeHost()), props.project.id],
    failed: () => toast.error(t('desktop.projects.recoveryFailed')),
  });
  const [chatMode, setChatMode] = createSignal<ProjectChatMode>('full');
  const [activeEntity, setActiveEntity] = createSignal<ProjectActiveEntity>({
    kind: 'bot',
    id: untrack(() => props.project.leadBotId),
  });
  const [activeSessionId, setActiveSessionId] = createSignal<string>();
  const [settingsOpen, setSettingsOpen] = createSignal(false);
  const [switcherOpen, setSwitcherOpen] = createSignal(false);
  const [switcherQuery, setSwitcherQuery] = createSignal('');
  const [searchState, setSearchState] = createSignal<{
    open: boolean;
    initialQuery?: string;
    mode?: ProjectSearchMode;
  }>({ open: false });
  let bodyQuery = '';
  const [zenMode, setZenMode] = createSignal(false);
  const [outlineOpen, setOutlineOpen] = createSignal(false);
  let suspendedOutlineForSplit = false;
  let zenSnapshot:
    | {
        prevGlobalSidebarCollapsed: boolean;
        prevRailOpen: boolean;
        prevChatMode: ProjectChatMode;
        prevOutlineOpen: boolean;
      }
    | undefined;
  function updateChatMode(next: ProjectChatMode, persistPref = false) {
    if (persistPref && (next === 'split' || next === 'floating')) {
      writePreferredExpandedChatMode(next);
    }
    if (next === 'split' && outlineOpen() && typeof window !== 'undefined' && window.innerWidth < 1400) {
      suspendedOutlineForSplit = true;
      setOutlineOpen(false);
    } else if ((next === 'minimized' || next === 'full' || next === 'floating') && suspendedOutlineForSplit) {
      suspendedOutlineForSplit = false;
      setOutlineOpen(true);
    }
    setChatMode(next);
  }
  function expandChatFromMinimized() {
    if (chatMode() !== 'minimized') return;
    updateChatMode(selection() ? resolveExpandedProjectChatMode(Boolean(projectTabs.secondarySelection())) : 'full');
  }
  const visit = createProjectChatVisit(partition);
  const quoteEntries = (entries: ProjectActiveSelection[], text?: string) => {
    if (zenMode()) exitZenMode();
    if (chatMode() === 'minimized') {
      updateChatMode(resolveExpandedProjectChatMode(Boolean(projectTabs.secondarySelection())));
    }
    visit().request({
      entity: activeEntity(),
      sessionId: activeSessionId(),
      source: selection()?.relPath,
      entries,
      prompt: text,
    });
  };
  const [dirtyCompanion, setDirtyCompanion] = createSignal<string>();
  const [fileStageDirty, setFileStageDirty] = createSignal(false);
  const { memory } = projectTabs;
  const {
    GuardDialog,
    runWithUnsavedGuard,
    guardPathChange,
    pendingSwitchAction,
    reset: resetGuard,
    registerDraftActions,
  } = createProjectNavigationGuard(fileStageDirty, () => props.project.id);
  const [fileRefreshTick, setFileRefreshTick] = createSignal(0);
  const [lastFsDelta, setLastFsDelta] = createSignal<{ seq: number; event: ProjectFsDeltaEvent }>();
  const [pdfJump, setPdfJump] = createSignal<{ page: number; seq: number }>();
  const [lineJump, setLineJump] = createSignal<{ relPath: string; lineStart: number; lineEnd?: number; seq: number }>();
  const [projectAmbiguous, setProjectAmbiguous] = createSignal<{
    queryName: string;
    candidates: Array<{ displayPath: string; relativePath: string }>;
    lineStart?: number;
    lineEnd?: number;
  }>();
  let fsDeltaSeq = 0;
  let pdfJumpSeq = 0;
  let lineJumpSeq = 0;
  let switcherBtnRef: HTMLButtonElement | undefined;

  const detail = createHostQuery<ProjectDetailResponse>('projects.get', () => ({ projectId: props.project.id }), true, {
    partition,
  });
  const pendingProposals = createHostQuery<{ proposals: ProjectMemoryProposalRecord[] }>(
    'projects.memory.proposals.list',
    () => (props.canManage ? { projectId: props.project.id, status: 'pending', limit: 30 } : undefined),
    true,
    { partition },
  );

  useProjectFileWatch(
    () => props.project.id,
    (projectId) => {
      setFileRefreshTick((v) => v + 1);
      setLastFsDelta({
        seq: ++fsDeltaSeq,
        event: {
          projectId,
          relPaths: [],
          fullRefresh: true,
          manifestChanged: false,
          automationsChanged: false,
          memoryChanged: false,
        },
      });
    },
  );

  createKeyedEffect(
    () => props.project.id,
    (projectId) => {
      if (!projectId) return;
      const unsub = desktopBridge()?.subscribe((payload) => {
        const rt = payload?.runtime as
          | {
              kind?: string;
              type?: string;
              projectId?: string;
              payload?: Partial<ProjectFsDeltaEvent>;
              relPaths?: string[];
              fullRefresh?: boolean;
              manifestChanged?: boolean;
              automationsChanged?: boolean;
              memoryChanged?: boolean;
              transcribeProgress?: ProjectFsDeltaEvent['transcribeProgress'];
            }
          | undefined;
        if (!rt) return;
        if (rt.kind === 'app_lock_state' && (rt as { state?: { locked?: boolean } }).state?.locked) {
          clearAllUnlockedProjectsInSession();
          return;
        }
        let delta: ProjectFsDeltaEvent | undefined;
        if (rt.kind === 'project_fs_changed' && rt.projectId === projectId) {
          delta = {
            projectId,
            relPaths: Array.isArray(rt.relPaths) ? rt.relPaths : [],
            fullRefresh: rt.fullRefresh === true,
            manifestChanged: rt.manifestChanged === true,
            automationsChanged: rt.automationsChanged === true,
            memoryChanged: rt.memoryChanged === true,
            ...(rt.transcribeProgress ? { transcribeProgress: rt.transcribeProgress } : {}),
          };
        } else if (
          rt.kind === 'remote_run_event' &&
          rt.type === 'project.fs_changed' &&
          rt.payload?.projectId === projectId
        ) {
          delta = {
            projectId,
            relPaths: Array.isArray(rt.payload.relPaths) ? rt.payload.relPaths : [],
            fullRefresh: rt.payload.fullRefresh === true,
            manifestChanged: rt.payload.manifestChanged === true,
            automationsChanged: rt.payload.automationsChanged === true,
            memoryChanged: rt.payload.memoryChanged === true,
            ...(rt.payload.transcribeProgress ? { transcribeProgress: rt.payload.transcribeProgress } : {}),
          };
        }
        if (!delta) return;
        fsDeltaSeq += 1;
        const isProgressOnly =
          Boolean(delta.transcribeProgress) &&
          delta.relPaths.length === 0 &&
          !delta.fullRefresh &&
          !delta.manifestChanged &&
          !delta.automationsChanged &&
          !delta.memoryChanged;
        if (!isProgressOnly) {
          setFileRefreshTick((v) => v + 1);
        }
        setLastFsDelta({ seq: fsDeltaSeq, event: delta });
        if (delta.manifestChanged || delta.automationsChanged) {
          detail.refresh();
        }
      });

      return () => unsub?.();
    },
    { skipInitial: false },
  );

  function enterZenMode() {
    if (zenMode() || !selection()) return;
    zenSnapshot = {
      prevGlobalSidebarCollapsed: Boolean(props.isGlobalSidebarCollapsed),
      prevRailOpen: railOpen(),
      prevChatMode: chatMode(),
      prevOutlineOpen: outlineOpen(),
    };
    setZenMode(true);
    props.onZenModeChange?.(true);
    props.setGlobalSidebarCollapsed?.(true);
    setRailOpen(false);
    setChatMode('minimized');
    setOutlineOpen(false);
  }
  function exitZenMode() {
    if (!zenMode()) return;
    setZenMode(false);
    props.onZenModeChange?.(false);
    const snap = zenSnapshot;
    zenSnapshot = undefined;
    if (!snap) return;
    props.setGlobalSidebarCollapsed?.(snap.prevGlobalSidebarCollapsed);
    setRailOpen(snap.prevRailOpen);
    setChatMode(snap.prevChatMode);
    setOutlineOpen(snap.prevOutlineOpen);
  }
  const toggleZenMode = () => (zenMode() ? exitZenMode() : enterZenMode());
  onCleanup(() => {
    if (zenMode()) props.onZenModeChange?.(false);
  });

  function hasBlockingZenOverlay(): boolean {
    if (settingsOpen() || switcherOpen() || searchState().open || pendingSwitchAction()) return true;
    return Boolean(
      document.querySelector(
        'dialog[open], .dialog, .anchored-menu-portal, .select-menu-popover, .cm-search, .cm-tooltip-autocomplete, .cm-ai-diff-card',
      ),
    );
  }

  // Keep a way out of Zen if the active document is removed.
  createKeyedEffect(
    () => Boolean(zenMode() && (!selection() || topTab() !== 'home')),
    (shouldExit) => {
      if (shouldExit) exitZenMode();
    },
    { skipInitial: false },
  );

  createKeyedEffect(partition, () => {
    if (zenMode()) exitZenMode();
    setTopTab('home');
    setSelection(undefined);
    projectTabs.reset();
    visit().cancel();
    setFileStageDirty(false);
    resetGuard();
    setChatMode('full');
    setActiveEntity({ kind: 'bot', id: props.project.leadBotId });
    setActiveSessionId(undefined);
    setSettingsOpen(false);
    bodyQuery = '';
    setSearchState({ open: false });
  });

  const projectDraftVersion = useProjectDraftVersion();
  createKeyedEffect(
    () => `${remote.activeHost()?.hostId ?? 'local'}:${props.project.id}:${projectDraftVersion()}`,
    () => {
      const staged = consumeProjectDraft(props.project.id, remote.activeHost()?.hostId ?? 'local');
      if (!staged) return;
      setTopTab('home');
      expandChatFromMinimized();
      visit().request({
        entity: activeEntity(),
        sessionId: activeSessionId(),
        source: selection()?.relPath,
        prompt: staged,
      });
    },
    { skipInitial: false },
  );

  const supportsV10 = () => !remote.isRemote() || Boolean(remote.activeHost()?.capabilities?.includes('projects-v10'));
  const dailyJournalEnabled = () => {
    const loaded = detail.data();
    if (loaded) return isProjectDailyNoteEnabled(loaded.manifest?.dailyNote);
    return Boolean(props.project.dailyNoteEnabled);
  };

  const triggerOpenTodayJournal = () => {
    setTopTab('home');
    void openOrCreateTodayJournalDesktop({
      projectId: props.project.id,
      detail: detail.data(),
      supportsV10: supportsV10(),
      canWrite: canWrite(),
      onSelectEntry: (sel) => handleSelectEntry(sel),
      onMutated: () => setFileRefreshTick((v) => v + 1),
    });
  };

  attachProjectPageShortcutsAndCommands({
    projectId: () => props.project.id,
    topTab,
    selection,
    zenMode,
    dailyJournalEnabled,
    hasBlockingZenOverlay,
    exitZenMode,
    toggleZenMode,
    openSearch: (mode) => setSearchState({ open: true, mode, initialQuery: mode === 'body' ? bodyQuery : undefined }),
    recent: projectTabs.recentEntries,
    closed: projectTabs.closed,
    select: handleSelectEntry,
    locked: () => isSecondaryLocked(),
    home: () => setTopTab('home'),
    toggleRail: () => setRailOpen((v) => !v),
    cycleChatMode: () => {
      const cur = chatMode();
      if (cur === 'minimized') {
        updateChatMode(resolveExpandedProjectChatMode(Boolean(projectTabs.secondarySelection())));
      } else if (cur === 'split') {
        updateChatMode('floating', true);
      } else {
        updateChatMode('minimized');
      }
    },
    openTodayJournal: triggerOpenTodayJournal,
    openTasksTags: () => {
      setTopTab('home');
      setRailOpen(true);
      setRailTab('tags_tasks');
    },
    goBack: () => navigateHistory(-1),
    goForward: () => navigateHistory(1),
  });

  const canWrite = () =>
    props.canManage || props.project.remoteGrantMode === 'collaborate' || props.project.remoteGrantMode === 'manage';

  function applySelection(next: ProjectActiveSelection | undefined, fromHistory = false) {
    setFileStageDirty(false);
    setChatMode(readingChatMode(chatMode(), next, selection()));
    setSelection(next);
    setPdfJump(next?.pdfPage ? { page: next.pdfPage, seq: ++pdfJumpSeq } : undefined);
    if (next) {
      projectTabs.recordSelection(next, { fromHistory });
      props.onCollapseGlobalSidebar?.();
    }
  }

  function navigateHistory(delta: -1 | 1) {
    if (delta < 0 ? !projectTabs.canGoBack() : !projectTabs.canGoForward()) return;
    runWithUnsavedGuard(() => {
      const dest = delta < 0 ? projectTabs.stepBack() : projectTabs.stepForward();
      if (dest) applySelection(dest, true);
    });
  }

  function closeTab(path: string, mode: TabCloseMode = 'one') {
    const closing = tabsToClose(projectTabs.tabs(), path, mode);
    const active = selection()?.relPath;
    if (!closing.some((entry) => entry.relPath === active)) {
      projectTabs.closeMany(closing);
      return;
    }
    runWithUnsavedGuard(() => {
      if (selection()?.relPath !== active || !closing.every((entry) => projectTabs.tabs().includes(entry))) return;
      applySelection(projectTabs.closeMany(closing, active));
    });
  }

  let undoPath: typeof handlePathChange | undefined;
  function handlePathChange(oldPath: string, next: string, kind: 'file' | 'dir') {
    const moved = projectTabs.move(oldPath, next, kind, selection());
    if (moved) setSelection(moved);
  }

  function openCreatedMarkdown(relPath: string) {
    setTopTab('home');
    memory.markCreated(relPath);
    handleSelectEntry({ kind: 'file', relPath });
  }

  function handleSelectEntry(next: ProjectActiveSelection | undefined) {
    if (next && next.relPath === selection()?.relPath && next.kind === selection()?.kind) {
      if (next.pdfPage) setPdfJump({ page: next.pdfPage, seq: ++pdfJumpSeq });
      if (next.lineNumber) setLineJump({ relPath: next.relPath, lineStart: next.lineNumber, seq: ++lineJumpSeq });
      if (chatMode() === 'full') setChatMode(readingChatMode('full', next));
      return;
    }
    runWithUnsavedGuard(() => applySelection(next));
  }

  function handleSelectConversation(conv: ProjectConversationSummary) {
    setActiveEntity({ kind: conv.kind, id: conv.entityId });
    setActiveSessionId(conv.sessionId);
    if (selection()) expandChatFromMinimized();
  }

  const handleNewConversation = createProjectConversation({
    projectId: () => props.project.id,
    scope: partition,
    interaction: () =>
      JSON.stringify([
        topTab(),
        zenMode(),
        chatMode(),
        selection()?.relPath,
        projectTabs.secondarySelection()?.relPath,
      ]),
    activeEntity,
    activeSessionId,
    setActiveEntity,
    setActiveSessionId,
    reveal: () => {
      if (selection()) expandChatFromMinimized();
    },
  });

  function handleConversationRemoved(removedSessionId: string, fallbackSessionId: string | undefined) {
    if (activeSessionId() === removedSessionId) {
      setActiveSessionId(fallbackSessionId);
    }
  }

  function handlePromoteConversationToFlow(conv: ProjectConversationSummary) {
    setActiveEntity({ kind: conv.kind, id: conv.entityId });
    setActiveSessionId(conv.sessionId);
    expandChatFromMinimized();
    visit().request({
      entity: { kind: conv.kind, id: conv.entityId },
      sessionId: conv.sessionId,
      source: selection()?.relPath,
      prompt: t('desktop.bots.pleaseDistillTheWorkflowWe'),
      sendImmediately: false,
    });
  }

  const resolveProjectPdfByName = (fileName: string) =>
    resolveProjectPdfByNameDesktop({ projectId: props.project.id, fileName, currentSelection: selection() });

  async function handleOpenPdfCitation(cite: { fileName?: string; page: number; endPage?: number }) {
    const curSel = selection();
    let targetRelPath: string | undefined;

    if (!cite.fileName) {
      if (curSel?.kind === 'file' && curSel.relPath.toLowerCase().endsWith('.pdf')) {
        targetRelPath = curSel.relPath;
      } else if (curSel?.kind === 'file' && curSel.relPath.toLowerCase().endsWith('.notes.md')) {
        targetRelPath = `${curSel.relPath.slice(0, -'.notes.md'.length)}.pdf`;
      }
    } else {
      targetRelPath = await resolveProjectPdfByName(cite.fileName);
    }

    if (!targetRelPath) {
      if (cite.fileName) {
        toast.info(t('desktop.projects.pdfCitationNotFound', { file: cite.fileName }));
      }
      return;
    }

    setTopTab('home');
    props.onCollapseGlobalSidebar?.();
    const relPath = targetRelPath;
    runWithUnsavedGuard(() => {
      applySelection({ kind: 'file', relPath });
      setPdfJump({ page: cite.page, seq: ++pdfJumpSeq });
    });
  }

  // Omit `sessionId` deliberately: `resolveEffectiveBotWorkspacePathInStore` overrides a BOT's
  // workspace root to `project.rootPath` when given a project-scoped sessionId, which would
  // prevent outside-project fallback from resolving files in the BOT's own workspace.
  const outsideProjectPreview = createChatLocalFilePreview({
    botId: () => {
      const entity = activeEntity();
      if (entity.kind === 'bot') return entity.id;
      return currentProject().leadBotId;
    },
    fallbackBotIds: () => {
      const prj = currentProject();
      const ids: string[] = [];
      if (prj.leadBotId) ids.push(prj.leadBotId);
      for (const id of prj.memberBotIds ?? []) {
        if (!ids.includes(id)) ids.push(id);
      }
      return ids;
    },
    isOutsideProject: true,
  });

  function applyProjectFileJump(next: ProjectActiveSelection, lineStart?: number, lineEnd?: number) {
    const triggerJump = () => {
      if (next.kind === 'file' && lineStart && lineStart >= 1) {
        lineJumpSeq += 1;
        setLineJump({ relPath: next.relPath, lineStart, ...(lineEnd ? { lineEnd } : {}), seq: lineJumpSeq });
      }
    };
    const apply = () => {
      setTopTab('home');
      setFileStageDirty(false);
      props.onCollapseGlobalSidebar?.();
      projectTabs.recordSelection(next);
      setChatMode(readingChatMode(chatMode(), next, selection()));
      setSelection(next.kind === 'file' && lineStart && lineStart >= 1 ? { ...next, lineNumber: lineStart } : next);
      triggerJump();
    };
    if (next.relPath !== selection()?.relPath || next.kind !== selection()?.kind) {
      runWithUnsavedGuard(apply);
    } else {
      setTopTab('home');
      if (chatMode() === 'full') setChatMode(readingChatMode('full', next));
      triggerJump();
    }
  }

  function handleOpenProjectLocalPath(rawPath: string, senderBotId?: string): Promise<boolean> {
    const prj = currentProject();
    return openProjectLocalPathDesktop({
      project: prj,
      folderLabel: detail.data()?.folderLabel ?? (typeof prj.folderLabel === 'string' ? prj.folderLabel : undefined),
      activeSessionId: activeSessionId(),
      rawPath,
      senderBotId,
      onAmbiguous: setProjectAmbiguous,
      onJump: applyProjectFileJump,
      onOutsideFallback: (p, botId) => outsideProjectPreview.openLocalPath(p, botId),
    });
  }

  function handleAskPdfPrompt(params: { prompt: string; sendImmediately?: boolean }) {
    const leadId = (detail.data()?.project ?? props.project).leadBotId;
    const sameBot = activeEntity().kind === 'bot' && activeEntity().id === leadId;
    const entity = { kind: 'bot' as const, id: leadId };
    const sessionId = sameBot ? activeSessionId() : undefined;
    if (!sameBot) {
      setActiveEntity(entity);
      setActiveSessionId(undefined);
    }
    if (zenMode()) exitZenMode();
    expandChatFromMinimized();
    visit().request({ entity, sessionId, source: selection()?.relPath, ...params });
  }

  const pendingConsents = () =>
    (detail.data()?.automations ?? []).filter((a) => a.status === 'pending_consent').length ||
    (props.project.pendingConsentCount ?? 0);
  const pendingProposalCount = () => pendingProposals.data()?.proposals?.length ?? 0;

  const currentProject = () => detail.data()?.project ?? props.project;
  const isSecondaryLocked = () =>
    Boolean(currentProject().secondaryLock) && !isProjectUnlockedInSession(currentProject().id);
  const [workHistory, setWorkHistory] = createSignal('');
  const workspace = createProjectWorkspace({
    id: () => props.project.id,
    locked: isSecondaryLocked,
    selection,
    tabs: projectTabs,
    session: setActiveSessionId,
    openSettings: () => setSettingsOpen(true),
    blocked: () => !!activeSessionId() || fileStageDirty() || topTab() !== 'home' || !!visit().pending(),
    open: handleSelectEntry,
    restore: (entry, secondary) => {
      setSelection(entry);
      setChatMode(secondary ? 'minimized' : readingChatMode('full', entry));
      props.onCollapseGlobalSidebar?.();
    },
  });
  createKeyedEffect(
    () => JSON.stringify([topTab(), zenMode(), chatMode(), selection()?.relPath, activeEntity(), activeSessionId()]),
    () => {
      const action = visit().pending();
      if (
        action &&
        (topTab() !== 'home' ||
          zenMode() ||
          chatMode() === 'minimized' ||
          action.source !== selection()?.relPath ||
          action.entity.id !== activeEntity().id ||
          action.entity.kind !== activeEntity().kind ||
          action.sessionId !== activeSessionId())
      )
        visit().cancel();
    },
  );
  const displayedChatMode = () => chatWithDocuments(chatMode(), Boolean(projectTabs.secondarySelection()));
  const leadBot = () => props.bots.find((b) => b.id === currentProject().leadBotId);
  const allProjects = () => (props.projects ?? [props.project]).filter((prj) => !prj.archived);
  const filteredSwitcherProjects = () => {
    const q = switcherQuery().trim().toLowerCase();
    return allProjects().filter(
      (prj) => !q || prj.name.toLowerCase().includes(q) || (prj.folderLabel ?? '').toLowerCase().includes(q),
    );
  };
  const [restoringArchived, setRestoringArchived] = createSignal(false);
  async function restoreCurrentArchivedProject() {
    if (restoringArchived()) return;
    setRestoringArchived(true);
    try {
      await invoke('projects.archive', { projectId: currentProject().id, archived: false });
      refreshHostViews();
      toast.success(t('desktop.projects.projectRestoredToast', { name: currentProject().name }));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setRestoringArchived(false);
    }
  }

  const topTabOptions = createMemo(() => [
    { value: 'home' as const, label: t('desktop.projects.tabHome') },
    { value: 'flows' as const, label: t('desktop.projects.tabFlows') },
    {
      value: 'schedules' as const,
      label: t('desktop.projects.tabSchedules'),
      badgeDot: pendingConsents() > 0 ? ('warning' as const) : undefined,
    },
  ]);

  return (
    <ProjectNavigationScope
      projectId={props.project.id}
      revision={fileRefreshTick()}
      when={!isSecondaryLocked()}
      fallback={<ProjectSecondaryLockGate projectId={currentProject().id} projectName={currentProject().name} />}
    >
      <main id="main-content" class={['project-shell', { 'is-zen': zenMode() }]} tabindex={-1}>
        <Show when={zenMode()}>
          <button
            type="button"
            class="project-zen-exit-pill"
            title={t('desktop.projects.zenModeExit')}
            onClick={exitZenMode}
          >
            <Icon name="close" size="xs" />
            <span>{t('desktop.projects.zenModeExit')}</span>
          </button>
        </Show>
        <header class="project-header">
          <div class="project-header-left">
            <button
              ref={switcherBtnRef}
              type="button"
              class="project-switcher-trigger"
              aria-expanded={switcherOpen() ? 'true' : 'false'}
              title={t('desktop.projects.switchProject')}
              onClick={() => setSwitcherOpen((v) => !v)}
            >
              <ProjectIdentityBadge
                projectId={currentProject().id}
                icon={currentProject().icon}
                color={currentProject().color}
                templateId={currentProject().templateId}
                leadBot={leadBot()}
                status={pendingConsents() > 0 ? 'pending' : 'idle'}
                size="sm"
              />
              <span class="project-title-name">{currentProject().name}</span>
              <Show
                when={
                  props.project.folderLabel &&
                  props.project.folderLabel.toLowerCase().replace(/[-_\s]+/g, '') !==
                    currentProject()
                      .name.toLowerCase()
                      .replace(/[-_\s]+/g, '')
                }
              >
                <span class="project-title-sep">·</span>
                <span class="project-title-folder">{props.project.folderLabel}</span>
              </Show>
              <Icon name="down" size="xs" />
            </button>

            <AnchoredMenuPortal
              open={switcherOpen()}
              anchorEl={switcherBtnRef}
              align="start"
              minWidth={264}
              class="project-portal-menu"
              onClose={() => {
                setSwitcherOpen(false);
                setSwitcherQuery('');
              }}
            >
              <Show when={allProjects().length > 2}>
                <div class="project-conv-search" style={{ padding: '4px 4px 6px' }}>
                  <input
                    type="search"
                    value={switcherQuery()}
                    placeholder={t('desktop.projects.filterProjectsPlaceholder')}
                    onInput={(e) => setSwitcherQuery(e.currentTarget.value)}
                  />
                </div>
              </Show>
              <For each={filteredSwitcherProjects()}>
                {(prj) => (
                  <button
                    type="button"
                    class={['project-popover-item', { 'is-selected': prj.id === props.project.id }]}
                    onClick={() => {
                      setSwitcherOpen(false);
                      setSwitcherQuery('');
                      if (prj.id !== props.project.id) runWithUnsavedGuard(() => go(`projects/${prj.id}`));
                    }}
                  >
                    <ProjectIdentityBadge
                      projectId={prj.id}
                      icon={prj.icon}
                      color={prj.color}
                      templateId={prj.templateId}
                      size="sm"
                    />
                    <span class="project-tree-name" style={{ display: 'flex', 'flex-direction': 'column' }}>
                      <span>{prj.name}</span>
                      <Show when={prj.folderLabel && prj.folderLabel !== prj.name}>
                        <span class="project-conv-meta">{prj.folderLabel}</span>
                      </Show>
                    </span>
                    <Show when={prj.id === props.project.id}>
                      <Icon name="check" size="xs" />
                    </Show>
                  </button>
                )}
              </For>
              <div class="project-popover-divider" />
              <button
                type="button"
                class="project-popover-item"
                onClick={() => {
                  setSwitcherOpen(false);
                  setWorkHistory(workspace.key());
                }}
              >
                <Icon name="clock" size="sm" />
                <span>{t('desktop.projects.workHistory')}</span>
              </button>
              <button
                type="button"
                class="project-popover-item"
                onClick={() => {
                  setSwitcherOpen(false);
                  setSettingsOpen(true);
                }}
              >
                <Icon name="settings" size="sm" />
                <span>{t('desktop.projects.settingsTitle')}</span>
              </button>
            </AnchoredMenuPortal>
          </div>

          <div class="project-header-center">
            <SlidingSegmentedControl
              options={topTabOptions()}
              value={topTab()}
              onChange={(tab) => runWithUnsavedGuard(() => setTopTab(tab))}
              ariaLabel={currentProject().name}
            />
          </div>

          <div class="project-header-right">
            <Show when={dailyJournalEnabled() && canWrite()}>
              <button
                type="button"
                class="icon-button"
                title={t('desktop.projects.openTodayJournalTooltip')}
                onClick={triggerOpenTodayJournal}
              >
                <Icon name="calendar" size="md" />
              </button>
            </Show>
            <Show when={Boolean(currentProject().secondaryLock)}>
              <button
                type="button"
                class="icon-button"
                title={t('desktop.projects.secondaryLockRelockBtn')}
                onClick={() => lockProjectInSession(currentProject().id)}
              >
                <Icon name="shield" size="md" />
              </button>
            </Show>
            <button
              type="button"
              class="icon-button"
              title={t('desktop.projects.searchProjectTitle')}
              onClick={() => setSearchState({ open: true })}
            >
              <Icon name="search" size="md" />
            </button>
            <Show when={topTab() === 'home'}>
              <button
                type="button"
                class="icon-button"
                title={t('desktop.projects.toggleRail')}
                aria-pressed={railOpen() ? 'true' : 'false'}
                onClick={() => setRailOpen((v) => !v)}
              >
                <Icon name="sidebarLeft" size="md" />
              </button>
            </Show>
            <button
              type="button"
              class="icon-button project-settings-btn"
              title={t('desktop.projects.settingsTitle')}
              onClick={() => setSettingsOpen(true)}
            >
              <Icon name="sliders" size="md" />
              <Show when={props.canManage && pendingProposalCount() > 0}>
                <span class="project-tab-dot" aria-hidden="true" />
              </Show>
            </button>
          </div>
        </header>
        <Show when={currentProject().archived}>
          <div class="project-archived-strip" data-testid="project-archived-banner">
            <span class="project-inspect-dot is-warn" aria-hidden="true" />
            <span class="project-archived-strip-text">{t('desktop.projects.archivedBannerNotice')}</span>
            <Show when={props.canManage !== false}>
              <button
                type="button"
                class="project-ghost-btn"
                disabled={restoringArchived()}
                onClick={() => void restoreCurrentArchivedProject()}
              >
                {t('desktop.projects.unarchiveProject')}
              </button>
            </Show>
          </div>
        </Show>

        <div class="project-body">
          <Switch>
            <Match when={topTab() === 'home'}>
              <div
                class={[
                  'project-rail-shell',
                  { 'is-collapsed': !railOpen(), 'is-resizing': resizingTarget() === 'rail' },
                ]}
                style={{ width: railOpen() ? `${railWidth()}px` : '0px' }}
              >
                <ProjectLeftRail
                  memory={memory}
                  dirty={fileStageDirty()}
                  dirtyCompanion={fileStageDirty() ? dirtyCompanion() : undefined}
                  defaultDir={detail.data()?.obsidianConfig?.newFileFolderPath}
                  onRevealTree={() => {
                    setRailTab('files');
                    setRailOpen(true);
                  }}
                  onMarkdownCreated={openCreatedMarkdown}
                  onBeforePathChange={guardPathChange}
                  registerPathChange={(apply) => {
                    undoPath = apply;
                  }}
                  onPathChanged={handlePathChange}
                  onPinnedChange={projectTabs.setPinned}
                  onPathRemoved={projectTabs.remove}
                  project={currentProject()}
                  manifest={detail.data()?.manifest}
                  bots={props.bots}
                  groupChats={props.groupChats}
                  railTab={railTab()}
                  onRailTabChange={setRailTab}
                  selection={selection()}
                  onSelectEntry={handleSelectEntry}
                  activeEntity={activeEntity()}
                  activeSessionId={activeSessionId()}
                  inboxDir={detail.data()?.manifest?.inboxDir ?? ''}
                  onSelectConversation={handleSelectConversation}
                  onNewConversation={(targetEntity) => void handleNewConversation(targetEntity)}
                  onConversationRemoved={handleConversationRemoved}
                  onPromoteToFlow={handlePromoteConversationToFlow}
                  onOpenSearch={(q, mode) => setSearchState({ open: true, initialQuery: q, mode })}
                  onQuoteFilesToChat={quoteEntries}
                  dailyJournalEnabled={dailyJournalEnabled() && canWrite()}
                  onOpenTodayJournal={triggerOpenTodayJournal}
                  canWrite={canWrite()}
                  canManage={props.canManage}
                  fileRefreshTick={fileRefreshTick()}
                  onFilesMutated={() => setFileRefreshTick((v) => v + 1)}
                />
              </div>

              <Show when={railOpen()}>
                <div
                  class={['project-split-resizer', { 'is-dragging': resizingTarget() === 'rail' }]}
                  onPointerDown={(e) => startPaneResize('rail', e)}
                  onDblClick={() => {
                    setRailWidth(272);
                    try {
                      window.localStorage.setItem(RAIL_WIDTH_KEY, '272');
                    } catch {
                      // Ignore storage errors.
                    }
                  }}
                />
              </Show>

              <div class="project-stage">
                <Show when={selection()}>
                  {(sel) => (
                    <ProjectStageWorkspace
                      project={currentProject()}
                      manifest={detail.data()?.manifest}
                      selection={sel()}
                      tabs={projectTabs.tabs()}
                      closed={projectTabs.closed()}
                      memory={memory}
                      registerDraftActions={registerDraftActions}
                      secondary={projectTabs.secondarySelection()}
                      activeDirty={fileStageDirty()}
                      canGoBack={projectTabs.canGoBack()}
                      canGoForward={projectTabs.canGoForward()}
                      prevEntry={projectTabs.prevEntry()}
                      nextEntry={projectTabs.nextEntry()}
                      isFullWidth={chatMode() !== 'split' && !projectTabs.secondarySelection()}
                      canWrite={canWrite()}
                      canManage={props.canManage}
                      dailyJournalEnabled={dailyJournalEnabled()}
                      obsidianNewFileFolder={detail.data()?.obsidianConfig?.newFileFolderPath}
                      obsidianDailyNotesPathTemplate={detail.data()?.obsidianConfig?.dailyNotesPathTemplate}
                      zenMode={zenMode()}
                      outlineOpen={outlineOpen()}
                      lastFsDelta={lastFsDelta()}
                      pdfTargetPage={pdfJump()?.page}
                      pdfTargetPageSeq={pdfJump()?.seq}
                      lineJump={lineJump()}
                      onBack={() => navigateHistory(-1)}
                      onForward={() => navigateHistory(1)}
                      onSelectEntry={handleSelectEntry}
                      onCloseTab={closeTab}
                      onOpenSecondary={(tab) => {
                        projectTabs.setSecondarySelection(tab);
                        setOutlineOpen(false);
                        if (chatMode() === 'split') setChatMode('minimized');
                      }}
                      onCloseSecondary={() => projectTabs.setSecondarySelection(undefined)}
                      onOutlineOpenChange={(next) => {
                        suspendedOutlineForSplit = false;
                        setOutlineOpen(next);
                        if (next && projectTabs.secondarySelection()) {
                          projectTabs.setSecondarySelection(undefined);
                        }
                      }}
                      onToggleZenMode={toggleZenMode}
                      onOpenConversation={handleSelectConversation}
                      onOpenSearchWithQuery={(q) => setSearchState({ open: true, initialQuery: q })}
                      onAskAiSelection={({ relPath, selectedText, promptPrefix }) =>
                        quoteEntries([{ kind: 'file', relPath }], `${promptPrefix}\n\n> ${selectedText}`)
                      }
                      onQuoteFileToChat={(relPath, kind = 'file') => quoteEntries([{ kind, relPath }])}
                      onDirtyChange={(dirty, path) => {
                        setDirtyCompanion(path);
                        setFileStageDirty(dirty);
                      }}
                      onFileMutated={() => setFileRefreshTick((v) => v + 1)}
                      onOpenPdfCitation={(cite) => void handleOpenPdfCitation(cite)}
                      onAskPdfPrompt={handleAskPdfPrompt}
                    />
                  )}
                </Show>

                <Show when={selection() && displayedChatMode() === 'split'}>
                  <div
                    class={['project-split-resizer', { 'is-dragging': resizingTarget() === 'split' }]}
                    onPointerDown={(e) => startPaneResize('split', e)}
                    onDblClick={() => {
                      setSplitChatWidth(440);
                      try {
                        window.localStorage.setItem(SPLIT_WIDTH_KEY, '440');
                      } catch {
                        // Ignore storage errors.
                      }
                    }}
                  />
                </Show>

                <ProjectChatPane
                  project={currentProject()}
                  detail={detail.data()}
                  bots={props.bots}
                  groupChats={props.groupChats}
                  activeEntity={activeEntity()}
                  onChangeEntity={setActiveEntity}
                  activeSessionId={activeSessionId()}
                  onChangeSession={setActiveSessionId}
                  onOpenSettings={() => setSettingsOpen(true)}
                  onCreateFreshSession={() => handleNewConversation()}
                  selection={selection()}
                  actions={detail.data()?.manifest?.actions ?? []}
                  inboxDir={detail.data()?.manifest?.inboxDir ?? ''}
                  visit={visit()}
                  suspended={!workspace.ready() || zenMode() || topTab() !== 'home'}
                  onOpenTab={setTopTab}
                  onSelectEntry={handleSelectEntry}
                  onFilesMutated={() => setFileRefreshTick((v) => v + 1)}
                  onOpenLocalPath={(rawPath, senderBotId) => handleOpenProjectLocalPath(rawPath, senderBotId)}
                  onOpenPdfCitation={(cite) => void handleOpenPdfCitation(cite)}
                  chatMode={selection() ? displayedChatMode() : 'full'}
                  hasSecondary={Boolean(projectTabs.secondarySelection())}
                  outlineOpen={outlineOpen()}
                  onChangeChatMode={(next, persistPref) => updateChatMode(next, persistPref)}
                  splitWidth={splitChatWidth()}
                />
              </div>
            </Match>

            <Match when={topTab() === 'flows'}>
              <div class="project-subview-stage">
                <ProjectFlowsView
                  project={detail.data()?.project ?? props.project}
                  flows={props.flows}
                  canManage={props.canManage}
                />
              </div>
            </Match>

            <Match when={topTab() === 'schedules'}>
              <div class="project-subview-stage">
                <ProjectSchedulesView
                  project={detail.data()?.project ?? props.project}
                  bots={props.bots}
                  canManage={props.canManage}
                />
              </div>
            </Match>
          </Switch>
        </div>

        <Show when={settingsOpen()}>
          <ProjectSettingsModal
            project={detail.data()?.project ?? props.project}
            detail={detail.data()}
            bots={props.bots}
            groupChats={props.groupChats}
            flows={props.flows}
            canManage={props.canManage}
            onOpenProjectRules={(relPath) => {
              setSettingsOpen(false);
              setTopTab('home');
              handleSelectEntry({ kind: 'file', relPath });
            }}
            onOpenAutomations={() => {
              setSettingsOpen(false);
              setTopTab('schedules');
            }}
            onClose={() => setSettingsOpen(false)}
          />
        </Show>

        <Show when={searchState().open}>
          <ProjectSearchModal
            projectId={props.project.id}
            initialQuery={searchState().initialQuery}
            initialMode={searchState().mode}
            onBodyQuery={(value) => {
              bodyQuery = value;
            }}
            canWrite={canWrite()}
            recentEntries={projectTabs.recentEntries()}
            selection={selection()}
            defaultDir={detail.data()?.obsidianConfig?.newFileFolderPath}
            onBeforePathChange={guardPathChange}
            onOpenDirectory={(relPath) => {
              setTopTab('home');
              handleSelectEntry({ kind: 'dir', relPath });
            }}
            onCreateNote={(title, parentRelDir) =>
              createNoteFromSearchDesktop({
                projectId: props.project.id,
                title,
                defaultDir: parentRelDir,
                onSelectEntry: (sel) => openCreatedMarkdown(sel.relPath),
                onMutated: () => setFileRefreshTick((v) => v + 1),
              })
            }
            onOpenFile={(relPath, lineNumber, pdfPage) => {
              setTopTab('home');
              handleSelectEntry({ kind: 'file', relPath, lineNumber, pdfPage });
            }}
            onOpenConversation={(conv) => {
              setTopTab('home');
              handleSelectConversation(conv);
            }}
            onClose={() => setSearchState({ open: false })}
          />
        </Show>
        <Show when={workHistory() && workHistory() === workspace.key()}>
          <ProjectWorkHistory
            projectId={props.project.id}
            workspace={workspace}
            canWrite={canWrite() && !fileStageDirty()}
            onSelect={handleSelectEntry}
            onPathChange={(...args) => (undoPath ?? handlePathChange)(...args)}
            onClose={() => setWorkHistory('')}
          />
        </Show>
        <GuardDialog />
        <ProjectAmbiguousFileModal
          pick={projectAmbiguous()}
          onSelect={(relativePath, lineStart, lineEnd) => {
            setProjectAmbiguous(undefined);
            applyProjectFileJump({ kind: 'file', relPath: relativePath }, lineStart, lineEnd);
          }}
          onClose={() => setProjectAmbiguous(undefined)}
        />
        <ChatLocalFilePreviewHost controller={outsideProjectPreview} />
      </main>
    </ProjectNavigationScope>
  );
}
