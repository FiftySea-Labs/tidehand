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
}

interface PendingStdioBoot {
  version: number;
  environmentIdentity: string;
  commandFingerprint: string;
  promise: Promise<PooledStdioSession>;
  connection?: StdioConnection;
  waiters: number;
  orphaned: boolean;
  cancelIfOrphaned: () => void;
}

export interface CreateStdioPoolDeps {
  stdioIdleMs: number;
  track?: TrackProcess;
  buildStdioEnv: (server: McpServerRecord, allowDisabled?: boolean) => Promise<NodeJS.ProcessEnv>;
  discover: (
    connection: StdioConnection,
    serverId: string,
  ) => Promise<{ tools: McpToolEntry[]; protocol: string; hasToolsCapability: boolean }>;
  requireCurrent: (server: McpServerRecord, allowDisabled?: boolean) => void;
}

function serverMatchesSession(server: McpServerRecord, entry: PooledStdioSession | undefined): boolean {
  return Boolean(
    entry &&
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
  const { stdioIdleMs, track, buildStdioEnv, discover, requireCurrent } = deps;
  const pool = new Map<string, PooledStdioSession>();
  const pending = new Map<string, PendingStdioBoot>();

  function evict(serverId: string, reason = 'MCP_SERVER_CHANGED'): void {
    const boot = pending.get(serverId);
    if (boot) {
      boot.orphaned = true;
      boot.connection?.stop(reason);
      pending.delete(serverId);
    }
    const entry = pool.get(serverId);
    if (!entry) return;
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
      if (boot.waiters === 0) boot.cancelIfOrphaned();
      throw new HostError('RUN_CANCELLED');
    }
    if (!signal) {
      return await boot.promise;
    }
    let onAbort: (() => void) | undefined;
    try {
      return await new Promise<PooledStdioSession>((resolve, reject) => {
        let settled = false;
        onAbort = () => {
          if (settled) return;
          settled = true;
          boot.waiters = Math.max(0, boot.waiters - 1);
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
            reject(error);
          },
        );
      });
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  async function acquire(server: McpServerRecord, signal?: AbortSignal): Promise<PooledStdioSession> {
    if (signal?.aborted) throw new HostError('RUN_CANCELLED');

    const existing = pool.get(server.id);
    if (existing && serverMatchesSession(server, existing)) {
      return claimSession(existing);
    }
    if (existing) {
      evict(server.id, existing.connection.isUnhealthy ? 'MCP_UNHEALTHY' : 'MCP_SERVER_CHANGED');
    }

    const inflight = pending.get(server.id);
    if (serverMatchesBoot(server, inflight)) {
      inflight.waiters++;
      const joined = await waitForBoot(inflight, signal);
      if (signal?.aborted) {
        release(claimSession(joined), true);
        throw new HostError('RUN_CANCELLED');
      }
      if (serverMatchesSession(server, joined)) {
        return claimSession(joined);
      }
    }

    const boot: PendingStdioBoot = {
      version: server.version,
      environmentIdentity: server.environmentIdentity,
      commandFingerprint: server.commandFingerprint,
      promise: undefined as unknown as Promise<PooledStdioSession>,
      waiters: 1,
      orphaned: false,
      cancelIfOrphaned: () => {
        if (boot.orphaned) return;
        boot.orphaned = true;
        boot.connection?.stop('RUN_CANCELLED');
        if (pending.get(server.id) === boot) {
          pending.delete(server.id);
        }
      },
    };

    boot.promise = (async () => {
      const env = await buildStdioEnv(server);
      if (boot.orphaned) throw new HostError('RUN_CANCELLED');
      const connection = new StdioConnection(server.command, server.args, server.cwd, env, undefined, track);
      boot.connection = connection;
      if (boot.orphaned) {
        connection.stop('RUN_CANCELLED');
        throw new HostError('RUN_CANCELLED');
      }
      try {
        const discovered = await discover(connection, server.id);
        if (boot.orphaned) {
          connection.stop('RUN_CANCELLED');
          throw new HostError('RUN_CANCELLED');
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
        if (previous) {
          if (previous.idleTimer) clearTimeout(previous.idleTimer);
          pool.delete(server.id);
          previous.connection.stop('MCP_SERVER_CHANGED');
        }
        pool.set(server.id, session);
        scheduleIdleEviction(session);
        return session;
      } catch (error) {
        connection.stop(boot.orphaned ? 'RUN_CANCELLED' : undefined);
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
    if (signal?.aborted) {
      release(claimSession(session), true);
      throw new HostError('RUN_CANCELLED');
    }
    return claimSession(session);
  }

  function release(session: PooledStdioSession, forceEvict = false): void {
    session.inFlight = Math.max(0, session.inFlight - 1);
    const shouldEvictOnCancel = forceEvict && session.inFlight === 0;
    const shouldEvictUnhealthy =
      session.inFlight === 0 && session.connection.isUnhealthy && session.connection.pendingCount === 0;
    if (
      shouldEvictOnCancel ||
      shouldEvictUnhealthy ||
      !session.connection.isAlive ||
      pool.get(session.serverId) !== session
    ) {
      if (pool.get(session.serverId) === session) {
        const reason = shouldEvictOnCancel
          ? 'RUN_CANCELLED'
          : shouldEvictUnhealthy
            ? 'MCP_UNHEALTHY'
            : 'MCP_DISCONNECTED';
        evict(session.serverId, reason);
      } else {
        session.connection.stop();
      }
      return;
    }
    if (session.inFlight === 0) {
      scheduleIdleEviction(session);
    }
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
      if (session.inFlight <= 1) {
        evict(server.id, 'RUN_CANCELLED');
      }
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
  }

  return { acquire, release, evict, withPooled, closeAll };
}
