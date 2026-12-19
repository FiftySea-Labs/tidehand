/**
 * Unified Inbox wire contract, deterministic sorting, badge count derivation,
 * and legacy host fallback projection shared across Host, Desktop, and Mobile.
 */

import { extractAttentionPresentation, resolveLocalizedText, type LocalizedText } from './attention-presentation';

export const UNIFIED_INBOX_CAPABILITY = 'unified-inbox-v1';
export const UNIFIED_INBOX_SCHEMA_VERSION = 1;
export const MAX_BATCH_RETRY_RUNS = 5;
export const DEFAULT_INBOX_SNAPSHOT_LIMIT = 200;

export const UNIFIED_INBOX_GROUPS = ['decide', 'fix', 'suggest'] as const;
export type UnifiedInboxGroup = (typeof UNIFIED_INBOX_GROUPS)[number];

export const UNIFIED_INBOX_DISPLAY_GROUPS = ['decide', 'fix', 'suggest', 'unread'] as const;
export type UnifiedInboxDisplayGroup = (typeof UNIFIED_INBOX_DISPLAY_GROUPS)[number];

export interface InboxNavBadgeState {
  /** Numeric badge count for urgent items (`decide + fix`); undefined when dot-only or hidden. */
  count?: number;
  /** Quiet indicator dot when `actionable === 0` and `unread > 0`. */
  dot: boolean;
  /** Underlying urgent actionable count for accessibility labels. */
  actionable: number;
  /** Underlying unread conversation count for accessibility labels. */
  unread: number;
}

export type UnifiedInboxItemKind =
  | 'attention_approval'
  | 'attention_input'
  | 'browser_handoff'
  | 'switch_offer'
  | 'remote_pairing'
  | 'mcp_auth_required'
  | 'failed_bot_turn'
  | 'failed_flow_run'
  | 'model_auth_issue'
  | 'channel_error'
  | 'cua_permission_missing'
  | 'remote_privilege_elevated'
  | 'schedule_or_watcher_paused'
  | 'memory_candidate'
  | 'project_memory_proposal'
  | 'flow_optimization'
  | 'skill_learning_suggestion'
  | 'proactive_feedback'
  | 'follow_up';

export type InboxAvailability = 'all' | 'read_only_remote' | 'host_local_only';

export type InboxBatchCapability =
  | 'dismiss'
  | 'retry_run'
  | 'apply_memory'
  | 'reject_memory'
  | 'close_follow_up'
  | 'dismiss_proactive';

export type InboxBatchActionType =
  | 'dismiss'
  | 'retry_run'
  | 'apply_memory'
  | 'reject_memory'
  | 'close_follow_up'
  | 'dismiss_proactive'
  | 'mark_read';

export const INBOX_GROUP_BY_KIND: Readonly<Record<UnifiedInboxItemKind, UnifiedInboxGroup>> = {
  attention_approval: 'decide',
  attention_input: 'decide',
  browser_handoff: 'decide',
  switch_offer: 'decide',
  remote_pairing: 'decide',
  mcp_auth_required: 'decide',
  failed_bot_turn: 'fix',
  failed_flow_run: 'fix',
  model_auth_issue: 'fix',
  channel_error: 'fix',
  cua_permission_missing: 'fix',
  remote_privilege_elevated: 'fix',
  schedule_or_watcher_paused: 'fix',
  memory_candidate: 'suggest',
  project_memory_proposal: 'suggest',
  flow_optimization: 'suggest',
  skill_learning_suggestion: 'suggest',
  proactive_feedback: 'suggest',
  follow_up: 'suggest',
};

export type FlowOptimizationRootCauseCategory = 'definition_design' | 'external_dependency' | 'model_routing';

export type FlowOptimizationConfidence = 'high' | 'medium' | 'low';

export interface FlowOptimizationDiffItem {
  scope: 'flow' | 'step' | 'edge';
  targetId?: string;
  targetLabel: string;
  field: string;
  kind: 'added' | 'changed' | 'removed';
  beforeSummary?: string;
  afterSummary?: string;
}

