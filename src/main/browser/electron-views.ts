import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import type { BrowserTabSummary, BrowserTakeoverState, BrowserWindowController, ResolvedBrowserProfile } from './types';
import { throttleIdleWebContents } from './background-input';
import type { NormalizedImportCookie } from './cookie-import';
import {
  BrowserHintRequests,
  buildBrowserRequestHeaders,
  buildSessionUserAgent,
  expandPreferredLanguageCodes,
  sessionBrowserUserAgent,
} from './identity';
import { evaluatePopupRequest, selectNextActiveTabAfterClose } from './popup-policy';
import {
  buildTabWebPreferences,
  createProfileTabCapGuard,
  escapeBrowserChromeHtml as escapeHtml,
  isAllowedBrowserPermission,
  isAllowedBrowserViewUrl,
  isBrowserWindowWatched,
  pickEvictableTabWithDraftProbe,
  probeWebContentsHasUnsentDraft,
  registerBrowserServiceWorkerPreload,
  resolveBrowserPagePreloadPath,
  resolveBrowserServiceWorkerPreloadPath,
  shouldActivateNewBrowserTab,
  UNSENT_DRAFT_PROBE_TIMEOUT_MS,
  UNSENT_FORM_DRAFT_PROBE_SCRIPT,
} from './tab-guards';

export {
  pickEvictableTabWithDraftProbe,
  probeWebContentsHasUnsentDraft,
  shouldActivateNewBrowserTab,
  UNSENT_DRAFT_PROBE_TIMEOUT_MS,
  UNSENT_FORM_DRAFT_PROBE_SCRIPT,
};

const LOOPBACK_PEERS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const CHROME_TOOLBAR_HEIGHT = 50;
const MAX_TABS_PER_PROFILE = 8;
const MAX_LIVE_VIEWS = 6;
const IDLE_THROTTLE_MS = 2 * 60_000;
const IDLE_EVICT_MS = 15 * 60_000;
const CHROME_ACTION_SCHEME = 'tidehand-browser-chrome:';

type ElectronModule = typeof import('electron');

interface LiveViewEntry {
  tabId: string;
  profileKey: string;
  partition: string;
  openerTabId?: string;
  pageClosing?: boolean;
  view: Electron.WebContentsView;
  fallbackUrl: string;
  fallbackTitle: string;
  sessions: Map<WebSocket, string>;
  sessionMaps: Map<WebSocket, Map<string, { entry: LiveViewEntry; nativeId?: string }>>;
  mainFrameId?: string;
  debuggerWired: boolean;
  debuggerAttached: boolean;
  lastUsedAt: number;
  lastUsedSeq: number;
  throttled: boolean;
  hasUnsentDraft?: boolean;
}

interface PopupAdoptOptions {
  openerTabId: string;
  webContents?: Electron.WebContents;
  webPreferences?: Electron.WebPreferences;
  referrer?: Electron.Referrer;
  postBody?: Electron.PostBody;
}

interface DormantTabEntry {
  tabId: string;
  profileKey: string;
  partition: string;
  url: string;
  title: string;
}

interface ClientState {
  socket: WebSocket;
  profileKey: string;
  discover: boolean;
  autoAttach: boolean;
  attach: (entry: LiveViewEntry) => string;
  sessions: Map<string, { entry: LiveViewEntry; nativeId?: string }>;
}

function loadElectronRuntime(): ElectronModule | null {
  if (!process.versions.electron) return null;
  try {
    // Use `createRequire` with a non-literal specifier so Electron CJS bundles
    // load `electron` reliably while headless Node server builds carry zero static
    // `require("electron")` edge.
    const anchor =
      typeof __filename === 'string' && __filename
        ? __filename
        : pathToFileURL(process.argv[1] || `${process.cwd()}/index.js`).href;
    const runtimeRequire = createRequire(anchor);
    const specifier = ['elec', 'tron'].join('');
    return runtimeRequire(specifier) as ElectronModule;
  } catch {
    return null;
  }
}

