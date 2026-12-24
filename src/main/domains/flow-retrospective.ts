/**
 * Cumulative Flow failure retrospective engine:
 * - Zero-token deterministic trigger gate + Stage A fast path
 * - Ephemeral read-only single-shot LLM synthesis (`trigger: 'flow_retrospective'`)
 * - Structured optimization suggestions in Unified Inbox (`Suggestions & follow-ups`)
 * - Atomic versioned apply (vN -> vN+1), optimistic locking, 5-second Undo,
 *   monotonic rollback (vN+2), and BOT handoff with redacted multi-run context.
 */

import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { normalizeLocale, type SupportedLocale } from '@tidehand/i18n';
import type { Data, Handlers, Item, PreparedRun, Run, Runs, Store } from '../../shared/host';
import { HostError } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { createLogger } from '../diagnostics/logger';
import { OWNER_PRINCIPAL_ID } from '../remote/acl';
import {
  queryActiveRunsByTrigger,
  queryFlowHistory,
  queryFlowOptimizationSuggestions,
  queryInboxTriageRecords,
} from '../storage/indexed-queries';
import { digest, id, optionalText, text, version as assertVersion } from './common';
import { redactText, validateAndBuildProposedPatch } from './flow-retrospective-diff';
import { buildRetrospectivePreparedRun, type ResolvedMcpToolInfo } from './flow-retrospective-evidence';
import {
  classifyFlowRun,
  evaluateFlowRetrospectiveGate,
  evaluateStageAFastPath,
  isRunOnCurrentFlowVersion,
  type StageAEnvironmentCheck,
} from './flow-retrospective-gate';
import {
  computeFailureSignature,
  FLOW_OPTIMIZATION_SUGGESTIONS_TABLE,
  FLOW_RETROSPECTIVE_STATE_TABLE,
  type FlowOptimizationSuggestion,
  type FlowRetrospectiveFailureReason,
  type FlowRetrospectiveLastFailure,
  type FlowRetrospectiveState,
  type FlowRetrospectiveTriggerReason,
  type FlowSuggestionSupersededReason,
  localDateKey,
  parseRetrospectiveOutputWithDiagnostics,
  RETRO_COOLDOWN_MS,
  RETRO_DISMISSED_SIGNATURE_TTL_MS,
  RETRO_HISTORY_LOOKBACK_LIMIT,
  RETRO_MAX_ANALYZED_FAILURES,
  RETRO_MAX_DISMISSED_SIGNATURES,
  RETRO_SUGGESTION_TTL_MS,
  RETRO_TICK_INTERVAL_MS,
  retrospectiveBackoffMs,
} from './flow-retrospective-model';
import type { Flow, Flows } from './flows';
import { withFsTimeout } from './fs-async-guard';
import type { InboxTriageRecord } from './inbox-types';

const RETRO_UNDO_TTL_MS = 15_000;
const RETRO_MAX_UNDO_ENTRIES = 64;
const retroLog = createLogger('domains:flow-retrospective');

type RetroUndoEntry =
  | {
      kind: 'apply';
      suggestionId: string;
      flowId: string;
      baseFlowVersion: number;
      appliedFlowVersion: number;
      createdAt: number;
    }
  | {
      kind: 'dismiss';
      suggestionId: string;
      flowId: string;
      failureSignature: string;
      previousDismissedUntil?: number;
      createdAt: number;
    };

type McpToolLookupItem = {
  server: { id: string; name: string; enabled?: boolean; status?: string };
  tool: { qualifiedName: string; name: string; description?: string; inputSchema?: Data };
};

export interface FlowRetrospectiveDeps {
  store: Store;
  runs: Runs;
  flows: () => Flows;
  dataRoot?: string;
  listMcpTools?: () => McpToolLookupItem[];
  submitToBot?: (input: Data) => { sessionId: string; messageId: string; runId: string };
  getLanguage?: () => SupportedLocale;
  now?: () => number;
}

