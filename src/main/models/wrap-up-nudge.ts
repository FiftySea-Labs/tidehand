import type { Data } from '../../shared/host';

export const DEFAULT_SOFT_WRAP_UP_WAVES = 28;
export const DEFAULT_SOFT_WRAP_UP_CALLS = 90;
export const DEFAULT_SOFT_WRAP_UP_ELAPSED_MS = 18 * 60_000;

export const DEFAULT_FINAL_WRAP_UP_WAVES = 42;
export const DEFAULT_FINAL_WRAP_UP_CALLS = 135;
export const DEFAULT_FINAL_WRAP_UP_ELAPSED_MS = 26 * 60_000;

const SOFT_WRAP_UP_NOTE =
  '\n\n[Runtime budget notice: This run has completed many research/tool rounds. Stop expanding peripheral searches, synthesize the evidence already gathered, execute any required write/save actions, and deliver the final response.]';

const FINAL_WRAP_UP_NOTE =
  '\n\n[Runtime budget notice (final): Do not run additional exploratory searches or reads. Complete any remaining required write/save operations immediately and output the final summary now.]';

export interface WrapUpNudgeOptions {
  softWaves?: number;
  softCalls?: number;
  softElapsedMs?: number;
  finalWaves?: number;
  finalCalls?: number;
  finalElapsedMs?: number;
  now?: () => number;
}

/**
 * Tracks multi-wave tool execution progress within a turn and locks at most one Soft
 * and one Final wrap-up hint onto the trailing `tool_result` of the triggering wave.
 *
 * Locking the note to the specific `callId` guarantees earlier history items are never
 * mutated across subsequent waves, preserving 100% upstream KV prompt-cache prefixes.
 */
export class WrapUpNudgeController {
  private readonly softWaves: number;
  private readonly softCalls: number;
  private readonly softElapsedMs: number;
  private readonly finalWaves: number;
  private readonly finalCalls: number;
  private readonly finalElapsedMs: number;
  private readonly now: () => number;
  private readonly startedAt: number;

  private waveCount = 0;
  private totalCalls = 0;
  private softEmitted = false;
  private finalEmitted = false;
  private readonly lockedNoteByCallId = new Map<string, string>();

  constructor(options: WrapUpNudgeOptions = {}) {
    this.softWaves = options.softWaves ?? DEFAULT_SOFT_WRAP_UP_WAVES;
    this.softCalls = options.softCalls ?? DEFAULT_SOFT_WRAP_UP_CALLS;
    this.softElapsedMs = options.softElapsedMs ?? DEFAULT_SOFT_WRAP_UP_ELAPSED_MS;
    this.finalWaves = options.finalWaves ?? DEFAULT_FINAL_WRAP_UP_WAVES;
    this.finalCalls = options.finalCalls ?? DEFAULT_FINAL_WRAP_UP_CALLS;
    this.finalElapsedMs = options.finalElapsedMs ?? DEFAULT_FINAL_WRAP_UP_ELAPSED_MS;
    this.now = options.now ?? Date.now;
    this.startedAt = this.now();
  }

  /**
   * Unconditionally advances wave & call counters without consuming the delivery budget.
   * Returns the highest pending wrap-up tier (`'final'` > `'soft'`) currently due, or `null`
   * if no undelivered threshold has been reached yet.
   */
  recordWaveProgress(callCount: number): 'soft' | 'final' | null {
    if (callCount <= 0) return null;
    this.waveCount += 1;
    this.totalCalls += callCount;
    return this.pendingTier();
  }

  pendingTier(): 'soft' | 'final' | null {
    const elapsedMs = Math.max(0, this.now() - this.startedAt);
    if (
      !this.finalEmitted &&
      (this.waveCount >= this.finalWaves || this.totalCalls >= this.finalCalls || elapsedMs >= this.finalElapsedMs)
    ) {
      return 'final';
    }
    if (
      !this.softEmitted &&
      (this.waveCount >= this.softWaves || this.totalCalls >= this.softCalls || elapsedMs >= this.softElapsedMs)
    ) {
      return 'soft';
    }
    return null;
  }

  noteForTier(tier: 'soft' | 'final'): string {
    return tier === 'final' ? FINAL_WRAP_UP_NOTE : SOFT_WRAP_UP_NOTE;
  }

  markTierDelivered(tier: 'soft' | 'final', lockCallId?: string): string {
    const note = this.noteForTier(tier);
    if (tier === 'final') {
      this.finalEmitted = true;
      this.softEmitted = true;
    } else {
      this.softEmitted = true;
    }
    if (lockCallId) {
      this.lockedNoteByCallId.set(lockCallId, note);
    }
    return note;
  }

  /**
   * Records a newly completed wave of tool results (`newToolIds` in order) and returns
   * `'soft' | 'final' | null` when a wrap-up threshold was newly crossed on this wave.
   */
  observeWave(newToolIds: readonly string[]): 'soft' | 'final' | null {
    if (newToolIds.length === 0) return null;
    const tier = this.recordWaveProgress(newToolIds.length);
    if (!tier) return null;
    const targetCallId = newToolIds[newToolIds.length - 1]!;
    this.markTierDelivered(tier, targetCallId);
    return tier;
  }

