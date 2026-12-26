import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  makeInboxItemId,
  type ResolvedInboxItem,
  type SkillLearningSuggestionDto,
  type UnifiedInboxItem,
} from '@tidehand/remote-protocol';
import { z } from 'zod';
import {
  defineTypedHandler,
  HostError,
  type ControlActionKind,
  type ControlActionRecord,
  type Data,
  type Handlers,
  type Item,
  type Run,
  type Store,
} from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { listManagedSkillsBaseDirs, resolveManagedSkillsRoot } from '../policy/storage-layout';
import { createLogger } from '../diagnostics/logger';
import { readBoundedFile, within } from '../platform/safe-fs';
import { OWNER_PRINCIPAL_ID } from '../remote/acl';
import { MAX_SYNTHESIS_REWRITABLE_SKILL_BYTES, SKILL_SYNTHESIS_HEADROOM_BYTES } from '../skills/limits';

const MAX_SKILL_MD_BYTES = MAX_SYNTHESIS_REWRITABLE_SKILL_BYTES + SKILL_SYNTHESIS_HEADROOM_BYTES; // 24,000 bytes (pinned for learning drafts)
import { clipInboxText, type InboxSourceContext, type InboxSourceProvider } from './inbox-types';
import { isBotMemoryTainted } from './settings-tools/guards';
import {
  buildCompactSkillDiffPreview,
  computeSuggestionDedupeFingerprint,
  isManagedSkillPath,
  markSkillLearningSuggestionsStaleForSkill,
  type StoredSkill,
  validateSkillMetadataNoSecrets,
  validateSkillRevisionQuality,
} from './skill-learning-tools';
import {
  countUserCorrectionMessages,
  extractSubstantiveToolChainCount,
  extractToolFailureRecoveryCount,
  SKILL_LEARNING_SUBSTANTIVE_TOOL_CHAIN_THRESHOLD,
} from './skill-learning-trigger';
import type { createSkills } from './skills';
import { isSystemSkillId } from './system-skills';

export {
  buildCompactSkillDiffPreview,
  computeSuggestionDedupeFingerprint,
  markSkillLearningSuggestionsStaleForSkill,
  SKILL_LEARNING_SUBSTANTIVE_TOOL_CHAIN_THRESHOLD,
};

const log = createLogger('domains:skill-learning-suggestions');

export const SKILL_LEARNING_SUGGESTIONS_TABLE = STORE_TABLES.skill_learning_suggestions;
export const SKILL_LEARNING_SETTINGS_TABLE = STORE_TABLES.skill_learning_settings;
export const SKILL_LEARNING_SETTINGS_ID = 'global';
export const SKILL_LEARNING_COOLDOWN_MS = 24 * 60 * 60_000;
export const SKILL_LEARNING_MAX_PENDING_PER_BOT = 3;
export const SKILL_LEARNING_DEFAULT_LIST_LIMIT = 50;
export const SKILL_LEARNING_MAX_LIST_LIMIT = 100;
export const SKILL_LEARNING_CLOSE_DRAIN_TIMEOUT_MS = 5_000;

export type SkillLearningSynthesizer = (params: {
  botId: string;
  sessionId: string;
  signals: SkillLearningTriggerSignals;
  signal?: AbortSignal;
}) => Promise<SkillLearningDraftProposal | null> | SkillLearningDraftProposal | null;

const SAFE_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

export type SkillLearningSuggestionRecord = Item & SkillLearningSuggestionDto;

export interface SkillLearningSettingsRecord extends Item {
  readonly enabled: boolean;
  readonly version: number;
  readonly updatedAt: number;
}

export interface SkillLearningTriggerSignals {
  readonly toolFailureRecoveryCount: number;
  readonly userCorrectionCount: number;
  readonly substantiveToolChainCount: number;
  readonly activeManagedSkillIds: readonly string[];
}

export interface SkillLearningTriggerResult {
  readonly eligible: boolean;
  readonly reason:
    | 'eligible'
    | 'disabled'
    | 'session_not_found'
    | 'not_owner_1on1'
    | 'memory_tainted'
    | 'cooldown_active'
    | 'pending_cap_reached'
    | 'no_signal';
  readonly signals: SkillLearningTriggerSignals;
}

export const skillLearningDraftSchema = z.strictObject({
  action: z.enum(['update', 'create']),
  targetSkillId: z.string().trim().min(1).max(200).optional(),
  targetSlug: z.string().trim().min(1).max(64).optional(),
  targetSkillName: z.string().trim().min(1).max(120),
  summary: z.string().trim().min(5).max(240),
  rationale: z.string().trim().min(5).max(400),
  draftContent: z
    .string()
    .min(1)
    .max(MAX_SKILL_MD_BYTES)
    .refine((value) => value.trim().length > 0, 'draftContent cannot be empty.'),
  baseRevision: z.number().int().positive().optional(),
});

export type SkillLearningDraftProposal = z.infer<typeof skillLearningDraftSchema>;

type SessionRow = Item & {
  botId: string;
  purpose?: string;
  archived?: boolean;
  visibility?: 'private' | 'shared';
  ownerPrincipalId?: string;
  channelKey?: string;
};

type MessageRow = Item & {
  botId: string;
  sessionId: string;
  seq?: number;
  role: 'user' | 'assistant' | 'system';
  text?: string;
  senderKind?: string;
  origin?: Data;
};

type BotRow = Item & {
  dedicatedPrincipalId?: string;
};

function sanitizeSlug(raw: string): string {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return normalized || 'learned-skill';
}

