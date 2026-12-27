import type { ToolExecutionProfile } from '../execution-profile';
import type { AcpToolBridge } from './http-mcp-bridge';
import type { RejectedAcpPermission } from './permission-gate';

const RECOVERABLE_STRICT_NATIVE_REJECTION_REASONS: ReadonlySet<string> = new Set([
  'unauthorized_tool',
  'strict_mode_disabled',
  'suppressed_tool',
]);

const CONTROLLED_ALTERNATIVE_PRIORITY = [
  'run_shell',
  'read_file',
  'write_file',
  'edit_file',
  'search_files',
  'list_files',
] as const;

export function resolveStrictModeControlledAlternatives(bridge: AcpToolBridge | undefined): string[] {
  if (!bridge || bridge.exposedNames.size === 0) return [];
  const found: string[] = [];
  for (const name of CONTROLLED_ALTERNATIVE_PRIORITY) {
    if (bridge.exposedNames.has(name)) found.push(name);
  }
  return found;
}

/**
 * Builds a concise host tool-boundary notice prepended to the first prompt of a
 * strict-mode (or shell-disabled) ACP session so runtimes that still advertise
 * built-in CLI tools route directly to controlled TideHand MCP tools instead.
 */
export function buildStrictNativeToolGuardrailPrefix(
  executionProfile: ToolExecutionProfile | undefined,
  allowedNativeTools: readonly RegExp[] | undefined,
  bridge: AcpToolBridge | undefined,
): string | undefined {
  const isStrict = executionProfile?.mode === 'host_controlled_strict';
  const nativeShellAllowed = Boolean(allowedNativeTools?.some((pattern) => pattern.test('run_command')));
  if (!isStrict && nativeShellAllowed) return undefined;
  const alternatives = resolveStrictModeControlledAlternatives(bridge);
  const altHint =
    alternatives.length > 0
      ? `Use the provided TideHand MCP tools (${alternatives.join(', ')}) instead, or answer directly from available context.`
      : 'Answer directly from the available context and authorized MCP tools.';
  return `[Host Tool Boundary] Built-in CLI tools (such as run_command, write_file, edit_file) are disabled in this run and calling them aborts the turn. ${altHint}`;
}

/**
 * Returns true strictly when every rejected permission in the slice is a host-disabled
 * native tool mismatch (`unauthorized_tool`, `strict_mode_disabled`, `suppressed_tool`).
 * Never returns true for user denials, sensitive/protected paths, or policy tightening.
 */
export function isRecoverableStrictNativeRejection(rejectedPermissions: readonly RejectedAcpPermission[]): boolean {
  if (rejectedPermissions.length === 0) return false;
  return rejectedPermissions.every((entry) => RECOVERABLE_STRICT_NATIVE_REJECTION_REASONS.has(entry.reason));
}

/**
 * Builds the single-shot recovery follow-up prompt sent on the same live ACP session
 * so prior tool results remain intact while steering the model onto controlled tools.
 */
export function buildStrictNativeToolRecoveryPrompt(
  rejectedPermissions: readonly RejectedAcpPermission[],
  bridge: AcpToolBridge | undefined,
): string {
  const rejectedNames = [
    ...new Set(rejectedPermissions.map((entry) => entry.toolName?.trim()).filter((n): n is string => Boolean(n))),
  ];
  const toolSummary = rejectedNames.length > 0 ? rejectedNames.join(', ') : 'built-in CLI tool';
  const alternatives = resolveStrictModeControlledAlternatives(bridge);
  const altHint =
    alternatives.length > 0
      ? `Use the provided TideHand MCP tools (${alternatives.join(', ')}) instead, or answer directly from the data already gathered in this session.`
      : 'Do not invoke any built-in CLI tools; complete your answer directly from the data already gathered in this session.';
  return `[Host Policy Notice] Built-in CLI tool (${toolSummary}) is disabled in this session and was blocked. Do NOT call built-in CLI tools (such as run_command, write_file, edit_file). ${altHint}`;
}
