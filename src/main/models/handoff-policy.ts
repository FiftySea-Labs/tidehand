import type { CrossProviderHandoffPolicy, ModelSelection, Store } from '../../shared/host';
import { TABLE } from './routes';

export const HANDOFF_POLICIES: ReadonlySet<CrossProviderHandoffPolicy> = new Set<CrossProviderHandoffPolicy>([
  'ask_on_cross_provider',
  'trust_configured_routes',
  'strict_always_ask',
]);

export function readCrossProviderHandoffPolicy(store: Store): CrossProviderHandoffPolicy {
  const saved = store.get(TABLE.settings, 'handoff-policy');
  const raw = saved?.policy;
  if (typeof raw === 'string' && HANDOFF_POLICIES.has(raw as CrossProviderHandoffPolicy)) {
    return raw as CrossProviderHandoffPolicy;
  }
  return 'ask_on_cross_provider';
}

/**
 * Reads only an explicitly persisted workspace default selection (`bot-default` / `default`)
 * without falling back to `automaticDefault(store)`. Used to distinguish intentional owner
 * default selections from silent automatic provider drift when evaluating `model_handoff`.
 */
export function savedDefaultSelection(store: Store, scope: 'flow' | 'bot' = 'flow'): ModelSelection | undefined {
  const flow = store.get(TABLE.settings, 'default')?.selection as ModelSelection | undefined;
  if (scope === 'flow') return flow;
  const bot = store.get(TABLE.settings, 'bot-default');
  return bot ? (bot.selection as ModelSelection | undefined) : flow;
}
