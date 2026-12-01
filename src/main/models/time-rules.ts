import { HostError } from '../../shared/host';
import type { RouteWindow } from '../../shared/model-routing';
import { record, type Route } from './types';

const maxDepth = 8;

export function parseWindows(input: unknown, routeId: string, routes: Route[]): RouteWindow[] {
  if (!Array.isArray(input) || input.length > 8) throw new HostError('MODEL_ROUTE_WINDOW_INVALID');
  const hour = (value: unknown): value is number =>
    typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < 24;
  const windows = input.map((raw) => {
    const { start, end, days, routeId: target } = record(raw);
    if (
      !hour(start) ||
      !hour(end) ||
      start === end ||
      typeof target !== 'string' ||
      !routes.some((route) => route.id === target && route.kind === 'modelRoute' && !route.removed) ||
      !Array.isArray(days) ||
      days.some((day) => !Number.isInteger(day) || day < 0 || day > 6)
    ) {
      throw new HostError('MODEL_ROUTE_WINDOW_INVALID');
    }
    const unique = [...new Set<number>(days)].sort((a, b) => a - b);
    return { start, end, days: unique.length === 7 ? [] : unique, routeId: target };
  });
  const graph = new Map(routes.map((route) => [route.id, route.windows ?? []]));
  graph.set(routeId, windows);
  const visiting = new Set<string>();
  const depths = new Map<string, number>();
  function depth(id: string): number {
    const cached = depths.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id) || visiting.size >= maxDepth) throw new HostError('MODEL_ROUTE_WINDOW_CYCLE');
    visiting.add(id);
    const result = 1 + Math.max(0, ...(graph.get(id) ?? []).map((window) => depth(window.routeId)));
    if (result > maxDepth) throw new HostError('MODEL_ROUTE_WINDOW_CYCLE');
    visiting.delete(id);
    depths.set(id, result);
    return result;
  }
  for (const id of graph.keys()) depth(id);
  return windows;
}

export function matchesWindow(rule: RouteWindow, now: Date): boolean {
  const hour = now.getHours();
  const day = now.getDay();
  if (rule.start < rule.end)
    return hour >= rule.start && hour < rule.end && (!rule.days.length || rule.days.includes(day));
  if (hour >= rule.start) return !rule.days.length || rule.days.includes(day);
  return hour < rule.end && (!rule.days.length || rule.days.includes((day + 6) % 7));
}

export function effectiveRoute(root: Route, routes: Route[], now: Date): Route {
  let current = root;
  const visited = new Set<string>([root.id]);
  while (visited.size < maxDepth) {
    const rule = current.windows?.find((window) => matchesWindow(window, now));
    const next = rule
      ? routes.find((route) => route.id === rule.routeId && route.enabled && route.kind === 'modelRoute')
      : undefined;
    if (!next) break;
    if (visited.has(next.id)) return root;
    visited.add(next.id);
    current = next;
  }
  return current;
}
