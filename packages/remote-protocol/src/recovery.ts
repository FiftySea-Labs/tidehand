import {
  RELAY_CLOSE_CONGESTED,
  RELAY_CLOSE_DEVICE_REMOVED,
  RELAY_CLOSE_TOO_MANY_CONNECTIONS,
  RELAY_CLOSE_VERSION_MISMATCH,
  type TransportMode,
} from './transport';

export const APP_BACKGROUND_FAST_PROBE_MS = 25_000;
export const APP_BACKGROUND_KEEP_MS = 120_000;
export const FOREGROUND_PROBE_TIMEOUT_MS = 2_000;
export const FOREGROUND_SOFT_PROBE_TIMEOUT_MS = 1_500;
export const FOREGROUND_LONG_PROBE_TIMEOUT_MS = 1_000;
export const MAX_BACKOFF_MS = 30_000;
export const DEFAULT_STABLE_ONLINE_RESET_MS = 10_000;
export const CONGESTED_MIN_BACKOFF_MS = 5_000;
export const HOST_OFFLINE_BASE_BACKOFF_MS = 5_000;
export const HOST_OFFLINE_MAX_BACKOFF_MS = 5 * 60_000;
export const MAX_RETRY_AFTER_MS = 10 * 60 * 1000;
export const SLOW_NETWORK_FLOOR_TTL_MS = 120_000;

export interface AdaptiveRelayTimeouts {
  relayConnectTimeoutMs: number;
  handshakeTimeoutMs: number;
  overallTimeoutMs: number;
}

/**
 * Computes tiered Relay connection deadlines based on the 0-indexed retry count.
 * - Initial/foreground/network-change connect (`retryIndex === 0`) fails fast at 8s WS / 18s overall;
 * - Subsequent retries relax to 12s / 26s and 16s / 34s so high-latency or congested links can complete
 *   WS upgrade + E2EE handshake + `session.hello` without premature overall deadline aborts.
 */
export function computeAdaptiveRelayTimeouts(retryIndex: number): AdaptiveRelayTimeouts {
  const normalized = Number.isFinite(retryIndex) ? Math.max(0, Math.floor(retryIndex)) : 0;
  if (normalized === 0) {
    return {
      relayConnectTimeoutMs: 8_000,
      handshakeTimeoutMs: 8_000,
      overallTimeoutMs: 18_000,
    };
  }
  if (normalized === 1) {
    return {
      relayConnectTimeoutMs: 12_000,
      handshakeTimeoutMs: 10_000,
      overallTimeoutMs: 26_000,
    };
  }
  return {
    relayConnectTimeoutMs: 16_000,
    handshakeTimeoutMs: 12_000,
    overallTimeoutMs: 34_000,
  };
}

/**
 * Computes exponential backoff with +/-20% jitter to prevent thundering-herd
 * reconnect storms across desktop and mobile fleets after a relay restart.
 */
export function computeJitteredBackoffMs(
  baseMs: number,
  attempt: number,
  maxMs = MAX_BACKOFF_MS,
  random: () => number = Math.random,
): number {
  const safeBase = Math.max(50, baseMs);
  const exp = Math.min(maxMs, safeBase * 2 ** Math.max(0, Math.min(attempt, 10)));
  const jitterFactor = 0.8 + Math.min(1, Math.max(0, random())) * 0.4;
  return Math.max(50, Math.round(exp * jitterFactor));
}

export type MobileAppState = 'active' | 'inactive' | 'background';
export type MobileNetworkKind = 'wifi' | 'cellular' | 'none';

export type ConnectionState =
  | { kind: 'unpaired' }
  | { kind: 'connecting'; attempt: number }
  | { kind: 'online'; route: TransportMode; connectedAt: number }
  | { kind: 'reconnecting'; attempt: number; nextRetryAt: number; reason?: string }
  | { kind: 'host_offline'; reason: 'offline' | 'sleeping' | 'remote_disabled' }
  | { kind: 'network_offline' }
  | {
      kind: 'protocol_incompatible';
      hostVersion?: string;
      minClientVersion?: string;
      direction?: 'upgrade_mobile' | 'upgrade_desktop';
      requiredVersion?: string;
    }
  | { kind: 'revoked' };