  getLockedNote(callId: string): string | undefined {
    return this.lockedNoteByCallId.get(callId);
  }

  hasAnyLockedNotes(): boolean {
    return this.lockedNoteByCallId.size > 0;
  }
}

function appendTextToContent(content: unknown, suffix: string, blockType: 'text' | 'input_text' = 'text'): unknown {
  if (typeof content === 'string') {
    const trimmed = content.trim();
    if (trimmed.startsWith('{') && trimmed.includes('"compactedInContinuation"')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.compactedInContinuation === true) {
          return JSON.stringify({ ...parsed, runtimeNotice: suffix.trim() });
        }
      } catch {
        // Fall through to plain text suffix if not valid JSON.
      }
    }
    return `${content}${suffix}`;
  }
  if (Array.isArray(content)) {
    return [...content, { type: blockType, text: suffix.trimStart() }];
  }
  return content;
}

export function applyWrapUpNudgeToChatContinuation(
  items: readonly Data[],
  controller: WrapUpNudgeController,
  canonId: (id: string) => string = (id) => id,
): Data[] {
  if (!controller.hasAnyLockedNotes()) return [...items];
  return items.map((item) => {
    if (item.role !== 'tool' || typeof item.tool_call_id !== 'string') return item;
    const note = controller.getLockedNote(canonId(item.tool_call_id)) ?? controller.getLockedNote(item.tool_call_id);
    if (!note) return item;
    return { ...item, content: appendTextToContent(item.content, note, 'text') };
  });
}

export function applyWrapUpNudgeToResponsesContinuation(
  items: readonly Data[],
  controller: WrapUpNudgeController,
  canonId: (id: string) => string = (id) => id,
): Data[] {
  if (!controller.hasAnyLockedNotes()) return [...items];
  return items.map((item) => {
    if (item.type !== 'function_call_output' || typeof item.call_id !== 'string') return item;
    const note = controller.getLockedNote(canonId(item.call_id)) ?? controller.getLockedNote(item.call_id);
    if (!note) return item;
    return { ...item, output: appendTextToContent(item.output, note, 'input_text') };
  });
}

export function applyWrapUpNudgeToAnthropicContinuation(
  items: readonly Data[],
  controller: WrapUpNudgeController,
  canonId: (id: string) => string = (id) => id,
): Data[] {
  if (!controller.hasAnyLockedNotes()) return [...items];
  return items.map((item) => {
    if (item.role !== 'user' || !Array.isArray(item.content)) return item;
    let changed = false;
    const nextContent = item.content.map((block) => {
      if (!block || typeof block !== 'object' || Array.isArray(block)) return block;
      const rec = block as Data;
      if (rec.type !== 'tool_result' || typeof rec.tool_use_id !== 'string') return block;
      const note = controller.getLockedNote(canonId(rec.tool_use_id)) ?? controller.getLockedNote(rec.tool_use_id);
      if (!note) return block;
      changed = true;
      return { ...rec, content: appendTextToContent(rec.content, note) };
    });
    return changed ? { ...item, content: nextContent } : item;
  });
}

export function applyWrapUpNudgeToGeminiContinuation(
  items: readonly Data[],
  controller: WrapUpNudgeController,
  canonId: (id: string) => string = (id) => id,
): Data[] {
  if (!controller.hasAnyLockedNotes()) return [...items];
  let geminiRespSeq = 0;
  return items.map((item) => {
    if (!Array.isArray(item.parts)) return item;
    let changed = false;
    const nextParts = item.parts.map((part) => {
      if (!part || typeof part !== 'object' || Array.isArray(part)) return part;
      const partRec = part as Data;
      if (!partRec.functionResponse || typeof partRec.functionResponse !== 'object') return part;
      const fnResp = partRec.functionResponse as Data;
      const fnName = typeof fnResp.name === 'string' && fnResp.name ? fnResp.name : 'tool';
      geminiRespSeq += 1;
      const fnId = typeof fnResp.id === 'string' && fnResp.id ? fnResp.id : undefined;
      const effectiveId = fnId ?? `gemini:${fnName}:${geminiRespSeq}`;
      const note = controller.getLockedNote(canonId(effectiveId)) ?? controller.getLockedNote(effectiveId);
      if (!note) return part;
      changed = true;
      const respObj =
        fnResp.response && typeof fnResp.response === 'object' && !Array.isArray(fnResp.response)
          ? (fnResp.response as Data)
          : { result: fnResp.response };
      return {
        ...partRec,
        functionResponse: {
          ...fnResp,
          response: { ...respObj, runtimeNotice: note.trim() },
        },
      };
    });
    return changed ? { ...item, parts: nextParts } : item;
  });
}
