import { isSafeRelativeProjectFile } from '../../shared/project-window';
import { createSignal, flush, onCleanup } from 'solid-js';
import { isValidExecutorInspectorRoutePath, isValidSettingsRoutePath } from '../../shared/settings-places';
import type { IconName } from '../ui/icons';
import { isCrossRouteTransition, runMainStageTransition } from '../ui/motion/view-transition';

export const workspaceItems = [
  { key: 'bots', icon: 'chat' },
  { key: 'flows', icon: 'checklist' },
  { key: 'schedules', icon: 'calendar' },
  { key: 'runs', icon: 'clock' },
  { key: 'library', icon: 'library' },
  { key: 'inbox', icon: 'inbox' },
] as const satisfies readonly { key: string; icon: IconName }[];

export type EntityKind = 'sessions' | 'bots' | 'flows' | 'projects';

export type SettingsGroupKey = 'preferences' | 'ai' | 'connections' | 'system';
export type SettingsScopeKey = 'host' | 'app';

export const settingsItems = [
  { key: 'models', icon: 'link', group: 'ai', scope: 'host' },
  { key: 'skills', icon: 'sparkles', group: 'ai', scope: 'host' },
  { key: 'mcp', icon: 'plug', group: 'ai', scope: 'host' },
  { key: 'usage', icon: 'chart', group: 'ai', scope: 'host' },
  { key: 'channels', icon: 'chat', group: 'connections', scope: 'host' },
  { key: 'permissions', icon: 'shield', group: 'connections', scope: 'host' },
  { key: 'data', icon: 'database', group: 'system', scope: 'host' },
  { key: 'general', icon: 'settings', group: 'preferences', scope: 'app' },
  { key: 'appearance', icon: 'palette', group: 'preferences', scope: 'app' },
  { key: 'notifications', icon: 'bell', group: 'preferences', scope: 'app' },
  { key: 'shortcuts', icon: 'keyboard', group: 'preferences', scope: 'app' },
  { key: 'voice', icon: 'mic', group: 'ai', scope: 'app' },
  { key: 'remote', icon: 'devices', group: 'connections', scope: 'app' },
  { key: 'diagnostics', icon: 'terminal', group: 'system', scope: 'app' },
  { key: 'updates', icon: 'download', group: 'system', scope: 'app' },
] as const satisfies readonly { key: string; icon: IconName; group: SettingsGroupKey; scope: SettingsScopeKey }[];

export type SettingsPage = 'overview' | (typeof settingsItems)[number]['key'] | 'routes' | 'runtimes';

/**
 * Resolves the active Desktop Settings page from hash route segments, aliasing
 * legacy `settings/capabilities` routes directly to `mcp`.
 */
export function resolveDesktopSettingsPage(parts: readonly string[]): SettingsPage {
  const section = parts[1];
  if (section === 'overview') return 'overview';
  if (section === 'capabilities') return 'mcp';
  if (section === 'routes' || (section === 'models' && parts[2] === 'routes')) return 'routes';
  if (section === 'runtimes' || (section === 'models' && parts[2] === 'runtimes')) return 'runtimes';
  return settingsItems.find((item) => item.key === section)?.key ?? 'overview';
}

const STATIC_NAV_TARGETS = new Set([
  'home',
  'sessions',
  'inbox',
  'runs',
  'library',
  'schedules',
  'bots',
  'flows',
  'projects',
]);
const ENTITY_NAV_TARGET_RE = /^(?:bots|flows|groups|runs|projects)\/[A-Za-z0-9._:-]{1,128}$/;
const SESSIONS_NAV_TARGET_RE =
  /^sessions\/(?:(?:bot|group)\/[A-Za-z0-9._:-]{1,128}\/[A-Za-z0-9._:-]{1,128}|project\/[A-Za-z0-9._:-]{1,128}\/(?:bot|group)\/[A-Za-z0-9._:-]{1,128}\/[A-Za-z0-9._:-]{1,128})$/;
