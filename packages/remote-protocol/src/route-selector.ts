import type { TransportLink, TransportMode } from './transport';
import { RemoteProtocolError } from './types';

export const DEFAULT_LAN_PROBE_TIMEOUT_MS = 1_400;
export const DEFAULT_LAN_HEAD_START_MS = 280;
export const DEFAULT_OVERLAY_PROBE_TIMEOUT_MS = 1_500;
export const DEFAULT_OVERLAY_HEAD_START_MS = 250;

export interface RouteSelectionResult {
  mode: TransportMode;
  link: TransportLink;
  elapsedMs: number;
}

export interface SelectBestTransportParams {
  preferLan: boolean;
  lanTimeoutMs?: number;
  /**
   * Brief head-start given to physical LAN probes before concurrently racing
   * Overlay and Relay (default 280ms). Same-Wi-Fi LAN connects in ~5-40ms and
   * therefore avoids waking the Relay at all, while off-network Wi-Fi avoids
   * waiting the full 1.4s LAN timeout before starting Relay.
   */
  lanHeadStartMs?: number;
  connectLan?: (signal: AbortSignal) => Promise<TransportLink>;
  connectOverlay?: (signal: AbortSignal) => Promise<TransportLink>;
  overlayTimeoutMs?: number;
  /**
   * Brief head-start given to virtual LAN / overlay probes when off physical Wi-Fi
   * before concurrently racing Relay (default 250ms).
   */
  overlayHeadStartMs?: number;
  connectRelay: (signal: AbortSignal) => Promise<TransportLink>;
  /** Optional outer abort signal to cancel all transport attempts immediately. */
  signal?: AbortSignal;
  now?: () => number;
}

/**
 * Concurrent Happy-Eyeballs route selector (M02 §11):
 * - On Wi-Fi with LAN candidates: starts LAN first with a short head-start (280ms)
 *   so same-network hosts connect with zero Relay wakeup. If LAN fails fast or does
 *   not complete within the head-start window, Overlay (if available) and Relay are
 *   launched concurrently while LAN keeps racing up to `lanTimeoutMs`.
 * - Off Wi-Fi (cellular or no LAN): if Overlay candidates (Tailscale / WireGuard /
 *   custom direct endpoints) are available, starts Overlay with a 250ms head-start
 *   before racing Relay concurrently; otherwise dials Relay immediately.
 * - First transport to establish wins; losing attempts are aborted/closed cleanly.
 */
