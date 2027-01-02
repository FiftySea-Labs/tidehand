import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeBrowserProfileBinding, type BrowserProfileBinding } from '../../shared/browser';
import { EXTENDED_CONTEXT_SOFT_CAP } from '../../shared/context';
import {
  HostError,
  type Data,
  type ExecutorPermissionPolicy,
  type Item,
  type ModelSelection,
  type PromptMessage,
  type PromptPart,
  type Store,
  type SystemSegments,
  type ToolDefinition,
} from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { evaluateCapabilities } from '../capabilities/registry';
import { sortDeterministicStrings } from '../capabilities/evaluate-run';
import { assembleBotSystemContext, type AssembleBotSystemContextInput } from '../context/assemblers';
import { toPromptMemories } from '../context/memory-helpers';
import { computeSegmentTokenBreakdown } from '../context/segments';
import { estimateTokens, MCP_PROGRESSIVE_DISCOVERY_THRESHOLD } from '../context/tokens';
import { modelRoutes } from '../models/provider-pools';
import {
  DEFAULT_MODEL_CONTEXT_WINDOW,
  MIN_VALID_CONTEXT_WINDOW,
  resolveModelMetadata,
  resolveStoreDataRoot,
} from '../models/metadata-catalog';
import { defaultSelection } from '../models/settings';
import { readBoundedFile, readBoundedUtf8File } from '../platform/safe-fs';
import { redactInlineSecrets } from '../policy/redact';
import { digest, id } from './common';
import { localDateString } from './memory-model';
import { fitMemoriesToWindow, renderFrozenMemoryBlock } from './memory-prompt';
import { isShellAllowed } from './shell-tool';
import { discoverWorkspaceSkills } from './skill-files';
import { SYSTEM_SKILL_MANIFEST } from './system-skills';

export { estimateTokens, EXTENDED_CONTEXT_SOFT_CAP, sortDeterministicStrings };

const PURE_COMPACTION_INDICATOR_RE =
  /^(?:>\s*)?(?:\*+|_+)?\[?(?:Context\s+compacted|Conversation\s+compacted|Compacted\s+conversation\s+summary\s*:?|\u4e0a\u4e0b\u6587\u5df2\u538b\u7f29|\u5bf9\u8bdd\u5df2\u538b\u7f29)(?:\s*\([^)\r\n]{1,80}\))?\]?(?:\*+|_+)?\s*$/iu;

export function isCompactionIndicatorLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.length > 0 && PURE_COMPACTION_INDICATOR_RE.test(trimmed);
}

export function stripCompactionIndicatorLines(raw: string | undefined | null): string {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  return raw
    .split(/\r?\n/u)
    .filter((line) => line.trim().length > 0 && !isCompactionIndicatorLine(line))
    .join('\n')
    .trim();
}

export function isPureCompactionIndicatorText(raw: string | undefined | null): boolean {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  return stripCompactionIndicatorLines(raw).length === 0;
}

