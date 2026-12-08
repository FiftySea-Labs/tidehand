import type { Data, Runs, Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { revokeExecutorRulesOnTightening } from '../approval-rules';
import { id, object, optionalText, version } from '../common';
import { validateFlowDefinition } from './schema';
import type { Flow, FlowVersion } from './types';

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
      revokeExecutorRulesOnTightening(
        store,
        { kind: 'flow', id: stored.id },
        {
          permissionPolicy: previous.permissionPolicy,
          workspacePath: previous.workspacePath,
          allowShell: previous.allowShell,
        },
        {
          permissionPolicy: stored.permissionPolicy,
          workspacePath: stored.workspacePath,
          allowShell: stored.allowShell,
        },
      );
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
