/**
 * Canonical cross-platform schedule readiness blocker contracts and pure
 * deduplication helpers shared by host policy, Desktop renderer, and Mobile.
 */

export const SCHEDULE_READINESS_BLOCKER_CODES = [
  'EXECUTOR_ASK_POLICY',
  'BOT_NOT_TRUSTED_FOR_SCHEDULE',
  'FLOW_NOT_TRUSTED_FOR_SCHEDULE',
  'FLOW_UNPINNED_DELEGATION_STEP',
  'FLOW_CHILD_BOT_NOT_TRUSTED',
  'FLOW_CHILD_FLOW_NOT_TRUSTED',
  'FLOW_APPROVAL_STEP_BLOCKED',
  'FLOW_MCP_GRANT_MISSING',
  'FLOW_MCP_SERVER_UNHEALTHY',
  'FLOW_MCP_DRIFT_DETECTED',
  'FLOW_MCP_IRREVERSIBLE_TOOL',
  'WORKSPACE_SKILLS_UNTRUSTED',
  'FLOW_NESTING_DEPTH_EXCEEDED',
  'FLOW_CHILD_PRIVILEGE_DRIFT',
] as const;

export type ScheduleReadinessBlockerCode = (typeof SCHEDULE_READINESS_BLOCKER_CODES)[number];

export type ScheduleReadinessPermissionPolicy = 'ask' | 'workspace_auto' | 'trusted';

export interface ScheduleReadinessExecutorRef {
  kind: 'bot' | 'flow';
  id: string;
}

export interface ScheduleReadinessBlocker {
  code: ScheduleReadinessBlockerCode;
  severity: 'blocking' | 'warning';
  executor: ScheduleReadinessExecutorRef;
  executorName: string;
  currentPolicy: ScheduleReadinessPermissionPolicy;
  canUpgradeToTrusted: boolean;
  stepId?: string;
  stepTitle?: string;
  toolName?: string;
  serverId?: string;
  serverName?: string;
}

export interface ScheduleReadinessReport {
  ready: boolean;
  target: ScheduleReadinessExecutorRef;
  targetName: string;
  blockers: ScheduleReadinessBlocker[];
}

export interface ScheduleUpgradeTarget {
  kind: 'bot' | 'flow';
  id: string;
  name: string;
}

/**
 * Deduplicates upgradeable policy blockers per executor (preferring `blocking` severity)
 * while preserving distinct non-upgradeable blockers (steps, tools, skills).
 */
export function dedupeScheduleReadinessBlockers<T extends ScheduleReadinessBlocker>(
  report: { readonly ready?: boolean; readonly blockers?: readonly T[] } | null | undefined,
): T[] {
  if (!report || report.ready || !Array.isArray(report.blockers)) return [];
  const byKey = new Map<string, T>();
  for (const item of report.blockers) {
    const key = item.canUpgradeToTrusted
      ? `${item.executor.kind}:${item.executor.id}`
      : `${item.executor.kind}:${item.executor.id}:${item.code}:${item.stepId ?? ''}:${item.toolName ?? ''}`;
    const existing = byKey.get(key);
    if (!existing || (existing.severity !== 'blocking' && item.severity === 'blocking')) {
      byKey.set(key, item);
    }
  }
  return [...byKey.values()];
}

/**
 * Deduplicates `canUpgradeToTrusted` blockers by executor identity so readiness banners
 * present at most one upgrade action per BOT or Flow.
 */
export function dedupeScheduleUpgradeTargets(
  report: { readonly blockers?: readonly ScheduleReadinessBlocker[] } | null | undefined,
): ScheduleUpgradeTarget[] {
  if (!report || !Array.isArray(report.blockers)) return [];
  const seen = new Set<string>();
  const out: ScheduleUpgradeTarget[] = [];
  for (const blocker of report.blockers) {
    if (!blocker.canUpgradeToTrusted) continue;
    const key = `${blocker.executor.kind}:${blocker.executor.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      kind: blocker.executor.kind,
      id: blocker.executor.id,
      name: blocker.executorName || blocker.executor.id,
    });
  }
  return out;
}

/**
 * Deduplicates `WORKSPACE_SKILLS_UNTRUSTED` blockers by executor identity.
 */
export function dedupeUntrustedSkillExecutors<T extends ScheduleReadinessBlocker>(
  report: { readonly blockers?: readonly T[] } | null | undefined,
): T[] {
  if (!report || !Array.isArray(report.blockers)) return [];
  const seen = new Set<string>();
  const out: T[] = [];
  for (const blocker of report.blockers) {
    if (blocker.code !== 'WORKSPACE_SKILLS_UNTRUSTED') continue;
    const key = `${blocker.executor.kind}:${blocker.executor.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(blocker);
  }
  return out;
}