function resolveUniqueCreateSlug(params: {
  store: Store;
  rawSlug: string;
  targetSkillName: string;
  draftContent: string;
  dataRoot?: string;
}): string {
  const base = sanitizeSlug(params.rawSlug);
  const hashSuffix = createHash('sha256')
    .update(`${params.targetSkillName}\0${params.draftContent.trim()}`)
    .digest('hex')
    .slice(0, 6);
  const needsSuffix = (candidate: string): boolean => {
    if (params.dataRoot) {
      const candidateDir = resolve(params.dataRoot, 'skills', candidate);
      if (existsSync(candidateDir)) return true;
    }
    return params.store
      .list<SkillLearningSuggestionRecord>(SKILL_LEARNING_SUGGESTIONS_TABLE)
      .some((row) => row.action === 'create' && row.status === 'pending' && row.targetSlug === candidate);
  };
  if (base === 'learned-skill' || needsSuffix(base)) {
    return `${base.slice(0, 57)}-${hashSuffix}`;
  }
  return base;
}

function getSkillLearningSettings(store: Store, nowMs: number): SkillLearningSettingsRecord {
  const existing = store.get<SkillLearningSettingsRecord>(SKILL_LEARNING_SETTINGS_TABLE, SKILL_LEARNING_SETTINGS_ID);
  if (existing && typeof existing.enabled === 'boolean') {
    return existing;
  }
  return {
    id: SKILL_LEARNING_SETTINGS_ID,
    enabled: true,
    version: 1,
    updatedAt: nowMs,
  };
}

function isOwnerOneOnOneSession(store: Store, botId: string, sessionId: string): SessionRow | undefined {
  const session = store.get<SessionRow>(STORE_TABLES.bot_sessions, sessionId);
  if (!session || session.botId !== botId || session.archived) return undefined;
  if (session.purpose && session.purpose !== 'chat') return undefined;
  if (session.visibility === 'shared') return undefined;
  if (session.ownerPrincipalId && session.ownerPrincipalId !== OWNER_PRINCIPAL_ID) return undefined;
  if (session.channelKey?.startsWith('group:')) return undefined;
  return session;
}

function isNonOwnerOrNonPrivateRun(run: Run): boolean {
  const origin = run.request.origin;
  if (!origin) return false;
  if (origin.nonOwner === true) return true;
  if (
    typeof origin.principalId === 'string' &&
    origin.principalId.trim() &&
    origin.principalId !== OWNER_PRINCIPAL_ID
  ) {
    return true;
  }
  if (origin.isGroupChat === true) return true;
  if (origin.kind === 'webhook' || origin.kind === 'schedule') return true;
  if (origin.kind === 'channel') {
    if (origin.isOwner !== true || origin.chatType === 'group') return true;
  }
  return false;
}

function collectActiveManagedSkillIds(store: Store, botId: string, dataRoot?: string): string[] {
  const seen = new Set<string>();
  const skills = store.list<StoredSkill>(STORE_TABLES.skills);
  const managedById = new Map<string, StoredSkill>();
  for (const skill of skills) {
    if (skill.status === 'removed' || !skill.enabled || isSystemSkillId(skill.id)) continue;
    if (dataRoot && !isManagedSkillPath(skill.path, dataRoot)) continue;
    managedById.set(skill.id, skill);
  }
  const optedOutIds = new Set<string>();
  for (const opt of store.list<Item & { executor?: { kind?: string; id?: string }; skillId?: string }>(
    STORE_TABLES.skill_optouts,
  )) {
    if (opt.executor?.kind === 'bot' && opt.executor.id === botId && typeof opt.skillId === 'string') {
      optedOutIds.add(opt.skillId);
    }
  }
  for (const ref of store.list<Item & { executor?: { kind?: string; id?: string }; skillId?: string }>(
    STORE_TABLES.capability_refs,
  )) {
    if (
      ref.executor?.kind === 'bot' &&
      ref.executor.id === botId &&
      ref.skillId &&
      managedById.has(ref.skillId) &&
      !optedOutIds.has(ref.skillId)
    ) {
      seen.add(ref.skillId);
    }
  }
  for (const skillId of managedById.keys()) {
    if (!optedOutIds.has(skillId)) {
      seen.add(skillId);
    }
  }
  return [...seen];
}

/**
 * Deterministic, zero-LLM pre-filter deciding whether a completed owner 1:1 session
 * contains concrete learning signals worthy of a Skill revision suggestion.
 */
