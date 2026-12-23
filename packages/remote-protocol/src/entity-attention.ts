/**
 * Shared entity-level attention & active-run projection helpers for Desktop Sidebar
 * and Mobile Assistant / Flow lists.
 *
 * Derives per-entity "Needs attention" summaries (strictly distinguishing blocking
 * `decide` items from actionable `fix` items) directly from `UnifiedInboxSnapshot`
 * with deterministic fallback for legacy hosts that only expose `attention.list`.
 */

import { formatCardActionSingleLineSummary, parseLegacyA2uiActionMessage } from './a2ui-action-message';
import type { UnifiedInboxItem, UnifiedInboxSnapshot } from './inbox';

export type EntityAttentionKind = 'bot' | 'group' | 'flow';

export type EntityAttentionTier = 'decide' | 'fix';

export type EntityAttentionChipKind =
  | 'approval'
  | 'input'
  | 'secret'
  | 'browser_handoff'
  | 'switch_offer'
  | 'mcp_auth'
  | 'browser_auth'
  | 'unattended_blocked'
  | 'failed'
  | 'schedule_paused';

export interface EntityAttentionEntry {
  entityKey: string;
  entityKind: EntityAttentionKind;
  entityId: string;
  /** Highest-priority tier present on this entity (`decide` outranks `fix`). */
  tier: EntityAttentionTier;
  /** Semantic chip kind corresponding to the highest-priority item. */
  chipKind: EntityAttentionChipKind;
  /** Total actionable items (`decide + fix`) attached to this entity. */
  count: number;
  /** Count of blocking decision items (`decide`). */
  decideCount: number;
  /** Count of actionable error/fix items (`fix`). */
  fixCount: number;
  /** Concise single-line title of the top item for list row subtitles. */
  title: string;
  /** Detailed summary of the top item. */
  summary: string;
  sessionId?: string;
  runId?: string;
  createdAt: number;
  updatedAt: number;
  expiresAt?: number;
  /** Present when the top item is a dismissible fix entry (e.g. failed turn/run). */
  dismissItemId?: string;
}

/**
 * Lightweight active-run projection included in remote sync snapshots so mobile
 * and remote desktop clients display background `working` / `thinking` states
 * immediately on connect without fetching full run transcripts.
 */
export interface ActiveEntityRunSummary {
  entityKind: EntityAttentionKind;
  entityId: string;
  runId: string;
  status: string;
  hasActiveToolStep?: boolean;
  activeToolLabel?: string;
  stepIndex?: number;
  stepCount?: number;
  sessionId?: string;
  updatedAt?: number;
}

export interface LegacyAttentionLike {
  id: string;
  kind?: string;
  status?: string;
  runId?: string;
  createdAt?: number;
  expiresAt?: number;
  delegatedToOwner?: boolean;
  approvalViewMode?: string;
  details?: Record<string, unknown>;
}

export interface LegacyRunLike {
  id: string;
  status?: string;
  request?: {
    trigger?: string;
    executor?: { kind?: string; id?: string };
    target?: Record<string, unknown>;
  };
}

const EXPIRING_SOON_WINDOW_MS = 10 * 60_000;

const CHIP_RANK: Readonly<Record<EntityAttentionChipKind, number>> = {
  approval: 0,
  secret: 1,
  input: 2,
  browser_handoff: 3,
  switch_offer: 4,
  mcp_auth: 5,
  browser_auth: 6,
  unattended_blocked: 7,
  failed: 8,
  schedule_paused: 9,
};

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function classifyInboxItemChip(item: UnifiedInboxItem): EntityAttentionChipKind {
  switch (item.kind) {
    case 'attention_approval':
      return 'approval';
    case 'attention_input': {
      const att = item.payload?.attention as { details?: Record<string, unknown> } | undefined;
      const detailType = nonEmptyString(att?.details?.type);
      if (detailType === 'secret_handoff') return 'secret';
      return 'input';
    }
    case 'browser_handoff':
      return 'browser_handoff';
    case 'switch_offer':
      return 'switch_offer';
    case 'mcp_auth_required':
      return 'mcp_auth';
    case 'failed_flow_run':
    case 'failed_bot_turn':
      if (item.payload?.browserAuthRequired) return 'browser_auth';
      if (item.payload?.unattendedBlocked) return 'unattended_blocked';
      return 'failed';
    case 'schedule_or_watcher_paused':
      return 'schedule_paused';
    default:
      return item.group === 'decide' ? 'input' : 'failed';
  }
}

