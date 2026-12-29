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
import { Action, Modal } from '../../ui/components';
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
  ProjectListDirResponse,
  ProjectListItem,
  ProjectTopTab,
} from './live-types';
import { ProjectChatPane } from './ProjectChatPane';
import { ProjectFlowsView } from './ProjectFlowsView';
import { ProjectIdentityBadge } from './ProjectIdentityBadge';
import { ProjectLeftRail } from './ProjectLeftRail';
import { ProjectSchedulesView } from './ProjectSchedulesView';
import { ProjectSearchModal } from './ProjectSearchModal';
import { ProjectStageWorkspace } from './ProjectStageWorkspace';
import {
  clearAllUnlockedProjectsInSession,
  isProjectUnlockedInSession,
  lockProjectInSession,
  ProjectSecondaryLockGate,
} from './ProjectSecondaryLockGate';
import { ProjectSettingsModal } from './settings/ProjectSettingsModal';
import { SlidingSegmentedControl } from './SlidingSegmentedControl';
import { isProjectSessionEmptyForCreation, resolveDefaultProjectSessionId } from './project-conversations';
import {
  attachProjectPageShortcutsAndCommands,
  createNoteFromSearchDesktop,
  openOrCreateTodayJournalDesktop,
  openProjectLocalPathDesktop,
} from './useProjectPageCommands';
import { useProjectTabs } from './useProjectTabs';
import './projects.css';
import './projects-motion.css';
import './projects-studio.css';
import './projects-writing-calendar.css';
import './projects-workbench.css';

const RAIL_WIDTH_KEY = 'tidehand.project.railWidth';
const SPLIT_WIDTH_KEY = 'tidehand.project.splitChatWidth';

