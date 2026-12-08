import type { MobileFlowSummary } from './flowStore';

export interface MobileUnattendedBlockedInfo {
  toolName: string;
  domain?: string;
}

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
    confirmedHighRisk?: boolean;
  },
): Record<string, unknown> {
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
    inputFields: flow.inputFields ?? [],
    output: flow.output ?? '',
    completion: flow.completion ?? '',
    ...(flow.outputMode !== undefined ? { outputMode: flow.outputMode } : {}),
    ...(flow.silentWhenNoUpdate !== undefined ? { silentWhenNoUpdate: flow.silentWhenNoUpdate } : {}),
    ...(patch.permissionPolicy !== undefined ? { permissionPolicy: patch.permissionPolicy } : {}),
    ...(patch.allowShell !== undefined ? { allowShell: patch.allowShell } : {}),
    ...(patch.allowWorkspaceWrite !== undefined ? { allowWorkspaceWrite: patch.allowWorkspaceWrite } : {}),
    ...(patch.confirmedHighRisk ? { confirmedHighRisk: true } : {}),
  };
}

/**
 * Extracts structured `unattendedBlocked` details from a Flow run result payload.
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
  return { toolName, domain };
}
