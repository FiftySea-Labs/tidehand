import type { Data, Handler, Handlers } from '../../shared/host';
import type { RuntimesInventoryResponse } from '../../shared/model-runtimes';
import { providerPreset } from '../../shared/provider-presets';
import type {
  OverviewAttentionItem,
  OverviewAttentionSeverity,
  SettingsOverviewSnapshot,
} from '../../shared/settings-overview';
import type { UsageDashboardDto } from '../../shared/usage';

export interface SettingsOverviewDeps {
  getModelsDirectory?: () => Data | undefined;
  getRuntimesInventory?: () => Promise<RuntimesInventoryResponse | undefined>;
  getChannels?: () => Data[] | undefined;
  getWebhooks?: () => Data[] | undefined;
  getRemoteState?: () => Promise<Data | undefined>;
  getMcpServers?: () => Data[] | undefined;
  getSkills?: () => Data[] | undefined;
  getApprovalRules?: () => Data[] | undefined;
  getBrowserSettings?: () => Data | undefined;
  getComputerUseSettings?: () => Data | undefined;
  getUpdatesState?: () => Data | undefined;
  getDesktopSettings?: () => Data | undefined;
  getSystemPermissions?: () => Promise<{ attentionCount?: number } | undefined>;
  getBots?: () => Data[] | undefined;
  getGroupChats?: () => Data[] | undefined;
  getFlows?: () => Data[] | undefined;
  getSchedules?: () => Data | undefined;
  getUsage7d?: () => Promise<UsageDashboardDto | undefined>;
  getAppVersion?: () => { version: string; gitCommit?: string };
  onWarn?: (domain: string, error: unknown) => void;
  /** Per-domain async timeout in milliseconds (defaults to 6000ms). */
  domainTimeoutMs?: number;
}

const DEFAULT_OVERVIEW_DOMAIN_TIMEOUT_MS = 6_000;

const SEVERITY_ORDER: Record<OverviewAttentionSeverity, number> = {
  error: 0,
  warning: 1,
  info: 2,
};

async function safeCollect<T>(
  domain: string,
  fn: (() => T | Promise<T>) | undefined,
  onWarn?: (domain: string, error: unknown) => void,
  timeoutMs = DEFAULT_OVERVIEW_DOMAIN_TIMEOUT_MS,
): Promise<T | undefined> {
  if (!fn) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const task = Promise.resolve().then(() => fn());
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      return await task;
    }
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Settings overview domain "${domain}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
    });
    return await Promise.race([task, timedOut]);
  } catch (error) {
    onWarn?.(domain, error);
    return undefined;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function asArray(value: unknown): Data[] {
  if (Array.isArray(value)) return value as Data[];
  if (value && typeof value === 'object' && Array.isArray((value as Data).items)) {
    return (value as { items: Data[] }).items;
  }
  return [];
}

function resolveDefaultModelLabel(directory: Data | undefined): string | undefined {
  if (!directory) return undefined;
  const selection = directory.selection as Data | undefined;
  if (!selection || typeof selection !== 'object') return undefined;
  const kind = selection.kind;
  if (kind === 'direct') {
    const modelId = typeof selection.modelId === 'string' ? selection.modelId : undefined;
    const connectionId = typeof selection.connectionId === 'string' ? selection.connectionId : undefined;
    const models = asArray(directory.models);
    const found = models.find((item) => item.id === modelId && (!connectionId || item.connectionId === connectionId));
    if (found) {
      const overrides = found.overrides as Data | undefined;
      return String(overrides?.name ?? found.name ?? found.modelKey ?? modelId ?? '');
    }
    return modelId;
  }
  if (kind === 'modelRoute' || kind === 'providerRoute') {
    const routeId = typeof selection.routeId === 'string' ? selection.routeId : undefined;
    const routes = asArray(directory.routes);
    const route = routes.find((item) => item.id === routeId);
    return route ? String(route.name ?? routeId ?? '') : routeId;
  }
  return undefined;
}

function isLoopbackBaseUrl(raw: unknown): boolean {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  try {
    const hostname = new URL(raw).hostname.toLowerCase();
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]';
  } catch {
    return false;
  }
}

