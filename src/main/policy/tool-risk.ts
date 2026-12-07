import type { ToolAnnotations } from '../../shared/host';

/**
 * Shared heuristic matching destructive tool names across MCP tools, Flow tool
 * steps, and MCP App iframe tool invocations. Uses separator/word boundaries so
 * non-destructive prefixes like `dropbox` or `dropdown` are never misclassified.
 */
export const destructiveToolPattern =
  /(?:^|[_.\-/])(?:delete|remove|unlink|rmdir|trash|erase|drop|destroy|purge)(?:$|[_.\-/])/i;

function normalizeIdentifierWords(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1_$2');
}

export function isDestructiveMcpTool(toolName: string, annotations?: ToolAnnotations): boolean {
  return annotations?.destructiveHint === true || destructiveToolPattern.test(normalizeIdentifierWords(toolName));
}

/**
 * Returns true only when an MCP tool explicitly declares `readOnlyHint: true`
 * and is NOT flagged as destructive by either annotations or name heuristics.
 */
export function isReadOnlySafeMcpTool(toolName: string, annotations?: ToolAnnotations): boolean {
  return annotations?.readOnlyHint === true && !isDestructiveMcpTool(toolName, annotations);
}
