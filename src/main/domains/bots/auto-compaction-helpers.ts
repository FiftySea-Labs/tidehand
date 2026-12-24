import { STORE_TABLES } from '../../../shared/store-tables';
import type { Item, ModelSelection, PromptPart, Store, SystemSegments, ToolDefinition } from '../../../shared/host';
import { computeHarnessSessionKey } from '../../context/session-keys';
import { HARNESS_DESCRIPTORS, type HarnessCompactionOwnership } from '../../models/harness-descriptors';
import { modelRoutes } from '../../models/provider-pools';
import { defaultSelection } from '../../models/settings';
import type { Kind } from '../../models/types';
import { OWNER_PRINCIPAL_ID } from '../../remote/acl/types';
import { estimateTokens, type ContextBreakdown, type ContextMessage } from '../context';
import type { Session } from './types';

export function isOwnerPrivateBotSession(session: Pick<Session, 'visibility' | 'ownerPrincipalId'>): boolean {
  return (
    session.visibility !== 'shared' && (!session.ownerPrincipalId || session.ownerPrincipalId === OWNER_PRINCIPAL_ID)
  );
}

/**
 * Returns true when compaction for `(botId, session, selection)` is owned by a native runtime
 * (`claude`/`codex` native CLI, or a warm `pi` handle with an owned fingerprint) so
 * `auto-compaction.ts` will take the `plan.nativeTarget` path rather than consuming a
 * background host-summarized handoff.
 */
export function isNativeOwnedCompactionSession(
  store: Store,
  botId: string,
  session: Pick<Session, 'id' | 'visibility' | 'ownerPrincipalId'>,
  selection?: ModelSelection,
): boolean {
  if (!isOwnerPrivateBotSession(session)) return false;
  const resolved = resolveSessionCompactionOwnership(store, botId, session.id, selection);
  if (resolved.ownership === 'native_cli') return true;
  if (resolved.kind === 'pi' && Boolean(resolved.ownedFingerprint)) return true;
  return false;
}

export interface ResolvedCompactionOwnership {
  kind?: Kind;
  ownership?: HarnessCompactionOwnership;
  harnessSessionKey: string;
  ownedFingerprint?: string;
  ownedCwd?: string;
}

export function resolveSessionCompactionOwnership(
  store: Store,
  botId: string,
  sessionId: string,
  selection?: ModelSelection,
): ResolvedCompactionOwnership {
  const resolveKindByConnectionId = (connectionId: string | undefined): Kind | undefined => {
    if (!connectionId) return undefined;
    const conn = store.get<Item & { kind?: Kind; executionHarness?: 'pi' | 'claude' | 'codex' }>(
      STORE_TABLES.model_connections,
      connectionId,
    );
    if (!conn?.kind) return undefined;
    if (conn.kind === 'pi' && (conn.executionHarness === 'claude' || conn.executionHarness === 'codex')) {
      return conn.executionHarness;
    }
    return conn.kind;
  };
  const canonicalKey = computeHarnessSessionKey(botId, sessionId);
  const canonicalOwned = store.get<Item & { connectionId?: string; fingerprint?: string; cwd?: string }>(
    STORE_TABLES.harness_sessions,
    canonicalKey,
  );
  const legacyOwned = canonicalOwned
    ? undefined
    : store.get<Item & { connectionId?: string; fingerprint?: string; cwd?: string }>(
        STORE_TABLES.harness_sessions,
        sessionId,
      );
  const owned = canonicalOwned ?? legacyOwned;
  const harnessSessionKey = canonicalOwned ? canonicalKey : legacyOwned ? sessionId : canonicalKey;
  let kind = resolveKindByConnectionId(owned?.connectionId);
  const effectiveSelection = selection ?? defaultSelection(store, 'bot');
  if (!kind && effectiveSelection?.kind === 'direct') {
    kind = resolveKindByConnectionId(effectiveSelection.connectionId);
  } else if (!kind && (effectiveSelection?.kind === 'modelRoute' || effectiveSelection?.kind === 'providerRoute')) {
    const route = modelRoutes(store).find((r) => r.id === effectiveSelection.routeId);
    const first = route?.candidates?.find((c) => c.enabled !== false);
    kind = resolveKindByConnectionId(first?.connectionId);
  }
  return {
    kind,
    ownership: kind ? HARNESS_DESCRIPTORS[kind]?.compactionOwnership : undefined,
    harnessSessionKey,
    ownedFingerprint: typeof owned?.fingerprint === 'string' && owned.fingerprint ? owned.fingerprint : undefined,
    ownedCwd: typeof owned?.cwd === 'string' && owned.cwd ? owned.cwd : undefined,
  };
}

