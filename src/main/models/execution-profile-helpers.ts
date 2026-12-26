import type { Data, Store } from '../../shared/host';
import { collectVerifiedGrantedDirs } from '../policy/granted-dirs';
import type { Connection } from './types';

export { collectVerifiedGrantedDirs };

export interface DispatchConnectionAvailability {
  getUnavailableConnectionIds?: () => Iterable<string>;
  getRevokedConnectionIds?: () => Iterable<string>;
}

const OFFLINE_CONNECTION_ERROR_CODES = new Set(['HOST_OFFLINE', 'PEER_OFFLINE', 'MODEL_HOST_OFFLINE']);
const REVOKED_CONNECTION_ERROR_CODES = new Set(['MODEL_ACCESS_REVOKED', 'DEVICE_REVOKED', 'ACCESS_REVOKED']);

/**
 * Computes live offline/unavailable and access-revoked connection ID sets from
 * persisted connection state (`enabled`, `authStatus`, `error`), run metadata,
 * and optional runtime availability hooks so `routes.resolve(...)` failover runs
 * against authoritative production state.
 */
export function collectConnectionAvailabilityState(
  store: Store,
  preparedMetadata?: Data,
  availability?: DispatchConnectionAvailability,
  runtimeUnavailable?: ReadonlySet<string>,
  runtimeRevoked?: ReadonlySet<string>,
  connectionTable = 'model_connections',
): { unavailableConnectionIds: Set<string>; revokedConnectionIds: Set<string> } {
  const unavailableConnectionIds = new Set<string>(runtimeUnavailable);
  const revokedConnectionIds = new Set<string>(runtimeRevoked);

  for (const conn of store.list<Connection>(connectionTable)) {
    if (conn.removed || conn.enabled === false) continue;
    const errCode = typeof conn.error === 'string' ? conn.error.trim() : '';
    if (!errCode) continue;
    if (REVOKED_CONNECTION_ERROR_CODES.has(errCode)) {
      revokedConnectionIds.add(conn.id);
      continue;
    }
    if (OFFLINE_CONNECTION_ERROR_CODES.has(errCode)) {
      unavailableConnectionIds.add(conn.id);
    }
  }

  for (const [list, target] of [
    [preparedMetadata?.unavailableConnectionIds, unavailableConnectionIds],
    [preparedMetadata?.revokedConnectionIds, revokedConnectionIds],
  ] as const) {
    if (Array.isArray(list)) {
      for (const id of list) {
        if (typeof id === 'string' && id.trim()) target.add(id.trim());
      }
    }
  }
  if (availability?.getUnavailableConnectionIds) {
    for (const id of availability.getUnavailableConnectionIds()) {
      if (typeof id === 'string' && id.trim()) unavailableConnectionIds.add(id.trim());
    }
  }
  if (availability?.getRevokedConnectionIds) {
    for (const id of availability.getRevokedConnectionIds()) {
      if (typeof id === 'string' && id.trim()) revokedConnectionIds.add(id.trim());
    }
  }
  return { unavailableConnectionIds, revokedConnectionIds };
}
