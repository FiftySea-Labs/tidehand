import { isHighRiskAttentionDetails } from '@tidehand/remote-protocol';
import type { Data, Item, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { normalizeExecutorPermissionPolicy, permissionPolicyRank } from '../policy/trusted-policy';
import { OWNER_PRINCIPAL_ID, type PrincipalAclPolicy } from './acl/types';
import { REMOTE_SETTINGS_ID, REMOTE_SETTINGS_TABLE } from './devices';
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
 * elevation writes (`true` by default; disabled when toggled off in either remote
 * settings or desktop behavior settings).
 */
export function isRemotePrivilegeElevationAllowed(store: Store): boolean {
  const remoteSettings = store.get<Item & { allowRemotePrivilegeElevation?: boolean }>(
    REMOTE_SETTINGS_TABLE,
    REMOTE_SETTINGS_ID,
  );
  if (remoteSettings?.allowRemotePrivilegeElevation === false) return false;
  const desktopSettings = store.get<Item & { behavior?: { allowRemotePrivilegeElevation?: boolean } }>(
    STORE_TABLES.settings,
    'desktop',
  );
  if (desktopSettings?.behavior?.allowRemotePrivilegeElevation === false) return false;
  return true;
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

function hasFlowVersionWorkspaceChange(store: Store, flowId: string, targetVersion: number): boolean {
  const current = store.get<Item & { workspacePath?: string }>(STORE_TABLES.flows, flowId);
  const snapshotRecord = store.get<Item & { definition?: { workspacePath?: string } }>(
    STORE_TABLES.flow_definition_versions,
    `${flowId}:${targetVersion}`,
  );
  const snapshot = snapshotRecord?.definition;
  if (!current || !snapshot) return false;
  return (snapshot.workspacePath ?? '').trim() !== (current.workspacePath ?? '').trim();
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
  if (snapshot.allowShell === true && current.allowShell !== true) {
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
          Item & { name?: string; permissionPolicy?: string; allowShell?: boolean; allowWorkspaceWrite?: boolean }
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
      if (input.allowShell === true && existing.allowShell !== true) {
        fields.push('allowShell');
        parts.push('allowShell false -> true');
        requiresHostNotice = true;
      }
      if (input.allowWorkspaceWrite === true && existing.allowWorkspaceWrite !== true) {
        fields.push('allowWorkspaceWrite');
        parts.push('allowWorkspaceWrite false -> true');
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

  if (action === 'flows.rollbackVersion' || action === 'flows.retrospective.rollback') {
    const target = resolveRollbackTarget(store, action, input);
    if (!target) return undefined;
    return inspectFlowVersionElevation(store, target.flowId, target.targetVersion);
  }

  return undefined;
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

  // L0 Permanent Deny: remote rollback may never mutate a Flow's workspacePath binding.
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

  // Non-owner principals may never enable trusted policy, Shell execution, Flow workspace writes,
  // or widen permissionPolicy remotely.
  if (!owner) {
    if (POLICY_MANAGED_ACTIONS.has(action)) {
      if (input.permissionPolicy === 'trusted') {
        return {
          allowed: false,
          code: 'REMOTE_PRIVILEGE_REQUIRED',
          details: { field: 'permissionPolicy', action },
        };
      }
      if (Object.hasOwn(input, 'allowShell') && input.allowShell === true) {
        return {
          allowed: false,
          code: 'REMOTE_PRIVILEGE_REQUIRED',
          details: { field: 'allowShell', action },
        };
      }
      if (
        action === 'remote.flowSave' &&
        Object.hasOwn(input, 'allowWorkspaceWrite') &&
        input.allowWorkspaceWrite === true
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
      return {
        allowed: false,
        code: 'REMOTE_PRIVILEGE_REQUIRED',
        details: { field: nonOwnerElevation.fields[0] ?? 'permissionPolicy', action },
      };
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
      if (botRec && Object.hasOwn(botRec, 'allowShell') && botRec.allowShell === true) {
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
      if (flowRec && Object.hasOwn(flowRec, 'allowShell') && flowRec.allowShell === true) {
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
    }
  }

  // L1: Owner remote privilege elevations require host opt-in and explicit confirmation (`confirmedHighRisk: true`).
  if (
    POLICY_MANAGED_ACTIONS.has(action) ||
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
      return { allowed: true, normalizedInput: rest, privilegeElevation: elevation };
    }
    if (Object.hasOwn(input, 'confirmedHighRisk')) {
      const { confirmedHighRisk: _stripped, ...rest } = input;
      return { allowed: true, normalizedInput: rest };
    }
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
      return { allowed: true, normalizedInput: rest };
    }
  }

  return { allowed: true, normalizedInput: input };
}
