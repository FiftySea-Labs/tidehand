/**
 * Client-side DTOs and helpers for already-allowlisted Host RPCs unlocked in
 * Mobile Capability Alignment Phase 0:
 * - AI Product Settings Control Plane receipts (`controlActions.list/undo`)
 * - BOT Follow-Ups (`followUps.list/respond/ignore/close`)
 * - BOT Memory read/search/budget (`memory.list/search/budget`)
 * - Conversation Context / Compact / Fork / Rewind (`conversations.*`)
 * - Historical Run step & reasoning inspection (`runs.get`)
 */

import type { ControlActionSummaryMeta } from '@tidehand/i18n';

export interface MobileControlActionRecord {
  id: string;
  version: number;
  runId: string;
  botId: string;
  sessionId?: string;
  kind: string;
  targetId: string;
  targetName: string;
  summary: string;
  summaryMeta?: ControlActionSummaryMeta;
  settingsPath?: string;
  targetRoute?: string;
  afterVersion: number;
  undone: boolean;
  undoneAt?: number;
  createdAt: number;
}

export interface MobileFollowUpRecord {
  id: string;
  version: number;
  botId: string;
  sessionId: string;
  title: string;
  reason?: string;
  condition: 'time' | 'blocked' | 'missing_input';
  dueAt?: number;
  status: 'pending' | 'queued' | 'awaiting' | 'responded' | 'ignored' | 'closed' | 'failed';
  runId?: string;
  updatedAt: number;
}

export interface MobileMemoryCurationItem {
  op: 'added' | 'updated' | 'merged' | 'demoted' | 'retired' | 'expired';
  primaryId: string;
  affectedIds: string[];
  textPreview: string;
  reason?: string;
}

export interface MobileMemoryCurationBatch {
  id: string;
  version: number;
  botId: string;
  trigger: 'scheduled' | 'manual' | 'expiry_sweep' | 'global_tidy' | 'review_auto_settle';
  status: 'applied' | 'undone' | 'partially_undone' | 'no_op' | 'failed';
  localDate: string;
  counts: {
    added?: number;
    updated?: number;
    merged: number;
    demoted: number;
    retired: number;
    expired: number;
  };
  items: MobileMemoryCurationItem[];
  createdAt: number;
  undoneAt?: number;
  undoable: boolean;
}

export type MobileMemoryReviewWriteMode = 'auto_searchable' | 'suggest_only' | 'off';

export interface MobileMemoryReviewSettings {
  botId: string;
  version: number;
  enabled: boolean;
  eventDriven?: boolean;
  writeMode: MobileMemoryReviewWriteMode;
}

export interface MobileMemoryUndoPreview {
  batchId: string;
  canStrictUndo: boolean;
  alreadyUndone: boolean;
  totalAffected: number;
  restorableCount: number;
  conflicts: Array<{
    memoryId: string;
    kind: string;
    textPreview: string;
    currentTextPreview?: string;
  }>;
}

export interface MobileMemoryUndoResult {
  ok: true;
  alreadyUndone?: boolean;
  partiallyUndone?: boolean;
  restoredCount: number;
  skippedConflictIds?: string[];
  batch: MobileMemoryCurationBatch;
}

export interface MobileMemoryItem {
  id: string;
  version: number;
  botId: string;
  text: string;
  tier: 'essential' | 'searchable';
  enabled: boolean;
  status?: 'active' | 'paused' | 'retired';
  pinned?: boolean;
  until?: string;
  sourceKind?: 'manual' | 'auto_chat' | 'auto_review';
  lastAutoUpdate?: {
    at: number;
    previousText: string;
    previousVersion: number;
    source: 'auto_chat' | 'auto_review';
    batchId?: string;
    controlActionId?: string;
    acknowledged?: boolean;
  };
  retiredReason?: 'expired' | 'merged' | 'contradicted' | 'obsolete' | 'rejected_by_user' | 'user';
  retiredNote?: string;
  overflowed?: Array<{ id: string; textPreview: string; until?: string }>;
  updatedAt: number;
}

export interface MobileMemoryBudget {
  essentialBytes: number;
  essentialLimit: number;
  essentialCount: number;
  pinnedBytes?: number;
  pinnedLimit?: number;
  pinnedCount?: number;
  expiredActiveCount?: number;
  retiredCount?: number;
  searchableCount: number;
  totalActiveCount: number;
  latestUndoableBatch?: MobileMemoryCurationBatch | null;
}

