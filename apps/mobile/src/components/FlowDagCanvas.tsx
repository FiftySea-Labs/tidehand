import React, { useEffect, useMemo, useRef, useState } from 'react';
import { PanResponder, Pressable, ScrollView, StyleSheet, Text, View, type LayoutChangeEvent } from 'react-native';
import Svg, { Path, Polygon } from 'react-native-svg';
import {
  FLOW_NODE_HEIGHT,
  FLOW_NODE_WIDTH,
  detectLoopEdges,
  resolveFlowGraph,
  type FlowBranch,
  type FlowEdge,
  type FlowGraphStep,
  type FlowPoint,
  type FlowStepExecutionState,
  type FlowStepKindShared,
} from '@tidehand/remote-protocol';
import type { MobileFlowStepSummary, MobileFlowSummary } from '../features/flows/flowStore';
import { tMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { Reicon, type ReiconName } from './Reicon';
import { useAdaptiveLayout } from './ResponsiveLayout';

const MIN_SCALE = 0.4;
const MAX_SCALE = 1.65;

function clampScale(s: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, s));
}

function outputPort(pos: FlowPoint, branch?: FlowBranch): FlowPoint {
  const yOff =
    branch === 'yes'
      ? Math.round(FLOW_NODE_HEIGHT * 0.34)
      : branch === 'no'
        ? Math.round(FLOW_NODE_HEIGHT * 0.72)
        : Math.round(FLOW_NODE_HEIGHT * 0.5);
  return { x: pos.x + FLOW_NODE_WIDTH, y: pos.y + yOff };
}

function inputPort(pos: FlowPoint): FlowPoint {
  return { x: pos.x, y: pos.y + Math.round(FLOW_NODE_HEIGHT * 0.5) };
}

function buildSvgEdge(
  from: FlowPoint,
  to: FlowPoint,
  isLoop: boolean,
): { d: string; label: FlowPoint; arrowPoints: string } {
  const tipX = to.x;
  const tipY = to.y;
  const arrowPoints = `${tipX},${tipY} ${tipX - 8},${tipY - 4.5} ${tipX - 8},${tipY + 4.5}`;
  if (isLoop || to.x < from.x - 24) {
    const dropY = Math.max(from.y, to.y) + 84;
    const c1x = from.x + 60;
    const c2x = to.x - 60;
    return {
      d: `M ${from.x} ${from.y} C ${c1x} ${dropY}, ${c2x} ${dropY}, ${to.x - 2} ${to.y}`,
      label: { x: Math.round((from.x + to.x) / 2), y: Math.round(dropY - 12) },
      arrowPoints,
    };
  }
  const dx = Math.max(44, Math.abs(to.x - from.x) * 0.45);
  return {
    d: `M ${from.x} ${from.y} C ${from.x + dx} ${from.y}, ${to.x - dx} ${to.y}, ${to.x - 2} ${to.y}`,
    label: { x: Math.round((from.x + to.x) / 2), y: Math.round((from.y + to.y) / 2) },
    arrowPoints,
  };
}

function kindIcon(kind: FlowStepKindShared | undefined): ReiconName {
  switch (kind) {
    case 'object_call':
      return 'bots';
    case 'flow_call':
      return 'flows';
    case 'tool':
      return 'sliders';
    case 'condition':
      return 'chevronRight';
    case 'approval':
      return 'shieldCheck';
    case 'map':
      return 'layers';
    default:
      return 'fileText';
  }
}

function kindLabel(kind: FlowStepKindShared | undefined, lang: MobileLanguage): string {
  switch (kind) {
    case 'object_call':
      return tMobile(lang, 'domain.nav.bot');
    case 'flow_call':
      return tMobile(lang, 'mobile.flows.subFlow');
    case 'tool':
      return tMobile(lang, 'mobile.flows.tool');
    case 'condition':
      return tMobile(lang, 'mobile.flows.check');
    case 'approval':
      return tMobile(lang, 'mobile.flows.approval');
    case 'map':
      return tMobile(lang, 'mobile.flows.batchMap');
    default:
      return tMobile(lang, 'mobile.flows.step2');
  }
}