export function createFlowRetrospective(deps: FlowRetrospectiveDeps) {
  const { store, runs, flows, dataRoot, listMcpTools, submitToBot } = deps;
  const clock = () => deps.now?.() ?? Date.now();
  const resolveLanguage = (): SupportedLocale => {
    if (deps.getLanguage) return normalizeLocale(deps.getLanguage());
    const desktopSettings = store.get<Item & { language?: string }>(STORE_TABLES.settings, 'desktop');
    if (desktopSettings?.language) return normalizeLocale(desktopSettings.language);
    const legacyPref = store.get<Item & { language?: string }>(STORE_TABLES.app_settings, 'appearance');
    return normalizeLocale(legacyPref?.language);
  };

  let lastTickAt = 0;
  const undoEntries = new Map<string, RetroUndoEntry>();

  function pruneUndo(nowMs: number): void {
    for (const [token, entry] of undoEntries) {
      if (nowMs - entry.createdAt > RETRO_UNDO_TTL_MS) undoEntries.delete(token);
    }
    while (undoEntries.size > RETRO_MAX_UNDO_ENTRIES) {
      const oldest = undoEntries.keys().next().value;
      if (!oldest) break;
      undoEntries.delete(oldest);
    }
  }

  function recordUndo(entry: RetroUndoEntry): string {
    const nowMs = clock();
    pruneUndo(nowMs);
    const token = `fretro_undo_${randomUUID()}`;
    undoEntries.set(token, entry);
    return token;
  }

  function getState(flowId: string): FlowRetrospectiveState {
    const existing = store.get<FlowRetrospectiveState>(FLOW_RETROSPECTIVE_STATE_TABLE, flowId);
    if (existing) return existing;
    return {
      id: flowId,
      flowId,
      version: 0,
      consecutiveDiagFailures: 0,
      updatedAt: 0,
    };
  }

  function saveState(next: FlowRetrospectiveState): FlowRetrospectiveState {
    return store.put<FlowRetrospectiveState>(FLOW_RETROSPECTIVE_STATE_TABLE, next);
  }

  function listSuggestionsForFlow(flowId: string, limit = 20): FlowOptimizationSuggestion[] {
    return queryFlowOptimizationSuggestions<FlowOptimizationSuggestion>(store, { flowId, limit });
  }

  function getPendingSuggestion(flowId: string): FlowOptimizationSuggestion | undefined {
    return listSuggestionsForFlow(flowId, 10).find((s) => s.status === 'pending');
  }

  function hasActiveRetrospectiveRun(flowId?: string): boolean {
    return queryActiveRunsByTrigger(store, 'flow_retrospective', flowId).length > 0;
  }

  function countGlobalAutoRunsToday(nowMs: number): number {
    const today = localDateKey(nowMs);
    let total = 0;
    for (const st of store.list<FlowRetrospectiveState>(FLOW_RETROSPECTIVE_STATE_TABLE)) {
      if (st.autoRunsTodayDate === today && typeof st.autoRunsTodayCount === 'number') {
        total += st.autoRunsTodayCount;
      }
    }
    return total;
  }

  function collectDismissedRunIds(flowId: string, nowMs: number): Set<string> {
    const ids = new Set<string>();
    // 1. Unified Inbox `failed_flow_run` dismissal receipts (owner principal).
    const triageRows = queryInboxTriageRecords<InboxTriageRecord>(store, OWNER_PRINCIPAL_ID);
    for (const row of triageRows) {
      if (row.expiresAt <= nowMs) continue;
      if (row.kind === 'failed_flow_run' && row.entity.id === flowId) {
        // Fingerprint format from inbox-sources.ts: `flowrun:${run.id}:${run.status}:${tag}`
        const match = /^flowrun:([^:]+):/.exec(row.fingerprint);
        if (match?.[1]) ids.add(match[1]);
      } else if (row.kind === 'flow_optimization' && row.entity.id === flowId) {
        const sugId = row.itemId.slice('flow_optimization:'.length);
        const sug = store.get<FlowOptimizationSuggestion>(FLOW_OPTIMIZATION_SUGGESTIONS_TABLE, sugId);
        if (sug) {
          for (const runId of sug.analyzedRunIds) ids.add(runId);
        }
      }
    }
    // 2. Runs already covered by an explicitly dismissed suggestion for this flow.
    for (const sug of listSuggestionsForFlow(flowId, 20)) {
      if (sug.status === 'dismissed') {
        for (const runId of sug.analyzedRunIds) ids.add(runId);
      }
    }
    return ids;
  }

  type PersistedMcpServer = Item & {
    name?: string;
    enabled?: boolean;
    status?: string;
    disabledTools?: string[];
    tools?: Array<{
      name?: string;
      qualifiedName?: string;
      inputSchema?: Record<string, unknown>;
    }>;
  };

  function resolvePersistedMcpTool(toolName: string): ResolvedMcpToolInfo {
    const mcpServers = store.list<PersistedMcpServer>(STORE_TABLES.mcp_servers);
    for (const srv of mcpServers) {
      const tools = Array.isArray(srv.tools) ? srv.tools : [];
      const match = tools.find((tool) => tool.qualifiedName === toolName || tool.name === toolName);
      if (match) {
        const disabledTools = new Set(Array.isArray(srv.disabledTools) ? srv.disabledTools : []);
        const toolDisabled =
          (typeof match.name === 'string' && disabledTools.has(match.name)) ||
          (typeof match.qualifiedName === 'string' && disabledTools.has(match.qualifiedName));
        return {
          found: true,
          serverName: srv.name || srv.id,
          serverEnabled: srv.enabled !== false,
          serverStatus: srv.status,
          toolDisabled,
          inputSchema: match.inputSchema,
        };
      }
    }
    const cachedTools = listMcpTools?.() ?? [];
    const fallbackMatch = cachedTools.find(
      (item) => item.tool.qualifiedName === toolName || item.tool.name === toolName,
    );
    if (fallbackMatch) {
      return {
        found: true,
        serverName: fallbackMatch.server.name,
        serverEnabled: fallbackMatch.server.enabled !== false,
        serverStatus: fallbackMatch.server.status,
        toolDisabled: false,
        inputSchema: fallbackMatch.tool.inputSchema,
      };
    }
    return { found: false };
  }

  const WORKSPACE_PROBE_TTL_MS = 60_000;
  const workspaceProbeCache = new Map<string, { exists: boolean; checkedAt: number }>();
  const workspaceProbeInFlight = new Set<string>();

  function scheduleWorkspaceProbe(workspacePath: string): void {
    if (!workspacePath || workspaceProbeInFlight.has(workspacePath)) return;
    workspaceProbeInFlight.add(workspacePath);
    void withFsTimeout(
      async () => {
        const info = await stat(workspacePath);
        return info.isDirectory();
      },
      { targetPath: workspacePath, timeoutMs: 2_000 },
    )
      .then((exists) => {
        workspaceProbeCache.set(workspacePath, { exists, checkedAt: clock() });
      })
      .catch((err) => {
        // Distinguish ENOENT/ENOTDIR (confirmed missing) from TCC timeout/transient errors (leave unknown).
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          workspaceProbeCache.set(workspacePath, { exists: false, checkedAt: clock() });
        }
      })
      .finally(() => {
        workspaceProbeInFlight.delete(workspacePath);
      });
  }

  function buildStageAEnv(): StageAEnvironmentCheck {
    return {
      isBotActive: (botId) => {
        const bot = store.get<Item & { archived?: boolean }>(STORE_TABLES.bots, botId);
        return Boolean(bot && !bot.archived);
      },
      isFlowActive: (flowId) => {
        const flow = store.get<Flow>(STORE_TABLES.flows, flowId);
        return Boolean(flow && !flow.archived);
      },
      lookupBoundToolStatus: (toolName) => {
        const resolved = resolvePersistedMcpTool(toolName);
        if (resolved.found) {
          return {
            exists: true,
            serverName: resolved.serverName,
            serverDisabled: resolved.serverEnabled === false || resolved.toolDisabled === true,
          };
        }
        return { exists: true };
      },
      workspacePathExists: (workspacePath) => {
        const nowMs = clock();
        const cached = workspaceProbeCache.get(workspacePath);
        if (cached && nowMs - cached.checkedAt < WORKSPACE_PROBE_TTL_MS) {
          return cached.exists;
        }
        scheduleWorkspaceProbe(workspacePath);
        return cached?.exists;
      },
      language: resolveLanguage(),
    };
  }

  function supersedePendingSuggestions(
    flowId: string,
    reason: FlowSuggestionSupersededReason,
    nowMs = clock(),
    exceptId?: string,
  ): number {
    let count = 0;
    for (const sug of listSuggestionsForFlow(flowId, 20)) {
      if (sug.status !== 'pending' || sug.id === exceptId) continue;
      store.put<FlowOptimizationSuggestion>(FLOW_OPTIMIZATION_SUGGESTIONS_TABLE, {
        ...sug,
        status: 'superseded',
        supersededReason: reason,
        version: sug.version + 1,
        updatedAt: nowMs,
      });
      count += 1;
    }
    return count;
  }

  function persistNewSuggestion(params: {
    flow: Flow;
    triggerReason: FlowRetrospectiveTriggerReason;
    failureSignature: string;
    analyzedRunIds: string[];
    failureCount: number;
    windowSize: number;
    latestFailureCreatedAt: number;
    diagnosisRunId?: string;
    output: {
      rootCauseCategory: FlowOptimizationSuggestion['rootCauseCategory'];
      secondaryCategories?: FlowOptimizationSuggestion['secondaryCategories'];
      confidence: FlowOptimizationSuggestion['confidence'];
      title: string;
      summary: string;
      evidence: FlowOptimizationSuggestion['evidence'];
      recommendations: FlowOptimizationSuggestion['recommendations'];
      proposedPatch?: FlowOptimizationSuggestion['proposedPatch'];
      patchRejectedReasons?: string[];
      repairContext?: FlowOptimizationSuggestion['repairContext'];
    };
    nowMs: number;
  }): FlowOptimizationSuggestion {
    return store.transaction(() => {
      const sugId = `fsug_${id()}`;
      supersedePendingSuggestions(params.flow.id, 'replaced_by_newer', params.nowMs, sugId);

      const suggestion: FlowOptimizationSuggestion = {
        id: sugId,
        version: 1,
        flowId: params.flow.id,
        flowName: params.flow.name,
        baseFlowVersion: params.flow.version,
        status: 'pending',
        triggerReason: params.triggerReason,
        failureSignature: params.failureSignature,
        analyzedRunIds: params.analyzedRunIds,
        failureCount: params.failureCount,
        windowSize: params.windowSize,
        ...(params.diagnosisRunId ? { diagnosisRunId: params.diagnosisRunId } : {}),
        rootCauseCategory: params.output.rootCauseCategory,
        ...(params.output.secondaryCategories?.length
          ? { secondaryCategories: params.output.secondaryCategories }
          : {}),
        confidence: params.output.confidence,
        title: params.output.title,
        summary: params.output.summary,
        evidence: params.output.evidence,
        recommendations: params.output.recommendations,
        ...(params.output.proposedPatch ? { proposedPatch: params.output.proposedPatch } : {}),
        ...(params.output.patchRejectedReasons?.length
          ? { patchRejectedReasons: params.output.patchRejectedReasons }
          : {}),
        ...(params.output.repairContext ? { repairContext: params.output.repairContext } : {}),
        createdAt: params.nowMs,
        updatedAt: params.nowMs,
        expiresAt: params.nowMs + RETRO_SUGGESTION_TTL_MS,
      };
      store.put<FlowOptimizationSuggestion>(FLOW_OPTIMIZATION_SUGGESTIONS_TABLE, suggestion);

      const state = getState(params.flow.id);
      saveState({
        ...state,
        version: state.version + 1,
        lastAnalyzedVersion: params.flow.version,
        lastAnalyzedRunCreatedAt: params.latestFailureCreatedAt,
        lastAnalyzedAt: params.nowMs,
        lastFailureSignature: params.failureSignature,
        cooldownUntil: params.nowMs + RETRO_COOLDOWN_MS,
        consecutiveDiagFailures: 0,
        backoffUntil: undefined,
        lastDiagFailedAt: undefined,
        lastDiagFailureReason: undefined,
        lastDiagFailureDetail: undefined,
        lastDiagRunId: undefined,
        lastDiagFlowVersion: undefined,
        updatedAt: params.nowMs,
      });

      return suggestion;
    });
  }

  function enqueueDiagnosticRun(params: {
    flow: Flow;
    triggerReason: FlowRetrospectiveTriggerReason;
    failureSignature: string;
    triggeringRuns: Run[];
    baselineSuccessRun?: Run;
    failureCount: number;
    windowSize: number;
    latestFailureCreatedAt: number;
    isManual: boolean;
    nowMs: number;
  }): { kind: 'stage_a'; suggestion: FlowOptimizationSuggestion } | { kind: 'queued'; run: Run } {
    const { flow, triggeringRuns, nowMs } = params;

    // Stage A deterministic zero-token fast path (also applied on manual trigger when unambiguous).
    const fastPath = evaluateStageAFastPath(flow, triggeringRuns, buildStageAEnv());
    if (fastPath) {
      const suggestion = persistNewSuggestion({
        flow,
        triggerReason: params.triggerReason,
        failureSignature: params.failureSignature,
        analyzedRunIds: triggeringRuns.map((r) => r.id),
        failureCount: params.failureCount,
        windowSize: params.windowSize,
        latestFailureCreatedAt: params.latestFailureCreatedAt,
        output: fastPath,
        nowMs,
      });
      return { kind: 'stage_a', suggestion };
    }

    // Track per-flow daily auto quota before enqueueing LLM run.
    if (!params.isManual) {
      const today = localDateKey(nowMs);
      const state = getState(flow.id);
      const nextTodayCount = state.autoRunsTodayDate === today ? (state.autoRunsTodayCount ?? 0) + 1 : 1;
      saveState({
        ...state,
        version: state.version + 1,
        autoRunsTodayDate: today,
        autoRunsTodayCount: nextTodayCount,
        updatedAt: nowMs,
      });
    }

    const retroId = `fretro_${id()}`;
    const key = `${flow.id}:v${flow.version}:${params.failureSignature}:${params.triggerReason}:${Math.floor(nowMs / 1000)}`;
    const queuedRun = runs.start({
      requestId: `flow-retrospective:${digest(key)}`,
      trigger: 'flow_retrospective',
      executor: { kind: 'flow', id: flow.id },
      target: { flowId: flow.id, retrospectiveId: retroId },
      origin: {
        kind: 'flow_retrospective',
        retrospectiveId: retroId,
        baseFlowVersion: flow.version,
        triggerReason: params.triggerReason,
        failureSignature: params.failureSignature,
        triggeringRunIds: triggeringRuns.map((r) => r.id),
        ...(params.baselineSuccessRun ? { baselineSuccessRunId: params.baselineSuccessRun.id } : {}),
        failureCount: params.failureCount,
        windowSize: params.windowSize,
        latestFailureCreatedAt: params.latestFailureCreatedAt,
        manual: params.isManual,
      },
    });
    return { kind: 'queued', run: queuedRun };
  }

  function evaluateFlow(flowId: string, nowMs = clock()) {
    const flow = store.get<Flow>(STORE_TABLES.flows, flowId);
    if (!flow || flow.archived) return null;

    const recentRuns = queryFlowHistory(store, flowId, undefined, RETRO_HISTORY_LOOKBACK_LIMIT);
    const state = getState(flowId);
    const pendingSuggestion = getPendingSuggestion(flowId);
    const dismissedRunIds = collectDismissedRunIds(flowId, nowMs);

    const decision = evaluateFlowRetrospectiveGate({
      flow,
      recentRuns,
      state,
      pendingSuggestion,
      dismissedRunIds,
      globalAutoRunsToday: countGlobalAutoRunsToday(nowMs),
      hasInFlightForFlow: hasActiveRetrospectiveRun(flowId),
      hasGlobalInFlight: hasActiveRetrospectiveRun(),
      nowMs,
    });

    if (!decision.eligible) {
      if (decision.selfRecovered) {
        supersedePendingSuggestions(flowId, 'self_recovered', nowMs);
      }
      return null;
    }

    return enqueueDiagnosticRun({
      flow,
      triggerReason: decision.triggerReason,
      failureSignature: decision.failureSignature,
      triggeringRuns: decision.triggeringRuns,
      baselineSuccessRun: decision.baselineSuccessRun,
      failureCount: decision.failureCount,
      windowSize: decision.windowSize,
      latestFailureCreatedAt: decision.latestFailureCreatedAt,
      isManual: false,
      nowMs,
    });
  }

  /** Event-driven hook called synchronously right after `flows.settle` completes. */
  function onFlowRunSettled(run: Run, nowMs = clock()): void {
    if (run.request.executor.kind !== 'flow') return;
    if (run.request.trigger === 'flow_retrospective' || run.request.trigger === 'flow_builder') return;
    const flowId = run.request.executor.id;
    const state = getState(flowId);
    saveState({
      ...state,
      version: state.version + 1,
      lastEvaluatedRunId: run.id,
      lastEvaluatedRunCreatedAt: run.createdAt,
      updatedAt: nowMs,
    });
    try {
      evaluateFlow(flowId, nowMs);
    } catch {
      // Never fail primary Flow run settlement due to retrospective bookkeeping.
    }
  }

  /** Called whenever a Flow's semantic definition version changes or the Flow is archived. */
  function onFlowVersionChanged(
    flowId: string,
    _newVersion: number,
    options?: { archived?: boolean; nowMs?: number },
  ): void {
    const nowMs = options?.nowMs ?? clock();
    const reason: FlowSuggestionSupersededReason = options?.archived ? 'flow_archived' : 'flow_version_changed';
    supersedePendingSuggestions(flowId, reason, nowMs);

    // Cancel any in-flight retrospective run against the stale version via indexed query.
    for (const run of queryActiveRunsByTrigger(store, 'flow_retrospective', flowId)) {
      try {
        runs.cancel(run.id);
      } catch {
        // Ignore cancellation races.
      }
    }

    // Reset same-version cooldown & failure backoff cleanly when Flow version advances.
    const state = getState(flowId);
    if (state.version > 0) {
      saveState({
        ...state,
        version: state.version + 1,
        cooldownUntil: undefined,
        backoffUntil: undefined,
        consecutiveDiagFailures: 0,
        lastDiagFailedAt: undefined,
        lastDiagFailureReason: undefined,
        lastDiagFailureDetail: undefined,
        lastDiagRunId: undefined,
        lastDiagFlowVersion: undefined,
        updatedAt: nowMs,
      });
    }
  }

  /** Periodic low-frequency sweep for flows whose cooldown/backoff expired or were deferred. */
  function tick(nowMs = clock()): { triggeredFlowIds: string[] } {
    if (lastTickAt > 0 && nowMs - lastTickAt < RETRO_TICK_INTERVAL_MS) {
      return { triggeredFlowIds: [] };
    }
    lastTickAt = nowMs;

    const triggeredFlowIds: string[] = [];
    const activeFlows = store
      .list<Flow>(STORE_TABLES.flows)
      .filter((f) => !f.archived)
      .sort((a, b) => b.updatedAt - a.updatedAt);

    for (const flow of activeFlows) {
      if (hasActiveRetrospectiveRun()) break;
      const result = evaluateFlow(flow.id, nowMs);
      if (result) {
        triggeredFlowIds.push(flow.id);
        if (result.kind === 'queued') break; // Respect single global in-flight LLM diagnosis cap.
      }
    }
    return { triggeredFlowIds };
  }

  /** Prepares a strictly read-only, tool-less, redacted single-shot evidence packet for Stage B. */
  function prepare(run: Run): PreparedRun {
    const flowId = run.request.executor.id;
    const flow = flows().active(flowId);
    const origin = (run.request.origin ?? {}) as Data;
    const baseFlowVersion = typeof origin.baseFlowVersion === 'number' ? origin.baseFlowVersion : flow.version;
    if (flow.version !== baseFlowVersion) {
      throw new HostError('FLOW_DEFINITION_CHANGED');
    }

    return buildRetrospectivePreparedRun({
      store,
      run,
      flow,
      language: resolveLanguage(),
      resolveMcpTool: resolvePersistedMcpTool,
      nowMs: clock(),
    });
  }

  function validatePrepared(run: Run, prepared: PreparedRun): void {
    const flow = flows().active(run.request.executor.id);
    if (typeof prepared.metadata?.baseFlowVersion === 'number' && flow.version !== prepared.metadata.baseFlowVersion) {
      throw new HostError('FLOW_DEFINITION_CHANGED');
    }
  }

  function settle(run: Run, prepared: PreparedRun | undefined): void {
    const flowId = run.request.executor.id;
    const nowMs = clock();
    const origin = run.request.origin as Data | undefined;
    const baseFlowVersion =
      typeof prepared?.metadata?.baseFlowVersion === 'number'
        ? prepared.metadata.baseFlowVersion
        : typeof origin?.baseFlowVersion === 'number'
          ? origin.baseFlowVersion
          : undefined;
    const flow = store.get<Flow>(STORE_TABLES.flows, flowId);
    if (!flow || flow.archived || (baseFlowVersion !== undefined && flow.version !== baseFlowVersion)) {
      return;
    }
    if (run.status === 'cancelled') {
      return;
    }

    const state = getState(flowId);

    const recordDiagnosticFailure = (reason: FlowRetrospectiveFailureReason, detail?: string) => {
      const nextFailures = state.consecutiveDiagFailures + 1;
      const backoffUntil = nowMs + retrospectiveBackoffMs(nextFailures);
      const safeDetail = detail ? redactText(detail, 240) : undefined;
      saveState({
        ...state,
        version: state.version + 1,
        lastAnalyzedVersion: flow.version,
        consecutiveDiagFailures: nextFailures,
        backoffUntil,
        lastDiagFailedAt: nowMs,
        lastDiagFailureReason: reason,
        lastDiagFailureDetail: safeDetail,
        lastDiagRunId: run.id,
        lastDiagFlowVersion: flow.version,
        updatedAt: nowMs,
      });
      retroLog.warn('Flow retrospective diagnosis failed', {
        flowId,
        runId: run.id,
        reason,
        detail: safeDetail,
        runStatus: run.status,
        runError: run.error,
        consecutiveDiagFailures: nextFailures,
        backoffUntil,
      });
    };

    if (run.status !== 'succeeded' || !prepared?.metadata) {
      const runDetail =
        run.errorDetail?.reason ||
        run.errorDetail?.protocolMessage ||
        run.error ||
        `Run ended with status ${run.status}`;
      recordDiagnosticFailure('run_failed', runDetail);
      return;
    }

    const parseResult = parseRetrospectiveOutputWithDiagnostics(run.text ?? '');
    if (!parseResult.ok) {
      recordDiagnosticFailure(parseResult.reason, parseResult.detail);
      return;
    }
    const parsed = parseResult.data;

    const triggeringRunIds = Array.isArray(prepared.metadata.triggeringRunIds)
      ? prepared.metadata.triggeringRunIds.filter((v): v is string => typeof v === 'string')
      : [];
    const allowedRunIdSet = new Set(triggeringRunIds);
    const stepLabelById = new Map(flow.steps.map((s) => [s.id, s.title || s.id]));

    // Keep only grounded evidence referencing actual analyzed run IDs.
    const verifiedEvidence = parsed.evidence
      .filter((e) => allowedRunIdSet.has(e.runId))
      .map((e) => ({
        runId: e.runId,
        ...(e.stepId ? { stepId: e.stepId, stepLabel: stepLabelById.get(e.stepId) ?? e.stepId } : {}),
        detail: e.detail,
      }));

    let validatedPatch: FlowOptimizationSuggestion['proposedPatch'];
    let patchRejectedReasons: string[] | undefined;
    if (parsed.proposedPatch) {
      const checked = validateAndBuildProposedPatch({
        store,
        flow,
        rawPatch: parsed.proposedPatch,
        dataRoot,
      });
      validatedPatch = checked.proposedPatch;
      if (checked.rejectedReasons.length > 0) {
        patchRejectedReasons = checked.rejectedReasons;
      }
    }

    const repairContext: FlowOptimizationSuggestion['repairContext'] =
      parsed.rootCauseCategory === 'model_routing'
        ? { settingsRoute: 'settings/models' }
        : parsed.rootCauseCategory === 'external_dependency'
          ? { settingsRoute: 'settings/mcp' }
          : undefined;

    const triggerReason = (prepared.metadata.triggerReason as FlowRetrospectiveTriggerReason) ?? 'consecutive_failures';
    const failureSignature =
      typeof prepared.metadata.failureSignature === 'string' && prepared.metadata.failureSignature
        ? prepared.metadata.failureSignature
        : computeFailureSignature({ flowVersion: flow.version, failingStepIds: [], errorCodes: [], guardFlags: [] });

    persistNewSuggestion({
      flow,
      triggerReason,
      failureSignature,
      analyzedRunIds: triggeringRunIds,
      failureCount:
        typeof prepared.metadata.failureCount === 'number' ? prepared.metadata.failureCount : triggeringRunIds.length,
      windowSize:
        typeof prepared.metadata.windowSize === 'number' ? prepared.metadata.windowSize : triggeringRunIds.length,
      latestFailureCreatedAt:
        typeof prepared.metadata.latestFailureCreatedAt === 'number' ? prepared.metadata.latestFailureCreatedAt : nowMs,
      diagnosisRunId: run.id,
      output: {
        rootCauseCategory: parsed.rootCauseCategory,
        ...(parsed.secondaryCategories ? { secondaryCategories: parsed.secondaryCategories } : {}),
        confidence: parsed.confidence,
        title: parsed.title,
        summary: parsed.summary,
        evidence: verifiedEvidence,
        recommendations: parsed.recommendations,
        ...(validatedPatch ? { proposedPatch: validatedPatch } : {}),
        ...(patchRejectedReasons ? { patchRejectedReasons } : {}),
        ...(repairContext ? { repairContext } : {}),
      },
      nowMs,
    });
  }

  function applySuggestion(input: Data) {
    const suggestionId = text(input.suggestionId ?? input.id, 'suggestionId', 200);
    const rerunAfterApply = input.rerunAfterApply === true;
    const nowMs = clock();

    const applied = store.transaction(() => {
      const suggestion = store.get<FlowOptimizationSuggestion>(FLOW_OPTIMIZATION_SUGGESTIONS_TABLE, suggestionId);
      if (!suggestion) throw new HostError('FLOW_SUGGESTION_NOT_FOUND', { suggestionId });
      if (suggestion.status !== 'pending') {
        throw new HostError('FLOW_SUGGESTION_NOT_PENDING', { suggestionId, status: suggestion.status });
      }
      if (!suggestion.proposedPatch) {
        throw new HostError('FLOW_SUGGESTION_NO_PATCH', { suggestionId });
      }

      const flow = flows().active(suggestion.flowId);
      const expectedFlowVersion =
        typeof input.expectedFlowVersion === 'number' ? input.expectedFlowVersion : suggestion.baseFlowVersion;
      if (flow.version !== expectedFlowVersion || flow.version !== suggestion.baseFlowVersion) {
        store.put<FlowOptimizationSuggestion>(FLOW_OPTIMIZATION_SUGGESTIONS_TABLE, {
          ...suggestion,
          status: 'superseded',
          supersededReason: 'flow_version_changed',
          version: suggestion.version + 1,
          updatedAt: nowMs,
        });
        return {
          conflict: true as const,
          expectedFlowVersion,
          currentFlowVersion: flow.version,
        };
      }

      // Re-run security red lines & validation against live Flow before mutating.
      const checked = validateAndBuildProposedPatch({
        store,
        flow,
        rawPatch: {
          summary: suggestion.proposedPatch.summary,
          definitionPatch: suggestion.proposedPatch.definitionPatch,
          ops: suggestion.proposedPatch.ops,
        },
        dataRoot,
      });
      if (!checked.proposedPatch || !checked.candidateDefinition) {
        throw new HostError('FLOW_SUGGESTION_PATCH_INVALID', {
          suggestionId,
          reasons: checked.rejectedReasons,
        });
      }

      const updatedFlow = flows().save(
        {
          ...checked.candidateDefinition,
          id: flow.id,
          expectedVersion: flow.version,
        },
        { kind: 'flow_retrospective_apply', suggestionId: suggestion.id, baseFlowVersion: flow.version },
      );

      const updatedSuggestion = store.put<FlowOptimizationSuggestion>(FLOW_OPTIMIZATION_SUGGESTIONS_TABLE, {
        ...suggestion,
        status: 'applied',
        appliedFlowVersion: updatedFlow.version,
        appliedAt: nowMs,
        version: suggestion.version + 1,
        updatedAt: nowMs,
      });

      const undoToken = recordUndo({
        kind: 'apply',
        suggestionId: suggestion.id,
        flowId: flow.id,
        baseFlowVersion: flow.version,
        appliedFlowVersion: updatedFlow.version,
        createdAt: nowMs,
      });

      return { conflict: false as const, flow: updatedFlow, suggestion: updatedSuggestion, undoToken };
    });

    if (applied.conflict) {
      throw new HostError('FLOW_VERSION_CONFLICT', {
        expectedFlowVersion: applied.expectedFlowVersion,
        currentFlowVersion: applied.currentFlowVersion,
      });
    }

    let rerunId: string | undefined;
    if (rerunAfterApply) {
      const latestFailedRun = store.get<Run>(STORE_TABLES.runs, applied.suggestion.analyzedRunIds[0] ?? '');
      const started = flows().start(
        {
          flowId: applied.flow.id,
          requestId: `retro-verify:${applied.suggestion.id}:${applied.flow.version}`,
          ...(latestFailedRun?.request.input ? { input: latestFailedRun.request.input } : {}),
        },
        { kind: 'flow_retrospective_verify', suggestionId: applied.suggestion.id },
      );
      rerunId = started.runId;
    }

    return {
      flow: applied.flow,
      suggestion: applied.suggestion,
      undoToken: applied.undoToken,
      ...(rerunId ? { rerunId } : {}),
    };
  }

  function rollbackSuggestion(input: Data) {
    const suggestionId = text(input.suggestionId ?? input.id, 'suggestionId', 200);
    const force = input.force === true;
    const nowMs = clock();

    return store.transaction(() => {
      const suggestion = store.get<FlowOptimizationSuggestion>(FLOW_OPTIMIZATION_SUGGESTIONS_TABLE, suggestionId);
      if (!suggestion) throw new HostError('FLOW_SUGGESTION_NOT_FOUND', { suggestionId });
      if (suggestion.status !== 'applied' || typeof suggestion.appliedFlowVersion !== 'number') {
        throw new HostError('FLOW_SUGGESTION_NOT_APPLIED', { suggestionId, status: suggestion.status });
      }

      const flow = flows().active(suggestion.flowId);
      if (!force && flow.version !== suggestion.appliedFlowVersion) {
        throw new HostError('FLOW_MODIFIED_SINCE_APPLY', {
          appliedFlowVersion: suggestion.appliedFlowVersion,
          currentFlowVersion: flow.version,
        });
      }

      const restoredFlow = flows().rollbackVersion({
        flowId: flow.id,
        targetVersion: suggestion.baseFlowVersion,
        expectedVersion: flow.version,
        origin: {
          kind: 'flow_retrospective_rollback',
          suggestionId: suggestion.id,
          restoredFromVersion: suggestion.baseFlowVersion,
        },
      });

      const updatedSuggestion = store.put<FlowOptimizationSuggestion>(FLOW_OPTIMIZATION_SUGGESTIONS_TABLE, {
        ...suggestion,
        status: 'rolled_back',
        rolledBackFlowVersion: restoredFlow.version,
        rolledBackAt: nowMs,
        version: suggestion.version + 1,
        updatedAt: nowMs,
      });

      return { flow: restoredFlow, suggestion: updatedSuggestion };
    });
  }

  function dismissSuggestion(input: Data) {
    const suggestionId = text(input.suggestionId ?? input.id, 'suggestionId', 200);
    const nowMs = clock();

    return store.transaction(() => {
      const suggestion = store.get<FlowOptimizationSuggestion>(FLOW_OPTIMIZATION_SUGGESTIONS_TABLE, suggestionId);
      if (!suggestion) throw new HostError('FLOW_SUGGESTION_NOT_FOUND', { suggestionId });
      if (input.expectedVersion !== undefined) assertVersion(suggestion, input.expectedVersion);
      if (suggestion.status !== 'pending') {
        return { suggestion, alreadySettled: true };
      }

      const updated = store.put<FlowOptimizationSuggestion>(FLOW_OPTIMIZATION_SUGGESTIONS_TABLE, {
        ...suggestion,
        status: 'dismissed',
        version: suggestion.version + 1,
        updatedAt: nowMs,
      });

      const state = getState(suggestion.flowId);
      const prevMap = { ...(state.dismissedSignatures ?? {}) };
      const previousDismissedUntil = prevMap[suggestion.failureSignature];
      // Prune expired entries & cap to 10 most recent signatures.
      for (const [sig, exp] of Object.entries(prevMap)) {
        if (exp <= nowMs) delete prevMap[sig];
      }
      prevMap[suggestion.failureSignature] = nowMs + RETRO_DISMISSED_SIGNATURE_TTL_MS;
      const entries = Object.entries(prevMap)
        .sort((a, b) => b[1] - a[1])
        .slice(0, RETRO_MAX_DISMISSED_SIGNATURES);

      saveState({
        ...state,
        version: state.version + 1,
        lastAnalyzedVersion: suggestion.baseFlowVersion,
        dismissedSignatures: Object.fromEntries(entries),
        updatedAt: nowMs,
      });

      const undoToken = recordUndo({
        kind: 'dismiss',
        suggestionId: suggestion.id,
        flowId: suggestion.flowId,
        failureSignature: suggestion.failureSignature,
        previousDismissedUntil,
        createdAt: nowMs,
      });

      return { suggestion: updated, undoToken };
    });
  }

  function undoAction(input: Data) {
    const token = text(input.undoToken, 'undoToken', 200);
    const nowMs = clock();
    pruneUndo(nowMs);
    const entry = undoEntries.get(token);
    if (!entry) throw new HostError('UNDO_EXPIRED');
    undoEntries.delete(token);

    if (entry.kind === 'apply') {
      const rolled = rollbackSuggestion({ suggestionId: entry.suggestionId, force: false });
      return { kind: 'apply' as const, ...rolled };
    }

    return store.transaction(() => {
      const sug = store.get<FlowOptimizationSuggestion>(FLOW_OPTIMIZATION_SUGGESTIONS_TABLE, entry.suggestionId);
      if (sug?.status !== 'dismissed') throw new HostError('UNDO_EXPIRED');
      const flow = store.get<Flow>(STORE_TABLES.flows, entry.flowId);
      if (!flow || flow.archived || flow.version !== sug.baseFlowVersion) {
        throw new HostError('FLOW_VERSION_CONFLICT');
      }
      const restored = store.put<FlowOptimizationSuggestion>(FLOW_OPTIMIZATION_SUGGESTIONS_TABLE, {
        ...sug,
        status: 'pending',
        version: sug.version + 1,
        updatedAt: nowMs,
      });
      const state = getState(entry.flowId);
      const nextMap = { ...(state.dismissedSignatures ?? {}) };
      if (entry.previousDismissedUntil !== undefined) {
        nextMap[entry.failureSignature] = entry.previousDismissedUntil;
      } else {
        delete nextMap[entry.failureSignature];
      }
      saveState({
        ...state,
        version: state.version + 1,
        dismissedSignatures: nextMap,
        updatedAt: nowMs,
      });
      return { kind: 'dismiss' as const, suggestion: restored };
    });
  }

  function handoffSuggestionToBot(input: Data) {
    if (!submitToBot) throw new HostError('ACTION_UNSUPPORTED');
    const suggestionId = text(input.suggestionId ?? input.id, 'suggestionId', 200);
    const note = optionalText(input.note, 'note', 2_000);
    const sessionMode: 'new' | 'latest' = input.sessionMode === 'latest' ? 'latest' : 'new';
    const explicitSessionId = optionalText(input.sessionId, 'sessionId', 200);
    const nowMs = clock();

    const suggestion = store.get<FlowOptimizationSuggestion>(FLOW_OPTIMIZATION_SUGGESTIONS_TABLE, suggestionId);
    if (!suggestion) throw new HostError('FLOW_SUGGESTION_NOT_FOUND', { suggestionId });
    const flow = flows().active(suggestion.flowId);

    // Resolve target BOT: explicit botId or most recently updated active BOT.
    let targetBotId = optionalText(input.botId, 'botId', 200);
    if (!targetBotId) {
      const activeBots = store
        .list<Item & { archived?: boolean; updatedAt?: number }>(STORE_TABLES.bots)
        .filter((b) => !b.archived)
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
      targetBotId = activeBots[0]?.id;
    }
    if (!targetBotId) throw new HostError('BOT_NOT_FOUND');
    const bot = store.get<Item & { archived?: boolean }>(STORE_TABLES.bots, targetBotId);
    if (!bot || bot.archived) throw new HostError('BOT_NOT_FOUND');

    const diffLines = (suggestion.proposedPatch?.diffItems ?? []).map((item) => {
      const change =
        item.kind === 'added'
          ? `+ ${item.afterSummary ?? ''}`
          : item.kind === 'removed'
            ? `- ${item.beforeSummary ?? ''}`
            : `${item.beforeSummary ?? ''} -> ${item.afterSummary ?? ''}`;
      return `- [${item.scope}] ${item.targetLabel} · ${item.field}: ${change}`;
    });

    const evidenceLines = (suggestion.evidence ?? []).map(
      (e) => `- Run \`${e.runId}\`${e.stepId ? ` (step ${e.stepId})` : ''}: ${redactText(e.detail, 200)}`,
    );

    const sections: string[] = [
      `[Flow Retrospective Handoff] ${flow.name} (flowId: ${flow.id}, v${suggestion.baseFlowVersion})`,
      `Root Cause Category: ${suggestion.rootCauseCategory} (confidence: ${suggestion.confidence})`,
      `Headline: ${suggestion.title}`,
      `Summary: ${suggestion.summary}`,
    ];
    if (evidenceLines.length > 0) {
      sections.push(
        `Analyzed Failed Runs (${(suggestion.analyzedRunIds ?? []).join(', ')}):\n${evidenceLines.join('\n')}`,
      );
    }
    if (diffLines && diffLines.length > 0) {
      sections.push(`Proposed Flow Diff Draft:\n${diffLines.join('\n')}`);
    }
    sections.push(
      note ||
        'Please inspect this Flow with `get_flow` and `get_flow_run`, review the root cause and tradeoffs with me, and propose refined changes via `update_flow` only after my confirmation.',
    );

    const callerOrigin =
      input.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
        ? (input.origin as Data)
        : undefined;

    const sent = submitToBot({
      botId: targetBotId,
      ...(explicitSessionId ? { sessionId: explicitSessionId } : { sessionMode }),
      text: sections.join('\n\n'),
      requestId:
        typeof input.requestId === 'string' && input.requestId.trim()
          ? input.requestId.trim()
          : `retro-handoff:${suggestion.id}:${nowMs}`,
      origin: {
        ...(callerOrigin ?? {}),
        kind: 'flow_retrospective_handoff',
        suggestionId: suggestion.id,
        flowId: flow.id,
        baseFlowVersion: suggestion.baseFlowVersion,
      },
    });

    const updatedSuggestion = store.put<FlowOptimizationSuggestion>(FLOW_OPTIMIZATION_SUGGESTIONS_TABLE, {
      ...suggestion,
      status: 'handed_off',
      handedOffBotId: targetBotId,
      handedOffSessionId: sent.sessionId,
      version: suggestion.version + 1,
      updatedAt: nowMs,
    });

    return {
      botId: targetBotId,
      sessionId: sent.sessionId,
      messageId: sent.messageId,
      runId: sent.runId,
      suggestion: updatedSuggestion,
    };
  }

  function triggerManual(input: Data) {
    const flowId = text(input.flowId ?? input.id, 'flowId', 200);
    const flow = flows().active(flowId);
    const nowMs = clock();

    if (hasActiveRetrospectiveRun(flowId)) {
      throw new HostError('FLOW_RETROSPECTIVE_IN_FLIGHT', { flowId });
    }

    const versionRuns = queryFlowHistory(store, flowId, undefined, RETRO_HISTORY_LOOKBACK_LIMIT).filter((r) =>
      isRunOnCurrentFlowVersion(r, flow),
    );
    const classified = versionRuns.map((r) => classifyFlowRun(r, new Set()));
    const failedRuns = classified.filter((c) => c.kind === 'qualifying_failure' || c.kind === 'transient_noise');
    if (failedRuns.length === 0) {
      throw new HostError('FLOW_NO_FAILED_RUNS_TO_ANALYZE', { flowId, version: flow.version });
    }

    const selected = failedRuns.slice(0, RETRO_MAX_ANALYZED_FAILURES);
    const baselineSuccessRun = classified.find((c) => c.kind === 'qualifying_success')?.run;
    const failureSignature = computeFailureSignature({
      flowVersion: flow.version,
      failingStepIds: selected.flatMap((c) => c.failingStepIds),
      errorCodes: selected.flatMap((c) => c.errorCodes),
      guardFlags: selected.flatMap((c) => c.guardFlags),
    });

    return enqueueDiagnosticRun({
      flow,
      triggerReason: 'manual',
      failureSignature,
      triggeringRuns: selected.map((c) => c.run),
      baselineSuccessRun,
      failureCount: failedRuns.length,
      windowSize: versionRuns.length,
      latestFailureCreatedAt: selected[0]!.run.createdAt,
      isManual: true,
      nowMs,
    });
  }

  const handlers: Handlers = {
    'flows.retrospective.list': (input) => {
      const flowId = text(input.flowId ?? input.id, 'flowId', 200);
      const flow = flows().get(flowId);
      const includeHistory = input.includeHistory === true;
      const limit = typeof input.limit === 'number' ? Math.max(1, Math.min(50, Math.floor(input.limit))) : 20;
      const all = listSuggestionsForFlow(flowId, limit);
      const hasPending = all.some((s) => s.status === 'pending');
      const items = includeHistory ? all : all.filter((s) => s.status === 'pending');
      const state = getState(flowId);
      const lastFailure: FlowRetrospectiveLastFailure | undefined =
        !hasPending &&
        typeof state.lastDiagFailedAt === 'number' &&
        state.lastDiagFailureReason &&
        state.lastDiagFlowVersion === flow.version
          ? {
              at: state.lastDiagFailedAt,
              reason: state.lastDiagFailureReason,
              ...(state.lastDiagFailureDetail ? { detail: state.lastDiagFailureDetail } : {}),
              ...(state.lastDiagRunId ? { runId: state.lastDiagRunId } : {}),
              flowVersion: state.lastDiagFlowVersion,
            }
          : undefined;
      return {
        flowId,
        inFlight: hasActiveRetrospectiveRun(flowId),
        cooldownUntil: state.cooldownUntil,
        backoffUntil: state.backoffUntil,
        ...(lastFailure ? { lastFailure } : {}),
        items,
      };
    },
    'flows.retrospective.trigger': (input) => triggerManual(input),
    'flows.retrospective.apply': (input) => applySuggestion(input),
    'flows.retrospective.rollback': (input) => rollbackSuggestion(input),
    'flows.retrospective.dismiss': (input) => dismissSuggestion(input),
    'flows.retrospective.undo': (input) => undoAction(input),
    'flows.retrospective.handoffToBot': (input) => handoffSuggestionToBot(input),
  };

  return {
    handlers,
    onFlowRunSettled,
    onFlowVersionChanged,
    tick,
    prepare,
    validatePrepared,
    settle,
    evaluateFlow,
    getState,
    getPendingSuggestion,
  };
}

export type FlowRetrospective = ReturnType<typeof createFlowRetrospective>;
