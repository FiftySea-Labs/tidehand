import { isHighRiskAttentionDetails } from '@tidehand/remote-protocol';
import type { Data, Item, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { normalizeExecutorPermissionPolicy, permissionPolicyRank } from '../policy/trusted-policy';
import { OWNER_PRINCIPAL_ID, type PrincipalAclPolicy } from './acl/types';
import type { RemoteDeviceContext } from './gateway';

export { isHighRiskAttentionDetails };

export interface RemotePrivilegeElevationChange {
  entityKind: 'bot' | 'flow';
  entityId?: string;
  entityName?: string;
  fields: string[];
  summary: string;
  requiresHostNotice: boolean;
}

export type GuardrailResult =
  | { allowed: true; normalizedInput: Data; privilegeElevation?: RemotePrivilegeElevationChange }
  | { allowed: false; code: 'REMOTE_PRIVILEGE_REQUIRED' | 'HIGH_RISK_CONFIRMATION_REQUIRED'; details?: Data };

/** Keys that remote clients may NEVER pass in any remote write payload (L0 deny). */
const FORBIDDEN_PRIVILEGE_KEYS = [
  'workspacePath',
  'grantPermanent',
  'alwaysAllow',
  'persistGrant',
  'trustPermanently',
  'rememberRule',
] as const;

const POLICY_MANAGED_ACTIONS = new Set(['remote.botCreate', 'remote.botUpdate', 'remote.flowSave']);
const VALID_PERMISSION_POLICIES = new Set(['ask', 'workspace_auto', 'trusted']);

/**
 * Checks whether the local host permits remote Owner devices to perform privilege
 * elevation writes (`true` by default; controlled strictly by `remote_settings`).
 */
export function isRemotePrivilegeElevationAllowed(store: Store): boolean {
  const remoteSettings = store.get<Item & { allowRemotePrivilegeElevation?: boolean }>(
    STORE_TABLES.remote_settings,
    'remote-mobile',
  );
  return remoteSettings?.allowRemotePrivilegeElevation !== false;
}

function readTrimmedString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/**
 * Resolves an entity identifier from a primary key and an alias key, matching
 * downstream handler precedence. Returns `conflict: true` if both are present
 * with differing values so parameter-confusion attacks can never split
 * guardrail inspection from downstream persistence.
 */
function resolveEntityIdStrict(
  input: Data,
  primaryKey: 'id' | 'botId' | 'flowId' | 'suggestionId',
  aliasKey: 'id' | 'botId' | 'flowId' | 'suggestionId',
): { id?: string; conflict: boolean } {
  const primary = readTrimmedString(input[primaryKey]);
  const alias = readTrimmedString(input[aliasKey]);
  if (primary && alias && primary !== alias) {
    return { conflict: true };
  }
  return { id: primary ?? alias, conflict: false };
}

function checkConflictingEntityIds(action: string, input: Data): GuardrailResult | null {
  if (action === 'remote.botUpdate') {
    if (resolveEntityIdStrict(input, 'botId', 'id').conflict) {
      return {
        allowed: false,
        code: 'REMOTE_PRIVILEGE_REQUIRED',
        details: { field: 'botId', reason: 'CONFLICTING_ENTITY_IDS', action },
      };
    }
  } else if (action === 'remote.flowSave' || action === 'flows.rollbackVersion') {
    if (resolveEntityIdStrict(input, 'id', 'flowId').conflict) {
      return {
        allowed: false,
        code: 'REMOTE_PRIVILEGE_REQUIRED',
        details: { field: 'flowId', reason: 'CONFLICTING_ENTITY_IDS', action },
      };
    }
  } else if (action === 'flows.retrospective.rollback') {
    if (resolveEntityIdStrict(input, 'suggestionId', 'id').conflict) {
      return {
        allowed: false,
        code: 'REMOTE_PRIVILEGE_REQUIRED',
        details: { field: 'suggestionId', reason: 'CONFLICTING_ENTITY_IDS', action },
      };
    }
  }
  return null;
}

function resolveRollbackTarget(
  store: Store,
  action: string,
  input: Data,
): { flowId: string; targetVersion: number } | undefined {
  if (action === 'flows.rollbackVersion') {
    const { id: flowId } = resolveEntityIdStrict(input, 'id', 'flowId');
    const targetVersion =
      typeof input.targetVersion === 'number' && Number.isInteger(input.targetVersion)
        ? input.targetVersion
        : undefined;
    if (!flowId || targetVersion === undefined) return undefined;
    return { flowId, targetVersion };
  }
  if (action === 'flows.retrospective.rollback') {
    const { id: suggestionId } = resolveEntityIdStrict(input, 'suggestionId', 'id');
    if (!suggestionId) return undefined;
    const suggestion = store.get<Item & { flowId?: string; baseFlowVersion?: number }>(
      STORE_TABLES.flow_optimization_suggestions,
      suggestionId,
    );
    if (!suggestion?.flowId || typeof suggestion.baseFlowVersion !== 'number') return undefined;
    return { flowId: suggestion.flowId, targetVersion: suggestion.baseFlowVersion };
  }
  return undefined;
}

type FlowBindingShape = {
  workspacePath?: string;
  inputFields?: unknown;
  inputPresets?: unknown;
};

function canonicalizeDirectoryBindingValue(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? JSON.stringify(trimmed) : undefined;
  }
  if (Array.isArray(value)) {
    const items = value
      .map((entry) => (typeof entry === 'string' ? entry.trim() : JSON.stringify(entry)))
      .filter((entry) => entry.length > 0);
    return items.length > 0 ? JSON.stringify(items) : undefined;
  }
  return JSON.stringify(value);
}