export interface MobileMemoryCandidate {
  id: string;
  version: number;
  botId: string;
  text: string;
  status: 'pending' | 'accepted' | 'rejected' | 'invalidated' | 'expired';
  targetMemoryId?: string;
  targetVersion?: number;
  createdAt: number;
}

export interface MobileFlowTemplate {
  id: string;
  name: string;
  nameKey?: string;
  description?: string;
  descriptionKey?: string;
  category?: string;
  goal: string;
  steps: Array<{
    id?: string;
    title?: string;
    instruction: string;
    kind?: 'instruction' | 'object_call' | 'tool' | 'condition' | 'approval';
    required?: boolean;
  }>;
  inputFields?: Array<Record<string, unknown>>;
  output?: string;
  completion?: string;
  outputMode?: 'markdown' | 'json' | 'table';
  silentWhenNoUpdate?: boolean;
  suggestedCron?: string;
}

export interface MobileSideQuestionResult {
  answer: string;
  model?: string;
}

export type MobileGlobalSearchKind =
  | 'bot'
  | 'group_chat'
  | 'flow'
  | 'session'
  | 'message'
  | 'schedule'
  | 'memory'
  | 'project'
  | 'project_file';

export interface MobileGlobalSearchHit {
  kind: MobileGlobalSearchKind;
  id: string;
  title: string;
  snippet: string;
  path: string;
  botId?: string;
  groupChatId?: string;
  projectId?: string;
  relPath?: string;
  sessionId?: string;
  messageId?: string;
  archived?: boolean;
  updatedAt?: number;
}

export interface MobileUsageSummary {
  todayKey?: string;
  range?: string;
  preferences?: { currency?: 'USD' | 'CNY' };
  totals?: {
    todayTokens?: number;
    totalTokens?: number;
    inputTokens?: number;
    outputTokens?: number;
    cacheHitRate?: number | null;
    apiCostUsd?: number;
    todayApiCostUsd?: number;
    subscriptionValueUsd?: number;
    runCount?: number;
    succeededCount?: number;
    failedCount?: number;
    successRate?: number | null;
    modelCount?: number;
  };
  budgetStatus?: {
    dailySpentUsd?: number;
    monthlySpentUsd?: number;
    dailyBudgetUsd?: number | null;
    monthlyBudgetUsd?: number | null;
    dailyState?: 'ok' | 'warning' | 'exceeded';
    monthlyState?: 'ok' | 'warning' | 'exceeded';
  };
}

export interface MobileUsageBreakdownRow {
  key: string;
  label: string;
  sublabel?: string;
  tokens: number;
  apiCostUsd?: number;
  runs: number;
  sharePercent?: number;
}

/**
 * Normalizes host `UsageBreakdownRow` (`totalTokens`, `share`, `secondary`) into
 * `MobileUsageBreakdownRow` with finite numeric guarantees so charts never emit NaN widths.
 */
export function normalizeUsageBreakdownRows(raw: unknown): MobileUsageBreakdownRow[] {
  if (!Array.isArray(raw)) return [];
  const out: MobileUsageBreakdownRow[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const key = typeof row.key === 'string' && row.key.trim() ? row.key : String(row.label ?? '');
    if (!key) continue;
    const rawTokens = row.totalTokens ?? row.tokens;
    const tokens = typeof rawTokens === 'number' && Number.isFinite(rawTokens) && rawTokens >= 0 ? rawTokens : 0;
    const rawRuns = row.runs;
    const runs = typeof rawRuns === 'number' && Number.isFinite(rawRuns) && rawRuns >= 0 ? rawRuns : 0;
    const rawCost = row.apiCostUsd;
    const apiCostUsd = typeof rawCost === 'number' && Number.isFinite(rawCost) ? rawCost : undefined;
    const sharePercent =
      typeof row.sharePercent === 'number' && Number.isFinite(row.sharePercent)
        ? row.sharePercent
        : typeof row.share === 'number' && Number.isFinite(row.share)
          ? Math.round(row.share * 1000) / 10
          : undefined;
    const sublabel =
      typeof row.sublabel === 'string' && row.sublabel.trim()
        ? row.sublabel
        : typeof row.secondary === 'string' && row.secondary.trim()
          ? row.secondary
          : undefined;
    out.push({
      key,
      label: typeof row.label === 'string' && row.label.trim() ? row.label : key,
      ...(sublabel ? { sublabel } : {}),
      tokens,
      ...(apiCostUsd !== undefined ? { apiCostUsd } : {}),
      runs,
      ...(sharePercent !== undefined ? { sharePercent } : {}),
    });
  }
  return out;
}

