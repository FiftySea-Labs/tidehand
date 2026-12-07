/**
 * Structured, bounded `<turn-context>` delta builder used across BOT and Group Chat
 * turns to stream mid-session changes in user messages without busting KV prompt caches.
 */

export type TurnContextKind =
  | 'memory_delta'
  | 'roster_delta'
  | 'capability_delta'
  | 'workspace_instructions_delta'
  | 'delegations'
  | 'schedule_digests'
  | 'mobile_context'
  | 'group_note';

export interface TurnContextSection {
  readonly kind: TurnContextKind;
  readonly lines: readonly string[];
}

export interface ResumedTurnDeltaInput {
  /**
   * True when this resumed turn continues the same compaction / harness-epoch segment
   * whose baseline was already delivered in the initial system prompt. When false (the
   * first turn after compaction or session epoch reset), fresh state is already rendered
   * in `SystemSegments` and baseline-seeded deltas MUST be suppressed to avoid duplication.
   */
  readonly sameCompactionSegment: boolean;
  readonly memoryDeltaLines?: readonly string[];
  readonly rosterChanged?: boolean;
  readonly rosterText?: string;
  readonly capabilityDeltaLine?: string;
  readonly workspaceInstructionsDeltaLines?: readonly string[];
  readonly delegationLines?: readonly string[];
}

/**
 * Collects mid-session `<turn-context>` delta sections for a resumed turn, uniformly
 * gating all baseline-seeded deltas (`memory_delta`, `roster_delta`, `capability_delta`,
 * `workspace_instructions_delta`) on `sameCompactionSegment` so BOT and Group Chat
 * executors share identical compaction-reset semantics.
 */
/**
 * Stateful `{ current, delivered }` delta engine for mid-session `<turn-context>` updates.
 * Tracks what each channel/category currently holds versus what was last delivered in the
 * active compaction segment, guaranteeing idempotent delta emission and atomic reset on compaction.
 */
export class TurnContextState {
  private readonly current = new Map<TurnContextKind, readonly string[]>();
  private readonly delivered = new Map<TurnContextKind, string>();

  constructor(initialDelivered?: Readonly<Partial<Record<TurnContextKind, string>>>) {
    if (initialDelivered) {
      for (const [k, v] of Object.entries(initialDelivered)) {
        if (typeof v === 'string') this.delivered.set(k as TurnContextKind, v);
      }
    }
  }

  /** Records the latest desired lines for a context category (empty clears it). */
  set(kind: TurnContextKind, lines: readonly string[] | undefined): void {
    const cleaned = (lines ?? []).map((l) => l.trim()).filter((l) => l.length > 0);
    if (cleaned.length === 0) {
      this.current.delete(kind);
    } else {
      this.current.set(kind, cleaned);
    }
  }

  /**
   * Emits only sections whose content changed since the last delivery and advances
   * the internal `delivered` watermark for every emitted section.
   */
  take(): TurnContextSection[] {
    const sections: TurnContextSection[] = [];
    for (const [kind, lines] of this.current.entries()) {
      const digestValue = lines.join('\n');
      if (this.delivered.get(kind) === digestValue) continue;
      this.delivered.set(kind, digestValue);
      sections.push({ kind, lines });
    }
    return sections;
  }

  /**
   * Resets baseline-seeded delivered watermarks when a session compacts or rolls epoch
   * so fresh state rendered in `SystemSegments` is treated as the new delivered baseline.
   */
  resetOnCompaction(seededBaseline?: Readonly<Partial<Record<TurnContextKind, readonly string[]>>>): void {
    this.delivered.clear();
    if (seededBaseline) {
      for (const [k, lines] of Object.entries(seededBaseline)) {
        const cleaned = (lines ?? []).map((l) => l.trim()).filter((l) => l.length > 0);
        if (cleaned.length > 0) {
          this.delivered.set(k as TurnContextKind, cleaned.join('\n'));
        }
      }
    }
  }

