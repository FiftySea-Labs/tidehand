import type { ToolAnnotations } from '../../shared/host';

/**
 * Shared heuristic matching destructive tool names across MCP tools, Flow tool
 * steps, and MCP App iframe tool invocations.
 */
export const destructiveToolPattern = /(?:delete|remove|unlink|rmdir|trash|erase|drop|destroy|purge)/i;

export function isDestructiveMcpTool(toolName: string, annotations?: ToolAnnotations, qualifiedName?: string): boolean {
  return (
    annotations?.destructiveHint === true ||
    destructiveToolPattern.test(toolName) ||
    (typeof qualifiedName === 'string' && destructiveToolPattern.test(qualifiedName))
  );
}
