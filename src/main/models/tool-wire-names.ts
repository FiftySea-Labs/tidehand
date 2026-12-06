import { createHash } from 'node:crypto';

export type WireNameDialect = 'canonical' | 'claude_mcp' | 'acp_hashed';

const SAFE_WIRE_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/u;

/**
 * Encodes a canonical TideHand tool name into the wire name expected by a given harness dialect.
 * - `canonical`: preserves canonical tool name when safe (used by Pi, Codex, OpenAI/Anthropic APIs).
 * - `claude_mcp`: prefixes with `mcp__tidehand__` for Claude Agent SDK MCP bridge.
 * - `acp_hashed`: produces a deterministic <=64-char ASCII slug with 8-char SHA-256 suffix when needed.
 */
export function encodeToolWireName(canonicalName: string, dialect: WireNameDialect): string {
  if (dialect === 'canonical') return canonicalName;
  if (dialect === 'claude_mcp') {
    return canonicalName.startsWith('mcp__tidehand__') ? canonicalName : `mcp__tidehand__${canonicalName}`;
  }
  const slug = canonicalName
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '_')
    .replace(/^_+|_+$/gu, '')
    .slice(0, 32);
  const hash = createHash('sha256').update(canonicalName).digest('hex').slice(0, 8);
  return slug ? `tidehand_${slug}_${hash}` : `tidehand_${hash}`;
}

/**
 * Resolves a wire tool name received from any harness back to its canonical TideHand tool name
 * using an optional lookup map for hashed/indexed dialects.
 */
export function decodeToolWireName(wireName: string, reverseMap?: ReadonlyMap<string, string>): string {
  if (reverseMap?.has(wireName)) return reverseMap.get(wireName)!;
  if (wireName.startsWith('mcp__tidehand__')) return wireName.slice('mcp__tidehand__'.length);
  if (wireName.startsWith('tidehand__')) return wireName.slice('tidehand__'.length);
  return wireName;
}

/**
 * Returns true when a tool name already satisfies strict cross-provider wire identifier rules.
 */
export function isValidCanonicalWireName(name: string): boolean {
  return SAFE_WIRE_NAME_RE.test(name);
}
