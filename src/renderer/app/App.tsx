import { CrashRecoveryBanner } from './CrashRecoveryBanner';
import type { AvatarLiveState } from '@tidehand/avatar-kit';
import {
  resolveInboxNavBadge,
  type UnifiedInboxSnapshot,
  type WorkspaceFrameDocument,
} from '@tidehand/remote-protocol';
import { CachedSessionStage } from '../features/sessions/CachedSessionStage';
import { useDesktopSessionsHub } from '../features/sessions/useDesktopSessionsHub';
import { WorkspaceContextList } from './WorkspaceContextList';
import { createEffect, createMemo, createSignal, lazy, Loading as SolidLoading, onCleanup, Show } from 'solid-js';
import type { DiagnosticsState } from '../../shared/diagnostics';
import type { Run } from '../../shared/host';
import { collectReadonlyDelegatedRunIds, computeEntityAvatarStates } from '../shared/avatar/live-state';
import type { Bot } from '../features/bots/live-types';
import type { BotGroup, GroupChat, SidebarPreferences } from '../features/groups/live-types';
import { isPending, type AttentionItem } from '../features/operations/live-types';
import type { Flow, FlowGroup } from '../features/flows/live-types';
import type { ProjectListResponse } from '../features/projects/live-types';
import { clearProjectAssetUrlCache } from '../features/projects/editor/projectAssetUrlCache';
import { clearProjectDraftsForHost } from '../features/projects/editor/projectDraftStore';
import { clearDesktopProjectFolderViewPrefsForHost } from '../features/projects/editor/projectFolderViewPrefs';
import { statusLabel } from '../ui/live';
import { SpeechTtsBar } from '../features/bots/SpeechTtsBar';
import { stopSpeechTts } from '../features/bots/useSpeechTts';
import { BrowserDockPane } from '../features/browser/BrowserDockPane';
import { closeBrowserDock, useBrowserDockOpen } from '../features/browser/browser-dock-store';
import { exampleBots } from '../features/bots/examples';
import { exampleRuns, exampleSchedules } from '../features/operations/examples';
import { finishIntro, shouldIntroduce } from '../features/onboarding/first-visit';
import { OnboardingParkCollar } from '../features/onboarding/OnboardingParkCollar';
import { TelemetryNoticePill } from '../features/diagnostics/TelemetryNoticePill';
import { DesktopUpdateHost } from '../features/updates/DesktopUpdateHost';
import { DesktopAppLockScreen, useDesktopAppLock } from '../features/security/DesktopAppLockScreen';
import {
  createPreviewRemoteClientsState,
  type RemoteClientsPublicState,
} from '../features/remote/remote-clients-types';
import { exampleFlows } from '../features/flows/examples';
import { usePreferences } from '../i18n/preferences';

import { ToastHost } from '../ui/toast';
import {
  createRoute,
  go,
  normalizeDesktopNavigationTarget,
  resolveDesktopSettingsPage,
  workspaceItems,
  type EntityKind,
} from './navigation';
import { AppDialogs, type AppDialogKind } from './AppDialogs';
import { DesktopContent } from './DesktopContent';
import { DesktopWindowControls } from './DesktopWindowControls';
import { createHostQuery, desktopBridge, invoke, refreshHostViews } from './host';
import { clearQueryCacheForHost, hydrateQueryCacheFromOfflineDocument, setQueryCacheHostScope } from './query-cache';
import { clearAllUnsentFormDrafts, unsentFormDraftStore } from '../shared/execution/unsent-form-draft-store';
import { buildRemoteHostAclSignature } from './remote-privilege-gates';
import { stabilizeQueryData } from './query-stabilizer';
import { EntityActionsProvider } from './EntityActionsContext';
import { RemoteContextProvider } from './remote-context';
import {
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  persistAvatarSeenAt,
  readPersistedAvatarSeenAt,
} from './shell-storage';
import { useSidebarResize } from './useSidebarResize';
import { handleRendererDeepLinkEvent } from './deep-link-intake';
import { buildPreviewGroupFixtures, handlePinnedDigitShortcut, resolvePinnedSwitcherTargets } from './pinned-switcher';
import { matchesAppShortcut, syncShortcutOverrides } from './shortcuts';
import { ActivityRail } from './ActivityRail';
import { resolveHostSwitcherTriggerId } from './HostSwitcher';
import { useActivityRailController } from './useActivityRailController';
import { useSidebarPeek } from './useSidebarPeek';
import { createSidebarMutations } from './sidebar-mutations';
import { computeEntityAttentionMap } from './waiting-keys';
import { useWorkspacePanels } from './workspace/useWorkspacePanels';
import './app.css';
import '../ui/motion/all.css';

const AppPreviewContent = lazy(() => import('./AppPreviewContent'), { export: 'AppPreviewContent' });

