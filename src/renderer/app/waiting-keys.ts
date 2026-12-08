import {
  deriveEntityAttentionMap,
  type EntityAttentionEntry,
  type UnifiedInboxSnapshot,
} from '@tidehand/remote-protocol';
import type { Run } from '../../shared/host';
import type { AttentionItem } from '../features/operations/live-types';

export interface ComputeEntityAttentionInput {
  desktop: boolean;
  inbox: UnifiedInboxSnapshot | undefined;
  attentions: readonly AttentionItem[];
  runs: readonly Run[];
  isPendingAttention: (item: AttentionItem) => boolean;
}

/**
 * Derives the per-entity attention map (`bot:<id>`, `group:<id>`, `flow:<id>`) from
 * `UnifiedInboxSnapshot` (`decide` + `fix`), with legacy fallback to pending `attentions`.
 */
export function computeEntityAttentionMap(
  input: ComputeEntityAttentionInput,
): ReadonlyMap<string, EntityAttentionEntry> {
  if (!input.desktop) return new Map();
  return deriveEntityAttentionMap({
    inbox: input.inbox,
    attentions: input.attentions,
    runs: input.runs,
    isPendingAttention: (item) => input.isPendingAttention(item as AttentionItem),
    includeFixTier: true,
  });
}

/**
 * Compatibility helper returning the set of entity keys currently promoted into the
 * "Needs attention" section (`decide` + `fix`).
 */
export function computeWaitingEntityKeys(input: ComputeEntityAttentionInput): ReadonlySet<string> {
  const map = computeEntityAttentionMap(input);
  return new Set(map.keys());
}
