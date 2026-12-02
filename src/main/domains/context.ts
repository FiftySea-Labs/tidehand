import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import {
  HostError,
  type Data,
  type Item,
  type ModelSelection,
  type PromptMessage,
  type Store,
} from '../../shared/host';
import { id } from './common';
import { BOT_CAPABILITY_PROMPT } from './capability-prompt';
import { readBoundedFile } from './skills';

const DEFAULT_CONTEXT_WINDOW = 128_000;
const OUTPUT_HEADROOM_RATIO = 0.2;
const MIN_HISTORY_TOKENS = 2_000;
const MAX_WORKSPACE_INSTRUCTIONS_CHARS = 32_000;
const MAX_MEMORY_INJECT_BYTES = 8_192;
const MAX_COMPACTION_SUMMARY_CHARS = 6_000;
const MAX_COMPACTION_TRANSCRIPT_BYTES = 48 * 1024;
const MIN_SEMANTIC_SUMMARY_CHARS = 24;
const COMPACTION_SECRET_RE =
  /\b(?:sk-[a-zA-Z0-9_-]{16,}|gh[pousr]_[a-zA-Z0-9]{20,}|xox[baprs]-[a-zA-Z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|Bearer\s+[a-zA-Z0-9._-]{16,})\b/g;

export type SessionCompaction = Item & {
  botId: string;
  sessionId: string;
  coveredUntilSeq: number;
  summary: string;
  beforeTokens: number;
  afterTokens: number;
  sourceIds: string[];
  invalidated: boolean;
  createdAt: number;
};

export type ContextBreakdown = {
  usedTokens: number;
  windowTokens: number;
  estimated: boolean;
  categories: {
    system: number;
    memory: number;
    tools: number;
    skills: number;
    messages: number;
  };
  messageCount: number;
  compactedCount: number;
  lastCompaction?: {
    beforeTokens: number;
    afterTokens: number;
    coveredUntilSeq: number;
    createdAt: number;
    summary: string;
  };
};

export type ContextMessage = {
  id: string;
  seq: number;
  role: 'user' | 'assistant' | 'system';
  text: string;
  kind?: string;
  createdAt: number;
  userMessageId?: string;
  attachments?: Array<{ name: string; bytes: number; kind: string }>;
};

export type CompactionSummarizer = (params: {
  botId: string;
  botName: string;
  selection?: ModelSelection;
  messages: ContextMessage[];
  instructions?: string;
}) => Promise<string | undefined>;

/**
 * Estimates token count using a CJK-aware heuristic (~1.5 chars per CJK token, ~4 chars per Latin token).
 */
export function estimateTokens(value: string): number {
  if (!value) return 0;
  let cjk = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af)
    ) {
      cjk++;
    }
  }
  const other = value.length - cjk;
  return Math.max(1, Math.ceil(cjk / 1.5 + other / 4));
}

/**
 * Reads AGENTS.md or CLAUDE.md from an explicitly bound BOT workspace directory, bounded to 32 KB.
 */
export function readWorkspaceInstructions(workspacePath?: string): { fileName: string; content: string } | undefined {
  if (!workspacePath) return undefined;
  let root: string;
  try {
    root = realpathSync(workspacePath);
  } catch {
    return undefined;
  }
  for (const fileName of ['AGENTS.md', 'CLAUDE.md']) {
    const candidate = join(root, fileName);
    if (!existsSync(candidate)) continue;
    try {
      const content = readBoundedFile(candidate, root, MAX_WORKSPACE_INSTRUCTIONS_CHARS).trim();
      if (content) return { fileName, content };
    } catch {}
  }
  return undefined;
}

/**
 * Resolves the effective context window size for a BOT's active model selection from the model catalog.
 */
export function resolveContextWindow(store: Store, selection?: ModelSelection): number {
  const models = store.list<
    Item & {
      connectionId?: string;
      modelId?: string;
      modelKey?: string;
      contextWindow?: number;
      overrides?: { contextWindow?: number };
    }
  >('models');
  const windowOf = (row?: { contextWindow?: number; overrides?: { contextWindow?: number } }) =>
    row?.overrides?.contextWindow ?? row?.contextWindow;

  if (selection?.kind === 'direct') {
    const hit = models.find((m) => m.connectionId === selection.connectionId && m.modelId === selection.modelId);
    const size = windowOf(hit);
    if (typeof size === 'number' && size >= 4096) return size;
  } else if (selection?.kind === 'providerRoute') {
    const hit = models.find((m) => m.modelKey === selection.modelKey);
    const size = windowOf(hit);
    if (typeof size === 'number' && size >= 4096) return size;
  } else if (selection?.kind === 'modelRoute') {
    const route = store.get<
      Item & { candidates?: Array<{ connectionId: string; modelId?: string; enabled?: boolean }> }
    >('routes', selection.routeId);
    const first = route?.candidates?.find((c) => c.enabled !== false);
    if (first) {
      const hit = models.find(
        (m) => m.connectionId === first.connectionId && (!first.modelId || m.modelId === first.modelId),
      );
      const size = windowOf(hit);
      if (typeof size === 'number' && size >= 4096) return size;
    }
  }
  return DEFAULT_CONTEXT_WINDOW;
}

