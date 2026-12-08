import type { TrackProcess } from '../runtime/process-registry';
import { HostError } from '../../shared/host';
import type { McpServerRecord, McpToolEntry } from './mcp';
import { StdioConnection } from './stdio';

export interface PooledStdioSession {
  serverId: string;
  version: number;
  environmentIdentity: string;
  commandFingerprint: string;
  connection: StdioConnection;
  protocol: string;
  hasToolsCapability: boolean;
  tools: McpToolEntry[];
  directoryVersion: number;
  inFlight: number;
  idleTimer?: NodeJS.Timeout;
  retired?: boolean;
  retireReason?: string;
}

interface PendingStdioBoot {
  version: number;
  environmentIdentity: string;
  commandFingerprint: string;
  promise: Promise<PooledStdioSession>;
  connection?: StdioConnection;
  waiters: number;
  pendingClaims: number;
  orphaned: boolean;
  completed: boolean;
  orphanReason?: string;
  cancelIfOrphaned: () => void;
}

export interface CreateStdioPoolDeps {
  stdioIdleMs: number;
  track?: TrackProcess;
  now?: () => number;
  buildStdioEnv: (server: McpServerRecord, allowDisabled?: boolean) => Promise<NodeJS.ProcessEnv>;
  discover: (
    connection: StdioConnection,
    serverId: string,
  ) => Promise<{ tools: McpToolEntry[]; protocol: string; hasToolsCapability: boolean }>;
  requireCurrent: (server: McpServerRecord, allowDisabled?: boolean) => void;
}

const BASE_BOOT_COOLDOWN_MS = 1_000;
const MAX_BOOT_COOLDOWN_MS = 8_000;

interface BootCooldownState {
  version: number;
  environmentIdentity: string;
  commandFingerprint: string;
  consecutiveFailures: number;
  nextAllowedAt: number;
}

function serverMatchesCooldown(server: McpServerRecord, state: BootCooldownState | undefined): boolean {
  return Boolean(
    state &&
      state.version === server.version &&
      state.environmentIdentity === server.environmentIdentity &&
      state.commandFingerprint === server.commandFingerprint,
  );
}

function serverMatchesSession(server: McpServerRecord, entry: PooledStdioSession | undefined): boolean {
  return Boolean(
    entry &&
      !entry.retired &&
      entry.version === server.version &&
      entry.environmentIdentity === server.environmentIdentity &&
      entry.commandFingerprint === server.commandFingerprint &&
      entry.connection.isAlive &&
      !entry.connection.isUnhealthy,
  );
}

function serverMatchesBoot(server: McpServerRecord, boot: PendingStdioBoot | undefined): boot is PendingStdioBoot {
  return Boolean(
    boot &&
      !boot.orphaned &&
      boot.version === server.version &&
      boot.environmentIdentity === server.environmentIdentity &&
      boot.commandFingerprint === server.commandFingerprint,
  );
}

/**
 * Manages pooled persistent Stdio MCP subprocesses with:
 * - Reference-counted, AbortSignal-cancellable cold-start boots (cancelling one
 *   caller during a slow `npx` boot immediately rejects that caller and only
 *   terminates the subprocess when zero callers remain waiting).
 * - Automatic eviction of idle connections marked unhealthy after consecutive
 *   request timeouts, without terminating active sibling requests in flight.
 */
