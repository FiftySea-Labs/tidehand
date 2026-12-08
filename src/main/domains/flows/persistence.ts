import { HostError, type Data, type Runs, type Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { revokeExecutorRulesOnTightening } from '../approval-rules';
import { id, object, optionalText, read, version } from '../common';
import { validateFlowDefinition } from './schema';
import type { Flow, FlowVersion } from './types';

function revokeFlowRulesOnTightening(store: Store, previous: Flow, next: Flow) {
  revokeExecutorRulesOnTightening(
    store,
    { kind: 'flow', id: next.id },
    {
      permissionPolicy: previous.permissionPolicy,
      workspacePath: previous.workspacePath,
      allowShell: previous.allowShell,
    },
    {
      permissionPolicy: next.permissionPolicy,
      workspacePath: next.workspacePath,
      allowShell: next.allowShell,
    },
  );
}

export function persistFlowSave(params: {
  store: Store;
  runs: Runs;
  getFlow: (flowId: string) => Flow;
  dataRoot?: string;
  onVersionChanged?: (flowId: string, newVersion: number, options?: { archived?: boolean }) => void;
  input: Data;
  origin?: Data;
}): Flow {
  const { store, runs, getFlow, dataRoot, onVersionChanged, input, origin } = params;
  let upgradedToTrustedFlowId: string | undefined;
  const saved = store.transaction(() => {
    const source = input.definition === undefined ? input : object(input.definition, 'definition');
    const existingId = optionalText(input.id ?? input.flowId, 'flowId', 200);
    const previous = existingId ? getFlow(existingId) : undefined;
    if (previous) version(previous, input.expectedVersion);
    const now = Date.now();
    const validated = validateFlowDefinition(source, { previous, fallbackSource: input, dataRoot });
    const explicitGroupId = Object.hasOwn(input, 'groupId')
      ? optionalText(input.groupId, 'groupId', 200)
      : previous?.groupId;
    const flow: Flow = {
      id: previous?.id ?? id(),
      version: (previous?.version ?? 0) + 1,
      ...validated,
      ...(explicitGroupId ? { groupId: explicitGroupId } : {}),
      archived: previous?.archived ?? false,
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
      origin:
        origin?.kind === 'flow_retrospective_apply' || origin?.kind === 'flow_rollback'
          ? origin
          : (previous?.origin ?? origin),
      skillRefs: previous?.skillRefs,
    };
    store.put<FlowVersion>(STORE_TABLES.flow_definition_versions, {
      id: `${flow.id}:${flow.version}`,
      flowId: flow.id,
      definition: flow,
    });
    const stored = store.put<Flow>(STORE_TABLES.flows, flow);
    if (previous) {
      revokeFlowRulesOnTightening(store, previous, stored);
      if (previous.permissionPolicy !== 'trusted' && stored.permissionPolicy === 'trusted') {
        upgradedToTrustedFlowId = stored.id;
      }
      onVersionChanged?.(stored.id, stored.version, { archived: stored.archived });
    }
    return stored;
  });
  if (upgradedToTrustedFlowId) {
    try {
      runs.settleFlowApprovalsOnTrustedUpgrade?.(upgradedToTrustedFlowId);
    } catch {
      // Best-effort settlement; any unsettled approval remains actionable in UI.
    }
  }
  return saved;
}

export function persistFlowRollback(params: {
  store: Store;
  getActiveFlow: (flowId: string) => Flow;
  onVersionChanged?: (flowId: string, newVersion: number, options?: { archived?: boolean }) => void;
  flowId: string;
  targetVersion: number;
  expectedVersion?: unknown;
  origin?: Data;
}): Flow {
  const { store, getActiveFlow, onVersionChanged, flowId, targetVersion, expectedVersion, origin } = params;
  return store.transaction(() => {
    const flow = getActiveFlow(flowId);
    if (expectedVersion !== undefined) version(flow, expectedVersion);
    if (!Number.isInteger(targetVersion) || targetVersion < 1 || targetVersion >= flow.version) {
      throw new HostError('INVALID_FIELD', {
        field: 'targetVersion',
        reason: 'Target version must be an earlier integer version.',
      });
    }
    const snapshot = read<FlowVersion>(
      store,
      STORE_TABLES.flow_definition_versions,
      `${flow.id}:${targetVersion}`,
      'FLOW_VERSION_NOT_FOUND',
    ).definition;
    const restored: Flow = {
      ...snapshot,
      id: flow.id,
      version: flow.version + 1,
      archived: false,
      createdAt: flow.createdAt,
      updatedAt: Date.now(),
      ...(origin ? { origin } : { origin: flow.origin }),
    };
    if (flow.groupId !== undefined) restored.groupId = flow.groupId;
    else delete restored.groupId;
    store.put<FlowVersion>(STORE_TABLES.flow_definition_versions, {
      id: `${restored.id}:${restored.version}`,
      flowId: restored.id,
      definition: restored,
    });
    const saved = store.put<Flow>(STORE_TABLES.flows, restored);
    revokeFlowRulesOnTightening(store, flow, saved);
    onVersionChanged?.(saved.id, saved.version, { archived: false });
    return saved;
  });
}

export function persistFlowAllowShell(params: {
  store: Store;
  getActiveFlow: (flowId: string) => Flow;
  onVersionChanged?: (flowId: string, newVersion: number, options?: { archived?: boolean }) => void;
  flowId: string;
  allowShell: boolean;
  expectedVersion?: unknown;
}): Flow {
  const { store, getActiveFlow, onVersionChanged, flowId, allowShell, expectedVersion } = params;
  return store.transaction(() => {
    const flow = getActiveFlow(flowId);
    if (expectedVersion !== undefined) version(flow, expectedVersion);
    const next: Flow = { ...flow, version: flow.version + 1, updatedAt: Date.now() };
    if (allowShell) next.allowShell = true;
    else delete next.allowShell;
    store.put<FlowVersion>(STORE_TABLES.flow_definition_versions, {
      id: `${next.id}:${next.version}`,
      flowId: next.id,
      definition: next,
    });
    const saved = store.put<Flow>(STORE_TABLES.flows, next);
    revokeFlowRulesOnTightening(store, flow, saved);
    onVersionChanged?.(saved.id, saved.version, { archived: saved.archived });
    return saved;
  });
}
