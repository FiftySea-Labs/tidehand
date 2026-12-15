import type { Data, ToolAnnotations, ToolDefinition } from '../../../shared/host';
import {
  BROWSER_ACT_SPEC,
  BROWSER_OPEN_SPEC,
  BROWSER_READ_SPEC,
  BROWSER_SCREENSHOT_SPEC,
  BROWSER_SNAPSHOT_SPEC,
  isAnyBrowserToolName,
} from '../../integrations/browser';
import { isComputerToolName } from '../../integrations/computer-use';
import { isReadOnlySafeMcpTool } from '../../policy/tool-risk';
import { MANAGE_GROUP_CHAT_SPEC } from '../bot-collab-tools';
import { isRunSubagentPayloadReadOnly, RUN_SUBAGENT_SPEC } from '../subagents/schema';
import { CHANNEL_LIST_TARGETS_SPEC, CHANNEL_OUTBOUND_TOOL_NAMES } from '../channel-outbound-tools';
import { OFFICE_DOCS_TOOL_NAMES, OFFICE_DOCS_TOOL_SPECS } from '../office-docs-tools';
import { VAULT_LIST_SPEC } from '../secret-handoff-tools';
import { SESSION_MANAGE_SPEC } from '../session-tools';
import { RUN_SHELL_SPEC } from '../shell-tool';
import { DISCOVERY_TOOL_NAMES, type BuiltinToolSpec } from '../tool-registry';
import { HTTP_REQUEST_SPEC } from '../http-request-tool';
import { GENERATE_IMAGE_SPEC } from '../image-gen-tool';
import { WEB_FETCH_SPEC } from '../web-fetch';
import { WEB_SEARCH_SPEC } from '../web-search';
import { WORKSPACE_READ_SPECS, WORKSPACE_WRITE_SPECS } from '../workspace-tools';

const WORKSPACE_READ_TOOL_NAMES = new Set(WORKSPACE_READ_SPECS.map((spec) => spec.name));
const WORKSPACE_WRITE_TOOL_NAMES = new Set(WORKSPACE_WRITE_SPECS.map((spec) => spec.name));
const READ_ONLY_OFFICE_DOCS_TOOL_NAMES = new Set(
  OFFICE_DOCS_TOOL_SPECS.filter((spec) => spec.annotations.readOnlyHint === true).map((spec) => spec.name),
);

const CODE_NAV_TOOL_NAMES = new Set(['code_outline', 'code_references']);

const PLAN_MODE_FALLBACK_READONLY_TOOLS = new Set([
  'read_file',
  'read_image',
  'list_files',
  'search_files',
  'list_bots',
  'get_bot',
  'list_flows',
  'get_flow',
  'schedule_list',
  'memory_search',
  'tool_search',
  'tool_describe',
  'read_skill',
  'read_skill_file',
  'web_search',
  'web_fetch',
  'code_outline',
  'code_references',
  'session_list',
  'session_read',
  'session_search',
  ...READ_ONLY_OFFICE_DOCS_TOOL_NAMES,
  BROWSER_OPEN_SPEC.name,
  BROWSER_SNAPSHOT_SPEC.name,
  BROWSER_READ_SPEC.name,
  BROWSER_SCREENSHOT_SPEC.name,
]);

/**
 * Single source of truth for which tool names may be executed inside an
 * explicit Flow `kind: 'tool'` step (shared between preparation validation
 * in `register-tools.ts` and runtime dispatch in `flow-runtime-tools.ts`).
 */
export function isAllowedFlowToolStepName(
  toolName: string,
  options?: {
    hasMcpTool?: (name: string) => boolean;
  },
): boolean {
  if (!toolName) return false;
  if (
    WORKSPACE_READ_TOOL_NAMES.has(toolName) ||
    WORKSPACE_WRITE_TOOL_NAMES.has(toolName) ||
    OFFICE_DOCS_TOOL_NAMES.has(toolName) ||
    CHANNEL_OUTBOUND_TOOL_NAMES.has(toolName) ||
    CODE_NAV_TOOL_NAMES.has(toolName) ||
    toolName === RUN_SHELL_SPEC.name ||
    toolName === WEB_SEARCH_SPEC.name ||
    toolName === WEB_FETCH_SPEC.name ||
    toolName === HTTP_REQUEST_SPEC.name ||
    toolName === GENERATE_IMAGE_SPEC.name ||
    toolName === VAULT_LIST_SPEC.name ||
    isAnyBrowserToolName(toolName) ||
    isComputerToolName(toolName)
  ) {
    return true;
  }
  if (options?.hasMcpTool) {
    return options.hasMcpTool(toolName);
  }
  return toolName.startsWith('mcp_');
}

export function isReadOnlyFlowToolStepTarget(toolName: string): boolean {
  return (
    WORKSPACE_READ_TOOL_NAMES.has(toolName) ||
    CODE_NAV_TOOL_NAMES.has(toolName) ||
    READ_ONLY_OFFICE_DOCS_TOOL_NAMES.has(toolName) ||
    toolName === CHANNEL_LIST_TARGETS_SPEC.name ||
    toolName === WEB_FETCH_SPEC.name ||
    toolName === WEB_SEARCH_SPEC.name ||
    toolName === VAULT_LIST_SPEC.name ||
    toolName === BROWSER_OPEN_SPEC.name ||
    toolName === BROWSER_SNAPSHOT_SPEC.name ||
    toolName === BROWSER_READ_SPEC.name ||
    toolName === BROWSER_SCREENSHOT_SPEC.name
  );
}

/**
 * Single source of truth for whether a tool call is permitted in Plan Mode
 * (read-only analysis & inspection). Shared identically between `tools.ts`
 * runtime gating and `security-stamps.ts` mid-run Plan Mode drift validation.
 */
export function isPlanModeReadOnlyTool(
  toolName: string,
  spec?: Pick<BuiltinToolSpec, 'domain' | 'annotations'> | Pick<ToolDefinition, 'annotations'>,
  options?: {
    input?: Data;
    mcpTool?: { name: string; annotations?: ToolAnnotations };
  },
): boolean {
  if (!toolName) return false;
  if (DISCOVERY_TOOL_NAMES.has(toolName)) return true;

  const isReadOnlyManageAction =
    (toolName === SESSION_MANAGE_SPEC.name || toolName === MANAGE_GROUP_CHAT_SPEC.name) &&
    options?.input?.action === 'list';
  if (isReadOnlyManageAction) return true;

  if (toolName === RUN_SUBAGENT_SPEC.name && isRunSubagentPayloadReadOnly(options?.input)) {
    return true;
  }

  const isReadOnlyBrowserAct =
    toolName === BROWSER_ACT_SPEC.name &&
    (options?.input?.action === 'scroll' || options?.input?.action === 'wait' || options?.input?.action === 'hover');
  if (isReadOnlyBrowserAct) return true;

  if (toolName.startsWith('mcp_')) {
    return Boolean(options?.mcpTool && isReadOnlySafeMcpTool(options.mcpTool.name, options.mcpTool.annotations));
  }

  if (spec) {
    const isMcpDomain = 'domain' in spec && spec.domain === 'mcp';
    if (!isMcpDomain && spec.annotations?.readOnlyHint === true) {
      return true;
    }
    if (!isMcpDomain && spec.annotations?.readOnlyHint === false) {
      return false;
    }
  }

  return PLAN_MODE_FALLBACK_READONLY_TOOLS.has(toolName);
}
