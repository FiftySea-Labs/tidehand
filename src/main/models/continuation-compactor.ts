import { isProtectedMemoryOutput } from '../tools/project-memory-privacy';
import type { Data } from '../../shared/host';
import { DEFAULT_MODEL_CONTEXT_WINDOW } from './metadata-catalog';

const DEFAULT_CONTEXT_WINDOW = DEFAULT_MODEL_CONTEXT_WINDOW;
const MAX_TRIGGER_CHARS = 640_000;
const MIN_TRIGGER_CHARS = 48_000;
const CONTEXT_WINDOW_TOOL_SHARE = 0.3;
const NATIVE_COMPACTION_EMERGENCY_MIN_CHARS = 240_000;
const NATIVE_COMPACTION_EMERGENCY_MAX_CHARS = 1_200_000;
const NATIVE_COMPACTION_EMERGENCY_SHARE = 0.65;
const CHARS_PER_TOKEN = 4;
const TARGET_RATIO = 0.55;
const KEEP_RECENT_TOOL_STEPS = 8;
const HEAD_PRESERVE_CHARS = 400;
const TAIL_PRESERVE_CHARS = 400;

export type ContinuationSpillFn = (toolName: string, rawText: string) => { resultId: string } | undefined;

export interface ContinuationCompactionPolicy {
  contextWindow?: number;
  /** When true, native session auto-compaction owns normal context management and proxy stubbing defers to an emergency ceiling. */
  nativeAutoCompactionEnabled?: boolean;
  /** Optional lossless per-run spillover writer so compacted earlier tool results remain readable via `read_tool_result`. */
  spillToCache?: ContinuationSpillFn;
  triggerChars?: number;
  targetChars?: number;
  keepRecentTools?: number;
}

function resolvePolicy(policy?: ContinuationCompactionPolicy) {
  const windowTokens =
    typeof policy?.contextWindow === 'number' && Number.isFinite(policy.contextWindow) && policy.contextWindow > 0
      ? policy.contextWindow
      : DEFAULT_CONTEXT_WINDOW;
  const computedTrigger = policy?.nativeAutoCompactionEnabled
    ? Math.min(
        NATIVE_COMPACTION_EMERGENCY_MAX_CHARS,
        Math.max(
          NATIVE_COMPACTION_EMERGENCY_MIN_CHARS,
          Math.floor(windowTokens * NATIVE_COMPACTION_EMERGENCY_SHARE * CHARS_PER_TOKEN),
        ),
      )
    : Math.min(
        MAX_TRIGGER_CHARS,
        Math.max(MIN_TRIGGER_CHARS, Math.floor(windowTokens * CONTEXT_WINDOW_TOOL_SHARE * CHARS_PER_TOKEN)),
      );
  const triggerChars = policy?.triggerChars ?? computedTrigger;
  const targetChars = policy?.targetChars ?? Math.floor(triggerChars * TARGET_RATIO);
  const keepRecentTools = policy?.keepRecentTools ?? KEEP_RECENT_TOOL_STEPS;
  return { triggerChars, targetChars, keepRecentTools };
}

function readToolText(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    return raw
      .map((part) =>
        part && typeof part === 'object' && typeof (part as Data).text === 'string' ? (part as Data).text : '',
      )
      .join('\n');
  }
  if (raw === null || raw === undefined) return '';
  try {
    return JSON.stringify(raw);
  } catch {
    return String(raw);
  }
}