export function evaluateSkillLearningTrigger(params: {
  store: Store;
  botId: string;
  sessionId: string;
  dataRoot?: string;
  nowMs?: number;
}): SkillLearningTriggerResult {
  const { store, botId, sessionId, dataRoot } = params;
  const nowMs = params.nowMs ?? Date.now();
  const emptySignals: SkillLearningTriggerSignals = {
    toolFailureRecoveryCount: 0,
    userCorrectionCount: 0,
    substantiveToolChainCount: 0,
    activeManagedSkillIds: [],
  };

  if (!getSkillLearningSettings(store, nowMs).enabled) {
    return { eligible: false, reason: 'disabled', signals: emptySignals };
  }

  const session = store.get<SessionRow>(STORE_TABLES.bot_sessions, sessionId);
  if (!session || session.botId !== botId) {
    return { eligible: false, reason: 'session_not_found', signals: emptySignals };
  }
  if (!isOwnerOneOnOneSession(store, botId, sessionId)) {
    return { eligible: false, reason: 'not_owner_1on1', signals: emptySignals };
  }
  const bot = store.get<BotRow>(STORE_TABLES.bots, botId);
  if (bot?.dedicatedPrincipalId && bot.dedicatedPrincipalId !== OWNER_PRINCIPAL_ID) {
    return { eligible: false, reason: 'not_owner_1on1', signals: emptySignals };
  }
  if (isBotMemoryTainted(store, botId)) {
    return { eligible: false, reason: 'memory_tainted', signals: emptySignals };
  }

  const allSessionRuns = store
    .list<Run>(STORE_TABLES.runs)
    .filter(
      (run) =>
        run.request.executor.kind === 'bot' &&
        run.request.executor.id === botId &&
        run.request.target.sessionId === sessionId,
    );
  if (allSessionRuns.some(isNonOwnerOrNonPrivateRun)) {
    return { eligible: false, reason: 'not_owner_1on1', signals: emptySignals };
  }

  const sessionMessages = store
    .list<MessageRow>(STORE_TABLES.messages)
    .filter((m) => m.botId === botId && m.sessionId === sessionId)
    .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));

  // Any non-owner user message in the session disqualifies automated Skill synthesis.
  const hasNonOwnerMessage = sessionMessages.some((m) => {
    if (m.role !== 'user') return false;
    const principalId = typeof m.origin?.principalId === 'string' ? m.origin.principalId : undefined;
    if (principalId && principalId !== OWNER_PRINCIPAL_ID) return true;
    if (m.origin?.nonOwner === true) return true;
    return false;
  });
  if (hasNonOwnerMessage) {
    return { eligible: false, reason: 'not_owner_1on1', signals: emptySignals };
  }

  const existingSuggestions = store
    .list<SkillLearningSuggestionRecord>(SKILL_LEARNING_SUGGESTIONS_TABLE)
    .filter((row) => row.botId === botId);
  const pendingCount = existingSuggestions.filter((row) => row.status === 'pending').length;
  if (pendingCount >= SKILL_LEARNING_MAX_PENDING_PER_BOT) {
    return { eligible: false, reason: 'pending_cap_reached', signals: emptySignals };
  }
  const latestCreatedAt = existingSuggestions.reduce((max, row) => Math.max(max, row.createdAt), 0);
  if (latestCreatedAt > 0 && nowMs - latestCreatedAt < SKILL_LEARNING_COOLDOWN_MS) {
    return { eligible: false, reason: 'cooldown_active', signals: emptySignals };
  }

  const sessionRuns = allSessionRuns.filter((run) => run.request.trigger === 'bot_message');

  const toolFailureRecoveryCount = extractToolFailureRecoveryCount(sessionRuns);
  const substantiveToolChainCount = extractSubstantiveToolChainCount(sessionRuns);
  const userCorrectionCount = countUserCorrectionMessages(sessionMessages);
  const activeManagedSkillIds = collectActiveManagedSkillIds(store, botId, dataRoot);
  const signals: SkillLearningTriggerSignals = {
    toolFailureRecoveryCount,
    userCorrectionCount,
    substantiveToolChainCount,
    activeManagedSkillIds,
  };

  const hasSignal =
    toolFailureRecoveryCount >= 2 ||
    userCorrectionCount >= 2 ||
    substantiveToolChainCount >= SKILL_LEARNING_SUBSTANTIVE_TOOL_CHAIN_THRESHOLD ||
    (activeManagedSkillIds.length > 0 && (toolFailureRecoveryCount >= 1 || userCorrectionCount >= 1));

  return {
    eligible: hasSignal,
    reason: hasSignal ? 'eligible' : 'no_signal',
    signals,
  };
}

export interface CreateSkillLearningSuggestionsDeps {
  skills: ReturnType<typeof createSkills>;
  dataRoot?: string;
  recordControlAction?: (entry: {
    runId: string;
    botId: string;
    sessionId?: string;
    kind: ControlActionKind;
    targetId: string;
    targetName: string;
    summary: string;
    settingsPath?: string;
    targetRoute?: string;
    beforeSnapshot?: Data;
    afterSnapshot?: Data;
    afterVersion: number;
  }) => ControlActionRecord;
  synthesizeDraft?: SkillLearningSynthesizer;
  /** Optional Vault/secret redactor (e.g. host `redactionRegistry.maskText`); any mutation rejects the draft. */
  redactSecret?: (text: string) => string;
  now?: () => number;
  /** Maximum time `close()` waits for aborted background syntheses to drain (default 5s). */
  closeDrainTimeoutMs?: number;
}