export interface InboxEntityRef {
  kind: 'bot' | 'flow' | 'group' | 'system';
  id: string;
  name: string;
  sessionId?: string;
  sessionTitle?: string;
  runId?: string;
  hostId?: string;
  hostAlias?: string;
}

export interface UnifiedInboxItem {
  /** Stable identifier within a host: `${kind}:${ref}` */
  id: string;
  kind: UnifiedInboxItemKind;
  group: UnifiedInboxGroup;
  ref: string;
  version?: number;
  createdAt: number;
  updatedAt: number;
  expiresAt?: number;
  /** Content/state fingerprint at derivation time so recurring faults auto-resurface. */
  fingerprint: string;
  availability: InboxAvailability;
  /** True when the item actively blocks execution in its owning conversation or flow. */
  blocking: boolean;
  /** Non-high-risk batch capabilities permitted for this item. */
  batchActions: InboxBatchCapability[];
  entity: InboxEntityRef;
  title: string;
  /** Optional structured localized intent title (when available, clients can re-localize to their active UI language). */
  titleLocalized?: LocalizedText;
  /** Optional target suffix paired with `titleLocalized` (formatted as `${intent} · ${target}`). */
  titleTarget?: string;
  summary: string;
  /** Kind-specific structured payload (e.g., AttentionRecord, candidate, error detail). */
  payload: Record<string, unknown>;
}

export interface UnreadConversationItem {
  id: string;
  entityKind: 'bot' | 'group';
  entityId: string;
  entityName: string;
  sessionId: string;
  sessionTitle: string;
  lastMessageAt: number;
  preview: string;
  unreadCount: number;
  hostId?: string;
  hostAlias?: string;
}

export interface ResolvedInboxItem {
  id: string;
  kind: UnifiedInboxItemKind;
  /** Optional specialized i18n label key preserved across dismissal (e.g. `inbox.kind.browser_auth_required`). */
  kindLabelKey?: string;
  ref: string;
  status: string;
  title: string;
  /** Optional structured localized intent title (when available, clients can re-localize to their active UI language). */
  titleLocalized?: LocalizedText;
  /** Optional target suffix paired with `titleLocalized` (formatted as `${intent} · ${target}`). */
  titleTarget?: string;
  summary?: string;
  entity: InboxEntityRef;
  resolvedAt: number;
  /** True when the item was dismissed via `inbox_triage` and can be restored to pending. */
  restorable: boolean;
  /** Optional control-action ID when an applied suggestion can be rolled back via `controlActions.undo`. */
  rollbackActionId?: string;
  hostId?: string;
  hostAlias?: string;
}

export interface UnifiedInboxCounts {
  decide: number;
  fix: number;
  suggest: number;
  /** Urgent actionable count (`decide + fix`) used for outer navigation badges. */
  actionable: number;
  /** Total pending items across all three triage groups (`decide + fix + suggest`). */
  totalPending: number;
  /** Unread BOT and group chat sessions. */
  unread: number;
}

export interface UnifiedInboxSummary {
  revision: number;
  counts: UnifiedInboxCounts;
}

export interface UnifiedInboxSnapshot {
  schemaVersion: typeof UNIFIED_INBOX_SCHEMA_VERSION;
  revision: number;
  generatedAt: number;
  counts: UnifiedInboxCounts;
  items: UnifiedInboxItem[];
  unreadConversations: UnreadConversationItem[];
  resolved: ResolvedInboxItem[];
  degradedSources?: string[];
  truncated?: boolean;
}

export interface InboxBatchTarget {
  itemId: string;
  expectedVersion?: number;
  extra?: Record<string, unknown>;
}

export interface InboxBatchItemResult {
  itemId: string;
  ok: boolean;
  status: 'applied' | 'already_settled' | 'skipped' | 'failed';
  errorCode?: string;
  runId?: string;
}

export interface InboxBatchActionResponse {
  action: InboxBatchActionType;
  results: InboxBatchItemResult[];
  appliedCount: number;
  failedCount: number;
  undoToken?: string;
  retryRunIds?: string[];
}

