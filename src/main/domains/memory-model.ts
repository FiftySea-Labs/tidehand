import { HostError, type Item, type MemoryTier } from '../../shared/host';
import { SECRET_CREDENTIAL_RE } from '../policy/redact';

export { SECRET_CREDENTIAL_RE };

export const ESSENTIAL_MEMORY_BUDGET_BYTES = 8_192;
/** Hard cap for pinned essential memories (75% of budget), always reserving >= 2 KB for dynamic essential writes. */
export const PINNED_MEMORY_CAP_BYTES = 6_144;
export const MAX_SINGLE_MEMORY_TEXT_CHARS = 4_000;
export const MAX_SINGLE_ESSENTIAL_BYTES = 2_000;
export const GLOBAL_USER_PROFILE_MAX_BYTES = 2_048;
export const GLOBAL_USER_PROFILE_TABLE = 'global_user_profile';
export const MEMORY_CHANGE_LOG_TABLE = 'memory_change_log';
export const MEMORY_SESSION_SNAPSHOTS_TABLE = 'memory_session_snapshots';
export const MEMORY_CURATION_BATCHES_TABLE = 'memory_curation_batches';
export const MEMORY_READD_GUARDS_TABLE = 'memory_readd_guards';
export const MEMORY_CURATION_STATE_TABLE = 'memory_curation_state';

export const MEMORY_CHANGE_LOG_MAX_PER_BOT = 200;
export const MEMORY_READD_GUARD_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Cross-session suppression TTL when the user explicitly dismisses/rejects an auto-generated memory (90 days). */
export const MEMORY_USER_REJECT_GUARD_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const MEMORY_CANDIDATE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
export const MEMORY_READD_SIMILARITY_THRESHOLD = 0.8;
/** Lower similarity threshold applied strictly when candidate cites the same rejected source message(s). */
export const MEMORY_READD_SOURCE_SIMILARITY_THRESHOLD = 0.55;
export const MEMORY_READD_MIN_SHARED_TOKENS = 2;

export type MemoryStatus = 'active' | 'paused' | 'retired';
export type MemorySourceKind = 'manual' | 'auto_chat' | 'auto_review';
export type MemoryDemoteReason = 'overflow' | 'curation' | 'user';
export type MemoryRetireReason = 'expired' | 'merged' | 'contradicted' | 'obsolete' | 'rejected_by_user' | 'user';
export type MemoryCurationCadence = 'daily' | 'weekly' | 'off';
export type MemoryCurationTrigger = 'scheduled' | 'manual' | 'expiry_sweep' | 'global_tidy' | 'review_auto_settle';
export type MemoryCurationBatchStatus = 'applied' | 'undone' | 'partially_undone' | 'no_op' | 'failed';

export interface MemoryAutoUpdateMeta {
  at: number;
  previousText: string;
  previousVersion: number;
  source: 'auto_chat' | 'auto_review';
  batchId?: string;
  controlActionId?: string;
  acknowledged?: boolean;
}

export type GlobalUserProfileRecord = Item & {
  id: 'owner';
  version: number;
  displayName?: string;
  text: string;
  updatedAt: number;
};

export type Memory = Item & {
  version: number;
  botId: string;
  text: string;
  tier?: MemoryTier;
  enabled: boolean;
  status?: MemoryStatus;
  ownerPrincipalId?: string;
  visibility?: 'private' | 'shared';
  userEdited?: boolean;
  sourceKind?: MemorySourceKind;
  lastAutoUpdate?: MemoryAutoUpdateMeta;
  pinned?: boolean;
  pinnedAt?: number;
  until?: string;
  sourceRefs: string[];
  mergedFromIds?: string[];
  demoteReason?: MemoryDemoteReason;
  lastDemotedAt?: number;
  retiredAt?: number;
  retiredReason?: MemoryRetireReason;
  retiredNote?: string;
  retiredBatchId?: string;
  mergedIntoId?: string;
  createdAt?: number;
  updatedAt: number;
};

