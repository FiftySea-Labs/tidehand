import type { MobileFlowNotifyPolicy, MobileFlowPreRunGuard, MobileFlowSummary } from './flowStore';

export type MobileExecutorPermissionPolicy = 'ask' | 'workspace_auto' | 'trusted';

export function isValidPreRunGuardRelativePath(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('/') || trimmed.startsWith('\\') || /^[A-Za-z]:/.test(trimmed)) return false;
  const segments = trimmed.split(/[\\/]+/);
  return !segments.some((seg) => seg === '..');
}

/**
 * Mirrors host `normalizeExecutorPermissionPolicy`: legacy Flows without a
 * persisted policy fail closed to `'ask'`, while BOTs default to `'workspace_auto'`.
 */
export function normalizeMobileExecutorPolicy(
  entityKind: 'bot' | 'flow',
  policy: string | undefined,
): MobileExecutorPermissionPolicy {
  if (policy === 'ask' || policy === 'workspace_auto' || policy === 'trusted') return policy;
  return entityKind === 'flow' ? 'ask' : 'workspace_auto';
}

export interface MobileUnattendedBlockedExecutor {
  kind: 'bot' | 'flow';
  id: string;
}

export interface MobileUnattendedBlockedInfo {
  toolName: string;
  domain?: string;
  canUpgradeToTrusted?: boolean;
  executor?: MobileUnattendedBlockedExecutor;
  executorName?: string;
}

export interface MobileBotPrivilegeCandidate {
  id: string;
  version?: number;
  name?: string;
  archived?: boolean;
  permissionPolicy?: 'ask' | 'workspace_auto' | 'trusted';
}

export type UnattendedBlockedUpgradeTarget =
  | { kind: 'bot'; bot: MobileBotPrivilegeCandidate }
  | { kind: 'flow'; flow: MobileFlowSummary };

/**
 * Builds a complete `remote.flowSave` payload preserving all existing Flow
 * fields while applying a permission/capability patch.
 */
export function buildFlowPrivilegeSaveInput(
  flow: MobileFlowSummary,
  patch: {
    permissionPolicy?: 'ask' | 'workspace_auto' | 'trusted';
    allowShell?: boolean;
    allowWorkspaceWrite?: boolean;
    selection?: Record<string, unknown> | null;
    notifyPolicy?: MobileFlowNotifyPolicy;
    silentWhenNoUpdate?: boolean;
    preRunGuard?: MobileFlowPreRunGuard | null;
    confirmedHighRisk?: boolean;
  },
): Record<string, unknown> {
  const hasSelectionPatch = Object.hasOwn(patch, 'selection');
  const nextSelection = hasSelectionPatch ? (patch.selection ?? null) : flow.selection;
  const hasGuardPatch = Object.hasOwn(patch, 'preRunGuard');
  const nextGuard = hasGuardPatch ? (patch.preRunGuard ?? { mode: 'none' as const }) : flow.preRunGuard;
  const nextNotifyPolicy = patch.notifyPolicy !== undefined ? patch.notifyPolicy : flow.notifyPolicy;
  const nextSilent = patch.silentWhenNoUpdate !== undefined ? patch.silentWhenNoUpdate : flow.silentWhenNoUpdate;
  // Strip `defaultValue` from `directory` input fields so Mobile never echoes
  // projector-sanitized paths back to `remote.flowSave`; the host preserves its local binding.
  const sanitizedInputFields = (flow.inputFields ?? []).map((field) => {
    if (field.type !== 'directory') return field;
    const { defaultValue: _omitted, ...rest } = field;
    return rest;
  });
  return {
    id: flow.id,
    expectedVersion: flow.version,
    name: flow.name,
    goal: flow.goal ?? '',
    steps: flow.steps ?? [],
    ...(flow.edges !== undefined ? { edges: flow.edges } : {}),
    ...(flow.layout !== undefined ? { layout: flow.layout } : {}),
    ...(flow.executionMode !== undefined ? { executionMode: flow.executionMode } : {}),
    ...(flow.paused !== undefined ? { paused: flow.paused } : {}),
    ...(flow.avatar !== undefined ? { avatar: flow.avatar } : {}),
    inputFields: sanitizedInputFields,
    output: flow.output ?? '',
    completion: flow.completion ?? '',
    ...(flow.outputMode !== undefined ? { outputMode: flow.outputMode } : {}),
    ...(hasSelectionPatch
      ? { selection: nextSelection }
      : nextSelection !== undefined
        ? { selection: nextSelection }
        : {}),
    ...(nextNotifyPolicy !== undefined ? { notifyPolicy: nextNotifyPolicy } : {}),
    ...(nextSilent !== undefined ? { silentWhenNoUpdate: nextSilent } : {}),
    ...(hasGuardPatch ? { preRunGuard: nextGuard } : nextGuard !== undefined ? { preRunGuard: nextGuard } : {}),
    ...(patch.permissionPolicy !== undefined ? { permissionPolicy: patch.permissionPolicy } : {}),
    ...(patch.allowShell !== undefined ? { allowShell: patch.allowShell } : {}),
    ...(patch.allowWorkspaceWrite !== undefined ? { allowWorkspaceWrite: patch.allowWorkspaceWrite } : {}),
    ...(patch.confirmedHighRisk ? { confirmedHighRisk: true } : {}),
  };
}

