import { realpathSync, statSync } from 'node:fs';
import type { Data, Item, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { isWithinWorkspace } from '../policy/sensitive-paths';
import type { Connection } from './types';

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

/**
 * Projects active non-rule directory grants for an executor into read-only and
 * writable directory lists after verifying realpath and `dev:ino` `resourceIdentity`.
 * Any read-only directory already covered by a writable grant or `workspacePath` is excluded.
 */
export function collectVerifiedGrantedDirs(
  store: Store,
  executor: { kind: string; id: string },
  nowMs = Date.now(),
  workspacePath?: string,
): { readOnlyDirs: string[]; writableDirs: string[] } {
  const rawReadOnlyDirs = new Set<string>();
  const writableDirsSet = new Set<string>();
  for (const grant of store.list<
    Item & {
      executor?: { kind?: string; id?: string };
      toolName?: string;
      resourcePath?: string;
      resourceIdentity?: string;
      access?: string;
      ruleId?: string;
      purpose?: string;
      revoked?: boolean;
      expiresAt?: number;
    }
  >(STORE_TABLES.grants)) {
    if (grant.revoked === true) continue;
    if (typeof grant.expiresAt === 'number' && grant.expiresAt <= nowMs) continue;
    if (grant.ruleId || grant.purpose) continue;
    if (grant.executor?.kind !== executor.kind || grant.executor?.id !== executor.id) continue;
    const dir = typeof grant.resourcePath === 'string' ? grant.resourcePath.trim() : '';
    if (!dir) continue;
    let realDir: string;
    try {
      realDir = realpathSync(dir);
      const st = statSync(realDir, { bigint: true });
      if (!st.isDirectory()) continue;
      if (typeof grant.resourceIdentity === 'string' && grant.resourceIdentity.trim()) {
        if (`${String(st.dev)}:${String(st.ino)}` !== grant.resourceIdentity.trim()) continue;
      }
    } catch {
      continue;
    }
    if (grant.toolName === 'write_file' && grant.access === 'write') {
      writableDirsSet.add(realDir);
    } else if (grant.toolName === 'read_file' || grant.access === 'read') {
      rawReadOnlyDirs.add(realDir);
    }
  }
  const writableDirs = [...writableDirsSet];
  const readOnlyDirs = [...rawReadOnlyDirs].filter(
    (ro) =>
      (!workspacePath || !isWithinWorkspace(ro, workspacePath)) && !writableDirs.some((w) => isWithinWorkspace(ro, w)),
  );
  return { readOnlyDirs, writableDirs };
}
