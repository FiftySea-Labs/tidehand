/**
 * Pure fingerprint, graph reachability, and live step-result persistence helpers
 * shared by `flow-dag-runner.ts`.
 */

import type { FlowEdge, FlowGraphStep, FlowStepExecutionState } from '../../shared/flow-graph';
import type { Data, Execution, Run, Runs, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import type { RemoteAclStore } from '../remote/acl';
import { digest, terminal } from './common';
import { computeMapStepSourceDigest } from './flow-dag-map-sources';
import type { StepRuntimeEntry } from './flow-dag-types';

export interface FlowFingerprintContext {
  goal: string | null;
  workspacePath: string | null;
  store?: Store;
  run?: Run;
  aclStore?: RemoteAclStore;
  dataRoot?: string;
}

export function computeStepOutputDigest(state: FlowStepExecutionState | undefined): string | null {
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

export function computeStepFingerprint(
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
    step.mapSource ?? null,
    step.mapConcurrency ?? null,
    step.mapMaxItems ?? null,
    step.mapErrorPolicy ?? null,
    step.mapItemRetries ?? null,
    step.mapOutputKey ?? null,
    flowContext.store && flowContext.run
      ? computeMapStepSourceDigest({
          store: flowContext.store,
          run: flowContext.run,
          step,
          aclStore: flowContext.aclStore,
          dataRoot: flowContext.dataRoot,
        })
      : null,
    flowContext.goal,
    flowContext.workspacePath,
    upstreamDeps,
    flowInput,
  ]);
}

export function reachableFrom(startId: string, outgoing: ReadonlyMap<string, readonly FlowEdge[]>): Set<string> {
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

export function persistLiveStepResults(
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
