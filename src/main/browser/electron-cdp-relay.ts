import { randomUUID } from 'node:crypto';
import type { WebSocket } from 'ws';
import { createLogger } from '../diagnostics/logger';
import { withTimeout } from './driver/timeout';
import { buildSessionUserAgent } from './identity';
import { shouldActivateNewBrowserTab } from './tab-guards';
import type { BrowserDockHostMode, ResolvedBrowserProfile } from './types';

export const DEFAULT_CDP_COMMAND_TIMEOUT_MS = 25_000;
export const DEFAULT_CDP_CAPTURE_TIMEOUT_MS = 8_000;
export const DEFAULT_CDP_CAPTURE_FALLBACK_TIMEOUT_MS = 2_000;
export const DEFAULT_CDP_DETACH_TIMEOUT_MS = 2_000;

const cdpLog = createLogger('browser:cdp', { stream: 'runtime' });

export interface CdpLiveViewEntry {
  tabId: string;
  profileKey: string;
  hostMode: BrowserDockHostMode;
  view: Electron.WebContentsView;
  sessions: Map<WebSocket, string>;
  sessionMaps: Map<WebSocket, Map<string, { entry: CdpLiveViewEntry; nativeId?: string }>>;
  mainFrameId?: string;
  parkedCaptureCount: number;
}

export interface CdpClientState<TEntry extends CdpLiveViewEntry> {
  socket: WebSocket;
  profileKey: string;
  discover: boolean;
  autoAttach: boolean;
  attach: (entry: TEntry) => string;
  sessions: Map<string, { entry: TEntry; nativeId?: string }>;
}

export interface ElectronCdpRelayDeps<TEntry extends CdpLiveViewEntry> {
  cdpCommandTimeoutMs: number;
  cdpCaptureTimeoutMs: number;
  cdpCaptureFallbackTimeoutMs: number;
  clientsByProfile: Map<string, Set<CdpClientState<TEntry>>>;
  views: Map<string, TEntry>;
  profilesByKey: Map<string, ResolvedBrowserProfile>;
  profileViews: (profileKey: string) => TEntry[];
  targetInfo: (entry: TEntry) => Record<string, unknown>;
  touch: (entry: TEntry) => void;
  ensureDebugger: (entry: TEntry) => void;
  releaseDebugger: (entry: TEntry) => void;
  mapFramePayload: (entry: TEntry, method: string, payload: unknown) => unknown;
  sendWs: (socket: WebSocket, message: Record<string, unknown>) => void;
  isProfileWindowWatched: (profileKey: string) => boolean;
  createTab: (profile: ResolvedBrowserProfile, url?: string, activate?: boolean) => TEntry;
  closeTab: (tabId: string) => void;
  activateTab: (profileKey: string, entry: TEntry) => void;
}