function readStoredPx(key: string, fallback: number, min: number, max: number): number {
  try {
    const raw = Number(window.localStorage.getItem(key));
    if (Number.isFinite(raw) && raw >= min && raw <= max) return raw;
  } catch {
    // Ignore storage access failures.
  }
  return fallback;
}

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
  const [railWidth, setRailWidth] = createSignal(readStoredPx(RAIL_WIDTH_KEY, 272, 236, 360));
  const [splitChatWidth, setSplitChatWidth] = createSignal(readStoredPx(SPLIT_WIDTH_KEY, 440, 340, 640));
  const [resizingTarget, setResizingTarget] = createSignal<'rail' | 'split' | undefined>();
  const [railTab, setRailTab] = createSignal<ProjectLeftRailTab>('files');
  const [selection, setSelection] = createSignal<ProjectActiveSelection>();
  const projectTabs = useProjectTabs();
  const [chatMode, setChatMode] = createSignal<ProjectChatMode>('full');
  const [activeEntity, setActiveEntity] = createSignal<ProjectActiveEntity>({
    kind: 'bot',
    id: untrack(() => props.project.leadBotId),
  });
  const [activeSessionId, setActiveSessionId] = createSignal<string>();
  const [settingsOpen, setSettingsOpen] = createSignal(false);
  const [switcherOpen, setSwitcherOpen] = createSignal(false);
  const [searchState, setSearchState] = createSignal<{ open: boolean; initialQuery?: string }>({ open: false });
  const [zenMode, setZenMode] = createSignal(false);
  const [outlineOpen, setOutlineOpen] = createSignal(false);
  let zenSnapshot:
    | {
        prevGlobalSidebarCollapsed: boolean;
        prevRailOpen: boolean;
        prevChatMode: ProjectChatMode;
        prevOutlineOpen: boolean;
      }
    | undefined;
  const [externalInsert, setExternalInsert] = createSignal<{ nonce: number; text?: string; fileRelPath?: string }>();
  const [fileStageDirty, setFileStageDirty] = createSignal(false);
  const [pendingSwitchAction, setPendingSwitchAction] = createSignal<() => void>();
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
  const [pendingPdfPrompt, setPendingPdfPrompt] = createSignal<{
    seq: number;
    prompt: string;
    sendImmediately?: boolean;
  }>();
  let fsDeltaSeq = 0;
  let pdfJumpSeq = 0;
  let lineJumpSeq = 0;
  let pdfPromptSeq = 0;
  let creatingConversation = false;
  let switcherBtnRef: HTMLButtonElement | undefined;
  let stopResizeListeners: (() => void) | undefined;

  onCleanup(() => stopResizeListeners?.());

  const detail = createHostQuery<ProjectDetailResponse>('projects.get', () => ({ projectId: props.project.id }), true);
  const pendingProposals = createHostQuery<{ proposals: ProjectMemoryProposalRecord[] }>(
    'projects.memory.proposals.list',
    () => (props.canManage ? { projectId: props.project.id, status: 'pending', limit: 30 } : undefined),
    true,
  );

  // Start ref-counted project filesystem watcher when opening a project and stop cleanly on switch/unmount.
  createKeyedEffect(
    () => props.project.id,
    (projectId) => {
      if (!projectId) return;
      let disposed = false;
      let activeWatchId: string | undefined;
      void invoke<{ watchId?: string; active?: boolean }>('projects.watchStart', { projectId })
        .then((res) => {
          if (disposed) {
            if (res?.watchId) {
              void invoke('projects.watchStop', { projectId, watchId: res.watchId }).catch(() => {});
            }
            return;
          }
          activeWatchId = res?.watchId || undefined;
        })
        .catch(() => {
          // Best-effort live watcher start (gracefully degrades on older remote hosts).
        });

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

      return () => {
        disposed = true;
        unsub?.();
        if (activeWatchId) {
          void invoke('projects.watchStop', { projectId, watchId: activeWatchId }).catch(() => {});
        }
      };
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
        'dialog[open], .dialog, .anchored-menu-portal, .select-menu-popover, .cm-search, .cm-tooltip-autocomplete, .cm-ai-diff-card, .project-ai-selection-bar, .project-ai-custom-form',
      ),
    );
  }

  // Never trap the user in a blank Zen canvas if the active file/folder closes or topTab leaves Home.
  createKeyedEffect(
    () => Boolean(zenMode() && (!selection() || topTab() !== 'home')),
    (shouldExit) => {
      if (shouldExit) exitZenMode();
    },
    { skipInitial: false },
  );

  // Reset active state cleanly only when switching to a different project ID.
  createKeyedEffect(
    () => props.project.id,
    () => {
      if (zenMode()) exitZenMode();
      setTopTab('home');
      setSelection(undefined);
      projectTabs.reset();
      setChatMode('full');
      setActiveEntity({ kind: 'bot', id: props.project.leadBotId });
      setActiveSessionId(undefined);
      setSettingsOpen(false);
      setSearchState({ open: false });
    },
  );

  const remote = useRemoteContext();
  const projectDraftVersion = useProjectDraftVersion();
  createKeyedEffect(
    () => `${remote.activeHost()?.hostId ?? 'local'}:${props.project.id}:${projectDraftVersion()}`,
    () => {
      const staged = consumeProjectDraft(props.project.id, remote.activeHost()?.hostId ?? 'local');
      if (!staged) return;
      setTopTab('home');
      if (chatMode() === 'minimized') setChatMode('split');
      pdfPromptSeq += 1;
      setPendingPdfPrompt({ seq: pdfPromptSeq, prompt: staged, sendImmediately: false });
    },
    { skipInitial: false },
  );

  // Support deep-link `?file=<relPath>` from global Cmd+K search and SpeechTtsBar on mount, project switch, and hashchange.
  createKeyedEffect(
    () => props.project.id,
    (projectId) => {
      const applyFileParamFromHash = () => {
        try {
          const hash = window.location.hash;
          const qIdx = hash.indexOf('?');
          if (qIdx < 0) return;
          const hashPath = hash.slice(0, qIdx).replace(/^#\/?/, '');
          if (hashPath !== `projects/${projectId}`) return;
          const sp = new URLSearchParams(hash.slice(qIdx + 1));
          const fileParam = sp.get('file');
          if (!fileParam) return;
          setSelection({ kind: 'file', relPath: fileParam });
          projectTabs.recordSelection({ kind: 'file', relPath: fileParam });
          setChatMode('split');
          props.onCollapseGlobalSidebar?.();
          sp.delete('file');
          const remainingQuery = sp.toString();
          const nextHash = `#/${hashPath}${remainingQuery ? `?${remainingQuery}` : ''}`;
          window.history.replaceState(
            window.history.state,
            '',
            `${window.location.pathname}${window.location.search}${nextHash}`,
          );
        } catch {
          // Ignore hash parsing failures.
        }
      };
      applyFileParamFromHash();
      window.addEventListener('hashchange', applyFileParamFromHash);
      return () => window.removeEventListener('hashchange', applyFileParamFromHash);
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
    openSearch: () => setSearchState({ open: true }),
    toggleRail: () => setRailOpen((v) => !v),
    cycleChatMode: () =>
      setChatMode((cur) => (cur === 'split' ? 'floating' : cur === 'floating' ? 'minimized' : 'split')),
    openTodayJournal: triggerOpenTodayJournal,
    openTasksTags: () => {
      setTopTab('home');
      setRailOpen(true);
      setRailTab('tags_tasks');
    },
    goBack: () => {
      const prev = projectTabs.stepBack();
      if (prev) handleSelectEntry(prev, { fromHistory: true });
    },
    goForward: () => {
      const next = projectTabs.stepForward();
      if (next) handleSelectEntry(next, { fromHistory: true });
    },
  });

  function startPaneResize(kind: 'rail' | 'split', e: PointerEvent) {
    if (e.button !== 0) return;
    e.preventDefault();
    stopResizeListeners?.();
    setResizingTarget(kind);
    const startX = e.clientX;
    const base = kind === 'rail' ? railWidth() : splitChatWidth();
    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      if (kind === 'rail') {
        setRailWidth(Math.min(360, Math.max(236, Math.round(base + dx))));
      } else {
        setSplitChatWidth(Math.min(640, Math.max(340, Math.round(base - dx))));
      }
    };
    const cleanup = () => {
      setResizingTarget(undefined);
      try {
        if (kind === 'rail') window.localStorage.setItem(RAIL_WIDTH_KEY, String(railWidth()));
        else window.localStorage.setItem(SPLIT_WIDTH_KEY, String(splitChatWidth()));
      } catch {
        // Ignore storage errors.
      }
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', cleanup);
      window.removeEventListener('pointercancel', cleanup);
      stopResizeListeners = undefined;
    };
    stopResizeListeners = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', cleanup);
    window.addEventListener('pointercancel', cleanup);
  }

  const canWrite = () =>
    props.canManage || props.project.remoteGrantMode === 'collaborate' || props.project.remoteGrantMode === 'manage';

  function runWithUnsavedGuard(action: () => void) {
    if (fileStageDirty()) {
      setPendingSwitchAction(() => action);
      return;
    }
    action();
  }

  function handleSelectEntry(next: ProjectActiveSelection | undefined, opts?: { fromHistory?: boolean }) {
    const apply = () => {
      setFileStageDirty(false);
      setSelection(next);
      if (next) {
        projectTabs.recordSelection(next, opts);
        // Spatial continuity: auto-collapse outer global sidebar when opening a file/folder beside chat.
        props.onCollapseGlobalSidebar?.();
        if (chatMode() === 'full') setChatMode('split');
      } else {
        setChatMode('full');
      }
    };
    if (next?.relPath !== selection()?.relPath || next?.kind !== selection()?.kind) {
      runWithUnsavedGuard(apply);
    } else {
      apply();
    }
  }

  function handleSelectConversation(conv: ProjectConversationSummary) {
    setActiveEntity({ kind: conv.kind, id: conv.entityId });
    setActiveSessionId(conv.sessionId);
    if (selection() && chatMode() === 'minimized') {
      setChatMode('floating');
    }
  }

  async function handleNewConversation(targetEntity?: ProjectActiveEntity) {
    if (creatingConversation) return;
    const entity = targetEntity ?? activeEntity();
    const switchingEntity = entity.kind !== activeEntity().kind || entity.id !== activeEntity().id;

    creatingConversation = true;
    try {
      const res = await invoke<{ conversations?: ProjectConversationSummary[] }>('projects.conversations.list', {
        projectId: props.project.id,
        entityId: entity.id,
        includeArchived: true,
        limit: 200,
      });
      const list = res?.conversations ?? [];
      if (switchingEntity) {
        const targetSid = resolveDefaultProjectSessionId(list, entity);
        const targetConv = targetSid ? list.find((c) => c.sessionId === targetSid) : undefined;
        setActiveEntity(entity);
        if (!targetSid) {
          // Target member has zero active chats yet: clear stale sessionId from previous member
          // so the chat pane opens cleanly in fresh empty state for the new member.
          setActiveSessionId(undefined);
          if (selection() && chatMode() === 'minimized') setChatMode('floating');
          return;
        }
        if (targetConv && isProjectSessionEmptyForCreation(targetConv)) {
          setActiveSessionId(targetSid);
          if (selection() && chatMode() === 'minimized') setChatMode('floating');
          toast.info(t('common.session.alreadyEmptyHint'), { id: 'empty-session-guard' });
          return;
        }
      } else {
        const currentSid = activeSessionId() ?? resolveDefaultProjectSessionId(list, entity);
        if (!currentSid) {
          if (selection() && chatMode() === 'minimized') setChatMode('floating');
          toast.info(t('common.session.alreadyEmptyHint'), { id: 'empty-session-guard' });
          return;
        }
        const currentConv = list.find((c) => c.sessionId === currentSid);
        // Only block creation when we positively know the active conversation is empty.
        // If `currentSid` falls outside the fetched window, allow creating a fresh chat.
        if (currentConv && isProjectSessionEmptyForCreation(currentConv)) {
          if (selection() && chatMode() === 'minimized') setChatMode('floating');
          toast.info(t('common.session.alreadyEmptyHint'), { id: 'empty-session-guard' });
          return;
        }
      }

      const created =
        entity.kind === 'bot'
          ? await invoke<{ id?: string; session?: { id: string } }>('conversations.create', {
              botId: entity.id,
              projectId: props.project.id,
            })
          : await invoke<{ id?: string; session?: { id: string } }>('groupChats.sessions.create', {
              groupChatId: entity.id,
              projectId: props.project.id,
            });
      const newId = created.session?.id ?? created.id;
      if (newId) {
        setActiveSessionId(newId);
      }
      if (selection() && chatMode() === 'minimized') {
        setChatMode('floating');
      }
      refreshHostViews();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      creatingConversation = false;
    }
  }

  function handleConversationRemoved(removedSessionId: string, fallbackSessionId: string | undefined) {
    if (activeSessionId() === removedSessionId) {
      setActiveSessionId(fallbackSessionId);
    }
  }

  function handlePromoteConversationToFlow(conv: ProjectConversationSummary) {
    setActiveEntity({ kind: conv.kind, id: conv.entityId });
    setActiveSessionId(conv.sessionId);
    if (chatMode() === 'minimized') {
      setChatMode(selection() ? 'split' : 'full');
    }
    pdfPromptSeq += 1;
    setPendingPdfPrompt({
      seq: pdfPromptSeq,
      prompt: t('desktop.bots.pleaseDistillTheWorkflowWe'),
      sendImmediately: false,
    });
  }

  async function resolveProjectPdfByName(fileName: string): Promise<string | undefined> {
    const cleanTarget = fileName.replace(/\\/g, '/').replace(/^\/+/, '').trim();
    const targetLower = cleanTarget.toLowerCase();
    const targetBase = cleanTarget.split('/').pop()?.toLowerCase() ?? targetLower;

    // 1. Check currently selected file first.
    const curSel = selection();
    if (curSel?.kind === 'file' && curSel.relPath.toLowerCase().endsWith('.pdf')) {
      const curBase = curSel.relPath.split('/').pop()?.toLowerCase();
      if (curSel.relPath.toLowerCase() === targetLower || curBase === targetBase) {
        return curSel.relPath;
      }
    }

    // 2. Breadth-first scan up to depth 3 using `projects.files.listDir` (respects ACL `excludedSubdirs`).
    const queue: Array<{ relDir: string; depth: number }> = [{ relDir: '', depth: 0 }];
    const visited = new Set<string>();
    while (queue.length > 0) {
      const next = queue.shift()!;
      if (visited.has(next.relDir)) continue;
      visited.add(next.relDir);
      try {
        const res = await invoke<ProjectListDirResponse>('projects.files.listDir', {
          projectId: props.project.id,
          relDir: next.relDir,
        });
        for (const entry of res.entries ?? []) {
          if (entry.kind === 'file' && entry.ext.toLowerCase() === '.pdf') {
            if (entry.relPath.toLowerCase() === targetLower || entry.name.toLowerCase() === targetBase) {
              return entry.relPath;
            }
          } else if (entry.kind === 'dir' && next.depth < 3) {
            queue.push({ relDir: entry.relPath, depth: next.depth + 1 });
          }
        }
      } catch {
        // Ignore unreadable or restricted subdirectories.
      }
    }
    return undefined;
  }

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
    setSelection({ kind: 'file', relPath: targetRelPath });
    if (chatMode() === 'full') setChatMode('split');
    pdfJumpSeq += 1;
    setPdfJump({ page: cite.page, seq: pdfJumpSeq });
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
      setSelection(next.kind === 'file' && lineStart && lineStart >= 1 ? { ...next, lineNumber: lineStart } : next);
      if (chatMode() === 'full') setChatMode('split');
      triggerJump();
    };
    if (next.relPath !== selection()?.relPath || next.kind !== selection()?.kind) {
      runWithUnsavedGuard(apply);
    } else {
      setTopTab('home');
      if (chatMode() === 'full') setChatMode('split');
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
    if (activeEntity().kind !== 'bot' || activeEntity().id !== leadId) {
      setActiveEntity({ kind: 'bot', id: leadId });
    }
    if (chatMode() === 'minimized') {
      setChatMode('split');
    }
    pdfPromptSeq += 1;
    setPendingPdfPrompt({ seq: pdfPromptSeq, prompt: params.prompt, sendImmediately: params.sendImmediately });
  }

  const pendingConsents = () =>
    (detail.data()?.automations ?? []).filter((a) => a.status === 'pending_consent').length ||
    (props.project.pendingConsentCount ?? 0);
  const pendingProposalCount = () => pendingProposals.data()?.proposals?.length ?? 0;

  const currentProject = () => detail.data()?.project ?? props.project;
  const isSecondaryLocked = () =>
    Boolean(currentProject().secondaryLock) && !isProjectUnlockedInSession(currentProject().id);
  const leadBot = () => props.bots.find((b) => b.id === currentProject().leadBotId);
  const allProjects = () => props.projects ?? [props.project];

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
    <Show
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
              minWidth={248}
              class="project-portal-menu"
              onClose={() => setSwitcherOpen(false)}
            >
              <For each={allProjects()}>
                {(prj) => (
                  <button
                    type="button"
                    class={['project-popover-item', { 'is-selected': prj.id === props.project.id }]}
                    onClick={() => {
                      setSwitcherOpen(false);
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
                    <span class="project-tree-name">{prj.name}</span>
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
                  onOpenSearch={(q) => setSearchState({ open: true, initialQuery: q })}
                  onQuoteFileToChat={(relPath) => setExternalInsert({ nonce: Date.now(), fileRelPath: relPath })}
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
                      secondary={projectTabs.secondarySelection()}
                      activeDirty={fileStageDirty()}
                      canGoBack={projectTabs.canGoBack()}
                      canGoForward={projectTabs.canGoForward()}
                      isFullWidth={chatMode() !== 'split' && !projectTabs.secondarySelection()}
                      canWrite={canWrite()}
                      canManage={props.canManage}
                      dailyJournalEnabled={dailyJournalEnabled()}
                      obsidianNewFileFolder={detail.data()?.obsidianConfig?.newFileFolderPath}
                      zenMode={zenMode()}
                      outlineOpen={outlineOpen()}
                      lastFsDelta={lastFsDelta()}
                      pdfTargetPage={pdfJump()?.page}
                      pdfTargetPageSeq={pdfJump()?.seq}
                      lineJump={lineJump()}
                      onBack={() => {
                        const prev = projectTabs.stepBack();
                        if (prev) handleSelectEntry(prev, { fromHistory: true });
                      }}
                      onForward={() => {
                        const next = projectTabs.stepForward();
                        if (next) handleSelectEntry(next, { fromHistory: true });
                      }}
                      onSelectEntry={handleSelectEntry}
                      onCloseTab={(relPath) => {
                        const fallback = projectTabs.closeTab(relPath, selection()?.relPath);
                        if (selection()?.relPath === relPath) handleSelectEntry(fallback);
                      }}
                      onOpenSecondary={(tab) => {
                        projectTabs.setSecondarySelection(tab);
                        setOutlineOpen(false);
                        if (chatMode() === 'split') setChatMode('minimized');
                      }}
                      onCloseSecondary={() => projectTabs.setSecondarySelection(undefined)}
                      onOutlineOpenChange={(next) => {
                        setOutlineOpen(next);
                        if (next && projectTabs.secondarySelection()) {
                          projectTabs.setSecondarySelection(undefined);
                        }
                      }}
                      onToggleZenMode={toggleZenMode}
                      onOpenConversation={handleSelectConversation}
                      onOpenSearchWithQuery={(q) => setSearchState({ open: true, initialQuery: q })}
                      onAskAiSelection={({ relPath, selectedText, promptPrefix }) =>
                        setExternalInsert({
                          nonce: Date.now(),
                          fileRelPath: relPath,
                          text: `${promptPrefix}\n\n> ${selectedText}`,
                        })
                      }
                      onQuoteFileToChat={(relPath) => setExternalInsert({ nonce: Date.now(), fileRelPath: relPath })}
                      onDirtyChange={setFileStageDirty}
                      onFileMutated={() => setFileRefreshTick((v) => v + 1)}
                      onOpenPdfCitation={(cite) => void handleOpenPdfCitation(cite)}
                      onAskPdfPrompt={handleAskPdfPrompt}
                    />
                  )}
                </Show>

                <Show when={selection() && chatMode() === 'split'}>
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
                  onCreateFreshSession={() => void handleNewConversation()}
                  selection={selection()}
                  actions={detail.data()?.manifest?.actions ?? []}
                  inboxDir={detail.data()?.manifest?.inboxDir ?? ''}
                  externalInsert={externalInsert()}
                  onOpenTab={setTopTab}
                  onSelectEntry={handleSelectEntry}
                  onFilesMutated={() => setFileRefreshTick((v) => v + 1)}
                  onOpenLocalPath={(rawPath, senderBotId) => handleOpenProjectLocalPath(rawPath, senderBotId)}
                  onOpenPdfCitation={(cite) => void handleOpenPdfCitation(cite)}
                  pendingPrompt={pendingPdfPrompt()}
                  chatMode={selection() ? chatMode() : 'full'}
                  onChangeChatMode={setChatMode}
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
                <ProjectSchedulesView project={detail.data()?.project ?? props.project} canManage={props.canManage} />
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
            canWrite={canWrite()}
            onCreateNote={(title) =>
              void createNoteFromSearchDesktop({
                projectId: props.project.id,
                title,
                defaultDir: detail.data()?.obsidianConfig?.newFileFolderPath,
                onSelectEntry: (sel) => {
                  setTopTab('home');
                  handleSelectEntry(sel);
                },
                onMutated: () => setFileRefreshTick((v) => v + 1),
              })
            }
            onOpenFile={(relPath, lineNumber) => {
              setTopTab('home');
              handleSelectEntry({ kind: 'file', relPath, lineNumber });
            }}
            onOpenConversation={(conv) => {
              setTopTab('home');
              handleSelectConversation(conv);
            }}
            onClose={() => setSearchState({ open: false })}
          />
        </Show>
        <Show when={pendingSwitchAction()}>
          {(action) => (
            <Modal title={t('desktop.projects.unsavedTitle')} onClose={() => setPendingSwitchAction(undefined)}>
              <p>{t('desktop.projects.unsavedDesc')}</p>
              <div class="project-modal-actions">
                <Action onClick={() => setPendingSwitchAction(undefined)}>{t('desktop.projects.unsavedStay')}</Action>
                <button
                  type="button"
                  class="project-neutral-cta"
                  onClick={() => {
                    const fn = action();
                    setPendingSwitchAction(undefined);
                    setFileStageDirty(false);
                    const rel = selection()?.relPath;
                    if (rel) {
                      try {
                        sessionStorage.removeItem(`tidehand:proj-draft:${props.project.id}:${rel}`);
                      } catch {
                        // Ignore storage errors.
                      }
                    }
                    fn();
                  }}
                >
                  {t('desktop.projects.unsavedDiscard')}
                </button>
              </div>
            </Modal>
          )}
        </Show>
        <Show when={projectAmbiguous()} keyed>
          {(pick) => (
            <Modal
              title={t('desktop.bots.filesChooseMatchTitle')}
              class="workspace-preview-candidates-modal"
              onClose={() => setProjectAmbiguous(undefined)}
            >
              <p class="muted">{t('desktop.bots.filesChooseMatchHint', { name: pick.queryName })}</p>
              <div class="workspace-preview-candidates-list">
                <For each={pick.candidates}>
                  {(cand) => (
                    <button
                      type="button"
                      class="workspace-preview-candidate-btn"
                      onClick={() => {
                        setProjectAmbiguous(undefined);
                        applyProjectFileJump(
                          { kind: 'file', relPath: cand.relativePath },
                          pick.lineStart,
                          pick.lineEnd,
                        );
                      }}
                    >
                      <Icon name="fileGeneric" size="sm" />
                      <span>{cand.displayPath}</span>
                    </button>
                  )}
                </For>
              </div>
              <div class="dialog-footer-actions">
                <Action onClick={() => setProjectAmbiguous(undefined)}>{t('desktop.base.close')}</Action>
              </div>
            </Modal>
          )}
        </Show>
        <ChatLocalFilePreviewHost controller={outsideProjectPreview} />
      </main>
    </Show>
  );
}
