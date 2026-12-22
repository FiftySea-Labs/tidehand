import type { Run } from '../../../shared/host';
import { canAccessBotMemory, isOwnerPolicy, resolveRunPrincipalId } from './grants';
import type { PrincipalAclPolicy } from './types';

const MEMORY_TOOL_NAMES = new Set([
  'memory_search',
  'memory_list',
  'propose_memory',
  'forget_memory',
  'review_propose_memory',
  'save_memory',
  'memory_read',
  'memory_write',
  'memory_get',
  'memory_update',
  'memory_delete',
  'project_memory_read',
  'project_memory_write',
  'project_memory_propose',
]);

function stripToolNamespacePrefix(raw: string): string {
  let candidate = raw.trim().toLowerCase();
  // Strip MCP double-underscore prefixes (e.g. `mcp__tidehand__memory_search`).
  candidate = candidate.replace(/^mcp__[^/\s]+?__/u, '');
  // Strip dotted/colon/slash namespace prefixes (e.g. `tidehand.memory_search`).
  const lastSep = Math.max(candidate.lastIndexOf('.'), candidate.lastIndexOf(':'), candidate.lastIndexOf('/'));
  if (lastSep >= 0 && lastSep < candidate.length - 1) {
    candidate = candidate.slice(lastSep + 1);
  }
  return candidate;
}

/**
 * Identifies tool names that read or mutate BOT memory so non-owner callers
 * lacking bot memory access never observe Owner memory plaintext through run
 * step metadata, event streams, attention records, or markdown exports.
 */
export function isMemoryToolName(name: unknown): boolean {
  if (typeof name !== 'string') return false;
  const normalized = stripToolNamespacePrefix(name);
  if (!normalized) return false;
  return MEMORY_TOOL_NAMES.has(normalized) || normalized.startsWith('memory_') || normalized.endsWith('_memory');
}

/**
 * Checks whether an attention record belongs to a memory tool (e.g. `forget_memory`).
 */
export function isMemoryAttentionRecord(record: { details?: unknown } | undefined): boolean {
  if (!record?.details || typeof record.details !== 'object' || Array.isArray(record.details)) return false;
  const details = record.details as Record<string, unknown>;
  return isMemoryToolName(details.toolName) || isMemoryToolName(details.tool);
}

/**
 * Checks whether a run step or run-event payload represents a memory step/tool.
 */
export function isMemoryStepLike(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return rec.kind === 'memory' || isMemoryToolName(rec.name) || isMemoryToolName(rec.toolName);
}

/**
 * Resolves whether the given principal policy is permitted to view memory step
 * details belonging to a run. Fails closed when policy is non-owner and the run
 * or bot grant cannot be verified.
 */
export function canPolicyAccessRunMemory(
  policy: PrincipalAclPolicy | undefined,
  run: Pick<Run, 'request'> | undefined,
): boolean {
  if (!policy) return true;
  if (isOwnerPolicy(policy)) return true;
  if (!run?.request?.executor) return false;
  if (run.request.executor.kind === 'bot' && typeof run.request.executor.id === 'string' && run.request.executor.id) {
    if (!canAccessBotMemory(policy, run.request.executor.id)) return false;
    // Under `member_isolated`, never expose Owner or other members' memory steps in shared sessions.
    if (policy.capabilities.memoryAccess === 'member_isolated') {
      return resolveRunPrincipalId(run as Run) === policy.id;
    }
    return true;
  }
  return false;
}

/**
 * Redacts memory plaintext fields from a step or step-event payload while
 * preserving non-sensitive structural metadata (id, status, timestamps).
 */
export function redactMemoryStepRecord<T>(step: T): T {
  if (!isMemoryStepLike(step)) return step;
  const rec = step as Record<string, unknown>;
  const next: Record<string, unknown> = { ...rec };
  delete next.inputPreview;
  delete next.outputPreview;
  delete next.summary;
  delete next.error;
  delete next.errorDetail;
  delete next.input;
  delete next.output;
  delete next.args;
  delete next.result;
  delete next.detail;
  if (typeof next.label === 'string') {
    next.label = 'Memory';
  }
  if (typeof next.title === 'string') {
    next.title = 'Memory';
  }
  return next as T;
}

/**
 * Redacts all memory steps inside a run object's `steps` array, returning the
 * original reference if no step required redaction.
 */
export function redactMemoryStepsOnRun<T>(run: T): T {
  if (!run || typeof run !== 'object' || Array.isArray(run)) return run;
  const rec = run as Record<string, unknown>;
  if (!Array.isArray(rec.steps)) return run;
  let changed = false;
  const nextSteps = rec.steps.map((step) => {
    const redacted = redactMemoryStepRecord(step);
    if (redacted !== step) changed = true;
    return redacted;
  });
  return changed ? ({ ...rec, steps: nextSteps } as T) : run;
}