export function computePostCompactionBaseTokens(
  breakdown: ContextBreakdown,
  messages: readonly ContextMessage[],
  coveredUntilSeq: number,
): number {
  const fixedTokens =
    breakdown.categories.system +
    breakdown.categories.memory +
    breakdown.categories.skills +
    breakdown.categories.tools;
  const keptTokens = messages
    .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.seq > coveredUntilSeq)
    .reduce((sum, m) => sum + estimateTokens(m.text) + (m.attachments?.length ?? 0) * 180, 0);
  return fixedTokens + keptTokens;
}

export interface LiveWarmPrefixMessage {
  readonly role: 'user' | 'assistant';
  readonly content: string;
  readonly parts?: PromptPart[];
  /** Max DB message seq represented by this wire message (used for exact prefix slicing when keepRecent > 0). */
  readonly maxSeq?: number;
}

export { EXTENDED_CONTEXT_SOFT_CAP, resolveEffectiveAutoCompactWindow } from '../context';

export interface LiveWarmPrefixSnapshot {
  readonly botId?: string;
  readonly compactionId: string;
  readonly connectionId?: string;
  readonly modelId?: string;
  readonly routeId?: string;
  readonly routeVersion?: number;
  readonly routeModelKey?: string;
  readonly promptCacheKey?: string;
  readonly steerMutatedPrefix?: boolean;
  readonly systemSegments: SystemSegments;
  readonly tools?: ToolDefinition[];
  /** Exact post-dispatch non-system messages sent to upstream (including <turn-context>, <referenced-context>, parts), plus the settled assistant turn. */
  readonly messages?: readonly LiveWarmPrefixMessage[];
  readonly capturedAt?: number;
}

export type LiveWarmPrefixLookup =
  | { readonly status: 'hit'; readonly entry: LiveWarmPrefixSnapshot & { readonly capturedAt: number } }
  | { readonly status: 'missing' }
  | { readonly status: 'cold_fallback' };

const MAX_LIVE_WARM_PREFIXES = 64;
const WARM_PREFIX_TTL_MS = 65 * 60_000;

/**
 * Bounded LRU store for captured post-dispatch warm prompt prefixes, enforcing TTL,
 * compaction-segment affinity, route version affinity, and explicit bot invalidation.
 */