export async function selectBestTransport(
  params: SelectBestTransportParams,
): Promise<RouteSelectionResult> {
  const now = params.now ?? Date.now;
  const startedAt = now();
  const lanTimeoutMs = Math.max(50, params.lanTimeoutMs ?? DEFAULT_LAN_PROBE_TIMEOUT_MS);
  const lanHeadStartMs = Math.min(lanTimeoutMs, Math.max(0, params.lanHeadStartMs ?? DEFAULT_LAN_HEAD_START_MS));
  const overlayTimeoutMs = Math.max(50, params.overlayTimeoutMs ?? DEFAULT_OVERLAY_PROBE_TIMEOUT_MS);
  const overlayHeadStartMs = Math.min(
    overlayTimeoutMs,
    Math.max(0, params.overlayHeadStartMs ?? DEFAULT_OVERLAY_HEAD_START_MS),
  );

  const tryLan = params.preferLan && Boolean(params.connectLan);
  const tryOverlay = Boolean(params.connectOverlay);

  if (params.signal?.aborted) {
    throw new RemoteProtocolError('TRANSPORT_ABORTED');
  }

  // Fast path: no direct candidates -> dial relay directly with zero timer overhead.
  if (!tryLan && !tryOverlay) {
    const relayAbort = new AbortController();
    const onOuterAbort = () => relayAbort.abort();
    params.signal?.addEventListener('abort', onOuterAbort, { once: true });
    try {
      const relayLink = await params.connectRelay(relayAbort.signal);
      if (params.signal?.aborted) {
        try {
          relayLink.close(1000, 'aborted');
        } catch {
          // Ignore close error on aborted link.
        }
        throw new RemoteProtocolError('TRANSPORT_ABORTED');
      }
      return { mode: 'relay', link: relayLink, elapsedMs: now() - startedAt };
    } finally {
      params.signal?.removeEventListener('abort', onOuterAbort);
    }
  }

  return new Promise<RouteSelectionResult>((resolve, reject) => {
    let settled = false;
    let fallbackStarted = false;
    let inFlight = 0;
    let relayError: unknown;
    let directError: unknown;
    const aborts: AbortController[] = [];
    const timers: Array<ReturnType<typeof setTimeout>> = [];

    const clearAllTimers = () => {
      for (const t of timers) clearTimeout(t);
      timers.length = 0;
    };

    const abortAllExcept = (winner?: AbortController) => {
      for (const ctrl of aborts) {
        if (ctrl !== winner && !ctrl.signal.aborted) {
          ctrl.abort();
        }
      }
    };

    const onOuterAbort = () => {
      if (settled) return;
      settled = true;
      clearAllTimers();
      abortAllExcept();
      reject(new RemoteProtocolError('TRANSPORT_ABORTED'));
    };

    const cleanupOuterAbort = () => {
      params.signal?.removeEventListener('abort', onOuterAbort);
    };
    params.signal?.addEventListener('abort', onOuterAbort, { once: true });

    const scheduleTimer = (fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      t.unref?.();
      timers.push(t);
      return t;
    };

    const maybeRejectIfExhausted = () => {
      if (settled || !fallbackStarted || inFlight > 0) return;
      settled = true;
      clearAllTimers();
      cleanupOuterAbort();
      // Preserve Relay structured errors (e.g. HOST_OFFLINE with standbyActive, DEVICE_REVOKED, RATE_LIMITED).
      reject(relayError ?? directError ?? new Error('ALL_TRANSPORTS_FAILED'));
    };

    const launchAttempt = (
      mode: TransportMode,
      connectFn: (signal: AbortSignal) => Promise<TransportLink>,
      timeoutMs?: number,
      onFailFast?: () => void,
    ) => {
      if (settled) return;
      const ctrl = new AbortController();
      aborts.push(ctrl);
      inFlight++;

      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      if (timeoutMs !== undefined) {
        timeoutHandle = scheduleTimer(() => {
          if (!ctrl.signal.aborted) ctrl.abort();
        }, timeoutMs);
      }

      void connectFn(ctrl.signal).then(
        (link) => {
          if (timeoutHandle) clearTimeout(timeoutHandle);
          inFlight--;
          if (settled) {
            try {
              link.close(1000, 'route_race_lost');
            } catch {
              // Ignore late close errors on superseded candidates.
            }
            return;
          }
          settled = true;
          clearAllTimers();
          cleanupOuterAbort();
          abortAllExcept(ctrl);
          resolve({ mode, link, elapsedMs: now() - startedAt });
        },
        (err) => {
          if (timeoutHandle) clearTimeout(timeoutHandle);
          inFlight--;
          if (settled) return;
          if (mode === 'relay') relayError = err;
          else if (!directError) directError = err;
          onFailFast?.();
          maybeRejectIfExhausted();
        },
      );
    };

    const startFallbacks = () => {
      if (settled || fallbackStarted) return;
      fallbackStarted = true;
      if (tryLan && tryOverlay && params.connectOverlay) {
        launchAttempt('overlay', params.connectOverlay, overlayTimeoutMs);
      }
      launchAttempt('relay', params.connectRelay);
    };

    if (tryLan && params.connectLan) {
      // Launch LAN immediately; start Overlay + Relay concurrently after head-start or fast failure.
      if (lanHeadStartMs === 0) {
        launchAttempt('lan', params.connectLan, lanTimeoutMs);
        startFallbacks();
      } else {
        scheduleTimer(() => startFallbacks(), lanHeadStartMs);
        launchAttempt('lan', params.connectLan, lanTimeoutMs, () => {
          // LAN failed before head-start elapsed -> start fallbacks immediately without waiting.
          startFallbacks();
        });
      }
      return;
    }

    // Off physical Wi-Fi, with Overlay direct candidates available.
    if (tryOverlay && params.connectOverlay) {
      if (overlayHeadStartMs === 0) {
        launchAttempt('overlay', params.connectOverlay, overlayTimeoutMs);
        startFallbacks();
      } else {
        scheduleTimer(() => startFallbacks(), overlayHeadStartMs);
        launchAttempt('overlay', params.connectOverlay, overlayTimeoutMs, () => {
          startFallbacks();
        });
      }
    }
  });
}