function extractFlowDirectoryBindings(shape: FlowBindingShape | undefined): {
  fieldDefaults: Map<string, string>;
  presetDirValues: Map<string, string>;
  hasUnnamedDefault: boolean;
} {
  const dirFieldNames = new Set<string>();
  const fieldDefaults = new Map<string, string>();
  const presetDirValues = new Map<string, string>();
  let hasUnnamedDefault = false;
  if (!shape) return { fieldDefaults, presetDirValues, hasUnnamedDefault };

  if (Array.isArray(shape.inputFields)) {
    for (const rawField of shape.inputFields) {
      if (!rawField || typeof rawField !== 'object' || Array.isArray(rawField)) continue;
      const field = rawField as Record<string, unknown>;
      if (field.type !== 'directory') continue;
      const name = readTrimmedString(field.name);
      const canonical = canonicalizeDirectoryBindingValue(field.defaultValue);
      if (!name) {
        if (canonical !== undefined) hasUnnamedDefault = true;
        continue;
      }
      dirFieldNames.add(name);
      if (canonical !== undefined) {
        fieldDefaults.set(name, canonical);
      }
    }
  }

  if (dirFieldNames.size > 0 && Array.isArray(shape.inputPresets)) {
    for (let idx = 0; idx < shape.inputPresets.length; idx += 1) {
      const rawPreset = shape.inputPresets[idx];
      if (!rawPreset || typeof rawPreset !== 'object' || Array.isArray(rawPreset)) continue;
      const preset = rawPreset as Record<string, unknown>;
      const values = preset.values;
      if (!values || typeof values !== 'object' || Array.isArray(values)) continue;
      const presetKey = readTrimmedString(preset.id) ?? `__idx:${idx}`;
      const valuesRec = values as Record<string, unknown>;
      for (const fieldName of dirFieldNames) {
        const canonical = canonicalizeDirectoryBindingValue(valuesRec[fieldName]);
        if (canonical !== undefined) {
          presetDirValues.set(`${presetKey}\0${fieldName}`, canonical);
        }
      }
    }
  }

  return { fieldDefaults, presetDirValues, hasUnnamedDefault };
}

function mapsEqual(a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a.entries()) {
    if (b.get(k) !== v) return false;
  }
  return true;
}

function hasRemoteFlowDirectoryBindingMutation(store: Store, input: Data): boolean {
  const { id: flowId } = resolveEntityIdStrict(input, 'id', 'flowId');
  const existing = flowId ? store.get<Item & FlowBindingShape>(STORE_TABLES.flows, flowId) : undefined;
  const prev = extractFlowDirectoryBindings(existing);
  const next = extractFlowDirectoryBindings({
    inputFields: Object.hasOwn(input, 'inputFields') ? input.inputFields : existing?.inputFields,
    inputPresets: Object.hasOwn(input, 'inputPresets') ? input.inputPresets : existing?.inputPresets,
  });
  if (next.hasUnnamedDefault) return true;
  for (const [fieldName, value] of next.fieldDefaults.entries()) {
    if (prev.fieldDefaults.get(fieldName) !== value) return true;
  }
  for (const [presetFieldKey, value] of next.presetDirValues.entries()) {
    if (prev.presetDirValues.get(presetFieldKey) !== value) return true;
  }
  return false;
}

