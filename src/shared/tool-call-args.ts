import type { Data } from './host';

function isPlainRecord(value: unknown): value is Data {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Normalizes `tool_call` inputs when a model flattens target parameters at the top level
 * (e.g. `{ name: "mcp_...", pages: [...] }`) or uses the `input` alias instead of `arguments`,
 * so host-side and bridge-side dispatch succeed cleanly instead of dropping arguments.
 */
export function normalizeToolCallInput(rawArgs: unknown): unknown {
  if (!isPlainRecord(rawArgs)) return rawArgs;
  if (typeof rawArgs.arguments === 'string') {
    const trimmed = rawArgs.arguments.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (isPlainRecord(parsed)) {
          return { ...rawArgs, arguments: parsed };
        }
      } catch {
        // Leave malformed JSON strings untouched so schema validation reports them clearly.
      }
    }
    return rawArgs;
  }
  if (rawArgs.arguments !== undefined && rawArgs.arguments !== null) return rawArgs;
  const hadNullArguments = rawArgs.arguments === null;
  const { name, input, arguments: _nullArgs, ...rest } = rawArgs;
  if (typeof name !== 'string' || !name.trim()) return rawArgs;
  const restKeys = Object.keys(rest);
  if (restKeys.length === 0) {
    if (isPlainRecord(input)) {
      return { name, arguments: input };
    }
    return hadNullArguments ? { name, arguments: {} } : rawArgs;
  }
  if (input === undefined) {
    return { name, arguments: rest };
  }
  return { name, arguments: { input, ...rest } };
}

/**
 * Extracts requested tool names from `tool_describe` inputs supporting both
 * singular `name: string` and plural `names: string[]`, deduplicated and capped.
 */
export function extractDescribeToolNames(rawArgs: unknown, maxNames = 8): string[] {
  if (!isPlainRecord(rawArgs)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (value: unknown) => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed) || out.length >= maxNames) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  if (Array.isArray(rawArgs.names)) {
    for (const entry of rawArgs.names) push(entry);
  }
  push(rawArgs.name);
  return out;
}

export function splitToolSearchWords(value: string): string[] {
  return value
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((token) => token.length > 0);
}

export interface ToolSearchCandidate {
  name: string;
  originalName: string;
  description: string;
  inputSchema: Data;
}

/**
 * Ranks bridge-overflow deferred tools for `tool_search` using the same lexical
 * scoring rules as the host progressive discovery registry.
 */
export function rankBridgeDeferredTools(
  deferred: readonly ToolSearchCandidate[],
  rawArgs: unknown,
): Array<{ candidate: ToolSearchCandidate; exact: boolean; score: number; index: number }> {
  if (!isPlainRecord(rawArgs) || deferred.length === 0) return [];
  const rawQueries: string[] = [];
  if (Array.isArray(rawArgs.queries)) {
    for (const q of rawArgs.queries) {
      if (typeof q === 'string' && q.trim()) rawQueries.push(q.trim().toLowerCase());
    }
  }
  if (typeof rawArgs.query === 'string' && rawArgs.query.trim()) {
    rawQueries.push(rawArgs.query.trim().toLowerCase());
  }
  if (rawQueries.length === 0) return [];
  const terms = new Set(rawQueries.flatMap(splitToolSearchWords));

  return deferred
    .map((candidate, index) => {
      const nameWords = new Set(splitToolSearchWords(`${candidate.originalName} ${candidate.name}`));
      const descWords = new Set(splitToolSearchWords(candidate.description));
      const origLower = candidate.originalName.toLowerCase();
      const exposedLower = candidate.name.toLowerCase();
      const exact = rawQueries.some((q) => q === origLower || q === exposedLower);
      let score = 0;
      for (const term of terms) {
        if (nameWords.has(term)) score += 3;
        else if (descWords.has(term)) score += 1;
      }
      return { candidate, exact, score, index };
    })
    .filter((item) => item.exact || item.score > 0)
    .sort((a, b) => Number(b.exact) - Number(a.exact) || b.score - a.score || a.index - b.index);
}