export function createSkillLearningSuggestions(store: Store, deps: CreateSkillLearningSuggestionsDeps) {
  const { skills, dataRoot, recordControlAction, synthesizeDraft, redactSecret } = deps;
  const now = deps.now ?? Date.now;
  const closeDrainTimeoutMs = deps.closeDrainTimeoutMs ?? SKILL_LEARNING_CLOSE_DRAIN_TIMEOUT_MS;
  let closed = false;
  const activeSyntheses = new Map<symbol, { controller: AbortController; promise: Promise<unknown> }>();

  function abortActiveSyntheses(reason: string): void {
    for (const entry of activeSyntheses.values()) {
      if (!entry.controller.signal.aborted) {
        entry.controller.abort(new Error(reason));
      }
    }
  }

  function isBotActive(botId: string): boolean {
    const bot = store.get<BotRow & { archived?: boolean }>(STORE_TABLES.bots, botId);
    return Boolean(bot && bot.archived !== true);
  }

  function isSessionActive(botId: string, sessionId: string): boolean {
    return Boolean(isOwnerOneOnOneSession(store, botId, sessionId));
  }

  function getSettings(): SkillLearningSettingsRecord {
    return getSkillLearningSettings(store, now());
  }

  function saveSettings(enabled: boolean, expectedVersion?: number): SkillLearningSettingsRecord {
    const nowMs = now();
    const current = getSkillLearningSettings(store, nowMs);
    if (expectedVersion !== undefined && expectedVersion !== current.version) {
      throw new HostError('VERSION_CONFLICT', { expectedVersion, actualVersion: current.version });
    }
    const next: SkillLearningSettingsRecord = {
      id: SKILL_LEARNING_SETTINGS_ID,
      enabled,
      version: current.version + 1,
      updatedAt: nowMs,
    };
    const saved = store.put<SkillLearningSettingsRecord>(SKILL_LEARNING_SETTINGS_TABLE, next);
    if (!enabled) {
      abortActiveSyntheses('skill_learning_disabled');
    }
    return saved;
  }

  function listSuggestions(filter?: {
    botId?: string;
    status?: 'pending' | 'applied' | 'dismissed' | 'stale' | 'all';
    limit?: number;
  }): SkillLearningSuggestionRecord[] {
    const statusFilter = filter?.status ?? 'pending';
    const rawLimit =
      typeof filter?.limit === 'number' && Number.isFinite(filter.limit)
        ? Math.floor(filter.limit)
        : SKILL_LEARNING_DEFAULT_LIST_LIMIT;
    const limit = Math.max(1, Math.min(SKILL_LEARNING_MAX_LIST_LIMIT, rawLimit));
    return store
      .list<SkillLearningSuggestionRecord>(SKILL_LEARNING_SUGGESTIONS_TABLE)
      .filter((row) => {
        if (filter?.botId && row.botId !== filter.botId) return false;
        if (statusFilter !== 'all' && row.status !== statusFilter) return false;
        return true;
      })
      .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
      .slice(0, limit);
  }

  function enqueueDraft(params: {
    botId: string;
    sessionId: string;
    proposal: SkillLearningDraftProposal;
    nowMs?: number;
  }): { enqueued: boolean; reason?: string; suggestion?: SkillLearningSuggestionRecord } {
    const nowMs = params.nowMs ?? now();
    const parsed = skillLearningDraftSchema.safeParse(params.proposal);
    if (!parsed.success) {
      return { enqueued: false, reason: 'invalid_proposal' };
    }
    const draft = parsed.data;
    if (Buffer.byteLength(draft.draftContent, 'utf8') > MAX_SKILL_MD_BYTES) {
      return { enqueued: false, reason: 'resource_too_large' };
    }

    let previousContent = '';
    let expectedRevision: number | undefined;
    let targetSkillId: string | undefined;
    let targetSlug: string | undefined;
    let targetSkillName = draft.targetSkillName;
    let targetKey = '';

    if (draft.action === 'update') {
      if (!draft.targetSkillId || isSystemSkillId(draft.targetSkillId)) {
        return { enqueued: false, reason: 'invalid_target_skill' };
      }
      const existing = store.get<StoredSkill>(STORE_TABLES.skills, draft.targetSkillId);
      if (!existing || existing.status === 'removed') {
        return { enqueued: false, reason: 'skill_not_found' };
      }
      if (!dataRoot || !isManagedSkillPath(existing.path, dataRoot)) {
        return { enqueued: false, reason: 'skill_external_readonly' };
      }
      if (draft.baseRevision === undefined || draft.baseRevision !== existing.version) {
        log.debug('Dropped stale skill learning update draft after concurrent revision change', {
          botId: params.botId,
          sessionId: params.sessionId,
          skillId: existing.id,
          baseRevision: draft.baseRevision,
          currentVersion: existing.version,
        });
        return { enqueued: false, reason: 'stale_base_revision' };
      }
      if (existsSync(existing.path)) {
        try {
          const readBase =
            listManagedSkillsBaseDirs(dataRoot).find((base) => existsSync(base) && existing.path.startsWith(base)) ??
            resolveManagedSkillsRoot(dataRoot);
          previousContent = readBoundedFile(existing.path, readBase, MAX_SKILL_MD_BYTES);
        } catch (err) {
          if (err instanceof HostError && err.code === 'RESOURCE_TOO_LARGE') {
            return { enqueued: false, reason: 'resource_too_large' };
          }
          throw err;
        }
      } else {
        previousContent = '';
      }
      expectedRevision = draft.baseRevision;
      targetSkillId = existing.id;
      targetSkillName = existing.name;
      targetKey = existing.id;
    } else {
      const slug = resolveUniqueCreateSlug({
        store,
        rawSlug: draft.targetSlug ?? draft.targetSkillName,
        targetSkillName: draft.targetSkillName,
        draftContent: draft.draftContent,
        dataRoot,
      });
      if (!SAFE_SLUG_PATTERN.test(slug)) {
        return { enqueued: false, reason: 'invalid_slug' };
      }
      targetSlug = slug;
      targetKey = `create:${slug}`;
    }

    const metaSafety = validateSkillMetadataNoSecrets({
      name: draft.action === 'create' ? draft.targetSkillName : undefined,
      summary: draft.summary,
      rationale: draft.rationale,
      redactSecret,
    });
    if (!metaSafety.ok) {
      return { enqueued: false, reason: metaSafety.code };
    }

    const quality = validateSkillRevisionQuality(previousContent, draft.draftContent, {
      strictLearning: true,
      redactSecret,
    });
    if (!quality.ok) {
      return { enqueued: false, reason: quality.code };
    }

    const dedupeFingerprint = computeSuggestionDedupeFingerprint(
      params.botId,
      draft.action,
      targetKey,
      draft.draftContent,
    );
    const existingRows = store
      .list<SkillLearningSuggestionRecord>(SKILL_LEARNING_SUGGESTIONS_TABLE)
      .filter((row) => row.botId === params.botId);

    if (
      existingRows.some(
        (row) =>
          row.dedupeFingerprint === dedupeFingerprint && (row.status === 'pending' || row.status === 'dismissed'),
      )
    ) {
      return { enqueued: false, reason: 'duplicate_or_dismissed' };
    }

    const pendingCount = existingRows.filter((row) => row.status === 'pending').length;
    if (pendingCount >= SKILL_LEARNING_MAX_PENDING_PER_BOT) {
      return { enqueued: false, reason: 'pending_cap_reached' };
    }

    const diffPreview = buildCompactSkillDiffPreview(previousContent, draft.draftContent);
    const record: SkillLearningSuggestionRecord = {
      id: `sklsug_${randomUUID()}`,
      version: 1,
      botId: params.botId,
      sessionId: params.sessionId,
      action: draft.action,
      ...(targetSkillId ? { targetSkillId } : {}),
      ...(targetSlug ? { targetSlug } : {}),
      targetSkillName,
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      summary: draft.summary,
      rationale: draft.rationale,
      draftContent: draft.draftContent,
      diffPreview,
      dedupeFingerprint,
      status: 'pending',
      createdAt: nowMs,
      updatedAt: nowMs,
    };

    const saved = store.put<SkillLearningSuggestionRecord>(SKILL_LEARNING_SUGGESTIONS_TABLE, record);
    return { enqueued: true, suggestion: saved };
  }

  async function evaluateAndMaybeEnqueue(params: { botId: string; sessionId: string; nowMs?: number }): Promise<{
    trigger: SkillLearningTriggerResult;
    enqueued: boolean;
    reason?: string;
    suggestion?: SkillLearningSuggestionRecord;
  }> {
    if (closed) {
      return {
        trigger: {
          eligible: false,
          reason: 'disabled',
          signals: {
            toolFailureRecoveryCount: 0,
            userCorrectionCount: 0,
            substantiveToolChainCount: 0,
            activeManagedSkillIds: [],
          },
        },
        enqueued: false,
        reason: 'closed',
      };
    }
    const nowMs = params.nowMs ?? now();
    const trigger = evaluateSkillLearningTrigger({
      store,
      botId: params.botId,
      sessionId: params.sessionId,
      dataRoot,
      nowMs,
    });
    if (!trigger.eligible) {
      return { trigger, enqueued: false, reason: trigger.reason };
    }
    if (!synthesizeDraft) {
      return { trigger, enqueued: false, reason: 'no_synthesizer' };
    }
    const token = Symbol('skill-learning-synthesis');
    const controller = new AbortController();
    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    // Register before invoking `synthesizeDraft` so synchronous throws or settlements never leak entries.
    activeSyntheses.set(token, { controller, promise: donePromise });
    try {
      const proposal = await synthesizeDraft({
        botId: params.botId,
        sessionId: params.sessionId,
        signals: trigger.signals,
        signal: controller.signal,
      });
      if (closed || controller.signal.aborted) {
        return { trigger, enqueued: false, reason: 'cancelled' };
      }
      if (!getSettings().enabled) {
        return { trigger, enqueued: false, reason: 'disabled' };
      }
      if (!isBotActive(params.botId)) {
        return { trigger, enqueued: false, reason: 'bot_inactive' };
      }
      if (!isSessionActive(params.botId, params.sessionId)) {
        return { trigger, enqueued: false, reason: 'session_inactive' };
      }
      if (!proposal) {
        return { trigger, enqueued: false, reason: 'empty_draft' };
      }
      const res = enqueueDraft({
        botId: params.botId,
        sessionId: params.sessionId,
        proposal,
        nowMs,
      });
      return { trigger, ...res };
    } catch (err) {
      if (closed || controller.signal.aborted) {
        return { trigger, enqueued: false, reason: 'cancelled' };
      }
      // Background synthesis fails silently — never surface an error card to the user.
      log.warn('Background skill learning suggestion synthesis failed', {
        botId: params.botId,
        sessionId: params.sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      return { trigger, enqueued: false, reason: 'synthesis_failed' };
    } finally {
      activeSyntheses.delete(token);
      resolveDone();
    }
  }

  function onMemoryReviewSettled(info: { botId: string; sessionIds: readonly string[] }): void {
    if (closed || !synthesizeDraft) return;
    const nowMs = now();
    for (const sessionId of info.sessionIds) {
      const check = evaluateSkillLearningTrigger({
        store,
        botId: info.botId,
        sessionId,
        dataRoot,
        nowMs,
      });
      if (!check.eligible) continue;
      void evaluateAndMaybeEnqueue({ botId: info.botId, sessionId, nowMs });
      // At most one background synthesis trigger per review cycle per BOT.
      break;
    }
  }

  async function close(): Promise<void> {
    if (closed && activeSyntheses.size === 0) return;
    closed = true;
    abortActiveSyntheses('skill_learning_closed');
    const pending = [...activeSyntheses.values()].map((entry) => entry.promise);
    if (pending.length > 0) {
      let drainTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.allSettled(pending),
          new Promise<void>((resolve) => {
            drainTimer = setTimeout(resolve, closeDrainTimeoutMs);
            drainTimer.unref?.();
          }),
        ]);
      } finally {
        if (drainTimer) clearTimeout(drainTimer);
      }
    }
  }

  function applySuggestion(input: { id: string; expectedRevision?: number; forceReplace?: boolean }): {
    applied: true;
    suggestionId: string;
    skillId: string;
    skillName: string;
    skillVersion: number;
    controlActionId?: string;
  } {
    const suggestionId = typeof input.id === 'string' ? input.id.trim() : '';
    if (!suggestionId) {
      throw new HostError('INVALID_FIELD', { field: 'id', reason: 'Suggestion ID is required.' });
    }
    const suggestion = store.get<SkillLearningSuggestionRecord>(SKILL_LEARNING_SUGGESTIONS_TABLE, suggestionId);
    if (!suggestion) {
      throw new HostError('SKILL_SUGGESTION_NOT_FOUND', { id: suggestionId });
    }
    if (suggestion.status !== 'pending') {
      if (suggestion.status === 'stale' && suggestion.action === 'update' && suggestion.targetSkillId) {
        const targetSkill = store.get<StoredSkill>(STORE_TABLES.skills, suggestion.targetSkillId);
        if (
          targetSkill &&
          targetSkill.status !== 'removed' &&
          (typeof suggestion.expectedRevision !== 'number' || suggestion.expectedRevision !== targetSkill.version)
        ) {
          throw new HostError('SKILL_VERSION_CONFLICT', {
            skillId: targetSkill.id,
            expectedRevision: suggestion.expectedRevision,
            actualRevision: targetSkill.version,
            reason: 'This Skill was updated since the suggestion was generated. Refresh before applying.',
          });
        }
      }
      throw new HostError('SKILL_SUGGESTION_NOT_PENDING', {
        id: suggestion.id,
        status: suggestion.status,
      });
    }
    if (isBotMemoryTainted(store, suggestion.botId)) {
      throw new HostError('SKILL_LEARNING_TAINT_BLOCKED', {
        reason: 'Skill learning apply is paused while unreviewed non-owner memory candidates exist for this BOT.',
      });
    }
    const contentBytes = Buffer.byteLength(suggestion.draftContent, 'utf8');
    if (contentBytes > MAX_SKILL_MD_BYTES) {
      throw new HostError('RESOURCE_TOO_LARGE', { maxBytes: MAX_SKILL_MD_BYTES });
    }

    const nowMs = now();

    if (suggestion.action === 'update') {
      if (!suggestion.targetSkillId || isSystemSkillId(suggestion.targetSkillId)) {
        throw new HostError('SYSTEM_SKILL_READ_ONLY', { skillId: suggestion.targetSkillId ?? '' });
      }
      const skill = store.get<StoredSkill>(STORE_TABLES.skills, suggestion.targetSkillId);
      if (!skill || skill.status === 'removed') {
        store.put<SkillLearningSuggestionRecord>(SKILL_LEARNING_SUGGESTIONS_TABLE, {
          ...suggestion,
          status: 'stale',
          version: suggestion.version + 1,
          updatedAt: nowMs,
        });
        throw new HostError('SKILL_NOT_FOUND', { skillId: suggestion.targetSkillId });
      }
      // Enforce optimistic lock strictly against BOTH the stored draft revision and any caller-provided revision.
      const storedRevisionMismatch =
        typeof suggestion.expectedRevision !== 'number' || suggestion.expectedRevision !== skill.version;
      const callerRevisionMismatch = input.expectedRevision !== undefined && input.expectedRevision !== skill.version;
      if (storedRevisionMismatch || callerRevisionMismatch) {
        store.put<SkillLearningSuggestionRecord>(SKILL_LEARNING_SUGGESTIONS_TABLE, {
          ...suggestion,
          status: 'stale',
          version: suggestion.version + 1,
          updatedAt: nowMs,
        });
        throw new HostError('SKILL_VERSION_CONFLICT', {
          skillId: skill.id,
          expectedRevision: storedRevisionMismatch ? suggestion.expectedRevision : input.expectedRevision,
          actualRevision: skill.version,
          reason: 'This Skill was updated since the suggestion was generated. Refresh before applying.',
        });
      }
      if (!dataRoot || !isManagedSkillPath(skill.path, dataRoot)) {
        throw new HostError('SKILL_EXTERNAL_READONLY', {
          skillId: skill.id,
          reason: 'Only TideHand-managed skills under <dataRoot>/skills/ can be updated.',
        });
      }
      let realTargetPath: string;
      try {
        realTargetPath = realpathSync(skill.path);
      } catch {
        throw new HostError('SKILL_NOT_FOUND', { skillId: skill.id });
      }
      if (!isManagedSkillPath(realTargetPath, dataRoot)) {
        throw new HostError('SKILL_EXTERNAL_READONLY', { skillId: skill.id });
      }

      const readBase =
        listManagedSkillsBaseDirs(dataRoot).find(
          (base) => existsSync(base) && realTargetPath.startsWith(realpathSync(base)),
        ) ?? resolveManagedSkillsRoot(dataRoot);
      const previousContent = existsSync(realTargetPath)
        ? readBoundedFile(realTargetPath, readBase, MAX_SKILL_MD_BYTES)
        : '';
      const metaSafety = validateSkillMetadataNoSecrets({
        summary: suggestion.summary,
        rationale: suggestion.rationale,
        redactSecret,
      });
      if (!metaSafety.ok) {
        throw new HostError(metaSafety.code, { skillId: skill.id, reason: metaSafety.reason });
      }
      const quality = validateSkillRevisionQuality(previousContent, suggestion.draftContent, {
        forceReplace: input.forceReplace === true,
        strictLearning: true,
        redactSecret,
      });
      if (!quality.ok) {
        throw new HostError(quality.code, { skillId: skill.id, reason: quality.reason });
      }

      writeFileSync(realTargetPath, suggestion.draftContent, 'utf8');
      let refreshed: StoredSkill;
      let controlAction: ControlActionRecord | undefined;
      try {
        const committed = store.transaction(() => {
          const nextSkill = skills.handlers['skills.refresh']({
            id: skill.id,
            expectedVersion: skill.version,
            excludeSuggestionId: suggestion.id,
          }) as StoredSkill;

          markSkillLearningSuggestionsStaleForSkill(store, skill.id, nowMs, {
            excludeSuggestionId: suggestion.id,
          });

          const nextControlAction = recordControlAction?.({
            runId: `skill_suggestion:${suggestion.id}`,
            botId: suggestion.botId,
            sessionId: suggestion.sessionId,
            kind: 'skill_update',
            targetId: nextSkill.id,
            targetName: nextSkill.name,
            summary: `Applied learned update to skill "${nextSkill.name}"`,
            settingsPath: 'settings/skills',
            targetRoute: 'settings/skills',
            beforeSnapshot: {
              previousContent,
              previousName: skill.name,
            },
            afterVersion: nextSkill.version,
          });

          store.put<SkillLearningSuggestionRecord>(SKILL_LEARNING_SUGGESTIONS_TABLE, {
            ...suggestion,
            status: 'applied',
            ...(nextControlAction ? { appliedControlActionId: nextControlAction.id } : {}),
            version: suggestion.version + 1,
            updatedAt: nowMs,
          });
          return { nextSkill, nextControlAction };
        });
        refreshed = committed.nextSkill;
        controlAction = committed.nextControlAction;
      } catch (err) {
        try {
          writeFileSync(realTargetPath, previousContent, 'utf8');
        } catch {
          // Best-effort rollback of SKILL.md on failed refresh/persist.
        }
        throw err;
      }

      return {
        applied: true,
        suggestionId: suggestion.id,
        skillId: refreshed.id,
        skillName: refreshed.name,
        skillVersion: refreshed.version,
        ...(controlAction ? { controlActionId: controlAction.id } : {}),
      };
    }

    // action === 'create'
    if (!dataRoot) {
      throw new HostError('SKILL_EXTERNAL_READONLY', {
        reason: 'Managed skills directory is unavailable in this host configuration.',
      });
    }
    const metaSafety = validateSkillMetadataNoSecrets({
      name: suggestion.targetSkillName,
      summary: suggestion.summary,
      rationale: suggestion.rationale,
      redactSecret,
    });
    if (!metaSafety.ok) {
      throw new HostError(metaSafety.code, { reason: metaSafety.reason });
    }
    const quality = validateSkillRevisionQuality('', suggestion.draftContent, { redactSecret });
    if (!quality.ok) {
      throw new HostError(quality.code, { reason: quality.reason });
    }
    const baseDir = resolve(dataRoot, 'skills');
    mkdirSync(baseDir, { recursive: true, mode: 0o700 });
    const realBase = realpathSync(baseDir);
    const slug = suggestion.targetSlug ?? sanitizeSlug(suggestion.targetSkillName);
    if (!SAFE_SLUG_PATTERN.test(slug)) {
      throw new HostError('INVALID_FIELD', { field: 'slug', reason: 'Invalid skill slug.' });
    }
    const targetDir = resolve(realBase, slug);
    if (!within(realBase, targetDir) || targetDir === realBase) {
      throw new HostError('SKILL_FILE_FORBIDDEN', { slug });
    }
    let createdTargetDir = false;
    if (existsSync(targetDir)) {
      const targetStat = lstatSync(targetDir);
      if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
        throw new HostError('SKILL_FILE_FORBIDDEN', { slug });
      }
    } else {
      mkdirSync(targetDir, { recursive: true, mode: 0o700 });
      createdTargetDir = true;
    }
    const realTargetDir = realpathSync(targetDir);
    if (!within(realBase, realTargetDir) || realTargetDir === realBase) {
      throw new HostError('SKILL_FILE_FORBIDDEN', { slug });
    }
    const manifestPath = join(realTargetDir, 'SKILL.md');
    try {
      const manifestStat = lstatSync(manifestPath);
      if (manifestStat.isSymbolicLink()) {
        throw new HostError('SKILL_FILE_FORBIDDEN', { slug });
      }
      throw new HostError('SKILL_ALREADY_EXISTS', { slug });
    } catch (err) {
      if (err instanceof HostError) throw err;
    }
    try {
      writeFileSync(manifestPath, suggestion.draftContent, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EEXIST') throw new HostError('SKILL_ALREADY_EXISTS', { slug });
      throw err;
    }
    let registered: StoredSkill;
    let controlAction: ControlActionRecord | undefined;
    try {
      const realManifestPath = realpathSync(manifestPath);
      if (!isManagedSkillPath(realManifestPath, dataRoot)) {
        throw new HostError('SKILL_FILE_FORBIDDEN', { slug });
      }
      const committed = store.transaction(() => {
        const nextSkill = skills.handlers['skills.add']({
          path: realManifestPath,
          name: suggestion.targetSkillName,
        }) as StoredSkill;

        const nextControlAction = recordControlAction?.({
          runId: `skill_suggestion:${suggestion.id}`,
          botId: suggestion.botId,
          sessionId: suggestion.sessionId,
          kind: 'skill_create',
          targetId: nextSkill.id,
          targetName: nextSkill.name,
          summary: `Created learned skill "${nextSkill.name}"`,
          settingsPath: 'settings/skills',
          targetRoute: 'settings/skills',
          beforeSnapshot: { slug },
          afterVersion: nextSkill.version,
        });

        store.put<SkillLearningSuggestionRecord>(SKILL_LEARNING_SUGGESTIONS_TABLE, {
          ...suggestion,
          targetSkillId: nextSkill.id,
          targetSlug: slug,
          status: 'applied',
          ...(nextControlAction ? { appliedControlActionId: nextControlAction.id } : {}),
          version: suggestion.version + 1,
          updatedAt: nowMs,
        });
        return { nextSkill, nextControlAction };
      });
      registered = committed.nextSkill;
      controlAction = committed.nextControlAction;
    } catch (err) {
      try {
        if (createdTargetDir) {
          rmSync(realTargetDir, { recursive: true, force: true });
        } else {
          unlinkSync(manifestPath);
        }
      } catch {
        // Best-effort cleanup of newly created SKILL.md on failed add/persist.
      }
      throw err;
    }

    return {
      applied: true,
      suggestionId: suggestion.id,
      skillId: registered.id,
      skillName: registered.name,
      skillVersion: registered.version,
      ...(controlAction ? { controlActionId: controlAction.id } : {}),
    };
  }

  function dismissSuggestion(input: { id: string }): { dismissed: true; suggestionId: string } {
    const suggestionId = typeof input.id === 'string' ? input.id.trim() : '';
    if (!suggestionId) {
      throw new HostError('INVALID_FIELD', { field: 'id', reason: 'Suggestion ID is required.' });
    }
    const suggestion = store.get<SkillLearningSuggestionRecord>(SKILL_LEARNING_SUGGESTIONS_TABLE, suggestionId);
    if (!suggestion) {
      throw new HostError('SKILL_SUGGESTION_NOT_FOUND', { id: suggestionId });
    }
    if (suggestion.status !== 'dismissed') {
      store.put<SkillLearningSuggestionRecord>(SKILL_LEARNING_SUGGESTIONS_TABLE, {
        ...suggestion,
        status: 'dismissed',
        version: suggestion.version + 1,
        updatedAt: now(),
      });
    }
    return { dismissed: true, suggestionId: suggestion.id };
  }

  const handlers: Handlers = {
    'skills.suggestions.list': defineTypedHandler<
      { botId?: string; status?: 'pending' | 'applied' | 'dismissed' | 'stale' | 'all'; limit?: number },
      SkillLearningSuggestionRecord[]
    >((input) =>
      listSuggestions({
        ...(typeof input.botId === 'string' && input.botId.trim() ? { botId: input.botId.trim() } : {}),
        ...(typeof input.status === 'string'
          ? { status: input.status as 'pending' | 'applied' | 'dismissed' | 'stale' | 'all' }
          : {}),
        ...(typeof input.limit === 'number' ? { limit: input.limit } : {}),
      }),
    ),
    'skills.suggestions.apply': defineTypedHandler<
      { id: string; expectedRevision?: number; forceReplace?: boolean },
      ReturnType<typeof applySuggestion>
    >((input) =>
      applySuggestion({
        id: String(input.id ?? ''),
        ...(typeof input.expectedRevision === 'number' ? { expectedRevision: input.expectedRevision } : {}),
        ...(input.forceReplace === true ? { forceReplace: true } : {}),
      }),
    ),
    'skills.suggestions.dismiss': defineTypedHandler<{ id: string }, { dismissed: true; suggestionId: string }>(
      (input) => dismissSuggestion({ id: String(input.id ?? '') }),
    ),
    'skills.suggestions.settings': defineTypedHandler<Data, SkillLearningSettingsRecord>(() => getSettings()),
    'skills.suggestions.saveSettings': defineTypedHandler<
      { enabled: boolean; expectedVersion?: number },
      SkillLearningSettingsRecord
    >((input) => {
      if (typeof input.enabled !== 'boolean') {
        throw new HostError('INVALID_FIELD', { field: 'enabled', reason: 'Expected boolean.' });
      }
      return saveSettings(input.enabled, typeof input.expectedVersion === 'number' ? input.expectedVersion : undefined);
    }),
  };

  return {
    handlers,
    getSettings,
    saveSettings,
    listSuggestions,
    enqueueDraft,
    evaluateAndMaybeEnqueue,
    onMemoryReviewSettled,
    applySuggestion,
    dismissSuggestion,
    close,
  };
}

