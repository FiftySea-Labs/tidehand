import type { SettingsPlaceId } from './settings-places';

export type OverviewAttentionSeverity = 'error' | 'warning' | 'info';

export type OverviewAttentionCode =
  | 'model_no_provider'
  | 'model_missing_credential'
  | 'model_auth_expired'
  | 'channel_disconnected'
  | 'runtime_updates_available'
  | 'runtime_missing_required'
  | 'app_update_ready'
  | 'login_item_approval'
  | 'system_permission_missing'
  | 'usage_budget_alert'
  | 'remote_pending_pairing';

/**
 * Structured navigation intent targeting a specific Settings page, optional
 * sub-tab, DOM anchor, fallback anchor, collapsible section, or master-detail item.
 */
export interface SettingsNavigationTarget {
  placeId: SettingsPlaceId;
  subTab?: string;
  anchorId?: string;
  fallbackAnchorId?: string;
  expandSectionId?: string;
  focusEntityId?: string;
  action?: 'add' | 'focus_credential';
}

export type OverviewQuickAction =
  | { kind: 'open_settings' }
  | { kind: 'reconnect_channel'; channelId: string; channelVersion: number }
  | { kind: 'update_all_runtimes' }
  | { kind: 'open_login_items' }
  | { kind: 'install_app_update' };

export interface OverviewAttentionItem {
  id: string;
  code: OverviewAttentionCode;
  severity: OverviewAttentionSeverity;
  target: SettingsNavigationTarget;
  /** Redacted structured metadata for localized display (never secrets). */
  params: Record<string, string | number | boolean | readonly string[]>;
  quickAction?: OverviewQuickAction;
}

export interface SettingsOverviewSnapshot {
  generatedAt: number;
  hostScope: 'local' | 'remote';
  attention: OverviewAttentionItem[];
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
    updatableIds: string[];
    readyNames: string[];
    checkedAt?: number;
  };
  channels: {
    totalEnabled: number;
    connectedCount: number;
    errorCount: number;
    connectedPlatforms: string[];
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
    gitCommit?: string;
    status: string;
    availableVersion?: string;
  };
  workspace: {
    activeBotsCount: number;
    groupChatsCount: number;
    activeFlowsCount: number;
    activeSchedulesCount: number;
    nextScheduleAt?: number;
    nextScheduleName?: string;
  };
  usage7d?: {
    totalTokens: number;
    todayTokens: number;
    apiCostUsd: number;
    currency: 'USD' | 'CNY';
    /** Seven daily token counts ordered oldest -> today. */
    dailyTokens: number[];
    dailyLabels: string[];
    budgetAlert?: 'warning' | 'exceeded';
  };
}
