import {
  FLOW_NODE_HEIGHT,
  FLOW_NODE_WIDTH,
  type FlowBranch,
  type FlowPoint,
  type FlowViewport,
} from '../../../../shared/flow-graph';

export const MIN_ZOOM = 0.35;
export const MAX_ZOOM = 1.85;

export function clampZoom(scale: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, scale));
}

export function screenToWorld(clientX: number, clientY: number, rect: DOMRect, vp: FlowViewport): FlowPoint {
  return {
    x: (clientX - rect.left - vp.x) / vp.scale,
    y: (clientY - rect.top - vp.y) / vp.scale,
  };
}

/**
 * Computes a clean centered fit-to-view camera covering all placed nodes.
 */
export function computeFitViewport(
  positions: readonly FlowPoint[],
  viewWidth: number,
  viewHeight: number,
  padding = 64,
): FlowViewport {
  if (positions.length === 0 || viewWidth <= 0 || viewHeight <= 0) {
    return { x: 48, y: 48, scale: 1 };
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of positions) {
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x + FLOW_NODE_WIDTH);
    maxY = Math.max(maxY, p.y + FLOW_NODE_HEIGHT);
  }
  const contentW = Math.max(1, maxX - minX);
  const contentH = Math.max(1, maxY - minY);
  const availW = Math.max(160, viewWidth - padding * 2);
  const availH = Math.max(160, viewHeight - padding * 2 - 64);
  const scale = clampZoom(Math.min(1, availW / contentW, availH / contentH));
  const x = Math.round((viewWidth - contentW * scale) / 2 - minX * scale);
  const y = Math.round((viewHeight - 48 - contentH * scale) / 2 - minY * scale);
  return { x, y, scale };
}

export function outputPortPoint(nodePos: FlowPoint, branch?: FlowBranch, nodeHeight = FLOW_NODE_HEIGHT): FlowPoint {
  const yOffset =
    branch === 'yes'
      ? Math.round(nodeHeight * 0.34)
      : branch === 'no'
        ? Math.round(nodeHeight * 0.72)
        : Math.round(nodeHeight * 0.5);
  return { x: nodePos.x + FLOW_NODE_WIDTH, y: nodePos.y + yOffset };
}

export function inputPortPoint(nodePos: FlowPoint, nodeHeight = FLOW_NODE_HEIGHT): FlowPoint {
  return { x: nodePos.x, y: nodePos.y + Math.round(nodeHeight * 0.5) };
}

/**
 * Computes an SVG cubic Bezier path and label midpoint for forward edges and loop back-edges.
 */
export function buildEdgePath(from: FlowPoint, to: FlowPoint, isLoop: boolean): { d: string; labelPos: FlowPoint } {
  if (isLoop || to.x < from.x - 24) {
    // Route loop back-edges cleanly beneath both nodes so they never cross node headers.
    const dropY = Math.max(from.y, to.y) + 88;
    const c1x = from.x + 64;
    const c2x = to.x - 64;
    const d = `M ${from.x} ${from.y} C ${c1x} ${dropY}, ${c2x} ${dropY}, ${to.x} ${to.y}`;
    return {
      d,
      labelPos: { x: Math.round((from.x + to.x) / 2), y: Math.round(dropY - 12) },
    };
  }
  const dx = Math.max(48, Math.abs(to.x - from.x) * 0.45);
  const d = `M ${from.x} ${from.y} C ${from.x + dx} ${from.y}, ${to.x - dx} ${to.y}, ${to.x} ${to.y}`;
  return {
    d,
    labelPos: { x: Math.round((from.x + to.x) / 2), y: Math.round((from.y + to.y) / 2) },
  };
}