function hasRemoteScheduleDirectoryInputMutation(store: Store, input: Data): boolean {
  const scheduleId = readTrimmedString(input.id);
  const existingSchedule = scheduleId
    ? store.get<Item & { mode?: string; targetId?: string; input?: Record<string, unknown> }>(
        STORE_TABLES.schedules,
        scheduleId,
      )
    : undefined;
  const effectiveMode = readTrimmedString(input.mode) ?? existingSchedule?.mode;
  if (effectiveMode !== 'flow') return false;
  const targetId = readTrimmedString(input.targetId) ?? existingSchedule?.targetId;
  if (!targetId) return false;
  const flow = store.get<Item & FlowBindingShape>(STORE_TABLES.flows, targetId);
  if (!flow || !Array.isArray(flow.inputFields)) return false;

  const dirFieldNames = new Set<string>();
  for (const rawField of flow.inputFields) {
    if (!rawField || typeof rawField !== 'object' || Array.isArray(rawField)) continue;
    const field = rawField as Record<string, unknown>;
    if (field.type !== 'directory') continue;
    const name = readTrimmedString(field.name);
    if (name) dirFieldNames.add(name);
  }
  if (dirFieldNames.size === 0) return false;

  const prevInput =
    existingSchedule &&
    existingSchedule.mode === 'flow' &&
    existingSchedule.targetId === targetId &&
    existingSchedule.input &&
    typeof existingSchedule.input === 'object' &&
    !Array.isArray(existingSchedule.input)
      ? existingSchedule.input
      : {};
  const nextInput =
    input.input && typeof input.input === 'object' && !Array.isArray(input.input)
      ? (input.input as Record<string, unknown>)
      : {};

  for (const fieldName of dirFieldNames) {
    if (!Object.hasOwn(nextInput, fieldName)) continue;
    const nextVal = canonicalizeDirectoryBindingValue(nextInput[fieldName]);
    const prevVal = canonicalizeDirectoryBindingValue(prevInput[fieldName]);
    if (nextVal !== prevVal) return true;
  }
  return false;
}

function hasFlowVersionWorkspaceChange(store: Store, flowId: string, targetVersion: number): boolean {
  const current = store.get<Item & FlowBindingShape>(STORE_TABLES.flows, flowId);
  const snapshotRecord = store.get<Item & { definition?: FlowBindingShape }>(
    STORE_TABLES.flow_definition_versions,
    `${flowId}:${targetVersion}`,
  );
  const snapshot = snapshotRecord?.definition;
  if (!current || !snapshot) return false;
  if ((snapshot.workspacePath ?? '').trim() !== (current.workspacePath ?? '').trim()) {
    return true;
  }
  const currentBindings = extractFlowDirectoryBindings(current);
  const snapshotBindings = extractFlowDirectoryBindings(snapshot);
  return (
    snapshotBindings.hasUnnamedDefault ||
    !mapsEqual(currentBindings.fieldDefaults, snapshotBindings.fieldDefaults) ||
    !mapsEqual(currentBindings.presetDirValues, snapshotBindings.presetDirValues)
  );
}

function inspectFlowVersionElevation(
  store: Store,
  flowId: string,
  targetVersion: number,
): RemotePrivilegeElevationChange | undefined {
  const current = store.get<
    Item & {
      name?: string;
      permissionPolicy?: string;
      allowShell?: boolean;
      allowWorkspaceWrite?: boolean;
      workspacePath?: string;
    }
  >(STORE_TABLES.flows, flowId);
  const snapshotRecord = store.get<
    Item & {
      definition?: {
        name?: string;
        permissionPolicy?: string;
        allowShell?: boolean;
        allowWorkspaceWrite?: boolean;
        workspacePath?: string;
      };
    }
  >(STORE_TABLES.flow_definition_versions, `${flowId}:${targetVersion}`);
  const snapshot = snapshotRecord?.definition;
  if (!current || !snapshot) return undefined;
  const currentPolicy = normalizeExecutorPermissionPolicy('flow', current.permissionPolicy);
  const targetPolicy = normalizeExecutorPermissionPolicy('flow', snapshot.permissionPolicy);
  const fields: string[] = [];
  const parts: string[] = [];
  let requiresHostNotice = false;
  if (permissionPolicyRank(targetPolicy, 'flow') > permissionPolicyRank(currentPolicy, 'flow')) {
    fields.push('permissionPolicy');
    parts.push(`permissionPolicy ${currentPolicy} -> ${targetPolicy} (v${targetVersion})`);
    if (targetPolicy === 'trusted') requiresHostNotice = true;
  }
  if (snapshot.allowShell !== false && current.allowShell === false) {
    fields.push('allowShell');
    parts.push(`allowShell false -> true (v${targetVersion})`);
    requiresHostNotice = true;
  }
  if (snapshot.allowWorkspaceWrite === true && current.allowWorkspaceWrite !== true) {
    fields.push('allowWorkspaceWrite');
    parts.push(`allowWorkspaceWrite false -> true (v${targetVersion})`);
    requiresHostNotice = true;
  }
  if (fields.length === 0) return undefined;
  return {
    entityKind: 'flow',
    entityId: flowId,
    ...(current.name ? { entityName: current.name } : {}),
    fields,
    summary: parts.join(', '),
    requiresHostNotice,
  };
}