export interface RecoveryConnectContext {
  /** 1-indexed attempt number for this connection cycle (matches `connecting.attempt`). */
  attempt: number;
  /** 0-indexed retry count (`0` on initial/foreground/network-moved connect, `1+` on retries). */
  retryIndex: number;
}

export interface RecoveryHooks {
  connect(
    reason: 'initial' | 'retry' | 'foreground' | 'network_moved',
    signal?: AbortSignal,
    context?: RecoveryConnectContext,
  ): Promise<{ route: TransportMode }>;
  disconnect(reason: string): void;
  probeAlive?(timeoutMs: number): Promise<boolean>;
  onStateChange?(state: ConnectionState): void;
  onRevoked?(): void | Promise<void>;
  /** Minimum continuous online duration before resetting reconnect backoff attempts (default 10s). */
  stableResetMs?: number;
  now?: () => number;
  monotonicNow?: () => number;
  random?: () => number;
}

/**
 * Mobile connection recovery state machine (M15).
 *
 * Implements:
 * - iOS `inactive` no-op, `background` pause, `<25s` foreground ping probe vs
 *   `>=25s` immediate rebuild;
 * - Immediate `networkMoved` rebuild on Wi-Fi <-> Cellular interface transitions;
 * - Jittered exponential backoff (1s..30s) + dual wall/monotonic clock Retry-After;
 * - Permanent stop and cache wipe trigger on 4410 (`revoked`) or version mismatch.
 */
export class ConnectionRecoveryController {
  private state: ConnectionState = { kind: 'unpaired' };
  private appState: MobileAppState = 'active';
  private network: MobileNetworkKind = 'wifi';
  private backgroundedAt: number | null = null;
  private backgroundDisconnectPending = false;
  private attempt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private retryAfterWallDeadline = 0;
  private retryAfterMonoDeadline = 0;
  private connecting = false;
  private connectAbort: AbortController | undefined;
  private connectEpoch = 0;
  private localDisconnectDepth = 0;
  private stopped = true;
  private inHostOfflineStandby = false;
  private readonly activeProbes = new Set<number>();
  private nextProbeId = 0;
  private lastActiveNetwork: 'wifi' | 'cellular' = 'wifi';
  private onlineSinceMono: number | null = null;
  private slowNetworkFloor = 0;
  private slowNetworkFloorExpiresMono = 0;

  private readonly now: () => number;
  private readonly mono: () => number;
  private readonly random: () => number;
  private readonly stableResetMs: number;

  constructor(private readonly hooks: RecoveryHooks) {
    this.now = hooks.now ?? Date.now;
    this.mono = hooks.monotonicNow ?? (() => performance.now());
    this.random = hooks.random ?? Math.random;
    this.stableResetMs = Math.max(0, hooks.stableResetMs ?? DEFAULT_STABLE_ONLINE_RESET_MS);
  }

  get currentState(): ConnectionState {
    return this.state;
  }

  private setState(next: ConnectionState): void {
    this.state = next;
    this.hooks.onStateChange?.(next);
  }

  private clearRetryTimer(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
  }

  /** Records a server Retry-After deadline bounded by both wall and monotonic clocks. */
  applyRetryAfter(delayMs: number): void {
    const clamped = Math.min(Math.max(delayMs, 0), MAX_RETRY_AFTER_MS);
    this.retryAfterWallDeadline = Math.max(this.retryAfterWallDeadline, this.now() + clamped);
    this.retryAfterMonoDeadline = Math.max(this.retryAfterMonoDeadline, this.mono() + clamped);
  }

  private remainingRetryAfterMs(): number {
    const wallRem = this.retryAfterWallDeadline - this.now();
    const monoRem = this.retryAfterMonoDeadline - this.mono();
    // Dual-clock minimum prevents system clock rollback from stalling reconnection.
    const effective = Math.min(wallRem, monoRem);
    return effective > 0 ? effective : 0;
  }

  private abortInFlightConnect(): void {
    this.connectEpoch++;
    if (this.connectAbort) {
      const active = this.connectAbort;
      this.connectAbort = undefined;
      if (!active.signal.aborted) {
        active.abort();
      }
    }
    this.connecting = false;
  }