async function captureParkedPageFallback<TEntry extends CdpLiveViewEntry>(
  entry: TEntry,
  params: Record<string, unknown>,
  fallbackTimeoutMs: number,
): Promise<{ data: string } | null> {
  const wc = entry.view.webContents as Electron.WebContents & {
    capturePage?: () => Promise<{
      isEmpty?: () => boolean;
      toPNG?: () => Buffer;
      toJPEG?: (quality: number) => Buffer;
    }>;
  };
  if (wc.isDestroyed() || typeof wc.capturePage !== 'function') return null;
  try {
    const image = await withTimeout(wc.capturePage(), fallbackTimeoutMs, 'webContents.capturePage');
    if (!image || image.isEmpty?.()) return null;
    const format = typeof params.format === 'string' ? params.format.toLowerCase() : 'png';
    if (format === 'jpeg' && typeof image.toJPEG === 'function') {
      const quality = typeof params.quality === 'number' ? Math.max(1, Math.min(100, Math.round(params.quality))) : 80;
      const bytes = image.toJPEG(quality);
      return bytes.byteLength > 0 ? { data: bytes.toString('base64') } : null;
    }
    if (typeof image.toPNG === 'function') {
      const bytes = image.toPNG();
      return bytes.byteLength > 0 ? { data: bytes.toString('base64') } : null;
    }
    if (typeof image.toJPEG === 'function') {
      const bytes = image.toJPEG(90);
      return bytes.byteLength > 0 ? { data: bytes.toString('base64') } : null;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Connects a single loopback Playwright CDP WebSocket client to an Electron
 * browser profile without WebSocket-wide head-of-line blocking, enforcing
 * per-command timeouts and parked-view screenshot resilience.
 */
export function connectElectronCdpClient<TEntry extends CdpLiveViewEntry>(
  deps: ElectronCdpRelayDeps<TEntry>,
  socket: WebSocket,
  profileKey: string,
): void {
  const sessions = new Map<string, { entry: TEntry; nativeId?: string }>();
  const clientState: CdpClientState<TEntry> = {
    socket,
    profileKey,
    discover: false,
    autoAttach: false,
    attach: () => '',
    sessions,
  };
  const set = deps.clientsByProfile.get(profileKey) ?? new Set<CdpClientState<TEntry>>();
  set.add(clientState);
  deps.clientsByProfile.set(profileKey, set);

  const attach = (entry: TEntry) => {
    const existing = entry.sessions.get(socket);
    if (existing) return existing;
    deps.touch(entry);
    deps.ensureDebugger(entry);
    const sessionId = randomUUID();
    sessions.set(sessionId, { entry });
    entry.sessions.set(socket, sessionId);
    entry.sessionMaps.set(socket, sessions as Map<string, { entry: CdpLiveViewEntry; nativeId?: string }>);
    deps.sendWs(socket, {
      method: 'Target.attachedToTarget',
      params: { sessionId, targetInfo: deps.targetInfo(entry), waitingForDebugger: false },
    });
    return sessionId;
  };
  clientState.attach = attach;

  const dispatchSessionCommand = (
    route: { entry: TEntry; nativeId?: string },
    method: string,
    nativeParams: Record<string, unknown>,
    reply: (result: unknown) => void,
    fail: (err: unknown) => void,
  ) => {
    const { entry } = route;
    const wc = entry.view.webContents;
    const isCapture = method === 'Page.captureScreenshot';
    const timeoutMs = isCapture ? deps.cdpCaptureTimeoutMs : deps.cdpCommandTimeoutMs;
    const temporarilyRevealParked = isCapture && entry.hostMode === 'parked' && !wc.isDestroyed();

    if (temporarilyRevealParked) {
      entry.parkedCaptureCount += 1;
      entry.view.setVisible(true);
      if (typeof wc.setBackgroundThrottling === 'function') {
        wc.setBackgroundThrottling(false);
      }
    }

    // Invoke `sendCommand` synchronously before awaiting so Chromium's native DevTools agent
    // receives commands in exact wire order without head-of-line blocking the WebSocket loop.
    let rawPromise: Promise<unknown>;
    try {
      rawPromise = wc.debugger.sendCommand(method, nativeParams, route.nativeId);
    } catch (err) {
      if (temporarilyRevealParked) {
        entry.parkedCaptureCount = Math.max(0, entry.parkedCaptureCount - 1);
        if (entry.parkedCaptureCount === 0 && entry.hostMode === 'parked' && !wc.isDestroyed()) {
          try {
            entry.view.setVisible(false);
          } catch {
            // Ignore visibility teardown if the native view was already detached.
          }
        }
      }
      fail(err);
      return;
    }

    void (async () => {
      try {
        const res = await withTimeout(rawPromise, timeoutMs, `CDP:${method}`);
        reply(deps.mapFramePayload(entry, method, res));
      } catch (err) {
        cdpLog.warn('Electron CDP command failed or timed out', {
          method,
          tabId: entry.tabId,
          hostMode: entry.hostMode,
          timeoutMs,
          error: err instanceof Error ? err.message : String(err),
        });
        if (isCapture && entry.hostMode === 'parked' && !wc.isDestroyed()) {
          const fallback = await captureParkedPageFallback(entry, nativeParams, deps.cdpCaptureFallbackTimeoutMs);
          if (fallback) {
            reply(fallback);
            return;
          }
        }
        fail(err);
      } finally {
        if (temporarilyRevealParked) {
          entry.parkedCaptureCount = Math.max(0, entry.parkedCaptureCount - 1);
          if (entry.parkedCaptureCount === 0 && entry.hostMode === 'parked' && !wc.isDestroyed()) {
            try {
              entry.view.setVisible(false);
            } catch {
              // Ignore visibility teardown if the native view was already detached.
            }
          }
        }
      }
    })();
  };

  socket.on('message', (raw) => {
    let req: { id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string };
    try {
      req = JSON.parse(raw.toString()) as typeof req;
    } catch {
      return;
    }
    const { id, method = '', params = {}, sessionId } = req;
    const reply = (result: unknown) => {
      deps.sendWs(socket, { id, result, ...(sessionId ? { sessionId } : {}) });
    };
    const fail = (err: unknown) => {
      deps.sendWs(socket, {
        id,
        error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
        ...(sessionId ? { sessionId } : {}),
      });
    };

    try {
      if (method === 'Browser.getVersion') {
        reply({
          protocolVersion: '1.3',
          product: `Chrome/${process.versions.chrome || '136.0.0.0'}`,
          userAgent: buildSessionUserAgent(process.versions.chrome),
          jsVersion: process.versions.v8,
        });
        return;
      }
      if (method === 'Target.getBrowserContexts') {
        reply({ browserContextIds: [profileKey] });
        return;
      }
      if (method === 'Target.getTargets') {
        reply({ targetInfos: deps.profileViews(profileKey).map(deps.targetInfo) });
        return;
      }
      if (method === 'Target.setDiscoverTargets') {
        clientState.discover = params.discover === true;
        if (clientState.discover) {
          for (const entry of deps.profileViews(profileKey)) {
            deps.sendWs(socket, { method: 'Target.targetCreated', params: { targetInfo: deps.targetInfo(entry) } });
          }
        }
        reply({});
        return;
      }
      if (method === 'Target.setAutoAttach') {
        clientState.autoAttach = params.autoAttach === true;
        if (clientState.autoAttach) {
          for (const entry of deps.profileViews(profileKey)) {
            if (!entry.sessions.has(socket)) attach(entry);
          }
        }
        reply({});
        return;
      }
      if (method === 'Target.attachToTarget') {
        const entry = deps.views.get(String(params.targetId ?? ''));
        if (!entry || entry.profileKey !== profileKey) throw new Error('Unknown target');
        const attached = attach(entry);
        deps.sendWs(socket, { id, result: { sessionId: attached } });
        return;
      }
      if (method === 'Target.createTarget') {
        const profile = deps.profilesByKey.get(profileKey);
        if (!profile) throw new Error('Unknown browser profile');
        const activate = shouldActivateNewBrowserTab({
          source: 'cdp_agent',
          isProfileWindowWatched: deps.isProfileWindowWatched(profileKey),
        });
        const entry = deps.createTab(profile, typeof params.url === 'string' ? params.url : 'about:blank', activate);
        reply({ targetId: entry.tabId });
        return;
      }
      if (method === 'Target.closeTarget') {
        const targetId = String(params.targetId ?? '');
        const entry = deps.views.get(targetId);
        if (entry && entry.profileKey === profileKey) deps.closeTab(targetId);
        reply({ success: true });
        return;
      }
      if (method === 'Target.activateTarget') {
        const entry = deps.views.get(String(params.targetId ?? ''));
        if (entry && entry.profileKey === profileKey) {
          deps.activateTab(profileKey, entry);
        }
        reply({});
        return;
      }
      if (method === 'Target.detachFromTarget') {
        const sid = String(params.sessionId ?? '');
        const route = sessions.get(sid);
        if (route) {
          if (route.nativeId) {
            sessions.delete(sid);
            const nativeId = route.nativeId;
            void withTimeout(
              route.entry.view.webContents.debugger.sendCommand('Target.detachFromTarget', { sessionId: nativeId }),
              DEFAULT_CDP_DETACH_TIMEOUT_MS,
              'CDP:Target.detachFromTarget',
            )
              .catch(() => {})
              .finally(() => reply({}));
            return;
          }
          route.entry.sessions.delete(socket);
          route.entry.sessionMaps.delete(socket);
          for (const [k, v] of [...sessions]) {
            if (v.entry === route.entry) sessions.delete(k);
          }
          deps.releaseDebugger(route.entry);
        }
        reply({});
        return;
      }
      if (method === 'Target.getTargetInfo') {
        const entry = params.targetId
          ? deps.views.get(String(params.targetId))
          : ((sessionId ? sessions.get(sessionId)?.entry : undefined) ?? deps.profileViews(profileKey)[0]);
        if (!entry || entry.profileKey !== profileKey) throw new Error('Unknown target');
        reply({ targetInfo: deps.targetInfo(entry) });
        return;
      }
      if (
        method === 'Browser.setDownloadBehavior' ||
        method === 'Browser.getBrowserCommandLine' ||
        method === 'Browser.getWindowForTarget'
      ) {
        reply({});
        return;
      }
      if (method === 'Browser.close') {
        socket.close();
        return;
      }
      if (sessionId) {
        const route = sessions.get(sessionId);
        if (!route) throw new Error('Unknown target session');
        deps.touch(route.entry);
        deps.ensureDebugger(route.entry);
        const nativeParams = { ...params };
        if (nativeParams.frameId === route.entry.tabId) {
          nativeParams.frameId = route.entry.mainFrameId;
        }
        dispatchSessionCommand(route, method, nativeParams, reply, fail);
        return;
      }
      throw new Error(`Unsupported CDP method: ${method}`);
    } catch (error) {
      fail(error);
    }
  });

  socket.on('close', () => {
    for (const entry of deps.profileViews(profileKey)) {
      const removed = entry.sessions.delete(socket);
      entry.sessionMaps.delete(socket);
      if (removed) deps.releaseDebugger(entry);
    }
    sessions.clear();
    set.delete(clientState);
    if (set.size === 0) deps.clientsByProfile.delete(profileKey);
  });
}