function inspectPrivilegeElevation(
  store: Store,
  action: string,
  input: Data,
): RemotePrivilegeElevationChange | undefined {
  if (action === 'remote.botCreate') {
    const fields: string[] = [];
    const parts: string[] = [];
    let requiresHostNotice = false;
    if (input.permissionPolicy === 'trusted') {
      fields.push('permissionPolicy');
      parts.push('permissionPolicy -> trusted');
      requiresHostNotice = true;
    }
    if (input.allowShell === true) {
      fields.push('allowShell');
      parts.push('allowShell -> true');
      requiresHostNotice = true;
    }
    if (fields.length === 0) return undefined;
    const entityName = typeof input.name === 'string' && input.name.trim() ? input.name.trim() : undefined;
    return {
      entityKind: 'bot',
      ...(entityName ? { entityName } : {}),
      fields,
      summary: parts.join(', '),
      requiresHostNotice,
    };
  }

  if (action === 'remote.botUpdate') {
    const { id: botId } = resolveEntityIdStrict(input, 'botId', 'id');
    const existing = botId
      ? store.get<Item & { name?: string; permissionPolicy?: string; allowShell?: boolean }>(STORE_TABLES.bots, botId)
      : undefined;
    const currentPolicy = normalizeExecutorPermissionPolicy('bot', existing?.permissionPolicy);
    const currentShell = existing ? existing.allowShell !== false : false;
    const fields: string[] = [];
    const parts: string[] = [];
    let requiresHostNotice = false;
    if (
      typeof input.permissionPolicy === 'string' &&
      permissionPolicyRank(input.permissionPolicy, 'bot') > permissionPolicyRank(currentPolicy, 'bot')
    ) {
      fields.push('permissionPolicy');
      parts.push(`permissionPolicy ${currentPolicy} -> ${input.permissionPolicy}`);
      if (input.permissionPolicy === 'trusted') requiresHostNotice = true;
    }
    if (input.allowShell === true && !currentShell) {
      fields.push('allowShell');
      parts.push('allowShell false -> true');
      requiresHostNotice = true;
    }
    if (fields.length === 0) return undefined;
    const entityName =
      (typeof input.name === 'string' && input.name.trim() ? input.name.trim() : undefined) ?? existing?.name;
    return {
      entityKind: 'bot',
      ...(botId ? { entityId: botId } : {}),
      ...(entityName ? { entityName } : {}),
      fields,
      summary: parts.join(', '),
      requiresHostNotice,
    };
  }

  if (action === 'remote.flowSave') {
    const { id: flowId } = resolveEntityIdStrict(input, 'id', 'flowId');
    const existing = flowId
      ? store.get<
          Item & {
            name?: string;
            permissionPolicy?: string;
            allowShell?: boolean;
            allowWorkspaceWrite?: boolean;
            steps?: Array<{
              id?: string;
              kind?: string;
              targetBotId?: string;
              targetFlowId?: string;
              approvedTargetPolicyRank?: number;
              capChildPolicyToFlow?: boolean;
            }>;
          }
        >(STORE_TABLES.flows, flowId)
      : undefined;
    const fields: string[] = [];
    const parts: string[] = [];
    let requiresHostNotice = false;
    if (!existing) {
      if (input.permissionPolicy === 'trusted') {
        fields.push('permissionPolicy');
        parts.push('permissionPolicy -> trusted');
        requiresHostNotice = true;
      }
      if (input.allowShell === true) {
        fields.push('allowShell');
        parts.push('allowShell -> true');
        requiresHostNotice = true;
      }
      if (input.allowWorkspaceWrite === true) {
        fields.push('allowWorkspaceWrite');
        parts.push('allowWorkspaceWrite -> true');
        requiresHostNotice = true;
      }
    } else {
      const currentPolicy = normalizeExecutorPermissionPolicy('flow', existing.permissionPolicy);
      if (
        typeof input.permissionPolicy === 'string' &&
        permissionPolicyRank(input.permissionPolicy, 'flow') > permissionPolicyRank(currentPolicy, 'flow')
      ) {
        fields.push('permissionPolicy');
        parts.push(`permissionPolicy ${currentPolicy} -> ${input.permissionPolicy}`);
        if (input.permissionPolicy === 'trusted') requiresHostNotice = true;
      }
      if (input.allowShell === true && existing.allowShell === false) {
        fields.push('allowShell');
        parts.push('allowShell false -> true');
        requiresHostNotice = true;
      }
      if (input.allowWorkspaceWrite === true && existing.allowWorkspaceWrite !== true) {
        fields.push('allowWorkspaceWrite');
        parts.push('allowWorkspaceWrite false -> true');
        requiresHostNotice = true;
      }
      // Guard pinned child-step authorization snapshots and capChildPolicyToFlow against unauthorized elevation.
      if (Array.isArray(input.steps)) {
        const prevStepsById = new Map((existing.steps ?? []).map((s) => [s?.id, s]));
        let stepChildElevated = false;
        for (const rawStep of input.steps) {
          if (!rawStep || typeof rawStep !== 'object' || Array.isArray(rawStep)) continue;
          const step = rawStep as Record<string, unknown>;
          const prev = typeof step.id === 'string' ? prevStepsById.get(step.id) : undefined;
          if (typeof step.approvedTargetPolicyRank === 'number') {
            if (
              prev?.approvedTargetPolicyRank === undefined ||
              step.approvedTargetPolicyRank > prev.approvedTargetPolicyRank
            ) {
              stepChildElevated = true;
              break;
            }
          }
          if (prev?.capChildPolicyToFlow === true && step.capChildPolicyToFlow !== true) {
            stepChildElevated = true;
            break;
          }
        }
        if (stepChildElevated) {
          fields.push('steps.childPolicy');
          parts.push('steps child policy approval widened');
          requiresHostNotice = true;
        }
      }
    }
    if (!existing && Array.isArray(input.steps)) {
      const hasSmuggledRank = input.steps.some(
        (s) =>
          s &&
          typeof s === 'object' &&
          !Array.isArray(s) &&
          (s as Record<string, unknown>).approvedTargetPolicyRank !== undefined,
      );
      if (hasSmuggledRank) {
        fields.push('steps.childPolicy');
        parts.push('steps approvedTargetPolicyRank supplied on create');
        requiresHostNotice = true;
      }
    }
    if (fields.length === 0) return undefined;
    const entityName =
      (typeof input.name === 'string' && input.name.trim() ? input.name.trim() : undefined) ?? existing?.name;
    return {
      entityKind: 'flow',
      ...(flowId ? { entityId: flowId } : {}),
      ...(entityName ? { entityName } : {}),
      fields,
      summary: parts.join(', '),
      requiresHostNotice,
    };
  }

  if (action === 'remote.scheduleSave') {
    const scheduleId = readTrimmedString(input.id);
    const existing = scheduleId
      ? store.get<
          Item & {
            name?: string;
            mode?: string;
            targetId?: string;
            preRunGuard?: { mode?: string; script?: string; allowNetwork?: boolean; applyOnManual?: boolean };
          }
        >(STORE_TABLES.schedules, scheduleId)
      : undefined;
    const rawGuard =
      input.preRunGuard && typeof input.preRunGuard === 'object' && !Array.isArray(input.preRunGuard)
        ? (input.preRunGuard as Record<string, unknown>)
        : undefined;
    const prevGuard = existing?.preRunGuard;
    const nextTargetId = readTrimmedString(input.targetId) ?? existing?.targetId;
    const retargetingCheckScript =
      prevGuard?.mode === 'check_script' &&
      input.preRunGuard === undefined &&
      Boolean(nextTargetId && existing?.targetId && nextTargetId !== existing.targetId);
    const setsCheckScript = rawGuard?.mode === 'check_script';
    if (!setsCheckScript && !retargetingCheckScript) return undefined;

    if (setsCheckScript && prevGuard?.mode === 'check_script' && nextTargetId === existing?.targetId) {
      const prevScript = readTrimmedString(prevGuard.script) ?? '';
      const nextScript = readTrimmedString(rawGuard?.script) ?? '';
      if (
        prevScript === nextScript &&
        Boolean(prevGuard.allowNetwork) === Boolean(rawGuard?.allowNetwork) &&
        Boolean(prevGuard.applyOnManual) === Boolean(rawGuard?.applyOnManual)
      ) {
        return undefined;
      }
    }

    const entityKind: 'bot' | 'flow' = (readTrimmedString(input.mode) ?? existing?.mode) === 'flow' ? 'flow' : 'bot';
    const entityName =
      readTrimmedString(input.name) ??
      existing?.name ??
      (nextTargetId
        ? store.get<Item & { name?: string }>(
            entityKind === 'flow' ? STORE_TABLES.flows : STORE_TABLES.bots,
            nextTargetId,
          )?.name
        : undefined);
    const scriptName = readTrimmedString(rawGuard?.script) ?? readTrimmedString(prevGuard?.script) ?? 'script';
    return {
      entityKind,
      ...(nextTargetId ? { entityId: nextTargetId } : {}),
      ...(entityName ? { entityName } : {}),
      fields: ['preRunGuard.check_script'],
      summary:
        prevGuard?.mode === 'check_script'
          ? `preRunGuard check_script updated (${scriptName})`
          : `preRunGuard -> check_script (${scriptName})`,
      requiresHostNotice: true,
    };
  }

  if (action === 'flows.rollbackVersion' || action === 'flows.retrospective.rollback') {
    const target = resolveRollbackTarget(store, action, input);
    if (!target) return undefined;
    return inspectFlowVersionElevation(store, target.flowId, target.targetVersion);
  }

  return undefined;
}

