import {
  createMultiHostPool as createSharedMultiHostPool,
  MAX_PAIRED_HOSTS,
  SECONDARY_HOST_STAGGER_MS,
  type HostPoolConnectionHandle,
  type HostPoolEntryState as SharedHostPoolEntryState,
  type HostPoolProfile,
  type MultiHostPoolOptions,
} from '@tidehand/remote-client';
import type { MobileAttentionItem } from '../attention/attentionStore';

export {
  MAX_PAIRED_HOSTS,
  SECONDARY_HOST_STAGGER_MS,
  type HostPoolConnectionHandle,
  type HostPoolProfile,
  type MultiHostPoolOptions,
};

export type HostPoolEntryState = SharedHostPoolEntryState<MobileAttentionItem>;

/**
 * Mobile multi-host connection pool backed by shared `@tidehand/remote-client` (M08 / M19).
 */
export function createMultiHostPool(options: MultiHostPoolOptions) {
  return createSharedMultiHostPool<MobileAttentionItem>(options);
}

export type MultiHostPool = ReturnType<typeof createMultiHostPool>;
