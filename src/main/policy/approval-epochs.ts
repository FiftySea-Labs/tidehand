import type { Item, ObjectRef, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { isShellAllowed } from './shell-policy';
import { permissionPolicyRank } from './trusted-policy';

type PolicySnapshotEntity = Item & {
  version?: number;
  workspacePath?: string;
  permissionPolicy?: string;
  allowShell?: boolean;
};

type FlowVersionSnapshot = Item & {
  flowId?: string;
  definition?: PolicySnapshotEntity;
};

// Store-scoped monotonic epochs bumped whenever an executor tightens permissions,
// changes workspace, or disables shell so ephemeral session approvals never resurrect
// across a downgrade -> re-upgrade cycle.
const executorAllTightenEpochs = new WeakMap<Store, Map<string, number>>();
const executorShellTightenEpochs = new WeakMap<Store, Map<string, number>>();
const workspaceSkillTrustRevokeEpochs = new WeakMap<Store, Map<string, number>>();

function executorEpochKey(executor: ObjectRef): string {
  return `${executor.kind}:${executor.id}`;
}

function readEpoch(registry: WeakMap<Store, Map<string, number>>, store: Store, executor: ObjectRef): number {
  return registry.get(store)?.get(executorEpochKey(executor)) ?? 0;
}

function bumpEpoch(registry: WeakMap<Store, Map<string, number>>, store: Store, executor: ObjectRef): void {
  let map = registry.get(store);
  if (!map) {
    map = new Map<string, number>();
    registry.set(store, map);
  }
  const key = executorEpochKey(executor);
  map.set(key, (map.get(key) ?? 0) + 1);
}

export function bumpExecutorAllTightenEpoch(store: Store, executor: ObjectRef): void {
  bumpEpoch(executorAllTightenEpochs, store, executor);
}

export function bumpExecutorShellTightenEpoch(store: Store, executor: ObjectRef): void {
  bumpEpoch(executorShellTightenEpochs, store, executor);
}

export function getExecutorSecurityEpochs(store: Store, executor: ObjectRef): { allEpoch: number; shellEpoch: number } {
  return {
    allEpoch: readEpoch(executorAllTightenEpochs, store, executor),
    shellEpoch: readEpoch(executorShellTightenEpochs, store, executor),
  };
}

export function bumpWorkspaceSkillTrustRevokeEpoch(store: Store, scopeKey: string): void {
  let map = workspaceSkillTrustRevokeEpochs.get(store);
  if (!map) {
    map = new Map<string, number>();
    workspaceSkillTrustRevokeEpochs.set(store, map);
  }
  map.set(scopeKey, (map.get(scopeKey) ?? 0) + 1);
}

export function getWorkspaceSkillTrustRevokeEpoch(store: Store, scopeKey: string): number {
  return workspaceSkillTrustRevokeEpochs.get(store)?.get(scopeKey) ?? 0;
}

/**
 * Checks whether a Flow tightened its policy, workspace, or shell permission in any
 * intermediate `flow_definition_versions` snapshot after `sinceVersion`, preventing
 * approval rule or session memory resurrection across downgrade -> re-upgrade cycles.
 */
export function hasFlowTightenedSinceVersion(
  store: Store,
  flowId: string,
  sinceVersion: number | undefined,
  baseline: { workspacePath?: string; policyRank: number; isShellScope: boolean },
): boolean {
  if (typeof sinceVersion !== 'number') return false;
  const rows = store.list<FlowVersionSnapshot>(STORE_TABLES.flow_definition_versions);
  for (const row of rows) {
    if (row.flowId !== flowId || !row.definition) continue;
    const def = row.definition;
    if (typeof def.version !== 'number' || def.version <= sinceVersion) continue;
    if (baseline.workspacePath !== undefined && (def.workspacePath ?? '') !== baseline.workspacePath) {
      return true;
    }
    if (permissionPolicyRank(def.permissionPolicy, 'flow') < baseline.policyRank) {
      return true;
    }
    if (baseline.isShellScope && !isShellAllowed('flow', def)) {
      return true;
    }
  }
  return false;
}