export interface InboxDismissResponse {
  dismissedIds: string[];
  skippedIds: string[];
  undoToken?: string;
}

export interface InboxMarkAllReadResponse {
  markedCount: number;
  undoToken?: string;
}

export interface InboxUndoResponse {
  restoredCount: number;
  kind: 'dismiss' | 'mark_read' | 'reject_memory' | 'unknown';
}

export interface InboxChangedEventPayload {
  revision: number;
  counts: UnifiedInboxCounts;
  changedIds: string[];
  removedIds: string[];
}

export function resolveInboxItemKindLabelKey(
  item: Pick<UnifiedInboxItem, 'kind'> & { payload?: Record<string, unknown>; kindLabelKey?: string },
): string {
  if (typeof item.kindLabelKey === 'string' && item.kindLabelKey.trim()) {
    return item.kindLabelKey.trim();
  }
  if (item.kind === 'failed_bot_turn' || item.kind === 'failed_flow_run') {
    if (item.payload?.browserAuthRequired) return 'inbox.kind.browser_auth_required';
    if (item.payload?.unattendedBlocked) return 'inbox.kind.unattended_blocked';
  }
  return `inbox.kind.${item.kind}`;
}

export function formatLocalizedInboxTitle(
  entry: { title: string; titleLocalized?: LocalizedText; titleTarget?: string },
  translate?: (key: string, params?: Record<string, string | number>) => string | undefined,
): string {
  if (entry.titleLocalized) {
    const intent = resolveLocalizedText(entry.titleLocalized, translate ?? (() => undefined));
    const target = entry.titleTarget?.trim();
    const combined = target ? `${intent} · ${target}` : intent;
    if (combined.trim()) return combined;
  }
  return entry.title;
}

export function makeInboxItemId(kind: UnifiedInboxItemKind, ref: string): string {
  return `${kind}:${ref}`;
}

export function inboxEntityKey(entity: Pick<InboxEntityRef, 'kind' | 'id'>): string {
  return `${entity.kind}:${entity.id}`;
}

const EXPIRING_SOON_WINDOW_MS = 10 * 60_000;

/**
 * Deterministic ordering across triage groups:
 * 1. `decide` -> `fix` -> `suggest`
 * 2. Inside `decide`: items expiring within 10 minutes first (`expiresAt ASC`), then FIFO (`createdAt ASC`)
 * 3. Inside `fix`: newest failure first (`updatedAt DESC`)
 * 4. Inside `suggest`: newest proposal first (`createdAt DESC`)
 * 5. Tie-break: lexicographical `id ASC`
 */
