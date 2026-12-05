import type { AvatarLiveState } from '@tidehand/avatar-kit';
import type { UnifiedInboxSnapshot } from '@tidehand/remote-protocol';
import { createEffect, createMemo, createSignal, For, Match, onCleanup, Show, Switch } from 'solid-js';
import type { DiagnosticsState } from '../../shared/diagnostics';
import type { Run } from '../../shared/host';
import { computeEntityAvatarStates } from '../shared/avatar/live-state';
import { BotEditor } from '../features/bots/BotEditor';
import type { Bot } from '../features/bots/live-types';
import { GroupCreateForm } from '../features/groups/GroupCreateModal';
import { GroupManageForm } from '../features/groups/GroupManageModal';
import type {
  BotGroup,
  GroupChat,
  SidebarItemRef,
  SidebarPreferences,
  SidebarSortMode,
} from '../features/groups/live-types';
import { isPending } from '../features/operations/DesktopAttention';
import type { AttentionItem } from '../features/operations/live-types';
import { ScheduleEditor } from '../features/operations/ScheduleEditor';
import { FlowEditor } from '../features/flows/FlowEditor';
import type { Flow, FlowGroup } from '../features/flows/live-types';
import { statusLabel } from '../ui/live';
import { BotCatalog } from '../features/bots/BotCatalog';
import { BotForm } from '../features/bots/BotForm';
import { BotWorkspace } from '../features/bots/BotWorkspace';
import { SpeechTtsBar } from '../features/bots/SpeechTtsBar';
import { stopSpeechTts } from '../features/bots/useSpeechTts';
import { exampleBots } from '../features/bots/examples';
import { Attention } from '../features/operations/Attention';
import { exampleRuns, exampleSchedules } from '../features/operations/examples';
import { RunDetail, RunList } from '../features/operations/Runs';
import { ScheduleDetail, ScheduleForm, ScheduleList } from '../features/operations/Schedules';
import { Settings } from '../features/settings/Settings';
import { OnboardingParkCollar } from '../features/onboarding/OnboardingParkCollar';
import { WorkspaceLaunchpad } from '../features/onboarding/WorkspaceLaunchpad';
import { TelemetryNoticePill } from '../features/diagnostics/TelemetryNoticePill';
import { ConnectRemoteHostModal } from '../features/remote/ConnectRemoteHostModal';
import {
  createPreviewRemoteClientsState,
  type RemoteClientsPublicState,
} from '../features/remote/remote-clients-types';
import { exampleFlows } from '../features/flows/examples';
import { FlowWorkspace } from '../features/flows/FlowWorkspace';
import { FlowCatalog, FlowForm } from '../features/flows/Flows';
import { usePreferences } from '../i18n/preferences';
import { Action, Empty, Modal } from '../ui/components';
import { Icon } from '../ui/icons';
import {
  createRoute,
  go,
  href,
  normalizeDesktopNavigationTarget,
  settingsItems,
  workspaceItems,
  type EntityKind,
} from './navigation';
import { DesktopContent } from './DesktopContent';
import { createHostQuery, desktopBridge, invoke, refreshHostViews } from './host';
import { stabilizeQueryData } from './query-stabilizer';
import { EntityActionsProvider } from './EntityActionsContext';
import { RemoteContextProvider } from './remote-context';
import { SearchDialog } from './SearchDialog';
import { matchesAppShortcut, syncShortcutOverrides } from './shortcuts';
import { Sidebar } from './Sidebar';
import { useWorkspacePanels } from './workspace/useWorkspacePanels';
import './app.css';

type NewItem = 'newGuided' | 'newBot' | 'newGroupChat' | 'newGroup' | 'newFlow' | 'newSchedule';

const SIDEBAR_WIDTH_STORAGE_KEY = 'tidehand.sidebarWidth';
const SIDEBAR_MIN_WIDTH = 210;
const SIDEBAR_MAX_WIDTH = 420;
const SIDEBAR_DEFAULT_WIDTH = 256;

function clampSidebarWidth(value: number): number {
  return Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, Math.round(value)));
}

function readStoredSidebarWidth(): number | null {
  try {
    const raw = window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY);
    if (!raw) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? clampSidebarWidth(parsed) : null;
  } catch {
    return null;
  }
}