function statusMeta(
  state: FlowStepExecutionState | undefined,
  lang: MobileLanguage,
): { label: string; tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' } | null {
  if (!state) return null;
  if (state.mapProgress) {
    const mp = state.mapProgress;
    const failedSuffix =
      mp.failed > 0 ? ` · ${tMobile(lang, 'mobile.flows.mapProgressFailed', { failed: mp.failed })}` : '';
    const tone =
      state.status === 'failed'
        ? 'danger'
        : state.status === 'running'
          ? 'accent'
          : mp.failed > 0
            ? 'warning'
            : state.status === 'succeeded' || state.status === 'cached'
              ? 'success'
              : 'neutral';
    return { label: `${mp.completed} / ${mp.total}${failedSuffix}`, tone };
  }
  const iter = state.iteration && state.iteration > 1 ? ` · ×${state.iteration}` : '';
  switch (state.status) {
    case 'running':
      return { label: `${tMobile(lang, 'domain.status.running')}${iter}`, tone: 'accent' };
    case 'waiting_approval':
      return { label: tMobile(lang, 'mobile.flows.approval2'), tone: 'warning' };
    case 'cached':
      return { label: tMobile(lang, 'mobile.flows.cached'), tone: 'success' };
    case 'succeeded':
      return { label: `${tMobile(lang, 'common.action.done')}${iter}`, tone: 'success' };
    case 'failed':
      return { label: tMobile(lang, 'domain.status.failed'), tone: 'danger' };
    case 'cancelled':
      return { label: tMobile(lang, 'domain.status.cancelled'), tone: 'neutral' };
    case 'skipped':
      return { label: tMobile(lang, 'domain.status.skipped'), tone: 'neutral' };
    default:
      return { label: tMobile(lang, 'mobile.flows.pending'), tone: 'neutral' };
  }
}

/**
 * Interactive touch-friendly Visual Flow DAG topology view for TideHand Mobile.
 * Supports one-finger pan, two-finger pinch zoom, directional arrowheads, and live step status.
 */
