import {
  makeEdgeId,
  resolveFlowGraph,
  type FlowBranch,
  type FlowEdge,
  type FlowPoint,
  type FlowViewport,
} from '../../../../shared/flow-graph';
import { invoke, refreshHostViews } from '../../../app/host';
import type { Flow, FlowStep } from '../live-types';

interface QueuedGraphState {
  flowId: string;
  version: number;
  steps: FlowStep[];
  edges: FlowEdge[];
  layout?: Flow['layout'];
}

export interface FlowGraphControllerOptions {
  getFlow: () => Flow;
  getSurface: () => 'canvas' | 'runs';
  onError: (error: unknown) => void;
  onClearSelectedStep: () => void;
}

export function createFlowGraphController(options: FlowGraphControllerOptions) {
  let commitChain: Promise<void> = Promise.resolve();
  let failedFlow: string | undefined;
  let queuedGraphState: QueuedGraphState | undefined;
  let canvasDeleteStep: ((stepId: string) => void) | undefined;

  function currentGraph(): { steps: FlowStep[]; edges: FlowEdge[] } {
    const flow = options.getFlow();
    if (queuedGraphState && queuedGraphState.flowId === flow.id && queuedGraphState.version >= flow.version) {
      return { steps: queuedGraphState.steps, edges: queuedGraphState.edges };
    }
    const resolved = resolveFlowGraph(
      flow.steps.map((s) => ({ ...s, kind: s.kind ?? 'instruction' })),
      flow.edges,
    );
    return { steps: resolved.steps, edges: resolved.edges };
  }

  function commitGraph(next: { steps: FlowStep[]; edges: FlowEdge[]; layout?: { viewport: FlowViewport } }) {
    const flow = options.getFlow();
    if (flow.archived) return;
    const flowId = flow.id;
    const layout =
      next.layout ?? (queuedGraphState?.flowId === flowId ? queuedGraphState.layout : undefined) ?? flow.layout;
    const baseVersion =
      queuedGraphState && queuedGraphState.flowId === flowId
        ? Math.max(queuedGraphState.version, flow.version)
        : flow.version;
    queuedGraphState = { flowId, version: baseVersion, steps: next.steps, edges: next.edges, layout };

    commitChain = commitChain
      .catch(() => {})
      .then(async () => {
        options.onError(undefined);
        const latestFlow = options.getFlow();
        if (!latestFlow || latestFlow.id !== flowId) return;
        const expectedVersion =
          queuedGraphState && queuedGraphState.flowId === flowId
            ? Math.max(queuedGraphState.version, latestFlow.version)
            : latestFlow.version;
        try {
          const saved = await invoke<Flow>('flows.save', {
            id: flowId,
            expectedVersion,
            name: latestFlow.name,
            goal: latestFlow.goal,
            steps: next.steps,
            edges: next.edges,
            ...(layout ? { layout } : {}),
            executionMode: 'dag',
            inputFields: latestFlow.inputFields,
            output: latestFlow.output,
            completion: latestFlow.completion,
          });
          if (queuedGraphState && queuedGraphState.flowId === flowId) {
            queuedGraphState = { ...queuedGraphState, version: saved.version };
          }
          failedFlow = undefined;
          refreshHostViews();
        } catch (err) {
          failedFlow = flowId;
          if (queuedGraphState && queuedGraphState.flowId === flowId) {
            queuedGraphState = undefined;
          }
          options.onError(err);
        }
      });
  }

  function commitLayout(next: { positions: Record<string, FlowPoint>; layout: { viewport: FlowViewport } }) {
    const flow = options.getFlow();
    if (flow.archived) return;
    const flowId = flow.id;
    // Synchronously stage updated positions into queuedGraphState so an immediate
    // subsequent inspector edit never reverts the dragged node to stale coordinates.
    const base = currentGraph();
    const baseVersion =
      queuedGraphState && queuedGraphState.flowId === flowId
        ? Math.max(queuedGraphState.version, flow.version)
        : flow.version;
    queuedGraphState = {
      flowId,
      version: baseVersion,
      steps: base.steps.map((s) => (next.positions[s.id] ? { ...s, position: next.positions[s.id] } : s)),
      edges: base.edges,
      layout: next.layout,
    };

    commitChain = commitChain
      .catch(() => {})
      .then(async () => {
        options.onError(undefined);
        try {
          const saved = await invoke<Flow>('flows.saveLayout', {
            flowId,
            positions: next.positions,
            layout: next.layout,
          });
          if (queuedGraphState && queuedGraphState.flowId === flowId) {
            queuedGraphState = {
              ...queuedGraphState,
              version: Math.max(queuedGraphState.version, saved.version),
              steps: queuedGraphState.steps.map((s) =>
                next.positions[s.id] ? { ...s, position: next.positions[s.id] } : s,
              ),
              layout: next.layout,
            };
          }
          refreshHostViews();
        } catch (err) {
          if (queuedGraphState && queuedGraphState.flowId === flowId) {
            queuedGraphState = undefined;
          }
          options.onError(err);
        }
      });
  }

  function updateSelectedStep(stepId: string, patch: Partial<FlowStep>) {
    if (options.getFlow().archived) return;
    const graph = currentGraph();
    const nextSteps = graph.steps.map((s) => (s.id === stepId ? { ...s, ...patch } : s));
    commitGraph({ steps: nextSteps, edges: graph.edges });
  }

  function setStepConnection(fromStepId: string, targetStepId: string | undefined, branch?: FlowBranch) {
    if (options.getFlow().archived) return;
    const graph = currentGraph();
    const nextEdges = graph.edges.filter((e) => !(e.from === fromStepId && (e.branch ?? undefined) === branch));
    if (targetStepId && targetStepId !== fromStepId) {
      nextEdges.push({
        id: makeEdgeId(fromStepId, targetStepId, branch),
        from: fromStepId,
        to: targetStepId,
        ...(branch ? { branch } : {}),
      });
    }
    commitGraph({ steps: graph.steps, edges: nextEdges });
  }

  function deleteSelectedStep(stepId: string) {
    if (options.getFlow().archived) return;
    if (options.getSurface() === 'canvas' && canvasDeleteStep) {
      canvasDeleteStep(stepId);
      return;
    }
    const graph = currentGraph();
    if (graph.steps.length <= 1) return;
    options.onClearSelectedStep();
    const nextSteps = graph.steps.filter((s) => s.id !== stepId);
    const nextEdges = graph.edges.filter((e) => e.from !== stepId && e.to !== stepId);
    commitGraph({ steps: nextSteps, edges: nextEdges });
  }

  function registerCanvasDeleteStep(fn: ((stepId: string) => void) | undefined) {
    canvasDeleteStep = fn;
  }

  async function waitForSave(drafts: () => Record<string, string>) {
    const flowId = options.getFlow().id;
    let pending: Promise<void>;
    do {
      pending = commitChain;
      await pending;
    } while (pending !== commitChain);
    if (failedFlow === flowId || options.getFlow().id !== flowId || options.getFlow().archived) return false;
    const edits = drafts();
    return currentGraph().steps.every((step) => {
      const draft = edits[step.id];
      return typeof draft !== 'string' || (!!draft.trim() && draft.trim() === step.instruction.trim());
    });
  }

  return {
    waitForSave,
    commitGraph,
    commitLayout,
    updateSelectedStep,
    setStepConnection,
    deleteSelectedStep,
    registerCanvasDeleteStep,
  };
}