export function createLiveWarmPrefixStore(store: Store) {
  const liveWarmPrefixes = new Map<string, LiveWarmPrefixSnapshot & { readonly capturedAt: number }>();
  const invalidatedWarmSessions = new Set<string>();

  function record(sessionId: string, snapshot: LiveWarmPrefixSnapshot): void {
    const now = snapshot.capturedAt ?? Date.now();
    if (invalidatedWarmSessions.has(sessionId) && !snapshot.connectionId && !snapshot.messages?.length) {
      return;
    }
    const existing = liveWarmPrefixes.get(sessionId);
    if (
      !snapshot.messages?.length &&
      existing?.messages?.length &&
      existing.compactionId === snapshot.compactionId &&
      now - existing.capturedAt <= WARM_PREFIX_TTL_MS
    ) {
      return;
    }
    invalidatedWarmSessions.delete(sessionId);
    const normalized: LiveWarmPrefixSnapshot & { readonly capturedAt: number } = {
      ...snapshot,
      capturedAt: now,
    };
    liveWarmPrefixes.delete(sessionId);
    liveWarmPrefixes.set(sessionId, normalized);
    if (liveWarmPrefixes.size > MAX_LIVE_WARM_PREFIXES) {
      const oldest = liveWarmPrefixes.keys().next().value;
      if (oldest !== undefined) liveWarmPrefixes.delete(oldest);
    }
  }

  function lookup(sessionId: string, compactionKey: string, selectionUsed?: ModelSelection): LiveWarmPrefixLookup {
    if (invalidatedWarmSessions.has(sessionId)) {
      return { status: 'cold_fallback' };
    }
    const entry = liveWarmPrefixes.get(sessionId);
    if (!entry) return { status: 'missing' };
    if (Date.now() - entry.capturedAt > WARM_PREFIX_TTL_MS) {
      liveWarmPrefixes.delete(sessionId);
      return { status: 'cold_fallback' };
    }
    if (entry.compactionId !== compactionKey) return { status: 'cold_fallback' };
    if (selectionUsed?.kind === 'direct') {
      if (entry.routeId !== undefined) return { status: 'cold_fallback' };
      if (
        entry.connectionId &&
        (entry.connectionId !== selectionUsed.connectionId ||
          (entry.modelId && entry.modelId !== selectionUsed.modelId))
      ) {
        return { status: 'cold_fallback' };
      }
    } else if (selectionUsed?.kind === 'modelRoute' || selectionUsed?.kind === 'providerRoute') {
      if (entry.routeId !== selectionUsed.routeId) return { status: 'cold_fallback' };
      if (selectionUsed.kind === 'providerRoute' && entry.routeModelKey !== selectionUsed.modelKey) {
        return { status: 'cold_fallback' };
      }
      const route = modelRoutes(store).find((r) => r.id === selectionUsed.routeId);
      if (!route || route.removed || route.enabled === false) return { status: 'cold_fallback' };
      if (entry.routeVersion !== undefined && route.version !== entry.routeVersion) {
        return { status: 'cold_fallback' };
      }
      if (entry.connectionId) {
        const enabledCandidates = (route.candidates ?? []).filter((c) => c.enabled !== false);
        const matchesCandidate = enabledCandidates.some(
          (c) =>
            c.connectionId === entry.connectionId &&
            (selectionUsed.kind !== 'modelRoute' || !c.modelId || !entry.modelId || c.modelId === entry.modelId),
        );
        if (!matchesCandidate) return { status: 'cold_fallback' };
      }
    }
    liveWarmPrefixes.delete(sessionId);
    liveWarmPrefixes.set(sessionId, entry);
    return { status: 'hit', entry };
  }

  function invalidateBot(botId: string): void {
    const botSessionIds = new Set(
      store
        .list<Session>(STORE_TABLES.bot_sessions)
        .filter((s) => s.botId === botId)
        .map((s) => s.id),
    );
    for (const [sessionId, entry] of liveWarmPrefixes) {
      if (entry.botId === botId || botSessionIds.has(sessionId)) {
        liveWarmPrefixes.delete(sessionId);
        botSessionIds.add(sessionId);
      }
    }
    for (const sessionId of botSessionIds) {
      invalidatedWarmSessions.delete(sessionId);
      invalidatedWarmSessions.add(sessionId);
      if (invalidatedWarmSessions.size > MAX_LIVE_WARM_PREFIXES * 4) {
        const oldest = invalidatedWarmSessions.values().next().value;
        if (oldest !== undefined) invalidatedWarmSessions.delete(oldest);
      }
    }
  }

  function invalidateSession(sessionId: string): void {
    liveWarmPrefixes.delete(sessionId);
    invalidatedWarmSessions.delete(sessionId);
    invalidatedWarmSessions.add(sessionId);
    if (invalidatedWarmSessions.size > MAX_LIVE_WARM_PREFIXES * 4) {
      const oldest = invalidatedWarmSessions.values().next().value;
      if (oldest !== undefined) invalidatedWarmSessions.delete(oldest);
    }
  }

  function clearSession(sessionId: string): void {
    liveWarmPrefixes.delete(sessionId);
  }

  function resetSession(sessionId: string): void {
    liveWarmPrefixes.delete(sessionId);
    invalidatedWarmSessions.delete(sessionId);
  }

  return { record, lookup, invalidateBot, invalidateSession, clearSession, resetSession };
}
