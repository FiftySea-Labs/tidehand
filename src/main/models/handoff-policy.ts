import type { CrossProviderHandoffPolicy, Store } from '../../shared/host';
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