function buildDeterministicToolStub(toolName: string, rawText: string, spillToCache?: ContinuationSpillFn): string {
  if (isProtectedMemoryOutput(toolName, rawText)) {
    return JSON.stringify({
      toolName: 'project_memory_read',
      compactedInContinuation: true,
      hint: 'Project memory omitted. Request a fresh scoped read if still authorized.',
    });
  }
  const trimmed = rawText.trim();
  // Preserve spill pointer cleanly when the result already overflowed into tool-result-cache.
  if (trimmed.startsWith('{') && trimmed.includes('"overflowTruncated"') && trimmed.includes('"resultId"')) {
    try {
      const parsed = JSON.parse(trimmed) as Data;
      if (parsed.overflowTruncated === true && typeof parsed.resultId === 'string') {
        return JSON.stringify({
          toolName: typeof parsed.toolName === 'string' ? parsed.toolName : toolName,
          compactedInContinuation: true,
          resultId: parsed.resultId,
          totalChars: typeof parsed.totalChars === 'number' ? parsed.totalChars : rawText.length,
          hint: `Earlier tool output compacted; call tool_call({ name: "read_tool_result", arguments: { resultId: "${parsed.resultId}" } }) if needed.`,
        });
      }
    } catch {
      // Fall through to spillover / generic head/tail deterministic stub.
    }
  }

  const byteLen = Buffer.byteLength(rawText, 'utf8');
  if (rawText.length <= HEAD_PRESERVE_CHARS + TAIL_PRESERVE_CHARS + 160) {
    return rawText;
  }

  // Spill full earlier output into the per-run cache before replacing it with a compact stub so
  // critical documents (such as rules pages or schemas) can always be re-read losslessly without re-fetching.
  if (spillToCache) {
    try {
      const spilled = spillToCache(toolName, rawText);
      if (spilled && typeof spilled.resultId === 'string' && spilled.resultId.length > 0) {
        return JSON.stringify({
          toolName,
          compactedInContinuation: true,
          resultId: spilled.resultId,
          totalChars: rawText.length,
          headPreview: rawText.slice(0, HEAD_PRESERVE_CHARS),
          hint: `Full earlier tool output was archived to preserve context budget; call tool_call({ name: "read_tool_result", arguments: { resultId: "${spilled.resultId}" } }) to inspect exact sections without re-fetching.`,
        });
      }
    } catch {
      // Fall back to generic deterministic stub if cache storage fails.
    }
  }

  const head = rawText.slice(0, HEAD_PRESERVE_CHARS);
  const tail = rawText.slice(-TAIL_PRESERVE_CHARS);
  return `[Earlier tool output "${toolName}" compacted in continuation (${byteLen} bytes) to preserve context budget]\n${head}\n...[omitted ${rawText.length - HEAD_PRESERVE_CHARS - TAIL_PRESERVE_CHARS} chars]...\n${tail}`;
}

/**
 * Stateful per-proxy hysteresis micro-compactor for multi-step tool continuations.
 *
 * Once an older tool call result is compacted into a deterministic stub, its `callId -> stub`
 * mapping is locked for the remainder of the turn so upstream KV cache prefixes never churn
 * on subsequent tool steps.
 */
export class ContinuationCompactor {
  readonly #lockedStubs = new Map<string, string>();
  readonly #memoryCalls = new Set<string>();

  protectMemoryCall(...ids: string[]): void {
    for (const id of ids) this.#memoryCalls.add(id);
  }

  #stub(callId: string, text: string, names: ReadonlyMap<string, string>): string {
    const toolName = this.#memoryCalls.has(callId) ? 'project_memory_read' : (names.get(callId) ?? 'tool');
    return buildDeterministicToolStub(toolName, text, this.#spillToCache);
  }

  readonly #policy: { triggerChars: number; targetChars: number; keepRecentTools: number };
  readonly #spillToCache?: ContinuationSpillFn;

  constructor(policy?: ContinuationCompactionPolicy) {
    this.#policy = resolvePolicy(policy);
    this.#spillToCache = policy?.spillToCache;
  }

