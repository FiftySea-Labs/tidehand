import type { DesktopTranslate } from '@tidehand/i18n/desktop';
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import {
  FLOW_NODE_WIDTH,
  computeAutoLayout,
  detectLoopEdges,
  makeEdgeId,
  parseFlowAnswerSpec,
  parseFlowCheck,
  resolveFlowGraph,
  syncConditionTargetsFromEdges,
  type FlowBranch,
  type FlowEdge,
  type FlowPoint,
  type FlowStepExecutionState,
  type FlowStepKindShared,
  type FlowViewport,
} from '../../../../shared/flow-graph';
import { usePreferences } from '../../../i18n/preferences';
import { Icon, type IconName } from '../../../ui/icons';
import type { Flow, FlowStep } from '../live-types';
import {
  buildEdgePath,
  clampZoom,
  computeFitViewport,
  inputPortPoint,
  outputPortPoint,
  screenToWorld,
} from './canvas-camera';
import './flow-canvas.css';

interface GraphSnapshot {
  steps: FlowStep[];
  edges: FlowEdge[];
}

function kindIcon(kind?: FlowStepKindShared): IconName {
  switch (kind) {
    case 'object_call':
      return 'chat';
    case 'tool':
      return 'plug';
    case 'condition':
      return 'compass';
    case 'approval':
      return 'shield';
    case 'flow_call':
      return 'layers';
    default:
      return 'sparkles';
  }
}

function statusLabel(
  status: FlowStepExecutionState['status'] | undefined,
  i18nT: DesktopTranslate,
): string | undefined {
  switch (status) {
    case 'running':
      return i18nT('domain.status.running');
    case 'waiting_approval':
      return i18nT('desktop.flows.approval');
    case 'succeeded':
      return i18nT('common.action.done');
    case 'cached':
      return i18nT('desktop.flows.cached');
    case 'failed':
      return i18nT('domain.status.failed');
    case 'skipped':
      return i18nT('desktop.flows.skipped');
    default:
      return undefined;
  }
}

function hasDualBranchPorts(kind?: FlowStepKindShared): boolean {
  return kind === 'condition' || kind === 'approval';
}

/**
 * Pure SolidJS 2.0 minimalist Visual Flow Canvas:
 * - Zero third-party graph dependencies
 * - Infinite pan/zoom stage with 20px neutral dot grid
 * - SVG Bezier edge layer (forward, Yes/No branch pills, dashed loop back-edges)
 * - HTML flat node cards with live run status, hover quick-run controls, and port drag-to-connect
 * - Local Undo/Redo (`Cmd/Ctrl+Z`, `Shift+Cmd/Ctrl+Z`) and floating pill toolbar
 */