export type MobileUsageQuotasRequest =
  | boolean
  | {
      forceRefresh?: boolean;
      refreshIfStale?: boolean;
    };

export type MobileUsageQuotasResult =
  | {
      scope: 'owner';
      connections: Array<{
        connectionId: string;
        connectionName: string;
        harness: string;
        providerKey?: string;
        accountLabel?: string;
        reportsQuota?: boolean;
        observedAt?: number;
        stale?: boolean;
        blocked?: boolean;
        credits?: boolean;
        refreshError?: string;
        windows: Array<{
          label: string;
          remaining: number;
          resetsAt?: number;
          paceRemainingPercent?: number | null;
        }>;
        balances?: Array<{
          currency: string;
          amount: number;
          total?: number;
          granted?: number;
          toppedUp?: number;
        }>;
      }>;
    }
  | {
      scope: 'member';
      principalId: string;
      displayName: string;
      dailyTokensUsed: number;
      dailyTokenLimit: number | null;
      monthlyUsdSpent: number;
      monthlyUsdSoftCap: number | null;
      monthlyUsdHardCap: number | null;
    };

export interface MobileMcpServerSummary {
  id: string;
  version: number;
  name: string;
  transport: string;
  url?: string;
  enabled: boolean;
  status: string;
  holdsSecrets?: boolean;
  progressiveDiscovery?: string;
  trustReadOnlyHint?: boolean;
  disabledTools?: string[];
  tools: Array<{
    name: string;
    qualifiedName: string;
    description?: string;
    disabled?: boolean;
  }>;
  updatedAt?: number;
}

export interface MobileMcpOptOut {
  id: string;
  executor: { kind: 'bot' | 'flow'; id: string };
  serverId: string;
  disabledAt?: number;
}

export interface MobileSkillSummary {
  id: string;
  version: number;
  name: string;
  description?: string;
  enabled: boolean;
  status: string;
  sourceUrl?: string;
  origin?: 'managed' | 'linked' | 'shared_home' | 'workspace' | 'system';
  capabilityId?: string;
  sourceLabel?: string;
  slug?: string;
  fileCount?: number;
  active?: boolean;
  readonly?: boolean;
  bindings: Array<{ kind: 'bot' | 'flow'; id: string }>;
  optOuts?: Array<{ kind: 'bot' | 'flow'; id: string }>;
  updatedAt?: number;
}

export interface MobileSkillDetail {
  id: string;
  version: number;
  name: string;
  description?: string;
  origin: 'managed' | 'linked' | 'shared_home' | 'workspace' | 'system';
  sourceLabel?: string;
  sourceUrl?: string;
  enabled: boolean;
  status: string;
  content: string;
  files: string[];
}

export interface MobileExecutorSkillsPayload {
  globalSkills: MobileSkillSummary[];
  workspaceSkills: MobileSkillSummary[];
  systemSkills: MobileSkillSummary[];
  workspaceTrusted?: boolean;
  workspaceSkillCount?: number;
}

export interface MobileWorkspaceTreeEntry {
  displayPath: string;
  name: string;
  rootLabel?: string;
  size: number;
  kind: 'file' | 'directory';
  depth?: number;
  writable?: boolean;
}

export interface MobileSessionContextSnapshot {
  usedTokens: number;
  windowTokens: number;
  effectiveAutoCompactWindow?: number;
  autoCompactAtTokens?: number;
  allowExtendedContextWindow?: boolean;
  percent: number;
  messageCount?: number;
  compactionCount?: number;
  recommendedCompact?: boolean;
}

export interface MobileRewindPreview {
  botId: string;
  sessionId: string;
  targetMessageId: string;
  targetMessageSeq: number;
  targetMessageText: string;
  removedMessageCount: number;
  removedUserTurns: number;
  filesToRevert: Array<{
    path: string;
    status: 'added' | 'modified' | 'deleted';
    conflict?: boolean;
    conflictReason?: string;
  }>;
  hasConflicts: boolean;
  affectedMemoryIds: string[];
  affectedCandidateIds: string[];
  crossEngineRewind?: {
    crossed: boolean;
    previousHarness?: string;
    activeHarness?: string;
    priorTurnCount: number;
  };
}