  private disconnectTransport(reason: string): void {
    this.localDisconnectDepth++;
    try {
      this.hooks.disconnect(reason);
    } finally {
      this.localDisconnectDepth--;
    }
  }

  start(): void {
    this.stopped = false;
    this.inHostOfflineStandby = false;
    this.activeProbes.clear();
    this.onlineSinceMono = null;
    this.attempt = 0;
    this.clearRetryTimer();
    if (this.network === 'none') {
      this.setState({ kind: 'network_offline' });
      return;
    }
    this.lastActiveNetwork = this.network;
    void this.runConnect('initial');
  }

  private activeSlowNetworkFloor(): number {
    if (this.slowNetworkFloor <= 0) return 0;
    if (this.mono() >= this.slowNetworkFloorExpiresMono) {
      this.slowNetworkFloor = 0;
      this.slowNetworkFloorExpiresMono = 0;
      return 0;
    }
    return this.slowNetworkFloor;
  }

  private clearSlowNetworkFloor(): void {
    this.slowNetworkFloor = 0;
    this.slowNetworkFloorExpiresMono = 0;
  }

  private clearSlowNetworkFloorIfStable(): void {
    if (this.onlineSinceMono !== null && this.mono() - this.onlineSinceMono >= this.stableResetMs) {
      this.clearSlowNetworkFloor();
    }
  }

  private recordSlowNetworkFailure(code: string | undefined, usedRetryIndex: number): void {
    if (
      code !== 'RELAY_CONNECT_TIMEOUT' &&
      code !== 'CONNECT_TIMEOUT' &&
      code !== 'HANDSHAKE_TIMEOUT' &&
      code !== 'RELAY_CONNECT_ERROR'
    ) {
      return;
    }
    this.slowNetworkFloor = Math.min(2, Math.max(this.activeSlowNetworkFloor(), usedRetryIndex + 1));
    this.slowNetworkFloorExpiresMono = this.mono() + SLOW_NETWORK_FLOOR_TTL_MS;
  }

  stop(nextState: ConnectionState = { kind: 'unpaired' }): void {
    this.stopped = true;
    this.inHostOfflineStandby = false;
    this.activeProbes.clear();
    this.onlineSinceMono = null;
    this.clearSlowNetworkFloor();
    this.backgroundedAt = null;
    this.backgroundDisconnectPending = false;
    this.clearRetryTimer();
    this.abortInFlightConnect();
    this.disconnectTransport('stopped');
    this.setState(nextState);
  }

  /**
   * Aborts an in-flight connection attempt immediately (e.g. when the user escapes
   * back to local mode) and transitions out of `connecting` into backoff/offline without
   * blocking the UI or holding onto stale sockets.
   */
  cancelInFlightConnect(reason = 'connect_cancelled'): void {
    if (!this.connecting && !this.connectAbort) return;
    this.abortInFlightConnect();
    this.clearRetryTimer();
    this.disconnectTransport(reason);
    if (!this.stopped && !this.isTerminalState() && this.state.kind === 'connecting') {
      this.scheduleRetry(reason);
    }
  }

  /**
   * Called by a hibernated relay standby socket when the target host reconnects
   * and broadcasts `presence { online: true }`, triggering an immediate reconnect.
   */
  notifyHostOnline(): void {
    if (this.stopped || this.isTerminalState() || this.appState === 'background' || this.network === 'none') {
      return;
    }
    this.inHostOfflineStandby = false;
    this.onlineSinceMono = null;
    this.clearRetryTimer();
    this.attempt = 0;
    void this.runConnect('retry');
  }

