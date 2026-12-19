import { formatHostError, HOST_ERROR_CODE_PATTERN, type HostErrorDetails } from '@tidehand/i18n';
import type {
  InboxBatchActionType,
  InboxChangedEventPayload,
  InboxEntityRef,
  UnifiedInboxCounts,
  UnifiedInboxItem,
  UnifiedInboxItemKind,
  UnifiedInboxSnapshot,
} from '@tidehand/remote-protocol';
import type { Data, Handlers, Item, Run, Store } from '../../shared/host';

export const INBOX_TRIAGE_TABLE = 'inbox_triage';
export const INBOX_TRIAGE_RETENTION_MS = 30 * 24 * 60 * 60_000;
export const CHANNEL_ERROR_HYSTERESIS_MS = 30_000;
export const INBOX_UNDO_TTL_MS = 5 * 60_000;
export const INBOX_MAX_UNDO_ENTRIES = 64;
export const MAX_INBOX_DETAIL_TEXT_LENGTH = 2_000;
/** Cumulative UTF-8 byte budget for optional `feedback_block` `messageText` payloads per snapshot (well below Relay's 700 KiB frame limit). */
export const MAX_INBOX_FEEDBACK_DETAIL_TOTAL_BYTES = 180 * 1024;

export function clipInboxText(value: unknown, max = 260): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.replace(/\s+/g, ' ').trim();
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

/**
 * Bounds full detail text attached to Inbox payloads while preserving line breaks
 * so clients can expand long reminders without unbounded snapshot payloads.
 */
export function boundInboxDetailText(value: unknown, max = MAX_INBOX_DETAIL_TEXT_LENGTH): string {
  if (typeof value !== 'string') return '';
  const normalized = value.replace(/\r\n?/g, '\n').trim();
  if (!normalized) return '';
  return normalized.length > max ? `${normalized.slice(0, max - 1)}…` : normalized;
}

/**
 * Formats a failed run's primary Inbox copy via the shared `formatHostError`
 * catalog instead of leaking raw English `protocolMessage` dumps or enum codes
 * (raw diagnostics remain available in `payload.error` and `payload.errorDetail`).
 */
export function formatInboxRunFailureText(
  run: Pick<Run, 'error' | 'errorDetail' | 'status'>,
  fallback: string,
  extraCode?: string,
): string {
  const runError = typeof run.error === 'string' ? run.error.trim() : '';
  const altCode = typeof extraCode === 'string' ? extraCode.trim() : '';
  const code = HOST_ERROR_CODE_PATTERN.test(runError) ? runError : HOST_ERROR_CODE_PATTERN.test(altCode) ? altCode : '';
  if (code) {
    return clipInboxText(formatHostError(code, 'en', run.errorDetail as HostErrorDetails | undefined).message);
  }
  return clipInboxText(runError || run.errorDetail?.protocolMessage || run.errorDetail?.reason || altCode || fallback);
}

/**
 * Collects active (non-archived) BOT session IDs and their per-session read cursors
 * for the requesting principal across active BOTs.
 */
export function collectActiveBotSessionReadState(
  sessions: ReadonlyArray<{
    id: string;
    botId: string;
    archived?: boolean;
    lastReadAt?: number;
    readByPrincipal?: Record<string, number>;
  }>,
  activeBotIds: ReadonlySet<string>,
  principalId: string,
  ownerPrincipalId: string,
): { activeSessionIds: Set<string>; readCursorBySessionId: Map<string, number> } {
  const isOwner = principalId === ownerPrincipalId;
  const activeSessionIds = new Set<string>();
  const readCursorBySessionId = new Map<string, number>();
  for (const sess of sessions) {
    if (sess.archived || !activeBotIds.has(sess.botId)) continue;
    activeSessionIds.add(sess.id);
    const cursor = isOwner
      ? Math.max(sess.lastReadAt ?? 0, sess.readByPrincipal?.[ownerPrincipalId] ?? 0)
      : (sess.readByPrincipal?.[principalId] ?? 0);
    if (cursor > 0) readCursorBySessionId.set(sess.id, cursor);
  }
  return { activeSessionIds, readCursorBySessionId };
}

/**
 * Returns true when a pure informational proactive reminder (no executable proposal actions)
 * has already been read by the caller principal in its parent BOT session.
 */
export function isReadPureProactiveFeedbackBlock(
  block: { actions?: unknown; createdAt?: unknown },
  msgCreatedAt: number | undefined,
  sessionReadAt: number,
): boolean {
  if (Array.isArray(block.actions) && block.actions.length > 0) return false;
  const msgAt =
    typeof msgCreatedAt === 'number' && msgCreatedAt > 0
      ? msgCreatedAt
      : typeof block.createdAt === 'number' && block.createdAt > 0
        ? block.createdAt
        : 0;
  return sessionReadAt > 0 && msgAt > 0 && msgAt <= sessionReadAt;
}

