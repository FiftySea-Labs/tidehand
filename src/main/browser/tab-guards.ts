import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { validateBrowserUrl } from './safety';

/**
 * Tab focus-stealing prevention, view security preferences, and unsent form-draft
 * eviction guards for Electron `WebContentsView` browser profiles.
 */

export const UNSENT_DRAFT_PROBE_TIMEOUT_MS = 400;
export const TIDEHAND_DRAFT_PROBE_WORLD_ID = 947;

const lastKnownUnsentDraftByContents = new WeakMap<object, boolean>();

export function escapeBrowserChromeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function isAllowedBrowserViewUrl(rawUrl: string): boolean {
  if (!rawUrl || rawUrl === 'about:blank') return true;
  try {
    validateBrowserUrl(rawUrl, []);
    return true;
  } catch {
    return false;
  }
}

export function isAllowedBrowserPermission(permission: string): boolean {
  return permission === 'clipboard-sanitized-write' || permission === 'storage-access';
}

export function resolveBrowserPagePreloadPath(dirName: string | undefined): string | undefined {
  const candidates: string[] = [];
  if (typeof dirName === 'string' && dirName) {
    candidates.push(join(dirName, 'browser-page-preload.cjs'));
    candidates.push(join(dirName, '..', '..', 'out', 'main', 'browser-page-preload.cjs'));
  }
  candidates.push(join(process.cwd(), 'out', 'main', 'browser-page-preload.cjs'));
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

export function resolveBrowserServiceWorkerPreloadPath(dirName: string | undefined): string | undefined {
  const candidates: string[] = [];
  if (typeof dirName === 'string' && dirName) {
    candidates.push(join(dirName, 'browser-sw-preload.cjs'));
    candidates.push(join(dirName, '..', '..', 'out', 'main', 'browser-sw-preload.cjs'));
  }
  candidates.push(join(process.cwd(), 'out', 'main', 'browser-sw-preload.cjs'));
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

export interface ServiceWorkerPreloadSessionLike {
  getPreloadScripts?: () => ReadonlyArray<{ type?: string; filePath?: string }>;
  registerPreloadScript?: (script: { type: 'service-worker'; filePath: string }) => string | void;
}

/**
 * Registers the zero-IPC Service Worker preload script once per Electron session
 * partition (deduplicated via `getPreloadScripts()`), silencing background App Badge APIs.
 */
export function registerBrowserServiceWorkerPreload(
  ses: ServiceWorkerPreloadSessionLike | undefined,
  swPreloadPath: string | undefined,
): boolean {
  if (!ses || !swPreloadPath || typeof ses.registerPreloadScript !== 'function') return false;
  try {
    const existing = typeof ses.getPreloadScripts === 'function' ? ses.getPreloadScripts() : [];
    if (existing.some((entry) => entry.type === 'service-worker' && entry.filePath === swPreloadPath)) {
      return false;
    }
    ses.registerPreloadScript({ type: 'service-worker', filePath: swPreloadPath });
    return true;
  } catch {
    // Ignore when Electron runtime version or partition rejects SW preload registration.
    return false;
  }
}

export function buildTabWebPreferences(sessionObj: Electron.Session, preloadPath?: string): Electron.WebPreferences {
  return {
    session: sessionObj,
    nodeIntegration: false,
    nodeIntegrationInWorker: false,
    // Electron requires `nodeIntegrationInSubFrames: true` (with `nodeIntegration: false`,
    // `sandbox: true`, and `contextIsolation: true`) so the zero-IPC page preload also
    // runs inside same-origin and cross-origin subframes.
    nodeIntegrationInSubFrames: Boolean(preloadPath),
    contextIsolation: true,
    sandbox: true,
    webSecurity: true,
    allowRunningInsecureContent: false,
    backgroundThrottling: false,
    webviewTag: false,
    plugins: false,
    navigateOnDragDrop: false,
    ...(preloadPath ? { preload: preloadPath } : {}),
  };
}

/**
 * Decides whether a newly created browser tab should immediately take foreground focus.
 * User-initiated tabs always activate; background agent CDP tabs and popups from non-active
 * tabs stay in the background whenever the user is actively watching that profile window.
 */
export function shouldActivateNewBrowserTab(params: {
  source: 'user' | 'cdp_agent' | 'popup';
  isProfileWindowWatched: boolean;
  openerTabId?: string;
  activeTabId?: string;
}): boolean {
  if (params.source === 'user') return true;
  if (params.source === 'cdp_agent') return !params.isProfileWindowWatched;
  return !params.isProfileWindowWatched || (Boolean(params.openerTabId) && params.openerTabId === params.activeTabId);
}

/**
 * Self-contained DOM check detecting non-search unsent text drafts inside visible editable
 * fields (`textarea`, text-like `input`, and `contenteditable` editors).
 */
export const UNSENT_FORM_DRAFT_PROBE_SCRIPT = `(() => {
  const ZW_RE = /[\\u200B-\\u200D\\uFEFF]/g;
  const SEARCH_HINT_RE = /\\b(?:search|query|filter|find)\\b|\\u641c\\u7d22|\\u68c0\\u7d22/i;
  const IGNORED_INPUT_TYPES = new Set([
    'search', 'hidden', 'password', 'checkbox', 'radio', 'submit',
    'button', 'reset', 'file', 'range', 'color', 'image',
  ]);
  const clean = (s) => (typeof s === 'string' ? s.replace(ZW_RE, '').trim() : '');
  const isVisible = (el) => {
    if (!el || el.disabled || el.readOnly) return false;
    const style = window.getComputedStyle(el);
    if (!style || style.display === 'none' || style.visibility === 'hidden') return false;
    return el.getClientRects().length > 0;
  };
  const isSearchField = (el) => {
    if (!el) return false;
    const role = (el.getAttribute('role') || '').toLowerCase();
    if (role === 'searchbox') return true;
    if (typeof el.closest === 'function' && el.closest('[role="search"], form[role="search"]')) return true;
    const attrs = [
      el.getAttribute('type'),
      el.getAttribute('name'),
      el.getAttribute('id'),
      el.getAttribute('aria-label'),
      el.getAttribute('placeholder'),
    ].filter(Boolean).join(' ');
    return SEARCH_HINT_RE.test(attrs);
  };
  for (const ta of document.querySelectorAll('textarea')) {
    if (!isVisible(ta) || isSearchField(ta)) continue;
    const val = clean(ta.value);
    if (val.length > 0 && ta.value !== ta.defaultValue) return true;
  }
  for (const inp of document.querySelectorAll('input')) {
    const type = (inp.getAttribute('type') || 'text').toLowerCase();
    if (IGNORED_INPUT_TYPES.has(type)) continue;
    if (!isVisible(inp) || isSearchField(inp)) continue;
    const val = clean(inp.value);
    if (val.length > 0 && inp.value !== inp.defaultValue) return true;
  }
  for (const ed of document.querySelectorAll('[contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]')) {
    if (!isVisible(ed) || isSearchField(ed)) continue;
    const val = clean(ed.innerText || ed.textContent || '');
    if (val.length > 0) return true;
  }
  return false;
})()`;

export interface DraftProbeWebContentsLike {
  isDestroyed: () => boolean;
  executeJavaScript: (code: string, userGesture?: boolean) => Promise<unknown>;
  executeJavaScriptInIsolatedWorld?: (
    worldId: number,
    scripts: Array<{ code: string }>,
    userGesture?: boolean,
  ) => Promise<unknown>;
}

/**
 * Probes a tab's `webContents` in an isolated V8 world with a short timeout to see if it holds
 * unsent user drafts. Caches the last known good probe result so throttled/timed-out pages retain
 * their prior draft protection state rather than silently dropping drafts.
 */
export async function probeWebContentsHasUnsentDraft(
  webContents: DraftProbeWebContentsLike | undefined,
  timeoutMs = UNSENT_DRAFT_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  if (!webContents || webContents.isDestroyed()) return false;
  const cached = lastKnownUnsentDraftByContents.get(webContents) ?? false;
  const TIMEOUT_SENTINEL = Symbol('draft_probe_timeout');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const evalPromise =
      typeof webContents.executeJavaScriptInIsolatedWorld === 'function'
        ? Promise.resolve(
            webContents.executeJavaScriptInIsolatedWorld(
              TIDEHAND_DRAFT_PROBE_WORLD_ID,
              [{ code: UNSENT_FORM_DRAFT_PROBE_SCRIPT }],
              false,
            ),
          )
        : Promise.resolve(webContents.executeJavaScript(UNSENT_FORM_DRAFT_PROBE_SCRIPT, false));

    const result = await Promise.race<unknown>([
      evalPromise.catch(() => TIMEOUT_SENTINEL),
      new Promise<typeof TIMEOUT_SENTINEL>((resolve) => {
        timer = setTimeout(() => resolve(TIMEOUT_SENTINEL), timeoutMs);
        timer.unref?.();
      }),
    ]);
    if (result === TIMEOUT_SENTINEL) {
      return cached;
    }
    const hasDraft = result === true;
    lastKnownUnsentDraftByContents.set(webContents, hasDraft);
    return hasDraft;
  } catch {
    // Preserve last known draft state when evaluation throws unexpectedly.
    return cached;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export interface EvictableTabCandidate {
  tabId: string;
  lastUsedSeq: number;
  hasUnsentDraft?: boolean;
  isEligible: () => boolean;
  probeUnsentDraft: (timeoutMs: number) => Promise<boolean>;
}

/**
 * Selects the oldest idle tab candidate that passes a live bounded unsent-draft probe,
 * skipping any tab that currently holds unsent form input or became ineligible mid-probe.
 */
export async function pickEvictableTabWithDraftProbe<T extends EvictableTabCandidate>(
  candidates: readonly T[],
  timeoutMs = UNSENT_DRAFT_PROBE_TIMEOUT_MS,
): Promise<T | undefined> {
  const ordered = [...candidates].filter((c) => c.isEligible()).sort((a, b) => a.lastUsedSeq - b.lastUsedSeq);
  for (const candidate of ordered) {
    if (!candidate.isEligible()) continue;
    const hasDraft = await candidate.probeUnsentDraft(timeoutMs);
    candidate.hasUnsentDraft = hasDraft;
    if (hasDraft || !candidate.isEligible()) continue;
    return candidate;
  }
  return undefined;
}

export interface ProfileCapEvictionView {
  tabId: string;
  lastUsedSeq: number;
  hasUnsentDraft?: boolean;
  sessions: { size: number };
  view: { webContents: Pick<Electron.WebContents, 'isDestroyed' | 'executeJavaScript'> };
}

/**
 * Evicts excess idle tabs for a browser profile above `maxTabs`, probing live
 * unsent form drafts with a bounded timeout before closing each victim.
 */
export async function evictExcessProfileTabsWithDraftProbe(params: {
  profileKey: string;
  keepTabId: string;
  maxTabs: number;
  inFlight: Set<string>;
  isDisposed: () => boolean;
  getTabCount: () => number;
  getViews: () => ProfileCapEvictionView[];
  hasView: (tabId: string) => boolean;
  getActiveTabId: () => string | undefined;
  closeTab: (tabId: string) => void;
  timeoutMs?: number;
}): Promise<void> {
  const {
    profileKey,
    keepTabId,
    maxTabs,
    inFlight,
    isDisposed,
    getTabCount,
    getViews,
    hasView,
    getActiveTabId,
    closeTab,
  } = params;
  if (isDisposed() || inFlight.has(profileKey)) return;
  inFlight.add(profileKey);
  try {
    while (!isDisposed() && getTabCount() > maxTabs) {
      const candidates = getViews()
        .filter((v) => v.tabId !== keepTabId)
        .map((v) => ({
          tabId: v.tabId,
          lastUsedSeq: v.lastUsedSeq,
          hasUnsentDraft: v.hasUnsentDraft,
          isEligible: () => !isDisposed() && hasView(v.tabId) && v.sessions.size === 0 && v.tabId !== getActiveTabId(),
          probeUnsentDraft: async (timeoutMs: number) => {
            const hasDraft = await probeWebContentsHasUnsentDraft(v.view.webContents, timeoutMs);
            v.hasUnsentDraft = hasDraft;
            return hasDraft;
          },
        }));
      const victim = await pickEvictableTabWithDraftProbe(
        candidates,
        params.timeoutMs ?? UNSENT_DRAFT_PROBE_TIMEOUT_MS,
      );
      if (!victim) break;
      closeTab(victim.tabId);
    }
  } finally {
    inFlight.delete(profileKey);
  }
}

export function hasEvictableIdleProfileTab(
  views: readonly Pick<ProfileCapEvictionView, 'tabId' | 'hasUnsentDraft' | 'sessions'>[],
  activeTabId: string | undefined,
): boolean {
  return views.some((v) => v.sessions.size === 0 && v.tabId !== activeTabId && !v.hasUnsentDraft);
}

export function createProfileTabCapGuard(deps: {
  maxTabs: number;
  isDisposed: () => boolean;
  getTabCount: (profileKey: string) => number;
  getViews: (profileKey: string) => ProfileCapEvictionView[];
  hasView: (tabId: string) => boolean;
  getActiveTabId: (profileKey: string) => string | undefined;
  closeTab: (tabId: string) => void;
}) {
  const inFlight = new Set<string>();
  const evictExcess = (profileKey: string, keepTabId: string) =>
    evictExcessProfileTabsWithDraftProbe({
      profileKey,
      keepTabId,
      maxTabs: deps.maxTabs,
      inFlight,
      isDisposed: deps.isDisposed,
      getTabCount: () => deps.getTabCount(profileKey),
      getViews: () => deps.getViews(profileKey),
      hasView: deps.hasView,
      getActiveTabId: () => deps.getActiveTabId(profileKey),
      closeTab: deps.closeTab,
    });
  return {
    evictExcess,
    effectiveTabCountForPopup(profileKey: string, openerTabId: string): number {
      const count = deps.getTabCount(profileKey);
      const canEvict =
        count >= deps.maxTabs && hasEvictableIdleProfileTab(deps.getViews(profileKey), deps.getActiveTabId(profileKey));
      if (canEvict) void evictExcess(profileKey, openerTabId);
      return canEvict ? count - 1 : count;
    },
  };
}

/**
 * Returns true when the given browser profile's visible takeover window is currently
 * shown and not minimized, meaning background agent tabs should not steal focus.
 */
export function isBrowserWindowWatched(
  win: Pick<Electron.BrowserWindow, 'isDestroyed' | 'isVisible' | 'isMinimized'> | null,
  visibleProfileKey: string | null,
  profileKey: string,
): boolean {
  return Boolean(
    win &&
      !win.isDestroyed() &&
      visibleProfileKey === profileKey &&
      (typeof win.isVisible !== 'function' || win.isVisible()) &&
      (typeof win.isMinimized !== 'function' || !win.isMinimized()),
  );
}
