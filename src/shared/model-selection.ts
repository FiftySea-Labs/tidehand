import type { ModelSelection } from './host';

/**
 * Compares two ModelSelection objects structurally (ignoring undefined optional flags).
 */
export function selectionsEqual(a: ModelSelection | undefined, b: ModelSelection | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (a.kind !== b.kind) return false;
  if ((a.effort ?? '') !== (b.effort ?? '')) return false;
  if ((a.fast === true) !== (b.fast === true)) return false;
  if (a.kind === 'direct' && b.kind === 'direct') {
    return a.connectionId === b.connectionId && a.modelId === b.modelId;
  }
  if (a.kind === 'providerRoute' && b.kind === 'providerRoute') {
    return a.routeId === b.routeId && a.modelKey === b.modelKey;
  }
  if (a.kind === 'modelRoute' && b.kind === 'modelRoute') {
    return a.routeId === b.routeId;
  }
  return false;
}