function buildBrowserChromeHtml(): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  :root {
    --bg: #f5f3f0;
    --surface: #ffffff;
    --border: rgba(24, 24, 24, 0.1);
    --text: #181818;
    --muted: #6a6a6a;
    --accent: #e35a42;
    --accent-fg: #ffffff;
    --hover: rgba(24, 24, 24, 0.06);
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #1c1b1a;
      --surface: #252422;
      --border: rgba(255, 255, 255, 0.12);
      --text: #f5f3f0;
      --muted: #a3a09a;
      --hover: rgba(255, 255, 255, 0.08);
    }
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0; height: 100%; overflow: hidden;
    background: var(--bg); color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", sans-serif;
    font-size: 13px; -webkit-user-select: none;
  }
  .bar {
    height: ${CHROME_TOOLBAR_HEIGHT}px;
    display: flex; align-items: center; gap: 8px;
    padding: 0 12px 0 80px;
    border-bottom: 1px solid var(--border);
    -webkit-app-region: drag;
  }
  .nodrag { -webkit-app-region: no-drag; }
  .pill {
    display: inline-flex; align-items: center; gap: 6px;
    padding: 4px 10px; border-radius: 999px;
    background: var(--surface); border: 1px solid var(--border);
    font-weight: 500; font-size: 12px; white-space: nowrap;
  }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--accent); flex-shrink: 0; }
  .dot.slate { background: #64748b; }
  .dot.sage { background: #4d7c6f; }
  .dot.amber { background: #d97706; }
  .dot.ink { background: #3f3f46; }
  .btn {
    border: none; background: transparent; color: var(--text);
    width: 28px; height: 28px; border-radius: 8px; cursor: pointer;
    display: inline-flex; align-items: center; justify-content: center;
    font-size: 14px;
  }
  .btn:hover:not(:disabled) { background: var(--hover); }
  .btn:disabled { opacity: 0.35; cursor: default; }
  .tabs {
    display: flex; align-items: center; gap: 4px; max-width: 340px; overflow-x: auto;
  }
  .tab {
    display: inline-flex; align-items: center; gap: 6px; max-width: 150px;
    padding: 4px 8px; border-radius: 8px; border: 1px solid transparent;
    background: transparent; color: var(--muted); cursor: pointer; font-size: 12px;
  }
  .tab.active {
    background: var(--surface); border-color: var(--border); color: var(--text); font-weight: 500;
  }
  .tab-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .tab-close { font-size: 12px; opacity: 0.6; padding: 0 2px; }
  .tab-close:hover { opacity: 1; }
  .url-form { flex: 1; display: flex; min-width: 140px; }
  .url-input {
    width: 100%; height: 30px; padding: 0 12px; border-radius: 999px;
    border: 1px solid var(--border); background: var(--surface); color: var(--text);
    font-size: 12.5px; outline: none;
  }
  .url-input:focus { border-color: var(--accent); }
  .cta {
    height: 30px; padding: 0 12px; border-radius: 999px; border: 1px solid var(--border);
    background: var(--surface); color: var(--text); cursor: pointer;
    font-size: 12px; font-weight: 500; white-space: nowrap;
  }
  .cta.primary {
    background: var(--accent); color: var(--accent-fg); border-color: var(--accent);
  }
</style>
</head>
<body>
  <div class="bar">
    <span class="pill nodrag" id="profile-pill"><span class="dot" id="profile-dot"></span><span id="profile-name">Default</span></span>
    <button class="btn nodrag" id="btn-back" title="Back">&#8592;</button>
    <button class="btn nodrag" id="btn-fwd" title="Forward">&#8594;</button>
    <button class="btn nodrag" id="btn-reload" title="Reload">&#8635;</button>
    <div class="tabs nodrag" id="tabs"></div>
    <button class="btn nodrag" id="btn-new" title="New tab">+</button>
    <form class="url-form nodrag" id="url-form"><input class="url-input" id="url-input" placeholder="https://..." /></form>
    <button class="cta nodrag" id="btn-takeover">Take over</button>
  </div>
<script>
  function send(action, payload) {
    const q = new URLSearchParams({ action, ...(payload || {}) });
    window.location.href = '${CHROME_ACTION_SCHEME}//' + action + '?' + q.toString();
  }
  document.getElementById('btn-back').onclick = () => send('back');
  document.getElementById('btn-fwd').onclick = () => send('forward');
  document.getElementById('btn-reload').onclick = () => send('reload');
  document.getElementById('btn-new').onclick = () => send('newTab');
  document.getElementById('url-form').onsubmit = (e) => {
    e.preventDefault();
    const val = document.getElementById('url-input').value.trim();
    if (val) send('navigate', { url: val });
  };
  let currentTakeover = false;
  document.getElementById('btn-takeover').onclick = () => {
    send(currentTakeover ? 'releaseTakeover' : 'takeover');
  };
  window.__thUpdateChrome = function(state) {
    document.getElementById('profile-name').textContent = state.profileName || 'Default';
    const dot = document.getElementById('profile-dot');
    dot.className = 'dot ' + (state.profileColor || 'coral');
    const back = document.getElementById('btn-back');
    const fwd = document.getElementById('btn-fwd');
    back.disabled = !state.canGoBack;
    fwd.disabled = !state.canGoForward;
    const urlInput = document.getElementById('url-input');
    if (document.activeElement !== urlInput) {
      urlInput.value = state.url && state.url !== 'about:blank' ? state.url : '';
    }
    currentTakeover = Boolean(state.takeover && state.takeover.active);
    const btn = document.getElementById('btn-takeover');
    if (currentTakeover) {
      btn.className = 'cta primary nodrag';
      btn.textContent = state.takeover.by === 'bot' ? 'Done, resume BOT' : 'Resume automation';
    } else {
      btn.className = 'cta nodrag';
      btn.textContent = 'Take over';
    }
    const tabsEl = document.getElementById('tabs');
    tabsEl.innerHTML = '';
    for (const tab of (state.tabs || [])) {
      const el = document.createElement('div');
      el.className = 'tab' + (tab.active ? ' active' : '');
      const title = document.createElement('span');
      title.className = 'tab-title';
      title.textContent = tab.title || (tab.url && tab.url !== 'about:blank' ? tab.url.replace(/^https?:\\/\\//, '') : 'New Tab');
      el.appendChild(title);
      el.onclick = () => send('selectTab', { tabId: tab.tabId });
      if ((state.tabs || []).length > 1) {
        const close = document.createElement('span');
        close.className = 'tab-close';
        close.textContent = '×';
        close.onclick = (ev) => { ev.stopPropagation(); send('closeTab', { tabId: tab.tabId }); };
        el.appendChild(close);
      }
      tabsEl.appendChild(el);
    }
  };
</script>
</body>
</html>`;
}

/**
 * Manages Electron `WebContentsView` tabs grouped by isolated browser Profile,
 * exposes a per-profile loopback CDP WebSocket relay for `playwright-core`,
 * keeps background tabs alive in a hidden parking window, and opens a calm
 * native built-in browser window on demand for manual login or live observation.
 */
export function createElectronBrowserController(options?: {
  onTakeoverToggle?: (profileKey: string, active: boolean) => void;
  onStateChanged?: () => void;
  pagePreloadPath?: string;
}): BrowserWindowController | null {
  const electron = loadElectronRuntime();
  if (!electron || !electron.WebContentsView || !electron.BrowserWindow || !electron.session) return null;

  const { app, BrowserWindow, WebContentsView, session: electronSession } = electron;
  const dirName = typeof __dirname === 'string' ? __dirname : undefined;
  const pagePreloadPath = options?.pagePreloadPath ?? resolveBrowserPagePreloadPath(dirName);
  const swPreloadPath = resolveBrowserServiceWorkerPreloadPath(dirName);

  const views = new Map<string, LiveViewEntry>();
  const dormant = new Map<string, DormantTabEntry>();
  const activeTabByProfile = new Map<string, string>();
  const configuredPartitions = new Set<string>();
  const tokens = new Map<string, string>(); // token -> profileKey
  const clientsByProfile = new Map<string, Set<ClientState>>();
  const takeovers = new Map<string, BrowserTakeoverState>();
  const profilesByKey = new Map<string, ResolvedBrowserProfile>();

  let parkingWindow: Electron.BrowserWindow | null = null;
  let visibleWindow: Electron.BrowserWindow | null = null;
  let visibleProfileKey: string | null = null;
  let useSeq = 0;
  let disposed = false;

  const server: Server = createServer((_req, res) => {
    res.writeHead(404).end();
  });
  const wss = new WebSocketServer({ noServer: true });
  let listenPort = 0;
  const listeningReady = new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') {
        listenPort = addr.port;
        resolve(addr.port);
      } else {
        reject(new Error('Failed to bind Electron CDP relay port.'));
      }
    });
  });

  server.on('upgrade', (request, socket, head) => {
    const peer = request.socket.remoteAddress ?? '';
    const match = /^\/devtools\/browser\/([a-f0-9]{64})$/u.exec(request.url ?? '');
    const token = match?.[1];
    if (request.headers.origin !== undefined || !LOOPBACK_PEERS.has(peer) || !token || !tokens.has(token)) {
      socket.destroy();
      return;
    }
    const profileKey = tokens.get(token)!;
    wss.handleUpgrade(request, socket, head, (client) => {
      connectCdpClient(client, profileKey);
    });
  });

  function sendWs(socket: WebSocket, message: Record<string, unknown>) {
    if (socket.readyState === 1) {
      socket.send(JSON.stringify(message));
    }
  }

  function ensureParkingWindow(): Electron.BrowserWindow {
    if (parkingWindow && !parkingWindow.isDestroyed()) return parkingWindow;
    parkingWindow = new BrowserWindow({
      show: false,
      width: 1280,
      height: 820,
      skipTaskbar: true,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    parkingWindow.on('closed', () => {
      parkingWindow = null;
    });
    return parkingWindow;
  }

  async function configurePartition(profile: ResolvedBrowserProfile): Promise<void> {
    const ses = electronSession.fromPartition(profile.partition, { cache: profile.persistent });
    if (!configuredPartitions.has(profile.partition)) {
      configuredPartitions.add(profile.partition);
      if (typeof app?.userAgentFallback === 'string' && app.userAgentFallback) {
        app.userAgentFallback = sessionBrowserUserAgent(app.userAgentFallback);
      }
      const acceptLanguages = app
        ? expandPreferredLanguageCodes(app.getPreferredSystemLanguages(), app.getLocale())
        : 'en-US,en';
      const baseUa = ses.getUserAgent() || buildSessionUserAgent(process.versions.chrome);
      ses.setUserAgent(sessionBrowserUserAgent(baseUa), acceptLanguages);
      ses.setPermissionRequestHandler((_wc, permission, callback) => {
        callback(isAllowedBrowserPermission(permission));
      });
      ses.setPermissionCheckHandler((_wc, permission) => isAllowedBrowserPermission(permission));
      registerBrowserServiceWorkerPreload(ses, swPreloadPath);
      const hintRequests = new BrowserHintRequests();
      ses.webRequest.onBeforeSendHeaders((details, callback) => {
        const contents = details.webContents;
        const pageUrl =
          details.resourceType === 'mainFrame'
            ? details.url
            : contents && !contents.isDestroyed()
              ? contents.getURL()
              : '';
        callback({
          requestHeaders: buildBrowserRequestHeaders(details.url, details.requestHeaders, {
            requestedHints: hintRequests.requested(details.url, pageUrl),
          }),
        });
      });
      ses.webRequest.onHeadersReceived((details, callback) => {
        if (details.resourceType === 'mainFrame') {
          hintRequests.note(details.url, details.responseHeaders);
        }
        callback({});
      });
    }
    if (profile.proxyUrl) {
      await ses.setProxy({ proxyRules: profile.proxyUrl }).catch(() => {});
    }
  }

  function profileViews(profileKey: string): LiveViewEntry[] {
    return [...views.values()].filter((e) => e.profileKey === profileKey);
  }

  function targetInfo(entry: LiveViewEntry) {
    const wc = entry.view.webContents;
    return {
      targetId: entry.tabId,
      type: 'page',
      title: wc.isDestroyed() ? entry.fallbackTitle : wc.getTitle(),
      url: wc.isDestroyed() ? entry.fallbackUrl : wc.getURL() || entry.fallbackUrl,
      attached: entry.sessions.size > 0,
      canAccessOpener: true,
      browserContextId: entry.profileKey,
    };
  }

  function touch(entry: LiveViewEntry) {
    entry.lastUsedAt = Date.now();
    entry.lastUsedSeq = ++useSeq;
    if (entry.throttled && !entry.view.webContents.isDestroyed()) {
      entry.throttled = false;
      entry.view.webContents.setBackgroundThrottling(false);
    }
  }

  function ensureDebugger(entry: LiveViewEntry) {
    const wc = entry.view.webContents;
    if (wc.isDestroyed()) return;
    const dbg = wc.debugger;
    if (!entry.debuggerWired) {
      entry.debuggerWired = true;
      dbg.on('message', (_event, method, params, childSessionId) => {
        if (entry.sessions.size === 0) return;
        if (method === 'Target.detachedFromTarget' && params?.sessionId) {
          for (const map of entry.sessionMaps.values()) map.delete(params.sessionId);
        }
        sendToSessions(entry, { method, params: mapFramePayload(entry, method, params) }, childSessionId);
      });
      dbg.on('detach', () => {
        entry.debuggerAttached = false;
        entry.mainFrameId = undefined;
      });
    }
    if (!dbg.isAttached()) {
      dbg.attach('1.3');
    }
    entry.debuggerAttached = true;
  }

  function releaseDebugger(entry: LiveViewEntry) {
    if (entry.sessions.size > 0) return;
    const wc = entry.view.webContents;
    if (!wc.isDestroyed() && (entry.debuggerAttached || wc.debugger.isAttached())) {
      try {
        wc.debugger.detach();
      } catch {
        /* ignore */
      }
    }
    entry.debuggerAttached = false;
    entry.mainFrameId = undefined;
  }

  function mapFrameId(entry: LiveViewEntry, frameId: unknown): unknown {
    return frameId === entry.mainFrameId ? entry.tabId : frameId;
  }

  function mapFramePayload(entry: LiveViewEntry, method: string, payload: unknown): unknown {
    if (!payload || typeof payload !== 'object') return payload;
    const value = structuredClone(payload) as Record<string, unknown>;
    const frameTree = value.frameTree as { frame?: Record<string, unknown> } | undefined;
    if (method === 'Page.getFrameTree' && frameTree?.frame && !frameTree.frame.parentId) {
      entry.mainFrameId = String(frameTree.frame.id ?? '');
    }
    const frame = value.frame as Record<string, unknown> | undefined;
    if (method === 'Page.frameNavigated' && frame && !frame.parentId) {
      entry.mainFrameId = String(frame.id ?? '');
    }
    if (method === 'Page.frameAttached' && !value.parentFrameId && value.frameId) {
      entry.mainFrameId = String(value.frameId);
    }
    const rewriteFrame = (node: Record<string, unknown> | undefined) => {
      if (!node) return;
      if (node.id !== undefined) node.id = mapFrameId(entry, node.id);
      if (node.parentId !== undefined) node.parentId = mapFrameId(entry, node.parentId);
      if (Array.isArray(node.childFrames)) {
        for (const child of node.childFrames) rewriteFrame(child as Record<string, unknown>);
      }
    };
    if (method === 'Page.getFrameTree') rewriteFrame(frameTree?.frame);
    if (value.frameId !== undefined) value.frameId = mapFrameId(entry, value.frameId);
    if (value.parentFrameId !== undefined) value.parentFrameId = mapFrameId(entry, value.parentFrameId);
    if (frame) rewriteFrame(frame);
    const context = value.context as { auxData?: Record<string, unknown> } | undefined;
    if (context?.auxData?.frameId !== undefined) {
      context.auxData.frameId = mapFrameId(entry, context.auxData.frameId);
    }
    return value;
  }

  function sendToSessions(entry: LiveViewEntry, message: Record<string, unknown>, childSessionId?: string) {
    for (const [socket, rootSessionId] of entry.sessions) {
      if (childSessionId) {
        entry.sessionMaps.get(socket)?.set(childSessionId, { entry, nativeId: childSessionId });
      }
      sendWs(socket, { ...message, sessionId: childSessionId || rootSessionId });
    }
  }

  function syncVisibleWindowLayout() {
    if (!visibleWindow || visibleWindow.isDestroyed() || !visibleProfileKey) return;
    const [width, height] = visibleWindow.getContentSize();
    const activeTabId = activeTabByProfile.get(visibleProfileKey);
    const pViews = profileViews(visibleProfileKey);
    const activeEntry = pViews.find((v) => v.tabId === activeTabId) ?? pViews[0];
    if (activeEntry) {
      activeTabByProfile.set(visibleProfileKey, activeEntry.tabId);
    }
    for (const entry of views.values()) {
      const isVisibleHere = entry === activeEntry;
      if (isVisibleHere) {
        try {
          parkingWindow?.contentView.removeChildView(entry.view);
        } catch {
          /* ignore */
        }
        try {
          visibleWindow.contentView.addChildView(entry.view);
        } catch {
          /* ignore */
        }
        entry.view.setBounds({
          x: 0,
          y: CHROME_TOOLBAR_HEIGHT,
          width: Math.max(320, width),
          height: Math.max(200, height - CHROME_TOOLBAR_HEIGHT),
        });
        entry.view.setVisible(true);
        entry.view.webContents.setAudioMuted(false);
        touch(entry);
      } else {
        try {
          visibleWindow.contentView.removeChildView(entry.view);
        } catch {
          /* ignore */
        }
        const park = ensureParkingWindow();
        try {
          park.contentView.addChildView(entry.view);
        } catch {
          /* ignore */
        }
        entry.view.setBounds({ x: 0, y: 0, width: 1280, height: 800 });
        entry.view.setVisible(false);
        entry.view.webContents.setAudioMuted(true);
      }
    }
    pushChromeState();
  }

  function pushChromeState() {
    if (!visibleWindow || visibleWindow.isDestroyed() || !visibleProfileKey) return;
    const profile = profilesByKey.get(visibleProfileKey);
    const tabs = listTabs(visibleProfileKey);
    const activeTab = tabs.find((t) => t.active) ?? tabs[0];
    const payload = {
      profileKey: visibleProfileKey,
      profileName: profile?.name ?? 'Default',
      profileColor: profile?.color ?? 'coral',
      url: activeTab?.url ?? '',
      canGoBack: activeTab?.canGoBack ?? false,
      canGoForward: activeTab?.canGoForward ?? false,
      takeover: takeovers.get(visibleProfileKey) ?? { active: false },
      tabs,
    };
    void visibleWindow.webContents
      .executeJavaScript(`window.__thUpdateChrome && window.__thUpdateChrome(${JSON.stringify(payload)})`)
      .catch(() => {});
  }

  function profileTabCount(profileKey: string): number {
    return profileViews(profileKey).length + [...dormant.values()].filter((d) => d.profileKey === profileKey).length;
  }

  const isProfileWindowWatched = (profileKey: string): boolean =>
    isBrowserWindowWatched(visibleWindow, visibleProfileKey, profileKey);

  const profileCapGuard = createProfileTabCapGuard({
    maxTabs: MAX_TABS_PER_PROFILE,
    isDisposed: () => disposed,
    getTabCount: profileTabCount,
    getViews: profileViews,
    hasView: (id) => views.has(id),
    getActiveTabId: (profileKey) => activeTabByProfile.get(profileKey),
    closeTab,
  });

  function createTab(
    profile: ResolvedBrowserProfile,
    url = 'about:blank',
    activate = true,
    popup?: PopupAdoptOptions,
  ): LiveViewEntry {
    profilesByKey.set(profile.key, profile);

    const tabId = randomUUID();
    const tabSession = electronSession.fromPartition(profile.partition, { cache: profile.persistent });
    const tabWebPreferences = buildTabWebPreferences(tabSession, pagePreloadPath);
    const view = new WebContentsView({
      ...(popup?.webContents ? { webContents: popup.webContents } : {}),
      webPreferences: {
        ...popup?.webPreferences,
        ...tabWebPreferences,
      },
    });

    const entry: LiveViewEntry = {
      tabId,
      profileKey: profile.key,
      partition: profile.partition,
      openerTabId: popup?.webContents?.opener ? popup.openerTabId : undefined,
      view,
      fallbackUrl: url,
      fallbackTitle: '',
      sessions: new Map(),
      sessionMaps: new Map(),
      debuggerWired: false,
      debuggerAttached: false,
      lastUsedAt: Date.now(),
      lastUsedSeq: ++useSeq,
      throttled: false,
    };
    views.set(tabId, entry);

    const park = ensureParkingWindow();
    park.contentView.addChildView(view);
    view.setBounds({ x: 0, y: 0, width: 1280, height: 800 });
    view.setVisible(false);

    const wc = view.webContents;
    wc.setAudioMuted(true);
    wc.on('did-navigate', () => {
      entry.fallbackUrl = wc.getURL() || entry.fallbackUrl;
      entry.hasUnsentDraft = false;
      pushChromeState();
      options?.onStateChanged?.();
    });
    wc.on('did-navigate-in-page', () => pushChromeState());
    wc.on('page-title-updated', () => {
      entry.fallbackTitle = wc.getTitle();
      pushChromeState();
    });
    wc.on('did-start-loading', () => pushChromeState());
    wc.on('did-stop-loading', () => pushChromeState());
    wc.on('will-navigate', (event, target) => {
      if (!isAllowedBrowserViewUrl(target)) event.preventDefault();
    });
    wc.on('will-redirect', (event, target) => {
      if (!isAllowedBrowserViewUrl(target)) event.preventDefault();
    });
    wc.on('will-attach-webview', (event) => event.preventDefault());
    wc.on('render-process-gone', () => {
      closeTab(tabId);
    });
    // Electron emits a runtime `close` event on `WebContents` when a popup calls `window.close()`,
    // even though Electron 45's `WebContents` typings omit the overload.
    (wc as unknown as NodeJS.EventEmitter).on('close', () => {
      if (entry.pageClosing) return;
      entry.pageClosing = true;
      setImmediate(() => {
        if (views.has(tabId)) closeTab(tabId);
      });
    });
    wc.once('destroyed', () => {
      entry.pageClosing = true;
      setImmediate(() => {
        if (views.has(tabId)) closeTab(tabId);
      });
    });
    wc.setWindowOpenHandler(({ url: target, referrer, postBody, disposition }) => {
      if (disposed || !views.has(tabId)) return { action: 'deny' };
      const decision = evaluatePopupRequest({
        disposition,
        url: target,
        currentTabCount: profileCapGuard.effectiveTabCountForPopup(profile.key, tabId),
        maxTabs: MAX_TABS_PER_PROFILE,
        isUrlAllowed: isAllowedBrowserViewUrl,
      });
      if (!decision.allow) return { action: 'deny' };

      let adopted: LiveViewEntry | undefined;
      return {
        action: 'allow',
        outlivesOpener: true,
        overrideBrowserWindowOptions: {
          webPreferences: buildTabWebPreferences(tabSession, pagePreloadPath),
        },
        createWindow: (createOptions) => {
          if (adopted) return adopted.view.webContents;
          const popupCreateOptions = createOptions as Electron.BrowserWindowConstructorOptions & {
            webContents?: Electron.WebContents;
          };
          const activatePopup = shouldActivateNewBrowserTab({
            source: 'popup',
            isProfileWindowWatched: isProfileWindowWatched(profile.key),
            openerTabId: tabId,
            activeTabId: activeTabByProfile.get(profile.key),
          });
          adopted = createTab(profile, target, activatePopup, {
            openerTabId: tabId,
            webContents: popupCreateOptions.webContents,
            webPreferences: popupCreateOptions.webPreferences,
            referrer,
            postBody,
          });
          return adopted.view.webContents;
        },
      };
    });

    if (activate || !activeTabByProfile.has(profile.key)) activeTabByProfile.set(profile.key, tabId);
    if (!popup?.webContents) {
      const safeUrl = isAllowedBrowserViewUrl(url) ? url : 'about:blank';
      const loadOpts: Electron.LoadURLOptions | undefined =
        popup?.referrer || popup?.postBody
          ? {
              ...(popup.referrer ? { httpReferrer: popup.referrer } : {}),
              ...(popup.postBody
                ? {
                    postData: popup.postBody.data,
                    extraHeaders: `content-type: ${popup.postBody.contentType}${popup.postBody.boundary ? `; boundary=${popup.postBody.boundary}` : ''}`,
                  }
                : {}),
            }
          : undefined;
      void wc.loadURL(safeUrl, loadOpts).catch(() => {});
    }

    for (const client of clientsByProfile.get(profile.key) ?? []) {
      if (client.discover) {
        sendWs(client.socket, { method: 'Target.targetCreated', params: { targetInfo: targetInfo(entry) } });
      }
      if (client.autoAttach) client.attach(entry);
    }

    if (profileTabCount(profile.key) > MAX_TABS_PER_PROFILE) void profileCapGuard.evictExcess(profile.key, tabId);
    void evictOverflow(tabId);
    if (visibleProfileKey === profile.key) syncVisibleWindowLayout();
    options?.onStateChanged?.();
    return entry;
  }

  function closeTab(tabId: string) {
    const entry = views.get(tabId);
    if (!entry) {
      dormant.delete(tabId);
      return;
    }
    const orderedIds = profileViews(entry.profileKey).map((v) => v.tabId);
    views.delete(tabId);

    // Detach opener reference from surviving child tabs (`outlivesOpener: true`).
    for (const child of profileViews(entry.profileKey)) {
      if (child.openerTabId === tabId) child.openerTabId = undefined;
    }

    for (const [socket, sessionId] of entry.sessions) {
      sendWs(socket, { method: 'Target.detachedFromTarget', params: { sessionId, targetId: tabId } });
      sendWs(socket, { method: 'Target.targetDestroyed', params: { targetId: tabId } });
    }
    entry.sessions.clear();
    entry.sessionMaps.clear();
    releaseDebugger(entry);
    try {
      visibleWindow?.contentView.removeChildView(entry.view);
    } catch {
      /* ignore */
    }
    try {
      parkingWindow?.contentView.removeChildView(entry.view);
    } catch {
      /* ignore */
    }
    if (!entry.pageClosing && !entry.view.webContents.isDestroyed()) {
      entry.pageClosing = true;
      entry.view.webContents.close({ waitForBeforeUnload: false });
    }
    if (activeTabByProfile.get(entry.profileKey) === tabId) {
      const remainingIds = new Set(profileViews(entry.profileKey).map((v) => v.tabId));
      const nextId = selectNextActiveTabAfterClose(entry, orderedIds, remainingIds);
      if (nextId) activeTabByProfile.set(entry.profileKey, nextId);
      else activeTabByProfile.delete(entry.profileKey);
    }
    if (visibleProfileKey === entry.profileKey) syncVisibleWindowLayout();
    options?.onStateChanged?.();
  }

  function detachDebuggers(profileKey: string) {
    const targetKeys =
      profileKey === '*' ? [...new Set([...clientsByProfile.keys(), ...profilesByKey.keys()])] : [profileKey];
    for (const key of targetKeys) {
      for (const client of [...(clientsByProfile.get(key) ?? [])]) {
        try {
          client.socket.close();
        } catch {
          /* ignore */
        }
      }
      for (const entry of profileViews(key)) {
        entry.sessions.clear();
        entry.sessionMaps.clear();
        releaseDebugger(entry);
      }
    }
  }

  function isActiveVisibleEntry(entry: LiveViewEntry): boolean {
    return visibleProfileKey === entry.profileKey && activeTabByProfile.get(entry.profileKey) === entry.tabId;
  }

  async function evictEntryToDormant(entry: LiveViewEntry): Promise<boolean> {
    if (entry.sessions.size > 0 || !views.has(entry.tabId) || isActiveVisibleEntry(entry)) return false;
    const wc = entry.view.webContents;
    entry.hasUnsentDraft = await probeWebContentsHasUnsentDraft(wc);
    if (
      entry.hasUnsentDraft ||
      disposed ||
      !views.has(entry.tabId) ||
      entry.sessions.size > 0 ||
      isActiveVisibleEntry(entry)
    ) {
      return false;
    }
    dormant.set(entry.tabId, {
      tabId: entry.tabId,
      profileKey: entry.profileKey,
      partition: entry.partition,
      url: wc.isDestroyed() ? entry.fallbackUrl : wc.getURL() || entry.fallbackUrl,
      title: wc.isDestroyed() ? entry.fallbackTitle : wc.getTitle() || entry.fallbackTitle,
    });
    closeTab(entry.tabId);
    return true;
  }

  async function evictOverflow(keepTabId: string): Promise<void> {
    const skipped = new Set<string>();
    while (!disposed && views.size > MAX_LIVE_VIEWS) {
      const candidate = [...views.values()]
        .filter(
          (e) => e.tabId !== keepTabId && !skipped.has(e.tabId) && e.sessions.size === 0 && !isActiveVisibleEntry(e),
        )
        .sort((a, b) => a.lastUsedSeq - b.lastUsedSeq)[0];
      if (!candidate) break;
      if (!(await evictEntryToDormant(candidate))) skipped.add(candidate.tabId);
    }
  }

  let idleSweepRunning = false;
  async function runIdleSweep(): Promise<void> {
    if (disposed || idleSweepRunning) return;
    idleSweepRunning = true;
    try {
      const now = Date.now();
      for (const entry of [...views.values()]) {
        if (disposed || !views.has(entry.tabId) || isActiveVisibleEntry(entry)) continue;
        if (now - entry.lastUsedAt >= IDLE_EVICT_MS && entry.sessions.size === 0) {
          await evictEntryToDormant(entry);
        } else if (
          now - entry.lastUsedAt >= IDLE_THROTTLE_MS &&
          !entry.throttled &&
          !entry.view.webContents.isDestroyed()
        ) {
          entry.hasUnsentDraft = await probeWebContentsHasUnsentDraft(entry.view.webContents);
          if (await throttleIdleWebContents(entry.view.webContents, () => !disposed && views.has(entry.tabId))) {
            entry.throttled = true;
          }
        }
      }
    } finally {
      idleSweepRunning = false;
    }
  }

  const idleTimer = setInterval(() => void runIdleSweep(), 60_000);
  idleTimer.unref();

  function connectCdpClient(socket: WebSocket, profileKey: string) {
    const sessions = new Map<string, { entry: LiveViewEntry; nativeId?: string }>();
    const clientState: ClientState = {
      socket,
      profileKey,
      discover: false,
      autoAttach: false,
      attach: () => '',
      sessions,
    };
    const set = clientsByProfile.get(profileKey) ?? new Set<ClientState>();
    set.add(clientState);
    clientsByProfile.set(profileKey, set);

    const attach = (entry: LiveViewEntry) => {
      const existing = entry.sessions.get(socket);
      if (existing) return existing;
      touch(entry);
      ensureDebugger(entry);
      const sessionId = randomUUID();
      sessions.set(sessionId, { entry });
      entry.sessions.set(socket, sessionId);
      entry.sessionMaps.set(socket, sessions);
      sendWs(socket, {
        method: 'Target.attachedToTarget',
        params: { sessionId, targetInfo: targetInfo(entry), waitingForDebugger: false },
      });
      return sessionId;
    };
    clientState.attach = attach;

    let queue = Promise.resolve();
    socket.on('message', (raw) => {
      queue = queue.then(async () => {
        let req: { id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string };
        try {
          req = JSON.parse(raw.toString()) as typeof req;
        } catch {
          return;
        }
        const { id, method = '', params = {}, sessionId } = req;
        const reply = (result: unknown) => {
          sendWs(socket, { id, result, ...(sessionId ? { sessionId } : {}) });
        };
        const fail = (err: unknown) => {
          sendWs(socket, {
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
            reply({ targetInfos: profileViews(profileKey).map(targetInfo) });
            return;
          }
          if (method === 'Target.setDiscoverTargets') {
            clientState.discover = params.discover === true;
            if (clientState.discover) {
              for (const entry of profileViews(profileKey)) {
                sendWs(socket, { method: 'Target.targetCreated', params: { targetInfo: targetInfo(entry) } });
              }
            }
            reply({});
            return;
          }
          if (method === 'Target.setAutoAttach') {
            clientState.autoAttach = params.autoAttach === true;
            if (clientState.autoAttach) {
              for (const entry of profileViews(profileKey)) {
                if (!entry.sessions.has(socket)) attach(entry);
              }
            }
            reply({});
            return;
          }
          if (method === 'Target.attachToTarget') {
            const entry = views.get(String(params.targetId ?? ''));
            if (!entry || entry.profileKey !== profileKey) throw new Error('Unknown target');
            const attached = attach(entry);
            sendWs(socket, { id, result: { sessionId: attached } });
            return;
          }
          if (method === 'Target.createTarget') {
            const profile = profilesByKey.get(profileKey);
            if (!profile) throw new Error('Unknown browser profile');
            const activate = shouldActivateNewBrowserTab({
              source: 'cdp_agent',
              isProfileWindowWatched: isProfileWindowWatched(profileKey),
            });
            const entry = createTab(profile, typeof params.url === 'string' ? params.url : 'about:blank', activate);
            reply({ targetId: entry.tabId });
            return;
          }
          if (method === 'Target.closeTarget') {
            const targetId = String(params.targetId ?? '');
            const entry = views.get(targetId);
            if (entry && entry.profileKey === profileKey) closeTab(targetId);
            reply({ success: true });
            return;
          }
          if (method === 'Target.activateTarget') {
            const entry = views.get(String(params.targetId ?? ''));
            if (entry && entry.profileKey === profileKey) {
              activeTabByProfile.set(profileKey, entry.tabId);
              touch(entry);
              if (visibleProfileKey === profileKey) syncVisibleWindowLayout();
            }
            reply({});
            return;
          }
          if (method === 'Target.detachFromTarget') {
            const sid = String(params.sessionId ?? '');
            const route = sessions.get(sid);
            if (route) {
              if (route.nativeId) {
                await route.entry.view.webContents.debugger
                  .sendCommand('Target.detachFromTarget', { sessionId: route.nativeId })
                  .catch(() => {});
                sessions.delete(sid);
              } else {
                route.entry.sessions.delete(socket);
                route.entry.sessionMaps.delete(socket);
                for (const [k, v] of [...sessions]) {
                  if (v.entry === route.entry) sessions.delete(k);
                }
                releaseDebugger(route.entry);
              }
            }
            reply({});
            return;
          }
          if (method === 'Target.getTargetInfo') {
            const entry = params.targetId
              ? views.get(String(params.targetId))
              : ((sessionId ? sessions.get(sessionId)?.entry : undefined) ?? profileViews(profileKey)[0]);
            if (!entry || entry.profileKey !== profileKey) throw new Error('Unknown target');
            reply({ targetInfo: targetInfo(entry) });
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
            touch(route.entry);
            ensureDebugger(route.entry);
            const nativeParams = { ...params };
            if (nativeParams.frameId === route.entry.tabId) {
              nativeParams.frameId = route.entry.mainFrameId;
            }
            const res = await route.entry.view.webContents.debugger.sendCommand(method, nativeParams, route.nativeId);
            reply(mapFramePayload(route.entry, method, res));
            return;
          }
          throw new Error(`Unsupported CDP method: ${method}`);
        } catch (error) {
          fail(error);
        }
      });
    });

    socket.on('close', () => {
      for (const entry of profileViews(profileKey)) {
        const removed = entry.sessions.delete(socket);
        entry.sessionMaps.delete(socket);
        if (removed) releaseDebugger(entry);
      }
      sessions.clear();
      set.delete(clientState);
      if (set.size === 0) clientsByProfile.delete(profileKey);
    });
  }

  function handleChromeAction(rawUrl: string) {
    if (!visibleProfileKey) return;
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return;
    }
    const action = parsed.searchParams.get('action') ?? '';
    const profile = profilesByKey.get(visibleProfileKey);
    if (!profile) return;
    const activeId = activeTabByProfile.get(visibleProfileKey);
    const active = activeId ? views.get(activeId) : profileViews(visibleProfileKey)[0];

    if (action === 'back' && active && active.view.webContents.canGoBack()) {
      active.view.webContents.goBack();
    } else if (action === 'forward' && active && active.view.webContents.canGoForward()) {
      active.view.webContents.goForward();
    } else if (action === 'reload' && active) {
      active.view.webContents.reload();
    } else if (action === 'newTab') {
      createTab(profile, 'about:blank', true);
    } else if (action === 'selectTab') {
      const tabId = parsed.searchParams.get('tabId') ?? '';
      if (views.has(tabId)) {
        activeTabByProfile.set(visibleProfileKey, tabId);
        syncVisibleWindowLayout();
      } else {
        const d = dormant.get(tabId);
        if (d && d.profileKey === visibleProfileKey) {
          dormant.delete(tabId);
          createTab(profile, d.url, true);
        }
      }
    } else if (action === 'closeTab') {
      const tabId = parsed.searchParams.get('tabId') ?? '';
      if (tabId) closeTab(tabId);
    } else if (action === 'navigate') {
      const input = (parsed.searchParams.get('url') ?? '').trim();
      const normalized = /^https?:\/\//i.test(input) ? input : `https://${input}`;
      if (isAllowedBrowserViewUrl(normalized)) {
        if (active) {
          void active.view.webContents.loadURL(normalized).catch(() => {});
        } else {
          createTab(profile, normalized, true);
        }
      }
    } else if (action === 'takeover') {
      options?.onTakeoverToggle?.(visibleProfileKey, true);
    } else if (action === 'releaseTakeover') {
      options?.onTakeoverToggle?.(visibleProfileKey, false);
    }
  }

  function listTabs(profileKey: string): BrowserTabSummary[] {
    const activeId = activeTabByProfile.get(profileKey);
    const live = profileViews(profileKey).map((entry): BrowserTabSummary => {
      const wc = entry.view.webContents;
      return {
        tabId: entry.tabId,
        profileKey: entry.profileKey,
        url: wc.isDestroyed() ? entry.fallbackUrl : wc.getURL() || entry.fallbackUrl,
        title: wc.isDestroyed() ? entry.fallbackTitle : wc.getTitle() || entry.fallbackTitle,
        loading: !wc.isDestroyed() && wc.isLoading(),
        canGoBack: !wc.isDestroyed() && wc.canGoBack(),
        canGoForward: !wc.isDestroyed() && wc.canGoForward(),
        active: entry.tabId === activeId,
      };
    });
    const sleeping = [...dormant.values()]
      .filter((d) => d.profileKey === profileKey)
      .map(
        (d): BrowserTabSummary => ({
          tabId: d.tabId,
          profileKey: d.profileKey,
          url: d.url,
          title: d.title,
          loading: false,
          canGoBack: false,
          canGoForward: false,
          active: false,
        }),
      );
    return [...live, ...sleeping];
  }

  return {
    kind: 'electron',
    async getCdpEndpoint(profile) {
      await listeningReady;
      profilesByKey.set(profile.key, profile);
      await configurePartition(profile);
      if (profileViews(profile.key).length === 0) {
        const restored = [...dormant.values()].find((d) => d.profileKey === profile.key);
        if (restored) {
          dormant.delete(restored.tabId);
          createTab(profile, restored.url, true);
        } else {
          createTab(profile, 'about:blank', true);
        }
      }
      for (const [tok, key] of tokens) {
        if (key === profile.key) tokens.delete(tok);
      }
      const token = randomBytes(32).toString('hex');
      tokens.set(token, profile.key);
      return `ws://127.0.0.1:${listenPort}/devtools/browser/${token}`;
    },

    async openWindow(profile, opts) {
      profilesByKey.set(profile.key, profile);
      await configurePartition(profile);
      if (opts?.takeover) takeovers.set(profile.key, opts.takeover);

      if (profileViews(profile.key).length === 0) {
        createTab(profile, opts?.url ?? 'about:blank', true);
      } else if (opts?.url) {
        const activeId = activeTabByProfile.get(profile.key);
        const active = activeId ? views.get(activeId) : profileViews(profile.key)[0];
        if (active && isAllowedBrowserViewUrl(opts.url)) {
          void active.view.webContents.loadURL(opts.url).catch(() => {});
        }
      }

      visibleProfileKey = profile.key;
      if (!visibleWindow || visibleWindow.isDestroyed()) {
        visibleWindow = new BrowserWindow({
          width: 1200,
          height: 820,
          minWidth: 680,
          minHeight: 480,
          title: `TideHand Browser — ${escapeHtml(profile.name)}`,
          titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
          trafficLightPosition: process.platform === 'darwin' ? { x: 14, y: 17 } : undefined,
          webPreferences: {
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
          },
        });
        visibleWindow.webContents.on('will-navigate', (event, target) => {
          if (target.startsWith(CHROME_ACTION_SCHEME)) {
            event.preventDefault();
            handleChromeAction(target);
          }
        });
        visibleWindow.on('resize', () => syncVisibleWindowLayout());
        visibleWindow.on('close', () => {
          // Move all child views back to hidden parking window so cookies and tabs stay alive.
          const park = ensureParkingWindow();
          for (const entry of views.values()) {
            try {
              visibleWindow?.contentView.removeChildView(entry.view);
            } catch {
              /* ignore */
            }
            try {
              park.contentView.addChildView(entry.view);
            } catch {
              /* ignore */
            }
            entry.view.setBounds({ x: 0, y: 0, width: 1280, height: 800 });
            entry.view.setVisible(false);
            entry.view.webContents.setAudioMuted(true);
          }
          visibleProfileKey = null;
          visibleWindow = null;
          options?.onStateChanged?.();
        });
        await visibleWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(buildBrowserChromeHtml())}`);
      } else {
        visibleWindow.setTitle(`TideHand Browser — ${profile.name}`);
      }

      syncVisibleWindowLayout();
      if (visibleWindow.isMinimized()) visibleWindow.restore();
      visibleWindow.show();
      if (opts?.focus !== false) visibleWindow.focus();
      options?.onStateChanged?.();
    },

    notifyTakeoverState(profileKey, state) {
      if (profileKey === '*') {
        for (const key of profilesByKey.keys()) takeovers.set(key, state);
      } else {
        takeovers.set(profileKey, state);
      }
      if (state.active) {
        // Detach CDP relay debuggers while the user interacts manually (e.g. Google Sign-In)
        // so pages never observe an attached DevTools debugger during login.
        detachDebuggers(profileKey);
      }
      pushChromeState();
    },

    detachDebuggers,

    listTabs,

    countLiveTabs(profileKey) {
      return profileViews(profileKey).length;
    },

    activeWindowProfileKey() {
      return visibleWindow && !visibleWindow.isDestroyed() ? visibleProfileKey : null;
    },

    async writeProfileCookies(profile, cookies: NormalizedImportCookie[]) {
      const ses = electronSession.fromPartition(profile.partition, { cache: profile.persistent });
      let written = 0;
      let refused = 0;
      for (const cookie of cookies) {
        const bareDomain = cookie.domain.replace(/^\.+/, '');
        const isHostOnly = !cookie.domain.startsWith('.');
        const protocol = cookie.secure ? 'https' : 'http';
        const url = `${protocol}://${bareDomain}${cookie.path || '/'}`;
        const mapSameSite = (ss?: 'Strict' | 'Lax' | 'None'): 'strict' | 'lax' | 'no_restriction' | undefined => {
          if (ss === 'Strict') return 'strict';
          if (ss === 'Lax') return 'lax';
          if (ss === 'None') return 'no_restriction';
          return undefined;
        };
        const details: Electron.CookiesSetDetails = {
          url,
          name: cookie.name,
          value: cookie.value,
          path: cookie.path || '/',
          secure: cookie.secure,
          httpOnly: cookie.httpOnly,
          ...(isHostOnly ? {} : { domain: cookie.domain }),
          ...(cookie.expires ? { expirationDate: cookie.expires } : {}),
          ...(cookie.sameSite ? { sameSite: mapSameSite(cookie.sameSite) } : {}),
        };
        try {
          await ses.cookies.set(details);
          written++;
        } catch {
          // Retry with HTTPS + relaxed sameSite when initial cookie injection is rejected.
          try {
            await ses.cookies.set({
              ...details,
              url: `https://${bareDomain}${cookie.path || '/'}`,
              secure: details.sameSite === 'no_restriction' ? true : details.secure,
            });
            written++;
          } catch {
            refused++;
          }
        }
      }
      await ses.cookies.flushStore().catch(() => {});
      return { written, refused };
    },

    async clearProfileStorage(profile) {
      const ses = electronSession.fromPartition(profile.partition, { cache: profile.persistent });
      await ses.clearStorageData();
      await ses.clearCache();
    },

    async destroyProfile(profileKey) {
      for (const entry of profileViews(profileKey)) closeTab(entry.tabId);
      for (const [id, d] of [...dormant]) {
        if (d.profileKey === profileKey) dormant.delete(id);
      }
      for (const client of [...(clientsByProfile.get(profileKey) ?? [])]) {
        try {
          client.socket.close();
        } catch {
          /* ignore */
        }
      }
      clientsByProfile.delete(profileKey);
      for (const [tok, key] of [...tokens]) {
        if (key === profileKey) tokens.delete(tok);
      }
      if (visibleProfileKey === profileKey && visibleWindow && !visibleWindow.isDestroyed()) {
        visibleWindow.close();
      }
    },

    async close() {
      disposed = true;
      clearInterval(idleTimer);
      for (const entry of [...views.values()]) closeTab(entry.tabId);
      dormant.clear();
      for (const set of clientsByProfile.values()) {
        for (const c of set) {
          try {
            c.socket.close();
          } catch {
            /* ignore */
          }
        }
      }
      clientsByProfile.clear();
      tokens.clear();
      if (visibleWindow && !visibleWindow.isDestroyed()) visibleWindow.destroy();
      if (parkingWindow && !parkingWindow.isDestroyed()) parkingWindow.destroy();
      visibleWindow = null;
      parkingWindow = null;
      wss.close();
      server.close();
    },
  };
}
