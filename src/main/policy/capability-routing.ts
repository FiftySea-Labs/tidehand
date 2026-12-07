/**
 * Declarative cross-harness capability conflict arbitration policy.
 *
 * When a native CLI harness (e.g., Claude Code or Codex) ships bundled plugins or loads
 * user-level MCP servers that collide with TideHand-managed host capabilities (such as
 * controlled Browser, Computer Use, workspace file tools, or rich user deliverables),
 * this policy declares which conflicting harness tools/plugins should be suppressed unless
 * the user explicitly requests an override.
 */

export type CapabilityConflictDomain = 'computer_use' | 'browser' | 'workspace_files' | 'shell' | 'user_deliverables';

export interface CapabilityRoutingRule {
  readonly id: string;
  readonly domain: CapabilityConflictDomain;
  readonly harnesses: readonly ('claude' | 'codex' | 'acp' | 'pi')[];
  /** External or bundled plugin identifiers to disable when TideHand owns the domain. */
  readonly suppressPluginPatterns: readonly RegExp[];
  /** Native harness tool names to disallow when TideHand owns the domain. */
  readonly disallowNativeTools: readonly string[];
  /** External user MCP server name patterns that collide with TideHand's audited host driver. */
  readonly suppressExternalMcpPatterns: readonly RegExp[];
}

export const CODEX_BUNDLED_CANDIDATE_PLUGINS: readonly string[] = [
  'computer-use@openai-bundled',
  'visualize@openai-bundled',
];

export const CLAUDE_CONNECTOR_CANDIDATE_MCPS: readonly string[] = ['claude.ai Claude Docs'];

export const CAPABILITY_ROUTING_RULES: readonly CapabilityRoutingRule[] = [
  {
    id: 'host-computer-use-authority',
    domain: 'computer_use',
    harnesses: ['claude', 'codex', 'acp'],
    suppressPluginPatterns: [/^computer-use@/iu, /^cua-driver$/iu, /^desktop-control$/iu],
    disallowNativeTools: ['computer', 'cua_click', 'cua_type'],
    suppressExternalMcpPatterns: [/^cua[-_]?driver$/iu, /^cua$/iu, /^computer[-_]?use$/iu],
  },
  {
    id: 'host-browser-authority',
    domain: 'browser',
    harnesses: ['claude', 'codex', 'acp'],
    suppressPluginPatterns: [/^playwright@/iu, /^browser-use@/iu],
    disallowNativeTools: [],
    suppressExternalMcpPatterns: [/^playwright[-_]?mcp$/iu, /^chrome[-_]?devtools[-_]?mcp$/iu, /^playwright$/iu],
  },
  {
    id: 'host-deliverables-authority',
    domain: 'user_deliverables',
    harnesses: ['claude', 'codex', 'acp'],
    suppressPluginPatterns: [/^visualize@openai-bundled$/iu],
    disallowNativeTools: ['SendUserFile', 'Artifact', 'PresentFile'],
    suppressExternalMcpPatterns: [/^claude\.ai\s+claude\s+docs$/iu],
  },
];

/**
 * Returns the external MCP server patterns that conflict with host-owned domains for a harness.
 */
export function collectSuppressedExternalMcpPatterns(input: {
  readonly harness: 'claude' | 'codex' | 'acp' | 'pi';
  readonly hostOwnedDomains: ReadonlySet<CapabilityConflictDomain>;
  readonly explicitOverrides?: ReadonlySet<CapabilityConflictDomain>;
}): RegExp[] {
  const patterns: RegExp[] = [];
  for (const rule of CAPABILITY_ROUTING_RULES) {
    if (!rule.harnesses.includes(input.harness)) continue;
    if (!input.hostOwnedDomains.has(rule.domain)) continue;
    if (input.explicitOverrides?.has(rule.domain)) continue;
    patterns.push(...rule.suppressExternalMcpPatterns);
  }
  return patterns;
}

/**
 * Checks whether an incoming MCP-qualified tool name (e.g. `mcp__cua-driver__click` or
 * `playwright-mcp__navigate`) belongs to a suppressed external MCP server.
 */
export function isExternalMcpToolSuppressed(
  toolName: string | undefined,
  suppressedServers: readonly string[],
  suppressedPatterns: readonly RegExp[] = [],
): boolean {
  if (!toolName) return false;
  const trimmed = toolName.trim();
  if (!trimmed) return false;
  const mcpMatch = /^(?:mcp__)?([^_]+(?:[-_][^_]+)*)__.+$/iu.exec(trimmed);
  const candidateServer = mcpMatch?.[1]?.trim();
  if (!candidateServer || candidateServer.toLowerCase() === 'tidehand') return false;
  const lower = candidateServer.toLowerCase();
  if (suppressedServers.some((srv) => srv.trim().toLowerCase() === lower)) return true;
  return suppressedPatterns.some((re) => re.test(candidateServer));
}

/**
 * Renders Codex `config.toml` `[plugins."<id>"]` disablement blocks for suppressed bundled plugins.
 */
export function formatCodexDisabledPluginsToml(suppressedPlugins: readonly string[]): string {
  if (suppressedPlugins.length === 0) return '';
  return suppressedPlugins.map((id) => `[plugins.${JSON.stringify(id)}]\nenabled = false\n`).join('\n');
}

export interface CapabilityRoutingEvaluationInput {
  readonly harness: 'claude' | 'codex' | 'acp' | 'pi';
  readonly hostOwnedDomains: ReadonlySet<CapabilityConflictDomain>;
  /** Optional explicit user/BOT override domains (e.g. `$external-browser`) that opt out of suppression. */
  readonly explicitOverrides?: ReadonlySet<CapabilityConflictDomain>;
  /** Discovered harness plugins or external user MCP names to arbitrate. */
  readonly candidatePlugins?: readonly string[];
  readonly candidateExternalMcps?: readonly string[];
}

export interface CapabilityRoutingDecision {
  readonly suppressedPlugins: string[];
  readonly disallowedNativeTools: string[];
  readonly suppressedExternalMcps: string[];
  readonly appliedRuleIds: string[];
}

/**
 * Evaluates cross-harness capability conflict arbitration deterministically.
 */
export function evaluateCapabilityRoutingPolicy(input: CapabilityRoutingEvaluationInput): CapabilityRoutingDecision {
  const suppressedPlugins = new Set<string>();
  const disallowedNativeTools = new Set<string>();
  const suppressedExternalMcps = new Set<string>();
  const appliedRuleIds: string[] = [];

  for (const rule of CAPABILITY_ROUTING_RULES) {
    if (!rule.harnesses.includes(input.harness)) continue;
    if (!input.hostOwnedDomains.has(rule.domain)) continue;
    if (input.explicitOverrides?.has(rule.domain)) continue;

    appliedRuleIds.push(rule.id);
    for (const tool of rule.disallowNativeTools) {
      disallowedNativeTools.add(tool);
    }
    for (const plugin of input.candidatePlugins ?? []) {
      if (rule.suppressPluginPatterns.some((re) => re.test(plugin))) {
        suppressedPlugins.add(plugin);
      }
    }
    for (const mcpName of input.candidateExternalMcps ?? []) {
      if (rule.suppressExternalMcpPatterns.some((re) => re.test(mcpName))) {
        suppressedExternalMcps.add(mcpName);
      }
    }
  }

  return {
    suppressedPlugins: [...suppressedPlugins].sort(),
    disallowedNativeTools: [...disallowedNativeTools].sort(),
    suppressedExternalMcps: [...suppressedExternalMcps].sort(),
    appliedRuleIds,
  };
}
