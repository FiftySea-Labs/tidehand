import type { PreparedRun, PromptBlockSource, PromptSegmentBlock, SystemSegments } from '../../shared/host';

/**
 * Creates a trimmed, immutable `PromptSegmentBlock`. Returns `undefined` when content is empty.
 */
export function promptBlock(
  id: string,
  source: PromptBlockSource,
  content: string | undefined,
): PromptSegmentBlock | undefined {
  if (!content || !content.trim()) return undefined;
  return { id, source, content };
}

/**
 * Constructs a `SystemSegments` container from optional/filterable tier arrays.
 */
export function createSystemSegments(tiers: {
  stable?: ReadonlyArray<PromptSegmentBlock | undefined>;
  context?: ReadonlyArray<PromptSegmentBlock | undefined>;
  volatile?: ReadonlyArray<PromptSegmentBlock | undefined>;
}): SystemSegments {
  const clean = (list?: ReadonlyArray<PromptSegmentBlock | undefined>): PromptSegmentBlock[] =>
    (list ?? []).filter((item): item is PromptSegmentBlock => Boolean(item && item.content.trim()));
  return {
    stable: clean(tiers.stable),
    context: clean(tiers.context),
    volatile: clean(tiers.volatile),
  };
}

/**
 * Returns a new `SystemSegments` with additional blocks appended to the specified cache tier.
 */
export function appendSystemBlocks(
  segments: SystemSegments,
  tier: keyof SystemSegments,
  blocks: ReadonlyArray<PromptSegmentBlock | undefined>,
): SystemSegments {
  const additions = blocks.filter((item): item is PromptSegmentBlock => Boolean(item && item.content.trim()));
  if (additions.length === 0) return segments;
  return {
    ...segments,
    [tier]: [...segments[tier], ...additions],
  };
}

/**
 * Renders all tiers (`stable -> context -> volatile`) into a single deterministic system prompt string.
 */
export function renderSystemSegments(segments: SystemSegments, separator = '\n'): string {
  return [...segments.stable, ...segments.context, ...segments.volatile].map((block) => block.content).join(separator);
}

/**
 * Splits `SystemSegments` along the cacheability boundary:
 * - `cacheablePrefix`: `stable` + `context` tiers (eligible for provider KV cache breakpoints)
 * - `volatileSuffix`: `volatile` tier (per-run clock, isolated output directory, dynamic runtime tail)
 */
export function splitSystemSegmentsForCache(
  segments: SystemSegments,
  separator = '\n',
): { cacheablePrefix: string; volatileSuffix: string } {
  const cacheablePrefix = [...segments.stable, ...segments.context].map((block) => block.content).join(separator);
  const volatileSuffix = segments.volatile.map((block) => block.content).join(separator);
  return { cacheablePrefix, volatileSuffix };
}

/**
 * Synchronizes `prepared.messages[0]` (`role: 'system'`) with `prepared.systemSegments`
 * so all harnesses always observe a single canonically ordered system message.
 */
export function syncPrimarySystemMessage(prepared: PreparedRun, separator = '\n'): void {
  if (!prepared.systemSegments) return;
  const rendered = renderSystemSegments(prepared.systemSegments, separator);
  const first = prepared.messages[0];
  if (first && first.role === 'system') {
    first.content = rendered;
  } else {
    prepared.messages.unshift({ role: 'system', content: rendered });
  }
}

export interface SegmentTokenBreakdown {
  system: number;
  skills: number;
  memory: number;
  compaction: number;
  total: number;
}

/**
 * Computes categorized token estimates directly from structured `SystemSegments`.
 */
export function computeSegmentTokenBreakdown(
  segments: SystemSegments,
  estimateTokens: (text: string) => number,
): SegmentTokenBreakdown {
  let system = 0;
  let skills = 0;
  let memory = 0;
  let compaction = 0;
  for (const block of [...segments.stable, ...segments.context, ...segments.volatile]) {
    const tokens = estimateTokens(block.content);
    if (block.source === 'skill_required' || block.source === 'skill_catalog') {
      skills += tokens;
    } else if (block.source === 'memory' || block.source === 'user_profile') {
      memory += tokens;
    } else if (block.source === 'compaction_summary') {
      compaction += tokens;
    } else {
      system += tokens;
    }
  }
  return {
    system,
    skills,
    memory,
    compaction,
    total: system + skills + memory + compaction,
  };
}