export const FlowDagCanvas = React.memo(function FlowDagCanvas(props: {
  flow: MobileFlowSummary;
  language: MobileLanguage;
  stepResults?: Record<string, FlowStepExecutionState>;
  selectedStepId?: string;
  canEdit: boolean;
  busy?: boolean;
  fullViewport?: boolean;
  onInteractionChange?: (active: boolean) => void;
  onSelectStep: (step: MobileFlowStepSummary) => void;
  onAddStep?: () => void;
  onTidy?: () => void;
}) {
  const { theme } = useMobileTheme();
  const adaptive = useAdaptiveLayout();
  const defaultInlineHeight = adaptive.isWide ? 520 : 416;
  const [viewportSize, setViewportSize] = useState({
    width: Math.max(340, Math.round(adaptive.width - 32)),
    height: props.fullViewport ? Math.max(500, Math.round(adaptive.height * 0.65)) : defaultInlineHeight,
  });
  const [camera, setCamera] = useState({ x: 16, y: 16, scale: adaptive.isWide ? 0.92 : 0.72 });
  const cameraRef = useRef(camera);
  cameraRef.current = camera;
  const viewportRef = useRef(viewportSize);
  viewportRef.current = viewportSize;
  const onInteractionChangeRef = useRef(props.onInteractionChange);
  onInteractionChangeRef.current = props.onInteractionChange;

  const graph = useMemo(() => {
    const rawSteps: FlowGraphStep[] = (props.flow.steps ?? []).map((s) => ({
      id: s.id,
      title: s.title,
      instruction: s.instruction,
      required: s.required !== false,
      kind: s.kind ?? 'instruction',
      targetBotId: s.targetBotId,
      targetFlowId: s.targetFlowId,
      toolName: s.toolName,
      conditionExpr: s.conditionExpr,
      onTrueStepId: s.onTrueStepId,
      onFalseStepId: s.onFalseStepId,
      approvalPrompt: s.approvalPrompt,
      answerSpec: s.answerSpec,
      maxIterations: s.maxIterations,
      mapSource: s.mapSource,
      mapConcurrency: s.mapConcurrency,
      mapMaxItems: s.mapMaxItems,
      mapErrorPolicy: s.mapErrorPolicy,
      mapItemRetries: s.mapItemRetries,
      mapOutputKey: s.mapOutputKey,
      position: s.position,
    }));
    const resolved = resolveFlowGraph(rawSteps, props.flow.edges);
    const loopIds = detectLoopEdges(resolved.steps, resolved.edges);
    return { ...resolved, loopIds };
  }, [props.flow.steps, props.flow.edges]);

  const stepLookup = useMemo(() => {
    const map = new Map<string, MobileFlowStepSummary>();
    for (const s of props.flow.steps ?? []) map.set(s.id, s);
    return map;
  }, [props.flow.steps]);

  const posMap = useMemo(() => {
    const map = new Map<string, FlowPoint>();
    for (const s of graph.steps) {
      if (s.position) map.set(s.id, s.position);
    }
    return map;
  }, [graph.steps]);

  const bounds = useMemo(() => {
    if (graph.steps.length === 0) {
      return { minX: 0, minY: 0, width: 360, height: 220 };
    }
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const s of graph.steps) {
      const p = s.position ?? { x: 40, y: 40 };
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x + FLOW_NODE_WIDTH);
      maxY = Math.max(maxY, p.y + FLOW_NODE_HEIGHT);
    }
    const pad = 80;
    return {
      minX: minX - pad,
      minY: minY - pad,
      width: Math.max(360, maxX - minX + pad * 2),
      height: Math.max(240, maxY - minY + pad * 2 + 64),
    };
  }, [graph.steps]);

  function fitToView(vw = viewportSize.width, vh = viewportSize.height) {
    if (graph.steps.length === 0 || vw <= 0 || vh <= 0) {
      setCamera({ x: 16, y: 16, scale: 0.78 });
      return;
    }
    const availW = Math.max(120, vw - 24);
    const availH = Math.max(120, vh - 68);
    const maxAutoScale = vw >= 700 ? 1.05 : 0.95;
    const scale = clampScale(Math.min(maxAutoScale, availW / bounds.width, availH / bounds.height));
    const x = Math.round((vw - bounds.width * scale) / 2 - bounds.minX * scale);
    const y = Math.round((vh - 52 - bounds.height * scale) / 2 - bounds.minY * scale);
    setCamera({ x, y, scale });
  }

  const lastFittedRef = useRef<{ flowId: string; stepCount: number; width: number; height: number } | null>(null);

  useEffect(() => {
    const prev = lastFittedRef.current;
    const flowChanged = !prev || prev.flowId !== props.flow.id || prev.stepCount !== graph.steps.length;
    const viewportChangedSignificantly =
      !prev || Math.abs(viewportSize.width - prev.width) > 40 || Math.abs(viewportSize.height - prev.height) > 40;
    if (!flowChanged && !viewportChangedSignificantly) {
      return;
    }
    lastFittedRef.current = {
      flowId: props.flow.id,
      stepCount: graph.steps.length,
      width: viewportSize.width,
      height: viewportSize.height,
    };
    fitToView();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.flow.id, graph.steps.length, viewportSize.width, viewportSize.height]);

  const panStartRef = useRef({ x: 0, y: 0 });
  const pinchStartRef = useRef<{ dist: number; scale: number; x: number; y: number } | null>(null);
  const wasPinchingRef = useRef(false);
  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponder: (evt, gs) =>
          evt.nativeEvent.touches.length >= 2 || Math.abs(gs.dx) > 6 || Math.abs(gs.dy) > 6,
        onPanResponderGrant: (evt) => {
          panStartRef.current = { x: cameraRef.current.x, y: cameraRef.current.y };
          pinchStartRef.current = null;
          wasPinchingRef.current = false;
          if (evt.nativeEvent.touches.length >= 2) {
            const [t1, t2] = evt.nativeEvent.touches;
            if (t1 && t2) {
              const dist = Math.hypot(t2.pageX - t1.pageX, t2.pageY - t1.pageY);
              wasPinchingRef.current = true;
              pinchStartRef.current = {
                dist: Math.max(1, dist),
                scale: cameraRef.current.scale,
                x: cameraRef.current.x,
                y: cameraRef.current.y,
              };
            }
          }
          onInteractionChangeRef.current?.(true);
        },
        onPanResponderMove: (evt, gs) => {
          const touches = evt.nativeEvent.touches;
          if (touches.length >= 2) {
            const [t1, t2] = touches;
            if (t1 && t2) {
              const dist = Math.hypot(t2.pageX - t1.pageX, t2.pageY - t1.pageY);
              wasPinchingRef.current = true;
              if (!pinchStartRef.current) {
                pinchStartRef.current = {
                  dist: Math.max(1, dist),
                  scale: cameraRef.current.scale,
                  x: cameraRef.current.x,
                  y: cameraRef.current.y,
                };
                return;
              }
              const nextScale = clampScale(pinchStartRef.current.scale * (dist / pinchStartRef.current.dist));
              const ratio = nextScale / pinchStartRef.current.scale;
              const cx = viewportRef.current.width / 2;
              const cy = (viewportRef.current.height - 48) / 2;
              setCamera({
                scale: nextScale,
                x: Math.round(cx - (cx - pinchStartRef.current.x) * ratio),
                y: Math.round(cy - (cy - pinchStartRef.current.y) * ratio),
              });
            }
            return;
          }
          // Re-anchor pan origin when lifting one finger after a pinch so the canvas never snaps back
          if (wasPinchingRef.current || pinchStartRef.current) {
            pinchStartRef.current = null;
            wasPinchingRef.current = false;
            panStartRef.current = {
              x: cameraRef.current.x - gs.dx,
              y: cameraRef.current.y - gs.dy,
            };
            return;
          }
          setCamera((prev) => ({
            ...prev,
            x: Math.round(panStartRef.current.x + gs.dx),
            y: Math.round(panStartRef.current.y + gs.dy),
          }));
        },
        onPanResponderRelease: () => {
          pinchStartRef.current = null;
          wasPinchingRef.current = false;
          onInteractionChangeRef.current?.(false);
        },
        onPanResponderTerminate: () => {
          pinchStartRef.current = null;
          wasPinchingRef.current = false;
          onInteractionChangeRef.current?.(false);
        },
      }),
    [],
  );

  function handleLayout(e: LayoutChangeEvent) {
    const { width, height } = e.nativeEvent.layout;
    if (Math.abs(width - viewportSize.width) > 4 || Math.abs(height - viewportSize.height) > 4) {
      setViewportSize({ width, height });
    }
  }

  function zoomBy(delta: number) {
    setCamera((prev) => {
      const nextScale = clampScale(Math.round((prev.scale + delta) * 20) / 20);
      const ratio = nextScale / prev.scale;
      const cx = viewportSize.width / 2;
      const cy = (viewportSize.height - 48) / 2;
      return {
        scale: nextScale,
        x: Math.round(cx - (cx - prev.x) * ratio),
        y: Math.round(cy - (cy - prev.y) * ratio),
      };
    });
  }

  const edgesWithGeom = useMemo(() => {
    return graph.edges
      .map((edge: FlowEdge) => {
        const fromPos = posMap.get(edge.from);
        const toPos = posMap.get(edge.to);
        if (!fromPos || !toPos) return null;
        const isLoop = graph.loopIds.has(edge.id);
        const geom = buildSvgEdge(outputPort(fromPos, edge.branch), inputPort(toPos), isLoop);
        const srcState = props.stepResults?.[edge.from];
        const isActive =
          srcState &&
          (srcState.status === 'succeeded' || srcState.status === 'cached') &&
          (!edge.branch || srcState.branch === edge.branch);
        return { edge, isLoop, geom, isActive };
      })
      .filter((item): item is NonNullable<typeof item> => Boolean(item));
  }, [graph.edges, graph.loopIds, posMap, props.stepResults]);

  const svgOriginX = bounds.minX;
  const svgOriginY = bounds.minY;

  return (
    <View
      style={[
        styles.container,
        props.fullViewport ? styles.fullViewportContainer : { height: defaultInlineHeight },
        {
          backgroundColor: theme.colors.background,
          borderColor: theme.colors.border,
        },
      ]}
      onLayout={handleLayout}
    >
      <View style={styles.viewport} {...panResponder.panHandlers}>
        <View
          style={{
            position: 'absolute',
            left: 0,
            top: 0,
            width: bounds.width,
            height: bounds.height,
            transform: [{ translateX: camera.x }, { translateY: camera.y }, { scale: camera.scale }],
            transformOrigin: 'left top',
          }}
        >
          <Svg
            width={bounds.width}
            height={bounds.height}
            viewBox={`${svgOriginX} ${svgOriginY} ${bounds.width} ${bounds.height}`}
            style={{
              position: 'absolute',
              left: svgOriginX,
              top: svgOriginY,
            }}
            pointerEvents="none"
          >
            {edgesWithGeom.map(({ edge, isLoop, geom, isActive }) => {
              const stroke = isActive
                ? theme.colors.accent
                : edge.branch === 'yes'
                  ? theme.colors.success
                  : edge.branch === 'no'
                    ? theme.colors.warning
                    : theme.colors.fieldBorder;
              return (
                <React.Fragment key={edge.id}>
                  <Path
                    d={geom.d}
                    fill="none"
                    stroke={stroke}
                    strokeWidth={isActive ? 2.6 : 2}
                    strokeDasharray={isLoop ? '6,4' : undefined}
                    strokeLinecap="round"
                  />
                  <Polygon points={geom.arrowPoints} fill={stroke} />
                </React.Fragment>
              );
            })}
          </Svg>

          {edgesWithGeom
            .filter(({ edge, isLoop }) => edge.branch || isLoop)
            .map(({ edge, isLoop, geom }) => {
              const label = isLoop
                ? edge.branch === 'yes'
                  ? tMobile(props.language, 'mobile.flows.yesLoop')
                  : edge.branch === 'no'
                    ? tMobile(props.language, 'mobile.flows.noLoop')
                    : tMobile(props.language, 'mobile.flows.loop')
                : edge.branch === 'yes'
                  ? tMobile(props.language, 'common.state.yes')
                  : tMobile(props.language, 'common.state.no');
              const fg =
                edge.branch === 'yes'
                  ? theme.colors.successFg
                  : edge.branch === 'no'
                    ? theme.colors.warningFg
                    : theme.colors.muted;
              const border =
                edge.branch === 'yes'
                  ? theme.colors.success
                  : edge.branch === 'no'
                    ? theme.colors.warning
                    : theme.colors.fieldBorder;
              return (
                <View
                  key={`lbl-${edge.id}`}
                  pointerEvents="none"
                  style={[
                    styles.edgeLabel,
                    {
                      left: geom.label.x - 28,
                      top: geom.label.y - 10,
                      backgroundColor: theme.colors.raised,
                      borderColor: border,
                    },
                  ]}
                >
                  <Text style={{ color: fg, fontSize: 10.5, fontWeight: '600' }} numberOfLines={1}>
                    {label}
                  </Text>
                </View>
              );
            })}

          {graph.steps.map((step) => {
            const pos = step.position ?? { x: 40, y: 40 };
            const state = props.stepResults?.[step.id];
            const status = statusMeta(state, props.language);
            const selected = props.selectedStepId === step.id;
            const summaryStep = stepLookup.get(step.id) ?? {
              id: step.id,
              title: step.title,
              instruction: step.instruction,
              required: step.required,
              kind: step.kind,
            };

            const borderColor = selected
              ? theme.colors.accent
              : state?.status === 'running'
                ? theme.colors.accent
                : state?.status === 'succeeded' || state?.status === 'cached'
                  ? theme.colors.success
                  : state?.status === 'failed'
                    ? theme.colors.danger
                    : state?.status === 'waiting_approval'
                      ? theme.colors.warning
                      : theme.colors.fieldBorder;

            const statusColors =
              status?.tone === 'accent'
                ? { bg: theme.colors.accentWash, fg: theme.colors.accent }
                : status?.tone === 'success'
                  ? { bg: theme.colors.successBg, fg: theme.colors.successFg }
                  : status?.tone === 'warning'
                    ? { bg: theme.colors.warningBg, fg: theme.colors.warningFg }
                    : status?.tone === 'danger'
                      ? { bg: theme.colors.dangerBg, fg: theme.colors.dangerFg }
                      : { bg: theme.colors.quiet, fg: theme.colors.muted };

            const previewText =
              step.kind === 'condition' && step.conditionExpr
                ? step.conditionExpr
                : step.kind === 'approval' && step.approvalPrompt
                  ? step.approvalPrompt
                  : step.instruction;

            return (
              <Pressable
                key={step.id}
                onPress={() => props.onSelectStep(summaryStep)}
                style={[
                  styles.nodeCard,
                  {
                    left: pos.x,
                    top: pos.y,
                    width: FLOW_NODE_WIDTH,
                    minHeight: FLOW_NODE_HEIGHT,
                    backgroundColor: theme.colors.raised,
                    borderColor,
                    borderWidth: selected ? 2 : 1,
                    opacity: state?.status === 'skipped' ? 0.56 : 1,
                  },
                ]}
              >
                <View style={styles.nodeHead}>
                  <Reicon
                    name={kindIcon(step.kind)}
                    color={selected || state?.status === 'running' ? theme.colors.accent : theme.colors.muted}
                    size={16}
                    boxSize={20}
                  />
                  <Text
                    style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '600', flex: 1 }}
                    numberOfLines={1}
                  >
                    {step.title?.trim() || step.id}
                  </Text>
                  {status ? (
                    <View style={[styles.statusChip, { backgroundColor: statusColors.bg }]}>
                      <Text style={{ color: statusColors.fg, fontSize: 10.5, fontWeight: '600' }} numberOfLines={1}>
                        {status.label}
                      </Text>
                    </View>
                  ) : null}
                </View>

                <Text style={{ color: theme.colors.muted, fontSize: 12, lineHeight: 17 }} numberOfLines={2}>
                  {previewText || tMobile(props.language, 'mobile.flows.tapToConfigureStep')}
                </Text>

                <View style={styles.nodeMetaRow}>
                  <View style={[styles.metaChip, { backgroundColor: theme.colors.quiet }]}>
                    <Text style={{ color: theme.colors.muted, fontSize: 10.5, fontWeight: '500' }}>
                      {kindLabel(step.kind, props.language)}
                    </Text>
                  </View>
                  {step.answerSpec ? (
                    <View style={[styles.metaChip, { backgroundColor: theme.colors.quiet }]}>
                      <Text style={{ color: theme.colors.muted, fontSize: 10.5, fontWeight: '500' }}>
                        {tMobile(props.language, 'mobile.flows.typed')}
                      </Text>
                    </View>
                  ) : null}
                  {step.maxIterations ? (
                    <View style={[styles.metaChip, { backgroundColor: theme.colors.quiet }]}>
                      <Text style={{ color: theme.colors.muted, fontSize: 10.5, fontWeight: '500' }}>
                        {`Max ${step.maxIterations}×`}
                      </Text>
                    </View>
                  ) : null}
                </View>
              </Pressable>
            );
          })}
        </View>
      </View>

      {/* Compact Bottom Floating Pill Toolbar (canvas-only controls; lifecycle stays in ··· menu) */}
      <View
        style={[
          styles.toolbarWrap,
          {
            backgroundColor: theme.colors.raised,
            borderColor: theme.colors.fieldBorder,
          },
        ]}
      >
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.toolbarScroll}>
          {props.canEdit && props.onAddStep ? (
            <Pressable
              disabled={props.busy}
              onPress={props.onAddStep}
              style={[styles.toolBtn, { backgroundColor: theme.colors.action }]}
            >
              <Text style={{ color: theme.colors.onAction, fontSize: 12, fontWeight: '600' }}>
                {tMobile(props.language, 'mobile.flows.step3')}
              </Text>
            </Pressable>
          ) : null}

          {props.canEdit && props.onTidy ? (
            <Pressable disabled={props.busy} onPress={props.onTidy} style={styles.toolBtn}>
              <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '500' }}>
                {tMobile(props.language, 'mobile.flows.tidy')}
              </Text>
            </Pressable>
          ) : null}

          <Pressable onPress={() => zoomBy(-0.15)} style={styles.toolBtn}>
            <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '600' }}>−</Text>
          </Pressable>
          <Text style={{ color: theme.colors.muted, fontSize: 11.5, minWidth: 36, textAlign: 'center' }}>
            {`${Math.round(camera.scale * 100)}%`}
          </Text>
          <Pressable onPress={() => zoomBy(0.15)} style={styles.toolBtn}>
            <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '600' }}>+</Text>
          </Pressable>
          <Pressable onPress={() => fitToView()} style={styles.toolBtn}>
            <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '500' }}>
              {tMobile(props.language, 'mobile.flows.fit')}
            </Text>
          </Pressable>
        </ScrollView>
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  container: {
    height: 416,
    borderRadius: 16,
    borderWidth: 1,
    overflow: 'hidden',
    position: 'relative',
  },
  fullViewportContainer: {
    flex: 1,
    height: undefined,
    minHeight: 460,
    borderRadius: 18,
  },
  viewport: {
    flex: 1,
    overflow: 'hidden',
  },
  edgeLabel: {
    position: 'absolute',
    minWidth: 56,
    height: 20,
    paddingHorizontal: 8,
    borderRadius: 999,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  nodeCard: {
    position: 'absolute',
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
    gap: 8,
  },
  nodeHead: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  statusChip: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 999,
  },
  nodeMetaRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    marginTop: 'auto',
  },
  metaChip: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 999,
  },
  toolbarWrap: {
    position: 'absolute',
    left: 12,
    right: 12,
    bottom: 10,
    borderRadius: 999,
    borderWidth: 1,
    paddingVertical: 4,
    paddingHorizontal: 6,
  },
  toolbarScroll: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  toolBtn: {
    height: 28,
    paddingHorizontal: 10,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
