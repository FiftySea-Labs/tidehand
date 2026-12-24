import { pointInSafetyTriangle, type Point2D } from '../ui/menu-safety-triangle';

export type { Point2D };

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
  return pointInSafetyTriangle(point, departure, submenuEdgeTop, submenuEdgeBottom);
}
