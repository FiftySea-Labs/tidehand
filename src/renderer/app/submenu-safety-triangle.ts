export interface Point2D {
  readonly x: number;
  readonly y: number;
}

function cross(a: Point2D, b: Point2D, c: Point2D): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

/**
 * Tests whether `point` lies inside (or on the boundary of) the safety triangle
 * formed by the pointer's departure point `departure` and the top/bottom endpoints
 * of the submenu edge facing the parent menu item.
 */
export function isPointInSafetyTriangle(
  point: Point2D,
  departure: Point2D,
  submenuEdgeTop: Point2D,
  submenuEdgeBottom: Point2D,
): boolean {
  const d1 = cross(point, departure, submenuEdgeTop);
  const d2 = cross(point, submenuEdgeTop, submenuEdgeBottom);
  const d3 = cross(point, submenuEdgeBottom, departure);
  const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNeg && hasPos);
}