function normalizeRemoteCreateShellInput(store: Store, action: string, input: Data): Data {
  if (action === 'remote.botCreate') {
    return input.allowShell === true ? input : { ...input, allowShell: false };
  }
  if (action === 'remote.flowSave') {
    const { id: flowId } = resolveEntityIdStrict(input, 'id', 'flowId');
    const isAvatarOnlyPatch =
      Boolean(flowId) &&
      input.avatar !== undefined &&
      Object.keys(input).every(
        (key) => key === 'id' || key === 'flowId' || key === 'expectedVersion' || key === 'avatar',
      );
    if (isAvatarOnlyPatch) return input;
    const existing = flowId ? store.get<Item>(STORE_TABLES.flows, flowId) : undefined;
    if (!existing) {
      return input.allowShell === true ? input : { ...input, allowShell: false };
    }
  }
  return input;
}

/**
 * Authoritative host-side remote privilege and anti-misclick guardrail (M16 §2).
 *
 * - L0 Permanent Deny: blocks workspacePath, permanent-grant flags, onboarding privilege
 *   smuggling, and any privilege elevation attempted by non-owner principals.
 * - L1 High-Risk Second Confirmation: requires `confirmedHighRisk: true` on owner remote
 *   privilege elevations (permissionPolicy increases, trusted mode, allowShell,
 *   allowWorkspaceWrite, and privilege-widening Flow rollbacks), high-risk F10 approvals,
 *   conversation deletions, destructive turn rewinds, and capability toggles.
 * - L2 Controlled Write: passes through for authoritative origin tagging, including
 *   monotonic permission tightening.
 */