  /** Handles AppState transitions (`active` / `inactive` / `background`). */
  async onAppStateChange(next: MobileAppState): Promise<void> {
    // iOS `inactive` (notification shade, Face ID / App Lock, app switcher preview, iPad Split View)
    // is a transient state: return before overwriting `this.appState` so `background -> inactive -> active`
    // still triggers foreground recovery while `active -> inactive -> active` leaves healthy links alone.
    if (next === 'inactive') return;

    const prev = this.appState;
    this.appState = next;
    if (this.stopped || this.isTerminalState()) return;

    if (next === 'background') {
      if (this.backgroundedAt === null) {
        this.backgroundedAt = this.mono();
      }
      this.clearRetryTimer();
      if (this.inHostOfflineStandby) {
        this.inHostOfflineStandby = false;
        this.backgroundDisconnectPending = true;
        this.disconnectTransport('background_standby');
      }
      return;
    }

    if (next === 'active' && prev === 'background') {
      const awayMs = this.backgroundedAt !== null ? this.mono() - this.backgroundedAt : Infinity;
      this.backgroundedAt = null;
      const hadBgDrop = this.backgroundDisconnectPending;
      this.backgroundDisconnectPending = false;

      if (this.network === 'none') {
        this.inHostOfflineStandby = false;
        this.onlineSinceMono = null;
        this.abortInFlightConnect();
        this.disconnectTransport('network_offline');
        this.setState({ kind: 'network_offline' });
        return;
      }

      if (!hadBgDrop && this.state.kind === 'online') {
        if (this.hooks.probeAlive) {
          const probeEpoch = this.connectEpoch;
          const probeTimeoutMs =
            awayMs < APP_BACKGROUND_FAST_PROBE_MS
              ? FOREGROUND_PROBE_TIMEOUT_MS
              : awayMs < APP_BACKGROUND_KEEP_MS
                ? FOREGROUND_SOFT_PROBE_TIMEOUT_MS
                : FOREGROUND_LONG_PROBE_TIMEOUT_MS;
          const { alive, droppedDuringProbe } = await this.runLivenessProbe(probeTimeoutMs);
          if ((alive && !droppedDuringProbe) || !this.shouldRebuildAfterFailedProbe(probeEpoch)) return;
        } else if (awayMs < APP_BACKGROUND_KEEP_MS) {
          return;
        }
      }

      // Dropped in background or failed liveness probe (or >= 120s without probeAlive): rebuild immediately.
      this.clearSlowNetworkFloorIfStable();
      this.inHostOfflineStandby = false;
      this.onlineSinceMono = null;
      this.abortInFlightConnect();
      this.disconnectTransport('foreground_rebuild');
      this.attempt = 0;
      await this.runConnect('foreground');
    }
  }

  /** Handles OS network interface transitions (`wifi` / `cellular` / `none`). */
  async onNetworkChange(next: MobileNetworkKind): Promise<void> {
    const prev = this.network;
    this.network = next;
    if (this.stopped || this.isTerminalState()) return;

    if (next === 'none') {
      if (this.appState === 'background') {
        this.clearRetryTimer();
        this.abortInFlightConnect();
        if (this.inHostOfflineStandby) {
          this.inHostOfflineStandby = false;
          this.backgroundDisconnectPending = true;
          this.disconnectTransport('background_standby');
        }
        return;
      }
      this.inHostOfflineStandby = false;
      this.onlineSinceMono = null;
      this.clearRetryTimer();
      this.abortInFlightConnect();
      this.disconnectTransport('network_offline');
      this.setState({ kind: 'network_offline' });
      return;
    }

    const prevActiveNetwork = this.lastActiveNetwork;
    this.lastActiveNetwork = next;
    const sameNetworkAfterBackgroundNone =
      prev === 'none' &&
      this.state.kind === 'online' &&
      !this.backgroundDisconnectPending &&
      next === prevActiveNetwork;

    if (prev !== next && !sameNetworkAfterBackgroundNone) {
      // Wi-Fi <-> Cellular or Offline -> Online: skip backoff and rebuild immediately on a fresh interface.
      const wasStandby = this.inHostOfflineStandby;
      this.inHostOfflineStandby = false;
      this.onlineSinceMono = null;
      this.clearSlowNetworkFloor();
      this.clearRetryTimer();
      this.abortInFlightConnect();
      if (wasStandby || prev === 'wifi' || prev === 'cellular' || this.state.kind === 'online') {
        this.disconnectTransport('network_moved');
      }
      if (this.appState === 'background') {
        this.backgroundDisconnectPending = true;
        return;
      }
      this.attempt = 0;
      await this.runConnect('network_moved');
      return;
    }

    // Same-kind interface transition (e.g., home Wi-Fi -> external/hotspot Wi-Fi):
    // probe existing online link and rebuild immediately if stale, or cut backoff short.
    if (this.appState === 'background') return;
    if (this.state.kind === 'online') {
      const probeEpoch = this.connectEpoch;
      const { alive, droppedDuringProbe } = await this.runLivenessProbe(FOREGROUND_PROBE_TIMEOUT_MS);
      if ((alive && !droppedDuringProbe) || !this.shouldRebuildAfterFailedProbe(probeEpoch)) return;
      this.clearSlowNetworkFloorIfStable();
      this.onlineSinceMono = null;
      this.disconnectTransport('network_moved');
      this.attempt = 0;
      await this.runConnect('network_moved');
      return;
    }
    if (this.state.kind === 'reconnecting' && this.remainingRetryAfterMs() === 0 && !this.connecting) {
      this.clearRetryTimer();
      this.attempt = 0;
      await this.runConnect('network_moved');
    }
  }

