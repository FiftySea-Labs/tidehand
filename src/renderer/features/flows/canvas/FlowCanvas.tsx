import type { DesktopTranslate } from '@tidehand/i18n/desktop';
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import { createKeyedEffect } from '../../../ui/reactivity';
import {
  FLOW_MAP_DEFAULT_CONCURRENCY,
  FLOW_MAP_DEFAULT_MAX_ITEMS,
  FLOW_NODE_HEIGHT,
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
import type { Run } from '../../../../shared/host';
import { activeRunStatuses } from '../../../app/host';
import { usePreferences } from '../../../i18n/preferences';
import { Icon, type IconName } from '../../../ui/icons';
import { createPresence } from '../../../ui/motion/createPresence';
import { SelectMenu } from '../../../ui/SelectMenu';
import { createSmoothCameraAnimator } from './smooth-camera';
import { statusLabel as runStatusLabel } from '../../../ui/live';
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
    case 'map':
      return 'layers';
    default:
      return 'sparkles';
  }
}

function stepStatusLabel(
  status: FlowStepExecutionState['status'] | undefined,
  t: DesktopTranslate,
): string | undefined {
  switch (status) {
    case 'running':
      return t('domain.status.running');
    case 'waiting_approval':
      return t('desktop.flows.approval');
    case 'succeeded':
      return t('common.action.done');
    case 'cached':
      return t('desktop.flows.cached');
    case 'failed':
      return t('domain.status.failed');
    case 'cancelled':
      return t('domain.status.cancelled');
    case 'skipped':
      return t('desktop.flows.skipped');
    default:
      return undefined;
  }
}