export function createStdioPool(deps: CreateStdioPoolDeps) {
  const { stdioIdleMs, track, now = Date.now, buildStdioEnv, discover, requireCurrent } = deps;
  const pool = new Map<string, PooledStdioSession>();
  const pending = new Map<string, PendingStdioBoot>();
  const cooldowns = new Map<string, BootCooldownState>();

  function orphanPendingBoot(serverId: string, reason = 'MCP_SERVER_CHANGED'): void {
    const boot = pending.get(serverId);
    if (!boot) return;
    boot.orphaned = true;
    boot.orphanReason = reason;
    boot.connection?.stop(reason);
    pending.delete(serverId);
  }

  function retireOrStop(session: PooledStdioSession, reason = 'MCP_SERVER_CHANGED'): void {
    session.retired = true;
    session.retireReason = reason;
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = undefined;
    }
    if (pool.get(session.serverId) === session) {
      pool.delete(session.serverId);
    }
    if (session.inFlight === 0) {
      session.connection.stop(reason);
    }
  }

  function evict(serverId: string, reason = 'MCP_SERVER_CHANGED'): void {
    orphanPendingBoot(serverId, reason);
    cooldowns.delete(serverId);
    const entry = pool.get(serverId);
    if (!entry) return;
    entry.retired = true;
    entry.retireReason = reason;
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    pool.delete(serverId);
    entry.connection.stop(reason);
  }

  function scheduleIdleEviction(session: PooledStdioSession): void {
    if (session.idleTimer) clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => {
      if (pool.get(session.serverId) === session && session.inFlight === 0) {
        evict(session.serverId, 'MCP_IDLE_TIMEOUT');
      }
    }, stdioIdleMs);
    session.idleTimer.unref?.();
  }

  function claimSession(session: PooledStdioSession): PooledStdioSession {
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = undefined;
    }
    session.inFlight++;
    return session;
  }

  async function waitForBoot(boot: PendingStdioBoot, signal?: AbortSignal): Promise<PooledStdioSession> {
    if (signal?.aborted) {
      boot.waiters = Math.max(0, boot.waiters - 1);
      boot.pendingClaims = Math.max(0, boot.pendingClaims - 1);
      if (boot.waiters === 0) boot.cancelIfOrphaned();
      throw new HostError('RUN_CANCELLED');
    }
    if (!signal) {
      try {
        return await boot.promise;
      } catch (error) {
        boot.pendingClaims = Math.max(0, boot.pendingClaims - 1);
        throw error;
      }
    }
    let onAbort: (() => void) | undefined;
    try {
      return await new Promise<PooledStdioSession>((resolve, reject) => {
        let settled = false;
        onAbort = () => {
          if (settled) return;
          settled = true;
          boot.waiters = Math.max(0, boot.waiters - 1);
          boot.pendingClaims = Math.max(0, boot.pendingClaims - 1);
          if (boot.waiters === 0) boot.cancelIfOrphaned();
          reject(new HostError('RUN_CANCELLED'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        boot.promise.then(
          (session) => {
            if (settled) return;
            settled = true;
            if (onAbort) signal.removeEventListener('abort', onAbort);
            resolve(session);
          },
          (error) => {
            if (settled) return;
            settled = true;
            if (onAbort) signal.removeEventListener('abort', onAbort);
            boot.pendingClaims = Math.max(0, boot.pendingClaims - 1);
            reject(error);
          },
        );
      });
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  async function acquire(server: McpServerRecord, signal?: AbortSignal): Promise<PooledStdioSession> {
    for (let attempt = 0; attempt < 5; attempt++) {
      if (signal?.aborted) throw new HostError('RUN_CANCELLED');

      const existing = pool.get(server.id);
      if (existing && serverMatchesSession(server, existing)) {
        return claimSession(existing);
      }
      if (existing) {
        retireOrStop(existing, existing.connection.isUnhealthy ? 'MCP_UNHEALTHY' : 'MCP_SERVER_CHANGED');
      }

      const inflight = pending.get(server.id);
      if (inflight && !serverMatchesBoot(server, inflight)) {
        orphanPendingBoot(server.id, 'MCP_SERVER_CHANGED');
      } else if (serverMatchesBoot(server, inflight)) {
        inflight.waiters++;
        inflight.pendingClaims++;
        const joined = await waitForBoot(inflight, signal);
        inflight.pendingClaims = Math.max(0, inflight.pendingClaims - 1);
        if (signal?.aborted) {
          if (joined.inFlight === 0 && inflight.pendingClaims === 0) {
            retireOrStop(joined, 'RUN_CANCELLED');
          }
          throw new HostError('RUN_CANCELLED');
        }
        if (serverMatchesSession(server, joined)) {
          return claimSession(joined);
        }
        continue;
      }

      const cooldown = cooldowns.get(server.id);
      if (cooldown) {
        if (!serverMatchesCooldown(server, cooldown)) {
          cooldowns.delete(server.id);
        } else {
          const remainingMs = cooldown.nextAllowedAt - now();
          if (remainingMs > 0) {
            throw new HostError('MCP_DISCONNECTED', {
              serverId: server.id,
              cooldownMs: remainingMs,
              consecutiveFailures: cooldown.consecutiveFailures,
            });
          }
        }
      }

      const boot: PendingStdioBoot = {
        version: server.version,
        environmentIdentity: server.environmentIdentity,
        commandFingerprint: server.commandFingerprint,
        promise: undefined as unknown as Promise<PooledStdioSession>,
        waiters: 1,
        pendingClaims: 1,
        orphaned: false,
        completed: false,
        cancelIfOrphaned: () => {
          if (boot.orphaned || boot.completed) return;
          boot.orphaned = true;
          boot.orphanReason = 'RUN_CANCELLED';
          boot.connection?.stop('RUN_CANCELLED');
          if (pending.get(server.id) === boot) {
            pending.delete(server.id);
          }
        },
      };

      boot.promise = (async () => {
        const env = await buildStdioEnv(server);
        if (boot.orphaned) throw new HostError(boot.orphanReason ?? 'RUN_CANCELLED');
        const connection = new StdioConnection(server.command, server.args, server.cwd, env, undefined, track);
        boot.connection = connection;
        if (boot.orphaned) {
          const reason = boot.orphanReason ?? 'RUN_CANCELLED';
          connection.stop(reason);
          throw new HostError(reason);
        }
        try {
          const discovered = await discover(connection, server.id);
          if (boot.orphaned) {
            const reason = boot.orphanReason ?? 'RUN_CANCELLED';
            connection.stop(reason);
            throw new HostError(reason);
          }
          requireCurrent(server);
          const session: PooledStdioSession = {
            serverId: server.id,
            version: server.version,
            environmentIdentity: server.environmentIdentity,
            commandFingerprint: server.commandFingerprint,
            connection,
            protocol: discovered.protocol,
            hasToolsCapability: discovered.hasToolsCapability,
            tools: discovered.tools,
            directoryVersion: connection.directoryVersion,
            inFlight: 0,
          };
          const previous = pool.get(server.id);
          if (previous && previous !== session) {
            retireOrStop(previous, 'MCP_SERVER_CHANGED');
          }
          boot.completed = true;
          cooldowns.delete(server.id);
          pool.set(server.id, session);
          scheduleIdleEviction(session);
          return session;
        } catch (error) {
          if (!boot.orphaned) {
            const prev = cooldowns.get(server.id);
            const consecutiveFailures = serverMatchesCooldown(server, prev) ? prev!.consecutiveFailures + 1 : 1;
            const delayMs = Math.min(MAX_BOOT_COOLDOWN_MS, BASE_BOOT_COOLDOWN_MS * 2 ** (consecutiveFailures - 1));
            cooldowns.set(server.id, {
              version: server.version,
              environmentIdentity: server.environmentIdentity,
              commandFingerprint: server.commandFingerprint,
              consecutiveFailures,
              nextAllowedAt: now() + delayMs,
            });
          }
          connection.stop(boot.orphaned ? (boot.orphanReason ?? 'RUN_CANCELLED') : undefined);
          throw error;
        } finally {
          if (pending.get(server.id) === boot) {
            pending.delete(server.id);
          }
        }
      })();

      // Prevent unhandled rejections if every waiter aborts before the boot promise fails.
      boot.promise.catch(() => {
        // Errors are surfaced to active waiters or discarded when orphaned.
      });

      pending.set(server.id, boot);
      const session = await waitForBoot(boot, signal);
      boot.pendingClaims = Math.max(0, boot.pendingClaims - 1);
      if (signal?.aborted) {
        if (session.inFlight === 0 && boot.pendingClaims === 0) {
          retireOrStop(session, 'RUN_CANCELLED');
        }
        throw new HostError('RUN_CANCELLED');
      }
      if (serverMatchesSession(server, session)) {
        return claimSession(session);
      }
    }
    throw new HostError('MCP_DISCONNECTED');
  }

  function release(session: PooledStdioSession, forceEvict = false): void {
    session.inFlight = Math.max(0, session.inFlight - 1);
    // Never terminate a pooled subprocess while sibling requests are still in flight.
    if (session.inFlight > 0) {
      return;
    }
    const shouldEvictOnCancel = forceEvict;
    const shouldEvictUnhealthy = session.connection.isUnhealthy && session.connection.pendingCount === 0;
    const detached = pool.get(session.serverId) !== session;
    if (shouldEvictOnCancel || shouldEvictUnhealthy || session.retired || !session.connection.isAlive || detached) {
      if (session.idleTimer) {
        clearTimeout(session.idleTimer);
        session.idleTimer = undefined;
      }
      if (!detached) {
        pool.delete(session.serverId);
      }
      const reason =
        session.retireReason ??
        (shouldEvictOnCancel ? 'RUN_CANCELLED' : shouldEvictUnhealthy ? 'MCP_UNHEALTHY' : 'MCP_DISCONNECTED');
      session.connection.stop(reason);
      return;
    }
    scheduleIdleEviction(session);
  }

  async function withPooled<T>(
    server: McpServerRecord,
    signal: AbortSignal | undefined,
    work: (session: PooledStdioSession) => Promise<T>,
  ): Promise<T> {
    if (signal?.aborted) throw new HostError('RUN_CANCELLED');
    const session = await acquire(server, signal);
    let abortedDuringCall = signal?.aborted === true;
    let rejectOnAbort: ((err: Error) => void) | undefined;
    const abortPromise = signal
      ? new Promise<never>((_resolve, reject) => {
          rejectOnAbort = reject;
        })
      : undefined;
    const onAbort = () => {
      abortedDuringCall = true;
      rejectOnAbort?.(new HostError('RUN_CANCELLED'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      if (signal?.aborted) throw new HostError('RUN_CANCELLED');
      const workPromise = work(session);
      if (!abortPromise) return await workPromise;
      // Suppress late unhandled rejection if the caller cancels while a sibling request keeps the child alive.
      workPromise.catch(() => {
        // Caller already aborted via abortPromise.
      });
      return await Promise.race([workPromise, abortPromise]);
    } finally {
      signal?.removeEventListener('abort', onAbort);
      release(session, abortedDuringCall);
    }
  }

  function closeAll(): void {
    for (const key of new Set([...pending.keys(), ...pool.keys()])) {
      evict(key, 'MCP_SERVER_CHANGED');
    }
    cooldowns.clear();
  }

  return { acquire, release, evict, orphanPendingBoot, withPooled, closeAll };
}