export function FlowCanvas(props: {
  flow: Flow;
  selectedStepId?: string;
  stepResults?: Record<string, FlowStepExecutionState>;
  readOnly?: boolean;
  onSelectStep: (stepId: string | undefined) => void;
  onCommitGraph: (next: { steps: FlowStep[]; edges: FlowEdge[]; layout?: { viewport: FlowViewport } }) => void;
  onRunFromStep: (stepId: string) => void;
  onRunSoloStep: (stepId: string) => void;
  onTogglePaused: () => void;
  onExportFlow: () => void;
  onImportFlow: () => void;
}) {
  const { i18nT } = usePreferences();
  let hostRef: HTMLDivElement | undefined;

  const initialResolved = resolveFlowGraph(
    props.flow.steps.map((s) => ({ ...s, kind: s.kind ?? 'instruction' })),
    props.flow.edges,
  );
  const [steps, setSteps] = createSignal<FlowStep[]>(initialResolved.steps);
  const [edges, setEdges] = createSignal<FlowEdge[]>(initialResolved.edges);
  const [viewport, setViewport] = createSignal<FlowViewport>(props.flow.layout?.viewport ?? { x: 48, y: 48, scale: 1 });
  const [selectedEdgeId, setSelectedEdgeId] = createSignal<string | undefined>();
  const [addMenuOpen, setAddMenuOpen] = createSignal(false);
  const [isPanning, setIsPanning] = createSignal(false);

  // Local Undo / Redo stacks
  const [undoStack, setUndoStack] = createSignal<GraphSnapshot[]>([]);
  const [redoStack, setRedoStack] = createSignal<GraphSnapshot[]>([]);

  // Live drag states
  const [draggingNode, setDraggingNode] = createSignal<{
    stepId: string;
    startClient: FlowPoint;
    origPos: FlowPoint;
    moved: boolean;
  } | null>(null);
  const [draftWire, setDraftWire] = createSignal<{
    fromStepId: string;
    branch?: FlowBranch;
    fromPoint: FlowPoint;
    toPoint: FlowPoint;
  } | null>(null);

  // Sync external flow updates (e.g., from Inspector edits or BOT update_flow tool)
  createEffect(
    () => ({ id: props.flow.id, version: props.flow.version }),
    (next, prev) => {
      const resolved = resolveFlowGraph(
        props.flow.steps.map((s) => ({ ...s, kind: s.kind ?? 'instruction' })),
        props.flow.edges,
      );
      setSteps(resolved.steps);
      setEdges(resolved.edges);
      if (!prev || prev.id !== next.id) {
        setUndoStack([]);
        setRedoStack([]);
        setSelectedEdgeId(undefined);
        if (props.flow.layout?.viewport) {
          setViewport(props.flow.layout.viewport);
        } else {
          queueMicrotask(() => fitToView(resolved.steps));
        }
      }
    },
  );

  const loopEdgeIds = createMemo(() =>
    detectLoopEdges(
      steps().map((s) => ({ id: s.id, position: s.position })),
      edges(),
    ),
  );

  const stepMap = createMemo(() => new Map(steps().map((s) => [s.id, s])));

  function commit(nextSteps: FlowStep[], nextEdges: FlowEdge[], recordUndo = true) {
    if (recordUndo) {
      setUndoStack((prev) => [...prev.slice(-24), { steps: steps(), edges: edges() }]);
      setRedoStack([]);
    }
    const synced = syncConditionTargetsFromEdges(
      nextSteps.map((s) => ({ ...s, kind: s.kind ?? 'instruction' })),
      nextEdges,
    );
    setSteps(synced);
    setEdges(nextEdges);
    props.onCommitGraph({
      steps: synced,
      edges: nextEdges,
      layout: { viewport: viewport() },
    });
  }

  function handleUndo() {
    const stack = undoStack();
    if (stack.length === 0 || props.readOnly) return;
    const prev = stack[stack.length - 1]!;
    setRedoStack((r) => [...r.slice(-24), { steps: steps(), edges: edges() }]);
    setUndoStack(stack.slice(0, -1));
    commit(prev.steps, prev.edges, false);
  }

  function handleRedo() {
    const stack = redoStack();
    if (stack.length === 0 || props.readOnly) return;
    const next = stack[stack.length - 1]!;
    setUndoStack((u) => [...u.slice(-24), { steps: steps(), edges: edges() }]);
    setRedoStack(stack.slice(0, -1));
    commit(next.steps, next.edges, false);
  }

  function fitToView(targetSteps = steps()) {
    if (!hostRef) return;
    const rect = hostRef.getBoundingClientRect();
    const positions = targetSteps.map((s) => s.position ?? { x: 64, y: 64 });
    setViewport(computeFitViewport(positions, rect.width, rect.height));
  }

  function handleTidy() {
    if (props.readOnly) return;
    const layout = computeAutoLayout(steps(), edges());
    const nextSteps = steps().map((s) => ({ ...s, position: layout.get(s.id) ?? s.position }));
    commit(nextSteps, edges());
    queueMicrotask(() => fitToView(nextSteps));
  }

  function handleAddNode(kind: FlowStepKindShared) {
    if (props.readOnly) return;
    setAddMenuOpen(false);
    const existingIds = new Set(steps().map((s) => s.id));
    let n = steps().length + 1;
    while (existingIds.has(`step_${n}`)) n++;
    const newId = `step_${n}`;

    const last = steps()[steps().length - 1];
    const basePos = last?.position
      ? { x: last.position.x + FLOW_NODE_WIDTH + 64, y: last.position.y }
      : { x: 80, y: 80 };

    const defaultTitles: Record<FlowStepKindShared, string> = {
      instruction: i18nT('desktop.flows.instructionStep'),
      object_call: i18nT('desktop.flows.callBot'),
      tool: i18nT('desktop.flows.toolStep'),
      condition: i18nT('desktop.flows.condition'),
      approval: i18nT('desktop.flows.humanApproval'),
      flow_call: i18nT('desktop.flows.subFlow'),
    };
    const defaultInstructions: Record<FlowStepKindShared, string> = {
      instruction: i18nT('desktop.flows.processTheInputAndProduce'),
      object_call: i18nT('desktop.flows.delegateThisSubTaskTo'),
      tool: i18nT('desktop.flows.runTheRequiredToolAnd'),
      condition: i18nT('desktop.flows.evaluateConditionAndRouteYes'),
      approval: i18nT('desktop.flows.waitForHumanApprovalBefore'),
      flow_call: i18nT('desktop.flows.runTheLinkedSubFlow'),
    };

    const newStep: FlowStep = {
      id: newId,
      title: defaultTitles[kind],
      kind,
      instruction: defaultInstructions[kind],
      required: true,
      ...(kind === 'condition' ? { conditionExpr: 'score >= 80' } : {}),
      ...(kind === 'approval' ? { approvalPrompt: i18nT('desktop.flows.approveContinuingThisFlow') } : {}),
      position: basePos,
    };
    const nextSteps = [...steps(), newStep];
    const nextEdges = [...edges()];
    // Auto-connect from currently selected non-branching node for smooth authoring.
    if (props.selectedStepId && !hasDualBranchPorts(stepMap().get(props.selectedStepId)?.kind)) {
      nextEdges.push({
        id: makeEdgeId(props.selectedStepId, newId),
        from: props.selectedStepId,
        to: newId,
      });
    }
    commit(nextSteps, nextEdges);
    props.onSelectStep(newId);
  }

  function deleteSelectedEdge() {
    const eid = selectedEdgeId();
    if (!eid || props.readOnly) return;
    setSelectedEdgeId(undefined);
    commit(
      steps(),
      edges().filter((e) => e.id !== eid),
    );
  }

  function connectNodes(fromId: string, toId: string, branch?: FlowBranch) {
    if (props.readOnly || fromId === toId) return;
    let nextEdges = [...edges()];
    if (branch) {
      nextEdges = nextEdges.filter((e) => !(e.from === fromId && e.branch === branch));
    }
    if (!nextEdges.some((e) => e.from === fromId && e.to === toId && e.branch === branch)) {
      nextEdges.push({
        id: makeEdgeId(fromId, toId, branch),
        from: fromId,
        to: toId,
        ...(branch ? { branch } : {}),
      });
    }
    commit(steps(), nextEdges);
  }

  // Keyboard shortcuts for canvas (Undo/Redo, Delete edge)
  createEffect(
    () => props.flow.id,
    () => {
      const onKeyDown = (e: KeyboardEvent) => {
        const target = e.target as HTMLElement | null;
        if (target?.closest('input, textarea, select')) return;
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
          e.preventDefault();
          if (e.shiftKey) handleRedo();
          else handleUndo();
        } else if ((e.key === 'Delete' || e.key === 'Backspace') && selectedEdgeId()) {
          e.preventDefault();
          deleteSelectedEdge();
        }
      };
      window.addEventListener('keydown', onKeyDown);
      onCleanup(() => window.removeEventListener('keydown', onKeyDown));
    },
  );

  // Wheel zoom / trackpad pan
  function onWheel(e: WheelEvent) {
    if (!hostRef) return;
    e.preventDefault();
    const vp = viewport();
    if (e.ctrlKey || e.metaKey) {
      const rect = hostRef.getBoundingClientRect();
      const factor = Math.exp(-e.deltaY * 0.004);
      const nextScale = clampZoom(vp.scale * factor);
      const cx = e.clientX - rect.left;
      const cy = e.clientY - rect.top;
      const ratio = nextScale / vp.scale;
      setViewport({
        scale: nextScale,
        x: Math.round(cx - (cx - vp.x) * ratio),
        y: Math.round(cy - (cy - vp.y) * ratio),
      });
    } else {
      setViewport({ ...vp, x: Math.round(vp.x - e.deltaX), y: Math.round(vp.y - e.deltaY) });
    }
  }

  // Pan background on pointer down
  function onCanvasPointerDown(e: PointerEvent) {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement | null)?.closest('.flow-node, .flow-canvas-toolbar, .flow-edge-label')) return;
    setAddMenuOpen(false);
    setSelectedEdgeId(undefined);
    props.onSelectStep(undefined);
    setIsPanning(true);
    const startX = e.clientX;
    const startY = e.clientY;
    const orig = viewport();

    let panRaf: number | undefined;
    let pendingPanX = orig.x;
    let pendingPanY = orig.y;
    let lastAppliedX = orig.x;
    let lastAppliedY = orig.y;

    const flushPan = () => {
      panRaf = undefined;
      if (pendingPanX === lastAppliedX && pendingPanY === lastAppliedY) return;
      lastAppliedX = pendingPanX;
      lastAppliedY = pendingPanY;
      setViewport({ ...orig, x: pendingPanX, y: pendingPanY });
    };

    const onMove = (ev: PointerEvent) => {
      pendingPanX = Math.round(orig.x + (ev.clientX - startX));
      pendingPanY = Math.round(orig.y + (ev.clientY - startY));
      if (panRaf === undefined) {
        panRaf = requestAnimationFrame(flushPan);
      }
    };
    const onUp = () => {
      if (panRaf !== undefined) {
        cancelAnimationFrame(panRaf);
        flushPan();
      }
      setIsPanning(false);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }

  // Node drag
  function onNodePointerDown(step: FlowStep, e: PointerEvent) {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement | null)?.closest('.flow-port, .flow-node-mini-btn')) return;
    e.stopPropagation();
    setAddMenuOpen(false);
    setSelectedEdgeId(undefined);
    props.onSelectStep(step.id);
    if (props.readOnly) return;

    const origPos = step.position ?? { x: 64, y: 64 };
    setDraggingNode({ stepId: step.id, startClient: { x: e.clientX, y: e.clientY }, origPos, moved: false });
    let lastSnappedX = origPos.x;
    let lastSnappedY = origPos.y;
    let pendingX = origPos.x;
    let pendingY = origPos.y;
    let dragRaf: number | undefined;

    const flushDrag = () => {
      dragRaf = undefined;
      if (pendingX === lastSnappedX && pendingY === lastSnappedY) return;
      lastSnappedX = pendingX;
      lastSnappedY = pendingY;
      const drag = draggingNode();
      if (drag && !drag.moved) {
        setDraggingNode({ ...drag, moved: true });
      }
      setSteps((prev) => prev.map((s) => (s.id === step.id ? { ...s, position: { x: pendingX, y: pendingY } } : s)));
    };

    const onMove = (ev: PointerEvent) => {
      const drag = draggingNode();
      if (!drag) return;
      const scale = viewport().scale;
      const dx = (ev.clientX - drag.startClient.x) / scale;
      const dy = (ev.clientY - drag.startClient.y) / scale;
      if (!drag.moved && Math.hypot(dx, dy) < 4) return;
      const snappedX = Math.round((drag.origPos.x + dx) / 16) * 16;
      const snappedY = Math.round((drag.origPos.y + dy) / 16) * 16;
      if (snappedX === pendingX && snappedY === pendingY) return;
      pendingX = snappedX;
      pendingY = snappedY;
      if (dragRaf === undefined) {
        dragRaf = requestAnimationFrame(flushDrag);
      }
    };
    const onUp = () => {
      if (dragRaf !== undefined) {
        cancelAnimationFrame(dragRaf);
        flushDrag();
      }
      const drag = draggingNode();
      setDraggingNode(null);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      if (drag?.moved) {
        commit(steps(), edges());
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }

  // Drag from output port to connect
  function onPortPointerDown(step: FlowStep, branch: FlowBranch | undefined, e: PointerEvent) {
    if (props.readOnly || e.button !== 0 || !hostRef) return;
    e.stopPropagation();
    const pos = step.position ?? { x: 64, y: 64 };
    const startWorld = outputPortPoint(pos, branch);
    setDraftWire({ fromStepId: step.id, branch, fromPoint: startWorld, toPoint: startWorld });

    const onMove = (ev: PointerEvent) => {
      if (!hostRef) return;
      const world = screenToWorld(ev.clientX, ev.clientY, hostRef.getBoundingClientRect(), viewport());
      setDraftWire((prev) => (prev ? { ...prev, toPoint: world } : null));
    };
    const onUp = (ev: PointerEvent) => {
      const wire = draftWire();
      setDraftWire(null);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      if (!wire) return;
      const hit = document.elementFromPoint(ev.clientX, ev.clientY)?.closest<HTMLElement>('[data-flow-node-id]');
      const targetId = hit?.dataset.flowNodeId;
      if (targetId && targetId !== wire.fromStepId) {
        connectNodes(wire.fromStepId, targetId, wire.branch);
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }

  const addMenuKinds: Array<{ kind: FlowStepKindShared; label: string }> = [
    { kind: 'instruction', label: i18nT('desktop.flows.instructionLlm') },
    { kind: 'object_call', label: i18nT('desktop.flows.callBot') },
    { kind: 'tool', label: i18nT('desktop.flows.toolStep') },
    { kind: 'condition', label: i18nT('desktop.flows.conditionBranch') },
    { kind: 'approval', label: i18nT('desktop.flows.humanApproval2') },
    { kind: 'flow_call', label: i18nT('desktop.flows.subFlow2') },
  ];

  return (
    <div
      ref={hostRef}
      class={['flow-canvas-host', { 'is-panning': isPanning() }]}
      onWheel={onWheel}
      onPointerDown={onCanvasPointerDown}
    >
      <div
        class="flow-canvas-stage"
        style={{ transform: `translate(${viewport().x}px, ${viewport().y}px) scale(${viewport().scale})` }}
      >
        <svg class="flow-canvas-svg" aria-hidden="true">
          <defs>
            <marker
              id="flow-arrow"
              viewBox="0 0 10 10"
              refX="8"
              refY="5"
              markerWidth="6"
              markerHeight="6"
              orient="auto-start-reverse"
            >
              <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="currentColor" />
            </marker>
          </defs>
          <For each={edges()}>
            {(edge) => {
              const fromStep = () => stepMap().get(edge.from);
              const toStep = () => stepMap().get(edge.to);
              const geom = () => {
                const f = fromStep()?.position ?? { x: 64, y: 64 };
                const t = toStep()?.position ?? { x: 400, y: 64 };
                return buildEdgePath(outputPortPoint(f, edge.branch), inputPortPoint(t), loopEdgeIds().has(edge.id));
              };
              const isActive = () => {
                const srcState = props.stepResults?.[edge.from];
                if (!srcState || (srcState.status !== 'succeeded' && srcState.status !== 'cached')) return false;
                return !edge.branch || srcState.branch === edge.branch;
              };
              return (
                <g>
                  <path
                    class="flow-edge-hit"
                    d={geom().d}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      setSelectedEdgeId(edge.id);
                      props.onSelectStep(undefined);
                    }}
                  />
                  <path
                    class={[
                      'flow-edge-path',
                      {
                        'is-loop': loopEdgeIds().has(edge.id),
                        'is-yes': edge.branch === 'yes',
                        'is-no': edge.branch === 'no',
                        'is-active': isActive(),
                        'is-selected': selectedEdgeId() === edge.id,
                      },
                    ]}
                    d={geom().d}
                    marker-end="url(#flow-arrow)"
                  />
                </g>
              );
            }}
          </For>
          <Show when={draftWire()}>
            {(wire) => <path class="flow-edge-draft" d={buildEdgePath(wire().fromPoint, wire().toPoint, false).d} />}
          </Show>
        </svg>

        {/* Edge Branch / Loop Badges */}
        <For each={edges()}>
          {(edge) => {
            const isLoop = () => loopEdgeIds().has(edge.id);
            const showLabel = () => Boolean(edge.branch || isLoop() || selectedEdgeId() === edge.id);
            const pos = () => {
              const f = stepMap().get(edge.from)?.position ?? { x: 64, y: 64 };
              const t = stepMap().get(edge.to)?.position ?? { x: 400, y: 64 };
              return buildEdgePath(outputPortPoint(f, edge.branch), inputPortPoint(t), isLoop()).labelPos;
            };
            return (
              <Show when={showLabel()}>
                <button
                  type="button"
                  class={[
                    'flow-edge-label',
                    {
                      'is-yes': edge.branch === 'yes',
                      'is-no': edge.branch === 'no',
                      'is-selected': selectedEdgeId() === edge.id,
                    },
                  ]}
                  style={{ left: `${pos().x}px`, top: `${pos().y}px` }}
                  onClick={(ev) => {
                    ev.stopPropagation();
                    if (selectedEdgeId() === edge.id && !props.readOnly) {
                      deleteSelectedEdge();
                    } else {
                      setSelectedEdgeId(edge.id);
                      props.onSelectStep(undefined);
                    }
                  }}
                  title={
                    selectedEdgeId() === edge.id
                      ? i18nT('desktop.flows.clickAgainOrPressDelete')
                      : undefined
                  }
                >
                  {selectedEdgeId() === edge.id
                    ? i18nT('desktop.flows.remove')
                    : edge.branch === 'yes'
                      ? isLoop()
                        ? 'Yes ↻'
                        : 'Yes'
                      : edge.branch === 'no'
                        ? isLoop()
                          ? 'No ↻'
                          : 'No'
                        : 'Loop ↻'}
                </button>
              </Show>
            );
          }}
        </For>

        {/* Node Cards */}
        <For each={steps()} keyed={(s) => s.id}>
          {(step) => {
            const state = () => props.stepResults?.[step().id];
            const status = () => state()?.status;
            const badge = () => statusLabel(status(), i18nT);
            const dualPorts = () => hasDualBranchPorts(step().kind);
            const fieldCount = () => parseFlowAnswerSpec(step().answerSpec).fields.length;
            const isDeterministic = () => step().kind === 'condition' && parseFlowCheck(step().conditionExpr) !== null;
            const pos = () => step().position ?? { x: 64, y: 64 };

            return (
              <div
                data-flow-node-id={step().id}
                class={[
                  'flow-node',
                  status() ? `is-${status()}` : '',
                  { 'is-selected': props.selectedStepId === step().id },
                ]}
                style={{ transform: `translate3d(${pos().x}px, ${pos().y}px, 0)` }}
                onPointerDown={(e) => onNodePointerDown(step(), e)}
              >
                {/* Hover Quick Actions */}
                <div class="flow-node-hover-actions">
                  <button
                    type="button"
                    class="flow-node-mini-btn"
                    disabled={props.flow.archived}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      props.onRunFromStep(step().id);
                    }}
                  >
                    <Icon name="play" />
                    <span>{i18nT('desktop.flows.fromHere')}</span>
                  </button>
                  <button
                    type="button"
                    class="flow-node-mini-btn"
                    disabled={props.flow.archived}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      props.onRunSoloStep(step().id);
                    }}
                  >
                    <span>{i18nT('desktop.flows.solo')}</span>
                  </button>
                </div>

                {/* Input Port */}
                <div class="flow-port flow-port-in" title={i18nT('desktop.flows.input')} />

                <div class="flow-node-head">
                  <span class="flow-node-icon">
                    <Icon name={kindIcon(step().kind)} />
                  </span>
                  <span class="flow-node-title">{step().title || step().id}</span>
                  <Show when={badge()}>
                    {(label) => (
                      <span class={['flow-node-status', status() ? `is-${status()}` : '']}>
                        {label()}
                        {state()?.iteration && state()!.iteration! > 1 ? ` ×${state()!.iteration}` : ''}
                      </span>
                    )}
                  </Show>
                </div>

                <p class="flow-node-body">
                  {step().kind === 'condition' && step().conditionExpr
                    ? step().conditionExpr
                    : step().kind === 'approval' && step().approvalPrompt
                      ? step().approvalPrompt
                      : step().instruction}
                </p>

                <div class="flow-node-meta">
                  <Show when={isDeterministic()}>
                    <span class="flow-node-tag">{i18nT('desktop.flows.0TokenCheck')}</span>
                  </Show>
                  <Show when={fieldCount() > 0}>
                    <span class="flow-node-tag">
                      {fieldCount()} {i18nT('desktop.flows.fields')}
                    </span>
                  </Show>
                  <Show when={!step().required}>
                    <span class="flow-node-tag">{i18nT('desktop.flows.optional')}</span>
                  </Show>
                </div>

                {/* Output Port(s) */}
                <Show
                  when={dualPorts()}
                  fallback={
                    <div
                      class="flow-port flow-port-out"
                      title={i18nT('desktop.flows.dragToConnect')}
                      onPointerDown={(e) => onPortPointerDown(step(), undefined, e)}
                    />
                  }
                >
                  <span class="flow-port-badge is-yes">{i18nT('common.state.yes')}</span>
                  <div
                    class="flow-port flow-port-out is-yes"
                    title={i18nT('desktop.flows.dragYesBranch')}
                    onPointerDown={(e) => onPortPointerDown(step(), 'yes', e)}
                  />
                  <span class="flow-port-badge is-no">{i18nT('common.state.no')}</span>
                  <div
                    class="flow-port flow-port-out is-no"
                    title={i18nT('desktop.flows.dragNoBranch')}
                    onPointerDown={(e) => onPortPointerDown(step(), 'no', e)}
                  />
                </Show>
              </div>
            );
          }}
        </For>
      </div>

      {/* Bottom Floating Pill Toolbar */}
      <div class="flow-canvas-toolbar" role="toolbar" aria-label={i18nT('desktop.flows.flowCanvasTools')}>
        <Show when={!props.readOnly}>
          <div style={{ position: 'relative' }}>
            <button type="button" class="flow-toolbar-btn is-primary" onClick={() => setAddMenuOpen((v) => !v)}>
              <Icon name="plus" />
              <span>{i18nT('desktop.flows.addStep2')}</span>
            </button>
            <Show when={addMenuOpen()}>
              <div class="flow-add-menu">
                <For each={addMenuKinds}>
                  {(item) => (
                    <button type="button" class="flow-add-option" onClick={() => handleAddNode(item.kind)}>
                      <Icon name={kindIcon(item.kind)} />
                      <span>{item.label}</span>
                    </button>
                  )}
                </For>
              </div>
            </Show>
          </div>
          <button type="button" class="flow-toolbar-btn" onClick={handleTidy} title={i18nT('desktop.flows.autoLayout')}>
            <Icon name="split" />
            <span>{i18nT('desktop.flows.tidy')}</span>
          </button>
          <button
            type="button"
            class="flow-toolbar-btn"
            disabled={undoStack().length === 0}
            onClick={handleUndo}
            title="⌘Z"
          >
            {i18nT('desktop.flows.undo')}
          </button>
          <button
            type="button"
            class="flow-toolbar-btn"
            disabled={redoStack().length === 0}
            onClick={handleRedo}
            title="⇧⌘Z"
          >
            {i18nT('desktop.flows.redo')}
          </button>
          <span class="flow-toolbar-sep" />
        </Show>

        <button
          type="button"
          class="flow-toolbar-btn"
          onClick={() => setViewport((vp) => ({ ...vp, scale: clampZoom(vp.scale - 0.15) }))}
          aria-label={i18nT('desktop.flows.zoomOut')}
        >
          −
        </button>
        <span class="flow-toolbar-zoom">{Math.round(viewport().scale * 100)}%</span>
        <button
          type="button"
          class="flow-toolbar-btn"
          onClick={() => setViewport((vp) => ({ ...vp, scale: clampZoom(vp.scale + 0.15) }))}
          aria-label={i18nT('desktop.flows.zoomIn')}
        >
          +
        </button>
        <button
          type="button"
          class="flow-toolbar-btn"
          onClick={() => fitToView()}
          title={i18nT('desktop.flows.fitToView')}
        >
          {i18nT('desktop.flows.fit')}
        </button>

        <span class="flow-toolbar-sep" />

        <button type="button" class="flow-toolbar-btn" onClick={props.onTogglePaused}>
          {props.flow.paused ? i18nT('desktop.flows.resume') : i18nT('desktop.flows.pause')}
        </button>
        <button
          type="button"
          class="flow-toolbar-btn"
          onClick={props.onExportFlow}
          title={i18nT('desktop.flows.exportFlowJson')}
        >
          <Icon name="copy" />
          <span>{i18nT('common.action.export')}</span>
        </button>
        <button
          type="button"
          class="flow-toolbar-btn"
          onClick={props.onImportFlow}
          title={i18nT('desktop.flows.importFlowJson')}
        >
          <Icon name="upload" />
          <span>{i18nT('common.action.import')}</span>
        </button>
      </div>
    </div>
  );
}