function formatCompactDuration(startedAt?: number, endedAt?: number, now = Date.now()): string {
  if (!startedAt) return '';
  const seconds = Math.max(1, Math.round(((endedAt ?? now) - startedAt) / 1000));
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function hasDualBranchPorts(kind?: FlowStepKindShared): boolean {
  return kind === 'condition' || kind === 'approval';
}

/**
 * Full-bleed minimalist Visual Flow Canvas:
 * - Edge-to-edge neutral Stone stage with 20px dot grid
 * - Top-left run overlay selector linking live/historical step states to the Runs split pane
 * - Measured node heights so SVG Bezier curves stay locked to port dots
 * - Compact 4-action authoring pill + independent bottom-left zoom corner HUD
 * - Pure layout moves persist via `onCommitLayout` without bumping semantic Flow versions
 */
export function FlowCanvas(props: {
  flow: Flow;
  selectedStepId?: string;
  highlightedStepIds?: ReadonlySet<string>;
  runs?: Run[];
  selectedRun?: Run;
  stepResults?: Record<string, FlowStepExecutionState>;
  readOnly?: boolean;
  onSelectStep: (stepId: string | undefined) => void;
  onSelectRun?: (runId: string) => void;
  onOpenRunResult?: (runId: string) => void;
  onEditBasics?: () => void;
  onCommitGraph: (next: { steps: FlowStep[]; edges: FlowEdge[]; layout?: { viewport: FlowViewport } }) => void;
  onCommitLayout: (next: { positions: Record<string, FlowPoint>; layout: { viewport: FlowViewport } }) => void;
  onRunFromStep: (stepId: string) => void;
  onRegisterDeleteStep?: (fn: ((stepId: string) => void) | undefined) => void;
}) {
  const { t, language } = usePreferences();
  let hostRef: HTMLDivElement | undefined;
  let userMovedViewport = false;

  const initialResolved = resolveFlowGraph(
    props.flow.steps.map((s) => ({ ...s, kind: s.kind ?? 'instruction' })),
    props.flow.edges,
  );
  const [steps, setSteps] = createSignal<FlowStep[]>(initialResolved.steps);
  const [edges, setEdges] = createSignal<FlowEdge[]>(initialResolved.edges);
  const [viewport, setViewport] = createSignal<FlowViewport>(props.flow.layout?.viewport ?? { x: 64, y: 64, scale: 1 });
  const [selectedEdgeId, setSelectedEdgeId] = createSignal<string | undefined>();
  const [addMenuOpen, setAddMenuOpen] = createSignal(false);
  const [isPanning, setIsPanning] = createSignal(false);
  const [nodeHeights, setNodeHeights] = createSignal<Record<string, number>>({});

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

  // Sync external flow updates (e.g., from Inspector edits, layout updates, or BOT update_flow tool)
  createEffect(
    () => ({ id: props.flow.id, version: props.flow.version, steps: props.flow.steps, edges: props.flow.edges }),
    (next, prev) => {
      if (draggingNode()) return;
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
        userMovedViewport = Boolean(props.flow.layout?.viewport);
        if (props.flow.layout?.viewport) {
          setViewport(props.flow.layout.viewport);
        } else {
          requestAnimationFrame(() => fitToView(resolved.steps));
        }
      }
    },
  );

  // Re-fit smoothly once the canvas container finishes initial width settlement (e.g. inspector open)
  createKeyedEffect(
    () => props.flow.id,
    () => {
      if (typeof ResizeObserver === 'undefined' || !hostRef) return;
      let lastWidth = Math.round(hostRef.getBoundingClientRect().width);
      const ro = new ResizeObserver((entries) => {
        const w = Math.round(entries[0]?.contentRect.width ?? 0);
        if (w <= 0 || w === lastWidth) return;
        lastWidth = w;
        if (!userMovedViewport && !props.flow.layout?.viewport) {
          requestAnimationFrame(() => fitToView(steps()));
        }
      });
      ro.observe(hostRef);
      return () => ro.disconnect();
    },
    { skipInitial: false },
  );

  const loopEdgeIds = createMemo(() =>
    detectLoopEdges(
      steps().map((s) => ({ id: s.id, position: s.position })),
      edges(),
    ),
  );

  const stepMap = createMemo(() => new Map(steps().map((s) => [s.id, s])));

  // Anchor an entry "Inputs" pill cleanly to the left of the first root step
  const entryPillAnchor = createMemo(() => {
    const list = steps();
    if (list.length === 0) return undefined;
    const incoming = new Set(
      edges()
        .filter((e) => !loopEdgeIds().has(e.id))
        .map((e) => e.to),
    );
    const roots = list.filter((s) => !incoming.has(s.id));
    const anchor = roots[0] ?? list[0]!;
    const pos = anchor.position ?? { x: 64, y: 64 };
    const h = nodeHeights()[anchor.id] ?? FLOW_NODE_HEIGHT;
    return {
      targetStepId: anchor.id,
      x: pos.x - 168,
      y: Math.round(pos.y + h * 0.5 - 18),
      fromPoint: { x: pos.x - 36, y: Math.round(pos.y + h * 0.5) },
      toPoint: { x: pos.x, y: Math.round(pos.y + h * 0.5) },
    };
  });

  function heightOf(stepId: string): number {
    return nodeHeights()[stepId] ?? FLOW_NODE_HEIGHT;
  }

  const nodeHeightObservers = new Map<string, ResizeObserver>();
  createEffect(
    () => steps().map((step) => step.id),
    (stepIds) => {
      const activeIds = new Set(stepIds);
      let removedAny = false;
      for (const [stepId, ro] of nodeHeightObservers.entries()) {
        if (!activeIds.has(stepId)) {
          ro.disconnect();
          nodeHeightObservers.delete(stepId);
          removedAny = true;
        }
      }
      if (removedAny) {
        setNodeHeights((prev) => {
          const next: Record<string, number> = {};
          for (const [id, height] of Object.entries(prev)) {
            if (activeIds.has(id)) next[id] = height;
          }
          return next;
        });
      }
    },
  );
  onCleanup(() => {
    for (const ro of nodeHeightObservers.values()) {
      ro.disconnect();
    }
    nodeHeightObservers.clear();
  });

  function observeNodeHeight(stepId: string, el: HTMLDivElement) {
    const update = () => {
      const h = Math.round(el.offsetHeight);
      if (h > 0 && nodeHeights()[stepId] !== h) {
        setNodeHeights((prev) => ({ ...prev, [stepId]: h }));
      }
    };
    update();
    if (typeof ResizeObserver === 'undefined') return;
    nodeHeightObservers.get(stepId)?.disconnect();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    nodeHeightObservers.set(stepId, ro);
  }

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

  function commitLayoutOnly(nextSteps: FlowStep[], nextViewport = viewport()) {
    const positions: Record<string, FlowPoint> = {};
    for (const s of nextSteps) {
      if (s.position) positions[s.id] = s.position;
    }
    props.onCommitLayout({
      positions,
      layout: { viewport: nextViewport },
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

  function collectFitPoints(targetSteps: FlowStep[], targetEdges = edges()): FlowPoint[] {
    const positions = targetSteps.map((s) => s.position ?? { x: 64, y: 64 });
    if (targetSteps.length === 0) return positions;
    const loops = detectLoopEdges(
      targetSteps.map((s) => ({ id: s.id, position: s.position })),
      targetEdges,
    );
    const incoming = new Set(targetEdges.filter((e) => !loops.has(e.id)).map((e) => e.to));
    const root = targetSteps.find((s) => !incoming.has(s.id)) ?? targetSteps[0]!;
    const rootPos = root.position ?? { x: 64, y: 64 };
    // Include left entry Inputs pill bounds AND right-side external Yes/No port label width (~48px)
    const extraRightBounds: FlowPoint[] = [];
    for (const s of targetSteps) {
      if (hasDualBranchPorts(s.kind) && s.position) {
        extraRightBounds.push({ x: s.position.x + 48, y: s.position.y });
      }
    }
    return [{ x: rootPos.x - 168, y: rootPos.y }, ...positions, ...extraRightBounds];
  }

  const [isTidying, setIsTidying] = createSignal(false);
  let tidyTimer: ReturnType<typeof setTimeout> | undefined;
  const cameraAnimator = createSmoothCameraAnimator(viewport, setViewport);
  const addMenuPresence = createPresence(addMenuOpen, { exitMs: 140 });

  onCleanup(() => {
    cameraAnimator.cancel();
    if (tidyTimer !== undefined) clearTimeout(tidyTimer);
  });

  function fitToView(targetSteps = steps(), animate = false) {
    if (!hostRef) return;
    const rect = hostRef.getBoundingClientRect();
    const nextVp = computeFitViewport(collectFitPoints(targetSteps), rect.width, rect.height, 76);
    if (animate) {
      cameraAnimator.animateTo(nextVp, 280);
    } else {
      cameraAnimator.cancel();
      setViewport(nextVp);
    }
  }

  function handleTidy() {
    if (props.readOnly) return;
    const layout = computeAutoLayout(steps(), edges());
    const nextSteps = steps().map((s) => ({ ...s, position: layout.get(s.id) ?? s.position }));
    if (tidyTimer !== undefined) clearTimeout(tidyTimer);
    setIsTidying(true);
    tidyTimer = setTimeout(() => {
      tidyTimer = undefined;
      setIsTidying(false);
    }, 360);
    setSteps(nextSteps);
    if (hostRef) {
      const rect = hostRef.getBoundingClientRect();
      const nextVp = computeFitViewport(collectFitPoints(nextSteps), rect.width, rect.height, 76);
      cameraAnimator.animateTo(nextVp, 300);
      commitLayoutOnly(nextSteps, nextVp);
    } else {
      commitLayoutOnly(nextSteps);
    }
  }

  function handleAddNode(kind: FlowStepKindShared) {
    if (props.readOnly) return;
    setAddMenuOpen(false);
    const existingIds = new Set(steps().map((s) => s.id));
    let n = steps().length + 1;
    while (existingIds.has(`step_${n}`)) n++;
    const newId = `step_${n}`;

    const anchor = props.selectedStepId ? stepMap().get(props.selectedStepId) : steps()[steps().length - 1];
    const basePos = anchor?.position
      ? { x: anchor.position.x + FLOW_NODE_WIDTH + 64, y: anchor.position.y }
      : { x: 80, y: 80 };

    const defaultTitles: Record<FlowStepKindShared, string> = {
      instruction: t('desktop.flows.instructionStep'),
      object_call: t('desktop.flows.callBot'),
      tool: t('desktop.flows.toolStep'),
      condition: t('desktop.flows.condition'),
      approval: t('desktop.flows.humanApproval'),
      flow_call: t('desktop.flows.subFlow'),
      map: t('desktop.flows.batchMap'),
    };
    const defaultInstructions: Record<FlowStepKindShared, string> = {
      instruction: t('desktop.flows.processTheInputAndProduce'),
      object_call: t('desktop.flows.delegateThisSubTaskTo'),
      tool: t('desktop.flows.runTheRequiredToolAnd'),
      condition: t('desktop.flows.evaluateConditionAndRouteYes'),
      approval: t('desktop.flows.waitForHumanApprovalBefore'),
      flow_call: t('desktop.flows.runTheLinkedSubFlow'),
      map: t('desktop.flows.batchMapInstructionDefault', {
        itemPath: '{{item_path}}',
        itemIndex: '{{item_index}}',
        itemTotal: '{{item_total}}',
      }),
    };

    const newStep: FlowStep = {
      id: newId,
      title: defaultTitles[kind],
      kind,
      instruction: defaultInstructions[kind],
      required: true,
      ...(kind === 'condition' ? { conditionExpr: 'score >= 80' } : {}),
      ...(kind === 'approval' ? { approvalPrompt: t('desktop.flows.approveContinuingThisFlow') } : {}),
      ...(kind === 'map'
        ? {
            mapSource: { kind: 'project_glob' as const, glob: '**/*.md' },
            mapConcurrency: FLOW_MAP_DEFAULT_CONCURRENCY,
            mapMaxItems: FLOW_MAP_DEFAULT_MAX_ITEMS,
            mapErrorPolicy: 'continue_on_error' as const,
          }
        : {}),
      position: basePos,
    };
    const nextSteps = [...steps(), newStep];
    const nextEdges = [...edges()];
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

  function deleteStepById(sid: string) {
    if (!sid || props.readOnly || steps().length <= 1) return;
    if (props.selectedStepId === sid) props.onSelectStep(undefined);
    commit(
      steps().filter((s) => s.id !== sid),
      edges().filter((e) => e.from !== sid && e.to !== sid),
    );
  }

  function deleteSelectedNode() {
    const sid = props.selectedStepId;
    if (!sid) return;
    deleteStepById(sid);
  }

  // Register undoable step deletion with FlowPage so the inspector header trash icon supports Undo
  createEffect(
    () => props.onRegisterDeleteStep,
    (register) => {
      register?.(deleteStepById);
      return () => register?.(undefined);
    },
  );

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

  // Keyboard shortcuts for canvas (Undo/Redo, Delete edge or selected node)
  createKeyedEffect(
    () => props.flow.id,
    () => {
      const onKeyDown = (e: KeyboardEvent) => {
        const target = e.target as HTMLElement | null;
        if (target?.closest('input, textarea, select, [contenteditable="true"], dialog[open]')) return;
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
          e.preventDefault();
          if (e.shiftKey) handleRedo();
          else handleUndo();
        } else if (e.key === 'Delete' || e.key === 'Backspace') {
          if (selectedEdgeId()) {
            e.preventDefault();
            deleteSelectedEdge();
          } else if (props.selectedStepId && steps().length > 1) {
            e.preventDefault();
            deleteSelectedNode();
          }
        }
      };
      window.addEventListener('keydown', onKeyDown);
      return () => window.removeEventListener('keydown', onKeyDown);
    },
    { skipInitial: false },
  );

  // Wheel zoom / trackpad pan
  function onWheel(e: WheelEvent) {
    if (!hostRef) return;
    e.preventDefault();
    cameraAnimator.cancel();
    userMovedViewport = true;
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
    if (
      (e.target as HTMLElement | null)?.closest(
        '.flow-node, .flow-canvas-toolbar, .flow-canvas-zoom-hud, .flow-canvas-run-hud, .flow-entry-pill, .flow-edge-label',
      )
    ) {
      return;
    }
    setAddMenuOpen(false);
    setSelectedEdgeId(undefined);
    props.onSelectStep(undefined);
    cameraAnimator.cancel();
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
      userMovedViewport = true;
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

  // Node drag — persists coordinates via layout-only save so flow.version stays clean
  function onNodePointerDown(step: FlowStep, e: PointerEvent) {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement | null)?.closest('.flow-port, .flow-node-quick-btn')) return;
    e.stopPropagation();
    if (tidyTimer !== undefined) {
      clearTimeout(tidyTimer);
      tidyTimer = undefined;
    }
    setIsTidying(false);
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
        commitLayoutOnly(steps());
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
    const startWorld = outputPortPoint(pos, branch, heightOf(step.id));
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
    { kind: 'instruction', label: t('desktop.flows.instructionLlm') },
    { kind: 'object_call', label: t('desktop.flows.callBot') },
    { kind: 'tool', label: t('desktop.flows.toolStep') },
    { kind: 'condition', label: t('desktop.flows.conditionBranch') },
    { kind: 'approval', label: t('desktop.flows.humanApproval2') },
    { kind: 'flow_call', label: t('desktop.flows.subFlow2') },
    { kind: 'map', label: t('desktop.flows.batchMap') },
  ];

  const [liveNow, setLiveNow] = createSignal(Date.now());
  const hasLiveUnfinishedRun = createMemo(() => {
    const selected = props.selectedRun;
    if (selected && !selected.endedAt && activeRunStatuses.has(selected.status)) return true;
    return (props.runs ?? []).some((run) => !run.endedAt && activeRunStatuses.has(run.status));
  });
  createEffect(
    () => hasLiveUnfinishedRun(),
    (active) => {
      if (!active) return;
      setLiveNow(Date.now());
      const timer = setInterval(() => setLiveNow(Date.now()), 1000);
      return () => clearInterval(timer);
    },
  );

  const runOptions = createMemo(() => {
    const now = hasLiveUnfinishedRun() ? liveNow() : Date.now();
    return (props.runs ?? []).slice(0, 12).map((run, idx) => {
      const dur = formatCompactDuration(run.startedAt ?? run.createdAt, run.endedAt, now);
      const labelPrefix = idx === 0 ? t('desktop.flows.latestRun') : `#${(props.runs?.length ?? 0) - idx}`;
      const statusText = runStatusLabel(run.status, language());
      return {
        value: run.id,
        label: [labelPrefix, statusText, dur].filter(Boolean).join(' · '),
      };
    });
  });

  const selectedRunTone = () => {
    const status = props.selectedRun?.status;
    if (!status || status === 'cancelled') return 'neutral';
    if (activeRunStatuses.has(status)) return 'live';
    if (status === 'succeeded') return 'success';
    if (status === 'failed' || status === 'interrupted') return 'danger';
    return 'warning';
  };

  return (
    <div
      ref={hostRef}
      class={['flow-canvas-host', { 'is-panning': isPanning() }]}
      onWheel={onWheel}
      onPointerDown={onCanvasPointerDown}
    >
      {/* Top-Left Run Overlay Anchor HUD */}
      <Show when={props.selectedRun}>
        {(run) => (
          <div class="flow-canvas-run-hud">
            <span class={['flow-run-dot', `is-${selectedRunTone()}`]} aria-hidden="true" />
            <Show
              when={runOptions().length > 1 && props.onSelectRun}
              fallback={
                <span class="flow-run-hud-text">
                  {t('desktop.flows.latestRun')} · {runStatusLabel(run().status, language())}
                  {formatCompactDuration(run().startedAt ?? run().createdAt, run().endedAt, liveNow())
                    ? ` ${formatCompactDuration(run().startedAt ?? run().createdAt, run().endedAt, liveNow())}`
                    : ''}
                </span>
              }
            >
              <SelectMenu
                variant="compact"
                class="flow-run-hud-select"
                ariaLabel={t('desktop.base.runHistory')}
                value={run().id}
                options={runOptions()}
                onChange={(nextId) => props.onSelectRun?.(nextId)}
              />
            </Show>
            <Show when={props.onOpenRunResult}>
              <span class="flow-toolbar-sep" />
              <button type="button" class="flow-run-hud-link" onClick={() => props.onOpenRunResult?.(run().id)}>
                <span>{t('desktop.flows.viewResult')}</span>
                <Icon name="next" />
              </button>
            </Show>
          </div>
        )}
      </Show>

      <div
        class={['flow-canvas-stage', { 'is-tidying': isTidying() }]}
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
          <Show when={entryPillAnchor()}>
            {(anchor) => (
              <path
                class="flow-edge-path is-entry"
                d={buildEdgePath(anchor().fromPoint, anchor().toPoint, false).d}
                marker-end="url(#flow-arrow)"
              />
            )}
          </Show>
          <For each={edges()}>
            {(edge) => {
              const fromStep = () => stepMap().get(edge.from);
              const toStep = () => stepMap().get(edge.to);
              const geom = () => {
                const f = fromStep()?.position ?? { x: 64, y: 64 };
                const tPos = toStep()?.position ?? { x: 400, y: 64 };
                return buildEdgePath(
                  outputPortPoint(f, edge.branch, heightOf(edge.from)),
                  inputPortPoint(tPos, heightOf(edge.to)),
                  loopEdgeIds().has(edge.id),
                );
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

        {/* Entry Inputs Indicator Pill — anchored flush to the left of the entry arrow */}
        <Show when={entryPillAnchor()}>
          {(anchor) => (
            <button
              type="button"
              class="flow-entry-pill"
              style={{ transform: `translate3d(${anchor().fromPoint.x}px, ${anchor().y}px, 0) translateX(-100%)` }}
              onClick={(ev) => {
                ev.stopPropagation();
                props.onEditBasics?.();
              }}
            >
              <Icon name="sliders" />
              <span>
                {props.flow.inputFields.length > 0
                  ? t('desktop.flows.inputsCount', { count: props.flow.inputFields.length })
                  : t('desktop.flows.noInputs')}
              </span>
            </button>
          )}
        </Show>

        {/* Edge Loop / Selection Badges (Yes/No labels live cleanly outside output ports) */}
        <For each={edges()}>
          {(edge) => {
            const isLoop = () => loopEdgeIds().has(edge.id);
            const showLabel = () => Boolean(isLoop() || selectedEdgeId() === edge.id);
            const pos = () => {
              const f = stepMap().get(edge.from)?.position ?? { x: 64, y: 64 };
              const tPos = stepMap().get(edge.to)?.position ?? { x: 400, y: 64 };
              return buildEdgePath(
                outputPortPoint(f, edge.branch, heightOf(edge.from)),
                inputPortPoint(tPos, heightOf(edge.to)),
                isLoop(),
              ).labelPos;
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
                  title={selectedEdgeId() === edge.id ? t('desktop.flows.clickAgainOrPressDelete') : undefined}
                >
                  {selectedEdgeId() === edge.id
                    ? t('desktop.flows.remove')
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
            const badge = () => stepStatusLabel(status(), t);
            const mapProgress = () => state()?.mapProgress;
            const dualPorts = () => hasDualBranchPorts(step().kind);
            const fieldCount = () => parseFlowAnswerSpec(step().answerSpec).fields.length;
            const isDeterministic = () => step().kind === 'condition' && parseFlowCheck(step().conditionExpr) !== null;
            const mapTag = () => {
              if (step().kind !== 'map') return undefined;
              const src = step().mapSource;
              if (src?.kind === 'project_glob') return src.glob;
              return src?.field ? `${src.field}[]` : 'JSON[]';
            };
            const pos = () => step().position ?? { x: 64, y: 64 };

            return (
              <div
                ref={(el) => observeNodeHeight(step().id, el)}
                data-flow-node-id={step().id}
                data-ai-highlighted={props.highlightedStepIds?.has(step().id) ? 'true' : undefined}
                class={[
                  'flow-node',
                  status() ? `is-${status()}` : '',
                  {
                    'is-selected': props.selectedStepId === step().id,
                    'is-dragging': draggingNode()?.stepId === step().id,
                    'is-ai-highlighted': Boolean(props.highlightedStepIds?.has(step().id)),
                  },
                ]}
                style={{ transform: `translate3d(${pos().x}px, ${pos().y}px, 0)` }}
                onPointerDown={(e) => onNodePointerDown(step(), e)}
              >
                {/* Input Port */}
                <div class="flow-port flow-port-in" title={t('desktop.flows.input')} />

                <div class="flow-node-head">
                  <span class="flow-node-icon">
                    <Icon name={kindIcon(step().kind)} />
                  </span>
                  <span class="flow-node-title">{step().title || step().id}</span>
                  <Show when={mapProgress()}>
                    {(mp) => (
                      <span class={['flow-node-status', 'is-tabular', status() ? `is-${status()}` : '']}>
                        {mp().completed} / {mp().total}
                        {mp().failed > 0 ? ` · ${t('desktop.flows.mapProgressFailed', { failed: mp().failed })}` : ''}
                      </span>
                    )}
                  </Show>
                  <Show when={!mapProgress() && badge()}>
                    {(label) => (
                      <span class={['flow-node-status', status() ? `is-${status()}` : '']}>
                        {label()}
                        {state()?.iteration && state()!.iteration! > 1 ? ` ×${state()!.iteration}` : ''}
                      </span>
                    )}
                  </Show>
                  <Show when={!props.readOnly}>
                    <button
                      type="button"
                      class="flow-node-quick-btn"
                      title={t('desktop.flows.quickRun')}
                      aria-label={t('desktop.flows.quickRun')}
                      onClick={(ev) => {
                        ev.stopPropagation();
                        props.onRunFromStep(step().id);
                      }}
                    >
                      <Icon name="play" />
                    </button>
                  </Show>
                </div>

                <p class="flow-node-body">
                  {step().kind === 'condition' && step().conditionExpr
                    ? step().conditionExpr
                    : step().kind === 'approval' && step().approvalPrompt
                      ? step().approvalPrompt
                      : step().instruction}
                </p>

                <Show when={isDeterministic() || fieldCount() > 0 || !step().required || step().kind === 'map'}>
                  <div class="flow-node-meta">
                    <Show when={step().kind === 'map'}>
                      <span class="flow-node-tag is-tabular">
                        ×{step().mapConcurrency ?? FLOW_MAP_DEFAULT_CONCURRENCY}
                      </span>
                      <Show when={mapTag()}>{(tag) => <span class="flow-node-tag">{tag()}</span>}</Show>
                    </Show>
                    <Show when={isDeterministic()}>
                      <span class="flow-node-tag">{t('desktop.flows.0TokenCheck')}</span>
                    </Show>
                    <Show when={fieldCount() > 0}>
                      <span class="flow-node-tag">
                        {fieldCount()} {t('desktop.flows.fields')}
                      </span>
                    </Show>
                    <Show when={!step().required}>
                      <span class="flow-node-tag">{t('desktop.flows.optional')}</span>
                    </Show>
                  </div>
                </Show>

                {/* Output Port(s) — branch badges sit cleanly outside card right edge */}
                <Show
                  when={dualPorts()}
                  fallback={
                    <div
                      class="flow-port flow-port-out"
                      title={t('desktop.flows.dragToConnect')}
                      onPointerDown={(e) => onPortPointerDown(step(), undefined, e)}
                    />
                  }
                >
                  <div
                    class="flow-port flow-port-out is-yes"
                    title={t('desktop.flows.dragYesBranch')}
                    onPointerDown={(e) => onPortPointerDown(step(), 'yes', e)}
                  />
                  <span class="flow-port-badge is-yes">{t('common.state.yes')}</span>
                  <div
                    class="flow-port flow-port-out is-no"
                    title={t('desktop.flows.dragNoBranch')}
                    onPointerDown={(e) => onPortPointerDown(step(), 'no', e)}
                  />
                  <span class="flow-port-badge is-no">{t('common.state.no')}</span>
                </Show>
              </div>
            );
          }}
        </For>
      </div>

      {/* Bottom-Left Independent Zoom Corner HUD */}
      <div class="flow-canvas-zoom-hud" aria-label={t('desktop.flows.flowCanvasTools')}>
        <button
          type="button"
          class="flow-toolbar-btn is-icon"
          onClick={() => {
            const base = cameraAnimator.getTargetViewport();
            cameraAnimator.animateTo({ ...base, scale: clampZoom(base.scale - 0.15) }, 180);
          }}
          aria-label={t('desktop.flows.zoomOut')}
        >
          −
        </button>
        <button
          type="button"
          class="flow-toolbar-zoom"
          title="100%"
          onClick={() => cameraAnimator.animateTo({ ...cameraAnimator.getTargetViewport(), scale: 1 }, 220)}
        >
          {Math.round(viewport().scale * 100)}%
        </button>
        <button
          type="button"
          class="flow-toolbar-btn is-icon"
          onClick={() => {
            const base = cameraAnimator.getTargetViewport();
            cameraAnimator.animateTo({ ...base, scale: clampZoom(base.scale + 0.15) }, 180);
          }}
          aria-label={t('desktop.flows.zoomIn')}
        >
          +
        </button>
        <span class="flow-toolbar-sep" />
        <button
          type="button"
          class="flow-toolbar-btn"
          onClick={() => fitToView(steps(), true)}
          title={t('desktop.flows.fitToView')}
        >
          {t('desktop.flows.fit')}
        </button>
      </div>

      {/* Bottom-Center Compact 4-Action Authoring Pill */}
      <Show when={!props.readOnly}>
        <div class="flow-canvas-toolbar" role="toolbar" aria-label={t('desktop.flows.flowCanvasTools')}>
          <div style={{ position: 'relative' }}>
            <button type="button" class="flow-toolbar-btn is-primary" onClick={() => setAddMenuOpen((v) => !v)}>
              <Icon name="plus" />
              <span>{t('desktop.flows.addStep2')}</span>
            </button>
            <Show when={addMenuPresence.mounted()}>
              <div
                class="flow-add-menu"
                data-state={addMenuPresence.state()}
                onAnimationEnd={addMenuPresence.onAnimationEnd}
              >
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
          <button type="button" class="flow-toolbar-btn" onClick={handleTidy} title={t('desktop.flows.autoLayout')}>
            <Icon name="tidy" size="sm" />
            <span>{t('desktop.flows.tidy')}</span>
          </button>
          <span class="flow-toolbar-sep" />
          <button
            type="button"
            class="flow-toolbar-btn"
            disabled={undoStack().length === 0}
            onClick={handleUndo}
            title={`${t('desktop.flows.undo')} (⌘Z)`}
          >
            <Icon name="undo" size="sm" />
            <span>{t('desktop.flows.undo')}</span>
          </button>
          <button
            type="button"
            class="flow-toolbar-btn"
            disabled={redoStack().length === 0}
            onClick={handleRedo}
            title={`${t('desktop.flows.redo')} (⇧⌘Z)`}
          >
            <Icon name="redo" size="sm" />
            <span>{t('desktop.flows.redo')}</span>
          </button>
        </div>
      </Show>
    </div>
  );
}