interface ResolvedTarget {
  entityKind: EntityAttentionKind;
  entityId: string;
  sessionId?: string;
  runId?: string;
}

function collectLineageTargets(details: Record<string, unknown> | undefined, fallbackRunId?: string): ResolvedTarget[] {
  if (!details) return [];
  const rootRunId = nonEmptyString(details.rootRunId) ?? fallbackRunId;
  const rootGroupChatId = nonEmptyString(details.rootGroupChatId);
  if (rootGroupChatId) {
    return [
      {
        entityKind: 'group',
        entityId: rootGroupChatId,
        sessionId: nonEmptyString(details.rootGroupSessionId) ?? nonEmptyString(details.rootSessionId),
        runId: rootRunId,
      },
    ];
  }
  const rootBotId = nonEmptyString(details.rootBotId);
  if (rootBotId) {
    return [
      {
        entityKind: 'bot',
        entityId: rootBotId,
        sessionId: nonEmptyString(details.rootSessionId),
        runId: rootRunId,
      },
    ];
  }
  const rootFlowId = nonEmptyString(details.rootFlowId);
  if (rootFlowId) {
    return [{ entityKind: 'flow', entityId: rootFlowId, runId: rootRunId }];
  }
  return [];
}

function isExpiringSoon(expiresAt: number | undefined, nowMs: number): boolean {
  return typeof expiresAt === 'number' && expiresAt > nowMs && expiresAt - nowMs <= EXPIRING_SOON_WINDOW_MS;
}

/**
 * Deterministic comparator for ordering entities inside the "Needs attention" section:
 * 1. `decide` (amber) always outranks `fix` (red).
 * 2. Inside `decide`: items expiring within 10 minutes first (`expiresAt ASC`), then
 *    chip urgency (`approval` / `secret` / `input` / `browser_handoff` / `switch_offer` / `mcp_auth`),
 *    then FIFO (`createdAt ASC`).
 * 3. Inside `fix`: newest failure first (`updatedAt DESC`).
 * 4. Tie-break: lexicographical `entityKey ASC`.
 */
export function compareEntityAttention(
  a: EntityAttentionEntry,
  b: EntityAttentionEntry,
  nowMs: number = Date.now(),
): number {
  const tierDiff = (a.tier === 'decide' ? 0 : 1) - (b.tier === 'decide' ? 0 : 1);
  if (tierDiff !== 0) return tierDiff;

  if (a.tier === 'decide') {
    const aSoon = isExpiringSoon(a.expiresAt, nowMs);
    const bSoon = isExpiringSoon(b.expiresAt, nowMs);
    if (aSoon !== bSoon) return aSoon ? -1 : 1;
    if (aSoon && bSoon && a.expiresAt !== b.expiresAt) {
      return (a.expiresAt ?? 0) - (b.expiresAt ?? 0);
    }
    const chipDiff = CHIP_RANK[a.chipKind] - CHIP_RANK[b.chipKind];
    if (chipDiff !== 0) return chipDiff;
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
  } else {
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
    const chipDiff = CHIP_RANK[a.chipKind] - CHIP_RANK[b.chipKind];
    if (chipDiff !== 0) return chipDiff;
  }

  return a.entityKey.localeCompare(b.entityKey);
}

interface CandidateItem {
  tier: EntityAttentionTier;
  chipKind: EntityAttentionChipKind;
  title: string;
  summary: string;
  sessionId?: string;
  runId?: string;
  createdAt: number;
  updatedAt: number;
  expiresAt?: number;
  dismissItemId?: string;
}