export function sortUnifiedInboxItems(
  items: readonly UnifiedInboxItem[],
  nowMs: number = Date.now(),
): UnifiedInboxItem[] {
  const rankOf = (group: UnifiedInboxGroup): number => {
    if (group === 'decide') return 0;
    if (group === 'fix') return 1;
    return 2;
  };
  return [...items].sort((a, b) => {
    const groupDelta = rankOf(a.group) - rankOf(b.group);
    if (groupDelta !== 0) return groupDelta;
    if (a.group === 'decide') {
      const aExpSoon = typeof a.expiresAt === 'number' && a.expiresAt - nowMs <= EXPIRING_SOON_WINDOW_MS;
      const bExpSoon = typeof b.expiresAt === 'number' && b.expiresAt - nowMs <= EXPIRING_SOON_WINDOW_MS;
      if (aExpSoon !== bExpSoon) return aExpSoon ? -1 : 1;
      if (aExpSoon && bExpSoon && a.expiresAt !== b.expiresAt) {
        return (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity);
      }
      if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
    } else if (a.group === 'fix') {
      if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
    } else if (a.createdAt !== b.createdAt) {
      return b.createdAt - a.createdAt;
    }
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

export function computeUnifiedInboxCounts(
  items: readonly UnifiedInboxItem[],
  unreadConversations: readonly UnreadConversationItem[] = [],
): UnifiedInboxCounts {
  let decide = 0;
  let fix = 0;
  let suggest = 0;
  for (const item of items) {
    if (item.group === 'decide') decide += 1;
    else if (item.group === 'fix') fix += 1;
    else suggest += 1;
  }
  return {
    decide,
    fix,
    suggest,
    actionable: decide + fix,
    totalPending: decide + fix + suggest,
    unread: unreadConversations.length,
  };
}

/** Total items rendered inside the unified Pending tab (`decide + fix + suggest + unread`). */
export function computeUnifiedInboxPendingCount(counts: Pick<UnifiedInboxCounts, 'totalPending' | 'unread'>): number {
  return Math.max(0, counts.totalPending) + Math.max(0, counts.unread);
}

/**
 * Two-tier outer navigation badge policy shared across Desktop Sidebar, Mobile Tab Bar, and iPad Rail:
 * - Coral numeric badge when urgent actionable items exist (`decide + fix > 0`)
 * - Quiet indicator dot when no urgent items exist but unread replies are waiting (`unread > 0`)
 * - Hidden otherwise (`suggest`-only or completely clear)
 */
export function resolveInboxNavBadge(counts: Pick<UnifiedInboxCounts, 'actionable' | 'unread'>): InboxNavBadgeState {
  const actionable = Math.max(0, counts.actionable);
  const unread = Math.max(0, counts.unread);
  if (actionable > 0) {
    return { count: actionable, dot: false, actionable, unread };
  }
  if (unread > 0) {
    return { dot: true, actionable: 0, unread };
  }
  return { dot: false, actionable: 0, unread: 0 };
}

export interface LegacyAttentionInput {
  id: string;
  version: number;
  runId: string;
  kind: 'approval' | 'input';
  status: string;
  details: Record<string, unknown>;
  createdAt: number;
  expiresAt?: number;
  hostId?: string;
  hostAlias?: string;
  delegatedToOwner?: boolean;
  requestedByPrincipalId?: string;
  requestedByDisplayName?: string;
}

export interface LegacyFollowUpInput {
  id: string;
  version: number;
  botId: string;
  botName?: string;
  sessionId: string;
  title: string;
  reason?: string;
  status: string;
  dueAt?: number;
  updatedAt: number;
  hostId?: string;
  hostAlias?: string;
}

/**
 * Fallback adapter allowing clients to project legacy hosts (without `unified-inbox-v1`)
 * into the same `UnifiedInboxSnapshot` shape cleanly.
 */
export function buildLegacyInboxSnapshot(params: {
  attentions: readonly LegacyAttentionInput[];
  followUps?: readonly LegacyFollowUpInput[];
  botNames?: ReadonlyMap<string, string>;
  flowNames?: ReadonlyMap<string, string>;
  nowMs?: number;
}): UnifiedInboxSnapshot {
  const nowMs = params.nowMs ?? Date.now();
  const items: UnifiedInboxItem[] = [];
  const resolved: ResolvedInboxItem[] = [];

  for (const att of params.attentions) {
    const details = att.details ?? {};
    const isBrowserHandoff = details.type === 'browser_handoff';
    const kind: UnifiedInboxItemKind = isBrowserHandoff
      ? 'browser_handoff'
      : att.kind === 'approval'
        ? 'attention_approval'
        : 'attention_input';
    const botId = typeof details.botId === 'string' && details.botId ? details.botId : undefined;
    const flowId = typeof details.flowId === 'string' && details.flowId ? details.flowId : undefined;
    const groupChatId =
      typeof details.groupChatId === 'string' && details.groupChatId ? details.groupChatId : undefined;
    const sessionId = typeof details.sessionId === 'string' && details.sessionId ? details.sessionId : undefined;
    const entity: InboxEntityRef = groupChatId
      ? {
          kind: 'group',
          id: groupChatId,
          name: (typeof details.groupName === 'string' && details.groupName) || groupChatId,
          sessionId,
          runId: att.runId,
          hostId: att.hostId,
          hostAlias: att.hostAlias,
        }
      : flowId
        ? {
            kind: 'flow',
            id: flowId,
            name: params.flowNames?.get(flowId) ?? (typeof details.flowName === 'string' ? details.flowName : flowId),
            runId: att.runId,
            hostId: att.hostId,
            hostAlias: att.hostAlias,
          }
        : botId
          ? {
              kind: 'bot',
              id: botId,
              name: params.botNames?.get(botId) ?? (typeof details.botName === 'string' ? details.botName : botId),
              sessionId,
              runId: att.runId,
              hostId: att.hostId,
              hostAlias: att.hostAlias,
            }
          : {
              kind: 'system',
              id: 'host',
              name: att.hostAlias ?? 'TideHand',
              runId: att.runId,
              hostId: att.hostId,
              hostAlias: att.hostAlias,
            };

    const pres = extractAttentionPresentation(details);
    const trimmedTarget = pres?.targetLabel?.trim();
    const clippedTarget = trimmedTarget
      ? trimmedTarget.length > 120
        ? `${trimmedTarget.slice(0, 119)}…`
        : trimmedTarget
      : undefined;
    const summary =
      (pres
        ? clippedTarget
          ? `${pres.intentTitle.fallback} · ${clippedTarget}`
          : pres.intentTitle.fallback
        : undefined) ||
      (typeof details.summary === 'string' && details.summary.trim()) ||
      (typeof details.title === 'string' && details.title.trim()) ||
      (typeof details.toolName === 'string' && details.toolName.trim()) ||
      att.kind;
    const titleMeta = pres
      ? {
          titleLocalized: pres.intentTitle,
          ...(clippedTarget ? { titleTarget: clippedTarget } : {}),
        }
      : {};

    if (att.status === 'pending' || att.status === 'waiting') {
      if (att.expiresAt !== undefined && nowMs >= att.expiresAt) continue;
      items.push({
        id: makeInboxItemId(kind, att.id),
        kind,
        group: 'decide',
        ref: att.id,
        version: att.version,
        createdAt: att.createdAt,
        updatedAt: att.createdAt,
        expiresAt: att.expiresAt,
        fingerprint: `${att.id}:${att.version}`,
        availability: 'all',
        blocking: true,
        batchActions: [],
        entity,
        title: summary,
        ...titleMeta,
        summary,
        payload: { attention: att },
      });
    } else {
      resolved.push({
        id: makeInboxItemId(kind, att.id),
        kind,
        ref: att.id,
        status: att.status,
        title: summary,
        ...titleMeta,
        entity,
        resolvedAt: att.createdAt,
        restorable: false,
        hostId: att.hostId,
        hostAlias: att.hostAlias,
      });
    }
  }

  for (const fu of params.followUps ?? []) {
    if (!['pending', 'queued', 'awaiting', 'failed'].includes(fu.status)) continue;
    items.push({
      id: makeInboxItemId('follow_up', fu.id),
      kind: 'follow_up',
      group: 'suggest',
      ref: fu.id,
      version: fu.version,
      createdAt: fu.dueAt ?? fu.updatedAt,
      updatedAt: fu.updatedAt,
      fingerprint: `${fu.id}:${fu.version}:${fu.status}`,
      availability: 'all',
      blocking: false,
      batchActions: ['close_follow_up'],
      entity: {
        kind: 'bot',
        id: fu.botId,
        name: fu.botName ?? params.botNames?.get(fu.botId) ?? fu.botId,
        sessionId: fu.sessionId,
        hostId: fu.hostId,
        hostAlias: fu.hostAlias,
      },
      title: fu.title,
      summary: fu.reason ?? fu.title,
      payload: { followUp: fu },
    });
  }

  const sorted = sortUnifiedInboxItems(items, nowMs);
  resolved.sort((a, b) => b.resolvedAt - a.resolvedAt);
  return {
    schemaVersion: UNIFIED_INBOX_SCHEMA_VERSION,
    revision: nowMs,
    generatedAt: nowMs,
    counts: computeUnifiedInboxCounts(sorted, []),
    items: sorted,
    unreadConversations: [],
    resolved: resolved.slice(0, 100),
  };
}