/** Pending post-session Skill learning suggestions (owner-only, non-blocking, dismiss-only batch). */
export const skillLearningSuggestionsSourceProvider: InboxSourceProvider = {
  name: 'skill_learning_suggestion',
  kinds: ['skill_learning_suggestion'],
  collect(ctx) {
    const items: UnifiedInboxItem[] = [];
    for (const sug of ctx.store.list<SkillLearningSuggestionRecord>(SKILL_LEARNING_SUGGESTIONS_TABLE)) {
      if (sug.status !== 'pending') continue;
      if (!ctx.activeBotIds.has(sug.botId)) continue;
      if (sug.action === 'update') {
        const targetSkill = sug.targetSkillId
          ? ctx.store.get<StoredSkill>(STORE_TABLES.skills, sug.targetSkillId)
          : undefined;
        if (!targetSkill || targetSkill.status === 'removed') continue;
        if (typeof sug.expectedRevision === 'number' && sug.expectedRevision !== targetSkill.version) continue;
      }
      const botName = ctx.botNames.get(sug.botId) ?? sug.botId;
      items.push({
        id: makeInboxItemId('skill_learning_suggestion', sug.id),
        kind: 'skill_learning_suggestion',
        group: 'suggest',
        ref: sug.id,
        version: sug.version,
        createdAt: sug.createdAt,
        updatedAt: sug.updatedAt,
        fingerprint: `sklsug:${sug.id}:${sug.version}:${sug.status}`,
        availability: 'all',
        blocking: false,
        batchActions: ['dismiss'],
        entity: { kind: 'bot', id: sug.botId, name: botName, sessionId: sug.sessionId },
        title: clipInboxText(sug.summary, 180),
        summary: clipInboxText(sug.rationale, 280),
        payload: {
          suggestionId: sug.id,
          botId: sug.botId,
          sessionId: sug.sessionId,
          action: sug.action,
          targetSkillId: sug.targetSkillId,
          targetSkillName: sug.targetSkillName,
          expectedRevision: sug.expectedRevision,
          summary: sug.summary,
          rationale: sug.rationale,
          diffPreview: sug.diffPreview,
        },
      });
    }
    return items;
  },
};