/**
 * Selects active memories under an explicit byte budget (8 KB) so system instructions stay predictable.
 */
export function selectMemoriesForBudget(
  items: Array<{ id: string; text: string }>,
): Array<{ id: string; text: string }> {
  const chosen: Array<{ id: string; text: string }> = [];
  let bytes = 0;
  for (const item of items) {
    const size = Buffer.byteLength(item.text, 'utf8');
    if (bytes + size > MAX_MEMORY_INJECT_BYTES && chosen.length > 0) break;
    bytes += size;
    chosen.push(item);
    if (chosen.length >= 40) break;
  }
  return chosen;
}

/**
 * Returns the latest valid (non-invalidated) compaction record for a BOT session.
 */
export function latestCompaction(store: Store, botId: string, sessionId: string): SessionCompaction | undefined {
  return store
    .list<SessionCompaction>('session_compactions')
    .filter((row) => row.botId === botId && row.sessionId === sessionId && !row.invalidated)
    .sort((a, b) => b.coveredUntilSeq - a.coveredUntilSeq || b.createdAt - a.createdAt)[0];
}

/**
 * Marks compactions referencing any removed message or memory source as invalidated (F17 source safety).
 */
export function invalidateCompactions(store: Store, botId: string, sourceIds: string[]): number {
  if (!sourceIds.length) return 0;
  const removed = new Set(sourceIds);
  let count = 0;
  for (const row of store.list<SessionCompaction>('session_compactions')) {
    if (row.botId !== botId || row.invalidated) continue;
    if (row.sourceIds.some((ref) => removed.has(ref))) {
      store.put<SessionCompaction>('session_compactions', { ...row, invalidated: true });
      count++;
    }
  }
  return count;
}

/**
 * Selects history messages within the dynamic context token budget after any active compaction boundary.
 */
export function selectHistoryWithinBudget<T extends ContextMessage>(
  prior: T[],
  compaction: SessionCompaction | undefined,
  windowTokens: number,
  fixedTokens: number,
  maxMessages?: number,
): { history: T[]; compactedCount: number; summary?: string } {
  const afterBoundary = compaction ? prior.filter((msg) => msg.seq > compaction.coveredUntilSeq) : prior;
  const compactedCount = prior.length - afterBoundary.length;
  const scoped =
    typeof maxMessages === 'number'
      ? afterBoundary.slice(Math.max(0, afterBoundary.length - maxMessages))
      : afterBoundary;
  const usable = Math.max(MIN_HISTORY_TOKENS, Math.floor(windowTokens * (1 - OUTPUT_HEADROOM_RATIO)) - fixedTokens);
  let remaining = usable;
  const history: T[] = [];
  for (const message of [...scoped].reverse()) {
    const cost = estimateTokens(message.text) + (message.attachments?.length ?? 0) * 120;
    if (cost > remaining && history.length > 0) break;
    remaining -= cost;
    history.unshift(message);
  }
  return {
    history,
    compactedCount,
    summary: compaction?.summary,
  };
}

/**
 * Builds a deterministic, source-attributed summary when compacting a conversation session.
 */
export function buildCompactionSummary(messages: ContextMessage[], instructions?: string): string {
  const header = instructions?.trim()
    ? `Compacted conversation summary (focus: ${instructions.trim().slice(0, 200)}):`
    : 'Compacted conversation summary:';
  const lines: string[] = [header];
  let budget = MAX_COMPACTION_SUMMARY_CHARS - header.length - 32;
  const pairs = messages.filter((m) => m.role === 'user' || m.role === 'assistant');
  const head = pairs.slice(0, 4);
  const tail = pairs.length > 10 ? pairs.slice(-6) : pairs.slice(4);
  const middleCount = Math.max(0, pairs.length - head.length - tail.length);

  const appendEntry = (msg: ContextMessage) => {
    const roleLabel = msg.role === 'user' ? 'User' : 'Assistant';
    const compact = msg.text.replace(/\s+/g, ' ').trim().slice(0, 420);
    const line = `- [${roleLabel} #${msg.seq}] ${compact}${msg.text.length > 420 ? '…' : ''}`;
    if (line.length + 1 <= budget) {
      lines.push(line);
      budget -= line.length + 1;
    }
  };

  for (const msg of head) appendEntry(msg);
  if (middleCount > 0) {
    const note = `- [… ${middleCount} earlier turns condensed …]`;
    if (note.length + 1 <= budget) {
      lines.push(note);
      budget -= note.length + 1;
    }
  }
  for (const msg of tail) appendEntry(msg);
  return lines.join('\n');
}

