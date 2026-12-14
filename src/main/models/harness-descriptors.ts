import { OPENCODE_EAGER_TOOL_CAP } from '../../shared/opencode-models';
import type { Kind } from './types';

export type HarnessToolBridgeMode = 'direct_api' | 'stdio_mcp_bridge' | 'streamable_http_or_stdio_mcp';
export type HarnessCompactionOwnership = 'host_warm_session' | 'native_cli' | 'host_cold_summary';

/**
 * Declarative capability metadata for each supported AI runtime/harness kind.
 * Centralizes native CLI tool alignment, MCP bridge transport capabilities,
 * compaction ownership, and eager tool budget defaults so execution-profile and
 * bridge code never scatter hardcoded kind checks.
 */
export interface HarnessDescriptor {
  readonly kind: Kind;
  /** Whether native CLI file/shell tools align with TideHand's host-enforced boundaries. */
  readonly supportsNativeCliTools: boolean;
  /** Host file tool names superseded when native CLI tools are active for this harness. */
  readonly nativeSupersededFileTools?: readonly string[];
  /** How TideHand-controlled tools are bridged into this runtime. */
  readonly toolBridgeMode: HarnessToolBridgeMode;
  /** How context compaction is owned for this harness (warm prefix reuse, native CLI, or cold host summary). */
  readonly compactionOwnership: HarnessCompactionOwnership;
  /** Whether this runtime natively supports Streamable HTTP MCP servers. */
  readonly supportsStreamableHttpMcp: boolean;
  /** Whether this runtime supports `tool.terminalHint` turn-termination hooks. */
  readonly supportsTerminalToolHint: boolean;
  /** Optional default eager tool declaration byte cap for bridged MCP catalogs. */
  readonly defaultMaxEagerBytes?: number;
  /** Optional default eager tool count cap for bridged MCP catalogs. */
  readonly defaultMaxEagerTools?: number;
}

export const HARNESS_DESCRIPTORS: Readonly<Record<Kind, HarnessDescriptor>> = {
  pi: {
    kind: 'pi',
    supportsNativeCliTools: false,
    toolBridgeMode: 'direct_api',
    compactionOwnership: 'host_warm_session',
    supportsStreamableHttpMcp: false,
    supportsTerminalToolHint: false,
  },
  codex: {
    kind: 'codex',
    supportsNativeCliTools: true,
    nativeSupersededFileTools: ['read_file', 'write_file', 'edit_file', 'list_files', 'search_files'],
    toolBridgeMode: 'streamable_http_or_stdio_mcp',
    compactionOwnership: 'native_cli',
    supportsStreamableHttpMcp: true,
    supportsTerminalToolHint: false,
  },
  claude: {
    kind: 'claude',
    supportsNativeCliTools: true,
    nativeSupersededFileTools: ['read_file', 'write_file', 'edit_file', 'list_files', 'search_files'],
    toolBridgeMode: 'streamable_http_or_stdio_mcp',
    compactionOwnership: 'native_cli',
    supportsStreamableHttpMcp: true,
    supportsTerminalToolHint: true,
  },
  opencode: {
    kind: 'opencode',
    supportsNativeCliTools: false,
    toolBridgeMode: 'streamable_http_or_stdio_mcp',
    compactionOwnership: 'host_cold_summary',
    supportsStreamableHttpMcp: true,
    supportsTerminalToolHint: false,
    defaultMaxEagerTools: OPENCODE_EAGER_TOOL_CAP,
  },
  antigravity: {
    kind: 'antigravity',
    supportsNativeCliTools: true,
    // Antigravity CLI exposes native read_file/write_file/edit_file but has no dedicated
    // Glob/Grep file-search tools; keep TideHand's list_files and search_files available
    // (critical in Plan Mode and allowShell=false runs where run_command is disabled).
    nativeSupersededFileTools: ['read_file', 'write_file', 'edit_file'],
    toolBridgeMode: 'streamable_http_or_stdio_mcp',
    compactionOwnership: 'host_cold_summary',
    supportsStreamableHttpMcp: true,
    supportsTerminalToolHint: false,
    defaultMaxEagerBytes: 12_000,
  },
  'acp-plugin': {
    kind: 'acp-plugin',
    supportsNativeCliTools: false,
    toolBridgeMode: 'streamable_http_or_stdio_mcp',
    compactionOwnership: 'host_cold_summary',
    supportsStreamableHttpMcp: true,
    supportsTerminalToolHint: false,
  },
};

export function getHarnessDescriptor(kind: Kind): HarnessDescriptor {
  return HARNESS_DESCRIPTORS[kind];
}

export function listNativeCliAlignedKinds(): Kind[] {
  return (Object.values(HARNESS_DESCRIPTORS) as HarnessDescriptor[])
    .filter((d) => d.supportsNativeCliTools)
    .map((d) => d.kind);
}
