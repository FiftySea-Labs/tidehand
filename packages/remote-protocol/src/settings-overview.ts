/**
 * Read-only, zero-secret host settings health overview DTO and pure formatting
 * helpers shared across the remote protocol boundary (owner-only capability
 * `settings-overview-v1`).
 */

export const SETTINGS_OVERVIEW_CAPABILITY = 'settings-overview-v1' as const;

export type RemoteOverviewAttentionSeverity = 'error' | 'warning' | 'info';

export type RemoteOverviewAttentionCode =
  | 'model_no_provider'
  | 'model_missing_credential'
  | 'model_auth_expired'
  | 'channel_disconnected'
  | 'runtime_updates_available'
  | 'runtime_missing_required'
  | 'app_update_ready'
  | 'login_item_approval'
  | 'usage_budget_alert'
  | 'remote_pending_pairing'
  | 'system_permission_missing';

export interface RemoteOverviewAttentionItem {
  id: string;
  code: RemoteOverviewAttentionCode;
  severity: RemoteOverviewAttentionSeverity;
  params: Record<string, string | number | boolean | readonly string[]>;
}

export interface RemoteSettingsOverviewSnapshot {
  generatedAt: number;
  attention: RemoteOverviewAttentionItem[];
  models: {
    activeConnectionsCount: number;
    usableModelsCount: number;
    routesCount: number;
    defaultModelLabel?: string;
    missingCredentialConnectionIds: string[];
  };
  runtimes: {
    readyCount: number;
    missingRequiredCount: number;
    updatesAvailableCount: number;
  };
  channels: {
    totalEnabled: number;
    connectedCount: number;
    errorCount: number;
    enabledWebhooksCount: number;
  };
  remote: {
    enabled: boolean;
    mode: 'off' | 'lan' | 'relay' | 'both';
    connectedDevicesCount: number;
    lanDevicesCount: number;
    relayDevicesCount: number;
    pendingPairingsCount: number;
    lanListening: boolean;
    relayConnected: boolean;
  };
  capabilities: {
    connectedMcpCount: number;
    errorMcpCount: number;
    enabledSkillsCount: number;
    approvalRulesCount: number;
    browserEnabled: boolean;
    computerUseEnabled: boolean;
  };
  updates: {
    currentVersion: string;
    status: string;
    availableVersion?: string;
  };
  workspace: {
    activeBotsCount: number;
    groupChatsCount: number;
    activeFlowsCount: number;
    activeSchedulesCount: number;
  };
  usage7d?: {
    totalTokens: number;
    todayTokens: number;
    apiCostUsd: number;
    currency: 'USD' | 'CNY';
    budgetAlert?: 'warning' | 'exceeded';
  };
}

const KNOWN_ATTENTION_CODES = new Set<RemoteOverviewAttentionCode>([
  'model_no_provider',
  'model_missing_credential',
  'model_auth_expired',
  'channel_disconnected',
  'runtime_updates_available',
  'runtime_missing_required',
  'app_update_ready',
  'login_item_approval',
  'usage_budget_alert',
  'remote_pending_pairing',
  'system_permission_missing',
]);

const CNY_PER_USD = 7.2;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/**
 * Validates and normalizes a `settings.getOverview` RPC payload returned by a
 * paired desktop host so mobile screens degrade gracefully across versions.
 */
