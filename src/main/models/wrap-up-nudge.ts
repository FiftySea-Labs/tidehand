import type { Data } from '../../shared/host';

export const DEFAULT_SOFT_WRAP_UP_WAVES = 60;
export const DEFAULT_SOFT_WRAP_UP_CALLS = 180;
export const DEFAULT_SOFT_WRAP_UP_MIN_ELAPSED_MS = 5 * 60_000;
export const DEFAULT_SOFT_WRAP_UP_HARD_WAVES = 90;
export const DEFAULT_SOFT_WRAP_UP_HARD_CALLS = 280;
export const DEFAULT_SOFT_WRAP_UP_ELAPSED_MS = 18 * 60_000;

export const DEFAULT_FINAL_WRAP_UP_WAVES = 90;
export const DEFAULT_FINAL_WRAP_UP_CALLS = 270;
export const DEFAULT_FINAL_WRAP_UP_MIN_ELAPSED_MS = 10 * 60_000;
export const DEFAULT_FINAL_WRAP_UP_HARD_WAVES = 130;
export const DEFAULT_FINAL_WRAP_UP_HARD_CALLS = 400;
export const DEFAULT_FINAL_WRAP_UP_ELAPSED_MS = 28 * 60_000;

const SOFT_WRAP_UP_NOTE =
  '\n\n[Runtime pacing advisory: This run has been executing tools for an extended period. Avoid expanding into peripheral searches; prioritize reading and verifying your top primary sources, completing required write/save actions, and converging toward a clear final response.]';

const FINAL_WRAP_UP_NOTE =
  '\n\n[Runtime pacing advisory (wrap-up): This run has reached a long execution checkpoint. Stop opening new peripheral discovery paths; finish verifying only the highest-priority items needed to fulfill the core deliverable (if not yet verified), execute any remaining required write/save actions, and deliver the final summary.]';

const WRAP_UP_EXEMPT_TOOL_NAMES = new Set([
  'tool_search',
  'toolsearch',
  'tool_describe',
  'read_tool_result',
  'read_skill',
  'read_skill_file',
  'wait',
  'sleep',
  'get_bot_task',
  'taskoutput',
]);

const BROWSER_TABS_EXEMPT_ACTIONS = new Set(['list', 'select', 'close']);

export interface WrapUpWaveCall {
  readonly callId: string;
  readonly toolName?: string;
  readonly input?: Data;
  readonly isError?: boolean;
}

export type WrapUpTriggerReason =
  | 'elapsed'
  | 'effective_waves_and_elapsed'
  | 'effective_calls_and_elapsed'
  | 'hard_wave_cap'
  | 'hard_call_cap';

export interface WrapUpNudgeDecision {
  readonly tier: 'soft' | 'final';
  readonly reason: WrapUpTriggerReason;
  readonly effectiveWaves: number;
  readonly rawWaves: number;
  readonly effectiveCalls: number;
  readonly rawCalls: number;
  readonly elapsedMs: number;
}

export interface WrapUpNudgeStats {
  readonly effectiveWaves: number;
  readonly rawWaves: number;
  readonly effectiveCalls: number;
  readonly rawCalls: number;
  readonly elapsedMs: number;
}

export interface WrapUpNudgeOptions {
  softWaves?: number;
  softCalls?: number;
  softMinElapsedMs?: number;
  softHardWaves?: number;
  softHardCalls?: number;
  softElapsedMs?: number;
  finalWaves?: number;
  finalCalls?: number;
  finalMinElapsedMs?: number;
  finalHardWaves?: number;
  finalHardCalls?: number;
  finalElapsedMs?: number;
  now?: () => number;
  onNudge?: (decision: WrapUpNudgeDecision) => void;
}

function normalizeWrapUpToolName(rawName: string): string {
  let normalized = rawName.trim().toLowerCase();
  const colonIdx = normalized.lastIndexOf(':');
  if (colonIdx >= 0 && colonIdx < normalized.length - 1) {
    normalized = normalized.slice(colonIdx + 1);
  }
  if (normalized.startsWith('mcp__tidehand__')) {
    normalized = normalized.slice('mcp__tidehand__'.length);
  } else if (normalized.startsWith('tidehand_')) {
    normalized = normalized.slice('tidehand_'.length);
  }
  return normalized;
}

/**
 * Classifies low-cost metadata discovery, pure wait/polling, tab-housekeeping,
 * and failed tool invocations as exempt from effective pacing wave/call counts.
 * Unknown or missing tool names fail safe (counted as substantive).
 */
export function isExemptWrapUpCall(call: WrapUpWaveCall): boolean {
  if (call.isError === true) return true;
  if (typeof call.toolName !== 'string' || !call.toolName.trim()) return false;
  const normalized = normalizeWrapUpToolName(call.toolName);
  if (WRAP_UP_EXEMPT_TOOL_NAMES.has(normalized)) return true;
  if (normalized === 'browser_act') {
    const action = typeof call.input?.action === 'string' ? call.input.action.trim().toLowerCase() : '';
    return action === 'wait';
  }
  if (normalized === 'browser_tabs') {
    if (!call.input) return false;
    const rawAction = typeof call.input.action === 'string' ? call.input.action.trim().toLowerCase() : '';
    return rawAction === '' || BROWSER_TABS_EXEMPT_ACTIONS.has(rawAction);
  }
  return false;
}