export type InboxWatcherRow = Item & {
  botId: string;
  name?: string;
  relativePath?: string;
  enabled?: boolean;
  pausedReason?: string;
  updatedAt?: number;
};

export type InboxProactiveConfigRow = Item & {
  botId: string;
  enabled?: boolean;
  budgetPausedDate?: string;
  updatedAt?: number;
};

export const INBOX_WATCHED_SCOPES: ReadonlySet<string> = new Set([
  'attention_requests',
  'attention_responses',
  'runs',
  'memory_candidates',
  'project_memory_proposals',
  'flow_optimization_suggestions',
  'skills',
  'skill_learning_suggestions',
  'follow_ups',
  'pending_briefings',
  'messages',
  'proactive_feedback_stats',
  'bot_sessions',
  'group_sessions',
  'bots',
  'flows',
  'group_chats',
  'model_connections',
  'mcp_servers',
  'channels',
  'schedules',
  'schedule_occurrences',
  'workspace_watchers',
  'proactive_configs',
  'inbox_triage',
  'host_security_alerts',
  'remote_devices',
  'browser_profiles',
  'computer_use_settings',
]);

/**
 * Persisted per-principal dismissal receipt for host-derived inbox items whose
 * authoritative domain tables do not track dismissal natively.
 */
export interface InboxTriageRecord extends Item {
  /** Deterministic key: `${principalId}:${itemId}` */
  id: string;
  version: number;
  principalId: string;
  itemId: string;
  kind: UnifiedInboxItemKind;
  /** Optional specialized i18n label key preserved for Handled history when different from `inbox.kind.${kind}`. */
  kindLabelKey?: string;
  disposition: 'dismissed';
  /** Live source fingerprint at dismissal time so recurring faults auto-resurface. */
  fingerprint: string;
  title: string;
  summary: string;
  entity: InboxEntityRef;
  updatedAt: number;
  expiresAt: number;
}

export interface BrowserTakeoverSnapshot {
  profileKey: string;
  profileName: string;
  by?: 'user' | 'bot';
  reason?: string;
  note?: string;
  url?: string;
  updatedAt?: number;
}

export interface CuaPermissionSnapshot {
  enabled: boolean;
  screenRecording?: string;
  accessibility?: string;
}

export interface PendingPairingSnapshot {
  requestId: string;
  source: 'relay' | 'lan';
  deviceId: string;
  deviceName: string;
  platform: string;
  verifyCode: string;
  replacesExisting?: boolean;
  createdAt?: number;
  expiresAt: number;
}

export interface InboxPrincipalAuthorizer {
  canReadItem(principalId: string, item: UnifiedInboxItem): boolean;
  canActOnItem(principalId: string, action: InboxBatchActionType, item: UnifiedInboxItem): boolean;
  canAccessUnreadSession(
    principalId: string,
    entityKind: 'bot' | 'group',
    entityId: string,
    sessionId: string,
  ): boolean;
}

export interface InboxRuntimeAdapters {
  getBrowserTakeovers?: () => BrowserTakeoverSnapshot[];
  getCuaPermissions?: () => CuaPermissionSnapshot | undefined;
  getPendingPairings?: () => PendingPairingSnapshot[];
  invokeAction?: (action: string, input: Data) => Promise<unknown> | unknown;
  authorize?: InboxPrincipalAuthorizer;
  warn?: (message: string, details?: Record<string, unknown>) => void;
}

export interface InboxSourceContext {
  store: Store;
  principalId: string;
  nowMs: number;
  adapters: InboxRuntimeAdapters;
  botNames: ReadonlyMap<string, string>;
  flowNames: ReadonlyMap<string, string>;
  groupNames: ReadonlyMap<string, string>;
  activeBotIds: ReadonlySet<string>;
  activeFlowIds: ReadonlySet<string>;
  activeGroupIds: ReadonlySet<string>;
  /** Profile keys already represented by a pending `browser_handoff` attention card. */
  browserHandoffProfiles: Set<string>;
}

export interface InboxSourceProvider {
  readonly name: string;
  /** Item kinds owned by this provider; used to prevent pruning `inbox_triage` receipts if this source transiently degrades. */
  readonly kinds?: readonly UnifiedInboxItemKind[];
  collect(ctx: InboxSourceContext): UnifiedInboxItem[];
}

export interface UnifiedInboxListener {
  onItemAdded?(item: UnifiedInboxItem): void;
  onItemSettled?(itemId: string): void;
  onChanged?(event: InboxChangedEventPayload): void;
}

export interface UnifiedInboxDomain {
  handlers: Handlers;
  registerSource(provider: InboxSourceProvider): () => void;
  subscribe(listener: UnifiedInboxListener): () => void;
  collectSnapshot(options?: { principalId?: string; includeResolved?: boolean; limit?: number }): UnifiedInboxSnapshot;
  getCounts(principalId?: string): UnifiedInboxCounts;
  notifyChanged(): UnifiedInboxCounts;
  registerProjectProposalRejectUndo?(proposalId: string, principalId?: string): string;
}