export interface MobileRewindCommitResult {
  sessionId: string;
  targetMessageId: string;
  targetMessageText?: string;
  removedMessageCount: number;
  revertedChangeSetCount: number;
  revertedFileCount: number;
  invalidatedMemoryCount: number;
  preRollbackSnapshotId?: string;
  crossEngineRewind?: {
    crossed: boolean;
    previousHarness?: string;
    activeHarness?: string;
    priorTurnCount: number;
  };
}

/**
 * Defaults workspace file revert to ON only when files exist and have zero conflicts;
 * when external modifications are detected, defaults OFF so users never overwrite local edits accidentally.
 */
export function resolveDefaultRewindRestoreFiles(
  preview: Pick<MobileRewindPreview, 'filesToRevert' | 'hasConflicts'> | null,
): boolean {
  if (!preview) return false;
  return preview.filesToRevert.length > 0 && !preview.hasConflicts;
}

export interface MobileRunInspectDetail {
  id: string;
  status: string;
  lastSeq?: number;
  createdAt?: number;
  startedAt?: number;
  endedAt?: number;
  text?: string;
  reasoning?: string;
  stepNotes?: Array<{ id: string; text: string; createdAt: number; afterStepCount: number }>;
  error?: string;
  errorDetail?: Record<string, unknown>;
  result?: Record<string, unknown>;
  uiBlocks?: Array<Record<string, unknown>>;
  request?: {
    trigger?: string;
    executor?: { kind?: string; id?: string };
    target?: { sessionId?: string; groupChatId?: string; groupSessionId?: string };
    input?: Record<string, unknown>;
  };
  actualModel?: {
    modelId?: string;
    connectionName?: string;
    harness?: string;
  };
  totalStepCount?: number;
  steps?: Array<{
    id: string;
    kind?: string;
    name?: string;
    label?: string;
    title?: string;
    status: string;
    summary?: string;
    error?: string;
  }>;
  timing?: {
    durationMs?: number;
    ttftMs?: number;
    tokensPerSec?: number;
  };
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    reportedCostUsd?: number;
  };
}

export interface MobileChannelSummary {
  id: string;
  name: string;
  platform: 'feishu' | 'telegram' | 'slack' | 'discord' | 'dingtalk' | 'wecom' | 'weixin' | string;
  enabled: boolean;
  status: 'idle' | 'connecting' | 'connected' | 'offline' | 'conflict' | 'error' | string;
  errorCode?: string;
  lastDeliveryError?: string;
  ownerBound: boolean;
  hasOwnerDm?: boolean;
  defaultBotId?: string;
  updatedAt: number;
}

export interface MobileWeixinStatusPresentation {
  tone: 'success' | 'warning' | 'danger' | 'muted';
  labelKey:
    | 'mobile.settings.weixinStatusConnected'
    | 'mobile.settings.weixinStatusConnecting'
    | 'mobile.settings.weixinStatusOffline'
    | 'mobile.settings.weixinStatusExpired'
    | 'mobile.settings.weixinStatusError';
  hintKey:
    | 'mobile.settings.weixinExpiredHint'
    | 'mobile.settings.weixinReplyWindowHint'
    | 'mobile.settings.weixinDesktopManageHint';
}

/**
 * Resolves a calm semantic status badge and guidance hint for a host's
 * Personal WeChat channel shown read-only inside Mobile Host Settings.
 */
export function resolveMobileWeixinStatus(channel: MobileChannelSummary): MobileWeixinStatusPresentation {
  if (!channel.enabled || channel.status === 'offline' || channel.status === 'idle') {
    return {
      tone: 'muted',
      labelKey: 'mobile.settings.weixinStatusOffline',
      hintKey: 'mobile.settings.weixinDesktopManageHint',
    };
  }
  if (channel.errorCode === 'WEIXIN_SESSION_EXPIRED') {
    return {
      tone: 'danger',
      labelKey: 'mobile.settings.weixinStatusExpired',
      hintKey: 'mobile.settings.weixinExpiredHint',
    };
  }
  if (channel.status === 'error' || channel.status === 'conflict') {
    return {
      tone: 'danger',
      labelKey: 'mobile.settings.weixinStatusError',
      hintKey: 'mobile.settings.weixinDesktopManageHint',
    };
  }
  if (channel.status === 'connecting') {
    return {
      tone: 'warning',
      labelKey: 'mobile.settings.weixinStatusConnecting',
      hintKey: 'mobile.settings.weixinDesktopManageHint',
    };
  }
  if (channel.lastDeliveryError === 'WEIXIN_REPLY_WINDOW_EXPIRED') {
    return {
      tone: 'warning',
      labelKey: 'mobile.settings.weixinStatusConnected',
      hintKey: 'mobile.settings.weixinReplyWindowHint',
    };
  }
  return {
    tone: 'success',
    labelKey: 'mobile.settings.weixinStatusConnected',
    hintKey: 'mobile.settings.weixinDesktopManageHint',
  };
}

