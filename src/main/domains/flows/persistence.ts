import { isDeepStrictEqual } from 'node:util';
import { allocateAvatarPreset, resolveFlowAvatar } from '@tidehand/avatar-kit';
import {
  HostError,
  type Data,
  type ExecutorPermissionPolicy,
  type Item,
  type Runs,
  type Store,
} from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { permissionPolicyRank } from '../../policy/trusted-policy';
import { pauseFlowSchedulesOnArchive } from '../../schedules/schedule-settlement';
import { revokeExecutorRulesOnTightening } from '../approval-rules';
import { id, object, optionalText, read, version } from '../common';
import { normalizeFlowAvatar, validateFlowDefinition } from './schema';
import { ALLOWED_DEFINITION_KEYS, type Flow, type FlowStep, type FlowVersion } from './types';

function hydrateStepApprovedTargetRanks(
  store: Store,
  steps: readonly FlowStep[],
  previousSteps?: readonly FlowStep[],
): FlowStep[] {
  const prevById = new Map((previousSteps ?? []).map((s) => [s.id, s]));
  return steps.map((step) => {
    if (step.kind !== 'object_call' && step.kind !== 'flow_call') return step;
    const targetKind = step.kind === 'object_call' ? 'bot' : 'flow';
    const targetId = step.kind === 'object_call' ? step.targetBotId : step.targetFlowId;
    if (!targetId) {
      if (step.approvedTargetPolicyRank !== undefined) {
        const { approvedTargetPolicyRank: _drop, ...rest } = step;
        return rest;
      }
      return step;
    }
    const prev = prevById.get(step.id);
    const prevTargetId = step.kind === 'object_call' ? prev?.targetBotId : prev?.targetFlowId;
    const sameTarget = Boolean(prev && prev.kind === step.kind && prevTargetId === targetId);
    if (sameTarget) {
      if (step.approvedTargetPolicyRank !== undefined) return step;
      if (prev?.approvedTargetPolicyRank !== undefined) {
        return { ...step, approvedTargetPolicyRank: prev.approvedTargetPolicyRank };
      }
    }
    // New step or target changed: always compute fresh snapshot from the new target's live policy
    // so stale or smuggled `approvedTargetPolicyRank` values never carry across target switches.
    const target = store.get<Item & { permissionPolicy?: ExecutorPermissionPolicy }>(
      targetKind === 'bot' ? STORE_TABLES.bots : STORE_TABLES.flows,
      targetId,
    );
    const rank = permissionPolicyRank(target?.permissionPolicy, targetKind) as 0 | 1 | 2;
    return { ...step, approvedTargetPolicyRank: rank };
  });
}

/**
 * One-time idempotent startup migration: backfills `approvedTargetPolicyRank` on existing
 * non-archived Flow steps that statically pin a BOT or child Flow without bumping Flow `version`.
 */
export function backfillLegacyFlowApprovedTargetRanks(store: Store): number {
  let updatedCount = 0;
  for (const flow of store.list<Flow>(STORE_TABLES.flows)) {
    if (!flow || flow.archived || !Array.isArray(flow.steps) || flow.steps.length === 0) continue;
    let changed = false;
    const nextSteps = flow.steps.map((step) => {
      if (!step || (step.kind !== 'object_call' && step.kind !== 'flow_call')) return step;
      const targetKind = step.kind === 'object_call' ? 'bot' : 'flow';
      const targetId = step.kind === 'object_call' ? step.targetBotId : step.targetFlowId;
      if (!targetId || typeof step.approvedTargetPolicyRank === 'number') return step;
      const target = store.get<Item & { permissionPolicy?: ExecutorPermissionPolicy }>(
        targetKind === 'bot' ? STORE_TABLES.bots : STORE_TABLES.flows,
        targetId,
      );
      const rank = permissionPolicyRank(target?.permissionPolicy, targetKind) as 0 | 1 | 2;
      changed = true;
      return { ...step, approvedTargetPolicyRank: rank };
    });
    if (changed) {
      store.put<Flow>(STORE_TABLES.flows, { ...flow, steps: nextSteps });
      updatedCount += 1;
    }
  }
  return updatedCount;
}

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
    // A picker can update the avatar without resubmitting or revalidating a
    // potentially stale workflow, including its permissions and local bindings.
    if (
      previous &&
      input.avatar !== undefined &&
      source === input &&
      Object.keys(input).every((key) => ['id', 'flowId', 'expectedVersion', 'avatar', 'origin'].includes(key))
    ) {
      const avatar = normalizeFlowAvatar(input.avatar);
      return store.put<Flow>(STORE_TABLES.flows, { ...previous, avatar });
    }
    const now = Date.now();
    const validated = validateFlowDefinition(source, { previous, fallbackSource: input, dataRoot });
    const hydratedSteps = hydrateStepApprovedTargetRanks(store, validated.steps, previous?.steps);
    const explicitGroupId = Object.hasOwn(input, 'groupId')
      ? optionalText(input.groupId, 'groupId', 200)
      : previous?.groupId;
    const flow: Flow = {
      id: previous?.id ?? id(),
      version: (previous?.version ?? 0) + 1,
      ...validated,
      avatar:
        validated.avatar ??
        (previous ? resolveFlowAvatar(previous) : allocateAvatarPreset('flow', store.list<Flow>(STORE_TABLES.flows))),
      steps: hydratedSteps,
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
    // Full editor submissions use the same metadata-only path if no definition changed.
    if (
      previous &&
      (source.avatar !== undefined || input.avatar !== undefined) &&
      previous.groupId === flow.groupId &&
      [...ALLOWED_DEFINITION_KEYS].every((key) => key === 'avatar' || isDeepStrictEqual(previous[key], flow[key]))
    ) {
      return store.put<Flow>(STORE_TABLES.flows, { ...previous, avatar: flow.avatar });
    }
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

export function persistFlowArchiveStatus(params: {
  store: Store;
  getFlow: (id: string) => Flow;
  flowId: string;
  archived: boolean;
  expectedVersion: unknown;
  onVersionChanged?: (flowId: string, newVersion: number, options?: { archived?: boolean }) => void;
  onScheduleChanged?: (scheduleId: string) => void;
}): Flow {
  return params.store.transaction(() => {
    const flow = params.getFlow(params.flowId);
    version(flow, params.expectedVersion);
    const nowMs = Date.now();
    const next: Flow = { ...flow, archived: params.archived, version: flow.version + 1, updatedAt: nowMs };
    params.store.put<FlowVersion>(STORE_TABLES.flow_definition_versions, {
      id: `${next.id}:${next.version}`,
      flowId: next.id,
      definition: next,
    });
    const saved = params.store.put<Flow>(STORE_TABLES.flows, next);
    if (params.archived) pauseFlowSchedulesOnArchive(params.store, saved.id, nowMs, params.onScheduleChanged);
    params.onVersionChanged?.(saved.id, saved.version, { archived: params.archived });
    return saved;
  });
}

export function readFlowSnapshot(store: Store, flowId: string, version: number): Flow {
  const { definition } = read<FlowVersion>(
    store,
    STORE_TABLES.flow_definition_versions,
    `${flowId}:${version}`,
    'FLOW_VERSION_NOT_FOUND',
  );
  return { ...definition, avatar: resolveFlowAvatar(definition) };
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
    const snapshot = readFlowSnapshot(store, flow.id, targetVersion);
    const restored: Flow = {
      ...snapshot,
      avatar: resolveFlowAvatar(flow),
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
    const next: Flow = { ...flow, version: flow.version + 1, updatedAt: Date.now(), allowShell };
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
