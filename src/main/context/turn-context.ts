import type { Item, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';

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
const EPHEMERAL_TURN_CONTEXT_KINDS = new Set<TurnContextKind>(['delegations', 'schedule_digests', 'mobile_context']);

export class TurnContextState {
  private readonly current = new Map<TurnContextKind, readonly string[]>();
  private readonly delivered = new Map<TurnContextKind, string>();

  constructor(initialDelivered?: Readonly<Partial<Record<TurnContextKind, string>>>) {
    if (initialDelivered) {
      for (const [k, v] of Object.entries(initialDelivered)) {
        const kind = k as TurnContextKind;
        if (typeof v === 'string' && !EPHEMERAL_TURN_CONTEXT_KINDS.has(kind)) {
          this.delivered.set(kind, v);
        }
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
   * Computes changed sections without mutating `delivered`, returning a `commit`
   * callback to be invoked only after the model turn succeeds and its watermark persists.
   */
  peek(): { sections: TurnContextSection[]; commit: () => void } {
    const sections: TurnContextSection[] = [];
    const nextDelivered = new Map<TurnContextKind, string>();
    const consumedEphemeralKinds: TurnContextKind[] = [];
    for (const [kind, lines] of this.current.entries()) {
      const isEphemeral = EPHEMERAL_TURN_CONTEXT_KINDS.has(kind);
      const digestValue = lines.join('\n');
      if (!isEphemeral && this.delivered.get(kind) === digestValue) continue;
      if (isEphemeral) {
        consumedEphemeralKinds.push(kind);
      } else {
        nextDelivered.set(kind, digestValue);
      }
      sections.push({ kind, lines });
    }
    return {
      sections,
      commit: () => {
        for (const kind of consumedEphemeralKinds) {
          this.current.delete(kind);
        }
        for (const [kind, digestValue] of nextDelivered.entries()) {
          this.delivered.set(kind, digestValue);
        }
      },
    };
  }

  /**
   * Side-effect-free two-phase preview against candidate category updates.
   * Neither `current` nor `delivered` is mutated until the returned `commit()` is called,
   * guaranteeing that failed/aborted turns never swallow pending `<turn-context>` deltas.
   */
  preview(
    updates: ReadonlyArray<readonly [TurnContextKind, readonly string[] | undefined]>,
    options?: { resetBeforeCommit?: boolean },
  ): { sections: TurnContextSection[]; commit: () => void } {
    const resetBeforeCommit = options?.resetBeforeCommit === true;
    const baselineDelivered = resetBeforeCommit ? new Map<TurnContextKind, string>() : this.delivered;
    const cleanedEntries: Array<readonly [TurnContextKind, readonly string[]]> = [];
    const sections: TurnContextSection[] = [];
    const nextDelivered = new Map<TurnContextKind, string>();

    for (const [kind, rawLines] of updates) {
      const cleaned = (rawLines ?? []).map((l) => l.trim()).filter((l) => l.length > 0);
      const isEphemeral = EPHEMERAL_TURN_CONTEXT_KINDS.has(kind);
      cleanedEntries.push([kind, cleaned]);
      if (cleaned.length === 0) continue;
      const digestValue = cleaned.join('\n');
      if (!isEphemeral && baselineDelivered.get(kind) === digestValue) continue;
      if (!isEphemeral) {
        nextDelivered.set(kind, digestValue);
      }
      sections.push({ kind, lines: cleaned });
    }

    return {
      sections,
      commit: () => {
        if (resetBeforeCommit) {
          this.delivered.clear();
          this.current.clear();
        }
        for (const [kind, cleaned] of cleanedEntries) {
          if (EPHEMERAL_TURN_CONTEXT_KINDS.has(kind) || cleaned.length === 0) {
            this.current.delete(kind);
          } else {
            this.current.set(kind, cleaned);
          }
        }
        for (const [kind, digestValue] of nextDelivered.entries()) {
          this.delivered.set(kind, digestValue);
        }
      },
    };
  }

  /**
   * Emits only sections whose content changed since the last delivery and advances
   * the internal `delivered` watermark for every emitted section.
   */
  take(): TurnContextSection[] {
    const { sections, commit } = this.peek();
    commit();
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
        const kind = k as TurnContextKind;
        if (EPHEMERAL_TURN_CONTEXT_KINDS.has(kind)) continue;
        const cleaned = (lines ?? []).map((l) => l.trim()).filter((l) => l.length > 0);
        if (cleaned.length > 0) {
          this.delivered.set(kind, cleaned.join('\n'));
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
  prepare(sessionId: string, input: ResumedTurnDeltaInput): { sections: TurnContextSection[]; commit: () => void };
  persist(sessionId: string): void;
  reset(sessionId: string, seededBaseline?: Readonly<Partial<Record<TurnContextKind, readonly string[]>>>): void;
  delete(sessionId: string): void;
  deleteWhere(predicate: (sessionId: string) => boolean): void;
  size(): number;
}

const DEFAULT_MAX_TRACKED_SESSIONS = 256;

type StoredTurnContextStateRecord = Item & {
  delivered?: Partial<Record<TurnContextKind, string>>;
  updatedAt?: number;
};

/**
 * Bounded per-session registry of `TurnContextState` trackers with optional SQLite
 * persistence (`STORE_TABLES.turn_context_states`), so resumed BOT and Group Chat
 * turns retain their `{ current, delivered }` delta watermarks across process restarts
 * and atomically reset whenever a session compacts or deletes.
 */
export function createTurnContextSessionStore(
  options?: number | { readonly store?: Store; readonly maxSessions?: number },
): TurnContextSessionStore {
  const maxSessions = typeof options === 'number' ? options : (options?.maxSessions ?? DEFAULT_MAX_TRACKED_SESSIONS);
  const store = typeof options === 'number' ? undefined : options?.store;
  const states = new Map<string, TurnContextState>();
  const persistedDigests = new Map<string, string>();

  const serializeDelivered = (delivered: Partial<Record<TurnContextKind, string>>): string => {
    const entries = Object.entries(delivered).sort(([a], [b]) => a.localeCompare(b));
    return entries.length === 0 ? '' : JSON.stringify(entries);
  };

  const evictIfNeeded = (): void => {
    if (states.size >= maxSessions) {
      const oldestKey = states.keys().next().value;
      if (oldestKey !== undefined) {
        states.delete(oldestKey);
        persistedDigests.delete(oldestKey);
      }
    }
  };

  const persistState = (sessionId: string, state: TurnContextState): void => {
    if (!store) return;
    const rawDelivered = state.snapshot();
    const delivered: Partial<Record<TurnContextKind, string>> = {};
    for (const [k, v] of Object.entries(rawDelivered)) {
      const kind = k as TurnContextKind;
      if (typeof v === 'string' && !EPHEMERAL_TURN_CONTEXT_KINDS.has(kind)) {
        delivered[kind] = v;
      }
    }
    const nextDigest = serializeDelivered(delivered);
    const prevDigest = persistedDigests.get(sessionId);
    if (prevDigest === nextDigest) return;
    if (nextDigest === '') {
      if (prevDigest !== undefined || store.get(STORE_TABLES.turn_context_states, sessionId)) {
        store.remove(STORE_TABLES.turn_context_states, sessionId);
      }
      persistedDigests.set(sessionId, '');
      return;
    }
    store.put<StoredTurnContextStateRecord>(STORE_TABLES.turn_context_states, {
      id: sessionId,
      delivered,
      updatedAt: Date.now(),
    });
    persistedDigests.set(sessionId, nextDigest);
  };

  const getOrCreate = (sessionId: string): TurnContextState => {
    const existing = states.get(sessionId);
    if (existing) {
      states.delete(sessionId);
      states.set(sessionId, existing);
      return existing;
    }
    evictIfNeeded();
    const persisted = store?.get<StoredTurnContextStateRecord>(STORE_TABLES.turn_context_states, sessionId);
    const created = new TurnContextState(persisted?.delivered);
    states.set(sessionId, created);
    if (store) {
      persistedDigests.set(sessionId, serializeDelivered(created.snapshot()));
    }
    return created;
  };

  return {
    getOrCreate,
    prepare(sessionId, input) {
      const state = getOrCreate(sessionId);
      const { sections, commit } = prepareResumedTurnContextSections(input, state);
      return {
        sections,
        commit: () => {
          commit();
          persistState(sessionId, state);
        },
      };
    },
    persist(sessionId) {
      const existing = states.get(sessionId);
      if (existing) persistState(sessionId, existing);
    },
    reset(sessionId, seededBaseline) {
      const existing = states.get(sessionId);
      if (existing) {
        existing.resetOnCompaction(seededBaseline);
        persistState(sessionId, existing);
      } else if (seededBaseline) {
        evictIfNeeded();
        const created = new TurnContextState();
        created.resetOnCompaction(seededBaseline);
        states.set(sessionId, created);
        persistState(sessionId, created);
      } else {
        persistedDigests.delete(sessionId);
        if (store?.get(STORE_TABLES.turn_context_states, sessionId)) {
          store.remove(STORE_TABLES.turn_context_states, sessionId);
        }
      }
    },
    delete(sessionId) {
      states.delete(sessionId);
      persistedDigests.delete(sessionId);
      if (store?.get(STORE_TABLES.turn_context_states, sessionId)) {
        store.remove(STORE_TABLES.turn_context_states, sessionId);
      }
    },
    deleteWhere(predicate) {
      for (const id of [...states.keys()]) {
        if (predicate(id)) {
          states.delete(id);
          persistedDigests.delete(id);
        }
      }
      if (store) {
        for (const row of store.list<Item>(STORE_TABLES.turn_context_states)) {
          if (predicate(row.id)) {
            persistedDigests.delete(row.id);
            store.remove(STORE_TABLES.turn_context_states, row.id);
          }
        }
      }
    },
    size() {
      return states.size;
    },
  };
}

/**
 * Two-phase resumed `<turn-context>` collector: computes changed delta sections without
 * mutating `sessionState` until the returned `commit()` is invoked after turn completion.
 */
export function prepareResumedTurnContextSections(
  input: ResumedTurnDeltaInput,
  sessionState?: TurnContextState,
): { sections: TurnContextSection[]; commit: () => void } {
  const state = sessionState ?? new TurnContextState();
  const updates: Array<readonly [TurnContextKind, readonly string[] | undefined]> = input.sameCompactionSegment
    ? [
        ['memory_delta', input.memoryDeltaLines],
        ['roster_delta', input.rosterChanged && input.rosterText ? [input.rosterText.slice(0, 1000)] : undefined],
        ['capability_delta', input.capabilityDeltaLine ? [input.capabilityDeltaLine] : undefined],
        ['workspace_instructions_delta', input.workspaceInstructionsDeltaLines],
        ['delegations', input.delegationLines],
      ]
    : [
        ['memory_delta', undefined],
        ['roster_delta', undefined],
        ['capability_delta', undefined],
        ['workspace_instructions_delta', undefined],
        ['delegations', input.delegationLines],
      ];
  return state.preview(updates, { resetBeforeCommit: !input.sameCompactionSegment });
}

export function collectResumedTurnContextSections(
  input: ResumedTurnDeltaInput,
  sessionState?: TurnContextState,
): TurnContextSection[] {
  const { sections, commit } = prepareResumedTurnContextSections(input, sessionState);
  commit();
  return sections;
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
