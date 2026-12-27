export {
  DEFAULT_DEEPSEEK_HARNESS_MODELS,
  DEEPSEEK_HARNESS_CAPABILITIES,
  DEEPSEEK_HARNESS_ENGINE_ID,
  DEEPSEEK_HARNESS_INSTALL_COMMAND,
  DEEPSEEK_HARNESS_MIN_NODE_VERSION,
  DEEPSEEK_HARNESS_NODE_INSTALL_COMMAND,
  DEEPSEEK_HARNESS_PLUGIN_ID,
  DEEPSEEK_HARNESS_PRESET_ID,
  deepSeekNodeInstallCommand,
  discoverLocalNodeExecutable,
  ensureDeepSeekHarnessHome,
  inspectLocalDeepSeekHarness,
  isNodeVersionSatisfied,
  type LocalDeepSeekHarnessInfo,
} from './deepseek-harness';
export {
  discoverAcpCatalog,
  executeAcpTurn,
  resolveAcpPromptIdleTimeoutMs,
  type AcpCatalogOptions,
  type AcpSpawnSpec,
  type AcpTurnProfile,
} from './driver';
export {
  createAcpToolBridge,
  stableExposedToolName,
  toolCatalogFingerprint,
  type AcpMcpBridgeOptions,
  type AcpMcpServerSpec,
  type AcpToolBridge,
  type ActiveToolTurn,
  type McpBackfillEntry,
} from './http-mcp-bridge';
export {
  acpNativeModePoolSuffix,
  resolveAcpDesiredSessionMode,
  resolveAcpNativeWorkspaceMode,
  resolveAcpSessionCwd,
  type AcpNativeWorkspaceMode,
} from './native-tools';
export { createAcpPermissionGate, type AcpPermissionGate, type AcpPermissionGateOptions } from './permission-gate';
export {
  ACP_CLIENT_CAPABILITIES,
  ACP_CLIENT_INFO,
  ACP_PROTOCOL_VERSION,
  compareSemver,
  extractAcpToolName,
  extractAcpToolPaths,
  flattenAcpConfigValues,
  matchesAcpModelSelection,
  normalizeAcpUsage,
  parseAcpAgentCapabilities,
  parseAcpSessionOptions,
  type AcpAgentCapabilities,
  type ParseAcpCapabilitiesOptions,
  type ParsedAcpSessionOptions,
} from './protocol';
export { AcpSessionPool, type AcpSessionPoolOptions, type WarmAcpSession } from './session-pool';
export {
  AcpUpdateTranslator,
  LeadingThoughtSplitter,
  MAX_REPEATED_TOOL_FAILURES,
  type AcpUpdateTranslatorCallbacks,
} from './translator';
