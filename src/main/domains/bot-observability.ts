/**
 * Read-only cross-BOT observability projections.
 *
 * Supplies redacted pending-attention summaries, live BOT runtime snapshots,
 * and bounded recent run summaries for `get_bot_task`, `list_bots`, and `get_bot`
 * without leaking private chat prose, raw tool arguments, or unauthorized M18 records.
 */

import { extractAttentionPresentation } from '@tidehand/remote-protocol';
import type { Data, Item, Run, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { redactOutboundText } from '../diagnostics/redact';
import {
  canAccessSession,
  getBotGrantMode,
  isBotReadable,
  isOwnerPolicy,
  resolveRunPrincipalId,
  type PrincipalAclPolicy,
} from '../remote/acl';
import type { AttentionRecord } from '../runtime/attention';
import { queryActiveRuns, queryPendingAttentionRecords, queryRecentRunsForBot } from '../storage/indexed-queries';

const MAINTENANCE_TRIGGERS = new Set(['memory_curation', 'memory_review', 'follow_up']);
const TERMINAL_STATUSES = new Set(['succeeded', 'partial', 'failed', 'cancelled', 'interrupted', 'superseded']);

export interface PendingAttentionSummary {
  attentionId: string;
  kind: 'approval' | 'input';
  type?: string;
  riskLevel?: 'low' | 'medium' | 'high';
  title: string;
  summary?: string;
  waitingSince: number;
  targetRunId: string;
  targetBotId?: string;
  targetBotName?: string;
}

export interface RunCurrentStepSummary {
  name: string;
  label?: string;
  status?: string;
  startedAt?: number;
}

export interface BotRecentRunSummary {
  runId: string;
  trigger: string;
  status: string;
  createdAt: number;
  endedAt?: number;
  durationMs?: number;
  error?: string;
  scheduleId?: string;
  noUpdate?: boolean;
}

export interface BotLiveRuntimeSummary {
  state: 'idle' | 'queued' | 'running' | 'waiting_approval' | 'waiting_input';
  activeRunCount: number;
  queuedRunCount?: number;
  waitingFor?: Array<'approval' | 'input'>;
  lastActivityAt?: number;
  lastRun?: BotRecentRunSummary;
}

function cleanText(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const compact = redactOutboundText(raw).replace(/\s+/g, ' ').trim();
  if (!compact) return undefined;
  return compact.length > maxLen ? `${compact.slice(0, maxLen - 1)}…` : compact;
}

function asString(raw: unknown): string | undefined {
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

function asRiskLevel(raw: unknown): 'low' | 'medium' | 'high' | undefined {
  return raw === 'low' || raw === 'medium' || raw === 'high' ? raw : undefined;
}

function resolveBotName(store: Store, botId: string | undefined): string | undefined {
  if (!botId) return undefined;
  const row = store.get<Item & { name?: string }>(STORE_TABLES.bots, botId);
  return asString(row?.name);
}

/**
 * Checks whether `run` is visible to `principalPolicy` under M18 isolation.
 * Host owners see all runs; non-owner shared members only see runs owned by
 * their own principal or attached to a shared BOT session they can read.
 */
export function isRunVisibleToPrincipal(store: Store, run: Run, principalPolicy?: PrincipalAclPolicy): boolean {
  if (!principalPolicy || isOwnerPolicy(principalPolicy)) return true;
  if (run.request.executor.kind !== 'bot') return false;
  const botMode = getBotGrantMode(principalPolicy, run.request.executor.id);
  if (!isBotReadable(botMode)) return false;

  const runPrincipal = resolveRunPrincipalId(run);
  if (runPrincipal === principalPolicy.id) return true;

  const sessionId = asString(run.request.target?.sessionId);
  if (!sessionId) return false;
  const session = store.get<Item & { ownerPrincipalId?: string; visibility?: 'private' | 'shared' }>(
    STORE_TABLES.bot_sessions,
    sessionId,
  );
  if (!session) return false;
  return canAccessSession(principalPolicy, botMode, session, { store, botId: run.request.executor.id });
}

/**
 * Extracts a safe, redacted current-step indicator from the latest step on a run.
 * Never exposes `summary`, `inputPreview`, or `outputPreview`.
 */
export function buildRunCurrentStepSummary(run?: Run): RunCurrentStepSummary | undefined {
  if (!run || !Array.isArray(run.steps) || run.steps.length === 0) return undefined;
  const latest = run.steps[run.steps.length - 1];
  if (!latest || typeof latest !== 'object') return undefined;
  const name = cleanText(latest.name, 80);
  if (!name) return undefined;
  const label = cleanText(latest.label, 120);
  const status = asString(latest.status);
  const startedAt = typeof latest.startedAt === 'number' ? latest.startedAt : undefined;
  return {
    name,
    ...(label ? { label } : {}),
    ...(status ? { status } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
  };
}

/**
 * Computes the most recent activity timestamp observable on a run.
 */
export function resolveRunLastActivityAt(run?: Run, fallback?: number): number | undefined {
  let latest = typeof fallback === 'number' ? fallback : 0;
  if (run) {
    if (typeof run.createdAt === 'number') latest = Math.max(latest, run.createdAt);
    if (typeof run.startedAt === 'number') latest = Math.max(latest, run.startedAt);
    if (typeof run.endedAt === 'number') latest = Math.max(latest, run.endedAt);
    if (Array.isArray(run.steps) && run.steps.length > 0) {
      const lastStep = run.steps[run.steps.length - 1];
      if (typeof lastStep?.startedAt === 'number') latest = Math.max(latest, lastStep.startedAt);
      if (typeof lastStep?.endedAt === 'number') latest = Math.max(latest, lastStep.endedAt);
    }
  }
  return latest > 0 ? latest : undefined;
}

function extractFirstQuestionText(raw: unknown): string | undefined {
  if (!Array.isArray(raw)) return undefined;
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Data;
    const text = cleanText(item.question ?? item.prompt ?? item.label, 240);
    if (text) return text;
  }
  return undefined;
}

function projectAttentionRecord(store: Store, record: AttentionRecord): PendingAttentionSummary {
  const details: Data = record.details ?? {};
  const presentation = extractAttentionPresentation(details);
  const rawType = asString(details.type) ?? (record.kind === 'input' ? 'ask_user' : 'tool_approval');
  const riskLevel = asRiskLevel(presentation?.risk?.level) ?? asRiskLevel(details.riskLevel);

  const fallbackTitle =
    rawType === 'model_handoff'
      ? 'Model switch confirmation'
      : rawType === 'secret_handoff'
        ? 'Secret handoff requested'
        : rawType === 'browser_handoff'
          ? 'Browser login/verification needed'
          : asString(details.toolName)
            ? `Confirmation needed: ${asString(details.toolName)}`
            : record.kind === 'input'
              ? 'User input requested'
              : 'User approval needed';

  const title =
    cleanText(presentation?.intentTitle?.fallback, 160) ??
    cleanText(details.title, 160) ??
    cleanText(details.destination, 160) ??
    fallbackTitle;

  const summary =
    cleanText(presentation?.targetLabel, 240) ??
    cleanText(presentation?.risk?.reasons?.[0]?.fallback, 240) ??
    cleanText(details.question, 240) ??
    extractFirstQuestionText(details.questions) ??
    cleanText(details.reason, 240) ??
    cleanText(details.destination, 240);

  const targetRun = store.get<Run>(STORE_TABLES.runs, record.runId);
  const targetBotId = targetRun?.request.executor.kind === 'bot' ? targetRun.request.executor.id : undefined;
  const targetBotName = resolveBotName(store, targetBotId);

  return {
    attentionId: record.id,
    kind: record.kind,
    ...(rawType ? { type: rawType } : {}),
    ...(riskLevel ? { riskLevel } : {}),
    title,
    ...(summary && summary !== title ? { summary } : {}),
    waitingSince: record.createdAt,
    targetRunId: record.runId,
    ...(targetBotId ? { targetBotId } : {}),
    ...(targetBotName ? { targetBotName } : {}),
  };
}

function matchesRunLineage(record: AttentionRecord, targetRunId: string): boolean {
  if (record.runId === targetRunId) return true;
  const ancestors = record.details?.ancestorRunIds;
  if (Array.isArray(ancestors) && ancestors.includes(targetRunId)) return true;
  if (record.details?.parentRunId === targetRunId || record.details?.rootRunId === targetRunId) return true;
  return false;
}

/**
 * Finds the earliest pending user approval/input blocking `targetRunId`
 * (including descendant runs spawned by `targetRunId`).
 */
export function buildPendingAttentionSummary(
  store: Store,
  targetRunId: string,
  preloadedPending?: readonly AttentionRecord[],
): PendingAttentionSummary | undefined {
  const pending = preloadedPending ?? queryPendingAttentionRecords<AttentionRecord>(store);
  const matches = pending
    .filter((rec) => rec.status === 'pending' && matchesRunLineage(rec, targetRunId))
    .sort((a, b) => a.createdAt - b.createdAt);
  const first = matches[0];
  return first ? projectAttentionRecord(store, first) : undefined;
}

function toRecentRunSummary(run: Run): BotRecentRunSummary {
  const scheduleId = asString(run.request.origin?.scheduleId);
  const durationMs =
    run.timing?.durationMs ??
    (typeof run.endedAt === 'number' ? Math.max(0, run.endedAt - (run.startedAt ?? run.createdAt)) : undefined);
  const error = cleanText(run.error, 160);
  const noUpdate = run.result?.noUpdate === true;
  return {
    runId: run.id,
    trigger: run.request.trigger,
    status: run.status,
    createdAt: run.createdAt,
    ...(typeof run.endedAt === 'number' ? { endedAt: run.endedAt } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(error ? { error } : {}),
    ...(scheduleId ? { scheduleId } : {}),
    ...(noUpdate ? { noUpdate: true } : {}),
  };
}

/**
 * Returns up to `limit` recent non-maintenance runs for one BOT, strictly filtered
 * by M18 principal visibility and redacted to metadata only (zero chat prose).
 */
export function buildBotRecentRuns(
  store: Store,
  botId: string,
  options: { limit?: number; principalPolicy?: PrincipalAclPolicy; terminalOnly?: boolean } = {},
): BotRecentRunSummary[] {
  const limit = Math.max(1, Math.min(10, options.limit ?? 3));
  const raw = queryRecentRunsForBot(store, botId, Math.max(limit * 4, 12));
  const results: BotRecentRunSummary[] = [];
  for (const run of raw) {
    if (MAINTENANCE_TRIGGERS.has(run.request.trigger)) continue;
    if (options.terminalOnly && !TERMINAL_STATUSES.has(run.status)) continue;
    if (!isRunVisibleToPrincipal(store, run, options.principalPolicy)) continue;
    results.push(toRecentRunSummary(run));
    if (results.length >= limit) break;
  }
  return results;
}

/**
 * Computes live runtime snapshots across a set of visible BOT IDs using a single
 * indexed active-runs scan and single pending-attention scan.
 */
export function buildBotRuntimeSnapshots(
  store: Store,
  botIds: readonly string[],
  options: { principalPolicy?: PrincipalAclPolicy; includeLastRun?: boolean } = {},
): Map<string, BotLiveRuntimeSummary> {
  const result = new Map<string, BotLiveRuntimeSummary>();
  if (botIds.length === 0) return result;
  const botIdSet = new Set(botIds);

  const activeRuns = queryActiveRuns(store).filter(
    (run) =>
      run.request.executor.kind === 'bot' &&
      botIdSet.has(run.request.executor.id) &&
      !MAINTENANCE_TRIGGERS.has(run.request.trigger) &&
      isRunVisibleToPrincipal(store, run, options.principalPolicy),
  );

  const pendingAttention = queryPendingAttentionRecords<AttentionRecord>(store).filter(
    (rec) => rec.status === 'pending',
  );

  const activeByBot = new Map<string, Run[]>();
  for (const run of activeRuns) {
    const id = run.request.executor.id;
    const list = activeByBot.get(id) ?? [];
    list.push(run);
    activeByBot.set(id, list);
  }

  for (const botId of botIds) {
    const runsForBot = activeByBot.get(botId) ?? [];
    let hasWaitingApproval = false;
    let hasWaitingInput = false;
    let hasRunning = false;
    let queuedRunCount = 0;
    let lastActivityAt = 0;
    const waitingKinds = new Set<'approval' | 'input'>();

    for (const run of runsForBot) {
      const ts = resolveRunLastActivityAt(run);
      if (ts) lastActivityAt = Math.max(lastActivityAt, ts);

      if (run.status === 'waiting_approval') {
        hasWaitingApproval = true;
        waitingKinds.add('approval');
      } else if (run.status === 'waiting_input') {
        hasWaitingInput = true;
        waitingKinds.add('input');
      } else if (run.status === 'queued') {
        queuedRunCount += 1;
      } else {
        hasRunning = true;
      }

      const pendingForRun = pendingAttention.filter((rec) => matchesRunLineage(rec, run.id));
      for (const rec of pendingForRun) {
        waitingKinds.add(rec.kind);
        if (rec.kind === 'approval') hasWaitingApproval = true;
        if (rec.kind === 'input') hasWaitingInput = true;
      }
    }

    const state: BotLiveRuntimeSummary['state'] = hasWaitingApproval
      ? 'waiting_approval'
      : hasWaitingInput
        ? 'waiting_input'
        : hasRunning
          ? 'running'
          : queuedRunCount > 0
            ? 'queued'
            : 'idle';

    const lastRun =
      options.includeLastRun !== false
        ? buildBotRecentRuns(store, botId, {
            limit: 1,
            principalPolicy: options.principalPolicy,
            terminalOnly: true,
          })[0]
        : undefined;

    if (lastRun) {
      lastActivityAt = Math.max(lastActivityAt, lastRun.endedAt ?? lastRun.createdAt);
    }

    const waitingFor = waitingKinds.size > 0 ? [...waitingKinds].sort() : undefined;

    result.set(botId, {
      state,
      activeRunCount: runsForBot.length,
      ...(queuedRunCount > 0 ? { queuedRunCount } : {}),
      ...(waitingFor ? { waitingFor } : {}),
      ...(lastActivityAt > 0 ? { lastActivityAt } : {}),
      ...(lastRun ? { lastRun } : {}),
    });
  }

  return result;
}

/**
 * Builds the `runtime` and `recentRuns` observability fields for `get_bot`.
 */
export function buildGetBotObservabilityFields(
  store: Store,
  botId: string,
  principalPolicy?: PrincipalAclPolicy,
): { runtime?: BotLiveRuntimeSummary; recentRuns: BotRecentRunSummary[] } {
  const runtime = buildBotRuntimeSnapshots(store, [botId], { principalPolicy }).get(botId);
  const recentRuns = buildBotRecentRuns(store, botId, { limit: 3, principalPolicy });
  return { ...(runtime ? { runtime } : {}), recentRuns };
}
