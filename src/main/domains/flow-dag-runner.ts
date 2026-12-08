/**
 * Host-driven DAG step execution engine for visual & typed Flows.
 *
 * Features:
 * - Parallel fan-out of independent ready steps (`Promise.all`)
 * - Multi-edge Join aggregation (combining upstream text + typed fields + optional error notes)
 * - Controlled loop back-edges with bounded `maxIterations` (default 5, hard cap 10)
 * - Zero-token deterministic `condition` evaluation via `parseFlowCheck` / `evaluateFlowCheck`
 * - Native `approval` checkpoint branching (`yes` / `no`) via `execution.ask('approval', ...)`
 * - Typed `answerSpec` fail-closed validation with 1 automatic self-correction retry
 * - Input-fingerprint upstream answer caching for `fromStepId` partial reruns and `onlyStepId` solo runs
 * - Live step status persistence onto `runs` so the SolidJS visual canvas highlights nodes in real time
 */

import {
  FLOW_DEFAULT_LOOP_ITERATIONS,
  FLOW_MAX_LOOP_ITERATIONS,
  detectLoopEdges,
  resolveFlowGraph,
  type FlowEdge,
  type FlowGraphStep,
  type FlowStepExecutionState,
} from '../../shared/flow-graph';
import {
  HostError,
  type Data,
  type Execution,
  type ExecutionResult,
  type Run,
  type Runs,
  type RunUsage,
  type Store,
} from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { digest, terminal } from './common';
import { extractFallbackAttachmentsFromPrepared } from './flow-dag-attachments';
import {
  MAX_STEP_OUTPUT_CHARS,
  ancestorsOf,
  executeStepNode,
  findLatestChildRunId,
  isCancellationError,
  isEdgeActive,
  isStepDone,
  type FlowDagStreamHooks,
  type ModelStepExecutor,
  type StepExecutionOutcome,
  type StepRuntimeEntry,
} from './flow-dag-step-executor';
import { createDagUsageAccumulator, mergeRunUsage, toStepUsageSummary } from './flow-dag-usage';
import {
  buildCheckpointValues,
  computeFlowInputDigest,
  createRunDagCheckpointHooks,
  extractResumableCheckpointFromRun,
  isBareNoUpdateText,
  loadPriorStepCandidates,
  type FlowDagCheckpoint,
  type FlowDagCheckpointHooks,
  type FlowDagCheckpointStepMeta,
} from './flows/dag-checkpoint';
import { isScheduledOrWebhookFlowRun } from './flows/schema';
import { NO_UPDATE_MARKER, type Flow } from './flows/types';

export type { FlowDagStepStreamEvent, FlowDagStreamHooks, ModelStepExecutor } from './flow-dag-step-executor';
export type {
  FlowDagCheckpoint,
  FlowDagCheckpointHooks,
  FlowDagCheckpointStepMeta,
} from './flows/dag-checkpoint';

const MAX_DAG_TICKS = 120;

interface FlowFingerprintContext {
  goal: string | null;
  workspacePath: string | null;
}

function computeStepOutputDigest(state: FlowStepExecutionState | undefined): string | null {
  if (!state) return null;
  if (state.output === undefined && state.branch === undefined && state.typedAnswer === undefined) {
    return null;
  }
  return digest({
    output: state.output ?? null,
    branch: state.branch ?? null,
    typedAnswer: state.typedAnswer ?? null,
  });
}

function computeStepFingerprint(
  step: FlowGraphStep,
  forwardIncomingEdges: readonly FlowEdge[],
  entries: ReadonlyMap<string, StepRuntimeEntry>,
  flowInput: Data,
  flowContext: FlowFingerprintContext,
): string {
  const upstreamDeps = forwardIncomingEdges
    .map((e) => {
      const upstream = entries.get(e.from)?.state;
      return [e.from, e.branch ?? null, upstream?.fingerprint ?? null, computeStepOutputDigest(upstream)] as const;
    })
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : String(a[1] ?? '').localeCompare(String(b[1] ?? ''))));
  return digest([
    step.id,
    step.kind,
    step.instruction,
    step.required === true,
    step.repeatable === true,
    step.maxIterations ?? null,
    step.conditionExpr ?? null,
    step.approvalPrompt ?? null,
    step.answerSpec ?? null,
    step.targetBotId ?? null,
    step.targetFlowId ?? null,
    step.toolName ?? null,
    flowContext.goal,
    flowContext.workspacePath,
    upstreamDeps,
    flowInput,
  ]);
}

function reachableFrom(startId: string, outgoing: ReadonlyMap<string, readonly FlowEdge[]>): Set<string> {
  const seen = new Set<string>([startId]);
  const stack = [startId];
  while (stack.length > 0) {
    const id = stack.pop()!;
    for (const edge of outgoing.get(id) ?? []) {
      if (!seen.has(edge.to)) {
        seen.add(edge.to);
        stack.push(edge.to);
      }
    }
  }
  return seen;
}

function persistLiveStepResults(
  store: Store,
  runs: Runs,
  execution: Execution,
  entries: ReadonlyMap<string, StepRuntimeEntry>,
) {
  const stepResults: Record<string, FlowStepExecutionState> = {};
  for (const [stepId, entry] of entries.entries()) {
    stepResults[stepId] = entry.state;
  }
  execution.prepared.metadata = {
    ...execution.prepared.metadata,
    stepResults,
  };
  if (execution.recordDagSteps) {
    execution.recordDagSteps(stepResults);
    return;
  }
  const liveRun = runs.get(execution.run.id);
  if (liveRun && !terminal.has(liveRun.status)) {
    store.put<Run>(STORE_TABLES.runs, {
      ...liveRun,
      result: {
        ...liveRun.result,
        stepResults,
      },
    });
  }
}

