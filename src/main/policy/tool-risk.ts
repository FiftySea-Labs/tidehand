import type { ExecutorPermissionPolicy, ToolAnnotations } from '../../shared/host';

/**
 * Shared heuristic matching destructive tool names across MCP tools, Flow tool
 * steps, and MCP App iframe tool invocations. Uses separator/word boundaries so
 * non-destructive prefixes like `dropbox` or `dropdown` are never misclassified.
 */
export const destructiveToolPattern =
  /(?:^|[_.\-/])(?:deletes?|removes?|unlink|rmdir|rm|trash|erase|drops?|destroys?|purges?|truncate|wipe|shred|revoke|terminate|kill|nuke|force[_.\-/]?push)(?:$|[_.\-/])/i;

function normalizeIdentifierWords(name: string): string {
  return name.replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2').replace(/([a-z0-9])([A-Z])/g, '$1_$2');
}

export type McpDestructiveClass = 'none' | 'mutating_hint' | 'irreversible';

/**
 * Classifies MCP tool destructiveness into three tiers:
 * - `irreversible`: tool name contains an explicit delete/purge/drop/erase verb.
 *   Always enforced by the `destructive_mcp` safety floor even under `trusted` mode.
 * - `mutating_hint`: tool declares `annotations.destructiveHint === true` without an
 *   irreversible verb (common for routine SaaS update tools because the MCP spec
 *   defaults `destructiveHint` to `true` for non-read-only tools). Confirmed and
 *   session/rule-rememberable under `ask`/`workspace_auto`; allowed under owner
 *   `trusted` mode when no definition drift / risk escalation is active.
 * - `none`: neither an irreversible verb nor `destructiveHint: true`.
 */
export function classifyMcpDestructiveness(toolName: string, annotations?: ToolAnnotations): McpDestructiveClass {
  if (destructiveToolPattern.test(normalizeIdentifierWords(toolName))) return 'irreversible';
  if (annotations?.destructiveHint === true) return 'mutating_hint';
  return 'none';
}

export function isIrreversibleMcpTool(toolName: string, annotations?: ToolAnnotations): boolean {
  return classifyMcpDestructiveness(toolName, annotations) === 'irreversible';
}

export function isDestructiveMcpTool(toolName: string, annotations?: ToolAnnotations): boolean {
  return classifyMcpDestructiveness(toolName, annotations) !== 'none';
}

/**
 * Returns true only when an MCP tool explicitly declares `readOnlyHint: true`
 * and is NOT flagged as destructive by either annotations or name heuristics.
 */
export function isReadOnlySafeMcpTool(toolName: string, annotations?: ToolAnnotations): boolean {
  return annotations?.readOnlyHint === true && !isDestructiveMcpTool(toolName, annotations);
}

/**
 * Single source of truth for whether a Flow under `workspace_auto` may expose
 * and invoke a trusted read-only MCP tool without an explicit per-tool Grant
 * (aligned with BOT `workspace_auto` read-only MCP ergonomics while keeping
 * write, untrusted, drifted, non-owner, and group calls gated).
 */
export function isFlowTrustedReadOnlyMcpExempt(params: {
  readonly policy: ExecutorPermissionPolicy;
  readonly nonOwnerRun: boolean;
  readonly isGroupChannel: boolean;
  readonly isNativeGroupChat: boolean;
  readonly privateOwnerGroup?: boolean;
  readonly serverTrustReadOnlyHint?: boolean;
  readonly toolName: string;
  readonly annotations?: ToolAnnotations;
  readonly riskEscalated?: boolean;
}): boolean {
  if (params.policy !== 'workspace_auto') return false;
  if (params.nonOwnerRun || params.isGroupChannel || (params.isNativeGroupChat && params.privateOwnerGroup !== true)) {
    return false;
  }
  if (params.serverTrustReadOnlyHint !== true || params.riskEscalated === true) return false;
  return isReadOnlySafeMcpTool(params.toolName, params.annotations);
}