export function evaluateRemoteGuardrail(
  store: Store,
  action: string,
  input: Data,
  _device: RemoteDeviceContext,
  policy?: PrincipalAclPolicy,
): GuardrailResult {
  const owner = Boolean(policy && (policy.id === OWNER_PRINCIPAL_ID || policy.preset === 'owner'));

  for (const key of FORBIDDEN_PRIVILEGE_KEYS) {
    if (Object.hasOwn(input, key)) {
      return {
        allowed: false,
        code: 'REMOTE_PRIVILEGE_REQUIRED',
        details: { field: key, action },
      };
    }
  }

  // Reject conflicting alias identifiers (e.g. `id` vs `flowId` / `botId` / `suggestionId`)
  // before any privilege check so callers can never split guardrail inspection from execution.
  const idConflict = checkConflictingEntityIds(action, input);
  if (idConflict) return idConflict;

  // L0 Permanent Deny: remote callers may never inject or modify host directory bindings
  // via Flow `inputFields[type=directory].defaultValue` or `inputPresets` directory values.
  if (action === 'remote.flowSave' && hasRemoteFlowDirectoryBindingMutation(store, input)) {
    return {
      allowed: false,
      code: 'REMOTE_PRIVILEGE_REQUIRED',
      details: { field: 'workspacePath', action },
    };
  }

  // L0 Permanent Deny: remote callers may never inject or modify Flow `directory` input
  // values inside scheduled Flow payloads (`remote.scheduleSave`).
  if (action === 'remote.scheduleSave' && hasRemoteScheduleDirectoryInputMutation(store, input)) {
    return {
      allowed: false,
      code: 'REMOTE_PRIVILEGE_REQUIRED',
      details: { field: 'workspacePath', action },
    };
  }

  // L0 Permanent Deny: remote rollback may never mutate a Flow's workspacePath or directory bindings.
  if (action === 'flows.rollbackVersion' || action === 'flows.retrospective.rollback') {
    const rollbackTarget = resolveRollbackTarget(store, action, input);
    if (rollbackTarget && hasFlowVersionWorkspaceChange(store, rollbackTarget.flowId, rollbackTarget.targetVersion)) {
      return {
        allowed: false,
        code: 'REMOTE_PRIVILEGE_REQUIRED',
        details: { field: 'workspacePath', action },
      };
    }
  }

  // `permissionPolicy` is only accepted on managed BOT/Flow create/update RPCs with a valid tier.
  if (Object.hasOwn(input, 'permissionPolicy')) {
    const val = input.permissionPolicy;
    if (
      !POLICY_MANAGED_ACTIONS.has(action) ||
      (val !== undefined && (typeof val !== 'string' || !VALID_PERMISSION_POLICIES.has(val)))
    ) {
      return {
        allowed: false,
        code: 'REMOTE_PRIVILEGE_REQUIRED',
        details: { field: 'permissionPolicy', action },
      };
    }
  }

  // Non-owner principals may only enable trusted policy, Shell execution, or Flow workspace writes
  // when the Host Owner has explicitly granted the matching high-risk capability on their ACL policy.
  if (!owner) {
    const canTrusted = policy?.capabilities?.allowTrustedMode === true;
    const canShell =
      policy?.capabilities?.shellAccess === 'sandboxed' || policy?.capabilities?.shellAccess === 'unsandboxed';
    const canManageFlows = policy?.capabilities?.entityManagement?.flows === true;
    if (POLICY_MANAGED_ACTIONS.has(action)) {
      if (input.permissionPolicy === 'trusted' && !canTrusted) {
        return {
          allowed: false,
          code: 'REMOTE_PRIVILEGE_REQUIRED',
          details: { field: 'permissionPolicy', action },
        };
      }
      if (Object.hasOwn(input, 'allowShell') && input.allowShell === true && !canShell) {
        return {
          allowed: false,
          code: 'REMOTE_PRIVILEGE_REQUIRED',
          details: { field: 'allowShell', action },
        };
      }
      if (
        action === 'remote.flowSave' &&
        Object.hasOwn(input, 'allowWorkspaceWrite') &&
        input.allowWorkspaceWrite === true &&
        !canManageFlows
      ) {
        return {
          allowed: false,
          code: 'REMOTE_PRIVILEGE_REQUIRED',
          details: { field: 'allowWorkspaceWrite', action },
        };
      }
    }
    const nonOwnerElevation = inspectPrivilegeElevation(store, action, input);
    if (nonOwnerElevation) {
      const permittedByAcl = nonOwnerElevation.fields.every((field) => {
        if (field === 'permissionPolicy') return canTrusted || (action === 'remote.flowSave' && canManageFlows);
        if (field === 'allowShell') return canShell;
        if (field === 'allowWorkspaceWrite') return canManageFlows;
        if (field === 'preRunGuard.check_script') return canShell;
        return false;
      });
      if (!permittedByAcl) {
        return {
          allowed: false,
          code: 'REMOTE_PRIVILEGE_REQUIRED',
          details: { field: nonOwnerElevation.fields[0] ?? 'permissionPolicy', action },
        };
      }
    }
  }

  // L0: Remote guided onboarding may never smuggle nested privilege escalations (allowShell, trusted policy, workspacePath).
  if (action === 'onboarding.commitBlueprint') {
    const bp = input.blueprint;
    if (bp && typeof bp === 'object' && !Array.isArray(bp)) {
      const bpRec = bp as Record<string, unknown>;
      const botRec =
        bpRec.bot && typeof bpRec.bot === 'object' && !Array.isArray(bpRec.bot)
          ? (bpRec.bot as Record<string, unknown>)
          : undefined;
      const flowRec =
        bpRec.flow && typeof bpRec.flow === 'object' && !Array.isArray(bpRec.flow)
          ? (bpRec.flow as Record<string, unknown>)
          : undefined;
      for (const container of [bpRec, botRec, flowRec]) {
        if (!container) continue;
        for (const key of FORBIDDEN_PRIVILEGE_KEYS) {
          if (Object.hasOwn(container, key)) {
            return {
              allowed: false,
              code: 'REMOTE_PRIVILEGE_REQUIRED',
              details: { field: key, action },
            };
          }
        }
      }
      if (!owner && botRec && Object.hasOwn(botRec, 'allowShell') && botRec.allowShell === true) {
        return {
          allowed: false,
          code: 'REMOTE_PRIVILEGE_REQUIRED',
          details: { field: 'blueprint.bot.allowShell', action },
        };
      }
      if (botRec && Object.hasOwn(botRec, 'permissionPolicy')) {
        const val = botRec.permissionPolicy;
        if (val !== undefined && val !== 'ask' && val !== 'workspace_auto') {
          return {
            allowed: false,
            code: 'REMOTE_PRIVILEGE_REQUIRED',
            details: { field: 'blueprint.bot.permissionPolicy', action },
          };
        }
      }
      if (flowRec && Object.hasOwn(flowRec, 'permissionPolicy')) {
        const val = flowRec.permissionPolicy;
        if (val !== undefined && val !== 'ask' && val !== 'workspace_auto') {
          return {
            allowed: false,
            code: 'REMOTE_PRIVILEGE_REQUIRED',
            details: { field: 'blueprint.flow.permissionPolicy', action },
          };
        }
      }
      if (!owner && flowRec && Object.hasOwn(flowRec, 'allowShell') && flowRec.allowShell === true) {
        return {
          allowed: false,
          code: 'REMOTE_PRIVILEGE_REQUIRED',
          details: { field: 'blueprint.flow.allowShell', action },
        };
      }
      if (flowRec && Object.hasOwn(flowRec, 'allowWorkspaceWrite') && flowRec.allowWorkspaceWrite === true) {
        return {
          allowed: false,
          code: 'REMOTE_PRIVILEGE_REQUIRED',
          details: { field: 'blueprint.flow.allowWorkspaceWrite', action },
        };
      }
      if (flowRec) {
        const dirBindings = extractFlowDirectoryBindings(flowRec);
        if (
          dirBindings.hasUnnamedDefault ||
          dirBindings.fieldDefaults.size > 0 ||
          dirBindings.presetDirValues.size > 0
        ) {
          return {
            allowed: false,
            code: 'REMOTE_PRIVILEGE_REQUIRED',
            details: { field: 'workspacePath', action },
          };
        }
      }
    }
  }

  // L1: Owner remote privilege elevations require host opt-in and explicit confirmation (`confirmedHighRisk: true`).
  if (
    POLICY_MANAGED_ACTIONS.has(action) ||
    action === 'remote.scheduleSave' ||
    action === 'flows.rollbackVersion' ||
    action === 'flows.retrospective.rollback'
  ) {
    const elevation = inspectPrivilegeElevation(store, action, input);
    if (elevation) {
      if (!isRemotePrivilegeElevationAllowed(store)) {
        return {
          allowed: false,
          code: 'REMOTE_PRIVILEGE_REQUIRED',
          details: {
            reason: 'HOST_REMOTE_ELEVATION_DISABLED',
            field: elevation.fields[0] ?? 'permissionPolicy',
            action,
            fields: elevation.fields,
          },
        };
      }
      if (input.confirmedHighRisk !== true) {
        return {
          allowed: false,
          code: 'HIGH_RISK_CONFIRMATION_REQUIRED',
          details: { action, fields: elevation.fields },
        };
      }
      const { confirmedHighRisk: _stripped, ...rest } = input;
      return {
        allowed: true,
        normalizedInput: normalizeRemoteCreateShellInput(store, action, rest),
        privilegeElevation: elevation,
      };
    }
    const baseInput = Object.hasOwn(input, 'confirmedHighRisk')
      ? (({ confirmedHighRisk: _stripped, ...rest }) => rest)(input)
      : input;
    return { allowed: true, normalizedInput: normalizeRemoteCreateShellInput(store, action, baseInput) };
  }

  // L1: High-risk F10 tool approval requires explicit second confirmation and is always single-use.
  if (action === 'attention.respond') {
    const decision = input.decision === 'approve' ? 'allow' : input.decision;
    if (decision === 'allow' && typeof input.attentionId === 'string') {
      const record = store.get<Item & { kind?: string; details?: Data }>(
        STORE_TABLES.attention_requests,
        input.attentionId,
      );
      if (record?.kind === 'approval' && isHighRiskAttentionDetails(record.details)) {
        if (input.confirmedHighRisk !== true) {
          return {
            allowed: false,
            code: 'HIGH_RISK_CONFIRMATION_REQUIRED',
            details: { attentionId: input.attentionId, risk: 'high' },
          };
        }
      }
    }
    const { confirmedHighRisk: _stripped, ...rest } = input;
    return { allowed: true, normalizedInput: rest };
  }

  // L1: Destructive rollback / rewind / delete and host capability mutations require explicit confirmation.
  if (
    action === 'conversations.delete' ||
    action === 'conversations.deleteMessage' ||
    action === 'conversations.rewindCommit' ||
    action === 'groupChats.sessions.delete' ||
    (action === 'turnChanges.applyAction' && input.action === 'undo') ||
    action === 'tools.setEnabled' ||
    action === 'tools.bindServer' ||
    action === 'tools.unbindServer' ||
    action === 'skills.setEnabled' ||
    action === 'skills.bind' ||
    action === 'skills.unbind' ||
    action === 'skills.trustWorkspace'
  ) {
    if (action === 'skills.trustWorkspace' && input.trusted !== false && !isRemotePrivilegeElevationAllowed(store)) {
      return {
        allowed: false,
        code: 'REMOTE_PRIVILEGE_REQUIRED',
        details: {
          reason: 'HOST_REMOTE_ELEVATION_DISABLED',
          field: 'trusted',
          action,
        },
      };
    }
    if (input.confirmedHighRisk !== true) {
      return {
        allowed: false,
        code: 'HIGH_RISK_CONFIRMATION_REQUIRED',
        details: { action },
      };
    }
    if (
      action === 'tools.setEnabled' ||
      action === 'tools.bindServer' ||
      action === 'tools.unbindServer' ||
      action === 'skills.setEnabled' ||
      action === 'skills.bind' ||
      action === 'skills.unbind' ||
      action === 'skills.trustWorkspace'
    ) {
      const { confirmedHighRisk: _stripped, ...rest } = input;
      if (action === 'skills.trustWorkspace' && input.trusted !== false) {
        const execRaw =
          input.executor && typeof input.executor === 'object' && !Array.isArray(input.executor)
            ? (input.executor as Record<string, unknown>)
            : undefined;
        const entityKind: 'bot' | 'flow' = execRaw?.kind === 'flow' ? 'flow' : 'bot';
        const entityId = readTrimmedString(execRaw?.id);
        const entityRow = entityId
          ? store.get<Item & { name?: string }>(
              entityKind === 'flow' ? STORE_TABLES.flows : STORE_TABLES.bots,
              entityId,
            )
          : undefined;
        const entityName = readTrimmedString(entityRow?.name);
        return {
          allowed: true,
          normalizedInput: rest,
          privilegeElevation: {
            entityKind,
            ...(entityId ? { entityId } : {}),
            ...(entityName ? { entityName } : {}),
            fields: ['trusted'],
            summary: 'workspaceSkillsTrusted false -> true',
            requiresHostNotice: true,
          },
        };
      }
      return { allowed: true, normalizedInput: rest };
    }
  }

  return { allowed: true, normalizedInput: input };
}