  /** Reports an unexpected transport close or host presence transition. */
  onTransportClosed(code: number, reason = ''): void {
    if (this.stopped || this.isTerminalState() || this.localDisconnectDepth > 0) return;
    const wasStandby = this.inHostOfflineStandby;
    this.inHostOfflineStandby = false;

    if (code === RELAY_CLOSE_DEVICE_REMOVED || reason === 'DEVICE_REVOKED') {
      this.stopped = true;
      this.onlineSinceMono = null;
      this.clearRetryTimer();
      this.abortInFlightConnect();
      this.setState({ kind: 'revoked' });
      void this.hooks.onRevoked?.();
      return;
    }

    if (code === RELAY_CLOSE_VERSION_MISMATCH || reason === 'PROTOCOL_VERSION_MISMATCH') {
      this.stopped = true;
      this.onlineSinceMono = null;
      this.clearRetryTimer();
      this.abortInFlightConnect();
      this.setState({ kind: 'protocol_incompatible' });
      return;
    }

    // Ignore non-terminal closes from superseded links while a new connect attempt owns recovery.
    if (this.connecting) return;

    const wasOnline = this.onlineSinceMono !== null;
    const onlineForMs = wasOnline ? Math.max(0, this.mono() - this.onlineSinceMono!) : 0;
    this.onlineSinceMono = null;
    const congested = this.isCongestedCloseCode(code);
    // Only reset backoff after a genuinely stable non-congested online session so short-lived
    // or periodic relay congestion (1013 / 4429) kick loops keep escalating instead of spinning.
    if (!congested && wasOnline && onlineForMs >= this.stableResetMs) {
      this.attempt = 1;
      this.clearSlowNetworkFloor();
    }

    if (reason === 'REMOTE_DISABLED') {
      this.setState({ kind: 'host_offline', reason: 'remote_disabled' });
      this.scheduleRetry('remote_disabled');
      return;
    }

    if (reason === 'host_offline' || reason === 'host_sleeping') {
      this.setState({ kind: 'host_offline', reason: reason === 'host_sleeping' ? 'sleeping' : 'offline' });
      this.scheduleRetry(reason);
      return;
    }

    if (this.appState === 'background' || this.activeProbes.size > 0) {
      this.backgroundDisconnectPending = true;
      return;
    }

    if (this.network === 'none') {
      this.setState({ kind: 'network_offline' });
      return;
    }

    if (wasStandby) {
      // Standby link dropped while waiting for an offline host; retry with gentle host-offline backoff.
      this.setState({ kind: 'host_offline', reason: 'offline' });
      this.scheduleRetry('host_offline');
      return;
    }

    this.scheduleRetry(reason || `close_${code}`, undefined, congested);
  }

  private isCongestedCloseCode(code?: number): boolean {
    return code === RELAY_CLOSE_CONGESTED || code === RELAY_CLOSE_TOO_MANY_CONNECTIONS;
  }

  private isTerminalState(): boolean {
    return this.state.kind === 'revoked' || this.state.kind === 'protocol_incompatible';
  }