/**
 * Standard API providers (`kind === 'pi'`) omit `authMode` when persisted via
 * `models.saveConnection`, so any non-local `pi` connection without stored
 * credentials requires an API key alongside explicit `authMode === 'api-key'` rows.
 */
function connectionRequiresApiKey(conn: Data): boolean {
  if (conn.authMode === 'api-key') return true;
  if (conn.kind !== 'pi') return false;
  if (conn.authMode === 'local' || conn.authMode === 'free') return false;
  if (typeof conn.presetId === 'string' && providerPreset(conn.presetId)?.local) return false;
  if (isLoopbackBaseUrl(conn.baseUrl)) return false;
  return true;
}

function resolveAffectedBotNames(connectionId: string, bots: Data[], defaultSelection: Data | undefined): string[] {
  const defaultUsesConnection = defaultSelection?.kind === 'direct' && defaultSelection.connectionId === connectionId;
  const names: string[] = [];
  for (const bot of bots) {
    if (bot.archived === true) continue;
    const sel = bot.selection as Data | undefined;
    const usesDirect = sel?.kind === 'direct' && sel.connectionId === connectionId;
    const inheritsDefault = !sel && defaultUsesConnection;
    if (usesDirect || inheritsDefault) {
      names.push(String(bot.name ?? bot.id ?? ''));
    }
  }
  return names;
}

/**
 * Read-only health & workspace snapshot aggregator for Settings -> Overview.
 * Each domain is collected defensively with zero external network probes and
 * zero secret material in the returned payload.
 */