function resolveEnvThreshold(envKey: string, fallback: number): number {
  const raw = process.env[envKey];
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed) || parsed < 0) return fallback;
  if (parsed === 0) return Number.POSITIVE_INFINITY;
  return parsed;
}

/**
 * Tracks multi-wave tool execution progress within a turn and locks at most one Soft
 * and one Final pacing advisory onto the trailing `tool_result` of the triggering wave.
 *
 * Locking the note to the specific `callId` guarantees earlier history items are never
 * mutated across subsequent waves, preserving 100% upstream KV prompt-cache prefixes.
 */
export class WrapUpNudgeController {
  private readonly softWaves: number;
  private readonly softCalls: number;
  private readonly softMinElapsedMs: number;
  private readonly softHardWaves: number;
  private readonly softHardCalls: number;
  private readonly softElapsedMs: number;
  private readonly finalWaves: number;
  private readonly finalCalls: number;
  private readonly finalMinElapsedMs: number;
  private readonly finalHardWaves: number;
  private readonly finalHardCalls: number;
  private readonly finalElapsedMs: number;
  private readonly now: () => number;
  private readonly startedAt: number;
  private readonly onNudge?: (decision: WrapUpNudgeDecision) => void;

  private rawWaves = 0;
  private rawCalls = 0;
  private effectiveWaves = 0;
  private effectiveCalls = 0;
  private softEmitted = false;
  private finalEmitted = false;
  private readonly lockedNoteByCallId = new Map<string, string>();
  private readonly deliveredDecisions: WrapUpNudgeDecision[] = [];

  constructor(options: WrapUpNudgeOptions = {}) {
    this.softWaves =
      options.softWaves ?? resolveEnvThreshold('TIDEHAND_WRAP_UP_SOFT_WAVES', DEFAULT_SOFT_WRAP_UP_WAVES);
    this.softCalls = options.softCalls ?? DEFAULT_SOFT_WRAP_UP_CALLS;
    this.softMinElapsedMs = options.softMinElapsedMs ?? DEFAULT_SOFT_WRAP_UP_MIN_ELAPSED_MS;
    this.softHardWaves = options.softHardWaves ?? Math.max(this.softWaves, DEFAULT_SOFT_WRAP_UP_HARD_WAVES);
    this.softHardCalls = options.softHardCalls ?? Math.max(this.softCalls, DEFAULT_SOFT_WRAP_UP_HARD_CALLS);
    this.softElapsedMs =
      options.softElapsedMs ?? resolveEnvThreshold('TIDEHAND_WRAP_UP_SOFT_ELAPSED_MS', DEFAULT_SOFT_WRAP_UP_ELAPSED_MS);

    this.finalWaves =
      options.finalWaves ?? resolveEnvThreshold('TIDEHAND_WRAP_UP_FINAL_WAVES', DEFAULT_FINAL_WRAP_UP_WAVES);
    this.finalCalls = options.finalCalls ?? DEFAULT_FINAL_WRAP_UP_CALLS;
    this.finalMinElapsedMs = options.finalMinElapsedMs ?? DEFAULT_FINAL_WRAP_UP_MIN_ELAPSED_MS;
    this.finalHardWaves = options.finalHardWaves ?? Math.max(this.finalWaves, DEFAULT_FINAL_WRAP_UP_HARD_WAVES);
    this.finalHardCalls = options.finalHardCalls ?? Math.max(this.finalCalls, DEFAULT_FINAL_WRAP_UP_HARD_CALLS);
    this.finalElapsedMs =
      options.finalElapsedMs ??
      resolveEnvThreshold('TIDEHAND_WRAP_UP_FINAL_ELAPSED_MS', DEFAULT_FINAL_WRAP_UP_ELAPSED_MS);

    this.now = options.now ?? Date.now;
    this.startedAt = this.now();
    this.onNudge = options.onNudge;
  }

  /**
   * Unconditionally advances raw and effective wave/call counters without consuming the
   * delivery budget. Returns the highest pending tier (`'final'` > `'soft'`) currently due,
   * or `null` if no undelivered threshold has been reached yet.
   */
  recordWaveProgress(wave: number | readonly WrapUpWaveCall[]): 'soft' | 'final' | null {
    if (typeof wave === 'number') {
      if (wave <= 0) return null;
      this.rawWaves += 1;
      this.rawCalls += wave;
      this.effectiveWaves += 1;
      this.effectiveCalls += wave;
      return this.pendingTier();
    }
    if (wave.length === 0) return null;
    this.rawWaves += 1;
    this.rawCalls += wave.length;
    let substantiveCount = 0;
    for (const call of wave) {
      if (!isExemptWrapUpCall(call)) substantiveCount += 1;
    }
    if (substantiveCount > 0) {
      this.effectiveWaves += 1;
      this.effectiveCalls += substantiveCount;
    }
    return this.pendingTier();
  }