  /** Serializes delivered watermarks for persistence or diagnostics. */
  snapshot(): Partial<Record<TurnContextKind, string>> {
    const out: Partial<Record<TurnContextKind, string>> = {};
    for (const [k, v] of this.delivered.entries()) {
      out[k] = v;
    }
    return out;
  }
}

export interface TurnContextSessionStore {
  getOrCreate(sessionId: string): TurnContextState;
  reset(sessionId: string, seededBaseline?: Readonly<Partial<Record<TurnContextKind, readonly string[]>>>): void;
  delete(sessionId: string): void;
  size(): number;
}

const DEFAULT_MAX_TRACKED_SESSIONS = 256;

/**
 * Bounded per-session registry of persistent `TurnContextState` trackers so resumed
 * BOT/Group turns retain their `{ current, delivered }` delta watermarks across turns
 * and atomically reset whenever a session compacts or deletes.
 */
export function createTurnContextSessionStore(maxSessions = DEFAULT_MAX_TRACKED_SESSIONS): TurnContextSessionStore {
  const states = new Map<string, TurnContextState>();
  return {
    getOrCreate(sessionId) {
      const existing = states.get(sessionId);
      if (existing) {
        states.delete(sessionId);
        states.set(sessionId, existing);
        return existing;
      }
      if (states.size >= maxSessions) {
        const oldestKey = states.keys().next().value;
        if (oldestKey !== undefined) states.delete(oldestKey);
      }
      const created = new TurnContextState();
      states.set(sessionId, created);
      return created;
    },
    reset(sessionId, seededBaseline) {
      const existing = states.get(sessionId);
      if (existing) {
        existing.resetOnCompaction(seededBaseline);
      } else if (seededBaseline) {
        const created = new TurnContextState();
        created.resetOnCompaction(seededBaseline);
        states.set(sessionId, created);
      }
    },
    delete(sessionId) {
      states.delete(sessionId);
    },
    size() {
      return states.size;
    },
  };
}

export function collectResumedTurnContextSections(
  input: ResumedTurnDeltaInput,
  sessionState?: TurnContextState,
): TurnContextSection[] {
  const state = sessionState ?? new TurnContextState();
  if (!input.sameCompactionSegment) {
    state.resetOnCompaction();
  }
  if (input.sameCompactionSegment) {
    state.set('memory_delta', input.memoryDeltaLines);
    if (input.rosterChanged && input.rosterText) {
      state.set('roster_delta', [input.rosterText.slice(0, 1000)]);
    } else {
      state.set('roster_delta', undefined);
    }
    state.set('capability_delta', input.capabilityDeltaLine ? [input.capabilityDeltaLine] : undefined);
    state.set('workspace_instructions_delta', input.workspaceInstructionsDeltaLines);
  } else {
    state.set('memory_delta', undefined);
    state.set('roster_delta', undefined);
    state.set('capability_delta', undefined);
    state.set('workspace_instructions_delta', undefined);
  }
  state.set('delegations', input.delegationLines);
  return state.take();
}

const DEFAULT_MAX_TURN_CONTEXT_CHARS = 4_000;

function escapeTurnContextLine(line: string): string {
  return line.replace(/<\/turn-context>/gi, '<\\/turn-context>');
}

export function renderTurnContextBlock(
  sections: readonly TurnContextSection[],
  maxChars = DEFAULT_MAX_TURN_CONTEXT_CHARS,
): string | undefined {
  const lines: string[] = [];
  for (const section of sections) {
    for (const line of section.lines) {
      if (line.trim().length > 0) lines.push(escapeTurnContextLine(line));
    }
  }
  if (lines.length === 0) return undefined;
  return `<turn-context>\n${lines.join('\n').slice(0, maxChars)}\n</turn-context>`;
}

export function prependTurnContext(userText: string, turnContextBlock: string | undefined): string {
  if (!turnContextBlock) return userText;
  return `${turnContextBlock}\n\n${userText}`;
}