export function createSettingsOverviewService(deps: SettingsOverviewDeps): { handlers: Handlers } {
  const domainTimeoutMs = deps.domainTimeoutMs ?? DEFAULT_OVERVIEW_DOMAIN_TIMEOUT_MS;
  const getOverview: Handler = async (input) => {
    const includeUsage7d = input.includeUsage7d !== false;
    const onWarn = deps.onWarn;

    const [
      modelsDir,
      runtimesInv,
      channelsRaw,
      webhooksRaw,
      remoteState,
      mcpServersRaw,
      skillsRaw,
      approvalRulesRaw,
      browserSettings,
      computerSettings,
      updatesState,
      desktopSettings,
      systemPermissionsSnap,
      botsRaw,
      groupChatsRaw,
      flowsRaw,
      schedulesRaw,
      usageDashboard,
    ] = await Promise.all([
      safeCollect('models', deps.getModelsDirectory, onWarn, domainTimeoutMs),
      safeCollect('runtimes', deps.getRuntimesInventory, onWarn, domainTimeoutMs),
      safeCollect('channels', deps.getChannels, onWarn, domainTimeoutMs),
      safeCollect('webhooks', deps.getWebhooks, onWarn, domainTimeoutMs),
      safeCollect('remote', deps.getRemoteState, onWarn, domainTimeoutMs),
      safeCollect('mcp', deps.getMcpServers, onWarn, domainTimeoutMs),
      safeCollect('skills', deps.getSkills, onWarn, domainTimeoutMs),
      safeCollect('approvalRules', deps.getApprovalRules, onWarn, domainTimeoutMs),
      safeCollect('browser', deps.getBrowserSettings, onWarn, domainTimeoutMs),
      safeCollect('computerUse', deps.getComputerUseSettings, onWarn, domainTimeoutMs),
      safeCollect('updates', deps.getUpdatesState, onWarn, domainTimeoutMs),
      safeCollect('settings', deps.getDesktopSettings, onWarn, domainTimeoutMs),
      safeCollect('systemPermissions', deps.getSystemPermissions, onWarn, domainTimeoutMs),
      safeCollect('bots', deps.getBots, onWarn, domainTimeoutMs),
      safeCollect('groupChats', deps.getGroupChats, onWarn, domainTimeoutMs),
      safeCollect('flows', deps.getFlows, onWarn, domainTimeoutMs),
      safeCollect('schedules', deps.getSchedules, onWarn, domainTimeoutMs),
      includeUsage7d ? safeCollect('usage', deps.getUsage7d, onWarn, domainTimeoutMs) : Promise.resolve(undefined),
    ]);

    const attention: OverviewAttentionItem[] = [];
    const bots = asArray(botsRaw);
    const activeBots = bots.filter((item) => item.archived !== true);
    const groupChats = asArray(groupChatsRaw).filter((item) => item.archived !== true);
    const flows = asArray(flowsRaw).filter((item) => item.archived !== true);

    // 1. Models & credentials health
    const connections = asArray(modelsDir?.connections).filter((item) => item.removed !== true);
    const enabledConnections = connections.filter((item) => item.enabled === true);
    const activeConnections = enabledConnections.filter((item) => item.disconnected !== true);
    const activeConnIds = new Set(activeConnections.map((item) => String(item.id ?? '')));
    const usableModels = asArray(modelsDir?.models).filter(
      (item) =>
        activeConnIds.has(String(item.connectionId ?? '')) &&
        item.available !== false &&
        item.disabled !== true &&
        item.hidden !== true,
    );
    const routes = asArray(modelsDir?.routes).filter((item) => item.removed !== true && item.enabled !== false);
    const defaultBotSelection = (modelsDir?.botSelection ?? modelsDir?.selection) as Data | undefined;
    const missingCredentialConnectionIds: string[] = [];

    if (enabledConnections.length === 0) {
      attention.push({
        id: 'model_no_provider',
        code: 'model_no_provider',
        severity: 'error',
        target: { placeId: 'models', action: 'add' },
        params: {},
        quickAction: { kind: 'open_settings' },
      });
    } else {
      for (const conn of enabledConnections) {
        const connId = String(conn.id ?? '');
        const connName = String(conn.name ?? conn.presetId ?? conn.kind ?? connId);
        const affectedBots = resolveAffectedBotNames(connId, activeBots, defaultBotSelection);
        const isMissingApiKey = connectionRequiresApiKey(conn) && conn.hasCredential === false;
        const isAuthBroken = conn.disconnected === true || conn.authStatus === 'failed';

        if (isMissingApiKey) {
          missingCredentialConnectionIds.push(connId);
          attention.push({
            id: `model_missing_credential:${connId}`,
            code: 'model_missing_credential',
            severity: affectedBots.length > 0 ? 'error' : 'warning',
            target: { placeId: 'models', focusEntityId: connId, action: 'focus_credential' },
            params: {
              providerName: connName,
              affectedBots: affectedBots.slice(0, 3),
              affectedCount: affectedBots.length,
            },
            quickAction: { kind: 'open_settings' },
          });
        } else if (isAuthBroken) {
          attention.push({
            id: `model_auth_expired:${connId}`,
            code: 'model_auth_expired',
            severity: 'error',
            target: { placeId: 'models', focusEntityId: connId },
            params: {
              providerName: connName,
              affectedBots: affectedBots.slice(0, 3),
              affectedCount: affectedBots.length,
            },
            quickAction: { kind: 'open_settings' },
          });
        }
      }
    }

    // 2. Runtimes inventory (cached snapshot only, zero remote checks)
    const runtimeTools = runtimesInv?.tools ?? [];
    const readyTools = runtimeTools.filter((tool) => tool.group === 'harness' && tool.source !== 'missing');
    const updatableTools = runtimeTools.filter((tool) => tool.updateAvailable === true);
    const enabledRuntimeIds = new Set<string>();
    for (const conn of enabledConnections) {
      if (typeof conn.kind === 'string' && conn.kind) enabledRuntimeIds.add(conn.kind);
      if (typeof conn.pluginEngineId === 'string' && conn.pluginEngineId) enabledRuntimeIds.add(conn.pluginEngineId);
    }
    const missingRequiredTools = runtimeTools.filter(
      (tool) => tool.group === 'harness' && tool.source === 'missing' && enabledRuntimeIds.has(tool.id),
    );

    for (const tool of missingRequiredTools) {
      attention.push({
        id: `runtime_missing_required:${tool.id}`,
        code: 'runtime_missing_required',
        severity: 'error',
        target: { placeId: 'runtimes', anchorId: `runtimes.tool.${tool.id}`, fallbackAnchorId: 'runtimes.list' },
        params: { runtimeName: tool.displayName, runtimeId: tool.id },
        quickAction: { kind: 'open_settings' },
      });
    }

    if (updatableTools.length > 0) {
      attention.push({
        id: 'runtime_updates_available',
        code: 'runtime_updates_available',
        severity: 'info',
        target: { placeId: 'runtimes', anchorId: 'runtimes.list' },
        params: {
          count: updatableTools.length,
          names: updatableTools.map((tool) => tool.displayName).slice(0, 3),
        },
        quickAction: { kind: 'update_all_runtimes' },
      });
    }

    // 3. IM Channels & Webhooks
    const channels = asArray(channelsRaw);
    const enabledChannels = channels.filter((item) => item.enabled === true);
    const connectedChannels = enabledChannels.filter((item) => item.status === 'connected');
    const erroredChannels = enabledChannels.filter(
      (item) => item.status === 'error' || item.status === 'conflict' || item.status === 'offline',
    );
    const connectedPlatforms = Array.from(
      new Set(connectedChannels.map((item) => String(item.platform ?? '')).filter(Boolean)),
    );
    const webhooks = asArray(webhooksRaw);
    const enabledWebhooksCount = webhooks.filter((item) => item.enabled === true).length;

    for (const ch of erroredChannels) {
      const chId = String(ch.id ?? '');
      const chVersion = typeof ch.version === 'number' && Number.isFinite(ch.version) ? ch.version : 1;
      attention.push({
        id: `channel_disconnected:${chId}`,
        code: 'channel_disconnected',
        severity: ch.status === 'error' || ch.status === 'conflict' ? 'error' : 'warning',
        target: { placeId: 'channels', anchorId: `channels.item.${chId}`, fallbackAnchorId: 'channels.list' },
        params: {
          channelName: String(ch.name ?? ch.platform ?? chId),
          platform: String(ch.platform ?? ''),
          status: String(ch.status ?? 'offline'),
          ...(typeof ch.errorCode === 'string' && ch.errorCode ? { errorCode: ch.errorCode } : {}),
        },
        quickAction: { kind: 'reconnect_channel', channelId: chId, channelVersion: chVersion },
      });
    }

    // 4. Remote access & pending pairings
    const remoteSettingsObj = (remoteState?.settings ?? {}) as Data;
    const remoteEnabled = remoteSettingsObj.enabled === true;
    const relayObj = (remoteState?.relay ?? {}) as Data;
    const lanObj = (remoteState?.lan ?? {}) as Data;
    const relayModeRaw = String(relayObj.mode ?? remoteSettingsObj.relayMode ?? 'off');
    const relayConnected = relayObj.status === 'online';
    const lanListening = lanObj.listening === true;
    const activeRemoteConns = asArray(remoteState?.activeConnections);
    const lanDevicesCount = activeRemoteConns.filter((item) => item.route === 'lan' || item.route === 'overlay').length;
    const relayDevicesCount = activeRemoteConns.filter((item) => item.route === 'relay').length;
    const pendingPairings = asArray(remoteState?.pendingPairings);

    const remoteMode: SettingsOverviewSnapshot['remote']['mode'] = !remoteEnabled
      ? 'off'
      : relayModeRaw === 'lan_only'
        ? 'lan'
        : lanListening
          ? 'both'
          : 'relay';

    if (pendingPairings.length > 0) {
      attention.push({
        id: 'remote_pending_pairing',
        code: 'remote_pending_pairing',
        severity: 'warning',
        target: { placeId: 'remote', anchorId: 'remote.pairing', fallbackAnchorId: 'remote.access' },
        params: { count: pendingPairings.length },
        quickAction: { kind: 'open_settings' },
      });
    }

    // 5. Capabilities & permissions
    const mcpServers = asArray(mcpServersRaw);
    const connectedMcpCount = mcpServers.filter((item) => item.enabled === true && item.status === 'ready').length;
    const errorMcpCount = mcpServers.filter((item) => {
      if (item.enabled !== true || typeof item.status !== 'string' || !item.status) return false;
      return item.status !== 'ready' && item.status !== 'configured' && item.status !== 'removed';
    }).length;
    const enabledSkillsCount = asArray(skillsRaw).filter((item) => item.enabled === true).length;
    const approvalRulesCount = asArray(approvalRulesRaw).length;
    const browserEnabled = browserSettings?.enabled === true;
    const computerUseEnabled = computerSettings?.enabled === true;

    // 6. Updates & macOS login item approval
    const versionInfo = deps.getAppVersion?.() ?? { version: '0.1.0' };
    const updateStatus = String(updatesState?.status ?? 'idle');
    const downloadedRelease = updatesState?.downloadedRelease as Data | undefined;
    const availableRelease = updatesState?.availableRelease as Data | undefined;
    const availableVersion =
      (typeof downloadedRelease?.version === 'string' && downloadedRelease.version) ||
      (typeof availableRelease?.version === 'string' && availableRelease.version) ||
      undefined;

    if (updateStatus === 'downloaded' || updateStatus === 'available') {
      attention.push({
        id: 'app_update_ready',
        code: 'app_update_ready',
        severity: 'info',
        target: { placeId: 'updates', anchorId: 'updates.status' },
        params: {
          status: updateStatus,
          ...(availableVersion ? { version: availableVersion } : {}),
        },
        quickAction: updateStatus === 'downloaded' ? { kind: 'install_app_update' } : { kind: 'open_settings' },
      });
    }

    const loginItem = desktopSettings?.loginItem as Data | undefined;
    if (loginItem?.requiresApproval === true) {
      attention.push({
        id: 'login_item_approval',
        code: 'login_item_approval',
        severity: 'warning',
        target: { placeId: 'general', anchorId: 'general.launchAtLogin' },
        params: {},
        quickAction: { kind: 'open_login_items' },
      });
    }

    const missingOsPermCount =
      typeof systemPermissionsSnap?.attentionCount === 'number' ? systemPermissionsSnap.attentionCount : 0;
    if (missingOsPermCount > 0) {
      attention.push({
        id: 'system_permission_missing',
        code: 'system_permission_missing',
        severity: 'warning',
        target: { placeId: 'permissions', subTab: 'system', anchorId: 'permissions.systemPermissions' },
        params: { count: missingOsPermCount },
        quickAction: { kind: 'open_settings' },
      });
    }

    // 7. Workspace schedules
    const scheduleRules = asArray((schedulesRaw as Data | undefined)?.rules).filter(
      (rule) => rule.enabled === true && rule.deleted !== true,
    );
    const upcomingRules = scheduleRules
      .filter((rule) => typeof rule.nextAt === 'number' && Number.isFinite(rule.nextAt))
      .sort((a, b) => Number(a.nextAt) - Number(b.nextAt));
    const soonest = upcomingRules[0];

    // 8. Usage 7d summary & budget alert
    let usage7d: SettingsOverviewSnapshot['usage7d'];
    if (usageDashboard) {
      const series = Array.isArray(usageDashboard.series?.points) ? usageDashboard.series.points : [];
      const last7 = series.slice(-7);
      const dailyTokens = last7.map((point) => Math.max(0, Number(point.totalTokens ?? 0)));
      const dailyLabels = last7.map((point) => String(point.label ?? point.startDay ?? ''));
      while (dailyTokens.length < 7) {
        dailyTokens.unshift(0);
        dailyLabels.unshift('');
      }
      const budget = usageDashboard.budgetStatus;
      let budgetAlert: 'warning' | 'exceeded' | undefined;
      if (budget?.dailyState === 'exceeded' || budget?.monthlyState === 'exceeded') {
        budgetAlert = 'exceeded';
      } else if (budget?.dailyState === 'warning' || budget?.monthlyState === 'warning') {
        budgetAlert = 'warning';
      }

      if (budgetAlert) {
        attention.push({
          id: 'usage_budget_alert',
          code: 'usage_budget_alert',
          severity: budgetAlert === 'exceeded' ? 'error' : 'warning',
          target: { placeId: 'usage', anchorId: 'usage.budget', fallbackAnchorId: 'usage.summary' },
          params: { state: budgetAlert },
          quickAction: { kind: 'open_settings' },
        });
      }

      usage7d = {
        totalTokens: Math.max(0, Number(usageDashboard.totals?.totalTokens ?? 0)),
        todayTokens: Math.max(0, Number(usageDashboard.totals?.todayTokens ?? 0)),
        apiCostUsd: Math.max(0, Number(usageDashboard.totals?.apiCostUsd ?? 0)),
        currency: usageDashboard.preferences?.currency === 'CNY' ? 'CNY' : 'USD',
        dailyTokens,
        dailyLabels,
        ...(budgetAlert ? { budgetAlert } : {}),
      };
    }

    attention.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);

    const snapshot: SettingsOverviewSnapshot = {
      generatedAt: Date.now(),
      hostScope: 'local',
      attention,
      models: {
        activeConnectionsCount: activeConnections.length,
        usableModelsCount: usableModels.length,
        routesCount: routes.length,
        ...(resolveDefaultModelLabel(modelsDir) ? { defaultModelLabel: resolveDefaultModelLabel(modelsDir) } : {}),
        missingCredentialConnectionIds,
      },
      runtimes: {
        readyCount: readyTools.length,
        missingRequiredCount: missingRequiredTools.length,
        updatesAvailableCount: updatableTools.length,
        updatableIds: updatableTools.map((tool) => tool.id),
        readyNames: readyTools.map((tool) => tool.displayName),
        ...(typeof runtimesInv?.checkedAt === 'number' ? { checkedAt: runtimesInv.checkedAt } : {}),
      },
      channels: {
        totalEnabled: enabledChannels.length,
        connectedCount: connectedChannels.length,
        errorCount: erroredChannels.length,
        connectedPlatforms,
        enabledWebhooksCount,
      },
      remote: {
        enabled: remoteEnabled,
        mode: remoteMode,
        connectedDevicesCount: activeRemoteConns.length,
        lanDevicesCount,
        relayDevicesCount,
        pendingPairingsCount: pendingPairings.length,
        lanListening,
        relayConnected,
      },
      capabilities: {
        connectedMcpCount,
        errorMcpCount,
        enabledSkillsCount,
        approvalRulesCount,
        browserEnabled,
        computerUseEnabled,
      },
      updates: {
        currentVersion: versionInfo.version,
        ...(versionInfo.gitCommit ? { gitCommit: versionInfo.gitCommit } : {}),
        status: updateStatus,
        ...(availableVersion ? { availableVersion } : {}),
      },
      workspace: {
        activeBotsCount: activeBots.length,
        groupChatsCount: groupChats.length,
        activeFlowsCount: flows.length,
        activeSchedulesCount: scheduleRules.length,
        ...(typeof soonest?.nextAt === 'number' ? { nextScheduleAt: soonest.nextAt } : {}),
        ...(typeof soonest?.name === 'string' && soonest.name ? { nextScheduleName: soonest.name } : {}),
      },
      ...(usage7d ? { usage7d } : {}),
    };

    return snapshot;
  };

  return {
    handlers: {
      'settings.getOverview': getOverview,
    },
  };
}