  private evaluateTierReason(
    elapsedMs: number,
    thresholds: {
      elapsedMs: number;
      minElapsedMs: number;
      waves: number;
      calls: number;
      hardWaves: number;
      hardCalls: number;
    },
  ): WrapUpTriggerReason | null {
    if (elapsedMs >= thresholds.elapsedMs) return 'elapsed';
    if (this.effectiveWaves >= thresholds.hardWaves) return 'hard_wave_cap';
    if (this.effectiveCalls >= thresholds.hardCalls) return 'hard_call_cap';
    if (elapsedMs >= thresholds.minElapsedMs) {
      if (this.effectiveWaves >= thresholds.waves) return 'effective_waves_and_elapsed';
      if (this.effectiveCalls >= thresholds.calls) return 'effective_calls_and_elapsed';
    }
    return null;
  }

  pendingDecision(): WrapUpNudgeDecision | null {
    const elapsedMs = Math.max(0, this.now() - this.startedAt);
    if (!this.finalEmitted) {
      const reason = this.evaluateTierReason(elapsedMs, {
        elapsedMs: this.finalElapsedMs,
        minElapsedMs: this.finalMinElapsedMs,
        waves: this.finalWaves,
        calls: this.finalCalls,
        hardWaves: this.finalHardWaves,
        hardCalls: this.finalHardCalls,
      });
      if (reason) {
        return {
          tier: 'final',
          reason,
          effectiveWaves: this.effectiveWaves,
          rawWaves: this.rawWaves,
          effectiveCalls: this.effectiveCalls,
          rawCalls: this.rawCalls,
          elapsedMs,
        };
      }
    }
    if (!this.softEmitted) {
      const reason = this.evaluateTierReason(elapsedMs, {
        elapsedMs: this.softElapsedMs,
        minElapsedMs: this.softMinElapsedMs,
        waves: this.softWaves,
        calls: this.softCalls,
        hardWaves: this.softHardWaves,
        hardCalls: this.softHardCalls,
      });
      if (reason) {
        return {
          tier: 'soft',
          reason,
          effectiveWaves: this.effectiveWaves,
          rawWaves: this.rawWaves,
          effectiveCalls: this.effectiveCalls,
          rawCalls: this.rawCalls,
          elapsedMs,
        };
      }
    }
    return null;
  }

  pendingTier(): 'soft' | 'final' | null {
    return this.pendingDecision()?.tier ?? null;
  }

  noteForTier(tier: 'soft' | 'final'): string {
    return tier === 'final' ? FINAL_WRAP_UP_NOTE : SOFT_WRAP_UP_NOTE;
  }

  markTierDelivered(tier: 'soft' | 'final', lockCallId?: string, decision?: WrapUpNudgeDecision): string {
    const note = this.noteForTier(tier);
    if (tier === 'final' ? this.finalEmitted : this.softEmitted) {
      return note;
    }
    const resolvedDecision: WrapUpNudgeDecision = decision ?? {
      tier,
      reason: this.pendingDecision()?.reason ?? 'elapsed',
      effectiveWaves: this.effectiveWaves,
      rawWaves: this.rawWaves,
      effectiveCalls: this.effectiveCalls,
      rawCalls: this.rawCalls,
      elapsedMs: Math.max(0, this.now() - this.startedAt),
    };
    if (tier === 'final') {
      this.finalEmitted = true;
      this.softEmitted = true;
    } else {
      this.softEmitted = true;
    }
    if (lockCallId) {
      this.lockedNoteByCallId.set(lockCallId, note);
    }
    this.deliveredDecisions.push(resolvedDecision);
    this.onNudge?.(resolvedDecision);
    return note;
  }

  /**
   * Records a newly completed wave of tool results (`wave` in execution order) and returns
   * `'soft' | 'final' | null` when a pacing threshold was newly crossed on this wave.
   */
  observeWave(wave: readonly (string | WrapUpWaveCall)[]): 'soft' | 'final' | null {
    if (wave.length === 0) return null;
    const calls: WrapUpWaveCall[] = wave.map((entry) => (typeof entry === 'string' ? { callId: entry } : entry));
    const tier = this.recordWaveProgress(calls);
    if (!tier) return null;
    const decision = this.pendingDecision() ?? undefined;
    const targetCallId = calls[calls.length - 1]!.callId;
    this.markTierDelivered(tier, targetCallId, decision);
    return tier;
  }

  getLockedNote(callId: string): string | undefined {
    return this.lockedNoteByCallId.get(callId);
  }

  hasAnyLockedNotes(): boolean {
    return this.lockedNoteByCallId.size > 0;
  }

  getDeliveredDecisions(): readonly WrapUpNudgeDecision[] {
    return [...this.deliveredDecisions];
  }

  getStats(): WrapUpNudgeStats {
    return {
      effectiveWaves: this.effectiveWaves,
      rawWaves: this.rawWaves,
      effectiveCalls: this.effectiveCalls,
      rawCalls: this.rawCalls,
      elapsedMs: Math.max(0, this.now() - this.startedAt),
    };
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