/**
 * Computes the UI context usage breakdown for a BOT session, combining real reported usage when available
 * with deterministic category estimates.
 */
export function inspectSessionContext(
  store: Store,
  params: {
    botId: string;
    sessionId?: string;
    botName: string;
    botRole: string;
    workspacePath?: string;
    selection?: ModelSelection;
    memories: Array<{ id: string; text: string }>;
    messages: ContextMessage[];
    lastReportedContextTokens?: number;
  },
): ContextBreakdown {
  const windowTokens = resolveContextWindow(store, params.selection);
  const workspaceDoc = readWorkspaceInstructions(params.workspacePath);
  const systemText = [
    `You are ${params.botName}.`,
    params.botRole,
    BOT_CAPABILITY_PROMPT,
    workspaceDoc?.content ?? '',
  ].join('\n');
  const systemTokens = estimateTokens(systemText);
  const selectedMemories = selectMemoriesForBudget(params.memories);
  const memoryTokens = selectedMemories.reduce((sum, item) => sum + estimateTokens(item.text), 0);

  // Estimate active skills (compact catalog index) and MCP tools footprint for this BOT.
  const skillOptOuts = new Set(
    store
      .list<Item & { skillId: string; executor: { kind: string; id: string } }>('skill_optouts')
      .filter((row) => row.executor?.kind === 'bot' && row.executor?.id === params.botId)
      .map((row) => row.skillId),
  );
  const activeSkills = store
    .list<Item & { enabled?: boolean; status?: string; name?: string; description?: string }>('skills')
    .filter((row) => row.enabled === true && row.status !== 'removed' && !skillOptOuts.has(row.id));
  const skillsTokens = activeSkills.reduce(
    (sum, row) => sum + estimateTokens(`- [${row.id}] ${row.name ?? ''}: ${row.description ?? ''}`),
    activeSkills.length > 0 ? 24 : 0,
  );

  const toolGrants = store
    .list<Item & { revoked?: boolean; executor: { kind: string; id: string } }>('grants')
    .filter((g) => !g.revoked && g.executor?.kind === 'bot' && g.executor?.id === params.botId);
  const toolsTokens = toolGrants.length * 160;

  const compaction = params.sessionId ? latestCompaction(store, params.botId, params.sessionId) : undefined;
  const conversational = params.messages.filter((m) => m.role === 'user' || m.role === 'assistant');
  const activeMessages = compaction ? conversational.filter((m) => m.seq > compaction.coveredUntilSeq) : conversational;
  const compactedCount = conversational.length - activeMessages.length;

  const summaryTokens = compaction ? estimateTokens(compaction.summary) : 0;
  const messageTokens =
    summaryTokens +
    activeMessages.reduce((sum, msg) => sum + estimateTokens(msg.text) + (msg.attachments?.length ?? 0) * 180, 0);

  const estimatedTotal = systemTokens + memoryTokens + skillsTokens + toolsTokens + messageTokens;
  const hasReal =
    typeof params.lastReportedContextTokens === 'number' &&
    params.lastReportedContextTokens > 0 &&
    activeMessages.length > 0;
  const usedTokens = hasReal ? params.lastReportedContextTokens! : estimatedTotal;

  return {
    usedTokens,
    windowTokens,
    estimated: !hasReal,
    categories: {
      system: systemTokens,
      memory: memoryTokens,
      tools: toolsTokens,
      skills: skillsTokens,
      messages: messageTokens,
    },
    messageCount: activeMessages.length,
    compactedCount,
    ...(compaction
      ? {
          lastCompaction: {
            beforeTokens: compaction.beforeTokens,
            afterTokens: compaction.afterTokens,
            coveredUntilSeq: compaction.coveredUntilSeq,
            createdAt: compaction.createdAt,
            summary: compaction.summary,
          },
        }
      : {}),
  };
}

/**
 * Selects the completed user/assistant messages eligible for compaction given an optional recent tail to keep verbatim.
 */
export function selectEligibleCompactionMessages(messages: ContextMessage[], keepRecent = 0): ContextMessage[] {
  const allEligible = messages.filter((m) => m.role === 'user' || m.role === 'assistant');
  const keep = Math.max(0, keepRecent);
  return keep > 0 ? allEligible.slice(0, Math.max(0, allEligible.length - keep)) : allEligible;
}

/**
 * Builds an ephemeral, tool-less prompt asking a model to produce a dense, structured semantic summary
 * of compacted turns while redacting obvious secret tokens and keeping the transcript under 48 KB.
 */