/**
 * Extracts structured `unattendedBlocked` details from a Flow run result payload,
 * preserving host-authoritative `canUpgradeToTrusted` and blocked `executor` provenance.
 */
export function extractUnattendedBlocked(
  result: Record<string, unknown> | undefined,
): MobileUnattendedBlockedInfo | null {
  const raw = result?.unattendedBlocked;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const toolName = typeof obj.toolName === 'string' && obj.toolName.trim() ? obj.toolName.trim() : null;
  if (!toolName) return null;
  const domain = typeof obj.domain === 'string' && obj.domain.trim() ? obj.domain.trim() : undefined;
  const canUpgradeToTrusted = typeof obj.canUpgradeToTrusted === 'boolean' ? obj.canUpgradeToTrusted : undefined;
  let executor: MobileUnattendedBlockedExecutor | undefined;
  if (obj.executor && typeof obj.executor === 'object' && !Array.isArray(obj.executor)) {
    const execObj = obj.executor as Record<string, unknown>;
    const kind = execObj.kind === 'bot' || execObj.kind === 'flow' ? execObj.kind : undefined;
    const id = typeof execObj.id === 'string' && execObj.id.trim() ? execObj.id.trim() : undefined;
    if (kind && id) executor = { kind, id };
  }
  const executorName =
    typeof obj.executorName === 'string' && obj.executorName.trim() ? obj.executorName.trim() : undefined;
  return {
    toolName,
    domain,
    ...(canUpgradeToTrusted !== undefined ? { canUpgradeToTrusted } : {}),
    ...(executor ? { executor } : {}),
    ...(executorName ? { executorName } : {}),
  };
}

/**
 * Resolves the exact BOT or Flow that should be upgraded to `trusted` when an
 * unattended Flow run is blocked, honoring `canUpgradeToTrusted === false` and
 * child executor provenance so delegated child BOT blocks never elevate the parent Flow.
 */
export function resolveUnattendedBlockedUpgradeTarget(params: {
  info: MobileUnattendedBlockedInfo | null;
  canElevatePrivilege: boolean;
  canManageFlows: boolean;
  parentFlow: MobileFlowSummary | null;
  flows: readonly MobileFlowSummary[];
  bots: readonly MobileBotPrivilegeCandidate[];
}): UnattendedBlockedUpgradeTarget | null {
  const { info, canElevatePrivilege, canManageFlows, parentFlow, flows, bots } = params;
  if (!info || info.canUpgradeToTrusted === false || !canElevatePrivilege) return null;

  if (info.executor?.kind === 'bot') {
    const bot = bots.find((candidate) => candidate.id === info.executor!.id);
    if (!bot || bot.archived || (bot.permissionPolicy ?? 'workspace_auto') === 'trusted') return null;
    return { kind: 'bot', bot };
  }

  if (!canManageFlows) return null;
  const targetFlow =
    info.executor?.kind === 'flow' && info.executor.id !== parentFlow?.id
      ? (flows.find((candidate) => candidate.id === info.executor!.id) ?? null)
      : parentFlow;
  if (!targetFlow || targetFlow.archived || (targetFlow.permissionPolicy ?? 'ask') === 'trusted') return null;
  return { kind: 'flow', flow: targetFlow };
}