export function resolveMemoryOwnerFromInput(
  input: Record<string, unknown>,
  previous?: Pick<Memory, 'ownerPrincipalId' | 'visibility'>,
): { ownerPrincipalId?: string; visibility?: 'private' | 'shared' } {
  const originPid =
    typeof (input.origin as { principalId?: unknown } | undefined)?.principalId === 'string'
      ? String((input.origin as { principalId: string }).principalId).trim()
      : '';
  const ownerPrincipalId =
    previous?.ownerPrincipalId?.trim() || (originPid && originPid !== 'owner' ? originPid : undefined);
  const visibility: 'private' | 'shared' | undefined =
    ownerPrincipalId && ownerPrincipalId !== 'owner'
      ? 'private'
      : previous?.visibility === 'shared'
        ? 'shared'
        : undefined;
  return {
    ...(ownerPrincipalId ? { ownerPrincipalId } : {}),
    ...(visibility ? { visibility } : {}),
  };
}

export function buildVisibilityUpdatedMemory(row: Memory, rawVisibility: unknown, nowMs: number): Memory {
  if (row.ownerPrincipalId && row.ownerPrincipalId !== 'owner') {
    throw new HostError('ACL_FORBIDDEN', { reason: 'ONLY_OWNER_MEMORY_SHAREABLE' });
  }
  return {
    ...row,
    visibility: rawVisibility === 'shared' ? 'shared' : 'private',
    version: row.version + 1,
    updatedAt: nowMs,
  };
}

export function matchesMemoryOwnerScope(row: Pick<Memory, 'ownerPrincipalId'>, ownerPrincipalId?: string): boolean {
  return (row.ownerPrincipalId?.trim() || 'owner') === (ownerPrincipalId?.trim() || 'owner');
}

export function isActiveEssentialForOwner(row: Memory, botId: string, ownerPrincipalId?: string): boolean {
  return (
    row.botId === botId &&
    matchesMemoryOwnerScope(row, ownerPrincipalId) &&
    effectiveStatus(row) === 'active' &&
    effectiveTier(row) === 'essential'
  );
}

export function findActiveDuplicateMemory(
  rows: readonly Memory[],
  botId: string,
  ownerPrincipalId: string | undefined,
  normalizedText: string,
): Memory | undefined {
  return rows
    .map(normalizeMemoryRecord)
    .find(
      (row) =>
        row.botId === botId &&
        matchesMemoryOwnerScope(row, ownerPrincipalId) &&
        effectiveStatus(row) === 'active' &&
        row.text.trim().toLowerCase() === normalizedText,
    );
}

export function buildMemberScopedMemoryBudget(
  snap: {
    items: Memory[];
    allEssentialItems: Memory[];
    essentialLimit: number;
    pinnedLimit: number;
  },
  originPrincipalId: string,
) {
  const ownItems = snap.items.filter((r) => matchesMemoryOwnerScope(r, originPrincipalId));
  const ownEssentials = snap.allEssentialItems.filter((r) => matchesMemoryOwnerScope(r, originPrincipalId));
  const ownPinned = ownEssentials.filter((r) => r.pinned === true);
  return {
    essentialBytes: byteLengthOfMemories(ownEssentials),
    essentialLimit: snap.essentialLimit,
    essentialCount: ownEssentials.length,
    pinnedBytes: byteLengthOfMemories(ownPinned),
    pinnedLimit: snap.pinnedLimit,
    pinnedCount: ownPinned.length,
    expiredActiveCount: 0,
    retiredCount: 0,
    searchableCount: ownItems.length - ownEssentials.length,
    totalActiveCount: ownItems.length,
    latestUndoableBatch: null,
  };
}

export type MemoryRevision = Memory & { memoryId: string };

export type Candidate = Item & {
  version: number;
  botId: string;
  text: string;
  status: 'pending' | 'accepted' | 'rejected' | 'invalidated' | 'expired';
  sourceRefs: string[];
  reviewId: string;
  targetMemoryId?: string;
  targetVersion?: number;
  until?: string;
  tier?: MemoryTier;
  confidence?: 'high' | 'medium';
  createdAt: number;
};

export type MemoryOverflowNotice = {
  id: string;
  textPreview: string;
  until?: string;
};