function shouldReplaceTop(existing: EntityAttentionEntry, candidate: CandidateItem, nowMs: number): boolean {
  const pseudoCandidate: EntityAttentionEntry = {
    entityKey: existing.entityKey,
    entityKind: existing.entityKind,
    entityId: existing.entityId,
    tier: candidate.tier,
    chipKind: candidate.chipKind,
    count: 1,
    decideCount: candidate.tier === 'decide' ? 1 : 0,
    fixCount: candidate.tier === 'fix' ? 1 : 0,
    title: candidate.title,
    summary: candidate.summary,
    sessionId: candidate.sessionId,
    runId: candidate.runId,
    createdAt: candidate.createdAt,
    updatedAt: candidate.updatedAt,
    expiresAt: candidate.expiresAt,
    dismissItemId: candidate.dismissItemId,
  };
  return compareEntityAttention(pseudoCandidate, existing, nowMs) < 0;
}

function mergeTarget(
  map: Map<string, EntityAttentionEntry>,
  target: ResolvedTarget,
  candidate: CandidateItem,
  nowMs: number,
): void {
  const entityKey = `${target.entityKind}:${target.entityId}`;
  const existing = map.get(entityKey);
  if (!existing) {
    map.set(entityKey, {
      entityKey,
      entityKind: target.entityKind,
      entityId: target.entityId,
      tier: candidate.tier,
      chipKind: candidate.chipKind,
      count: 1,
      decideCount: candidate.tier === 'decide' ? 1 : 0,
      fixCount: candidate.tier === 'fix' ? 1 : 0,
      title: candidate.title,
      summary: candidate.summary,
      ...(target.sessionId ? { sessionId: target.sessionId } : {}),
      ...(target.runId ? { runId: target.runId } : {}),
      createdAt: candidate.createdAt,
      updatedAt: candidate.updatedAt,
      ...(typeof candidate.expiresAt === 'number' ? { expiresAt: candidate.expiresAt } : {}),
      ...(candidate.dismissItemId ? { dismissItemId: candidate.dismissItemId } : {}),
    });
    return;
  }

  const nextCount = existing.count + 1;
  const nextDecide = existing.decideCount + (candidate.tier === 'decide' ? 1 : 0);
  const nextFix = existing.fixCount + (candidate.tier === 'fix' ? 1 : 0);

  if (shouldReplaceTop(existing, candidate, nowMs)) {
    map.set(entityKey, {
      entityKey,
      entityKind: target.entityKind,
      entityId: target.entityId,
      tier: candidate.tier,
      chipKind: candidate.chipKind,
      count: nextCount,
      decideCount: nextDecide,
      fixCount: nextFix,
      title: candidate.title,
      summary: candidate.summary,
      ...(target.sessionId ? { sessionId: target.sessionId } : {}),
      ...(target.runId ? { runId: target.runId } : {}),
      createdAt: candidate.createdAt,
      updatedAt: candidate.updatedAt,
      ...(typeof candidate.expiresAt === 'number' ? { expiresAt: candidate.expiresAt } : {}),
      ...(candidate.dismissItemId ? { dismissItemId: candidate.dismissItemId } : {}),
    });
  } else {
    existing.count = nextCount;
    existing.decideCount = nextDecide;
    existing.fixCount = nextFix;
  }
}

export interface DeriveEntityAttentionInput {
  inbox?: UnifiedInboxSnapshot | null;
  attentions?: readonly LegacyAttentionLike[];
  runs?: readonly LegacyRunLike[];
  isPendingAttention?: (item: LegacyAttentionLike) => boolean;
  /** When false, only `decide` tier items are included (defaults to true: `decide + fix`). */
  includeFixTier?: boolean;
  nowMs?: number;
}

/**
 * Derives a map of `${entityKind}:${entityId}` -> `EntityAttentionEntry` for all
 * BOTs, Group Chats, and Flows currently requiring human attention.
 */