function compareLexicographic(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Deterministically sorts workspace mount directories, enabled skill catalog entries,
 * and deferred MCP server entries lexicographically by stable ID/name so `readdir`
 * or restart load order never mutates static system prompt prefix cache hashes.
 */
export function sortDeterministicPromptPrefixCollections<
  TSkill extends { id: string; name?: string },
  TMcpServer extends { id: string; name?: string },
>(input: {
  workspaceDirs?: readonly string[];
  authorizedReadDirs?: readonly string[];
  authorizedWriteDirs?: readonly string[];
  skills?: readonly TSkill[];
  deferredMcpServers?: readonly TMcpServer[];
}): {
  workspaceDirs: string[];
  authorizedReadDirs: string[];
  authorizedWriteDirs: string[];
  skills: TSkill[];
  deferredMcpServers: TMcpServer[];
} {
  const sortByIdAndName = <T extends { id: string; name?: string }>(items: readonly T[] | undefined): T[] =>
    items
      ? [...items].sort((a, b) => compareLexicographic(a.id, b.id) || compareLexicographic(a.name ?? '', b.name ?? ''))
      : [];
  return {
    workspaceDirs: sortDeterministicStrings(input.workspaceDirs),
    authorizedReadDirs: sortDeterministicStrings(input.authorizedReadDirs),
    authorizedWriteDirs: sortDeterministicStrings(input.authorizedWriteDirs),
    skills: sortByIdAndName(input.skills),
    deferredMcpServers: sortByIdAndName(input.deferredMcpServers),
  };
}

/**
 * Wraps `assembleBotSystemContext` with deterministic lexicographical ordering on
 * `authorizedReadDirs`, `authorizedWriteDirs`, `skills`, and `deferredMcpServers`.
 */
export function assembleDeterministicBotSystemContext(
  input: AssembleBotSystemContextInput & {
    skills?: ReadonlyArray<{ id: string; name: string; description?: string }>;
    deferredMcpServers?: ReadonlyArray<{ id: string; name: string; toolNames?: readonly string[] }>;
  },
) {
  const sorted = sortDeterministicPromptPrefixCollections({
    authorizedReadDirs: input.authorizedReadDirs,
    authorizedWriteDirs: input.authorizedWriteDirs,
    skills: input.skills,
    deferredMcpServers: input.deferredMcpServers,
  });
  return assembleBotSystemContext({
    ...input,
    ...(sorted.authorizedReadDirs.length > 0 ? { authorizedReadDirs: sorted.authorizedReadDirs } : {}),
    ...(sorted.authorizedWriteDirs.length > 0 ? { authorizedWriteDirs: sorted.authorizedWriteDirs } : {}),
  });
}

const DEFAULT_CONTEXT_WINDOW = DEFAULT_MODEL_CONTEXT_WINDOW;
const OUTPUT_HEADROOM_RATIO = 0.2;

/**
 * Caps automatic compaction window calculation at 500K tokens for ultra-long-window models
 * unless the BOT explicitly opts into the full physical window via `allowExtendedContextWindow`.
 */
export function resolveEffectiveAutoCompactWindow(windowTokens: number, allowExtendedContextWindow?: boolean): number {
  if (windowTokens > EXTENDED_CONTEXT_SOFT_CAP && allowExtendedContextWindow !== true) {
    return EXTENDED_CONTEXT_SOFT_CAP;
  }
  return windowTokens;
}
const MIN_HISTORY_TOKENS = 2_000;
const MAX_WORKSPACE_INSTRUCTIONS_CHARS = 32_000;
const BASELINE_EAGER_BUILTIN_TOOL_TOKENS = 1_100;
const MAX_COMPACTION_SUMMARY_CHARS = 6_000;
const MAX_COMPACTION_TRANSCRIPT_BYTES = 48 * 1024;
const MIN_SEMANTIC_SUMMARY_CHARS = 24;

export type SessionCompaction = Item & {
  botId: string;
  sessionId: string;
  coveredUntilSeq: number;
  summary: string;
  beforeTokens: number;
  afterTokens: number;
  sourceIds: string[];
  invalidated: boolean;
  nativeInPlace?: boolean;
  /** Frozen memory/doc snapshot key inherited across native CLI in-place compactions. */
  inheritedSnapshotKey?: string;
  /** True when `afterTokens` was locally estimated rather than reported by the runtime. */
  afterTokensEstimated?: boolean;
  createdAt: number;
};

export type ContextBreakdown = {
  usedTokens: number;
  windowTokens: number;
  /** Auto-compaction window ceiling after applying the 500K extended-context soft cap (unless opted in). */
  effectiveAutoCompactWindow?: number;
  /** Token watermark at which automatic compaction triggers for this BOT. */
  autoCompactAtTokens?: number;
  /** True when the BOT explicitly opted out of the 500K extended-context soft cap. */
  allowExtendedContextWindow?: boolean;
  estimated: boolean;
  /** Identifies whether a reported `usedTokens` figure comes from the active run or the last completed run. */
  reportedSource?: 'live_run' | 'last_run';
  categories: {
    system: number;
    memory: number;
    tools: number;
    skills: number;
    messages: number;
    /** Reported context overhead beyond static persisted estimates (tool calls/results, active turn, harness history). */
    runtime?: number;
  };
  messageCount: number;
  compactedCount: number;
  /** True when a silent background pre-compaction summary is cached and ready for instant consumption. */
  preCompactionReady?: boolean;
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

export interface WarmCompactionPrefix {
  readonly systemSegments: SystemSegments;
  readonly messages: PromptMessage[];
  readonly promptCacheKey: string;
  readonly tools?: ToolDefinition[];
  readonly connectionId?: string;
  readonly modelId?: string;
}

export interface NativeCompactionTarget {
  readonly sessionRef: string;
  readonly contextFingerprint: string;
  readonly harnessSessionKey: string;
  readonly cwd?: string;
}

export type CompactionSummarizer = (params: {
  botId: string;
  botName: string;
  sessionId?: string;
  selection?: ModelSelection;
  messages: ContextMessage[];
  instructions?: string;
  preExpiry?: boolean;
  warmPrefix?: WarmCompactionPrefix;
  nativeTarget?: NativeCompactionTarget;
  onNativeCompacted?: (info: { usage?: Data }) => void;
}) => Promise<string | undefined>;

/**
 * Builds the trailing user instruction appended onto a warm session prefix during
 * pre-expiry compaction so providers with prompt caching can reuse the cached prefix
 * at 0.1x read cost while generating a structured handoff summary.
 */
export function buildWarmCompactionInstruction(instructions?: string): string {
  const focus = instructions?.trim() ? `\nAdditional focus requested by user: ${instructions.trim()}` : '';
  return [
    '[System Compaction Request — do not call tools, do not answer previous questions directly]',
    'Produce a concise, structured handoff summary of our conversation so far so we can continue seamlessly in a compacted context window.',
    'Include: (1) User goals & constraints, (2) Confirmed decisions & preferences, (3) Workspace files modified/inspected & key outputs, (4) Open tasks or next steps.',
    'Keep the summary factual, under 1,200 words, and never include secrets or tokens.' + focus,
  ].join('\n');
}

/**
 * Reads AGENTS.md, CLAUDE.md, or PROJECT.md from an explicitly bound workspace directory, bounded to 32 KB.
 */
export function readWorkspaceInstructions(
  workspacePath?: string,
  preferredFileName?: string,
  options?: { requireCanonicalPath: boolean },
): { fileName: string; content: string; realPath: string; digest: string } | undefined {
  if (!workspacePath) return undefined;
  let root: string;
  try {
    root = realpathSync(workspacePath);
  } catch {
    return undefined;
  }
  const candidates = preferredFileName
    ? [preferredFileName, 'AGENTS.md', 'CLAUDE.md', 'PROJECT.md']
    : ['AGENTS.md', 'CLAUDE.md', 'PROJECT.md'];
  const seen = new Set<string>();
  for (const fileName of candidates) {
    if (!fileName || seen.has(fileName)) continue;
    seen.add(fileName);
    const candidate = join(root, fileName);
    if (!existsSync(candidate)) continue;
    try {
      const content = readBoundedUtf8File(
        candidate,
        options?.requireCanonicalPath ? workspacePath : root,
        MAX_WORKSPACE_INSTRUCTIONS_CHARS,
        options,
      ).text.trim();
      if (content) {
        const realPath = realpathSync(candidate);
        return { fileName, content, realPath, digest: digest([fileName, content]) };
      }
    } catch {
      // Unreadable instruction file candidate; fall through to next filename.
    }
  }
  return undefined;
}

/**
 * Resolves the effective context window size for a BOT's active model selection from the model catalog,
 * falling back to the workspace default model selection when `selection` is omitted.
 */
export function resolveContextWindow(
  store: Store,
  selection?: ModelSelection,
  defaultScope: 'bot' | 'flow' = 'bot',
  dataRoot?: string,
): number {
  const effectiveSelection = selection ?? defaultSelection(store, defaultScope);
  if (!effectiveSelection) return DEFAULT_CONTEXT_WINDOW;
  const connectionsById = new Map(
    store
      .list<Item & { presetId?: string; baseUrl?: string }>(STORE_TABLES.model_connections)
      .map((conn) => [conn.id, conn]),
  );
  const models = store.list<
    Item & {
      connectionId?: string;
      modelId?: string;
      modelKey?: string;
      contextWindow?: number;
      overrides?: { contextWindow?: number };
    }
  >(STORE_TABLES.models);
  const windowOf = (row?: {
    connectionId?: string;
    modelId?: string;
    modelKey?: string;
    contextWindow?: number;
    overrides?: { contextWindow?: number };
  }) => {
    // L1: Explicit user override always wins without falling through to catalog layers.
    const overrideSize = row?.overrides?.contextWindow;
    if (typeof overrideSize === 'number' && Number.isFinite(overrideSize) && overrideSize >= 1) {
      return Math.floor(overrideSize);
    }
    const storedSize = row?.contextWindow;
    if (typeof storedSize === 'number' && Number.isFinite(storedSize) && storedSize >= MIN_VALID_CONTEXT_WINDOW) {
      return Math.floor(storedSize);
    }
    if (!row?.modelId) return undefined;
    const conn = row.connectionId ? connectionsById.get(row.connectionId) : undefined;
    const resolved = resolveModelMetadata({
      modelId: row.modelId,
      presetId: conn?.presetId,
      baseUrl: conn?.baseUrl,
      modelKey: row.modelKey,
      dataRoot: dataRoot ?? resolveStoreDataRoot(store),
    });
    return resolved?.contextWindow && resolved.contextWindow >= MIN_VALID_CONTEXT_WINDOW
      ? resolved.contextWindow
      : undefined;
  };

  if (effectiveSelection.kind === 'direct') {
    const hit = models.find(
      (m) => m.connectionId === effectiveSelection.connectionId && m.modelId === effectiveSelection.modelId,
    );
    const size = windowOf(hit);
    if (size !== undefined) return size;
  } else if (effectiveSelection.kind === 'providerRoute') {
    const route = modelRoutes(store).find((r) => r.id === effectiveSelection.routeId);
    const enabledConnectionIds = new Set(
      (route?.candidates ?? []).filter((c) => c.enabled !== false).map((c) => c.connectionId),
    );
    const suffix = effectiveSelection.modelKey.includes('/')
      ? effectiveSelection.modelKey.slice(effectiveSelection.modelKey.indexOf('/') + 1)
      : effectiveSelection.modelKey;
    const routeHit = models.find(
      (m) =>
        m.connectionId &&
        enabledConnectionIds.has(m.connectionId) &&
        (m.modelKey === effectiveSelection.modelKey || m.modelId === suffix),
    );
    const routeSize = windowOf(routeHit);
    if (routeSize !== undefined) return routeSize;
    const directHit = models.find((m) => m.modelKey === effectiveSelection.modelKey);
    const directSize = windowOf(directHit);
    if (directSize !== undefined) return directSize;
  } else if (effectiveSelection.kind === 'modelRoute') {
    const route = modelRoutes(store).find((r) => r.id === effectiveSelection.routeId);
    const enabledCandidates = (route?.candidates ?? []).filter((c) => c.enabled !== false);
    for (const candidate of enabledCandidates) {
      const hit = models.find(
        (m) => m.connectionId === candidate.connectionId && (!candidate.modelId || m.modelId === candidate.modelId),
      );
      const size = windowOf(hit);
      if (size !== undefined) return size;
    }
  }
  return DEFAULT_CONTEXT_WINDOW;
}

/**
 * Returns the latest valid (non-invalidated) compaction record for a BOT session.
 */
export function latestCompaction(store: Store, botId: string, sessionId: string): SessionCompaction | undefined {
  return store
    .list<SessionCompaction>(STORE_TABLES.session_compactions)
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
  for (const row of store.list<SessionCompaction>(STORE_TABLES.session_compactions)) {
    if (row.botId !== botId || row.invalidated) continue;
    if (row.sourceIds.some((ref) => removed.has(ref))) {
      store.put<SessionCompaction>(STORE_TABLES.session_compactions, { ...row, invalidated: true });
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

function isPriorCompactionMessage(msg: ContextMessage): boolean {
  return msg.role === 'system' && msg.id.startsWith('prior-compaction:') && msg.text.trim().length > 0;
}

function extractPriorCompactionBody(raw: string): string {
  const lines = raw
    .trim()
    .split('\n')
    .map((line) => line.trimEnd());
  while (
    lines.length > 0 &&
    (/^(?:Earlier group summary|Earlier summary)\b/i.test(lines[0]!.trim()) ||
      /^Compacted conversation summary\b/i.test(lines[0]!.trim()))
  ) {
    lines.shift();
  }
  return lines.join('\n').trim();
}

/**
 * Normalizes leading `role: 'assistant'` turns in coalesced history (for example, mirrored
 * `schedule_push` notices in a fresh or post-compaction IM DM session) so provider payloads
 * always start with `role: 'user'` while preserving the assistant message text and keeping
 * `coalescedHistoryIdGroups` and `coalescedHistoryMaxSeqs` aligned 1:1 with `coalescedHistory`.
 */
export function normalizeLeadingAssistantHistory(params: {
  coalescedHistory: PromptMessage[];
  coalescedHistoryIdGroups: string[][];
  coalescedHistoryMaxSeqs: number[];
  current: string;
  currentParts?: PromptPart[];
}): { current: string; currentParts?: PromptPart[] } {
  const { coalescedHistory, coalescedHistoryIdGroups, coalescedHistoryMaxSeqs } = params;
  let { current, currentParts } = params;
  if (coalescedHistory[0]?.role !== 'assistant') {
    return { current, currentParts };
  }
  const leadingContents: string[] = [];
  const leadingIds: string[] = [];
  let leadingMaxSeq = 0;
  while (coalescedHistory[0]?.role === 'assistant') {
    const item = coalescedHistory.shift()!;
    if (item.content.trim()) leadingContents.push(item.content.trim());
    leadingIds.push(...(coalescedHistoryIdGroups.shift() ?? []));
    leadingMaxSeq = Math.max(leadingMaxSeq, coalescedHistoryMaxSeqs.shift() ?? 0);
  }
  if (leadingContents.length === 0) {
    return { current, currentParts };
  }
  const wrapped = `<prior_assistant_message>\n${leadingContents.join('\n\n')}\n</prior_assistant_message>`;
  const next = coalescedHistory[0];
  if (next && next.role === 'user') {
    next.content = next.content ? `${wrapped}\n\n${next.content}` : wrapped;
    if (next.parts?.length) {
      const updated = next.parts.map((part, idx) =>
        idx === 0 && part.type === 'text' ? { type: 'text' as const, text: next.content } : part,
      );
      if (updated[0]?.type !== 'text') updated.unshift({ type: 'text', text: next.content });
      next.parts = updated;
    }
    coalescedHistoryIdGroups[0] = [...leadingIds, ...(coalescedHistoryIdGroups[0] ?? [])];
    coalescedHistoryMaxSeqs[0] = Math.max(leadingMaxSeq, coalescedHistoryMaxSeqs[0] ?? 0);
  } else {
    current = current ? `${wrapped}\n\n${current}` : wrapped;
    if (currentParts?.length) {
      const updated = currentParts.map((part, idx) =>
        idx === 0 && part.type === 'text' ? { type: 'text' as const, text: current } : part,
      );
      if (updated[0]?.type !== 'text') updated.unshift({ type: 'text', text: current });
      currentParts = updated;
    }
  }
  return { current, currentParts };
}

/**
 * Builds a deterministic, source-attributed summary when compacting a conversation session.
 * Preserves any rolling `prior-compaction:` summary entries alongside newly compacted turns.
 */
export function buildCompactionSummary(messages: ContextMessage[], instructions?: string): string {
  const header = instructions?.trim()
    ? `Compacted conversation summary (focus: ${instructions.trim().slice(0, 200)}):`
    : 'Compacted conversation summary:';
  const lines: string[] = [header];
  let budget = MAX_COMPACTION_SUMMARY_CHARS - header.length - 32;
  const priorBodies = messages
    .filter(isPriorCompactionMessage)
    .map((m) => extractPriorCompactionBody(m.text))
    .filter(Boolean);
  if (priorBodies.length > 0) {
    const priorBudget = Math.max(400, Math.floor(budget * 0.55));
    const mergedPrior = priorBodies.join('\n');
    const clippedPrior =
      mergedPrior.length > priorBudget ? `${mergedPrior.slice(0, priorBudget - 1).trimEnd()}…` : mergedPrior;
    if (clippedPrior && clippedPrior.length + 1 <= budget) {
      lines.push(clippedPrior);
      budget -= clippedPrior.length + 1;
    }
  }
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
    /** True when `lastReportedContextTokens` comes from an active in-flight run rather than a settled run. */
    liveReported?: boolean;
    planMode?: boolean;
    searchableMemoryCount?: number;
    nonOwner?: boolean;
    memoryAllowed?: boolean;
    allowHostMcpAndCua?: boolean;
    authorizedReadDirs?: readonly string[];
    authorizedWriteDirs?: readonly string[];
  },
): ContextBreakdown {
  const nonOwner = params.nonOwner === true;
  const memoryAllowed = params.memoryAllowed !== false;
  const allowHostMcpAndCua = params.allowHostMcpAndCua !== false;
  const windowTokens = resolveContextWindow(store, params.selection);
  const workspaceDoc = readWorkspaceInstructions(params.workspacePath);
  const storedBot = store.get<
    Item & {
      permissionPolicy?: ExecutorPermissionPolicy;
      allowShell?: boolean;
      browserProfile?: BrowserProfileBinding;
      autoCompactThreshold?: number;
      allowExtendedContextWindow?: boolean;
    }
  >(STORE_TABLES.bots, params.botId);
  const permissionPolicy: ExecutorPermissionPolicy = storedBot?.permissionPolicy ?? 'workspace_auto';
  const allowShell = isShellAllowed('bot', storedBot);
  const browserSettings = store.get<Item & { enabled?: boolean }>(STORE_TABLES.browser_settings, 'controlled-browser');
  const browserEnabled = browserSettings ? browserSettings.enabled !== false : true;
  const browserBinding = normalizeBrowserProfileBinding(storedBot?.browserProfile);
  const browserProfileAvailable = browserEnabled && browserBinding?.mode !== 'disabled';
  const workspaceBound = Boolean(params.workspacePath);
  const nowMs = Date.now();
  const fittedMemories = memoryAllowed
    ? fitMemoriesToWindow(toPromptMemories(params.botId, params.memories, nowMs), windowTokens, localDateString(nowMs))
    : { selected: [], omittedCount: 0 };
  const frozenMemoryBlock = memoryAllowed
    ? renderFrozenMemoryBlock(fittedMemories.selected, 0, fittedMemories.omittedCount)
    : '';
  const snapshot = evaluateCapabilities({
    executorKind: 'bot',
    executorId: params.botId,
    trigger: 'bot_message',
    permissionPolicy,
    trustedEffective: !nonOwner && permissionPolicy === 'trusted',
    planMode: params.planMode === true,
    nonOwner,
    isGroupChannel: false,
    isNativeGroupChat: false,
    isReadOnlyHeartbeat: false,
    workspaceBound,
    hasWorkspaceRead: workspaceBound,
    hasWorkspaceWrite: workspaceBound,
    hasRunOutputDir: false,
    allowShell,
    memoryAllowed,
    allowHostMcpAndCua,
    browserEnabled,
    browserProfileAvailable,
  });
  const sortedReadDirs = sortDeterministicStrings(params.authorizedReadDirs);
  const sortedWriteDirs = sortDeterministicStrings(params.authorizedWriteDirs);
  const assembled = assembleBotSystemContext({
    botName: params.botName,
    botRole: params.botRole,
    trigger: 'bot_message',
    planMode: params.planMode === true,
    snapshot,
    workspacePath: params.workspacePath,
    ...(sortedReadDirs.length > 0 ? { authorizedReadDirs: sortedReadDirs } : {}),
    ...(sortedWriteDirs.length > 0 ? { authorizedWriteDirs: sortedWriteDirs } : {}),
    workspaceDoc,
    runtimeEnvLines: [],
    frozenMemoryBlock,
    memoryAllowed,
    searchableMemoryCount: memoryAllowed ? (params.searchableMemoryCount ?? 0) : 0,
  });
  const segmentTokens = computeSegmentTokenBreakdown(assembled.segments, estimateTokens);
  const systemTokens = segmentTokens.system;
  const memoryTokens = segmentTokens.memory;

  // Estimate active skills (compact catalog index + full text for required skills + workspace skills)
  // and tool definitions (eager built-in baseline + active non-opted-out MCP servers) for this BOT.
  const skillOptOuts = new Set(
    store
      .list<Item & { skillId: string; executor: { kind: string; id: string } }>(STORE_TABLES.skill_optouts)
      .filter((row) => row.executor?.kind === 'bot' && row.executor?.id === params.botId)
      .map((row) => row.skillId),
  );
  const requiredSkillIds = new Set(
    store
      .list<Item & { skillId: string; required?: boolean; executor: { kind: string; id: string } }>(
        STORE_TABLES.capability_refs,
      )
      .filter((row) => row.required === true && row.executor?.kind === 'bot' && row.executor?.id === params.botId)
      .map((row) => row.skillId),
  );
  const activeSystemSkillCount = SYSTEM_SKILL_MANIFEST.filter(
    (entry) =>
      (!entry.platforms || entry.platforms.includes(process.platform)) && !skillOptOuts.has(`system:${entry.slug}`),
  ).length;
  const activeSkills = store
    .list<
      Item & {
        enabled?: boolean;
        status?: string;
        name?: string;
        description?: string;
        path?: string;
        root?: string;
      }
    >(STORE_TABLES.skills)
    .filter((row) => row.enabled === true && row.status === 'ready' && !skillOptOuts.has(row.id))
    .sort((a, b) => compareLexicographic(a.id, b.id));
  const activeWorkspaceSkills = params.workspacePath
    ? discoverWorkspaceSkills(params.workspacePath)
        .filter((entry) => !skillOptOuts.has(entry.id))
        .sort((a, b) => compareLexicographic(a.id, b.id))
    : [];
  const totalActiveSkills = activeSystemSkillCount + activeSkills.length + activeWorkspaceSkills.length;
  const skillsTokens =
    activeSystemSkillCount * 24 +
    activeSkills.reduce(
      (sum, row) => {
        if (requiredSkillIds.has(row.id) && row.path && row.root) {
          try {
            const fullText = readBoundedFile(row.path, row.root, 64_000);
            return sum + estimateTokens(fullText);
          } catch {
            // Fall back to catalog summary estimate if the manifest cannot be read.
          }
        }
        return sum + estimateTokens(`- [${row.id}] ${row.name ?? ''}: ${row.description ?? ''}`);
      },
      totalActiveSkills > 0 ? 24 : 0,
    ) +
    activeWorkspaceSkills.reduce(
      (sum, entry) => sum + estimateTokens(`- [${entry.id}] ${entry.name}: ${entry.description ?? ''}`),
      0,
    );

  const optedOutMcpIds = new Set(
    store
      .list<Item & { serverId?: string; executor?: { kind?: string; id?: string } }>(STORE_TABLES.mcp_server_optouts)
      .filter(
        (row) => row.executor?.kind === 'bot' && row.executor?.id === params.botId && typeof row.serverId === 'string',
      )
      .map((row) => row.serverId!),
  );
  const activeMcpServers = allowHostMcpAndCua
    ? store
        .list<
          Item & { enabled?: boolean; status?: string; name?: string; tools?: unknown[]; progressiveDiscovery?: string }
        >(STORE_TABLES.mcp_servers)
        .filter((srv) => srv.enabled !== false && srv.status !== 'removed' && !optedOutMcpIds.has(srv.id))
        .sort((a, b) => compareLexicographic(a.id, b.id) || compareLexicographic(a.name ?? '', b.name ?? ''))
    : [];
  const totalMcpToolCount = activeMcpServers.reduce(
    (sum, srv) => sum + (Array.isArray(srv.tools) ? srv.tools.length : 0),
    0,
  );
  const autoDeferMcp = totalMcpToolCount > MCP_PROGRESSIVE_DISCOVERY_THRESHOLD;
  let eagerMcpToolCount = 0;
  let deferredMcpToolCount = 0;
  for (const srv of activeMcpServers) {
    const count = Array.isArray(srv.tools) ? srv.tools.length : 0;
    const isDeferred =
      srv.progressiveDiscovery === 'always' ? true : srv.progressiveDiscovery === 'never' ? false : autoDeferMcp;
    if (isDeferred) deferredMcpToolCount += count;
    else eagerMcpToolCount += count;
  }
  const toolsTokens =
    BASELINE_EAGER_BUILTIN_TOOL_TOKENS +
    eagerMcpToolCount * 160 +
    (deferredMcpToolCount > 0 ? 120 + deferredMcpToolCount * 24 : 0);

  const compaction = params.sessionId ? latestCompaction(store, params.botId, params.sessionId) : undefined;
  const conversational = params.messages.filter(
    (m) => m.kind !== 'compaction' && (m.role === 'user' || m.role === 'assistant'),
  );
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
    (activeMessages.length > 0 || params.liveReported === true);
  const usedTokens = hasReal ? params.lastReportedContextTokens! : estimatedTotal;
  const runtimeTokens = hasReal ? Math.max(0, usedTokens - estimatedTotal) : 0;

  const allowExtendedContextWindow = storedBot?.allowExtendedContextWindow === true;
  const effectiveAutoCompactWindow = resolveEffectiveAutoCompactWindow(windowTokens, allowExtendedContextWindow);
  const autoCompactThreshold =
    typeof storedBot?.autoCompactThreshold === 'number' &&
    Number.isFinite(storedBot.autoCompactThreshold) &&
    storedBot.autoCompactThreshold > 0 &&
    storedBot.autoCompactThreshold < 1
      ? storedBot.autoCompactThreshold
      : 0.8;
  const autoCompactAtTokens =
    effectiveAutoCompactWindow > 0 ? Math.floor(effectiveAutoCompactWindow * autoCompactThreshold) : undefined;

  return {
    usedTokens,
    windowTokens,
    effectiveAutoCompactWindow,
    ...(autoCompactAtTokens !== undefined ? { autoCompactAtTokens } : {}),
    allowExtendedContextWindow,
    estimated: !hasReal,
    ...(hasReal ? { reportedSource: params.liveReported ? ('live_run' as const) : ('last_run' as const) } : {}),
    categories: {
      system: systemTokens,
      memory: memoryTokens,
      tools: toolsTokens,
      skills: skillsTokens,
      messages: messageTokens,
      runtime: runtimeTokens,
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
  const allEligible = messages.filter(
    (m) =>
      m.kind !== 'compaction' &&
      (m.role === 'user' || m.role === 'assistant') &&
      !isPureCompactionIndicatorText(m.text),
  );
  const keep = Math.max(0, keepRecent);
  return keep > 0 ? allEligible.slice(0, Math.max(0, allEligible.length - keep)) : allEligible;
}

/**
 * Builds an ephemeral, tool-less prompt asking a model to produce a dense, structured semantic summary
 * of compacted turns while redacting obvious secret tokens and keeping the transcript under 48 KB.
 */
export function buildCompactionPrompt(messages: ContextMessage[], instructions?: string): PromptMessage[] {
  const priorSummaries = messages
    .filter(isPriorCompactionMessage)
    .map((m) => redactInlineSecrets(m.text, '[REDACTED]').trim())
    .filter(Boolean);
  const priorBlock =
    priorSummaries.length > 0 ? priorSummaries.join('\n\n').slice(0, MAX_COMPACTION_SUMMARY_CHARS) : '';
  const kept: string[] = [];
  let bytes = priorBlock ? Buffer.byteLength(priorBlock, 'utf8') + 128 : 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]!;
    if (msg.role !== 'user' && msg.role !== 'assistant') continue;
    const roleLabel = msg.role === 'user' ? 'User' : 'Assistant';
    const clean = redactInlineSecrets(msg.text, '[REDACTED]').trim();
    if (!clean) continue;
    const clipped = clean.length > 3_000 ? `${clean.slice(0, 2_400)}\n…\n${clean.slice(-400)}` : clean;
    const entry = `[${roleLabel} #${msg.seq}]\n${clipped}`;
    const entryBytes = Buffer.byteLength(entry, 'utf8') + 2;
    if (bytes + entryBytes > MAX_COMPACTION_TRANSCRIPT_BYTES && kept.length > 0) break;
    bytes += entryBytes;
    kept.unshift(entry);
  }
  const focus = instructions?.trim() ? `\nExtra user focus: ${instructions.trim().slice(0, 300)}` : '';
  const priorSection = priorBlock
    ? `Earlier compacted summary (merge still-relevant facts, decisions, constraints, and unresolved items with the newer turns below rather than dropping them):\n${priorBlock}\n\n`
    : '';
  const turnHeading = priorBlock
    ? `Compact and merge the following ${kept.length} newer conversation turns:${focus}`
    : `Compact the following ${kept.length} conversation turns:${focus}`;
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
      content: `${priorSection}${turnHeading}\n\n${kept.join('\n\n')}`,
    },
  ];
}

/**
 * Validates and normalizes an LLM-generated compaction summary, ensuring a stable heading and character cap.
 */
export function normalizeSemanticCompactionSummary(raw: string | undefined, instructions?: string): string | undefined {
  const cleaned = typeof raw === 'string' ? redactInlineSecrets(raw, '[REDACTED]').trim() : '';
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
    nativeInPlace?: boolean;
    skipLowYieldCheck?: boolean;
    inheritedSnapshotKey?: string;
    afterTokensOverride?: number;
    /** Estimated tokens retained after a host session rebuild (system + memory + skills + tools + kept messages). */
    postCompactionBaseTokens?: number;
    /** Permits compacting a single persisted message when reported tool/runtime bloat exceeds the context budget. */
    allowSingleMessageToolBloat?: boolean;
  },
): SessionCompaction {
  const eligible = selectEligibleCompactionMessages(params.messages, params.keepRecent ?? 0);
  const minEligible = params.allowSingleMessageToolBloat ? 1 : 2;
  if (eligible.length < minEligible) throw new HostError('NOTHING_TO_COMPACT');
  const coveredUntilSeq = eligible[eligible.length - 1]!.seq;
  const semantic = normalizeSemanticCompactionSummary(params.summaryOverride, params.instructions);
  const summary = semantic ?? buildCompactionSummary(eligible, params.instructions);
  const coveredTokens = eligible.reduce(
    (sum, m) => sum + estimateTokens(m.text) + (m.attachments?.length ?? 0) * 180,
    0,
  );
  const summaryTokens = estimateTokens(summary);
  const hasPostCompactionBase =
    typeof params.postCompactionBaseTokens === 'number' &&
    Number.isFinite(params.postCompactionBaseTokens) &&
    params.postCompactionBaseTokens >= 0;
  const estimatedAfterTokens = hasPostCompactionBase
    ? Math.min(
        params.beforeTokens,
        Math.max(summaryTokens, Math.round(params.postCompactionBaseTokens!) + summaryTokens),
      )
    : Math.max(summaryTokens, params.beforeTokens - Math.max(0, coveredTokens - summaryTokens));
  if (
    !params.nativeInPlace &&
    !params.skipLowYieldCheck &&
    typeof params.minReductionRatio === 'number' &&
    params.minReductionRatio > 0 &&
    (coveredTokens > 0 || (hasPostCompactionBase && params.beforeTokens > 0))
  ) {
    const textReduction = coveredTokens > 0 ? (coveredTokens - summaryTokens) / coveredTokens : 0;
    const totalReduction =
      hasPostCompactionBase && params.beforeTokens > 0
        ? (params.beforeTokens - estimatedAfterTokens) / params.beforeTokens
        : textReduction;
    if (Math.max(textReduction, totalReduction) < params.minReductionRatio) {
      throw new HostError('COMPACTION_LOW_YIELD');
    }
  }
  const hasAuthoritativeAfter =
    typeof params.afterTokensOverride === 'number' &&
    Number.isFinite(params.afterTokensOverride) &&
    params.afterTokensOverride > 0;
  const afterTokens = hasAuthoritativeAfter
    ? Math.min(params.beforeTokens, Math.round(params.afterTokensOverride!))
    : estimatedAfterTokens;
  const sourceIds = [params.sessionId, ...eligible.map((m) => m.id)];
  return store.put<SessionCompaction>(STORE_TABLES.session_compactions, {
    id: id(),
    botId: params.botId,
    sessionId: params.sessionId,
    coveredUntilSeq,
    summary,
    beforeTokens: Math.max(params.beforeTokens, afterTokens),
    afterTokens,
    sourceIds,
    invalidated: false,
    ...(params.nativeInPlace ? { nativeInPlace: true } : {}),
    ...(params.nativeInPlace && params.inheritedSnapshotKey
      ? { inheritedSnapshotKey: params.inheritedSnapshotKey }
      : {}),
    ...(hasAuthoritativeAfter ? {} : { afterTokensEstimated: true }),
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