export function parseRemoteSettingsOverview(raw: unknown): RemoteSettingsOverviewSnapshot | null {
  const root = asRecord(raw);
  if (!root) return null;
  const models = asRecord(root.models);
  const runtimes = asRecord(root.runtimes);
  const channels = asRecord(root.channels);
  const remote = asRecord(root.remote);
  const capabilities = asRecord(root.capabilities);
  const updates = asRecord(root.updates);
  const workspace = asRecord(root.workspace);
  if (!models || !runtimes || !channels || !remote || !capabilities || !updates || !workspace) {
    return null;
  }

  const attentionRaw = Array.isArray(root.attention) ? root.attention : [];
  const attention: RemoteOverviewAttentionItem[] = [];
  for (const entry of attentionRaw) {
    const rec = asRecord(entry);
    if (!rec || typeof rec.id !== 'string' || typeof rec.code !== 'string') continue;
    if (!KNOWN_ATTENTION_CODES.has(rec.code as RemoteOverviewAttentionCode)) continue;
    const severity =
      rec.severity === 'error' || rec.severity === 'warning' || rec.severity === 'info' ? rec.severity : 'info';
    const params = asRecord(rec.params) ?? {};
    attention.push({
      id: rec.id,
      code: rec.code as RemoteOverviewAttentionCode,
      severity,
      params: params as RemoteOverviewAttentionItem['params'],
    });
  }

  const usageRaw = asRecord(root.usage7d);
  const usage7d: RemoteSettingsOverviewSnapshot['usage7d'] = usageRaw
    ? {
        totalTokens: Math.max(0, asNumber(usageRaw.totalTokens)),
        todayTokens: Math.max(0, asNumber(usageRaw.todayTokens)),
        apiCostUsd: Math.max(0, asNumber(usageRaw.apiCostUsd)),
        currency: usageRaw.currency === 'CNY' ? 'CNY' : 'USD',
        ...(usageRaw.budgetAlert === 'warning' || usageRaw.budgetAlert === 'exceeded'
          ? { budgetAlert: usageRaw.budgetAlert }
          : {}),
      }
    : undefined;

  const modeRaw = remote.mode;
  const mode: RemoteSettingsOverviewSnapshot['remote']['mode'] =
    modeRaw === 'lan' || modeRaw === 'relay' || modeRaw === 'both' || modeRaw === 'off' ? modeRaw : 'off';

  return {
    generatedAt: asNumber(root.generatedAt, Date.now()),
    attention,
    models: {
      activeConnectionsCount: Math.max(0, asNumber(models.activeConnectionsCount)),
      usableModelsCount: Math.max(0, asNumber(models.usableModelsCount)),
      routesCount: Math.max(0, asNumber(models.routesCount)),
      ...(typeof models.defaultModelLabel === 'string' && models.defaultModelLabel
        ? { defaultModelLabel: models.defaultModelLabel }
        : {}),
      missingCredentialConnectionIds: Array.isArray(models.missingCredentialConnectionIds)
        ? models.missingCredentialConnectionIds.filter((id): id is string => typeof id === 'string')
        : [],
    },
    runtimes: {
      readyCount: Math.max(0, asNumber(runtimes.readyCount)),
      missingRequiredCount: Math.max(0, asNumber(runtimes.missingRequiredCount)),
      updatesAvailableCount: Math.max(0, asNumber(runtimes.updatesAvailableCount)),
    },
    channels: {
      totalEnabled: Math.max(0, asNumber(channels.totalEnabled)),
      connectedCount: Math.max(0, asNumber(channels.connectedCount)),
      errorCount: Math.max(0, asNumber(channels.errorCount)),
      enabledWebhooksCount: Math.max(0, asNumber(channels.enabledWebhooksCount)),
    },
    remote: {
      enabled: remote.enabled === true,
      mode,
      connectedDevicesCount: Math.max(0, asNumber(remote.connectedDevicesCount)),
      lanDevicesCount: Math.max(0, asNumber(remote.lanDevicesCount)),
      relayDevicesCount: Math.max(0, asNumber(remote.relayDevicesCount)),
      pendingPairingsCount: Math.max(0, asNumber(remote.pendingPairingsCount)),
      lanListening: remote.lanListening === true,
      relayConnected: remote.relayConnected === true,
    },
    capabilities: {
      connectedMcpCount: Math.max(0, asNumber(capabilities.connectedMcpCount)),
      errorMcpCount: Math.max(0, asNumber(capabilities.errorMcpCount)),
      enabledSkillsCount: Math.max(0, asNumber(capabilities.enabledSkillsCount)),
      approvalRulesCount: Math.max(0, asNumber(capabilities.approvalRulesCount)),
      browserEnabled: capabilities.browserEnabled === true,
      computerUseEnabled: capabilities.computerUseEnabled === true,
    },
    updates: {
      currentVersion: typeof updates.currentVersion === 'string' ? updates.currentVersion : '0.1.0',
      status: typeof updates.status === 'string' ? updates.status : 'idle',
      ...(typeof updates.availableVersion === 'string' && updates.availableVersion
        ? { availableVersion: updates.availableVersion }
        : {}),
    },
    workspace: {
      activeBotsCount: Math.max(0, asNumber(workspace.activeBotsCount)),
      groupChatsCount: Math.max(0, asNumber(workspace.groupChatsCount)),
      activeFlowsCount: Math.max(0, asNumber(workspace.activeFlowsCount)),
      activeSchedulesCount: Math.max(0, asNumber(workspace.activeSchedulesCount)),
    },
    ...(usage7d ? { usage7d } : {}),
  };
}

export function formatOverviewTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  if (value < 1_000) return String(Math.round(value));
  if (value < 1_000_000) {
    const k = value / 1_000;
    return `${k >= 100 ? k.toFixed(0) : k.toFixed(1)}K`;
  }
  const m = value / 1_000_000;
  return `${m >= 100 ? m.toFixed(1) : m.toFixed(2)}M`;
}

export function formatOverviewCost(apiCostUsd: number, currency: 'USD' | 'CNY' = 'USD'): string {
  if (!Number.isFinite(apiCostUsd) || apiCostUsd <= 0) {
    return currency === 'CNY' ? '¥0.00' : '$0.00';
  }
  const symbol = currency === 'CNY' ? '¥' : '$';
  const converted = currency === 'CNY' ? apiCostUsd * CNY_PER_USD : apiCostUsd;
  if (converted < 0.01) return `<${symbol}0.01`;
  if (converted < 1_000) return `${symbol}${converted.toFixed(2)}`;
  return `${symbol}${Math.round(converted).toLocaleString()}`;
}