export function deriveEntityAttentionMap(input: DeriveEntityAttentionInput): Map<string, EntityAttentionEntry> {
  const result = new Map<string, EntityAttentionEntry>();
  const includeFixTier = input.includeFixTier !== false;
  const nowMs = input.nowMs ?? Date.now();

  if (input.inbox && Array.isArray(input.inbox.items)) {
    for (const item of input.inbox.items) {
      const isDecide = item.group === 'decide' || item.blocking === true;
      const isFix = includeFixTier && item.group === 'fix';
      if (!isDecide && !isFix) {
        continue;
      }
      const attPayload = item.payload?.attention as
        | { expiresAt?: unknown; details?: Record<string, unknown> }
        | undefined;
      const effectiveExpiresAt =
        typeof item.expiresAt === 'number'
          ? item.expiresAt
          : typeof attPayload?.expiresAt === 'number'
            ? attPayload.expiresAt
            : undefined;
      if (typeof effectiveExpiresAt === 'number' && effectiveExpiresAt <= nowMs) {
        continue;
      }
      const tier: EntityAttentionTier = isDecide ? 'decide' : 'fix';
      const chipKind = classifyInboxItemChip(item);
      const batchActions = Array.isArray(item.batchActions) ? item.batchActions : [];
      const candidate: CandidateItem = {
        tier,
        chipKind,
        title: typeof item.title === 'string' ? item.title : '',
        summary: typeof item.summary === 'string' ? item.summary : '',
        sessionId: item.entity?.sessionId,
        runId: item.entity?.runId,
        createdAt: typeof item.createdAt === 'number' ? item.createdAt : nowMs,
        updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : nowMs,
        expiresAt: effectiveExpiresAt,
        dismissItemId: tier === 'fix' && batchActions.includes('dismiss') ? item.id : undefined,
      };

      const targets = new Map<string, ResolvedTarget>();
      if (item.entity && (item.entity.kind === 'bot' || item.entity.kind === 'group' || item.entity.kind === 'flow')) {
        const primary: ResolvedTarget = {
          entityKind: item.entity.kind,
          entityId: item.entity.id,
          sessionId: item.entity.sessionId,
          runId: item.entity.runId,
        };
        targets.set(`${primary.entityKind}:${primary.entityId}`, primary);
      }

      if (attPayload && typeof attPayload === 'object' && 'details' in attPayload) {
        const lineageTargets = collectLineageTargets(attPayload.details, item.entity.runId);
        for (const t of lineageTargets) {
          const k = `${t.entityKind}:${t.entityId}`;
          if (!targets.has(k)) targets.set(k, t);
        }
      }

      for (const target of targets.values()) {
        mergeTarget(result, target, candidate, nowMs);
      }
    }
    return result;
  }

  // Legacy host fallback when `inbox.snapshot` is unavailable.
  const isPending = input.isPendingAttention ?? ((item: LegacyAttentionLike) => item.status === 'pending');
  const runsById = new Map<string, LegacyRunLike>();
  for (const run of input.runs ?? []) {
    if (run && typeof run.id === 'string') runsById.set(run.id, run);
  }

  for (const item of input.attentions ?? []) {
    if (!isPending(item)) continue;
    if (item.approvalViewMode === 'readonly_waiting' || (item.kind !== 'input' && item.delegatedToOwner === true)) {
      continue;
    }
    if (typeof item.expiresAt === 'number' && item.expiresAt <= nowMs) continue;
    const details = item.details;
    const detailType = nonEmptyString(details?.type);
    const chipKind: EntityAttentionChipKind =
      detailType === 'browser_handoff'
        ? 'browser_handoff'
        : item.kind === 'approval'
          ? 'approval'
          : detailType === 'secret_handoff'
            ? 'secret'
            : 'input';
    const title =
      nonEmptyString(details?.summary) ??
      nonEmptyString(details?.title) ??
      nonEmptyString(details?.toolName) ??
      (chipKind === 'approval' ? 'Approval required' : 'Input required');
    const createdAt = typeof item.createdAt === 'number' ? item.createdAt : nowMs;
    const candidate: CandidateItem = {
      tier: 'decide',
      chipKind,
      title,
      summary: title,
      runId: item.runId,
      createdAt,
      updatedAt: createdAt,
      expiresAt: item.expiresAt,
    };

    const targets = new Map<string, ResolvedTarget>();
    for (const t of collectLineageTargets(details, item.runId)) {
      targets.set(`${t.entityKind}:${t.entityId}`, t);
    }

    const run = item.runId ? runsById.get(item.runId) : undefined;
    if (run?.request?.trigger === 'group_message' && nonEmptyString(run.request.target?.groupChatId)) {
      const id = nonEmptyString(run.request.target?.groupChatId)!;
      targets.set(`group:${id}`, {
        entityKind: 'group',
        entityId: id,
        sessionId: nonEmptyString(run.request.target?.groupSessionId) ?? nonEmptyString(run.request.target?.sessionId),
        runId: run.id,
      });
    } else if (run?.request?.executor?.kind === 'bot' && nonEmptyString(run.request.executor.id)) {
      const id = nonEmptyString(run.request.executor.id)!;
      targets.set(`bot:${id}`, {
        entityKind: 'bot',
        entityId: id,
        sessionId: nonEmptyString(run.request.target?.sessionId),
        runId: run.id,
      });
    } else if (run?.request?.executor?.kind === 'flow' && nonEmptyString(run.request.executor.id)) {
      const id = nonEmptyString(run.request.executor.id)!;
      targets.set(`flow:${id}`, {
        entityKind: 'flow',
        entityId: id,
        runId: run.id,
      });
    } else if (nonEmptyString(details?.groupChatId)) {
      const id = nonEmptyString(details?.groupChatId)!;
      targets.set(`group:${id}`, {
        entityKind: 'group',
        entityId: id,
        sessionId: nonEmptyString(details?.sessionId),
        runId: item.runId,
      });
    } else if (nonEmptyString(details?.botId)) {
      const id = nonEmptyString(details?.botId)!;
      targets.set(`bot:${id}`, {
        entityKind: 'bot',
        entityId: id,
        sessionId: nonEmptyString(details?.sessionId),
        runId: item.runId,
      });
    } else if (nonEmptyString(details?.flowId)) {
      const id = nonEmptyString(details?.flowId)!;
      targets.set(`flow:${id}`, {
        entityKind: 'flow',
        entityId: id,
        runId: item.runId,
      });
    }

    for (const target of targets.values()) {
      mergeTarget(result, target, candidate, nowMs);
    }
  }

  return result;
}