export type MobileSettingsDeepLinkRoute =
  | '/(tabs)/settings'
  | '/settings/host'
  | '/settings/usage'
  | '/settings/capabilities'
  | '/settings/appearance'
  | '/settings/notifications'
  | '/settings/updates'
  | '/settings/diagnostics';

export type MobileExecutorInspectorSection = 'permissions' | 'shell' | 'workspace' | 'capabilities' | 'automation';

const VALID_INSPECTOR_SECTIONS = new Set<string>(['permissions', 'shell', 'workspace', 'capabilities', 'automation']);

export type MobileResolvedSettingsTarget =
  | { kind: 'mobile_settings'; route: MobileSettingsDeepLinkRoute; initialTab?: 'mcp' | 'skills' }
  | {
      kind: 'executor_inspector';
      entityKind: 'bot' | 'flow';
      entityId: string;
      section: MobileExecutorInspectorSection;
    }
  | { kind: 'desktop_only'; page: string };

/**
 * Resolves a desktop `settingsPath` (e.g. `settings/appearance`, `settings/skills`,
 * `bots/<id>?inspector=capabilities`) emitted by `open_settings_link` into a precise
 * mobile settings route, native executor inspector target, or a clear desktop-only hint.
 */
export function resolveMobileSettingsTarget(settingsPath: string | undefined): MobileResolvedSettingsTarget | null {
  if (!settingsPath || typeof settingsPath !== 'string') return null;
  const cleaned = settingsPath.trim().replace(/^#?\/?/, '');
  const [rawBase, rawQuery] = cleaned.split('?');
  const basePath = (rawBase ?? '').replace(/\/+$/, '');
  const inspectorMatch = /^(bots|flows)\/([A-Za-z0-9._-]{1,128})$/.exec(basePath);
  if (rawQuery && inspectorMatch) {
    const inspectorSection = new URLSearchParams(rawQuery).get('inspector');
    if (inspectorSection && VALID_INSPECTOR_SECTIONS.has(inspectorSection)) {
      return {
        kind: 'executor_inspector',
        entityKind: inspectorMatch[1] === 'flows' ? 'flow' : 'bot',
        entityId: inspectorMatch[2]!,
        section: inspectorSection as MobileExecutorInspectorSection,
      };
    }
  }
  if (!basePath.startsWith('settings')) return null;
  const page = basePath.split('/')[1] ?? 'overview';
  if (page === 'overview' || page === 'general') {
    return { kind: 'mobile_settings', route: '/(tabs)/settings' };
  }
  if (page === 'appearance') {
    return { kind: 'mobile_settings', route: '/settings/appearance' };
  }
  if (page === 'notifications') {
    return { kind: 'mobile_settings', route: '/settings/notifications' };
  }
  if (page === 'updates') {
    return { kind: 'mobile_settings', route: '/settings/updates' };
  }
  if (page === 'diagnostics') {
    return { kind: 'mobile_settings', route: '/settings/diagnostics' };
  }
  if (page === 'remote') {
    return { kind: 'mobile_settings', route: '/settings/host' };
  }
  if (page === 'usage') {
    return { kind: 'mobile_settings', route: '/settings/usage' };
  }
  if (page === 'mcp') {
    return { kind: 'mobile_settings', route: '/settings/capabilities', initialTab: 'mcp' };
  }
  if (page === 'skills') {
    return { kind: 'mobile_settings', route: '/settings/capabilities', initialTab: 'skills' };
  }
  return { kind: 'desktop_only', page };
}

export function partitionImChannels(channels: MobileChannelSummary[]): {
  all: MobileChannelSummary[];
  weixin: MobileChannelSummary[];
} {
  return {
    all: channels,
    weixin: channels.filter((ch) => ch.platform === 'weixin'),
  };
}
