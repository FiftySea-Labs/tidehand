import { mkdirSync } from 'node:fs';
import { translateForMain } from '@tidehand/i18n/main';
import {
  DEFAULT_QUIET_HOURS,
  DEVICE_LOCATION_REQUEST_TYPE,
  extractAttentionPresentation,
  normalizeQuietHours,
  resolveLocalizedText,
  type BotNotificationLevel,
  type QuietHoursConfig,
} from '@tidehand/remote-protocol';
import { HostError, type Data, type Handlers, type Item, type Run, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { isGlobalShortcutId, validateGlobalShortcutChord } from '../../shared/overlay';
import {
  ALLOWED_SHORTCUT_IDS,
  applySleepPreventionPatch,
  DEFAULT_DESKTOP_BEHAVIOR,
  DEFAULT_DESKTOP_NOTIFICATIONS,
  hasContradictorySleepPreventionPatch,
  isSleepPreventionMode,
  resolveSleepPreventionMode,
  type DesktopBehavior,
  type DesktopLanguage,
  type DesktopNotificationPreferences,
  type ShortcutOverrides,
  type SleepPreventionMode,
} from '../../shared/settings-places';
import { defaultBotWorkspacesRoot } from '../domains/bot-workspace';
import { redactOutboundText } from '../channels/redact';
import type { LoginItemService } from '../desktop/login-item';
import { evaluateRunNotification, type FlowNotifyPolicy } from '../desktop/notification-policy';
import { createRemoteAclStore, OWNER_PRINCIPAL_ID, resolveRunPrincipalId } from '../remote/acl';
import { resolveRunContextLabels } from '../remote/push-sender';
import { queryPendingAttentionRecords, queryRecentUndeliveredTerminalRuns } from '../storage/indexed-queries';
import {
  formatAttentionNotification,
  formatRunNotification,
  stripMarkdownForNotification,
  truncateCodePoints,
} from './notification-format';

type Preferences = DesktopNotificationPreferences;
export {
  ALLOWED_SHORTCUT_IDS,
  DEFAULT_DESKTOP_BEHAVIOR,
  DEFAULT_DESKTOP_NOTIFICATIONS,
  type DesktopBehavior,
  type DesktopLanguage,
  type DesktopNotificationPreferences,
  type ShortcutOverrides,
};
export type SidebarPin = { kind: 'bot' | 'flow'; id: string };
type Settings = Item & {
  version: number;
  language?: DesktopLanguage;
  notifications: Preferences;
  quietHours?: QuietHoursConfig;
  behavior?: DesktopBehavior;
  sidebarPins?: SidebarPin[];
  shortcuts?: ShortcutOverrides;
};
type AttentionSummary = Item & { runId: string; kind: string; status: string; details?: Data; createdAt: number };

const MAX_SIDEBAR_PINS = 20;

export interface NotificationPlatformAdapter {
  isSupported(): boolean;
  show(options: {
    title: string;
    subtitle?: string;
    body: string;
    silent: boolean;
    onShow: () => void;
    onFailed: () => void;
    onClose: () => void;
    onClick: () => void;
  }): () => void;
}

export interface CoreSettingsHooks {
  loginItem?: LoginItemService;
  onBehaviorChange?: (behavior: DesktopBehavior) => void;
  onShortcutsChange?: (shortcuts: ShortcutOverrides) => void;
  onStatusIslandChange?: (enabled: boolean) => void;
  onLanguageChange?: (language: DesktopLanguage) => void;
  revealData?: (targetPath: string) => void;
  openLoginItemsSettings?: () => Promise<void> | void;
  notify?: NotificationPlatformAdapter;
}

/**
 * Platform-agnostic settings store and notification policy coordinator.
 * Shared by Electron desktop (`src/main/desktop/settings.ts`) and headless server.
 */
export function createCoreSettings(
  root: string,
  store: Store,
  isRunning: () => boolean,
  navigate: (path: string) => void,
  hooks: CoreSettingsHooks = {},
) {
  const activeClosers = new Set<() => void>();
  let primed = false;
  let runtimeLanguage: DesktopLanguage = 'en';

  const get = (): Settings => {
    const stored = store.get<Settings>(STORE_TABLES.settings, 'desktop');
    const storedLanguage: DesktopLanguage | undefined =
      stored?.language === 'zh-CN' || stored?.language === 'en' ? stored.language : undefined;
    const sleepPreventionMode = resolveSleepPreventionMode(stored?.behavior);
    return {
      id: 'desktop',
      version: stored?.version ?? 0,
      ...(storedLanguage ? { language: storedLanguage } : {}),
      notifications: {
        approval: stored?.notifications?.approval ?? DEFAULT_DESKTOP_NOTIFICATIONS.approval,
        completion: stored?.notifications?.completion ?? DEFAULT_DESKTOP_NOTIFICATIONS.completion,
        failure: stored?.notifications?.failure ?? DEFAULT_DESKTOP_NOTIFICATIONS.failure,
        sound: stored?.notifications?.sound ?? DEFAULT_DESKTOP_NOTIFICATIONS.sound,
        summarize: stored?.notifications?.summarize ?? DEFAULT_DESKTOP_NOTIFICATIONS.summarize,
      },
      quietHours: normalizeQuietHours(stored?.quietHours, DEFAULT_QUIET_HOURS),
      behavior: {
        keepRunningInBackground:
          stored?.behavior?.keepRunningInBackground ?? DEFAULT_DESKTOP_BEHAVIOR.keepRunningInBackground,
        preventSleepDuringRuns: sleepPreventionMode !== 'off',
        sleepPreventionMode,
        remoteChatContentEnabled:
          stored?.behavior?.remoteChatContentEnabled ?? DEFAULT_DESKTOP_BEHAVIOR.remoteChatContentEnabled,
        sshEnabled: stored?.behavior?.sshEnabled ?? DEFAULT_DESKTOP_BEHAVIOR.sshEnabled,
        aiAutoReviewEnabled: stored?.behavior?.aiAutoReviewEnabled ?? DEFAULT_DESKTOP_BEHAVIOR.aiAutoReviewEnabled,
        statusIslandEnabled: stored?.behavior?.statusIslandEnabled ?? DEFAULT_DESKTOP_BEHAVIOR.statusIslandEnabled,
        statusIslandQuietOnFocusedRoute:
          stored?.behavior?.statusIslandQuietOnFocusedRoute ?? DEFAULT_DESKTOP_BEHAVIOR.statusIslandQuietOnFocusedRoute,
        backgroundPreCompaction:
          stored?.behavior?.backgroundPreCompaction ?? DEFAULT_DESKTOP_BEHAVIOR.backgroundPreCompaction,
        idleSessionAutoArchive:
          stored?.behavior?.idleSessionAutoArchive ?? DEFAULT_DESKTOP_BEHAVIOR.idleSessionAutoArchive,
      },
      sidebarPins: Array.isArray(stored?.sidebarPins) ? stored.sidebarPins : [],
      shortcuts: stored?.shortcuts && typeof stored.shortcuts === 'object' ? stored.shortcuts : {},
    };
  };

  const getBehavior = (): DesktopBehavior => get().behavior ?? DEFAULT_DESKTOP_BEHAVIOR;
  const getLanguage = (): DesktopLanguage => get().language ?? runtimeLanguage;

  const snapshot = () => {
    const { version, language, notifications, sidebarPins, shortcuts } = get();
    const behavior = getBehavior();
    const loginItem = hooks.loginItem?.getState() ?? { supported: false, enabled: false };
    return {
      version,
      ...(language ? { language } : {}),
      effectiveLanguage: language ?? runtimeLanguage,
      dataPath: root,
      botWorkspacesRoot: defaultBotWorkspacesRoot(root),
      notifications,
      behavior,
      sidebarPins: sidebarPins ?? [],
      shortcuts: shortcuts ?? {},
      loginItem,
      scheduleRunning: isRunning(),
    };
  };

  function applyLanguage(next: DesktopLanguage, expectedVersion?: number) {
    const current = get();
    if (typeof expectedVersion === 'number' && expectedVersion !== current.version) {
      throw new HostError('VERSION_CONFLICT');
    }
    runtimeLanguage = next;
    store.put<Settings>(STORE_TABLES.settings, {
      ...current,
      version: current.version + 1,
      language: next,
    });
    hooks.onLanguageChange?.(next);
    return snapshot();
  }

  function updateNotifications(patch: Partial<Preferences>, expectedVersion?: number) {
    const current = get();
    if (typeof expectedVersion === 'number' && expectedVersion !== current.version) {
      throw new HostError('VERSION_CONFLICT');
    }
    const nextNotifications: Preferences = {
      approval: typeof patch.approval === 'boolean' ? patch.approval : current.notifications.approval,
      completion: typeof patch.completion === 'boolean' ? patch.completion : current.notifications.completion,
      failure: typeof patch.failure === 'boolean' ? patch.failure : current.notifications.failure,
      sound: typeof patch.sound === 'boolean' ? patch.sound : (current.notifications.sound ?? true),
      summarize: typeof patch.summarize === 'boolean' ? patch.summarize : (current.notifications.summarize ?? true),
    };
    store.put<Settings>(STORE_TABLES.settings, {
      ...current,
      version: current.version + 1,
      notifications: nextNotifications,
    });
    return snapshot();
  }

  function updateShortcuts(raw: Record<string, unknown>, merge = false, expectedVersion?: number) {
    const current = get();
    if (typeof expectedVersion === 'number' && expectedVersion !== current.version) {
      throw new HostError('VERSION_CONFLICT');
    }
    const next: ShortcutOverrides = merge ? { ...(current.shortcuts ?? {}) } : {};
    for (const [key, val] of Object.entries(raw)) {
      if (!ALLOWED_SHORTCUT_IDS.has(key)) continue;
      if (val === null) {
        next[key] = null;
      } else if (typeof val === 'string' && val.trim().length > 0 && val.trim().length <= 40) {
        const trimmed = val.trim();
        if (isGlobalShortcutId(key)) {
          const check = validateGlobalShortcutChord(trimmed);
          if (!check.valid) {
            throw new HostError('INVALID_INPUT', { shortcutId: key, reason: check.reason ?? 'invalid_format' });
          }
        }
        next[key] = trimmed;
      }
    }
    store.put<Settings>(STORE_TABLES.settings, { ...current, version: current.version + 1, shortcuts: next });
    hooks.onShortcutsChange?.(next);
    return snapshot();
  }

  function updateBehavior(patch: Partial<DesktopBehavior>, expectedVersion?: number) {
    const current = get();
    if (typeof expectedVersion === 'number' && expectedVersion !== current.version) {
      throw new HostError('VERSION_CONFLICT');
    }
    const currentBehavior = getBehavior();
    if (patch.sleepPreventionMode !== undefined && !isSleepPreventionMode(patch.sleepPreventionMode)) {
      throw new HostError('INVALID_INPUT');
    }
    if (hasContradictorySleepPreventionPatch(patch)) {
      throw new HostError('INVALID_INPUT');
    }
    const sleepState = applySleepPreventionPatch(currentBehavior, patch);
    const nextBehavior: DesktopBehavior = {
      keepRunningInBackground:
        typeof patch.keepRunningInBackground === 'boolean'
          ? patch.keepRunningInBackground
          : currentBehavior.keepRunningInBackground,
      preventSleepDuringRuns: sleepState.preventSleepDuringRuns,
      sleepPreventionMode: sleepState.sleepPreventionMode,
      remoteChatContentEnabled:
        typeof patch.remoteChatContentEnabled === 'boolean'
          ? patch.remoteChatContentEnabled
          : (currentBehavior.remoteChatContentEnabled ?? false),
      sshEnabled:
        typeof patch.sshEnabled === 'boolean'
          ? patch.sshEnabled
          : (currentBehavior.sshEnabled ?? DEFAULT_DESKTOP_BEHAVIOR.sshEnabled),
      aiAutoReviewEnabled:
        typeof patch.aiAutoReviewEnabled === 'boolean'
          ? patch.aiAutoReviewEnabled
          : (currentBehavior.aiAutoReviewEnabled ?? DEFAULT_DESKTOP_BEHAVIOR.aiAutoReviewEnabled),
      statusIslandEnabled:
        typeof patch.statusIslandEnabled === 'boolean'
          ? patch.statusIslandEnabled
          : (currentBehavior.statusIslandEnabled ?? DEFAULT_DESKTOP_BEHAVIOR.statusIslandEnabled),
      statusIslandQuietOnFocusedRoute:
        typeof patch.statusIslandQuietOnFocusedRoute === 'boolean'
          ? patch.statusIslandQuietOnFocusedRoute
          : (currentBehavior.statusIslandQuietOnFocusedRoute ??
            DEFAULT_DESKTOP_BEHAVIOR.statusIslandQuietOnFocusedRoute),
      backgroundPreCompaction:
        typeof patch.backgroundPreCompaction === 'boolean'
          ? patch.backgroundPreCompaction
          : (currentBehavior.backgroundPreCompaction ?? DEFAULT_DESKTOP_BEHAVIOR.backgroundPreCompaction),
      idleSessionAutoArchive:
        typeof patch.idleSessionAutoArchive === 'boolean'
          ? patch.idleSessionAutoArchive
          : (currentBehavior.idleSessionAutoArchive ?? DEFAULT_DESKTOP_BEHAVIOR.idleSessionAutoArchive),
    };
    const islandChanged =
      (currentBehavior.statusIslandEnabled ?? true) !== (nextBehavior.statusIslandEnabled ?? true) ||
      (currentBehavior.statusIslandQuietOnFocusedRoute ?? true) !==
        (nextBehavior.statusIslandQuietOnFocusedRoute ?? true);
    store.put<Settings>(STORE_TABLES.settings, {
      ...current,
      version: current.version + 1,
      behavior: nextBehavior,
    });
    hooks.onBehaviorChange?.(nextBehavior);
    if (islandChanged) {
      hooks.onStatusIslandChange?.(nextBehavior.statusIslandEnabled !== false);
    }
    return snapshot();
  }

  function resetSection(section: 'notifications' | 'shortcuts', expectedVersion?: number) {
    if (section === 'notifications') {
      return updateNotifications({ ...DEFAULT_DESKTOP_NOTIFICATIONS }, expectedVersion);
    }
    return updateShortcuts({}, false, expectedVersion);
  }

  const handlers: Handlers = {
    'settings.get': snapshot,
    'settings.setLanguage': (input) => {
      const next = input.language;
      if (next !== 'en' && next !== 'zh-CN') throw new HostError('INVALID_INPUT');
      return applyLanguage(next, typeof input.expectedVersion === 'number' ? input.expectedVersion : undefined);
    },
    'settings.updateNotifications': (input) => {
      const current = get();
      if (input.expectedVersion !== current.version) throw new HostError('VERSION_CONFLICT');
      const notifications = input.notifications as Data | undefined;
      if (
        !notifications ||
        typeof notifications.approval !== 'boolean' ||
        typeof notifications.completion !== 'boolean' ||
        typeof notifications.failure !== 'boolean'
      ) {
        throw new HostError('INVALID_INPUT');
      }
      return updateNotifications(
        {
          approval: notifications.approval,
          completion: notifications.completion,
          failure: notifications.failure,
          sound: typeof notifications.sound === 'boolean' ? notifications.sound : undefined,
          summarize: typeof notifications.summarize === 'boolean' ? notifications.summarize : undefined,
        },
        current.version,
      );
    },
    'settings.getQuietHours': () => ({
      quietHours: get().quietHours ?? DEFAULT_QUIET_HOURS,
      version: get().version,
    }),
    'settings.setQuietHours': (input) => {
      const current = get();
      if (typeof input.expectedVersion === 'number' && input.expectedVersion !== current.version) {
        throw new HostError('VERSION_CONFLICT');
      }
      const raw = (input.quietHours && typeof input.quietHours === 'object' ? input.quietHours : input) as Data;
      const next = normalizeQuietHours(raw, current.quietHours ?? DEFAULT_QUIET_HOURS);
      store.put<Settings>(STORE_TABLES.settings, {
        ...current,
        version: current.version + 1,
        quietHours: next,
      });
      return { quietHours: next, version: current.version + 1 };
    },
    'settings.toggleSidebarPin': (input) => {
      const current = get();
      const kind = input.kind;
      const entityId = typeof input.id === 'string' ? input.id.trim() : '';
      if ((kind !== 'bot' && kind !== 'flow') || !entityId || entityId.length > 200) {
        throw new HostError('INVALID_INPUT');
      }
      const pins = [...(current.sidebarPins ?? [])];
      const existingIdx = pins.findIndex((p) => p.kind === kind && p.id === entityId);
      if (existingIdx >= 0) {
        pins.splice(existingIdx, 1);
      } else {
        pins.unshift({ kind, id: entityId });
        if (pins.length > MAX_SIDEBAR_PINS) pins.length = MAX_SIDEBAR_PINS;
      }
      store.put<Settings>(STORE_TABLES.settings, { ...current, version: current.version + 1, sidebarPins: pins });
      return snapshot();
    },
    'settings.updateShortcuts': (input) => {
      const raw = input.shortcuts;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new HostError('INVALID_INPUT');
      return updateShortcuts(
        raw as Record<string, unknown>,
        false,
        typeof input.expectedVersion === 'number' ? input.expectedVersion : undefined,
      );
    },
    'settings.updateBehavior': (input) => {
      const raw = input.behavior as Data | undefined;
      if (!raw || typeof raw !== 'object') throw new HostError('INVALID_INPUT');
      let sleepPreventionMode: SleepPreventionMode | undefined;
      if (raw.sleepPreventionMode !== undefined) {
        if (!isSleepPreventionMode(raw.sleepPreventionMode)) {
          throw new HostError('INVALID_INPUT');
        }
        sleepPreventionMode = raw.sleepPreventionMode;
      }
      const preventSleepDuringRuns =
        typeof raw.preventSleepDuringRuns === 'boolean' ? raw.preventSleepDuringRuns : undefined;
      if (hasContradictorySleepPreventionPatch({ sleepPreventionMode, preventSleepDuringRuns })) {
        throw new HostError('INVALID_INPUT');
      }
      return updateBehavior(
        {
          keepRunningInBackground:
            typeof raw.keepRunningInBackground === 'boolean' ? raw.keepRunningInBackground : undefined,
          preventSleepDuringRuns,
          sleepPreventionMode,
          remoteChatContentEnabled:
            typeof raw.remoteChatContentEnabled === 'boolean' ? raw.remoteChatContentEnabled : undefined,
          sshEnabled: typeof raw.sshEnabled === 'boolean' ? raw.sshEnabled : undefined,
          aiAutoReviewEnabled: typeof raw.aiAutoReviewEnabled === 'boolean' ? raw.aiAutoReviewEnabled : undefined,
          statusIslandEnabled: typeof raw.statusIslandEnabled === 'boolean' ? raw.statusIslandEnabled : undefined,
          statusIslandQuietOnFocusedRoute:
            typeof raw.statusIslandQuietOnFocusedRoute === 'boolean' ? raw.statusIslandQuietOnFocusedRoute : undefined,
          backgroundPreCompaction:
            typeof raw.backgroundPreCompaction === 'boolean' ? raw.backgroundPreCompaction : undefined,
          idleSessionAutoArchive:
            typeof raw.idleSessionAutoArchive === 'boolean' ? raw.idleSessionAutoArchive : undefined,
        },
        typeof input.expectedVersion === 'number' ? input.expectedVersion : undefined,
      );
    },
    'settings.setLaunchAtLogin': (input) => {
      if (typeof input.enabled !== 'boolean') throw new HostError('INVALID_INPUT');
      if (!hooks.loginItem) return snapshot();
      hooks.loginItem.setEnabled(input.enabled);
      return snapshot();
    },
    'settings.revealData': (input) => {
      if (!hooks.revealData) throw new HostError('ACTION_UNSUPPORTED');
      const target = input?.target === 'workspaces' ? defaultBotWorkspacesRoot(root) : root;
      mkdirSync(target, { recursive: true, mode: 0o700 });
      hooks.revealData(target);
      return { opened: true, path: target };
    },
    'settings.openLoginItemsSettings': async () => {
      if (!hooks.openLoginItemsSettings) throw new HostError('ACTION_UNSUPPORTED');
      await hooks.openLoginItemsSettings();
      return { opened: true };
    },
    'settings.testNotification': () => {
      const supported = Boolean(hooks.notify?.isSupported());
      if (!supported || !hooks.notify) {
        return { supported: false, shown: false };
      }
      const prefs = get().notifications;
      const t = translateForMain(getLanguage());
      const title = t('main.notifications.testTitle');
      const body =
        prefs.summarize !== false
          ? t('main.notifications.testBodySummaryOn')
          : t('main.notifications.testBodySummaryOff');
      let dispose: (() => void) | undefined;
      dispose = hooks.notify.show({
        title,
        body,
        silent: prefs.sound === false,
        onShow: () => {},
        onFailed: () => {
          if (dispose) activeClosers.delete(dispose);
        },
        onClose: () => {
          if (dispose) activeClosers.delete(dispose);
        },
        onClick: () => {
          if (dispose) activeClosers.delete(dispose);
          navigate('settings/notifications');
        },
      });
      activeClosers.add(dispose);
      return { supported: true, shown: true };
    },
  };

  function resolveEntityName(run?: Run): string | undefined {
    if (!run) return undefined;
    if (run.request.trigger === 'group_message' && run.request.target.groupChatId) {
      const gc = store.get<Item & { name?: string }>(STORE_TABLES.group_chats, run.request.target.groupChatId);
      if (gc?.name) return gc.name;
    }
    const entityTable = run.request.executor.kind === 'flow' ? 'flows' : 'bots';
    const entity = store.get<Item & { name?: string }>(entityTable, run.request.executor.id);
    return entity?.name;
  }

  function resolveAttentionPath(run?: Run): string {
    if (!run) return 'inbox';
    if (run.request.trigger === 'group_message' && run.request.target.groupChatId) {
      return run.request.target.groupSessionId
        ? `groups/${run.request.target.groupChatId}/${run.request.target.groupSessionId}`
        : `groups/${run.request.target.groupChatId}`;
    }
    if (run.request.executor.kind === 'bot') {
      return run.request.target.sessionId
        ? `bots/${run.request.executor.id}/${run.request.target.sessionId}`
        : `bots/${run.request.executor.id}`;
    }
    if (run.request.executor.kind === 'flow') {
      return `flows/${run.request.executor.id}/runs/${run.id}`;
    }
    return 'inbox';
  }

  function buildAttentionNotificationCopy(
    record: AttentionSummary,
    language: DesktopLanguage,
  ): {
    title: string;
    subtitle?: string;
    summaryBody?: string;
    path: string;
  } {
    const run = store.get<Run>(STORE_TABLES.runs, record.runId);
    const entityName = resolveEntityName(run);
    const details = record.details && typeof record.details === 'object' ? record.details : undefined;
    const presentation = extractAttentionPresentation(details);
    const t = translateForMain(language);
    const translateAny = (key: string, params?: Record<string, string | number>) =>
      (t as (k: string, p?: Record<string, string | number>) => string)(key, params);
    const toolLabel =
      typeof details?.toolName === 'string' && details.toolName.trim()
        ? details.toolName.trim()
        : typeof details?.toolLabel === 'string' && details.toolLabel.trim()
          ? details.toolLabel.trim()
          : typeof details?.tool === 'string' && details.tool.trim()
            ? details.tool.trim()
            : undefined;
    const detailText =
      typeof details?.summary === 'string' && details.summary.trim()
        ? details.summary.trim()
        : typeof details?.question === 'string' && details.question.trim()
          ? details.question.trim()
          : typeof details?.prompt === 'string' && details.prompt.trim()
            ? details.prompt.trim()
            : typeof details?.target === 'string' && details.target.trim()
              ? details.target.trim()
              : undefined;
    const intentText = presentation ? resolveLocalizedText(presentation.intentTitle, translateAny) : toolLabel;
    const summaryText = presentation ? resolveLocalizedText(presentation.notification.body, translateAny) : detailText;
    const requesterPrincipalId = run ? resolveRunPrincipalId(run) : OWNER_PRINCIPAL_ID;
    const requesterName =
      record.kind === 'approval' && requesterPrincipalId !== OWNER_PRINCIPAL_ID
        ? createRemoteAclStore(store).resolvePolicy(requesterPrincipalId).displayName
        : undefined;
    const formatted = formatAttentionNotification({
      locale: language,
      kind: record.kind === 'input' ? 'input' : 'approval',
      actorName: presentation?.actorLabel?.trim() || entityName,
      requesterName,
      intentText,
      summaryText,
      isLocationRequest: record.kind === 'input' && details?.type === DEVICE_LOCATION_REQUEST_TYPE,
      maxBodyChars: 140,
    });
    return {
      title: formatted.title,
      ...(formatted.subtitle ? { subtitle: formatted.subtitle } : {}),
      summaryBody: formatted.body,
      path: resolveAttentionPath(run),
    };
  }

  function show(
    id: string,
    kind: 'approval' | 'completion' | 'failure',
    path: string,
    summaryBody?: string,
    customTitle?: string,
    customSubtitle?: string,
  ) {
    if (store.get(STORE_TABLES.notification_deliveries, id)) return;
    const prefs = get().notifications;
    const allowed = primed && prefs[kind] && Boolean(hooks.notify?.isSupported());
    const record = store.put(STORE_TABLES.notification_deliveries, {
      id,
      kind,
      status: allowed ? 'requested' : 'skipped',
    });
    if (!allowed || !hooks.notify) return;
    const t = translateForMain(getLanguage());
    const baseBodyKey =
      kind === 'approval'
        ? 'main.notifications.defaultApproval'
        : kind === 'completion'
          ? 'main.notifications.defaultCompletion'
          : 'main.notifications.defaultFailure';
    const baseBody = t(baseBodyKey);
    const includeSummary = prefs.summarize !== false;
    const cleanSummary =
      includeSummary && summaryBody ? stripMarkdownForNotification(redactOutboundText(summaryBody), 140) : '';
    const title =
      includeSummary && customTitle ? truncateCodePoints(redactOutboundText(customTitle), 80) : t('common.appName');
    const subtitle =
      includeSummary && customSubtitle
        ? truncateCodePoints(redactOutboundText(customSubtitle).replace(/\s+/g, ' ').trim(), 80)
        : undefined;
    const body = cleanSummary || baseBody;
    let dispose: (() => void) | undefined;
    dispose = hooks.notify.show({
      title,
      ...(subtitle ? { subtitle } : {}),
      body,
      silent: prefs.sound === false,
      onShow: () => {
        store.put(STORE_TABLES.notification_deliveries, { ...record, status: 'shown' });
      },
      onFailed: () => {
        store.put(STORE_TABLES.notification_deliveries, { ...record, status: 'failed' });
        if (dispose) activeClosers.delete(dispose);
      },
      onClose: () => {
        if (dispose) activeClosers.delete(dispose);
      },
      onClick: () => {
        if (dispose) activeClosers.delete(dispose);
        navigate(path);
      },
    });
    activeClosers.add(dispose);
  }

  type NotifiableEntity = Item & {
    name?: string;
    notifyPolicy?: FlowNotifyPolicy;
    notificationLevel?: BotNotificationLevel;
  };

  function deliverAttention(record: AttentionSummary, language = getLanguage()) {
    if (record.status !== 'pending') return;
    const deliveryId = `attention:${record.id}`;
    if (store.get(STORE_TABLES.notification_deliveries, deliveryId)) return;
    const copy = buildAttentionNotificationCopy(record, language);
    show(deliveryId, 'approval', copy.path, copy.summaryBody, copy.title, copy.subtitle);
  }

  function deliverRun(
    run: Run,
    opts?: {
      language?: DesktopLanguage;
      quietHours?: QuietHoursConfig;
      entityCache?: Map<string, NotifiableEntity | undefined>;
    },
  ) {
    const deliveryId = `run:${run.id}`;
    if (store.get(STORE_TABLES.notification_deliveries, deliveryId)) return;
    const entityTable = run.request.executor.kind === 'flow' ? STORE_TABLES.flows : STORE_TABLES.bots;
    const cacheKey = `${entityTable}:${run.request.executor.id}`;
    let entity: NotifiableEntity | undefined;
    if (opts?.entityCache?.has(cacheKey)) {
      entity = opts.entityCache.get(cacheKey);
    } else {
      entity = store.get<NotifiableEntity>(entityTable, run.request.executor.id);
      opts?.entityCache?.set(cacheKey, entity);
    }
    const decision = evaluateRunNotification(run, {
      flowNotifyPolicy: run.request.executor.kind === 'flow' ? entity?.notifyPolicy : undefined,
      botNotificationLevel: run.request.executor.kind === 'bot' ? entity?.notificationLevel : undefined,
      quietHours: opts?.quietHours ?? get().quietHours,
    });
    if (!decision.deliver || !decision.kind) return;
    const language = opts?.language ?? getLanguage();
    const isGroup = Boolean(run.request.target.groupChatId);
    const entityKind: 'bot' | 'flow' | 'group' = isGroup
      ? 'group'
      : run.request.executor.kind === 'flow'
        ? 'flow'
        : 'bot';
    const entityName = isGroup ? (resolveEntityName(run) ?? entity?.name) : entity?.name;
    const contextLabels = resolveRunContextLabels(store, run);
    const formatted = formatRunNotification({
      locale: language,
      entityKind,
      entityName,
      senderBotName: isGroup ? (entity?.name ?? contextLabels.senderBotName) : undefined,
      scheduleName: contextLabels.scheduleName,
      proactiveLabel: contextLabels.proactiveLabel,
      status: decision.kind === 'failure' ? 'failed' : 'succeeded',
      rawSummary: run.text,
      rawError: typeof run.error === 'string' && run.error.trim() ? run.error.trim() : undefined,
      maxBodyChars: 140,
    });
    const targetPath =
      run.request.trigger === 'group_message' && run.request.target.groupChatId
        ? run.request.target.groupSessionId
          ? `groups/${run.request.target.groupChatId}/${run.request.target.groupSessionId}`
          : `groups/${run.request.target.groupChatId}`
        : run.request.executor.kind === 'bot' && run.request.target.sessionId
          ? `bots/${run.request.executor.id}/${run.request.target.sessionId}`
          : `runs/${run.id}`;
    show(deliveryId, decision.kind, targetPath, formatted.body, formatted.title, formatted.subtitle);
  }

  function deliver() {
    const language = getLanguage();
    for (const record of queryPendingAttentionRecords<AttentionSummary>(store)) {
      deliverAttention(record, language);
    }
    const quietHours = get().quietHours;
    const entityCache = new Map<string, NotifiableEntity | undefined>();
    for (const run of queryRecentUndeliveredTerminalRuns(store, 200)) {
      deliverRun(run, { language, quietHours, entityCache });
    }
    primed = true;
  }

  return {
    handlers,
    deliver,
    deliverRun,
    deliverAttention,
    notifyBriefing(params: {
      key: string;
      botId: string;
      botName?: string;
      sessionId: string;
      count?: number;
      title: string;
      body: string;
    }) {
      const formatted = formatRunNotification({
        locale: getLanguage(),
        entityKind: 'bot',
        entityName: params.botName,
        briefingTitle: params.title,
        briefingCount: params.count,
        status: 'succeeded',
        rawSummary: params.body,
        maxBodyChars: 140,
      });
      show(
        params.key,
        'completion',
        `bots/${params.botId}/${params.sessionId}`,
        formatted.body,
        formatted.title,
        formatted.subtitle,
      );
    },
    notifySecurityEvent(params: { title: string; body: string; path: string }) {
      if (!hooks.notify?.isSupported()) return;
      const prefs = get().notifications;
      const title = redactOutboundText(params.title).replace(/\s+/g, ' ').trim().slice(0, 80);
      const body = redactOutboundText(params.body).replace(/\s+/g, ' ').trim().slice(0, 180);
      if (!title || !body) return;
      let dispose: (() => void) | undefined;
      let closed = false;
      const cleanup = () => {
        closed = true;
        if (dispose) activeClosers.delete(dispose);
      };
      dispose = hooks.notify.show({
        title,
        body,
        silent: prefs.sound === false,
        onShow: () => {},
        onFailed: cleanup,
        onClose: cleanup,
        onClick: () => {
          cleanup();
          navigate(params.path);
        },
      });
      if (!closed) activeClosers.add(dispose);
    },
    get,
    getQuietHours: () => get().quietHours ?? DEFAULT_QUIET_HOURS,
    snapshot,
    getBehavior,
    getLanguage,
    setLanguage(next: DesktopLanguage) {
      runtimeLanguage = next;
    },
    applyLanguage,
    updateNotifications,
    updateShortcuts,
    updateBehavior,
    resetSection,
    close() {
      for (const closeFn of activeClosers) {
        try {
          closeFn();
        } catch {
          // Ignore platform notification cleanup errors on shutdown.
        }
      }
      activeClosers.clear();
    },
  };
}
