import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { validateBrowserUrl } from './safety';

/**
 * Tab focus-stealing prevention, view security preferences, and unsent form-draft
 * eviction guards for Electron `WebContentsView` browser profiles.
 */

export const UNSENT_DRAFT_PROBE_TIMEOUT_MS = 400;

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

/**
 * Probes a tab's `webContents` with a short timeout to see if it holds unsent user drafts.
 * Fails open (`false`) on timeout or error so hung pages never block idle tab reclamation.
 */
export async function probeWebContentsHasUnsentDraft(
  webContents: Pick<Electron.WebContents, 'isDestroyed' | 'executeJavaScript'> | undefined,
  timeoutMs = UNSENT_DRAFT_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  if (!webContents || webContents.isDestroyed()) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race<unknown>([
      Promise.resolve(webContents.executeJavaScript(UNSENT_FORM_DRAFT_PROBE_SCRIPT, true)).catch(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
        timer.unref?.();
      }),
    ]);
    return result === true;
  } catch {
    return false;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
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