const PROJECT_FILE_NAV_TARGET_RE = /^projects\/([A-Za-z0-9._:-]{1,128})\?file=(.+)$/;
const PROJECT_SESSION_NAV_TARGET_RE = /^projects\/([A-Za-z0-9._:-]{1,128})\?sessionId=([A-Za-z0-9._:%-]{1,160})$/;
const PROJECT_SETTINGS_NAV_TARGET_RE = /^projects\/([A-Za-z0-9._:%-]{1,160})\?settings=1$/;
const LIBRARY_NAV_TARGET_RE = /^library\/[A-Za-z0-9._:%-]{1,512}$/;
/**
 * Validates and normalizes an internal desktop navigation target received from
 * deep links, notifications, or tray actions so valid entity/operations routes
 * are accepted while malformed or traversal paths are dropped.
 */
export function normalizeDesktopNavigationTarget(raw: string): string | undefined {
  const trimmed = raw.trim().replace(/^#\/?/, '').replace(/^\/+/, '');
  if (!trimmed || trimmed.length > 2048) return undefined;
  let normalized = trimmed === 'attention' ? 'inbox' : trimmed;
  if (normalized === 'capabilities' || normalized.startsWith('capabilities?')) {
    normalized = `settings/mcp${normalized.slice('capabilities'.length)}`;
  } else if (normalized === 'settings/capabilities' || normalized.startsWith('settings/capabilities?')) {
    normalized = `settings/mcp${normalized.slice('settings/capabilities'.length)}`;
  }
  if (STATIC_NAV_TARGETS.has(normalized)) return normalized;
  if (isValidSettingsRoutePath(normalized)) return normalized;
  if (isValidExecutorInspectorRoutePath(normalized)) return normalized;
  if (LIBRARY_NAV_TARGET_RE.test(normalized)) {
    const [, idPart] = normalized.split('/');
    if (idPart && idPart !== '.' && idPart !== '..') return normalized;
  }
  const projectFileMatch = PROJECT_FILE_NAV_TARGET_RE.exec(normalized);
  if (projectFileMatch) {
    const [, projectId, encodedFile] = projectFileMatch;
    if (projectId && projectId !== '.' && projectId !== '..' && encodedFile && isSafeRelativeProjectFile(encodedFile)) {
      return normalized;
    }
    return undefined;
  }
  const projectSessionMatch = PROJECT_SESSION_NAV_TARGET_RE.exec(normalized);
  if (projectSessionMatch) {
    const [, projectId] = projectSessionMatch;
    if (projectId && projectId !== '.' && projectId !== '..') return normalized;
    return undefined;
  }
  const projectSettingsMatch = PROJECT_SETTINGS_NAV_TARGET_RE.exec(normalized);
  if (projectSettingsMatch) {
    const [, projectId] = projectSettingsMatch;
    if (projectId && projectId !== '.' && projectId !== '..') return normalized;
    return undefined;
  }
  if (trimmed.length <= 200 && ENTITY_NAV_TARGET_RE.test(normalized)) {
    const [, idPart] = normalized.split('/');
    if (idPart && idPart !== '.' && idPart !== '..') return normalized;
  }
  if (trimmed.length <= 400 && SESSIONS_NAV_TARGET_RE.test(normalized)) {
    const segments = normalized.split('/');
    if (segments.every((seg) => seg && seg !== '.' && seg !== '..')) return normalized;
  }
  return undefined;
}

export function href(path: string) {
  return `#/${path}`;
}

const routeSubscribers = new Set<() => void>();
let routePreloader: ((path: string) => Promise<unknown> | undefined) | undefined;

export function registerRoutePreloader(preloader: (path: string) => Promise<unknown> | undefined) {
  routePreloader = preloader;
}

function notifyRouteSubscribers() {
  for (const subscriber of routeSubscribers) {
    subscriber();
  }
}

async function preloadRouteBounded(path: string, timeoutMs = 150): Promise<void> {
  const pending = routePreloader?.(path);
  if (!pending) return;
  try {
    await Promise.race([
      pending.catch(() => undefined),
      new Promise<void>((resolve) => {
        setTimeout(resolve, timeoutMs);
      }),
    ]);
  } catch {
    // Never block navigation if a chunk preload rejects.
  }
}

export type BeforeNavigateGuard = (targetPath: string, proceed: () => void) => boolean;

const beforeNavigateGuards = new Set<BeforeNavigateGuard>();
let hashLinkListenerAttached = false;

function handleDocumentHashLinkClick(event: MouseEvent) {
  if (
    beforeNavigateGuards.size === 0 ||
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  ) {
    return;
  }
  const target = event.target;
  if (!(target instanceof Element)) return;
  const anchor = target.closest('a[href^="#/"]');
  if (!anchor) return;
  const rawHref = anchor.getAttribute('href');
  if (!rawHref?.startsWith('#/') || rawHref === window.location.hash) return;
  const nextPath = rawHref.slice(2);
  const proceed = () => go(nextPath, { bypassGuards: true });
  for (const guard of beforeNavigateGuards) {
    if (guard(nextPath, proceed)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
  }
}

function syncHashLinkListener() {
  if (typeof document === 'undefined') return;
  if (beforeNavigateGuards.size > 0 && !hashLinkListenerAttached) {
    document.addEventListener('click', handleDocumentHashLinkClick, true);
    hashLinkListenerAttached = true;
  } else if (beforeNavigateGuards.size === 0 && hashLinkListenerAttached) {
    document.removeEventListener('click', handleDocumentHashLinkClick, true);
    hashLinkListenerAttached = false;
  }
}

/**
 * Registers a navigation guard invoked before `go()` or native `<a href="#/...">` clicks
 * mutate the hash. Returning `true` intercepts navigation until the guard explicitly invokes `proceed()`.
 */
export function registerBeforeNavigateGuard(guard: BeforeNavigateGuard): () => void {
  beforeNavigateGuards.add(guard);
  syncHashLinkListener();
  return () => {
    beforeNavigateGuards.delete(guard);
    syncHashLinkListener();
  };
}

export function go(path: string, options?: { replace?: boolean; bypassGuards?: boolean }) {
  const nextHash = href(path);
  if (
    !options?.bypassGuards &&
    beforeNavigateGuards.size > 0 &&
    typeof window !== 'undefined' &&
    window.location.hash !== nextHash
  ) {
    const proceed = () => go(path, { ...options, bypassGuards: true });
    for (const guard of beforeNavigateGuards) {
      if (guard(path, proceed)) return;
    }
  }
  const applyLocation = () => {
    if (options?.replace && typeof window !== 'undefined' && typeof window.history?.replaceState === 'function') {
      window.history.replaceState(
        window.history.state,
        '',
        `${window.location.pathname}${window.location.search}${nextHash}`,
      );
    } else {
      window.location.hash = nextHash;
    }
    notifyRouteSubscribers();
  };
  if (typeof window !== 'undefined' && isCrossRouteTransition(window.location.hash, path)) {
    runMainStageTransition(async () => {
      await preloadRouteBounded(path);
      applyLocation();
      flush();
    });
    return;
  }
  applyLocation();
}

export function createRoute() {
  const decodeSeg = (seg: string) => {
    try {
      return decodeURIComponent(seg);
    } catch {
      return seg;
    }
  };
  const readRoute = () => (location.hash.slice(1).split('?')[0] ?? '').split('/').filter(Boolean).map(decodeSeg);
  const [parts, setParts] = createSignal(readRoute());
  const update = () => {
    const next = readRoute();
    setParts((prev) => (prev.length === next.length && prev.every((seg, i) => seg === next[i]) ? prev : next));
  };
  routeSubscribers.add(update);
  window.addEventListener('hashchange', update);
  onCleanup(() => {
    routeSubscribers.delete(update);
    window.removeEventListener('hashchange', update);
  });
  return parts;
}