export type MemoryWriteResult = Memory & {
  overflowed?: MemoryOverflowNotice[];
  demotedRestoredIds?: string[];
};

export type MemoryChangeOp =
  | 'added'
  | 'updated'
  | 'tier_changed'
  | 'pinned_changed'
  | 'expiry_changed'
  | 'paused'
  | 'retired'
  | 'restored'
  | 'deleted'
  | 'batch_undone';

export type MemoryChangeActor = 'user' | 'bot' | 'overflow' | 'curation' | 'curation_undo' | 'source_invalidate';

export type MemoryChangeLogEntry = Item & {
  botId: string;
  epoch: number;
  memoryId: string;
  op: MemoryChangeOp;
  actor: MemoryChangeActor;
  batchId?: string;
  beforeTier?: MemoryTier;
  afterTier?: MemoryTier;
  beforeActive?: boolean;
  afterActive?: boolean;
  textPreview?: string;
  until?: string;
  pinned?: boolean;
  createdAt: number;
};

export type FrozenMemoryItemRef = {
  id: string;
  version: number;
  until?: string;
  textHash: string;
};

export type MemorySessionSnapshot = Item & {
  botId: string;
  sessionId: string;
  scopeKind: 'bot_chat' | 'group_chat';
  compactionKey: string;
  frozenEpoch: number;
  frozenDate: string;
  profileVersion: number;
  renderedProfile?: string;
  renderedBlock: string;
  frozenItems: FrozenMemoryItemRef[];
  searchableCountAtFreeze: number;
  omittedCountAtFreeze: number;
  deltaAccumulatedCount: number;
  frozenAt: number;
  lastUsedAt: number;
};

export type MemoryCurationItemSummary = {
  op: 'added' | 'updated' | 'merged' | 'demoted' | 'retired' | 'expired';
  primaryId: string;
  affectedIds: string[];
  textPreview: string;
  reason?: string;
};

export type MemoryCurationBatch = Item & {
  version: number;
  botId: string;
  trigger: MemoryCurationTrigger;
  status: MemoryCurationBatchStatus;
  localDate: string;
  runId?: string;
  baseMemoryEpoch: number;
  afterMemoryEpoch: number;
  counts: {
    added?: number;
    updated?: number;
    merged: number;
    demoted: number;
    retired: number;
    expired: number;
  };
  items: MemoryCurationItemSummary[];
  /** Untruncated list of merge-group member IDs for atomic conflict skipping on undo. */
  mergeGroups?: string[][];
  /** Memory IDs newly created by an auto-settled review batch (retired on undo). */
  createdMemoryIds?: string[];
  beforeStates: Record<string, Memory>;
  afterVersions: Record<string, number>;
  readdGuardIds: string[];
  skippedConflictIds?: string[];
  createdAt: number;
  undoneAt?: number;
  error?: string;
};

export type MemoryCurationBatchPublicView = Omit<
  MemoryCurationBatch,
  'beforeStates' | 'afterVersions' | 'readdGuardIds' | 'mergeGroups' | 'createdMemoryIds'
> & {
  undoable: boolean;
};

export type MemoryReaddGuardReason =
  | 'user_delete'
  | 'user_revoke'
  | 'user_reject'
  | 'candidate_reject'
  | 'curation_retire'
  | 'curation_merge';

export type MemoryReaddGuard = Item & {
  botId: string;
  /** Optional principal scope (`undefined` / `'owner'` for host owner; member ID for isolated shared members). */
  ownerPrincipalId?: string;
  sourceMemoryId: string;
  batchId?: string;
  normalizedText: string;
  tokens: string[];
  /** Originating conversation message IDs so re-extraction from the same exchange is permanently suppressed. */
  sourceMessageIds?: string[];
  reason: MemoryReaddGuardReason;
  createdAt: number;
  expiresAt: number;
};

export type MemoryCurationState = Item & {
  botId: string;
  version: number;
  enabled: boolean;
  cadence: MemoryCurationCadence;
  lastCuratedEpoch: number;
  lastCuratedDate?: string;
  lastExpirySweepDate?: string;
  lastBatchId?: string;
  consecutiveFailures: number;
  backoffUntil?: number;
  updatedAt: number;
};

