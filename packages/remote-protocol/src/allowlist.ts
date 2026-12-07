/**
 * Default-deny remote action allowlist views derived exclusively from
 * `REMOTE_ACTION_CONTRACTS` in `./action-contracts.ts` (single source of truth).
 *
 * Any host action not listed in `REMOTE_ACTION_CONTRACTS` (or whose negotiated
 * capability is absent) is rejected with `REMOTE_ACTION_NOT_ALLOWED`.
 */
import {
  DEFAULT_REMOTE_RPC_TIMEOUT_MS,
  REMOTE_ACTION_CONTRACTS,
  REMOTE_DENIED_DESKTOP_ACTIONS,
  resolveRemoteActionContract,
} from './action-contracts';

export { DEFAULT_REMOTE_RPC_TIMEOUT_MS, REMOTE_DENIED_DESKTOP_ACTIONS };

const ALL_CONTRACT_ENTRIES = Object.values(REMOTE_ACTION_CONTRACTS);

/** Tier A: P0 read-only actions (derived from `REMOTE_ACTION_CONTRACTS`). */
export const REMOTE_READ_ACTIONS: readonly string[] = Object.freeze(
  ALL_CONTRACT_ENTRIES.filter((c) => c.access === 'remote_read').map((c) => c.action),
);

/** Tier B: P0 controlled write actions (derived from `REMOTE_ACTION_CONTRACTS`). */
export const REMOTE_WRITE_ACTIONS: readonly string[] = Object.freeze(
  ALL_CONTRACT_ENTRIES.filter((c) => c.access === 'remote_write').map((c) => c.action),
);

/** Tier C: P1 capability-gated actions (derived from `REMOTE_ACTION_CONTRACTS`). */
export const REMOTE_CAPABILITY_ACTIONS: Readonly<Record<string, { capability: string; kind: 'read' | 'write' }>> =
  Object.freeze(
    Object.fromEntries(
      ALL_CONTRACT_ENTRIES.filter((c) => c.access === 'remote_capability' && c.capability).map((c) => [
        c.action,
        { capability: c.capability!, kind: c.kind },
      ]),
    ),
  );

export const REMOTE_READ_ACTION_SET: ReadonlySet<string> = new Set(REMOTE_READ_ACTIONS);
export const REMOTE_WRITE_ACTION_SET: ReadonlySet<string> = new Set(REMOTE_WRITE_ACTIONS);
export const REMOTE_ACTION_ALLOWLIST: ReadonlySet<string> = new Set([...REMOTE_READ_ACTIONS, ...REMOTE_WRITE_ACTIONS]);

/** Read-only list actions eligible for per-device single-flight coalescing (derived from `REMOTE_ACTION_CONTRACTS`). */
export const COALESCABLE_READ_ACTIONS: ReadonlySet<string> = new Set(
  ALL_CONTRACT_ENTRIES.filter((c) => c.coalescable).map((c) => c.action),
);

/** Per-action timeout overrides (ms) differing from `DEFAULT_REMOTE_RPC_TIMEOUT_MS` (derived from `REMOTE_ACTION_CONTRACTS`). */
export const REMOTE_ACTION_TIMEOUT_MS: Readonly<Record<string, number>> = Object.freeze(
  Object.fromEntries(
    ALL_CONTRACT_ENTRIES.filter((c) => c.timeoutMs !== DEFAULT_REMOTE_RPC_TIMEOUT_MS).map((c) => [
      c.action,
      c.timeoutMs,
    ]),
  ),
);

export function getRemoteActionTimeoutMs(action: string): number {
  return Object.hasOwn(REMOTE_ACTION_CONTRACTS, action)
    ? REMOTE_ACTION_CONTRACTS[action]!.timeoutMs
    : DEFAULT_REMOTE_RPC_TIMEOUT_MS;
}

export function getRemoteActionKind(
  action: string,
  enabledCapabilities?: ReadonlySet<string>,
): 'read' | 'write' | 'denied' {
  const contract = resolveRemoteActionContract(action, enabledCapabilities);
  return contract ? contract.kind : 'denied';
}

export function isRemoteActionAllowed(action: string, enabledCapabilities?: ReadonlySet<string>): boolean {
  return resolveRemoteActionContract(action, enabledCapabilities) !== undefined;
}

/**
 * Computes a stable 32-bit FNV-1a hex fingerprint of the active remote action
 * allowlist so desktop and mobile can detect skew during session.hello/ready.
 */
export function computeAllowlistHash(enabledCapabilities?: ReadonlySet<string>): string {
  const actions: string[] = [];
  for (const contract of ALL_CONTRACT_ENTRIES) {
    if (
      contract.access === 'remote_read' ||
      contract.access === 'remote_write' ||
      (contract.access === 'remote_capability' && contract.capability && enabledCapabilities?.has(contract.capability))
    ) {
      actions.push(contract.action);
    }
  }
  const sorted = actions.sort().join('\n');
  let hash = 0x811c9dc5;
  for (let i = 0; i < sorted.length; i++) {
    hash ^= sorted.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}
