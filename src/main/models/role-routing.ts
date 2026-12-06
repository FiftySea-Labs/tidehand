import type { ModelSelection, Execution, Store } from '../../shared/host';
import { parseSelection, resolve, TABLE } from './routes';
import type { Route } from './types';

/**
 * Resolves role-based dispatch routes for auxiliary tasks (`memory_review`) and
 * subagent calls (`object_call`). Supports cross-connection routing so users can
 * assign lightweight/local/cost-optimized providers independently from the
 * primary conversation connection.
 */
export function roleRoute(store: Store, _configured: ModelSelection, execution: Execution): Route | undefined {
  const { run, prepared } = execution;
  const settings = store.get(TABLE.settings, 'role-defaults');
  if (!settings || run.request.modelOverride) return;
  const isAuxiliary =
    run.request.trigger === 'memory_review' ||
    run.request.trigger === 'memory_curation' ||
    run.request.trigger === 'flow_retrospective';
  const isChild = run.request.trigger === 'object_call';
  if (!isAuxiliary && !isChild) return;
  const slots: unknown[] = isAuxiliary
    ? Array.isArray(settings.auxiliary)
      ? settings.auxiliary
      : []
    : [settings.subagent];
  if (!slots.some(Boolean)) return;

  const candidates: Route['candidates'] = [];
  const unique = new Set<string>();
  for (const value of slots) {
    if (!value) continue;
    try {
      const selection = parseSelection(value);
      const result = resolve(store, selection, { allowFreshRoute: false, tools: prepared.requiresTools });
      for (const item of result.candidates) {
        if (item.status !== 'eligible' || !item.connection || !item.model) continue;
        const dedupeKey = `${item.connection.id}:${item.model.modelId}`;
        if (unique.has(dedupeKey)) continue;
        unique.add(dedupeKey);
        candidates.push({
          connectionId: item.connection.id,
          modelId: item.model.modelId,
          enabled: true,
        });
      }
    } catch {
      // Ignore invalid or unavailable role-routing slot candidates and try remaining slots.
    }
  }
  if (!candidates.length) return;
  return {
    id: isAuxiliary ? 'auxiliary-dispatch' : 'subagent-dispatch',
    version: settings.version ?? 0,
    name: isAuxiliary ? 'Auxiliary models' : 'Subagent',
    kind: 'modelRoute',
    strategy: 'order',
    candidates,
    enabled: true,
    autoFallback: true,
  };
}