export function collectResolvedSkillLearningSuggestions(ctx: InboxSourceContext, cutoff: number): ResolvedInboxItem[] {
  const resolved: ResolvedInboxItem[] = [];
  for (const sug of ctx.store.list<SkillLearningSuggestionRecord>(SKILL_LEARNING_SUGGESTIONS_TABLE)) {
    if ((sug.status !== 'applied' && sug.status !== 'dismissed' && sug.status !== 'stale') || sug.updatedAt < cutoff) {
      continue;
    }
    if (!ctx.activeBotIds.has(sug.botId)) continue;
    const botName = ctx.botNames.get(sug.botId) ?? sug.botId;
    const controlAction =
      sug.status === 'applied' && sug.appliedControlActionId
        ? ctx.store.get<ControlActionRecord>(STORE_TABLES.control_actions, sug.appliedControlActionId)
        : undefined;
    const isRolledBack = sug.status === 'applied' && Boolean(controlAction?.undone);
    const rollbackActionId =
      sug.status === 'applied' && sug.appliedControlActionId && !isRolledBack ? sug.appliedControlActionId : undefined;
    resolved.push({
      id: makeInboxItemId('skill_learning_suggestion', sug.id),
      kind: 'skill_learning_suggestion',
      ref: sug.id,
      status: isRolledBack ? 'rolled_back' : sug.status,
      title: clipInboxText(sug.summary, 180),
      summary: clipInboxText(sug.targetSkillName, 180),
      entity: { kind: 'bot', id: sug.botId, name: botName, sessionId: sug.sessionId },
      resolvedAt: isRolledBack && typeof controlAction?.undoneAt === 'number' ? controlAction.undoneAt : sug.updatedAt,
      restorable: false,
      ...(rollbackActionId ? { rollbackActionId } : {}),
    });
  }
  return resolved;
}