/**
 * Executes a DAG-mode Flow step by step on the host with parallel fan-out,
 * multi-edge Join, controlled loop back-edges, deterministic checks, and
 * input-fingerprint answer caching.
 */
export async function executeDagFlow(params: {
  store: Store;
  runs: Runs;
  execution: Execution;
  executeModelStep: ModelStepExecutor;
  streamHooks?: FlowDagStreamHooks;
  checkpoint?: FlowDagCheckpointHooks;
  maxTicks?: number;
}): Promise<ExecutionResult> {
  const { store, runs, execution, executeModelStep, streamHooks } = params;
  const maxDagTicks =
    typeof params.maxTicks === 'number' && Number.isInteger(params.maxTicks) && params.maxTicks >= 1
      ? params.maxTicks
      : MAX_DAG_TICKS;
  const meta = execution.prepared.metadata ?? {};
  const flowAttachments = extractFallbackAttachmentsFromPrepared(execution.prepared);
  const usageAccumulator = createDagUsageAccumulator();
  const rawSteps = (
    Array.isArray(meta.allSteps) ? meta.allSteps : Array.isArray(meta.steps) ? meta.steps : []
  ) as FlowGraphStep[];
  const explicitEdges = Array.isArray(meta.edges) ? (meta.edges as FlowEdge[]) : undefined;
  const resolved = resolveFlowGraph(rawSteps, explicitEdges);
  const steps = resolved.steps;
  const edges = resolved.edges;
  const loopEdgeIds = detectLoopEdges(steps, edges);

  const flowId = typeof meta.flowId === 'string' ? meta.flowId : execution.run.request.executor.id;
  const storedFlow = store.get<Flow>(STORE_TABLES.flows, flowId);
  const flowContext: FlowFingerprintContext = {
    goal: typeof meta.flowGoal === 'string' ? meta.flowGoal : (storedFlow?.goal ?? null),
    workspacePath: typeof meta.workspacePath === 'string' ? meta.workspacePath : (storedFlow?.workspacePath ?? null),
  };
  const flowInput = execution.run.request.input ?? {};
  const fromStepId = typeof meta.fromStepId === 'string' ? meta.fromStepId : undefined;
  const onlyStepId = typeof meta.onlyStepId === 'string' ? meta.onlyStepId : undefined;
  const definitionVersion =
    typeof meta.definitionVersion === 'number' ? meta.definitionVersion : (storedFlow?.version ?? 0);
  const inputDigest = computeFlowInputDigest(flowInput);
  const defaultCheckpointHooks = createRunDagCheckpointHooks({ store, runs, execution });
  const checkpointHooks: FlowDagCheckpointHooks = {
    initialCheckpoint: params.checkpoint?.initialCheckpoint,
    saveCheckpoint: params.checkpoint?.saveCheckpoint ?? defaultCheckpointHooks.saveCheckpoint,
    clearCheckpoint: params.checkpoint?.clearCheckpoint ?? defaultCheckpointHooks.clearCheckpoint,
  };

  const stepMap = new Map(steps.map((s) => [s.id, s]));
  const incomingAll = new Map<string, FlowEdge[]>();
  const outgoingAll = new Map<string, FlowEdge[]>();
  const forwardIn = new Map<string, FlowEdge[]>();
  const forwardOut = new Map<string, FlowEdge[]>();
  const loopIn = new Map<string, FlowEdge[]>();
  for (const s of steps) {
    incomingAll.set(s.id, []);
    outgoingAll.set(s.id, []);
    forwardIn.set(s.id, []);
    forwardOut.set(s.id, []);
    loopIn.set(s.id, []);
  }
  for (const e of edges) {
    if (!stepMap.has(e.from) || !stepMap.has(e.to)) continue;
    incomingAll.get(e.to)!.push(e);
    outgoingAll.get(e.from)!.push(e);
    if (loopEdgeIds.has(e.id)) {
      loopIn.get(e.to)!.push(e);
    } else {
      forwardIn.get(e.to)!.push(e);
      forwardOut.get(e.from)!.push(e);
    }
  }

  // Determine active execution scope + cached ancestors for `onlyStepId` or `fromStepId`.
  const scope = new Set<string>();
  const reusableUpstream = new Set<string>();
  if (onlyStepId && stepMap.has(onlyStepId)) {
    scope.add(onlyStepId);
    for (const anc of ancestorsOf(onlyStepId, incomingAll)) {
      scope.add(anc);
      reusableUpstream.add(anc);
    }
  } else if (fromStepId && stepMap.has(fromStepId)) {
    const downstream = reachableFrom(fromStepId, outgoingAll);
    for (const id of downstream) scope.add(id);
    // Include upstream predecessors needed by downstream nodes and mark them cache-eligible.
    for (const id of [...downstream]) {
      for (const anc of ancestorsOf(id, forwardIn)) {
        if (!downstream.has(anc)) {
          scope.add(anc);
          reusableUpstream.add(anc);
        }
      }
    }
  } else {
    for (const s of steps) scope.add(s.id);
  }

  let seq = 0;
  const entries = new Map<string, StepRuntimeEntry>();
  for (const s of steps) {
    entries.set(s.id, {
      state: { status: scope.has(s.id) ? 'pending' : 'skipped', required: s.required },
      seq: 0,
      iterations: 0,
    });
  }

  const buildCheckpointSnapshot = (suspendedAtStepId?: string): FlowDagCheckpoint => {
    const stepResults: Record<string, FlowStepExecutionState> = {};
    const stepMeta: Record<string, FlowDagCheckpointStepMeta> = {};
    for (const [stepId, entry] of entries.entries()) {
      stepResults[stepId] = entry.state;
      stepMeta[stepId] = { seq: entry.seq, iterations: entry.iterations };
    }
    const nowMs = Date.now();
    const accumulatedUsage = usageAccumulator.getRunUsage();
    return {
      version: 1,
      runId: execution.run.id,
      flowId,
      definitionVersion,
      inputDigest,
      seq,
      stepResults,
      values: buildCheckpointValues(flowInput, entries),
      stepMeta,
      ...(accumulatedUsage ? { accumulatedUsage } : {}),
      ...(suspendedAtStepId ? { suspendedAtStepId } : {}),
      updatedAt: nowMs,
      savedAt: nowMs,
    };
  };

  const persistCheckpoint = (suspendedAtStepId?: string) => {
    checkpointHooks.saveCheckpoint?.(buildCheckpointSnapshot(suspendedAtStepId));
  };

  // Topological sort of forward edges inside scope to evaluate cache reuse cleanly.
  const inDeg = new Map<string, number>();
  for (const id of scope) {
    inDeg.set(id, (forwardIn.get(id) ?? []).filter((e) => scope.has(e.from)).length);
  }
  const topoOrder: string[] = [];
  const readyQueue = [...scope].filter((id) => (inDeg.get(id) ?? 0) === 0);
  while (readyQueue.length > 0) {
    const id = readyQueue.shift()!;
    topoOrder.push(id);
    for (const edge of forwardOut.get(id) ?? []) {
      if (!scope.has(edge.to)) continue;
      const rem = (inDeg.get(edge.to) ?? 1) - 1;
      inDeg.set(edge.to, rem);
      if (rem === 0) readyQueue.push(edge.to);
    }
  }
  for (const id of scope) {
    if (!topoOrder.includes(id)) topoOrder.push(id);
  }

  // Resolve resume checkpoint when explicitly supplied OR when retrying an incomplete/failed/interrupted run.
  let activeInitialCheckpoint = checkpointHooks.initialCheckpoint;
  if (!activeInitialCheckpoint && !fromStepId && !onlyStepId) {
    const origin = execution.run.request.origin;
    const sourceRunId =
      typeof meta.resumeFromRunId === 'string'
        ? meta.resumeFromRunId
        : typeof origin?.resumeFromRunId === 'string'
          ? origin.resumeFromRunId
          : typeof origin?.rerunOf === 'string'
            ? origin.rerunOf
            : undefined;
    if (sourceRunId && sourceRunId !== execution.run.id) {
      const prevRun = store.get<Run>(STORE_TABLES.runs, sourceRunId);
      if (prevRun && prevRun.status !== 'succeeded') {
        activeInitialCheckpoint = extractResumableCheckpointFromRun(prevRun, flowId);
      }
    }
  }

  const isHydratedUpstreamResolved = (status: FlowStepExecutionState['status'] | undefined): boolean =>
    isStepDone(status) || status === 'skipped';

  let resumedFromCheckpoint = false;
  if (
    activeInitialCheckpoint &&
    !onlyStepId &&
    activeInitialCheckpoint.flowId === flowId &&
    activeInitialCheckpoint.definitionVersion === definitionVersion &&
    activeInitialCheckpoint.inputDigest === inputDigest
  ) {
    const truncatedStepIds = new Set<string>(activeInitialCheckpoint.truncatedStepIds ?? []);
    for (const id of topoOrder) {
      if (fromStepId && !reusableUpstream.has(id)) continue;
      const step = stepMap.get(id)!;
      const fwdEdges = (forwardIn.get(id) ?? []).filter((e) => scope.has(e.from));
      const allForwardUpstreamsResolved = fwdEdges.every((e) =>
        isHydratedUpstreamResolved(entries.get(e.from)?.state.status),
      );
      const hasActiveForwardIncoming =
        fwdEdges.length === 0 || fwdEdges.some((e) => isEdgeActive(e, entries.get(e.from)?.state));
      // Deterministically hydrate unreached/skipped branches whose incoming edges from
      // already-hydrated ancestors are all inactive so downstream join nodes can hydrate cleanly.
      if (fwdEdges.length > 0 && allForwardUpstreamsResolved && !hasActiveForwardIncoming) {
        seq += 1;
        entries.set(id, {
          ...entries.get(id)!,
          state: { status: 'skipped', required: step.required },
          seq,
        });
        continue;
      }
      // Fail closed on steps whose persisted checkpoint payload was truncated and not recovered from live stepResults.
      if (truncatedStepIds.has(id)) continue;
      const prior = activeInitialCheckpoint.stepResults[id];
      if (!prior || (prior.status !== 'succeeded' && prior.status !== 'cached')) continue;
      if (!allForwardUpstreamsResolved || !hasActiveForwardIncoming) continue;
      const expectedFp = computeStepFingerprint(step, fwdEdges, entries, flowInput, flowContext);
      if (!prior.fingerprint || prior.fingerprint !== expectedFp) continue;
      seq += 1;
      resumedFromCheckpoint = true;
      const { usage: _priorUsage, modelCalls: _priorCalls, childRunId: _priorChildRunId, ...priorRest } = prior;
      const priorIterations = activeInitialCheckpoint.stepMeta?.[id]?.iterations ?? prior.iteration ?? 1;
      entries.set(id, {
        state: {
          ...priorRest,
          status: 'cached',
          cached: true,
          fingerprint: expectedFp,
        },
        seq,
        iterations: Math.max(1, priorIterations),
      });
    }
  }

  // Hydrate reusable upstream ancestors for `fromStepId` / `onlyStepId` from prior runs & durable checkpoints.
  // Strict mode (`fromStepId`) requires matching definitionVersion, inputDigest, status === 'succeeded', and fingerprint.
  // Solo debugging (`onlyStepId`) reuses prior succeeded ancestor outputs even when stale and surfaces `staleAncestors`.
  const priorCandidates =
    reusableUpstream.size > 0
      ? loadPriorStepCandidates({ store, flowId, currentRunId: execution.run.id, definitionVersion, inputDigest })
      : { strict: {}, anyVersion: {} };

  const staleAncestors: string[] = [];
  const staleAncestorSet = new Set<string>();
  for (const id of topoOrder) {
    if (!reusableUpstream.has(id)) continue;
    const currentStatus = entries.get(id)?.state.status;
    if (currentStatus === 'cached' || currentStatus === 'skipped') continue;
    const step = stepMap.get(id)!;
    const fwdEdges = (forwardIn.get(id) ?? []).filter((e) => scope.has(e.from));
    const allForwardUpstreamsResolved = fwdEdges.every((e) =>
      isHydratedUpstreamResolved(entries.get(e.from)?.state.status),
    );
    const hasActiveForwardIncoming =
      fwdEdges.length === 0 || fwdEdges.some((e) => isEdgeActive(e, entries.get(e.from)?.state));
    // Deterministically mark currently-inactive branches as skipped before consulting historical
    // candidates (for `fromStepId`), matching checkpoint hydration so an older run that took the
    // opposite branch never blocks downstream join-node hydration.
    if (!onlyStepId && fwdEdges.length > 0 && allForwardUpstreamsResolved && !hasActiveForwardIncoming) {
      seq += 1;
      entries.set(id, {
        ...entries.get(id)!,
        state: { status: 'skipped', required: step.required },
        seq,
      });
      continue;
    }
    const candidate = onlyStepId
      ? (priorCandidates.strict[id] ?? priorCandidates.anyVersion[id])
      : priorCandidates.strict[id];
    if (!candidate) {
      if (fwdEdges.length > 0 && allForwardUpstreamsResolved && !hasActiveForwardIncoming) {
        seq += 1;
        entries.set(id, {
          ...entries.get(id)!,
          state: { status: 'skipped', required: step.required },
          seq,
        });
      }
      continue;
    }
    const prior = candidate.state;
    const versionMatches =
      definitionVersion === 0
        ? (candidate.definitionVersion ?? 0) === 0
        : candidate.definitionVersion === definitionVersion;
    const inputMatches = candidate.inputDigest === inputDigest;
    const allForwardUpstreamsCached = allForwardUpstreamsResolved && hasActiveForwardIncoming;
    const hasStaleUpstream = fwdEdges.some((e) => staleAncestorSet.has(e.from));
    const expectedFp = computeStepFingerprint(step, fwdEdges, entries, flowInput, flowContext);
    const fingerprintMatches =
      versionMatches &&
      inputMatches &&
      allForwardUpstreamsCached &&
      !hasStaleUpstream &&
      Boolean(prior.fingerprint) &&
      prior.fingerprint === expectedFp;
    if (onlyStepId || fingerprintMatches) {
      if (onlyStepId && !fingerprintMatches) {
        staleAncestors.push(id);
        staleAncestorSet.add(id);
      }
      seq += 1;
      // Strip prior billing telemetry so cached upstream steps are never double-counted.
      // Preserve the prior fingerprint on stale solo-run ancestors so future runs never mistake them for fresh outputs.
      const { usage: _priorUsage, modelCalls: _priorCalls, childRunId: _priorChildRunId, ...priorRest } = prior;
      entries.set(id, {
        state: {
          ...priorRest,
          status: 'cached',
          cached: true,
          fingerprint: fingerprintMatches ? expectedFp : prior.fingerprint,
        },
        seq,
        iterations: Math.max(1, candidate.iterations ?? 1),
      });
    }
  }

  if (staleAncestors.length > 0) {
    execution.prepared.metadata = {
      ...execution.prepared.metadata,
      staleAncestors,
    };
  }

  persistLiveStepResults(store, runs, execution, entries);
  if (resumedFromCheckpoint) {
    persistCheckpoint();
  }

  const preservedStepBilling = (entry: StepRuntimeEntry) => {
    const usage = entry.state.usage ?? entry.priorUsage;
    const modelCalls = entry.state.modelCalls ?? entry.priorModelCalls;
    return {
      ...(usage ? { usage } : {}),
      ...(modelCalls && modelCalls > 0 ? { modelCalls } : {}),
    };
  };

  const reconcileCancelledNodes = () => {
    const nowMs = Date.now();
    for (const [id, entry] of entries.entries()) {
      if (entry.state.status === 'pending') {
        seq += 1;
        entries.set(id, {
          ...entry,
          state: {
            status: 'skipped',
            required: entry.state.required,
            ...preservedStepBilling(entry),
          },
          seq,
        });
      } else if (entry.state.status === 'running' || entry.state.status === 'waiting_approval') {
        seq += 1;
        entries.set(id, {
          ...entry,
          state: {
            ...entry.state,
            ...preservedStepBilling(entry),
            status: 'cancelled',
            error: undefined,
            endedAt: nowMs,
            ...(entry.state.startedAt !== undefined ? { durationMs: Math.max(0, nowMs - entry.state.startedAt) } : {}),
          },
          seq,
        });
      }
    }
    persistLiveStepResults(store, runs, execution, entries);
    persistCheckpoint();
  };

  // Main DAG Walker Loop
  let fatalRequiredFailure: { stepId: string; error: string } | undefined;

  for (let tick = 0; tick < maxDagTicks; tick++) {
    if (execution.signal.aborted) {
      reconcileCancelledNodes();
      break;
    }

    if (isScheduledOrWebhookFlowRun(execution.run)) {
      const latestFlow = store.get<Flow>(STORE_TABLES.flows, flowId);
      if (latestFlow?.paused === true) {
        reconcileCancelledNodes();
        throw new HostError('FLOW_PAUSED', { flowId });
      }
    }

    // 1. Detect loop back-edge re-triggers: if a loop source completed AFTER its target's last seq,
    //    and its edge is active, reset target and its forward-reachable loop body for another iteration!
    for (const id of topoOrder) {
      if (onlyStepId && id !== onlyStepId) continue;
      const step = stepMap.get(id)!;
      const targetEntry = entries.get(id)!;
      if (targetEntry.state.status === 'pending' || targetEntry.state.status === 'running') continue;
      const maxIter = Math.min(
        Math.max(1, step.maxIterations ?? FLOW_DEFAULT_LOOP_ITERATIONS),
        FLOW_MAX_LOOP_ITERATIONS,
      );
      if (targetEntry.iterations >= maxIter) continue;

      const backEdges = (loopIn.get(id) ?? []).filter((e) => scope.has(e.from));
      const triggeredBy = backEdges.find((edge) => {
        const src = entries.get(edge.from);
        return src && isEdgeActive(edge, src.state) && src.seq > targetEntry.seq;
      });
      if (!triggeredBy) continue;

      // Reset target + any forward-reachable nodes in the loop body (ancestors of triggeredBy.from) to pending.
      const bodyReach = reachableFrom(id, forwardOut);
      const backAncestors = ancestorsOf(triggeredBy.from, forwardIn);
      backAncestors.add(triggeredBy.from);
      for (const nodeId of bodyReach) {
        if (!scope.has(nodeId)) continue;
        if (nodeId === id || backAncestors.has(nodeId)) {
          const prev = entries.get(nodeId)!;
          const priorUsage = prev.state.usage ?? prev.priorUsage;
          const priorModelCalls = prev.state.modelCalls ?? prev.priorModelCalls;
          entries.set(nodeId, {
            seq: prev.seq,
            iterations: prev.iterations,
            state: {
              status: 'pending',
              required: prev.state.required,
            },
            ...(priorUsage ? { priorUsage } : {}),
            ...(priorModelCalls && priorModelCalls > 0 ? { priorModelCalls } : {}),
          });
        }
      }
    }

    // 2. Collect all currently ready pending steps in scope.
    const toRun: FlowGraphStep[] = [];
    let skippedAny = false;

    for (const id of topoOrder) {
      const entry = entries.get(id)!;
      if (entry.state.status !== 'pending') continue;
      if (onlyStepId && id !== onlyStepId) {
        seq += 1;
        entries.set(id, { ...entry, state: { ...entry.state, status: 'skipped' }, seq });
        skippedAny = true;
        continue;
      }

      const fwdEdges = (forwardIn.get(id) ?? []).filter((e) => scope.has(e.from));
      const waitingOnUpstream = fwdEdges.some((e) => {
        const srcStatus = entries.get(e.from)?.state.status;
        return srcStatus === 'pending' || srcStatus === 'running' || srcStatus === 'waiting_approval';
      });
      if (waitingOnUpstream) continue;

      const hasAnyActiveIncoming = fwdEdges.some((e) => isEdgeActive(e, entries.get(e.from)?.state));
      if (fwdEdges.length > 0 && !hasAnyActiveIncoming) {
        seq += 1;
        entries.set(id, {
          ...entry,
          state: {
            status: 'skipped',
            required: entry.state.required,
            ...preservedStepBilling(entry),
          },
          seq,
        });
        skippedAny = true;
        continue;
      }

      toRun.push(stepMap.get(id)!);
    }

    if (toRun.length === 0) {
      if (skippedAny) {
        persistLiveStepResults(store, runs, execution, entries);
        continue;
      }
      break;
    }

    // 3. Mark batch as running and flush live state so the visual canvas shows parallel activity.
    const batchStart = Date.now();
    for (const step of toRun) {
      const prev = entries.get(step.id)!;
      entries.set(step.id, {
        ...prev,
        state: {
          ...prev.state,
          status: 'running',
          iteration: prev.iterations + 1,
          startedAt: batchStart,
        },
      });
      execution.recordStep?.({
        id: `dag:${step.id}:${prev.iterations + 1}`,
        kind: step.kind === 'object_call' || step.kind === 'flow_call' ? 'child_run' : 'tool',
        name: step.title || step.id,
        label: step.title || step.instruction.slice(0, 60),
        status: 'running',
        startedAt: batchStart,
      });
    }
    persistLiveStepResults(store, runs, execution, entries);

    // 4. Execute all ready steps concurrently (true parallel fan-out!).
    // During parallel waves (`toRun.length > 1`) or `silentWhenNoUpdate` runs, buffer per-step
    // deltas and flush them on completion so concurrent steps never interleave text and bare
    // `[[no-update]]` steps never leak headers/markers into live deltas before suppression.
    const isParallelWave = toRun.length > 1;
    const silentWhenNoUpdateWave = meta.silentWhenNoUpdate === true;
    const shouldBufferWaveDeltas = isParallelWave || silentWhenNoUpdateWave;
    const bufferedWaveEvents = new Map<string, import('./flow-dag-step-executor').FlowDagStepStreamEvent[]>();
    const outcomes = await Promise.all(
      toRun.map(async (step) => {
        const prev = entries.get(step.id)!;
        const iteration = prev.iterations + 1;
        const startedAt = Date.now();
        let iterUsage: RunUsage | undefined;
        let iterModelCalls = 0;
        const recordDirectUsage = (callUsage: RunUsage | undefined) => {
          iterModelCalls += 1;
          iterUsage = mergeRunUsage(iterUsage, callUsage);
          usageAccumulator.recordDirectModelCall(callUsage);
        };
        const stepStreamHooks: FlowDagStreamHooks | undefined =
          shouldBufferWaveDeltas && streamHooks?.onStepDelta
            ? {
                onStepDelta(event) {
                  let list = bufferedWaveEvents.get(step.id);
                  if (!list) {
                    list = [];
                    bufferedWaveEvents.set(step.id, list);
                  }
                  list.push(event);
                },
                hasStreamedToExecution: streamHooks.hasStreamedToExecution,
              }
            : streamHooks;
        try {
          const rawOutcome = await executeStepNode({
            store,
            step,
            iteration,
            incomingEdges: (incomingAll.get(step.id) ?? []).filter((e) => scope.has(e.from)),
            incomingAll,
            outgoingEdges: outgoingAll.get(step.id) ?? [],
            loopEdgeIds,
            entries,
            flowInput,
            flowAttachments,
            onlyStepId,
            execution,
            executeModelStep,
            streamHooks: stepStreamHooks,
            onDirectModelUsage: recordDirectUsage,
            onWaitingApproval: () => {
              const cur = entries.get(step.id)!;
              entries.set(step.id, {
                ...cur,
                state: { ...cur.state, status: 'waiting_approval' },
              });
              persistLiveStepResults(store, runs, execution, entries);
              persistCheckpoint(step.id);
            },
          });
          const outcome: StepExecutionOutcome =
            rawOutcome.status === 'failed' && execution.signal.aborted
              ? {
                  status: 'cancelled',
                  ...(rawOutcome.childRunId ? { childRunId: rawOutcome.childRunId } : {}),
                }
              : rawOutcome;
          const pausedError =
            outcome.status === 'failed' && outcome.error === 'FLOW_PAUSED'
              ? new HostError('FLOW_PAUSED', { flowId })
              : undefined;
          return {
            step,
            iteration,
            startedAt,
            endedAt: Date.now(),
            outcome,
            iterUsage,
            iterModelCalls,
            pausedError,
          };
        } catch (err) {
          const childRunId =
            step.kind === 'object_call' || step.kind === 'flow_call'
              ? findLatestChildRunId(store, execution.run.id, step.id)
              : undefined;
          if (err instanceof HostError && err.code === 'FLOW_PAUSED') {
            return {
              step,
              iteration,
              startedAt,
              endedAt: Date.now(),
              outcome: {
                status: 'cancelled' as const,
                ...(childRunId ? { childRunId } : {}),
              },
              iterUsage,
              iterModelCalls,
              pausedError: err,
            };
          }
          if (isCancellationError(err, execution.signal)) {
            return {
              step,
              iteration,
              startedAt,
              endedAt: Date.now(),
              outcome: {
                status: 'cancelled' as const,
                ...(childRunId ? { childRunId } : {}),
              },
              iterUsage,
              iterModelCalls,
              pausedError: undefined,
            };
          }
          const code = err instanceof HostError ? err.code : 'FLOW_STEP_FAILED';
          return {
            step,
            iteration,
            startedAt,
            endedAt: Date.now(),
            outcome: {
              status: 'failed' as const,
              error: code,
              ...(childRunId ? { childRunId } : {}),
            },
            iterUsage,
            iterModelCalls,
            pausedError: undefined,
          };
        }
      }),
    );

    const pausedOutcome = outcomes.find((item) => item.pausedError !== undefined);
    if (pausedOutcome?.pausedError) {
      for (const { step, iteration, startedAt, endedAt, outcome, iterUsage, iterModelCalls, pausedError } of outcomes) {
        seq += 1;
        const prev = entries.get(step.id);
        const cumulativeUsage = mergeRunUsage(prev?.state.usage ?? prev?.priorUsage, iterUsage);
        const cumulativeModelCalls = (prev?.state.modelCalls ?? prev?.priorModelCalls ?? 0) + iterModelCalls;
        const usageSummary = toStepUsageSummary(cumulativeUsage);
        const stepRecordKind = step.kind === 'object_call' || step.kind === 'flow_call' ? 'child_run' : 'tool';
        if (pausedError) {
          entries.set(step.id, {
            state: {
              status: 'cancelled',
              required: step.required,
              iteration,
              startedAt,
              endedAt,
              durationMs: Math.max(0, endedAt - startedAt),
              ...(usageSummary ? { usage: usageSummary } : {}),
              ...(cumulativeModelCalls > 0 ? { modelCalls: cumulativeModelCalls } : {}),
              ...(outcome.childRunId ? { childRunId: outcome.childRunId } : {}),
            },
            seq,
            iterations: iteration,
          });
          execution.recordStep?.({
            id: `dag:${step.id}:${iteration}`,
            kind: stepRecordKind,
            name: step.title || step.id,
            label: step.title || step.instruction.slice(0, 60),
            status: 'failed',
            summary: 'Paused',
            error: 'FLOW_PAUSED',
            startedAt,
            endedAt,
          });
        } else {
          const fp = computeStepFingerprint(
            step,
            (forwardIn.get(step.id) ?? []).filter((e) => scope.has(e.from)),
            entries,
            flowInput,
            flowContext,
          );
          entries.set(step.id, {
            state: {
              status: outcome.status,
              required: step.required,
              ...(outcome.output !== undefined ? { output: outcome.output.slice(0, MAX_STEP_OUTPUT_CHARS) } : {}),
              ...(outcome.typedAnswer ? { typedAnswer: outcome.typedAnswer } : {}),
              ...(outcome.branch ? { branch: outcome.branch } : {}),
              ...(outcome.status !== 'cancelled' && outcome.error ? { error: outcome.error } : {}),
              iteration,
              fingerprint: fp,
              startedAt,
              endedAt,
              durationMs: Math.max(0, endedAt - startedAt),
              ...(usageSummary ? { usage: usageSummary } : {}),
              ...(cumulativeModelCalls > 0 ? { modelCalls: cumulativeModelCalls } : {}),
              ...(outcome.childRunId ? { childRunId: outcome.childRunId } : {}),
            },
            seq,
            iterations: iteration,
          });
          execution.recordStep?.({
            id: `dag:${step.id}:${iteration}`,
            kind: stepRecordKind,
            name: step.title || step.id,
            label: step.title || step.instruction.slice(0, 60),
            status:
              outcome.status === 'succeeded' ? 'confirmed' : outcome.status === 'cancelled' ? 'confirmed' : 'failed',
            ...(outcome.status === 'cancelled' ? { summary: 'Cancelled' } : {}),
            ...(outcome.status !== 'cancelled' && outcome.error ? { error: outcome.error } : {}),
            startedAt,
            endedAt,
          });
        }
      }
      reconcileCancelledNodes();
      throw pausedOutcome.pausedError;
    }

    // 5. Commit outcomes for this batch and flush buffered deltas in step order.
    for (const { step, iteration, startedAt, endedAt, outcome, iterUsage, iterModelCalls } of outcomes) {
      const suppressNoUpdateStep = silentWhenNoUpdateWave && isBareNoUpdateText(outcome.output);
      if (
        shouldBufferWaveDeltas &&
        streamHooks?.onStepDelta &&
        outcome.status === 'succeeded' &&
        !suppressNoUpdateStep
      ) {
        const events = bufferedWaveEvents.get(step.id);
        if (events) {
          for (const ev of events) streamHooks.onStepDelta(ev);
        }
      }
      seq += 1;
      const prev = entries.get(step.id);
      const fp = computeStepFingerprint(
        step,
        (forwardIn.get(step.id) ?? []).filter((e) => scope.has(e.from)),
        entries,
        flowInput,
        flowContext,
      );
      const cumulativeUsage = mergeRunUsage(prev?.state.usage ?? prev?.priorUsage, iterUsage);
      const cumulativeModelCalls = (prev?.state.modelCalls ?? prev?.priorModelCalls ?? 0) + iterModelCalls;
      const usageSummary = toStepUsageSummary(cumulativeUsage);
      const nextState: FlowStepExecutionState = {
        status: outcome.status,
        required: step.required,
        ...(outcome.output !== undefined ? { output: outcome.output.slice(0, MAX_STEP_OUTPUT_CHARS) } : {}),
        ...(outcome.typedAnswer ? { typedAnswer: outcome.typedAnswer } : {}),
        ...(outcome.branch ? { branch: outcome.branch } : {}),
        ...(outcome.status !== 'cancelled' && outcome.error ? { error: outcome.error } : {}),
        iteration,
        fingerprint: fp,
        startedAt,
        endedAt,
        durationMs: Math.max(0, endedAt - startedAt),
        ...(usageSummary ? { usage: usageSummary } : {}),
        ...(cumulativeModelCalls > 0 ? { modelCalls: cumulativeModelCalls } : {}),
        ...(outcome.childRunId ? { childRunId: outcome.childRunId } : {}),
      };
      entries.set(step.id, { state: nextState, seq, iterations: iteration });

      if (outcome.status === 'cancelled') {
        execution.recordStep?.({
          id: `dag:${step.id}:${iteration}`,
          kind: step.kind === 'object_call' || step.kind === 'flow_call' ? 'child_run' : 'tool',
          name: step.title || step.id,
          label: step.title || step.instruction.slice(0, 60),
          status: 'confirmed',
          summary: 'Cancelled',
          startedAt,
          endedAt,
        });
      } else {
        execution.recordStep?.({
          id: `dag:${step.id}:${iteration}`,
          kind: step.kind === 'object_call' || step.kind === 'flow_call' ? 'child_run' : 'tool',
          name: step.title || step.id,
          label: step.title || step.instruction.slice(0, 60),
          status: outcome.status === 'succeeded' ? 'confirmed' : 'failed',
          startedAt,
          endedAt,
          ...(outcome.error ? { error: outcome.error } : {}),
        });
      }

      if (outcome.status === 'failed' && step.required) {
        fatalRequiredFailure = { stepId: step.id, error: outcome.error ?? 'FLOW_STEP_FAILED' };
      }
    }

    persistLiveStepResults(store, runs, execution, entries);
    persistCheckpoint();
    if (execution.signal.aborted) {
      reconcileCancelledNodes();
      break;
    }
    if (fatalRequiredFailure) {
      for (const [id, entry] of entries.entries()) {
        if (entry.state.status === 'pending') {
          seq += 1;
          entries.set(id, {
            ...entry,
            state: {
              status: 'skipped',
              required: entry.state.required,
              ...preservedStepBilling(entry),
            },
            seq,
          });
        }
      }
      persistLiveStepResults(store, runs, execution, entries);
      persistCheckpoint();
      break;
    }
    // Stop advancing downstream DAG waves once a step records a legitimate business early-exit
    // via `flow_report_no_update`, marking remaining pending steps as skipped cleanly.
    if (execution.prepared.metadata?.earlyExitRecorded === true) {
      const earlyReason =
        typeof execution.prepared.metadata.earlyExitReason === 'string'
          ? execution.prepared.metadata.earlyExitReason
          : undefined;
      for (const [id, entry] of entries.entries()) {
        if (entry.state.status === 'pending') {
          seq += 1;
          entries.set(id, {
            ...entry,
            state: {
              status: 'skipped',
              required: entry.state.required,
              ...preservedStepBilling(entry),
              ...(earlyReason ? { error: earlyReason } : {}),
            },
            seq,
          });
        }
      }
      persistLiveStepResults(store, runs, execution, entries);
      persistCheckpoint();
      break;
    }
  }

  const earlyExitRecorded = execution.prepared.metadata?.earlyExitRecorded === true;
  const stalledPendingIds = [...entries.entries()]
    .filter(([, entry]) => entry.state.status === 'pending')
    .map(([id]) => id);
  if (!execution.signal.aborted && !fatalRequiredFailure && !earlyExitRecorded && stalledPendingIds.length > 0) {
    for (const id of stalledPendingIds) {
      const entry = entries.get(id)!;
      seq += 1;
      entries.set(id, {
        ...entry,
        state: {
          status: 'skipped',
          required: entry.state.required,
          ...preservedStepBilling(entry),
        },
        seq,
      });
    }
    persistLiveStepResults(store, runs, execution, entries);
    persistCheckpoint();
    throw new HostError('FLOW_DAG_STALLED', {
      flowId,
      pendingStepIds: stalledPendingIds,
      maxTicks: maxDagTicks,
    });
  }

  // Synthesize final run output from leaf/final executed steps with bare [[no-update]] normalization.
  const silentWhenNoUpdate = meta.silentWhenNoUpdate === true;
  const isBareNoUpdateOutput = (output: string | undefined): boolean =>
    silentWhenNoUpdate && isBareNoUpdateText(output);

  const executedEntries = [...entries.entries()]
    .filter(
      ([id, e]) =>
        (!onlyStepId || id === onlyStepId) &&
        e.state.status === 'succeeded' &&
        (e.state.output ?? '').trim().length > 0,
    )
    .sort((a, b) => a[1].seq - b[1].seq);

  const isActiveLeaf = (id: string): boolean => {
    const fwd = (forwardOut.get(id) ?? []).filter((e) => scope.has(e.to));
    return (
      fwd.length === 0 ||
      fwd.every((e) => {
        const targetStatus = entries.get(e.to)?.state.status;
        return (
          !targetStatus || targetStatus === 'skipped' || targetStatus === 'pending' || targetStatus === 'cancelled'
        );
      })
    );
  };

  const leafPool =
    resumedFromCheckpoint && !fatalRequiredFailure && !execution.signal.aborted
      ? [...entries.entries()]
          .filter(
            ([id, e]) =>
              (!onlyStepId || id === onlyStepId) &&
              isStepDone(e.state.status) &&
              (e.state.output ?? '').trim().length > 0,
          )
          .sort((a, b) => a[1].seq - b[1].seq)
      : executedEntries;

  const leafExecuted = leafPool.filter(([id]) => isActiveLeaf(id));
  const rawFinalNodes = leafExecuted.length > 0 ? leafExecuted : executedEntries.slice(-1);

  const allLeavesNoUpdate =
    silentWhenNoUpdate &&
    rawFinalNodes.length > 0 &&
    rawFinalNodes.every(([, e]) => isBareNoUpdateOutput(e.state.output));

  const finalNodes = allLeavesNoUpdate
    ? rawFinalNodes
    : silentWhenNoUpdate
      ? rawFinalNodes.filter(([, e]) => !isBareNoUpdateOutput(e.state.output))
      : rawFinalNodes;

  const finalText = allLeavesNoUpdate
    ? NO_UPDATE_MARKER
    : finalNodes.length === 0
      ? ''
      : finalNodes.length === 1
        ? (finalNodes[0]![1].state.output ?? '')
        : finalNodes.map(([id, e]) => `### ${stepMap.get(id)?.title || id}\n\n${e.state.output ?? ''}`).join('\n\n');

  const hasStreamedAny = streamHooks?.hasStreamedToExecution?.() === true;
  if (finalText) {
    if (!hasStreamedAny) {
      execution.delta(finalText);
    } else if (!allLeavesNoUpdate) {
      const unstreamedFinalNodes = finalNodes.filter(([id]) => streamHooks?.hasStreamedToExecution?.(id) !== true);
      if (unstreamedFinalNodes.length > 0) {
        const trailing = unstreamedFinalNodes
          .map(([id, e]) => `### ${stepMap.get(id)?.title || id}\n\n${e.state.output ?? ''}`)
          .join('\n\n');
        if (trailing) execution.delta(`\n\n${trailing}`);
      }
    }
  }

  const runUsage = usageAccumulator.getRunUsage();
  const baseData: Data = {
    ...(runUsage ? { usage: runUsage } : {}),
    ...(staleAncestors.length > 0 ? { staleAncestors } : {}),
  };

  if (execution.signal.aborted) {
    execution.prepared.metadata = {
      ...execution.prepared.metadata,
      stepOutcome: undefined,
    };
    persistLiveStepResults(store, runs, execution, entries);
    persistCheckpoint();
    return {
      text: finalText,
      ...(Object.keys(baseData).length > 0 ? { data: baseData } : {}),
    };
  }

  const anyOptionalFailed = [...entries.values()].find((e) => !e.state.required && e.state.status === 'failed');
  const stepOutcome = fatalRequiredFailure
    ? { status: 'failed', error: fatalRequiredFailure.error }
    : earlyExitRecorded
      ? {
          status: 'succeeded',
          earlyExit: true,
          ...(anyOptionalFailed ? { optionalStepError: anyOptionalFailed.state.error ?? 'FLOW_STEP_FAILED' } : {}),
        }
      : anyOptionalFailed
        ? { status: 'partial', error: anyOptionalFailed.state.error ?? 'FLOW_STEP_FAILED' }
        : undefined;

  const dagNoUpdate = allLeavesNoUpdate && !fatalRequiredFailure && !anyOptionalFailed;
  execution.prepared.metadata = {
    ...execution.prepared.metadata,
    stepOutcome,
    ...(dagNoUpdate ? { dagNoUpdate: true } : {}),
  };
  persistLiveStepResults(store, runs, execution, entries);
  if (stepOutcome?.status === 'failed' || stepOutcome?.status === 'partial') {
    persistCheckpoint();
  } else {
    checkpointHooks.clearCheckpoint?.(execution.run.id);
  }

  const resultData: Data = {
    ...baseData,
    ...(earlyExitRecorded && !fatalRequiredFailure ? { earlyExit: true } : {}),
    ...(dagNoUpdate ? { noUpdate: true } : {}),
  };

  return {
    text: finalText,
    ...(Object.keys(resultData).length > 0 ? { data: resultData } : {}),
    ...(stepOutcome?.status === 'failed' ? { status: 'failed', error: stepOutcome.error } : { status: 'succeeded' }),
  };
}