  private shouldRebuildAfterFailedProbe(probeEpoch: number): boolean {
    return (
      !this.stopped &&
      !this.isTerminalState() &&
      this.state.kind !== 'host_offline' &&
      this.network !== 'none' &&
      this.appState !== 'background' &&
      this.connectEpoch === probeEpoch
    );
  }

  private async runLivenessProbe(timeoutMs: number): Promise<{ alive: boolean; droppedDuringProbe: boolean }> {
    if (!this.hooks.probeAlive) {
      return { alive: true, droppedDuringProbe: false };
    }
    const probeId = ++this.nextProbeId;
    this.activeProbes.add(probeId);
    let alive = false;
    try {
      alive = await this.hooks.probeAlive(timeoutMs).catch(() => false);
    } finally {
      this.activeProbes.delete(probeId);
    }
    const droppedDuringProbe = this.backgroundDisconnectPending;
    this.backgroundDisconnectPending = false;
    return { alive, droppedDuringProbe };
  }

  private async runConnect(reason: 'initial' | 'retry' | 'foreground' | 'network_moved'): Promise<void> {
    if (this.stopped || this.connecting || this.isTerminalState()) return;
    if (reason === 'retry' && this.state.kind === 'online') return;
    this.clearRetryTimer();
    const retryWait = this.remainingRetryAfterMs();
    if (retryWait > 0) {
      this.scheduleRetry('rate_limited', retryWait);
      return;
    }

    this.connecting = true;
    const epoch = ++this.connectEpoch;
    const abort = new AbortController();
    this.connectAbort = abort;
    this.attempt++;
    const effectiveRetryIndex = Math.max(0, this.attempt - 1, this.activeSlowNetworkFloor());
    this.setState({ kind: 'connecting', attempt: this.attempt });
    try {
      const result = await this.hooks.connect(reason, abort.signal, {
        attempt: this.attempt,
        retryIndex: effectiveRetryIndex,
      });
      if (this.stopped || epoch !== this.connectEpoch || abort.signal.aborted) {
        // Only tear down transport if no newer connect epoch has taken over the active slot.
        if (epoch === this.connectEpoch) {
          this.disconnectTransport('stale_connect');
        }
        return;
      }
      this.connecting = false;
      if (this.connectAbort === abort) {
        this.connectAbort = undefined;
      }
      this.clearRetryTimer();
      this.onlineSinceMono = this.mono();
      this.setState({ kind: 'online', route: result.route, connectedAt: this.now() });
    } catch (error) {
      if (this.stopped || epoch !== this.connectEpoch || abort.signal.aborted) return;
      const errObj = error as { code?: string; retryAfterMs?: number; details?: Record<string, unknown> } | undefined;
      if (errObj?.code === 'DEVICE_REVOKED') {
        this.stopped = true;
        this.setState({ kind: 'revoked' });
        void this.hooks.onRevoked?.();
        return;
      }
      if (
        errObj?.code === 'PROTOCOL_VERSION_MISMATCH' ||
        errObj?.code === 'CLIENT_UPGRADE_REQUIRED' ||
        errObj?.code === 'HOST_UPGRADE_REQUIRED'
      ) {
        this.stopped = true;
        const direction =
          errObj.details?.direction === 'upgrade_desktop' || errObj.code === 'HOST_UPGRADE_REQUIRED'
            ? 'upgrade_desktop'
            : 'upgrade_mobile';
        this.setState({
          kind: 'protocol_incompatible',
          hostVersion: typeof errObj.details?.hostVersion === 'string' ? errObj.details.hostVersion : undefined,
          minClientVersion:
            typeof errObj.details?.minClientVersion === 'string' ? errObj.details.minClientVersion : undefined,
          direction,
          requiredVersion:
            typeof errObj.details?.requiredVersion === 'string'
              ? errObj.details.requiredVersion
              : typeof errObj.details?.minHostVersion === 'string'
                ? errObj.details.minHostVersion
                : typeof errObj.details?.minClientVersion === 'string'
                  ? errObj.details.minClientVersion
                  : undefined,
        });
        return;
      }
      if (errObj?.code === 'REMOTE_DISABLED') {
        this.setState({ kind: 'host_offline', reason: 'remote_disabled' });
        this.scheduleRetry('remote_disabled');
        return;
      }
      if (errObj?.code === 'HOST_OFFLINE') {
        this.setState({ kind: 'host_offline', reason: 'offline' });
        if (errObj.details?.standbyActive === true) {
          if (this.appState === 'background') {
            this.backgroundDisconnectPending = true;
            this.disconnectTransport('background_standby');
            return;
          }
          // A hibernated relay standby socket is already listening for `presence { online: true }`.
          // Do not schedule periodic reconnect timers that would repeatedly wake the Durable Object.
          this.inHostOfflineStandby = true;
          this.attempt = 0;
          this.clearRetryTimer();
          return;
        }
        this.scheduleRetry('host_offline');
        return;
      }
      const retryAfterFromErr =
        typeof errObj?.retryAfterMs === 'number' && errObj.retryAfterMs > 0
          ? errObj.retryAfterMs
          : typeof errObj?.details?.retryAfterMs === 'number' && errObj.details.retryAfterMs > 0
            ? errObj.details.retryAfterMs
            : undefined;
      if (retryAfterFromErr !== undefined) {
        this.applyRetryAfter(retryAfterFromErr);
      }
      this.recordSlowNetworkFailure(errObj?.code, effectiveRetryIndex);
      const errCloseCode = typeof errObj?.details?.code === 'number' ? errObj.details.code : undefined;
      this.scheduleRetry(errObj?.code ?? 'connect_failed', undefined, this.isCongestedCloseCode(errCloseCode));
    } finally {
      if (epoch === this.connectEpoch) {
        this.connecting = false;
        if (this.connectAbort === abort) {
          this.connectAbort = undefined;
        }
      }
    }
  }