export type MemoryUndoConflictKind =
  | 'modified_after_batch'
  | 'hard_deleted'
  | 'source_deleted'
  | 'superseded_by_later_batch';

export type MemoryUndoConflict = {
  memoryId: string;
  kind: MemoryUndoConflictKind;
  textPreview: string;
  currentTextPreview?: string;
  groupIds?: string[];
};

export type MemoryUndoPreview = {
  batchId: string;
  canStrictUndo: boolean;
  alreadyUndone: boolean;
  totalAffected: number;
  restorableCount: number;
  conflicts: MemoryUndoConflict[];
};

export type MemoryUndoResult = {
  ok: true;
  alreadyUndone?: boolean;
  partiallyUndone?: boolean;
  restoredCount: number;
  skippedConflictIds?: string[];
  clearedExpiredUntilIds?: string[];
  demotedRestoredIds?: string[];
  batch: MemoryCurationBatchPublicView;
};

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const CJK_SEQ_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const LATIN_WORD_RE = /[a-z0-9][a-z0-9_-]{1,}/g;
const ENGLISH_STOPWORDS = new Set([
  'the',
  'and',
  'for',
  'that',
  'this',
  'with',
  'from',
  'have',
  'will',
  'your',
  'user',
  'always',
  'prefer',
  'prefers',
  'like',
  'likes',
  'very',
  'just',
  'only',
  'also',
  'into',
  'when',
  'then',
  'than',
  'what',
  'should',
  'would',
  'could',
  'about',
  'over',
  'under',
]);

export function effectiveTier(row: Pick<Memory, 'tier'>): MemoryTier {
  return row.tier === 'searchable' ? 'searchable' : 'essential';
}

export function effectiveStatus(row: Pick<Memory, 'status' | 'enabled'>): MemoryStatus {
  if (row.status === 'active' || row.status === 'paused' || row.status === 'retired') {
    return row.status;
  }
  return row.enabled ? 'active' : 'paused';
}

export function normalizeTier(value: unknown, fallback: MemoryTier = 'essential'): MemoryTier {
  if (value === undefined || value === null || value === '') return fallback;
  if (value === 'essential' || value === 'searchable') return value;
  throw new HostError('INVALID_FIELD', { field: 'tier' });
}

export function normalizeMemoryRecord(row: Memory): Memory {
  const tier = effectiveTier(row);
  const status = effectiveStatus(row);
  const enabled = status === 'active';
  const pinned = enabled && tier === 'essential' && row.pinned === true;
  const createdAt = typeof row.createdAt === 'number' && Number.isFinite(row.createdAt) ? row.createdAt : row.updatedAt;
  const normalized: Memory = {
    ...row,
    tier,
    status,
    enabled,
    createdAt,
  };
  if (pinned) {
    normalized.pinned = true;
    normalized.pinnedAt = typeof row.pinnedAt === 'number' ? row.pinnedAt : row.updatedAt;
  } else {
    delete normalized.pinned;
    delete normalized.pinnedAt;
  }
  if (status !== 'retired') {
    delete normalized.retiredAt;
    delete normalized.retiredReason;
    delete normalized.retiredNote;
    delete normalized.retiredBatchId;
    delete normalized.mergedIntoId;
  }
  return normalized;
}

export function byteLengthOfText(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

export function byteLengthOfMemories(items: readonly Pick<Memory, 'text'>[]): number {
  return items.reduce((sum, item) => sum + byteLengthOfText(item.text), 0);
}

export function localDateString(nowMs = Date.now(), timeZone?: string): string {
  const tz = timeZone?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date(nowMs));
    const pick = (kind: string) => parts.find((part) => part.type === kind)?.value ?? '';
    const built = `${pick('year')}-${pick('month')}-${pick('day')}`;
    if (ISO_DATE_RE.test(built)) return built;
  } catch {
    // Fall back to UTC ISO date when timezone formatting fails.
  }
  return new Date(nowMs).toISOString().slice(0, 10);
}

/**
 * Validates and normalizes an optional local expiry date (`YYYY-MM-DD`).
 * Rejects impossible calendar dates such as `2026-02-31`.
 */