export function App() {
  const { t, language } = usePreferences();
  const [sidebarWidth, setSidebarWidth] = createSignal<number | null>(readStoredSidebarWidth());
  const [resizingSidebar, setResizingSidebar] = createSignal(false);

  function persistSidebarWidth(next: number | null) {
    setSidebarWidth(next);
    try {
      if (next === null) window.localStorage.removeItem(SIDEBAR_WIDTH_STORAGE_KEY);
      else window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(next));
    } catch {
      // Ignore storage quota or private mode errors.
    }
  }

  function startSidebarResize(event: PointerEvent) {
    if (event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX;
    const shell = (event.currentTarget as HTMLElement | null)?.closest('.app-shell') as HTMLElement | null;
    const currentWidth =
      sidebarWidth() ??
      (shell
        ? Number.parseFloat(getComputedStyle(shell).getPropertyValue('--sidebar-width')) || SIDEBAR_DEFAULT_WIDTH
        : SIDEBAR_DEFAULT_WIDTH);
    setResizingSidebar(true);
    let latest = currentWidth;
    const onMove = (moveEvent: PointerEvent) => {
      latest = clampSidebarWidth(currentWidth + (moveEvent.clientX - startX));
      setSidebarWidth(latest);
    };
    const onEnd = () => {
      setResizingSidebar(false);
      persistSidebarWidth(latest);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
  }

  function handleSidebarResizerKeyDown(event: KeyboardEvent) {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Home') return;
    event.preventDefault();
    if (event.key === 'Home') {
      persistSidebarWidth(null);
      return;
    }
    const base = sidebarWidth() ?? SIDEBAR_DEFAULT_WIDTH;
    const delta = event.key === 'ArrowRight' ? 16 : -16;
    persistSidebarWidth(clampSidebarWidth(base + delta));
  }
  const parts = createRoute();
  const desktop = desktopBridge();
  const previewParams = new URLSearchParams(window.location.search);
  const previewRemoteMode = previewParams.get('previewRemoteHosts');
  const previewLightClient = previewParams.get('previewLightClient') === '1';
  const [showExamples, setExamples] = createSignal(!desktop && !previewLightClient);
  const examples = () => !desktop && showExamples();
  const liveBots = createHostQuery<Bot[]>('bots.list', () => (desktop ? { includeArchived: true } : undefined));
  const liveBotGroups = createHostQuery<BotGroup[]>('botGroups.list', () => (desktop ? {} : undefined), true);
  const liveFlowGroups = createHostQuery<FlowGroup[]>('flowGroups.list', () => (desktop ? {} : undefined), true);
  const liveGroupChats = createHostQuery<GroupChat[]>(
    'groupChats.list',
    () => (desktop ? { includeArchived: true } : undefined),
    true,
  );
  const liveSidebarPrefs = createHostQuery<SidebarPreferences>(
    'sidebarPrefs.get',
    () => (desktop ? {} : undefined),
    true,
  );
  const liveFlows = createHostQuery<Flow[]>('flows.list', () => (desktop ? { includeArchived: true } : undefined));
  const liveAttention = createHostQuery<AttentionItem[]>('attention.list', () => (desktop ? {} : undefined), true);
  const liveInbox = createHostQuery<UnifiedInboxSnapshot>(
    'inbox.snapshot',
    () => (desktop ? { includeResolved: false } : undefined),
    true,
  );
  const liveRuns = createHostQuery<Run[]>('runs.list', () => (desktop ? { limit: 60 } : undefined), true, {
    // App-level sidebar summaries, waiting badges, and avatar live states only depend on run
    // status and step transitions; excluding high-frequency streaming text deltas (`runs:delta`)
    // avoids 10Hz full `runs.list` IPC refetches while any run is streaming.
    scopes: ['runs', 'run_events', 'run_attempts'],
  });
  const liveRemoteClients = createHostQuery<RemoteClientsPublicState>(
    'remoteClients.getState',
    () => (desktop ? {} : undefined),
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
    () => (desktop ? {} : undefined),
    false,
  );
  const platformCaps = createHostQuery<{ windowChrome?: 'traffic_lights' | 'window_controls' }>(
    'desktop.platformCapabilities',
    () => (desktop ? {} : undefined),
    false,
  );
  const showWindowControls = () => desktop && platformCaps.data()?.windowChrome === 'window_controls';
  const desktopSettings = createHostQuery<{
    sidebarPins?: Array<{ kind: 'bot' | 'flow'; id: string }>;
    shortcuts?: Record<string, string | null>;
  }>('settings.get', () => (desktop ? {} : undefined), true);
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

  function toggleSidebarPin(entityKind: 'bot' | 'group' | 'flow', id: string) {
    if (!desktop) return;
    void invoke('sidebarPrefs.togglePin', { ref: { kind: entityKind, id } })
      .then(() => {
        liveSidebarPrefs.refresh();
      })
      .catch(() => {});
  }

  function setSidebarSortMode(sortMode: SidebarSortMode) {
    if (!desktop) return;
    void invoke('sidebarPrefs.setSortMode', { sortMode })
      .then(() => {
        liveSidebarPrefs.refresh();
      })
      .catch(() => {});
  }

  function reorderSidebarItems(itemOrder: SidebarItemRef[]) {
    if (!desktop) return;
    void invoke('sidebarPrefs.reorder', { itemOrder })
      .then(() => {
        liveSidebarPrefs.refresh();
      })
      .catch(() => {});
  }

  function assignSidebarGroup(ref: { kind: 'bot' | 'group'; id: string }, groupId: string | null) {
    if (!desktop) return;
    void invoke('botGroups.assign', { ref, groupId })
      .then(() => {
        refreshHostViews();
      })
      .catch(() => {});
  }

  function reorderBotGroups(orderedIds: string[]) {
    if (!desktop) return;
    void invoke('botGroups.reorder', { orderedIds })
      .then(() => {
        liveBotGroups.refresh();
      })
      .catch(() => {});
  }

  function deleteBotGroup(group: BotGroup) {
    if (!desktop) return;
    void invoke('botGroups.delete', { id: group.id, expectedVersion: group.version })
      .then(() => {
        refreshHostViews();
      })
      .catch(() => {});
  }

  function assignFlowGroup(flowId: string, groupId: string | null) {
    if (!desktop) return;
    void invoke('flowGroups.assign', { flowId, groupId })
      .then(() => {
        refreshHostViews();
      })
      .catch(() => {});
  }

  function reorderFlowGroups(groupIds: string[]) {
    if (!desktop) return;
    void invoke('flowGroups.reorder', { groupIds })
      .then(() => {
        liveFlowGroups.refresh();
      })
      .catch(() => {});
  }

  function deleteFlowGroup(group: FlowGroup) {
    if (!desktop) return;
    void invoke('flowGroups.delete', { groupId: group.id, expectedVersion: group.version })
      .then(() => {
        refreshHostViews();
      })
      .catch(() => {});
  }
  const [crashBannerDismissed, setCrashBannerDismissed] = createSignal(false);
  const showCrashBanner = () =>
    Boolean(desktop) &&
    !crashBannerDismissed() &&
    diagnosticsState.data()?.lastExitReport?.kind === 'abnormal-crash-or-hang';
  const unlisten = desktop?.subscribe((event) => {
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
    if (!desktop) {
      setPreviewRemoteState((prev) => ({ ...prev, activeHostId: hostId }));
      return;
    }
    try {
      await invoke('remoteClients.selectHost', { hostId });
      refreshHostViews();
      if (page() === 'bots' || page() === 'flows') go('');
    } catch {
      // Keep current selection on failure.
    }
  }
  const [dialog, setDialog] = createSignal<'search' | NewItem | 'new'>();
  const panels = useWorkspacePanels();
  const panel = {
    get open() {
      return panels.inspectorOpen();
    },
    get overlay() {
      return !panels.wide();
    },
    get width() {
      return panels.inspectorWidth();
    },
    setWidth: panels.setInspectorWidth,
    toggle: panels.toggleInspector,
  };
  const [kind, setKind] = createSignal<EntityKind>(parts()[0] === 'flows' ? 'flows' : 'bots');
  const [fromPicker, setFromPicker] = createSignal(false);
  const openSearch = () => setDialog('search');
  const closeDialog = () => {
    setDialog(undefined);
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
  const bot = () =>
    page() === 'home' ? bots()[0] : page() === 'bots' ? bots().find((item) => item.id === parts()[1]) : undefined;
  const flow = () => (page() === 'flows' ? flows().find((item) => item.id === parts()[1]) : undefined);
  const schedule = () => schedules().find((item) => item.id === parts()[1]);
  const run = () => runs().find((item) => item.id === parts()[1]);
  const setting = () =>
    parts()[1] === 'overview'
      ? 'overview'
      : parts()[1] === 'routes' || (parts()[1] === 'models' && parts()[2] === 'routes')
        ? 'routes'
        : parts()[1] === 'runtimes' || (parts()[1] === 'models' && parts()[2] === 'runtimes')
          ? 'runtimes'
          : (settingsItems.find((item) => item.key === parts()[1])?.key ?? 'overview');
  function buildNavigationBots() {
    return desktop
      ? (liveBots.data() ?? [])
          .filter((item) => !item.archived)
          .map((item) => ({
            id: item.id,
            name: item.name,
            title: item.summary || item.role,
            avatarColor: item.avatarColor,
            avatar: item.avatar,
            groupId: item.groupId,
            updatedAt: item.updatedAt,
          }))
      : bots().map((item) => ({
          id: item.id,
          name: t(item.name),
          title: t(item.reply),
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
  const previewBotGroups = createMemo<BotGroup[]>(() =>
    !desktop && previewParams.get('previewGroups') === '1'
      ? [
          {
            id: 'grp-preview-work',
            version: 1,
            name: t('desktop.nav.workspace'),
            order: 0,
            createdAt: 1,
            updatedAt: 1,
          },
        ]
      : [],
  );
  const previewGroupChats = createMemo<GroupChat[]>(() =>
    !desktop && previewParams.get('previewGroups') === '1'
      ? [
          {
            id: 'gchat-preview-1',
            version: 1,
            name: t('desktop.nav.productReview'),
            groupId: 'grp-preview-work',
            memberBotIds: ['harbor', 'atlas', 'quill'],
            leadBotId: 'harbor',
            defaultResponder: 'lead',
            allowHandoff: false,
            archived: false,
            createdAt: 1,
            updatedAt: 2,
            lastActivityAt: 2,
          },
        ]
      : [],
  );
  const activeBotGroups = () => (desktop ? (liveBotGroups.data() ?? []) : previewBotGroups());
  const activeFlowGroups = () => (desktop ? (liveFlowGroups.data() ?? []) : []);
  const activeGroupChats = () => (desktop ? (liveGroupChats.data() ?? []) : previewGroupChats());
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
      const title = latest
        ? statusLabel(latest.status, language())
        : example
          ? t(`desktop.base.${example.status}`)
          : t('desktop.base.noRecentRun');
      return {
        id: item.id,
        name: item.name,
        title,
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
  const attentionCount = () => {
    if (!desktop) return runs().filter((item) => item.status === 'waiting').length;
    const inboxData = liveInbox.data();
    if (inboxData) return inboxData.counts.actionable;
    return liveAttention.data()?.filter(isPending).length ?? 0;
  };
  const waitingKeys = createMemo<ReadonlySet<string>>(() => {
    const keys = new Set<string>();
    if (!desktop) return keys;
    const inboxData = liveInbox.data();
    if (inboxData) {
      for (const item of inboxData.items) {
        if (!item.blocking && item.group !== 'fix') continue;
        if (item.entity.kind === 'bot' || item.entity.kind === 'flow' || item.entity.kind === 'group') {
          keys.add(`${item.entity.kind}:${item.entity.id}`);
        }
      }
      return keys;
    }
    const runsById = new Map((liveRuns.data() ?? []).map((run) => [run.id, run]));
    for (const item of liveAttention.data() ?? []) {
      if (!isPending(item)) continue;
      const run = item.runId ? runsById.get(item.runId) : undefined;
      if (run?.request.trigger === 'group_message' && typeof run.request.target.groupChatId === 'string') {
        keys.add(`group:${run.request.target.groupChatId}`);
        continue;
      }
      if (run?.request.executor.kind === 'bot') {
        keys.add(`bot:${run.request.executor.id}`);
        continue;
      }
      if (run?.request.executor.kind === 'flow') {
        keys.add(`flow:${run.request.executor.id}`);
        continue;
      }
      const details = item.details as Record<string, unknown> | undefined;
      if (typeof details?.groupChatId === 'string' && details.groupChatId) {
        keys.add(`group:${details.groupChatId}`);
      } else if (typeof details?.botId === 'string' && details.botId) {
        keys.add(`bot:${details.botId}`);
      } else if (typeof details?.flowId === 'string' && details.flowId) {
        keys.add(`flow:${details.flowId}`);
      }
    }
    return keys;
  });
  const AVATAR_SEEN_STORAGE_KEY = 'tidehand.avatarSeenAt.v1';
  const readPersistedSeenAt = (): ReadonlyMap<string, number> => {
    try {
      const raw = window.localStorage?.getItem(AVATAR_SEEN_STORAGE_KEY);
      if (!raw) return new Map();
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const cutoff = Date.now() - 60 * 60 * 1000;
      const map = new Map<string, number>();
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'number' && Number.isFinite(v) && v >= cutoff) map.set(k, v);
      }
      return map;
    } catch {
      return new Map();
    }
  };
  const persistSeenAt = (map: ReadonlyMap<string, number>) => {
    try {
      const cutoff = Date.now() - 60 * 60 * 1000;
      const obj: Record<string, number> = {};
      for (const [k, v] of map.entries()) {
        if (v >= cutoff) obj[k] = v;
      }
      window.localStorage?.setItem(AVATAR_SEEN_STORAGE_KEY, JSON.stringify(obj));
    } catch {
      // ignore storage unavailability
    }
  };
  const [seenAtByKey, setSeenAtByKey] = createSignal<ReadonlyMap<string, number>>(readPersistedSeenAt());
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
        persistSeenAt(next);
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
    page() === 'groups' ||
    page() === 'settings' ||
    workspaceItems.some((item) => item.key === page());
  const newItem = () => {
    const current = dialog();
    return current && current !== 'search' ? current : undefined;
  };
  let navigationButton!: HTMLButtonElement;
  let lastBot: string | undefined;
  let lastNonInboxRoute = '';
  let lastFlow: string | undefined;

  function closeMobileNav() {
    if (!panels.navigationOpen()) return;
    panels.closeOverlay();
    queueMicrotask(() => navigationButton.focus({ preventScroll: true }));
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
    onCleanup(() => {
      window.removeEventListener('pointerdown', onUserInteraction);
      window.removeEventListener('keydown', onUserInteraction);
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

  function toggleSidebar() {
    if (panels.compact()) {
      if (panels.navigationOpen()) closeMobileNav();
      else {
        panels.toggleNavigation();
        queueMicrotask(() => document.getElementById('workspace-search')?.focus({ preventScroll: true }));
      }
      return;
    }
    panels.toggleSidebar();
  }

  function selectKind(next: EntityKind) {
    setKind(next);
    if (panels.navigationOpen() || page() === next || (page() === 'home' && next === 'bots')) return;
    const items = next === 'bots' ? navigationBots() : navigationFlows();
    const last = next === 'bots' ? lastBot : lastFlow;
    const selected = items.find((item) => item.id === last) ?? items[0];
    go(selected ? `${next}/${selected.id}` : next);
  }

  function handleKeys(event: KeyboardEvent) {
    if (document.body.dataset.shortcutRecording === 'true') return;
    const modalOpen = Boolean(document.querySelector('dialog[open]'));
    if (!modalOpen && matchesAppShortcut(event, 'search')) {
      event.preventDefault();
      openSearch();
      return;
    }
    if (!modalOpen && matchesAppShortcut(event, 'openInbox')) {
      event.preventDefault();
      if (page() === 'inbox') {
        go(lastNonInboxRoute);
      } else {
        go('inbox');
      }
      return;
    }
    if (!modalOpen && matchesAppShortcut(event, 'toggleSidebar')) {
      event.preventDefault();
      toggleSidebar();
      return;
    }
    if (!modalOpen && matchesAppShortcut(event, 'toggleInspector')) {
      const route = page();
      if (route === 'home' || route === 'bots' || route === 'groups' || route === 'flows') {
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
        const trigger = document.getElementById('host-switcher-trigger');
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

  createEffect(
    () => parts(),
    (_, previous) => {
      panels.closeOverlay();
      closeDialog();
      if (page() === 'flows') setKind('flows');
      if (page() === 'bots' || page() === 'groups' || page() === 'home') setKind('bots');
      const botId = selectedBot();
      const flowId = selectedFlow();
      if (page() !== 'inbox') {
        lastNonInboxRoute = parts().join('/');
      }
      if (navigationBots().some((item) => item.id === botId)) lastBot = botId;
      if (navigationFlows().some((item) => item.id === flowId)) lastFlow = flowId;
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
      : t(panels.sidebarOpen() ? 'desktop.base.collapseSidebar' : 'desktop.base.expandSidebar');

  return (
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
              'sidebar-collapsed': !panels.compact() && !panels.sidebarOpen(),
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
          <Sidebar
            page={page()}
            kind={kind()}
            selectedBot={selectedBot()}
            selectedGroupChat={selectedGroupChat()}
            selectedFlow={selectedFlow()}
            pinnedKeys={pinnedKeys()}
            waitingKeys={waitingKeys()}
            entityStates={entityStates()}
            pinOrder={liveSidebarPrefs.data()?.pins}
            itemOrder={liveSidebarPrefs.data()?.itemOrder}
            sortMode={liveSidebarPrefs.data()?.sortMode}
            bots={navigationBots()}
            groupChats={activeGroupChats()}
            botGroups={activeBotGroups()}
            flowGroups={activeFlowGroups()}
            flows={flowSummaries()}
            desktop={Boolean(desktop)}
            examples={examples()}
            attentionCount={attentionCount()}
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
            onSelectHost={(hostId) => void selectActiveHost(hostId)}
            onConnectRemoteHost={() => setConnectModal({ open: true, defaultStartup: false })}
            onTogglePin={desktop ? toggleSidebarPin : undefined}
            onSetSortMode={desktop ? setSidebarSortMode : undefined}
            onReorderItems={desktop ? reorderSidebarItems : undefined}
            onAssignGroup={desktop && canCreateInActiveHost() ? assignSidebarGroup : undefined}
            onReorderGroups={desktop && canCreateInActiveHost() ? reorderBotGroups : undefined}
            onCreateGroup={desktop && canCreateInActiveHost() ? () => setDialog('newGroup') : undefined}
            onRenameGroup={desktop && canCreateInActiveHost() ? (grp) => setRenamingGroup(grp) : undefined}
            onDeleteGroup={desktop && canCreateInActiveHost() ? deleteBotGroup : undefined}
            onAssignFlowGroup={desktop && canManageFlowGroupsInActiveHost() ? assignFlowGroup : undefined}
            onReorderFlowGroups={desktop && canManageFlowGroupsInActiveHost() ? reorderFlowGroups : undefined}
            onCreateFlowGroup={
              desktop && canManageFlowGroupsInActiveHost() ? () => setCreatingFlowGroup(true) : undefined
            }
            onRenameFlowGroup={
              desktop && canManageFlowGroupsInActiveHost() ? (grp) => setRenamingFlowGroup(grp) : undefined
            }
            onDeleteFlowGroup={desktop && canManageFlowGroupsInActiveHost() ? deleteFlowGroup : undefined}
            onNewWindow={
              desktop
                ? () => void invoke('window.openNew', { route: location.hash.replace(/^#\/?/, '') || undefined })
                : undefined
            }
            onKindChange={selectKind}
            onSearch={openSearch}
            onNew={openNew}
            onToggleExamples={() => {
              setExamples(!examples());
              closeMobileNav();
            }}
            onNavigate={closeMobileNav}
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
            onDblClick={() => persistSidebarWidth(null)}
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
              <div class="crash-recovery-banner" role="status">
                <span>{t('desktop.nav.tidehandExitedUnexpectedlyInThe')}</span>
                <div class="crash-recovery-actions">
                  <Action
                    onClick={() => {
                      setCrashBannerDismissed(true);
                      go('settings/diagnostics');
                    }}
                  >
                    {t('desktop.nav.diagnostics')}
                  </Action>
                  <button
                    type="button"
                    class="icon-button"
                    aria-label={t('desktop.base.close')}
                    onClick={() => setCrashBannerDismissed(true)}
                  >
                    <Icon name="close" />
                  </button>
                </div>
              </div>
            </Show>
            <Show
              when={!desktop}
              fallback={
                <DesktopContent
                  page={page()}
                  parts={parts()}
                  bots={liveBots.data() ?? []}
                  groupChats={liveGroupChats.data() ?? []}
                  botGroups={liveBotGroups.data() ?? []}
                  flows={liveFlows.data() ?? []}
                  loadingBots={liveBots.loading()}
                  loadingFlows={liveFlows.loading()}
                  botsError={liveBots.error()}
                  flowsError={liveFlows.error()}
                  refreshBots={liveBots.refresh}
                  refreshFlows={liveFlows.refresh}
                  panel={panel}
                  onNew={setDialog}
                  onConnectRemoteHost={() => setConnectModal({ open: true, defaultStartup: true })}
                  onCloseInbox={() => go(lastNonInboxRoute)}
                  remoteActive={Boolean(activeRemoteHost())}
                  canManage={canCreateInActiveHost()}
                  setting={setting()}
                />
              }
            >
              <Switch
                fallback={
                  <main id="main-content" class="page-scroll" tabindex={-1}>
                    <Switch>
                      <Match when={page() === 'bots'}>
                        <BotCatalog bots={bots()} onNew={() => setDialog('newBot')} />
                      </Match>
                      <Match when={page() === 'flows'}>
                        <FlowCatalog flows={flows()} onNew={() => setDialog('newFlow')} />
                      </Match>
                      <Match when={page() === 'schedules'}>
                        <Show
                          when={schedule()}
                          keyed
                          fallback={<ScheduleList schedules={schedules()} onNew={() => setDialog('newSchedule')} />}
                        >
                          {(item) => <ScheduleDetail schedule={item} />}
                        </Show>
                      </Match>
                      <Match when={page() === 'runs'}>
                        <Show when={run()} keyed fallback={<RunList runs={runs()} />}>
                          {(item) => <RunDetail run={item} />}
                        </Show>
                      </Match>
                      <Match when={page() === 'inbox'}>
                        <Attention examples={examples()} />
                      </Match>
                      <Match when={page() === 'settings'}>
                        <Settings page={setting()} subTab={parts()[2]} />
                      </Match>
                      <Match when={page() === 'home' || !recognized()}>
                        <section class="empty-home">
                          <Empty icon="chat" label={t('desktop.base.noBots')}>
                            <div class="actions">
                              <Action icon="plus" primary onClick={() => setDialog('newBot')}>
                                {t('desktop.base.newBot')}
                              </Action>
                              <Action onClick={() => setDialog('newFlow')}>{t('desktop.base.newFlow')}</Action>
                              <Action
                                icon="monitor"
                                onClick={() => setConnectModal({ open: true, defaultStartup: true })}
                              >
                                {t('desktop.nav.connectToAnExistingTidehand')}
                              </Action>
                            </div>
                          </Empty>
                          <Show when={!recognized()}>
                            <a class="text-link" href={href('')}>
                              {t('desktop.base.home')}
                            </a>
                          </Show>
                        </section>
                      </Match>
                    </Switch>
                  </main>
                }
              >
                <Match when={bot()} keyed>
                  {(item) => <BotWorkspace bot={item} panel={panel} schedules={schedules()} />}
                </Match>
                <Match when={flow()} keyed>
                  {(item) => (
                    <FlowWorkspace
                      flow={item}
                      panel={panel}
                      runs={runs()}
                      schedules={schedules()}
                      runId={parts()[2] === 'runs' ? parts()[3] : undefined}
                    />
                  )}
                </Match>
              </Switch>
            </Show>
          </div>
          {/* Placed after workspace-content in DOM pre-order so no drag header can override its no-drag hit region */}
          <button
            ref={navigationButton}
            type="button"
            class="icon-button outlined workspace-sidebar-toggle"
            inert={panels.navigationOpen()}
            aria-label={sidebarToggleLabel()}
            aria-controls="workspace-navigation"
            aria-expanded={panels.sidebarOpen() ? 'true' : 'false'}
            aria-keyshortcuts="Meta+\ Control+\"
            title={sidebarToggleLabel()}
            onClick={toggleSidebar}
          >
            <Icon name="sidebarLeft" />
          </button>
          <Show when={showWindowControls()}>
            <div class="desktop-window-controls" role="group" aria-label={t('desktop.nav.windowControls')}>
              <button
                type="button"
                class="desktop-win-btn"
                aria-label={t('desktop.nav.minimize')}
                onClick={() => void invoke('window.control', { op: 'minimize' })}
              >
                <span aria-hidden="true">&#x2212;</span>
              </button>
              <button
                type="button"
                class="desktop-win-btn"
                aria-label={t('desktop.nav.maximize')}
                onClick={() => void invoke('window.control', { op: 'toggleMaximize' })}
              >
                <span aria-hidden="true">&#x25A1;</span>
              </button>
              <button
                type="button"
                class="desktop-win-btn is-close"
                aria-label={t('common.action.close')}
                onClick={() => void invoke('window.control', { op: 'close' })}
              >
                <Icon name="close" />
              </button>
            </div>
          </Show>
          <Show when={connectModal().open}>
            <ConnectRemoteHostModal
              desktop={Boolean(desktop)}
              initialUri={connectModal().initialUri}
              defaultStartupTarget={connectModal().defaultStartup}
              discoveredLanHosts={remoteClientsState()?.discoveredLanHosts ?? []}
              pendingPairing={remoteClientsState()?.pendingPairing}
              onPaired={(hostId) => {
                if (!desktop) {
                  setPreviewRemoteState(createPreviewRemoteClientsState('multi'));
                } else {
                  void selectActiveHost(hostId);
                }
              }}
              onClose={() => setConnectModal({ open: false })}
            />
          </Show>
          <Show when={dialog() === 'search'}>
            <SearchDialog
              bots={navigationBots()}
              flows={navigationFlows()}
              groupChats={activeGroupChats()}
              currentPage={page()}
              canManage={canCreateInActiveHost()}
              onNew={(kind) => setDialog(kind)}
              onOpenGuidedCreate={() => setDialog('newGuided')}
              onClose={closeDialog}
            />
          </Show>
          <Show when={renamingGroup()}>
            {(grp) => (
              <Modal title={t('desktop.nav.renameGroup')} onClose={() => setRenamingGroup(undefined)}>
                <GroupManageForm
                  existing={grp()}
                  onCancel={() => setRenamingGroup(undefined)}
                  onDone={() => setRenamingGroup(undefined)}
                />
              </Modal>
            )}
          </Show>
          <Show when={creatingFlowGroup()}>
            <Modal title={t('desktop.nav.newFlowGroup')} onClose={() => setCreatingFlowGroup(false)}>
              <GroupManageForm
                entityKind="flow"
                flows={liveFlows.data() ?? []}
                onCancel={() => setCreatingFlowGroup(false)}
                onDone={() => setCreatingFlowGroup(false)}
              />
            </Modal>
          </Show>
          <Show when={renamingFlowGroup()}>
            {(grp) => (
              <Modal title={t('desktop.nav.renameFlowGroup')} onClose={() => setRenamingFlowGroup(undefined)}>
                <GroupManageForm
                  entityKind="flow"
                  existing={grp()}
                  onCancel={() => setRenamingFlowGroup(undefined)}
                  onDone={() => setRenamingFlowGroup(undefined)}
                />
              </Modal>
            )}
          </Show>
          <Show when={newItem()}>
            {(item) => (
              <Modal title={t(`desktop.base.${item()}`)} onClose={closeDialog}>
                <Show when={fromPicker() && dialog() !== 'new'}>
                  <button type="button" class="breadcrumb" onClick={() => setDialog('new')}>
                    <Icon name="back" />
                    {t('desktop.base.back')}
                  </button>
                </Show>
                <Switch>
                  <Match when={dialog() === 'new'}>
                    <div class="entry-list dialog-list">
                      <For
                        each={
                          [
                            { key: 'newGuided', icon: 'sparkles' },
                            { key: 'newBot', icon: 'chat' },
                            { key: 'newGroupChat', icon: 'user' },
                            { key: 'newGroup', icon: 'folder' },
                            { key: 'newFlow', icon: 'checklist' },
                            { key: 'newSchedule', icon: 'calendar' },
                          ] as const
                        }
                      >
                        {(item) => (
                          <button type="button" class="entry" onClick={() => setDialog(item.key)}>
                            <Icon name={item.icon} />
                            <strong>{t(`desktop.base.${item.key}`)}</strong>
                            <Icon name="next" />
                          </button>
                        )}
                      </For>
                    </div>
                  </Match>
                  <Match when={dialog() === 'newGuided'}>
                    <WorkspaceLaunchpad
                      desktop={Boolean(desktop)}
                      remoteActive={Boolean(activeRemoteHost())}
                      modalMode
                      onNewManualBot={() => setDialog('newBot')}
                      onNewManualFlow={() => setDialog('newFlow')}
                      onDone={closeDialog}
                    />
                  </Match>
                  <Match when={dialog() === 'newBot'}>
                    <Show when={desktop} fallback={<BotForm />}>
                      <BotEditor onSave={(item) => go(`bots/${item.id}`)} />
                    </Show>
                  </Match>
                  <Match when={dialog() === 'newGroupChat'}>
                    <GroupCreateForm
                      bots={liveBots.data() ?? []}
                      botGroups={liveBotGroups.data() ?? []}
                      onCancel={closeDialog}
                      onCreated={(gc) => {
                        closeDialog();
                        go(`groups/${gc.id}`);
                      }}
                    />
                  </Match>
                  <Match when={dialog() === 'newGroup'}>
                    <GroupManageForm
                      bots={liveBots.data() ?? []}
                      groupChats={liveGroupChats.data() ?? []}
                      onCancel={closeDialog}
                      onDone={() => closeDialog()}
                    />
                  </Match>
                  <Match when={dialog() === 'newFlow'}>
                    <Show when={desktop} fallback={<FlowForm />}>
                      <FlowEditor onSave={(item) => go(`flows/${item.id}`)} />
                    </Show>
                  </Match>
                  <Match when={dialog() === 'newSchedule'}>
                    <Show when={desktop} fallback={<ScheduleForm examples={examples()} />}>
                      <ScheduleEditor
                        bots={liveBots.data() ?? []}
                        flows={liveFlows.data() ?? []}
                        onSave={(item) => go(`schedules/${item.id}`)}
                      />
                    </Show>
                  </Match>
                </Switch>
              </Modal>
            )}
          </Show>
          <OnboardingParkCollar visible={page() === 'settings'} onReturnToModal={() => setDialog('newGuided')} />
          <TelemetryNoticePill desktop={Boolean(desktop)} onOpenSettings={() => go('settings/diagnostics')} />
        </div>
      </EntityActionsProvider>
    </RemoteContextProvider>
  );
}