/**
 * Strips Markdown syntax and collapses whitespace into a clean, bounded single-line
 * preview string suitable for BOT and Group Chat list rows.
 */
export function stripMarkdownPreview(raw: string | null | undefined, maxLen = 120): string {
  if (typeof raw !== 'string' || !raw) return '';
  if (raw.startsWith('[A2UI Action] ')) {
    const legacy = parseLegacyA2uiActionMessage(raw);
    if (legacy) {
      const summary = formatCardActionSingleLineSummary(legacy, { includeCardTitle: true }).trim();
      if (summary) {
        return summary.length > maxLen ? `${summary.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…` : summary;
      }
    }
  }
  let text = raw
    // Remove fenced code block markers while keeping concise content
    .replace(/```[\w-]*\n?/g, ' ')
    // Unwrap markdown images/links: ![alt](url) or [label](url) -> label
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    // Strip heading / blockquote / list prefixes at line starts
    .replace(/(^|\n)\s*(?:#{1,6}\s+|>\s+|[-*+]\s+|\d+\.\s+)/g, ' ')
    // Strip inline emphasis underscores only at word/punctuation boundaries so code identifiers like `run_shell` stay intact
    .replace(/(^|[\s([{"'])(_{1,2})(?=\S)(.+?)(?<=\S)\2(?=$|[\s)\]}"'.,!?;:])/g, '$1$3')
    // Strip remaining inline formatting delimiters (backticks, asterisks, strikethrough)
    .replace(/[`*~]+/g, '')
    // Collapse all whitespace including zero-width characters
    .replace(/[\s\u200B-\u200D\u2060\uFEFF]+/g, ' ')
    .trim();

  if (!text) return '';
  if (text.length > maxLen) {
    text = `${text.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
  }
  return text;
}