export function buildCompactionPrompt(messages: ContextMessage[], instructions?: string): PromptMessage[] {
  const kept: string[] = [];
  let bytes = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]!;
    if (msg.role !== 'user' && msg.role !== 'assistant') continue;
    const roleLabel = msg.role === 'user' ? 'User' : 'Assistant';
    const clean = msg.text.replace(COMPACTION_SECRET_RE, '[REDACTED]').trim();
    if (!clean) continue;
    const clipped = clean.length > 3_000 ? `${clean.slice(0, 2_400)}\n…\n${clean.slice(-400)}` : clean;
    const entry = `[${roleLabel} #${msg.seq}]\n${clipped}`;
    const entryBytes = Buffer.byteLength(entry, 'utf8') + 2;
    if (bytes + entryBytes > MAX_COMPACTION_TRANSCRIPT_BYTES && kept.length > 0) break;
    bytes += entryBytes;
    kept.unshift(entry);
  }
  const focus = instructions?.trim() ? `\nExtra user focus: ${instructions.trim().slice(0, 300)}` : '';
  return [
    {
      role: 'system',
      content: [
        'You are compacting earlier turns of an ongoing assistant conversation into a dense handoff summary.',
        'Rules:',
        '- Preserve exact facts, user preferences, decisions, constraints, identifiers, URLs, file paths, command outcomes, and unresolved tasks.',
        '- Structure concisely under these headings (omit empty headings): Goals, Decisions & Preferences, Files & Artifacts, Open Items.',
        '- Write in the same primary language as the conversation.',
        '- Output ONLY the summary (no preamble, no meta commentary, max 5,000 characters).',
      ].join('\n'),
    },
    {
      role: 'user',
      content: `Compact the following ${kept.length} conversation turns:${focus}\n\n${kept.join('\n\n')}`,
    },
  ];
}

/**
 * Validates and normalizes an LLM-generated compaction summary, ensuring a stable heading and character cap.
 */
export function normalizeSemanticCompactionSummary(raw: string | undefined, instructions?: string): string | undefined {
  const cleaned = typeof raw === 'string' ? raw.replace(COMPACTION_SECRET_RE, '[REDACTED]').trim() : '';
  if (cleaned.length < MIN_SEMANTIC_SUMMARY_CHARS) return undefined;
  const header = instructions?.trim()
    ? `Compacted conversation summary (focus: ${instructions.trim().slice(0, 200)}):`
    : 'Compacted conversation summary:';
  const body = cleaned.toLowerCase().startsWith('compacted conversation summary') ? cleaned : `${header}\n${cleaned}`;
  return body.slice(0, MAX_COMPACTION_SUMMARY_CHARS);
}

/**
 * Persists a new compaction checkpoint covering completed messages in a session.
 * Supports `keepRecent`, `minReductionRatio`, and an optional semantic `summaryOverride`.
 */
export function persistCompaction(
  store: Store,
  params: {
    botId: string;
    sessionId: string;
    messages: ContextMessage[];
    beforeTokens: number;
    instructions?: string;
    keepRecent?: number;
    minReductionRatio?: number;
    summaryOverride?: string;
  },
): SessionCompaction {
  const eligible = selectEligibleCompactionMessages(params.messages, params.keepRecent ?? 0);
  if (eligible.length < 2) throw new HostError('NOTHING_TO_COMPACT');
  const coveredUntilSeq = eligible[eligible.length - 1]!.seq;
  const semantic = normalizeSemanticCompactionSummary(params.summaryOverride, params.instructions);
  const summary = semantic ?? buildCompactionSummary(eligible, params.instructions);
  const coveredTokens = eligible.reduce(
    (sum, m) => sum + estimateTokens(m.text) + (m.attachments?.length ?? 0) * 180,
    0,
  );
  const summaryTokens = estimateTokens(summary);
  if (typeof params.minReductionRatio === 'number' && params.minReductionRatio > 0 && coveredTokens > 0) {
    const reduction = (coveredTokens - summaryTokens) / coveredTokens;
    if (reduction < params.minReductionRatio) throw new HostError('COMPACTION_LOW_YIELD');
  }
  const afterTokens = Math.max(summaryTokens, params.beforeTokens - Math.max(0, coveredTokens - summaryTokens));
  const sourceIds = [params.sessionId, ...eligible.map((m) => m.id)];
  return store.put<SessionCompaction>('session_compactions', {
    id: id(),
    botId: params.botId,
    sessionId: params.sessionId,
    coveredUntilSeq,
    summary,
    beforeTokens: Math.max(params.beforeTokens, afterTokens),
    afterTokens,
    sourceIds,
    invalidated: false,
    createdAt: Date.now(),
  });
}

export function extractReportedContextTokens(usage?: Data): number | undefined {
  if (!usage) return undefined;
  for (const key of ['contextTokens', 'input_tokens', 'inputTokens', 'prompt_tokens', 'totalTokens', 'total_tokens']) {
    const value = usage[key];
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.round(value);
  }
  return undefined;
}