export function App() {
  const { t, language } = usePreferences();
  const { sidebarWidth, resizingSidebar, resetSidebarWidth, startSidebarResize, handleSidebarResizerKeyDown } =
    useSidebarResize();
  const parts = createRoute();
  const desktop = desktopBridge();
  const appLock = useDesktopAppLock();
  const isAppLocked = () => Boolean(desktop && (!appLock.initialized() || appLock.locked()));
  createEffect(
    () => (desktop && !isAppLocked() ? parts().join('/') : undefined),
    (route) => {
      if (route === undefined) return;
      void invoke('overlay.reportMainRoute', { route }).catch(() => {});
    },
  );
  const previewParams = new URLSearchParams(window.location.search);
  const previewRemoteMode = previewParams.get('previewRemoteHosts');
  const previewLightClient = previewParams.get('previewLightClient') === '1';
  const [showExamples, setExamples] = createSignal(!desktop && !previewLightClient);
  const examples = () => !desktop && showExamples();
  const liveRemoteClients = createHostQuery<RemoteClientsPublicState>(
    'remoteClients.getState',
    () => (desktop && !isAppLocked() ? {} : undefined),
    true,
  );
  const [previewRemoteState, setPreviewRemoteState] = createSignal<RemoteClientsPublicState>(
    createPreviewRemoteClientsState(
      previewRemoteMode === 'offline' ? 'offline' : previewRemoteMode === '1' ? 'multi' : 'empty',
    ),
  );
  const remoteClientsState = () => (desktop ? liveRemoteClients.data() : previewRemoteState());
  const activeHostId = () => remoteClientsState()?.activeHostId ?? 'local';
  const remoteHosts = () => remoteClientsState()?.hosts ?? [];
  const activeRemoteHost = () =>
    activeHostId() === 'local' ? undefined : remoteHosts().find((h) => h.hostId === activeHostId());
  const [syncedHostScope, setSyncedHostScope] = createSignal<string | undefined>(undefined);
  const hydratedOfflineHosts = new Set<string>();
  let knownRemoteHostIds = new Set<string>();
  const aclSignatureByHost = new Map<string, string>();
  createEffect(
    () => {
      const state = remoteClientsState();
      if (!state) return undefined;
      return {
        hostId: state.activeHostId ?? 'local',
        hostSignatures: state.hosts.map((h) => ({
          hostId: h.hostId,
          blocked: h.connectionState.kind !== 'online' && !h.effectiveAcl?.isOwner,
          aclSig: buildRemoteHostAclSignature(h.effectiveAcl),
        })),
        revokedHostId: state.lastRevokedHostId,
      };
    },
    (snapshot) => {
      if (!snapshot) return;
      const { hostId, hostSignatures, revokedHostId } = snapshot;
      setQueryCacheHostScope(hostId);
      setSyncedHostScope(hostId);
      const nextSet = new Set(hostSignatures.map((item) => item.hostId));
      const clearHostClientState = (targetHostId: string, forgetAclSig: boolean) => {
        clearQueryCacheForHost(targetHostId);
        unsentFormDraftStore.clearForHost(targetHostId);
        clearProjectAssetUrlCache(targetHostId);
        void clearProjectDraftsForHost(targetHostId);
        clearDesktopProjectFolderViewPrefsForHost(targetHostId);
        hydratedOfflineHosts.delete(targetHostId);
        if (forgetAclSig) aclSignatureByHost.delete(targetHostId);
      };
      for (const prevId of knownRemoteHostIds) {
        if (!nextSet.has(prevId)) clearHostClientState(prevId, true);
      }
      for (const { hostId: id, aclSig, blocked } of hostSignatures) {
        if (blocked) clearQueryCacheForHost(id);
        const prevSig = aclSignatureByHost.get(id);
        if (prevSig !== undefined && prevSig !== aclSig) clearHostClientState(id, false);
        aclSignatureByHost.set(id, aclSig);
      }
      if (revokedHostId && !nextSet.has(revokedHostId)) clearHostClientState(revokedHostId, true);
      knownRemoteHostIds = nextSet;
      if (
        desktop &&
        hostId !== 'local' &&
        !hydratedOfflineHosts.has(hostId) &&
        !hostSignatures.find((h) => h.hostId === hostId)?.blocked
      ) {
        hydratedOfflineHosts.add(hostId);
        void invoke<WorkspaceFrameDocument | null>('remoteClients.getOfflineCache', { hostId })
          .then((doc) => {
            if (doc && knownRemoteHostIds.has(hostId)) {
              hydrateQueryCacheFromOfflineDocument(hostId, doc);
            }
          })
          .catch(() => {
            hydratedOfflineHosts.delete(hostId);
          });
      }
    },
  );
  // Gate top-level host-scoped queries until the initial `remoteClients.getState` resolves
  // AND `queryCacheHostScope` has caught up to `activeHostId()` (or `getState` failed), so
  // cold-starting directly into a remote host never dispatches duplicate RPCs under `'local'`
  // or seeds remote payloads into the `'local'` SWR cache.
  const hostScopeReady = () =>
    Boolean(
      desktop &&
        !isAppLocked() &&
        (liveRemoteClients.error() !== undefined ||
          (liveRemoteClients.data() !== undefined && syncedHostScope() === activeHostId())),
    );
  const liveBots = createHostQuery<Bot[]>(
    'bots.list',
    () => (hostScopeReady() ? { includeArchived: true } : undefined),
    true,
  );
  const liveBotGroups = createHostQuery<BotGroup[]>('botGroups.list', () => (hostScopeReady() ? {} : undefined), true);
  const liveFlowGroups = createHostQuery<FlowGroup[]>(
    'flowGroups.list',
    () => (hostScopeReady() ? {} : undefined),
    true,
  );
  const liveGroupChats = createHostQuery<GroupChat[]>(
    'groupChats.list',
    () => (hostScopeReady() ? { includeArchived: true } : undefined),
    true,
  );
  const liveSidebarPrefs = createHostQuery<SidebarPreferences>(
    'sidebarPrefs.get',
    () => (hostScopeReady() ? {} : undefined),
    true,
  );
  const liveFlows = createHostQuery<Flow[]>(
    'flows.list',
    () => (hostScopeReady() ? { includeArchived: true } : undefined),
    true,
  );
  const liveProjects = createHostQuery<ProjectListResponse>(
    'projects.list',
    () => (hostScopeReady() ? { includeArchived: true } : undefined),
    true,
  );
  const liveAttention = createHostQuery<AttentionItem[]>(
    'attention.list',
    () => (hostScopeReady() ? {} : undefined),
    true,
  );
  const liveInbox = createHostQuery<UnifiedInboxSnapshot>(
    'inbox.snapshot',
    () => (hostScopeReady() ? { includeResolved: false } : undefined),
    true,
  );
  const liveRuns = createHostQuery<Run[]>(
    'runs.list',
    () => (hostScopeReady() ? { limit: 60, projection: 'summary' } : undefined),
    true,
    // Exclude high-frequency `runs:delta` so streaming never triggers full `runs.list` refetches.
    { scopes: ['runs', 'runs:step', 'run_events', 'run_attempts'] },
  );
  const canCreateInActiveHost = () => {
    const remote = activeRemoteHost();
    if (!remote) return true;
    return Boolean(remote.effectiveAcl?.isOwner);
  };
  const canManageFlowGroupsInActiveHost = () => {
    const remote = activeRemoteHost();
    if (!remote) return true;
    return Boolean(remote.effectiveAcl?.isOwner) && Boolean(remote.capabilities?.includes('flow-groups-v1'));
  };
  const [connectModal, setConnectModal] = createSignal<{
    open: boolean;
    initialUri?: string;
    defaultStartup?: boolean;
  }>({
    open: false,
  });
  const diagnosticsState = createHostQuery<DiagnosticsState>(
    'diagnostics.getState',
    () => (desktop && !isAppLocked() ? {} : undefined),
    false,
  );
  const platformCaps = createHostQuery<{
    primaryWindow?: boolean;
    windowChrome?: 'traffic_lights' | 'window_controls';
  }>('desktop.platformCapabilities', () => (desktop ? {} : undefined), false);
  const showWindowControls = () => desktop && platformCaps.data()?.windowChrome === 'window_controls';
  const desktopSettings = createHostQuery<{
    sidebarPins?: Array<{ kind: 'bot' | 'flow'; id: string }>;
    shortcuts?: Record<string, string | null>;
  }>('settings.get', () => (desktop && !isAppLocked() ? {} : undefined), true);
  createEffect(
    () => desktopSettings.data()?.shortcuts,
    (next) => {
      if (next) syncShortcutOverrides(next);
    },
  );
  const [renamingGroup, setRenamingGroup] = createSignal<BotGroup>();
  const [renamingFlowGroup, setRenamingFlowGroup] = createSignal<FlowGroup>();
  const [creatingFlowGroup, setCreatingFlowGroup] = createSignal(false);
  const pinnedKeys = createMemo(() => {
    const prefs = liveSidebarPrefs.data();
    if (desktop && prefs) {
      return new Set(prefs.pins.map((p) => `${p.kind}:${p.id}`));
    }
    return new Set((desktopSettings.data()?.sidebarPins ?? []).map((p) => `${p.kind}:${p.id}`));
  });

  const {
    toggleSidebarPin,
    setSidebarSortMode,
    reorderSidebarItems,
    reorderSidebarPins,
    assignSidebarGroup,
    reorderBotGroups,
    deleteBotGroup,
    assignFlowGroup,
    reorderFlowGroups,
    deleteFlowGroup,
  } = createSidebarMutations({
    desktop: Boolean(desktop),
    refreshSidebarPrefs: liveSidebarPrefs.refresh,
    refreshBotGroups: liveBotGroups.refresh,
    refreshFlowGroups: liveFlowGroups.refresh,
  });
  const [crashBannerDismissed, setCrashBannerDismissed] = createSignal(false);
  const showCrashBanner = () =>
    Boolean(desktop) &&
    !crashBannerDismissed() &&
    diagnosticsState.data()?.lastExitReport?.kind === 'abnormal-crash-or-hang';
  const unlisten = desktop?.subscribe((event) => {
    handleRendererDeepLinkEvent(event);
    const target = 'navigate' in event ? event.navigate : undefined;
    if (typeof target === 'string') {
      const safeTarget = normalizeDesktopNavigationTarget(target);
      if (safeTarget) go(safeTarget);
    }
    if ('pairUri' in event && typeof event.pairUri === 'string' && event.pairUri.startsWith('tidehand://pair')) {
      setConnectModal({ open: true, initialUri: event.pairUri, defaultStartup: false });
    }
    if ('hostContextChanged' in event && event.hostContextChanged) {
      refreshHostViews();
    }
  });
  onCleanup(() => unlisten?.());

  async function selectActiveHost(hostId: string | 'local') {
    stopSpeechTts();
    clearAllUnsentFormDrafts();
    if (hostId !== 'local') void closeBrowserDock();
    if (!desktop) {
      setPreviewRemoteState((prev) => ({ ...prev, activeHostId: hostId }));
      return;
    }
    try {
      await invoke('remoteClients.selectHost', { hostId });
      setQueryCacheHostScope(hostId);
      refreshHostViews();
      if (page() === 'bots' || page() === 'flows' || page() === 'projects') go('');
    } catch {
      // Keep current selection on failure.
    }
  }
  const [dialog, setDialog] = createSignal<AppDialogKind>();
  const panels = useWorkspacePanels();
  const browserDockOpen = useBrowserDockOpen();
  const [narrowForBrowserDock, setNarrowForBrowserDock] = createSignal(
    typeof window !== 'undefined' ? window.innerWidth < 1280 : false,
  );
  if (typeof window !== 'undefined') {
    const onWinResize = () => setNarrowForBrowserDock(window.innerWidth < 1280);
    window.addEventListener('resize', onWinResize);
    onCleanup(() => window.removeEventListener('resize', onWinResize));
  }
  let workspaceDockSplitEl: HTMLDivElement | undefined;
  const panel = {
    get open() {
      return panels.inspectorOpen();
    },
    get overlay() {
      return !panels.wide() || (browserDockOpen() && activeHostId() === 'local' && narrowForBrowserDock());
    },
    get width() {
      return panels.inspectorWidth();
    },
    setWidth: panels.setInspectorWidth,
    toggle: panels.toggleInspector,
  };
  const [kind, setKind] = createSignal<EntityKind>(
    parts()[0] === 'flows' ? 'flows' : parts()[0] === 'projects' ? 'projects' : 'bots',
  );
  const [searchInitialQuery, setSearchInitialQuery] = createSignal<string | undefined>(undefined);
  const [fromPicker, setFromPicker] = createSignal(false);
  const openSearch = (initialQuery?: string) => {
    setSearchInitialQuery(initialQuery);
    setDialog('search');
  };
  const closeDialog = () => {
    setDialog(undefined);
    setSearchInitialQuery(undefined);
    setFromPicker(false);
  };
  const openNew = () => {
    setFromPicker(true);
    setDialog('new');
  };
  const bots = () => (examples() ? exampleBots : []);
  const flows = () => (examples() ? exampleFlows : []);
  const schedules = () => (examples() ? exampleSchedules : []);
  const runs = () => (examples() ? exampleRuns : []);
  const page = () => parts()[0] ?? 'home';
  const sessionsHub = useDesktopSessionsHub({ hostScopeReady, page, parts, activeRemoteHost, activeHostId });
  const bot = () =>
    page() === 'home' ? bots()[0] : page() === 'bots' ? bots().find((item) => item.id === parts()[1]) : undefined;
  const flow = () => (page() === 'flows' ? flows().find((item) => item.id === parts()[1]) : undefined);
  const schedule = () => schedules().find((item) => item.id === parts()[1]);
  const run = () => runs().find((item) => item.id === parts()[1]);
  const setting = () => resolveDesktopSettingsPage(parts());
  const shield = () =>
    activeRemoteHost() &&
    activeRemoteHost()?.connectionState.kind !== 'online' &&
    !activeRemoteHost()?.effectiveAcl?.isOwner;
  function buildNavigationBots() {
    return desktop
      ? (liveBots.data() ?? [])
          .filter((item) => !item.archived)
          .map((item) => ({
            id: item.id,
            name: item.name,
            title: shield() ? '' : item.lastMessagePreview || '',
            lastMessagePreview: shield() ? undefined : item.lastMessagePreview,
            lastActivityAt: item.lastActivityAt ?? item.updatedAt,
            unreadCount: item.unreadCount ?? 0,
            avatarColor: item.avatarColor,
            avatar: item.avatar,
            groupId: item.groupId,
            updatedAt: item.lastActivityAt ?? item.updatedAt,
          }))
      : bots().map((item) => ({
          id: item.id,
          name: t(item.name),
          title: t(item.reply),
          lastMessagePreview: t(item.reply),
          groupId:
            previewParams.get('previewGroups') === '1'
              ? item.id === 'harbor' || item.id === 'atlas'
                ? 'grp-preview-work'
                : undefined
              : undefined,
        }));
  }
  const navigationBots = createMemo((prev?: ReturnType<typeof buildNavigationBots>) =>
    stabilizeQueryData(prev, buildNavigationBots()),
  );
  const previewGroups = createMemo(() =>
    buildPreviewGroupFixtures(!desktop && previewParams.get('previewGroups') === '1', t),
  );
  const activeBotGroups = () => (desktop ? (liveBotGroups.data() ?? []) : previewGroups().botGroups);
  const activeFlowGroups = () => (desktop ? (liveFlowGroups.data() ?? []) : []);
  const activeGroupChats = () => (shield() ? [] : desktop ? (liveGroupChats.data() ?? []) : previewGroups().groupChats);
  const navigationFlows = createMemo(() =>
    desktop
      ? (liveFlows.data() ?? []).filter((item) => !item.archived)
      : flows().map((item) => ({ id: item.id, name: t(item.name), goal: t(item.goal), lastRun: item.lastRun })),
  );
  function buildFlowSummaries() {
    const latestRuns = new Map<string, Run>();
    for (const item of liveRuns.data() ?? []) {
      const { kind: executor, id } = item.request.executor;
      if (executor === 'flow' && (latestRuns.get(id)?.createdAt ?? -1) < item.createdAt) latestRuns.set(id, item);
    }
    return navigationFlows().map((item) => {
      const latest = latestRuns.get(item.id);
      const example = 'lastRun' in item ? runs().find((run) => run.id === item.lastRun) : undefined;
      const hostLatestStatus = 'latestRunStatus' in item ? item.latestRunStatus : undefined;
      const hostLatestAt = 'latestRunAt' in item ? item.latestRunAt : undefined;
      const latestRunStatus = latest?.status ?? hostLatestStatus;
      const latestRunAt = latest ? (latest.endedAt ?? latest.createdAt) : hostLatestAt;
      const activeStepProgress =
        'activeStepProgress' in item && item.activeStepProgress ? item.activeStepProgress : undefined;
      const title = latestRunStatus
        ? statusLabel(latestRunStatus, language())
        : example
          ? t(`desktop.base.${example.status}`)
          : t('desktop.base.noRecentRun');
      return {
        id: item.id,
        name: item.name,
        title,
        ...(latestRunStatus ? { latestRunStatus } : {}),
        ...(typeof latestRunAt === 'number' ? { latestRunAt } : {}),
        ...(activeStepProgress ? { activeStepProgress } : {}),
        ...('avatar' in item && item.avatar ? { avatar: item.avatar } : {}),
        ...('groupId' in item && item.groupId ? { groupId: item.groupId } : {}),
        ...('updatedAt' in item && typeof item.updatedAt === 'number' ? { updatedAt: item.updatedAt } : {}),
        ...('paused' in item && item.paused ? { paused: true } : {}),
        ...('allowShell' in item && item.allowShell ? { allowShell: true } : {}),
        ...('allowWebSearch' in item && item.allowWebSearch ? { allowWebSearch: true } : {}),
        ...('executionMode' in item && item.executionMode ? { executionMode: item.executionMode } : {}),
        ...('edges' in item && item.edges ? { edges: item.edges } : {}),
      };
    });
  }
  const flowSummaries = createMemo((prev?: ReturnType<typeof buildFlowSummaries>) =>
    stabilizeQueryData(prev, buildFlowSummaries()),
  );
  const selectedBot = () => (page() === 'home' ? navigationBots()[0]?.id : page() === 'bots' ? parts()[1] : undefined);
  const selectedGroupChat = () => (page() === 'groups' ? parts()[1] : undefined);
  const selectedFlow = () => (page() === 'flows' ? parts()[1] : undefined);
  const selectedProject = () => (page() === 'projects' ? parts()[1] : undefined);
  const allProjects = () => (desktop ? (liveProjects.data()?.projects ?? []) : []);
  const activeProjects = createMemo(() => allProjects().filter((p) => !p.archived));
  const attentionCount = () => {
    if (!desktop) return runs().filter((item) => item.status === 'waiting').length;
    const inboxData = liveInbox.data();
    if (inboxData) return inboxData.counts.actionable;
    return liveAttention.data()?.filter(isPending).length ?? 0;
  };
  const inboxUnreadCount = () => (desktop ? (liveInbox.data()?.counts.unread ?? 0) : 0);
  const attentionMap = createMemo(() =>
    computeEntityAttentionMap({
      desktop: Boolean(desktop),
      inbox: liveInbox.data(),
      attentions: liveAttention.data() ?? [],
      runs: liveRuns.data() ?? [],
      isPendingAttention: isPending,
    }),
  );
  const waitingKeys = createMemo<ReadonlySet<string>>(() => new Set(attentionMap().keys()));
  const activeToolByEntity = createMemo<ReadonlyMap<string, string>>(() => {
    const map = new Map<string, string>();
    for (const run of liveRuns.data() ?? []) {
      if (run.status !== 'running') continue;
      const runningStep = (run.steps ?? []).find((s) => s.status === 'running');
      if (!runningStep?.name) continue;
      const key =
        run.request.trigger === 'group_message' && typeof run.request.target.groupChatId === 'string'
          ? `group:${run.request.target.groupChatId}`
          : `${run.request.executor.kind}:${run.request.executor.id}`;
      if (!map.has(key)) map.set(key, runningStep.name);
    }
    return map;
  });
  const [seenAtByKey, setSeenAtByKey] = createSignal<ReadonlyMap<string, number>>(readPersistedAvatarSeenAt());
  const selectedEntityKey = createMemo(() =>
    selectedBot()
      ? `bot:${selectedBot()}`
      : selectedGroupChat()
        ? `group:${selectedGroupChat()}`
        : selectedFlow()
          ? `flow:${selectedFlow()}`
          : undefined,
  );
  // Advance the viewed watermark for the currently open BOT / Flow / Group Chat whenever the user
  // selects it or a run finishes while it is open, so the green "done" dot never reappears after
  // switching away or reloading until a genuinely new run finishes.
  createEffect(
    () => ({
      key: selectedEntityKey(),
      runs: liveRuns.data() ?? [],
    }),
    ({ key, runs }) => {
      if (!key) return;
      let latestEnded = 0;
      for (const run of runs) {
        const runKey =
          run.request.trigger === 'group_message' && typeof run.request.target.groupChatId === 'string'
            ? `group:${run.request.target.groupChatId}`
            : `${run.request.executor.kind}:${run.request.executor.id}`;
        if (runKey !== key) continue;
        const ts = run.endedAt ?? run.createdAt ?? 0;
        if (ts > latestEnded) latestEnded = ts;
      }
      const watermark = Math.max(Date.now(), latestEnded);
      setSeenAtByKey((prev) => {
        if ((prev.get(key) ?? 0) >= watermark) return prev;
        const next = new Map(prev);
        next.set(key, watermark);
        persistAvatarSeenAt(next);
        return next;
      });
    },
  );
  const entityStates = createMemo<ReadonlyMap<string, AvatarLiveState>>(() => {
    if (!desktop) {
      const previewMap = new Map<string, AvatarLiveState>();
      for (const item of runs()) {
        const key = `flow:${item.flowId}`;
        if (item.status === 'waiting') previewMap.set(key, 'waiting');
        else if (item.status === 'completed' && !previewMap.has(key)) previewMap.set(key, 'done');
      }
      if (previewParams.get('previewStates') === '1') {
        previewMap.set('bot:harbor', 'working');
        previewMap.set('bot:atlas', 'thinking');
        previewMap.set('bot:quill', 'waiting');
        previewMap.set('flow:weekly', 'working');
        previewMap.set('flow:review', 'waiting');
      }
      return previewMap;
    }
    const selectedKey = selectedEntityKey();
    const remoteEntry =
      activeHostId() === 'local' ? undefined : remoteHosts().find((entry) => entry.hostId === activeHostId());
    return computeEntityAvatarStates({
      runs: liveRuns.data() ?? [],
      waitingKeys: waitingKeys(),
      attentionMap: attentionMap(),
      readonlyDelegatedRunIds: collectReadonlyDelegatedRunIds(liveAttention.data() ?? [], isPending),
      bots: liveBots.data() ?? [],
      flows: liveFlows.data() ?? [],
      groupChats: activeGroupChats(),
      selectedKey,
      seenAtByKey: seenAtByKey(),
      hostOnline: remoteEntry ? remoteEntry.connectionState.kind === 'online' : true,
    });
  });
  const recognized = () =>
    page() === 'home' ||
    page() === 'sessions' ||
    page() === 'groups' ||
    page() === 'settings' ||
    workspaceItems.some((item) => item.key === page());
  let lastBot: string | undefined;
  let lastSessionsRoute: string | undefined;
  let lastNonInboxRoute = '';
  let lastEntityRoute = '';
  let lastFlow: string | undefined;
  let lastProject: string | undefined;

  function closeMobileNav() {
    if (!panels.navigationOpen()) return;
    panels.closeOverlay();
  }

  // Passive real-interaction pulse for Layer C `app_active` (throttled to 5m
  // per window; Main enforces the authoritative 30m + midnight rollover gate).
  if (desktop && typeof window !== 'undefined') {
    let lastInteractionPulseAt = 0;
    const INTERACTION_DEBOUNCE_MS = 5 * 60 * 1000;
    const onUserInteraction = () => {
      const nowMs = Date.now();
      if (nowMs - lastInteractionPulseAt < INTERACTION_DEBOUNCE_MS) return;
      lastInteractionPulseAt = nowMs;
      void invoke('telemetry.recordRendererEvent', { kind: 'interaction' }).catch(() => {});
    };
    window.addEventListener('pointerdown', onUserInteraction, { passive: true });
    window.addEventListener('keydown', onUserInteraction, { passive: true });
    const syncVisibilityAttr = () => {
      document.documentElement.dataset.appHidden = document.hidden ? 'true' : 'false';
    };
    syncVisibilityAttr();
    document.addEventListener('visibilitychange', syncVisibilityAttr);
    onCleanup(() => {
      window.removeEventListener('pointerdown', onUserInteraction);
      window.removeEventListener('keydown', onUserInteraction);
      document.removeEventListener('visibilitychange', syncVisibilityAttr);
    });
  }

  createEffect(
    () => page(),
    (currentPage) => {
      if (!desktop) return;
      if (currentPage === 'library') {
        void invoke('telemetry.recordRendererEvent', { kind: 'feature', feature: 'library' }).catch(() => {});
      }
    },
  );

  const [introOpen, setIntroOpen] = createSignal(shouldIntroduce());
  const hasAnyActiveLocalEntity = createMemo(
    () =>
      activeHostId() === 'local' &&
      Boolean(
        liveBots.data()?.some((b) => !b.archived) ||
          liveGroupChats.data()?.some((g) => !g.archived) ||
          liveFlows.data()?.some((f) => !f.archived),
      ),
  );
  createEffect(
    () => hasAnyActiveLocalEntity(),
    (hasEntity) => {
      if (hasEntity && introOpen()) {
        finishIntro();
        setIntroOpen(false);
      }
    },
  );
  const firstVisitPending = createMemo(() => {
    if (!desktop || page() !== 'home' || !introOpen() || activeHostId() !== 'local') return false;
    const caps = platformCaps.data();
    if (caps && (caps.windowChrome !== 'traffic_lights' || !caps.primaryWindow)) return false;
    if (remoteHosts().length > 0 || hasAnyActiveLocalEntity()) return false;
    return Boolean(
      (!caps && !platformCaps.error()) ||
        (!liveRemoteClients.data() && !liveRemoteClients.error()) ||
        (!liveBots.data() && !liveBots.error()) ||
        (!liveGroupChats.data() && !liveGroupChats.error()) ||
        (!liveFlows.data() && !liveFlows.error()),
    );
  });
  const firstVisit = createMemo(() =>
    Boolean(
      desktop &&
        page() === 'home' &&
        introOpen() &&
        platformCaps.data()?.windowChrome === 'traffic_lights' &&
        platformCaps.data()?.primaryWindow &&
        activeHostId() === 'local' &&
        liveRemoteClients.data() &&
        remoteHosts().length === 0 &&
        liveBots.data()?.every((b) => b.archived) &&
        liveGroupChats.data()?.every((g) => g.archived) &&
        liveFlows.data()?.every((f) => f.archived),
    ),
  );
  const rail = useActivityRailController({
    page,
    parts,
    firstVisit,
    firstVisitPending,
    compact: panels.compact,
    navigationOpen: panels.navigationOpen,
    dockedSidebarOpen: panels.sidebarOpen,
    setDockedSidebarCollapsed: panels.setSidebarCollapsed,
    toggleDockedSidebar: panels.toggleSidebar,
    toggleCompactNavigation: panels.toggleNavigation,
    closeCompactNavigation: closeMobileNav,
    onFinishFirstVisit: () => {
      finishIntro();
      setIntroOpen(false);
    },
    getLastEntityRoute: () => lastEntityRoute,
    getLastNonInboxRoute: () => lastNonInboxRoute,
    getLastSessionsRoute: () => lastSessionsRoute,
    getLastBot: () => lastBot,
    getLastFlow: () => lastFlow,
    getLastProject: () => lastProject,
    navigationBots,
    navigationFlows,
    activeProjects,
    setKind,
  });
  const sidebarOpen = rail.listOpen;
  const sidebarPeek = useSidebarPeek(
    () => !panels.compact() && !rail.railHidden() && rail.listSupported() && !sidebarOpen(),
  );

  const inboxBadge = createMemo(() =>
    resolveInboxNavBadge({ actionable: attentionCount(), unread: inboxUnreadCount() }),
  );
  const inboxAriaLabel = createMemo(() => {
    const b = inboxBadge();
    if (b.count) return t('inbox.badge.aria', { count: b.count });
    if (b.dot) return t('inbox.badge.unreadAria', { count: b.unread });
    return t('inbox.badge.emptyAria');
  });
  const botsHasSignal = createMemo(
    () =>
      navigationBots().some((item) => ('unreadCount' in item ? (item.unreadCount ?? 0) : 0) > 0) ||
      activeGroupChats().some((g) => !g.archived && (g.unreadCount ?? 0) > 0) ||
      Array.from(waitingKeys()).some((key) => key.startsWith('bot:') || key.startsWith('group:')),
  );

  function handleKeys(event: KeyboardEvent) {
    if (isAppLocked()) return;
    if (document.body.dataset.shortcutRecording === 'true') return;
    const modalOpen = Boolean(document.querySelector('dialog[open]'));
    if (!modalOpen && matchesAppShortcut(event, 'search')) {
      event.preventDefault();
      const inlineSearch = document.getElementById('workspace-search') as HTMLInputElement | null;
      const inlineQuery = inlineSearch?.value.trim() || undefined;
      openSearch(inlineQuery);
      return;
    }
    if (
      !modalOpen &&
      handlePinnedDigitShortcut(
        event,
        resolvePinnedSwitcherTargets({
          kind: kind(),
          pinOrder: liveSidebarPrefs.data()?.pins,
          pinnedKeys: pinnedKeys(),
          botIds: navigationBots(),
          groupChatIds: activeGroupChats().filter((g) => !g.archived),
          flowIds: flowSummaries(),
          projectIds: activeProjects(),
        }),
        go,
      )
    ) {
      return;
    }
    if (!modalOpen && matchesAppShortcut(event, 'openInbox')) {
      event.preventDefault();
      rail.toggleInboxPage();
      return;
    }
    if (!modalOpen && matchesAppShortcut(event, 'openSettings')) {
      event.preventDefault();
      go('settings/overview');
      return;
    }
    if (!modalOpen && matchesAppShortcut(event, 'toggleSidebar')) {
      event.preventDefault();
      rail.toggleList();
      return;
    }
    if (!modalOpen && matchesAppShortcut(event, 'toggleInspector')) {
      const route = page();
      if (route === 'home' || route === 'sessions' || route === 'bots' || route === 'groups' || route === 'flows') {
        event.preventDefault();
        panels.toggleInspector();
        return;
      }
    }
    if (!modalOpen && canCreateInActiveHost() && matchesAppShortcut(event, 'newItem')) {
      event.preventDefault();
      openNew();
      return;
    }
    if (!modalOpen && matchesAppShortcut(event, 'switchHost')) {
      const hosts = remoteHosts();
      if (hosts.length > 0) {
        event.preventDefault();
        const triggerId = resolveHostSwitcherTriggerId({
          railHidden: rail.railHidden(),
        });
        const trigger = triggerId ? document.getElementById(triggerId) : null;
        if (trigger) {
          trigger.click();
        } else {
          const order: Array<string | 'local'> = ['local', ...hosts.map((h) => h.hostId)];
          const idx = order.indexOf(activeHostId());
          const next = order[(idx + 1) % order.length];
          void selectActiveHost(next);
        }
      }
      return;
    }
    if (event.key === 'Escape' && panels.navigationOpen() && !document.querySelector('dialog[open], :popover-open')) {
      event.preventDefault();
      closeMobileNav();
    }
  }
  window.addEventListener('keydown', handleKeys);
  onCleanup(() => window.removeEventListener('keydown', handleKeys));

  // Immediately silence active Read Aloud playback whenever Desktop App Lock engages.
  createEffect(
    () => isAppLocked(),
    (locked) => {
      if (locked) {
        stopSpeechTts();
      }
    },
  );

  createEffect(
    () => parts(),
    (_, previous) => {
      const { skipOverlayClose } = rail.onRouteChanged();
      if (!skipOverlayClose) panels.closeOverlay();
      closeDialog();
      if (page() === 'sessions') setKind('sessions');
      if (page() === 'projects') setKind('projects');
      if (page() === 'flows') setKind('flows');
      if (page() === 'bots' || page() === 'groups' || page() === 'home') setKind('bots');
      const botId = selectedBot();
      const flowId = selectedFlow();
      const projectId = selectedProject();
      const routeStr = parts().join('/');
      if (page() === 'sessions') {
        lastSessionsRoute = parts().length > 1 ? routeStr : undefined;
      }
      if (page() !== 'inbox') {
        lastNonInboxRoute = routeStr;
      }
      if (
        page() === 'sessions' ||
        page() === 'home' ||
        page() === 'bots' ||
        page() === 'groups' ||
        page() === 'flows' ||
        page() === 'projects'
      ) {
        lastEntityRoute = routeStr;
      }
      if (navigationBots().some((item) => item.id === botId)) lastBot = botId;
      if (navigationFlows().some((item) => item.id === flowId)) lastFlow = flowId;
      if (projectId && activeProjects().some((item) => item.id === projectId)) lastProject = projectId;
      if (previous) {
        const content = document.getElementById('main-content');
        if (content?.classList.contains('page-scroll')) content.scrollTo(0, 0);
        content?.focus({ preventScroll: true });
      }
    },
  );

  const sidebarToggleLabel = () =>
    panels.compact()
      ? t(panels.navigationOpen() ? 'desktop.base.closeNav' : 'desktop.base.openNav')
      : t(sidebarOpen() ? 'desktop.base.collapseSidebar' : 'desktop.base.expandSidebar');

  return (
    <Show
      when={!isAppLocked()}
      fallback={
        <Show
          when={appLock.initialized() && appLock.state()}
          fallback={<div class="app-lock-screen" aria-busy="true" data-testid="desktop-app-lock-initializing" />}
        >
          {(lockState) => (
            <DesktopAppLockScreen
              state={lockState()}
              showWindowControls={Boolean(showWindowControls())}
              onUnlocked={appLock.applyState}
            />
          )}
        </Show>
      }
    >
      <RemoteContextProvider
        activeHost={activeRemoteHost}
        canManage={canCreateInActiveHost}
        onSwitchToLocal={() => selectActiveHost('local')}
      >
        <EntityActionsProvider
          desktop={Boolean(desktop)}
          canManage={canCreateInActiveHost}
          canManageFlowGroups={canManageFlowGroupsInActiveHost}
          pinnedKeys={pinnedKeys}
          waitingKeys={waitingKeys}
          botGroups={activeBotGroups}
          flowGroups={activeFlowGroups}
          bots={() => liveBots.data() ?? []}
          flows={() => liveFlows.data() ?? []}
          groupChats={() => liveGroupChats.data() ?? []}
          onTogglePin={toggleSidebarPin}
          onAssignBotGroup={assignSidebarGroup}
          onAssignFlowGroup={assignFlowGroup}
          onCreateGroup={(entityKind) => {
            if (entityKind === 'flow') setCreatingFlowGroup(true);
            else setDialog('newGroup');
          }}
        >
          <div
            class={[
              'app-shell',
              {
                'mobile-nav-open': panels.navigationOpen(),
                'sidebar-collapsed': !panels.compact() && !sidebarOpen(),
                'rail-hidden': rail.railHidden(),
                'is-zen-mode': rail.zenModeActive(),
                'is-sidebar-peeking': sidebarPeek.peeking(),
                'is-sidebar-peek-exiting': sidebarPeek.exiting(),
                'is-resizing-sidebar': resizingSidebar(),
                'is-desktop': Boolean(desktop),
                'has-window-controls': Boolean(showWindowControls()),
              },
            ]}
            style={sidebarWidth() !== null ? { '--sidebar-width': `${sidebarWidth()}px` } : undefined}
          >
            {/* Ordered first in DOM so interactive controls after it reliably carve no-drag holes in Electron */}
            <Show when={desktop}>
              <div class="window-drag-strip" aria-hidden="true" />
            </Show>
            <Show when={panels.navigationOpen()}>
              <button
                type="button"
                class="nav-scrim"
                tabindex={-1}
                aria-label={t('desktop.base.closeNav')}
                onClick={closeMobileNav}
              />
            </Show>
            <ActivityRail
              page={page()}
              activeKind={kind()}
              desktop={Boolean(desktop)}
              examples={examples()}
              activeHostId={activeHostId()}
              remoteHosts={remoteHosts()}
              inboxBadge={inboxBadge()}
              inboxAriaLabel={inboxAriaLabel()}
              sessionsHasSignal={botsHasSignal()}
              botsHasSignal={botsHasSignal()}
              visibleDomains={rail.visibleDomains()}
              listOpen={sidebarOpen()}
              listSupported={rail.listSupported()}
              sidebarToggleLabel={sidebarToggleLabel()}
              onSelectHost={(hostId) => void selectActiveHost(hostId)}
              onConnectRemoteHost={() => setConnectModal({ open: true, defaultStartup: false })}
              onSelectEntityDomain={rail.selectEntityDomain}
              onToggleInbox={rail.toggleInboxPage}
              onReorderDomain={rail.reorderDomain}
              onMoveDomainToOverflow={rail.moveDomainToOverflow}
              onMoveDomainToVisible={rail.moveDomainToVisible}
              onResetRailLayout={rail.resetLayout}
              onToggleList={rail.toggleList}
              onNewWindow={
                desktop
                  ? () => void invoke('window.openNew', { route: location.hash.replace(/^#\/?/, '') || undefined })
                  : undefined
              }
              onToggleExamples={() => {
                setExamples(!examples());
                closeMobileNav();
              }}
              onNavigate={() => {
                sidebarPeek.closeNow();
                closeMobileNav();
              }}
            />
            <Show when={!panels.compact() && !rail.railHidden() && rail.listSupported() && !sidebarOpen()}>
              <div class="sidebar-peek-edge" {...sidebarPeek.edgeProps} />
            </Show>
            <WorkspaceContextList
              page={page()}
              kind={kind()}
              desktop={Boolean(desktop)}
              sessionsHub={sessionsHub}
              selectedBot={selectedBot()}
              selectedGroupChat={selectedGroupChat()}
              selectedFlow={selectedFlow()}
              selectedProject={selectedProject()}
              projects={allProjects()}
              pinnedKeys={pinnedKeys()}
              waitingKeys={waitingKeys()}
              attentionMap={attentionMap()}
              activeToolByEntity={activeToolByEntity()}
              entityStates={entityStates()}
              pinOrder={liveSidebarPrefs.data()?.pins}
              itemOrder={liveSidebarPrefs.data()?.itemOrder}
              sortMode={liveSidebarPrefs.data()?.sortMode}
              bots={navigationBots()}
              rawBots={liveBots.data() ?? []}
              groupChats={activeGroupChats()}
              botGroups={activeBotGroups()}
              flowGroups={activeFlowGroups()}
              flows={flowSummaries()}
              archivedRosterCount={
                desktop
                  ? (liveBots.data() ?? []).filter((b) => b.archived).length +
                    (liveGroupChats.data() ?? []).filter((g) => g.archived).length
                  : 0
              }
              archivedFlowsCount={desktop ? (liveFlows.data() ?? []).filter((f) => f.archived).length : 0}
              activeHostId={activeHostId()}
              remoteHosts={remoteHosts()}
              canCreate={canCreateInActiveHost()}
              canManageFlowGroups={canManageFlowGroupsInActiveHost()}
              onTogglePin={toggleSidebarPin}
              onSetSortMode={setSidebarSortMode}
              onReorderItems={reorderSidebarItems}
              onReorderPins={reorderSidebarPins}
              onAssignGroup={assignSidebarGroup}
              onReorderGroups={reorderBotGroups}
              onCreateGroup={() => setDialog('newGroup')}
              onRenameGroup={(grp) => setRenamingGroup(grp)}
              onDeleteGroup={deleteBotGroup}
              onAssignFlowGroup={assignFlowGroup}
              onReorderFlowGroups={reorderFlowGroups}
              onCreateFlowGroup={() => setCreatingFlowGroup(true)}
              onRenameFlowGroup={(grp) => setRenamingFlowGroup(grp)}
              onDeleteFlowGroup={deleteFlowGroup}
              onSearch={openSearch}
              onNew={openNew}
              onNavigate={() => {
                sidebarPeek.closeNow();
                closeMobileNav();
              }}
              {...sidebarPeek.sidebarProps}
            />
            <div
              class="sidebar-resizer"
              role="separator"
              aria-orientation="vertical"
              aria-label={t('desktop.nav.resizeSidebarDoubleClickTo')}
              aria-valuemin={SIDEBAR_MIN_WIDTH}
              aria-valuemax={SIDEBAR_MAX_WIDTH}
              aria-valuenow={sidebarWidth() ?? SIDEBAR_DEFAULT_WIDTH}
              title={t('desktop.nav.dragToResizeSidebarDouble')}
              tabindex={0}
              onPointerDown={startSidebarResize}
              onDblClick={resetSidebarWidth}
              onKeyDown={handleSidebarResizerKeyDown}
            />
            <div class="workspace-content" inert={panels.navigationOpen()}>
              <SpeechTtsBar
                rightOffset={
                  panels.wide() &&
                  panels.inspectorOpen() &&
                  (page() === 'flows' || page() === 'bots' || page() === 'groups')
                    ? panels.inspectorWidth()
                    : 0
                }
              />
              <Show when={showCrashBanner()}>
                <CrashRecoveryBanner dismiss={() => setCrashBannerDismissed(true)} />
              </Show>
              <Show
                when={!desktop}
                fallback={
                  <div ref={workspaceDockSplitEl} class="workspace-dock-split">
                    <div class="workspace-dock-main">
                      <Show
                        when={sessionsHub.preview()}
                        fallback={
                          <DesktopContent
                            firstVisit={firstVisit()}
                            firstVisitPending={firstVisitPending()}
                            onFinishIntro={() => setIntroOpen(false)}
                            page={page()}
                            parts={parts()}
                            bots={liveBots.data() ?? []}
                            groupChats={liveGroupChats.data() ?? []}
                            botGroups={liveBotGroups.data() ?? []}
                            flows={liveFlows.data() ?? []}
                            projects={allProjects()}
                            projectsQuery={liveProjects}
                            loadingBots={liveBots.loading()}
                            loadingFlows={liveFlows.loading()}
                            botsError={liveBots.error()}
                            flowsError={liveFlows.error()}
                            refreshBots={liveBots.refresh}
                            refreshFlows={liveFlows.refresh}
                            panel={panel}
                            isGlobalSidebarCollapsed={!sidebarOpen()}
                            setGlobalSidebarCollapsed={rail.setListCollapsed}
                            onCollapseGlobalSidebar={rail.collapseList}
                            onZenModeChange={rail.setZenModeActive}
                            onNew={setDialog}
                            onConnectRemoteHost={() => setConnectModal({ open: true, defaultStartup: true })}
                            onCloseInbox={() => go(lastNonInboxRoute)}
                            remoteActive={Boolean(activeRemoteHost())}
                            canManage={canCreateInActiveHost()}
                            setting={setting()}
                          />
                        }
                      >
                        {(data) => <CachedSessionStage data={data()} onClose={sessionsHub.closePreview} />}
                      </Show>
                    </div>
                    <BrowserDockPane activeHostId={activeHostId()} containerRef={() => workspaceDockSplitEl} />
                  </div>
                }
              >
                <SolidLoading>
                  <AppPreviewContent
                    page={page()}
                    parts={parts()}
                    recognized={recognized()}
                    examples={examples()}
                    setting={setting()}
                    bots={bots()}
                    flows={flows()}
                    schedules={schedules()}
                    runs={runs()}
                    bot={bot()}
                    flow={flow()}
                    schedule={schedule()}
                    run={run()}
                    panel={panel}
                    onNewBot={() => setDialog('newBot')}
                    onNewFlow={() => setDialog('newFlow')}
                    onNewSchedule={() => setDialog('newSchedule')}
                    onConnectRemoteHost={() => setConnectModal({ open: true, defaultStartup: true })}
                  />
                </SolidLoading>
              </Show>
            </div>
            <DesktopWindowControls visible={showWindowControls()} />
            <AppDialogs
              desktop={Boolean(desktop)}
              examples={examples()}
              projectId={selectedProject()}
              page={page()}
              canManage={canCreateInActiveHost()}
              remoteActive={Boolean(activeRemoteHost())}
              connectModal={connectModal()}
              onCloseConnectModal={() => setConnectModal({ open: false })}
              onPairedRemoteHost={(hostId) => {
                if (!desktop) {
                  setPreviewRemoteState(createPreviewRemoteClientsState('multi'));
                } else {
                  void selectActiveHost(hostId);
                }
              }}
              remoteClientsState={remoteClientsState()}
              dialog={dialog()}
              searchInitialQuery={searchInitialQuery()}
              searchArchiveFilter={page() === 'sessions' ? sessionsHub.archiveFilter() : 'active'}
              fromPicker={fromPicker()}
              onSetDialog={setDialog}
              onCloseDialog={closeDialog}
              navigationBots={navigationBots()}
              navigationFlows={navigationFlows()}
              activeGroupChats={activeGroupChats()}
              liveBots={liveBots.data() ?? []}
              liveBotGroups={liveBotGroups.data() ?? []}
              liveGroupChats={liveGroupChats.data() ?? []}
              liveFlows={liveFlows.data() ?? []}
              renamingGroup={renamingGroup()}
              onCloseRenamingGroup={() => setRenamingGroup(undefined)}
              creatingFlowGroup={creatingFlowGroup()}
              onCloseCreatingFlowGroup={() => setCreatingFlowGroup(false)}
              renamingFlowGroup={renamingFlowGroup()}
              onCloseRenamingFlowGroup={() => setRenamingFlowGroup(undefined)}
            />
            <OnboardingParkCollar visible={page() === 'settings'} onReturnToModal={() => setDialog('newGuided')} />
            <TelemetryNoticePill desktop={Boolean(desktop)} onOpenSettings={() => go('settings/diagnostics')} />
            <DesktopUpdateHost desktop={Boolean(desktop)} />
            <ToastHost />
          </div>
        </EntityActionsProvider>
      </RemoteContextProvider>
    </Show>
  );
}