export function cleanLocalDate(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string') throw new HostError('INVALID_FIELD', { field: 'until' });
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const match = ISO_DATE_RE.exec(trimmed);
  if (!match) throw new HostError('INVALID_FIELD', { field: 'until', reason: 'Expected YYYY-MM-DD date.' });
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    throw new HostError('INVALID_FIELD', { field: 'until', reason: 'Invalid calendar date.' });
  }
  return trimmed;
}

export function isMemoryExpired(row: Pick<Memory, 'until'>, localToday: string): boolean {
  return Boolean(row.until && ISO_DATE_RE.test(row.until) && localToday > row.until);
}

export function isCandidateExpired(row: { status?: string; createdAt?: number }, nowMs: number = Date.now()): boolean {
  if (row.status === 'expired') return true;
  if (row.status !== 'pending') return false;
  return (
    typeof row.createdAt === 'number' &&
    Number.isFinite(row.createdAt) &&
    nowMs - row.createdAt >= MEMORY_CANDIDATE_TTL_MS
  );
}

export function isMemoryEffectiveForPrompt(
  row: Pick<Memory, 'status' | 'enabled' | 'until'>,
  localToday: string,
): boolean {
  return effectiveStatus(row) === 'active' && !isMemoryExpired(row, localToday);
}

export function containsSecretCredential(value: string): boolean {
  return SECRET_CREDENTIAL_RE.test(value);
}

export function normalizeTextForMatch(value: string): string {
  return value.toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * Bilingual tokenizer producing Latin words (excluding stopwords) and CJK bigrams
 * so containment similarity works reliably across Chinese, Japanese, Korean, and English text.
 */
export function tokenizeForReaddGuard(value: string): string[] {
  const lower = value.toLowerCase();
  const tokens = new Set<string>();

  for (const match of lower.matchAll(LATIN_WORD_RE)) {
    const word = match[0];
    if (!ENGLISH_STOPWORDS.has(word)) {
      tokens.add(word);
    }
  }

  for (const match of lower.matchAll(CJK_SEQ_RE)) {
    const seq = match[0];
    if (seq.length === 1) {
      tokens.add(seq);
      continue;
    }
    for (let i = 0; i < seq.length - 1; i++) {
      tokens.add(seq.slice(i, i + 2));
    }
  }

  return [...tokens];
}

export function readdSimilarityMatchWithThreshold(
  candidateText: string,
  guardNormalizedText: string,
  guardTokens: readonly string[],
  threshold: number,
): boolean {
  const normalized = normalizeTextForMatch(candidateText);
  if (!normalized || !guardNormalizedText) return false;
  if (normalized === guardNormalizedText) return true;

  const candidateTokens = new Set(tokenizeForReaddGuard(candidateText));
  const guardSet = new Set(guardTokens);
  if (candidateTokens.size === 0 || guardSet.size === 0) return false;

  let shared = 0;
  for (const token of candidateTokens) {
    if (guardSet.has(token)) shared += 1;
  }
  if (shared < MEMORY_READD_MIN_SHARED_TOKENS) return false;
  const containment = shared / Math.min(candidateTokens.size, guardSet.size);
  return containment >= threshold;
}

/**
 * Containment-based similarity check preventing recently retired or deleted facts
 * from being silently resurrected by automated background reviews or merges.
 */
export function readdSimilarityMatch(
  candidateText: string,
  guardNormalizedText: string,
  guardTokens: readonly string[],
): boolean {
  return readdSimilarityMatchWithThreshold(
    candidateText,
    guardNormalizedText,
    guardTokens,
    MEMORY_READD_SIMILARITY_THRESHOLD,
  );
}

export function toPublicCurationBatch(batch: MemoryCurationBatch): MemoryCurationBatchPublicView {
  const {
    beforeStates: _before,
    afterVersions: _after,
    readdGuardIds: _guards,
    mergeGroups: _groups,
    createdMemoryIds: _created,
    ...rest
  } = batch;
  return {
    ...rest,
    undoable: batch.status === 'applied' && Object.keys(batch.afterVersions).length > 0,
  };
}