  private scheduleRetry(reason: string, explicitWaitMs?: number, congested = false): void {
    if (this.stopped || this.appState === 'background' || this.network === 'none') return;
    this.clearRetryTimer();
    const keepHostOffline = reason === 'remote_disabled' || reason === 'host_offline' || reason === 'host_sleeping';
    // Use a gentler exponential cap (5s..5m) when the host itself is offline/disabled so
    // fallback polling without standby never hammers Cloudflare Durable Objects every 30s.
    // Relay congestion closes (`1013` / `4429`) start at 5s and escalate to 30s.
    const baseMs = keepHostOffline
      ? Math.min(
          HOST_OFFLINE_MAX_BACKOFF_MS,
          HOST_OFFLINE_BASE_BACKOFF_MS * 2 ** Math.min(Math.max(this.attempt - 1, 0), 6),
        )
      : congested
        ? Math.min(MAX_BACKOFF_MS, CONGESTED_MIN_BACKOFF_MS * 2 ** Math.min(Math.max(this.attempt - 1, 0), 3))
        : Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** Math.min(Math.max(this.attempt - 1, 0), 5));
    const jittered = Math.round(baseMs * (0.8 + this.random() * 0.4));
    const retryAfter = this.remainingRetryAfterMs();
    const delayMs = Math.max(explicitWaitMs ?? 0, retryAfter > 0 ? retryAfter + Math.round(jittered * 0.25) : jittered);
    const nextRetryAt = this.now() + delayMs;
    if (!keepHostOffline || this.state.kind !== 'host_offline') {
      this.setState({ kind: 'reconnecting', attempt: this.attempt, nextRetryAt, reason });
    }
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.runConnect('retry');
    }, delayMs);
    this.retryTimer.unref?.();
  }
}

/**
 * Ordered 3-beat post-reconnect reconciliation (M15 §3):
 * Beat 1: host summary + attention inbox;
 * Beat 2: active visible run cursor catch-up (`afterSeq`);
 * Beat 3: background entity lists refresh.
 */
export async function reconcileAfterReconnect(hooks: {
  syncSummaryAndAttention: () => Promise<void>;
  catchUpActiveView?: () => Promise<void>;
  refreshBackgroundLists?: () => Promise<void>;
}): Promise<void> {
  await hooks.syncSummaryAndAttention();
  if (hooks.catchUpActiveView) await hooks.catchUpActiveView();
  if (hooks.refreshBackgroundLists) await hooks.refreshBackgroundLists();
}
