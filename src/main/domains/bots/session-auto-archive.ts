import type { Item, Run, Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { OWNER_PRINCIPAL_ID } from '../../remote/acl/types';
import { queryActiveRuns } from '../../storage/indexed-queries';
import { terminal } from '../common';
import type { Session } from './types';

export const IDLE_SESSION_ARCHIVE_AFTER_MS = 14 * 24 * 60 * 60 * 1000;
export const BOT_ACTIVE_SESSION_SOFT_CAP = 50;
export const IDLE_SESSION_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
export const MAX_OWNER_FOCUS_SLOTS = 64;
export const MAX_NON_OWNER_FOCUS_SLOTS_PER_PRINCIPAL = 4;
export const MAX_NON_OWNER_FOCUS_PRINCIPALS = 64;

function normalizeOwnerPrincipalId(principalId?: string): string {
  return typeof principalId === 'string' && principalId.trim() ? principalId.trim() : OWNER_PRINCIPAL_ID;
}

function normalizeProjectScope(projectId?: string): string | null {
  return typeof projectId === 'string' && projectId.trim() ? projectId.trim() : null;
}

function softCapSliceKey(botId: string, ownerPrincipalId?: string, projectId?: string | null): string {
  return `${botId}\u0000${normalizeOwnerPrincipalId(ownerPrincipalId)}\u0000${projectId ? projectId.trim() : ''}`;
}

export interface AutoArchiveSweepResult {
  readonly archivedIds: string[];
  readonly idleArchivedIds: string[];
  readonly softCapArchivedIds: string[];
}

export interface AutoArchiveOptions {
  now?: number;
  idleAfterMs?: number;
  softCap?: number;
  focusedSessionIds?: ReadonlySet<string>;
  excludeSessionIds?: ReadonlySet<string>;
  onArchived?: (session: Session, reason: 'idle_14d' | 'soft_cap_50') => void;
  /** Bypass the global behavior setting check (for explicit tests/maintenance). */
  ignoreSetting?: boolean;
}

/**
 * Reads the persisted `idleSessionAutoArchive` behavior setting.
 * Defaults to `true` (opt-out) so long-running BOTs automatically archive stale sessions.
 */
export function isIdleSessionAutoArchiveEnabled(store: Store): boolean {
  const settings = store.get<Item & { behavior?: { idleSessionAutoArchive?: unknown } }>(
    STORE_TABLES.settings,
    'desktop',
  );
  return settings?.behavior?.idleSessionAutoArchive !== false;
}

/**
 * Returns the latest user/assistant/restore activity timestamp for a session.
 */
export function sessionLastActivityAt(
  session: Pick<Session, 'createdAt' | 'updatedAt' | 'lastAssistantMessageAt'>,
): number {
  return Math.max(session.updatedAt ?? 0, session.lastAssistantMessageAt ?? 0, session.createdAt ?? 0);
}

/**
 * Builds the complete set of session IDs strictly protected from automatic archiving:
 * - Currently focused/active sessions in any connected client
 * - Explicitly excluded sessions (e.g. fork source, newly created, or restored session)
 * - Sessions with any non-terminal run (running, waiting, queued — including paused queued items)
 * - Source sessions waiting on an active background child task (`origin.sourceSessionId`)
 * - Sessions with any pending attention item (approval, ask_user, browser takeover, secret handoff)
 * - Sessions with an active follow-up (`pending`, `queued`, `awaiting`)
 * - Active fork sources that still have at least one non-archived child branch
 * - Sessions bound to an enabled recurring schedule
 */
export function collectProtectedSessionIds(
  store: Store,
  allSessions: readonly Session[],
  options?: Pick<AutoArchiveOptions, 'focusedSessionIds' | 'excludeSessionIds'>,
): Set<string> {
  const protectedIds = new Set<string>();
  if (options?.focusedSessionIds) {
    for (const sid of options.focusedSessionIds) {
      if (sid) protectedIds.add(sid);
    }
  }
  if (options?.excludeSessionIds) {
    for (const sid of options.excludeSessionIds) {
      if (sid) protectedIds.add(sid);
    }
  }

  // Active fork sources: protect any session referenced by a live (non-archived) child fork.
  for (const session of allSessions) {
    if (!session.archived && session.forkedFromSessionId) {
      protectedIds.add(session.forkedFromSessionId);
    }
  }

  // Active / queued runs (including userPaused and restorePaused queued turns) + sourceSessionId links.
  const activeRuns = queryActiveRuns(store);
  const runToSession = new Map<string, string>();
  for (const run of activeRuns) {
    if (terminal.has(run.status)) continue;
    const targetSid = run.request.target.sessionId;
    if (typeof targetSid === 'string' && targetSid) {
      protectedIds.add(targetSid);
      runToSession.set(run.id, targetSid);
    }
    const sourceSid = run.request.origin?.sourceSessionId;
    if (typeof sourceSid === 'string' && sourceSid) {
      protectedIds.add(sourceSid);
    }
  }

  // Pending attentions (approvals, ask_user, browser takeover, waits).
  const attentions = store.list<Item & { runId?: string; status?: string; details?: { sessionId?: string } }>(
    STORE_TABLES.attention_requests,
  );
  let allRunsById: Map<string, Run> | undefined;
  for (const item of attentions) {
    if (item.status !== 'pending' && item.status !== 'waiting') continue;
    if (typeof item.details?.sessionId === 'string' && item.details.sessionId) {
      protectedIds.add(item.details.sessionId);
    }
    if (typeof item.runId === 'string' && item.runId) {
      const mapped = runToSession.get(item.runId);
      if (mapped) {
        protectedIds.add(mapped);
      } else {
        if (!allRunsById) {
          allRunsById = new Map(store.list<Run>(STORE_TABLES.runs).map((r) => [r.id, r]));
        }
        const linkedRun = allRunsById.get(item.runId);
        const linkedSid = linkedRun?.request.target.sessionId;
        if (typeof linkedSid === 'string' && linkedSid) protectedIds.add(linkedSid);
      }
    }
  }

  // Active follow-ups / waits.
  const activeFollowUpStates = new Set(['pending', 'queued', 'awaiting']);
  const followUps = store.list<Item & { sessionId?: string; status?: string }>(STORE_TABLES.follow_ups);
  for (const row of followUps) {
    if (row.status && activeFollowUpStates.has(row.status) && typeof row.sessionId === 'string' && row.sessionId) {
      protectedIds.add(row.sessionId);
    }
  }

  // Enabled recurring schedules targeting a specific session.
  const schedules = store.list<Item & { sessionId?: string; enabled?: boolean; deleted?: boolean }>(
    STORE_TABLES.schedules,
  );
  for (const sched of schedules) {
    if (sched.enabled === true && sched.deleted !== true && typeof sched.sessionId === 'string' && sched.sessionId) {
      protectedIds.add(sched.sessionId);
    }
  }

  return protectedIds;
}

function isEligibleForAutoArchive(session: Session, protectedIds: ReadonlySet<string>): boolean {
  if (session.archived) return false;
  if (session.pinned === true) return false;
  if (session.purpose !== 'chat') return false;
  if (protectedIds.has(session.id)) return false;
  return true;
}

function archiveSessionRecord(
  store: Store,
  session: Session,
  now: number,
  reason: 'idle_14d' | 'soft_cap_50',
): Session {
  return store.put<Session>(STORE_TABLES.bot_sessions, {
    ...session,
    archived: true,
    autoArchivedAt: now,
    autoArchiveReason: reason,
    version: session.version + 1,
  });
}

function sortOldestFirst(a: Session, b: Session): number {
  return sessionLastActivityAt(a) - sessionLastActivityAt(b) || a.createdAt - b.createdAt || a.id.localeCompare(b.id);
}

/**
 * Enforces the 50 active chat conversations soft cap strictly within a single
 * `(botId, ownerPrincipalId, projectId ?? null)` slice.
 * A non-owner action may only enforce the soft cap within that principal's own slice,
 * never touching Owner's or another principal's sessions, and project chats never
 * evict non-project chats (or vice versa).
 * Archives only oldest settled unprotected conversations; never blocks creation when all are protected.
 */
export function enforceSoftCapForBot(
  store: Store,
  botId: string,
  options?: AutoArchiveOptions & { projectId?: string; ownerPrincipalId?: string; reserveSlots?: number },
): Session[] {
  if (!options?.ignoreSetting && !isIdleSessionAutoArchiveEnabled(store)) return [];
  const now = options?.now ?? Date.now();
  const softCap = Math.max(1, Math.trunc(options?.softCap ?? BOT_ACTIVE_SESSION_SOFT_CAP));
  const reserveSlots = Math.max(0, Math.trunc(options?.reserveSlots ?? 0));
  const targetMax = Math.max(0, softCap - reserveSlots);

  const targetOwner = normalizeOwnerPrincipalId(options?.ownerPrincipalId);
  const targetProject = normalizeProjectScope(options?.projectId);

  const allSessions = store.list<Session>(STORE_TABLES.bot_sessions);
  const activeSliceChats = allSessions.filter(
    (s) =>
      s.botId === botId &&
      !s.archived &&
      s.purpose === 'chat' &&
      normalizeOwnerPrincipalId(s.ownerPrincipalId) === targetOwner &&
      normalizeProjectScope(s.projectId) === targetProject,
  );

  const needSlice = Math.max(0, activeSliceChats.length - targetMax);
  if (needSlice === 0) return [];

  const protectedIds = collectProtectedSessionIds(store, allSessions, options);
  const archivedNow: Session[] = [];
  const archivedSet = new Set<string>();

  const candidates = activeSliceChats
    .filter((s) => !archivedSet.has(s.id) && isEligibleForAutoArchive(s, protectedIds))
    .sort(sortOldestFirst);
  let remaining = needSlice;
  for (const candidate of candidates) {
    if (remaining <= 0) break;
    const updated = archiveSessionRecord(store, candidate, now, 'soft_cap_50');
    archivedSet.add(updated.id);
    archivedNow.push(updated);
    options?.onArchived?.(updated, 'soft_cap_50');
    remaining -= 1;
  }

  return archivedNow;
}

/**
 * Runs a full host-wide sweep:
 * 1. Archives unprotected active chat sessions idle longer than `idleAfterMs` (default 14 days).
 * 2. Enforces the 50 active chat sessions soft cap partitioned strictly by `(botId, ownerPrincipalId, projectId ?? null)`.
 */
export function sweepIdleSessions(store: Store, options?: AutoArchiveOptions): AutoArchiveSweepResult {
  if (!options?.ignoreSetting && !isIdleSessionAutoArchiveEnabled(store)) {
    return { archivedIds: [], idleArchivedIds: [], softCapArchivedIds: [] };
  }
  const now = options?.now ?? Date.now();
  const idleAfterMs = Math.max(1, Math.trunc(options?.idleAfterMs ?? IDLE_SESSION_ARCHIVE_AFTER_MS));
  const softCap = Math.max(1, Math.trunc(options?.softCap ?? BOT_ACTIVE_SESSION_SOFT_CAP));

  const idleArchivedIds: string[] = [];
  const softCapArchivedIds: string[] = [];
  const archivedSet = new Set<string>();

  const allSessions = store.list<Session>(STORE_TABLES.bot_sessions);
  const protectedIds = collectProtectedSessionIds(store, allSessions, options);

  // Pass 1: 14-day idle sweep.
  for (const session of allSessions) {
    if (!isEligibleForAutoArchive(session, protectedIds)) continue;
    const idleMs = now - sessionLastActivityAt(session);
    if (idleMs > idleAfterMs) {
      const updated = archiveSessionRecord(store, session, now, 'idle_14d');
      archivedSet.add(updated.id);
      idleArchivedIds.push(updated.id);
      options?.onArchived?.(updated, 'idle_14d');
    }
  }

  // Pass 2: 50 active conversations soft cap partitioned strictly by (botId, ownerPrincipalId, projectId ?? null).
  const remainingActive = allSessions.filter((s) => !s.archived && !archivedSet.has(s.id) && s.purpose === 'chat');
  const bySlice = new Map<string, Session[]>();
  for (const session of remainingActive) {
    const key = softCapSliceKey(session.botId, session.ownerPrincipalId, normalizeProjectScope(session.projectId));
    const list = bySlice.get(key) ?? [];
    list.push(session);
    bySlice.set(key, list);
  }

  const trimScope = (pool: Session[]) => {
    const livePool = pool.filter((s) => !archivedSet.has(s.id));
    if (livePool.length <= softCap) return;
    let excess = livePool.length - softCap;
    const candidates = livePool.filter((s) => isEligibleForAutoArchive(s, protectedIds)).sort(sortOldestFirst);
    for (const candidate of candidates) {
      if (excess <= 0) break;
      const updated = archiveSessionRecord(store, candidate, now, 'soft_cap_50');
      archivedSet.add(updated.id);
      softCapArchivedIds.push(updated.id);
      options?.onArchived?.(updated, 'soft_cap_50');
      excess -= 1;
    }
  };

  for (const slicePool of bySlice.values()) trimScope(slicePool);

  return {
    archivedIds: [...idleArchivedIds, ...softCapArchivedIds],
    idleArchivedIds,
    softCapArchivedIds,
  };
}

export interface IdleSessionAutoArchiver {
  setFocused(clientId: string, sessionId: string | null | undefined): void;
  handleSetFocusedInput(input: Record<string, unknown>): { ok: boolean; sessionId: string | null };
  focusedSessionIds(): Set<string>;
  enforceSoftCap(
    botId: string,
    opts?: {
      projectId?: string;
      ownerPrincipalId?: string;
      excludeSessionIds?: ReadonlySet<string>;
      reserveSlots?: number;
    },
  ): Session[];
  sweepNow(): AutoArchiveSweepResult;
  start(): void;
  stop(): void;
}

export function createIdleSessionAutoArchiver(deps: {
  store: Store;
  now?: () => number;
  intervalMs?: number;
  onArchived?: (session: Session, reason: 'idle_14d' | 'soft_cap_50') => void;
}): IdleSessionAutoArchiver {
  const nowFn = deps.now ?? Date.now;
  const intervalMs = deps.intervalMs ?? IDLE_SESSION_SWEEP_INTERVAL_MS;
  // Separate owner slots from per-principal non-owner slots so non-owners can NEVER overwrite,
  // clear, or evict any owner focus slot, and each non-owner principal is capped to <= 4 slots.
  const ownerFocusedBySlot = new Map<string, string>();
  const nonOwnerFocusedByPrincipal = new Map<string, Map<string, string>>();
  let timer: ReturnType<typeof setInterval> | undefined;

  function focusedSessionIds(): Set<string> {
    const ids = new Set<string>(ownerFocusedBySlot.values());
    for (const slots of nonOwnerFocusedByPrincipal.values()) {
      for (const sid of slots.values()) ids.add(sid);
    }
    return ids;
  }

  function setOwnerFocused(slotKey: string, sessionId: string | null | undefined): void {
    const key = slotKey.trim() || 'owner:desktop';
    if (!sessionId || !sessionId.trim()) {
      ownerFocusedBySlot.delete(key);
      return;
    }
    ownerFocusedBySlot.delete(key);
    ownerFocusedBySlot.set(key, sessionId.trim());
    if (ownerFocusedBySlot.size > MAX_OWNER_FOCUS_SLOTS) {
      const oldest = ownerFocusedBySlot.keys().next().value;
      if (oldest !== undefined) ownerFocusedBySlot.delete(oldest);
    }
  }

  function setNonOwnerFocused(principalId: string, slotKey: string, sessionId: string | null | undefined): void {
    const pKey = principalId.trim();
    if (!pKey || pKey === OWNER_PRINCIPAL_ID) return;
    let slots = nonOwnerFocusedByPrincipal.get(pKey);
    if (!sessionId || !sessionId.trim()) {
      if (!slots) return;
      slots.delete(slotKey);
      if (slots.size === 0) nonOwnerFocusedByPrincipal.delete(pKey);
      return;
    }
    if (!slots) {
      slots = new Map<string, string>();
    } else {
      nonOwnerFocusedByPrincipal.delete(pKey);
    }
    slots.delete(slotKey);
    slots.set(slotKey, sessionId.trim());
    while (slots.size > MAX_NON_OWNER_FOCUS_SLOTS_PER_PRINCIPAL) {
      const oldestSlot = slots.keys().next().value;
      if (oldestSlot === undefined) break;
      slots.delete(oldestSlot);
    }
    nonOwnerFocusedByPrincipal.set(pKey, slots);
    while (nonOwnerFocusedByPrincipal.size > MAX_NON_OWNER_FOCUS_PRINCIPALS) {
      const oldestPrincipal = nonOwnerFocusedByPrincipal.keys().next().value;
      if (oldestPrincipal === undefined) break;
      nonOwnerFocusedByPrincipal.delete(oldestPrincipal);
    }
  }

  function setFocused(clientId: string, sessionId: string | null | undefined): void {
    setOwnerFocused(`owner:${clientId.trim() || 'default'}`, sessionId);
  }

  function enforceSoftCap(
    botId: string,
    opts?: {
      projectId?: string;
      ownerPrincipalId?: string;
      excludeSessionIds?: ReadonlySet<string>;
      reserveSlots?: number;
    },
  ): Session[] {
    return enforceSoftCapForBot(deps.store, botId, {
      now: nowFn(),
      focusedSessionIds: focusedSessionIds(),
      excludeSessionIds: opts?.excludeSessionIds,
      projectId: opts?.projectId,
      ownerPrincipalId: opts?.ownerPrincipalId,
      reserveSlots: opts?.reserveSlots,
      onArchived: deps.onArchived,
    });
  }

  function sweepNow(): AutoArchiveSweepResult {
    return sweepIdleSessions(deps.store, {
      now: nowFn(),
      focusedSessionIds: focusedSessionIds(),
      onArchived: deps.onArchived,
    });
  }

  function start(): void {
    if (timer) return;
    try {
      sweepNow();
    } catch {
      // Non-fatal startup sweep; retry on next hourly tick.
    }
    timer = setInterval(() => {
      try {
        sweepNow();
      } catch {
        // Non-fatal background sweep.
      }
    }, intervalMs);
    timer.unref?.();
  }

  function stop(): void {
    if (!timer) return;
    clearInterval(timer);
    timer = undefined;
  }

  function handleSetFocusedInput(input: Record<string, unknown>): { ok: boolean; sessionId: string | null } {
    const origin =
      input.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
        ? (input.origin as Record<string, unknown>)
        : undefined;
    const rawSessionId =
      typeof input.sessionId === 'string' && input.sessionId.trim() ? input.sessionId.trim().slice(0, 200) : null;
    const principalId =
      typeof origin?.principalId === 'string' && origin.principalId.trim()
        ? origin.principalId.trim().slice(0, 120)
        : OWNER_PRINCIPAL_ID;
    const deviceId =
      typeof origin?.deviceId === 'string' && origin.deviceId.trim() ? origin.deviceId.trim().slice(0, 100) : undefined;

    if (principalId === OWNER_PRINCIPAL_ID) {
      // Authoritative owner namespace: prefer server-verified origin.deviceId, falling back to
      // local desktop clientId only when caller is Owner.
      const ownerSubKey = deviceId
        ? `device:${deviceId}`
        : typeof input.clientId === 'string' && input.clientId.trim()
          ? `client:${input.clientId.trim().slice(0, 100)}`
          : 'desktop';
      setOwnerFocused(`owner:${ownerSubKey}`, rawSessionId);
      return { ok: true, sessionId: rawSessionId };
    }

    // Non-owner scoped principal: NEVER trust client-supplied clientId to escape principal scope.
    // Always derive authoritative namespace server-side from RPC origin.
    const slotKey = `${principalId}:${deviceId ?? 'default'}`;
    setNonOwnerFocused(principalId, slotKey, rawSessionId);
    return { ok: true, sessionId: rawSessionId };
  }

  return { setFocused, handleSetFocusedInput, focusedSessionIds, enforceSoftCap, sweepNow, start, stop };
}