  compactChatContinuation(
    continuation: readonly Data[],
    toolNameByCallId: ReadonlyMap<string, string>,
  ): { items: Data[]; compactedCount: number } {
    type Entry = { idx: number; callId: string; text: string };
    const toolEntries: Entry[] = [];
    const cloned = continuation.map((msg) => ({ ...msg }));

    for (let i = 0; i < cloned.length; i += 1) {
      const msg = cloned[i]!;
      if (msg.role !== 'tool' || typeof msg.tool_call_id !== 'string') continue;
      const callId = msg.tool_call_id;
      const locked = this.#lockedStubs.get(callId);
      if (locked !== undefined) {
        msg.content = locked;
      }
      toolEntries.push({ idx: i, callId, text: readToolText(msg.content) });
    }

    let totalChars = toolEntries.reduce((sum, entry) => sum + entry.text.length, 0);
    if (totalChars <= this.#policy.triggerChars) {
      return { items: cloned, compactedCount: this.#lockedStubs.size };
    }

    const evictableCount = Math.max(0, toolEntries.length - this.#policy.keepRecentTools);
    for (let i = 0; i < evictableCount && totalChars > this.#policy.targetChars; i += 1) {
      const entry = toolEntries[i]!;
      if (this.#lockedStubs.has(entry.callId)) continue;
      const stub = this.#stub(entry.callId, entry.text, toolNameByCallId);
      if (stub.length < entry.text.length) {
        this.#lockedStubs.set(entry.callId, stub);
        cloned[entry.idx]!.content = stub;
        totalChars -= entry.text.length - stub.length;
      }
    }

    return { items: cloned, compactedCount: this.#lockedStubs.size };
  }

  compactResponsesContinuation(
    continuation: readonly Data[],
    toolNameByCallId: ReadonlyMap<string, string>,
  ): { items: Data[]; compactedCount: number } {
    type Entry = { idx: number; callId: string; text: string };
    const toolEntries: Entry[] = [];
    const cloned = continuation.map((item) => ({ ...item }));

    for (let i = 0; i < cloned.length; i += 1) {
      const item = cloned[i]!;
      if (item.type !== 'function_call_output' || typeof item.call_id !== 'string') continue;
      const callId = item.call_id;
      const locked = this.#lockedStubs.get(callId);
      if (locked !== undefined) {
        item.output = locked;
      }
      toolEntries.push({ idx: i, callId, text: readToolText(item.output) });
    }

    let totalChars = toolEntries.reduce((sum, entry) => sum + entry.text.length, 0);
    if (totalChars <= this.#policy.triggerChars) {
      return { items: cloned, compactedCount: this.#lockedStubs.size };
    }

    const evictableCount = Math.max(0, toolEntries.length - this.#policy.keepRecentTools);
    for (let i = 0; i < evictableCount && totalChars > this.#policy.targetChars; i += 1) {
      const entry = toolEntries[i]!;
      if (this.#lockedStubs.has(entry.callId)) continue;
      const stub = this.#stub(entry.callId, entry.text, toolNameByCallId);
      if (stub.length < entry.text.length) {
        this.#lockedStubs.set(entry.callId, stub);
        cloned[entry.idx]!.output = stub;
        totalChars -= entry.text.length - stub.length;
      }
    }

    return { items: cloned, compactedCount: this.#lockedStubs.size };
  }

  compactAnthropicContinuation(
    continuation: readonly Data[],
    toolNameByCallId: ReadonlyMap<string, string>,
  ): { items: Data[]; compactedCount: number } {
    type Entry = { msgIdx: number; blockIdx: number; callId: string; text: string };
    const toolEntries: Entry[] = [];
    const cloned: Data[] = continuation.map((msg) => ({
      ...msg,
      ...(Array.isArray(msg.content)
        ? {
            content: msg.content.map((part) =>
              part && typeof part === 'object' && !Array.isArray(part) ? { ...(part as Data) } : part,
            ),
          }
        : {}),
    }));

    const applyStubToBlock = (block: Data, stub: string): void => {
      if (Array.isArray(block.content)) {
        const nonText = block.content.filter(
          (part) => !(part && typeof part === 'object' && (part as Data).type === 'text'),
        );
        block.content = nonText.length > 0 ? [{ type: 'text', text: stub }, ...nonText] : stub;
      } else {
        block.content = stub;
      }
    };

    for (let i = 0; i < cloned.length; i += 1) {
      const msg = cloned[i]!;
      if (msg.role !== 'user' || !Array.isArray(msg.content)) continue;
      for (let b = 0; b < msg.content.length; b += 1) {
        const block = msg.content[b];
        if (!block || typeof block !== 'object' || Array.isArray(block)) continue;
        const rec = block as Data;
        if (rec.type !== 'tool_result' || typeof rec.tool_use_id !== 'string') continue;
        const callId = rec.tool_use_id;
        const locked = this.#lockedStubs.get(callId);
        if (locked !== undefined) {
          applyStubToBlock(rec, locked);
        }
        toolEntries.push({ msgIdx: i, blockIdx: b, callId, text: readToolText(rec.content) });
      }
    }

    let totalChars = toolEntries.reduce((sum, entry) => sum + entry.text.length, 0);
    if (totalChars <= this.#policy.triggerChars) {
      return { items: cloned, compactedCount: this.#lockedStubs.size };
    }

    const evictableCount = Math.max(0, toolEntries.length - this.#policy.keepRecentTools);
    for (let i = 0; i < evictableCount && totalChars > this.#policy.targetChars; i += 1) {
      const entry = toolEntries[i]!;
      if (this.#lockedStubs.has(entry.callId)) continue;
      const stub = this.#stub(entry.callId, entry.text, toolNameByCallId);
      if (stub.length < entry.text.length) {
        this.#lockedStubs.set(entry.callId, stub);
        const targetBlock = (cloned[entry.msgIdx]!.content as Data[])[entry.blockIdx]!;
        applyStubToBlock(targetBlock, stub);
        totalChars -= entry.text.length - stub.length;
      }
    }

    return { items: cloned, compactedCount: this.#lockedStubs.size };
  }
}
