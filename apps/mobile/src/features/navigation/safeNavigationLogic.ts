import type { Href } from 'expo-router';

export interface SafeBackRouterLike {
  canGoBack: () => boolean;
  back: () => void;
  replace: (href: Href) => void;
}

export const MAX_PROJECT_FILE_STACK_DEPTH = 8;
export const DEFAULT_PUSH_GUARD_TIMEOUT_MS = 600;

/**
 * Navigates back safely when stack history exists, or replaces to a deterministic
 * domain fallback route when cold-launched at stack depth 1 (`canGoBack() === false`).
 */
export function goBackGuarded(router: SafeBackRouterLike, fallbackHref: Href): 'back' | 'replace' {
  if (router.canGoBack()) {
    router.back();
    return 'back';
  }
  router.replace(fallbackHref);
  return 'replace';
}

export interface PushGuardController {
  canPush: (nowMs?: number) => boolean;
  markPushed: (nowMs?: number) => void;
  reset: () => void;
}

/**
 * Pure state machine guarding against duplicate rapid taps pushing the same
 * stack screen twice before native transition completes.
 */
export function createPushGuardController(timeoutMs = DEFAULT_PUSH_GUARD_TIMEOUT_MS): PushGuardController {
  let lockedAt: number | null = null;
  return {
    canPush(nowMs = Date.now()) {
      if (lockedAt === null) return true;
      if (nowMs - lockedAt >= timeoutMs) {
        lockedAt = null;
        return true;
      }
      return false;
    },
    markPushed(nowMs = Date.now()) {
      lockedAt = nowMs;
    },
    reset() {
      lockedAt = null;
    },
  };
}

export type ProjectFileNavMode = 'noop' | 'push' | 'replace';

function normalizeRelPath(raw: string | null | undefined): string {
  return (raw ?? '').trim().replace(/^\/+|\/+$/g, '');
}

/**
 * Decides whether opening `nextRelPath` from a project file viewer should
 * no-op (same file), replace (sibling switch or max stack depth reached),
 * or push a new native stack entry (linked note / wiki link / companion note).
 */
export function resolveProjectFileNavigationMode(params: {
  currentRelPath?: string | null;
  nextRelPath: string;
  source: 'workbench' | 'sibling' | 'link';
  stackDepth?: number;
  maxDepth?: number;
}): ProjectFileNavMode {
  const cur = normalizeRelPath(params.currentRelPath);
  const next = normalizeRelPath(params.nextRelPath);
  if (!next) return 'noop';
  if (cur && cur === next) return 'noop';
  if (params.source === 'sibling') return 'replace';
  const depth = Number.isFinite(params.stackDepth) ? (params.stackDepth as number) : 1;
  const maxDepth = params.maxDepth ?? MAX_PROJECT_FILE_STACK_DEPTH;
  if (params.source === 'link' && depth >= maxDepth) return 'replace';
  return 'push';
}

export interface ProjectFileRouteParams {
  projectId: string;
  relPath: string;
  createNotes?: boolean;
  focusNew?: boolean;
  targetPage?: number;
  targetLine?: number;
  targetLineEnd?: number;
  stackDepth?: number;
}

/**
 * Builds the canonical Expo Router href for the phone immersive project file screen.
 */
export function buildProjectFileHref(params: ProjectFileRouteParams): Href {
  const query = new URLSearchParams();
  query.set('relPath', params.relPath);
  if (params.createNotes) query.set('createNotes', '1');
  if (params.focusNew) query.set('focusNew', '1');
  if (typeof params.targetPage === 'number' && params.targetPage >= 1) {
    query.set('targetPage', String(Math.floor(params.targetPage)));
  }
  if (typeof params.targetLine === 'number' && params.targetLine >= 1) {
    query.set('targetLine', String(Math.floor(params.targetLine)));
  }
  if (typeof params.targetLineEnd === 'number' && params.targetLineEnd >= 1) {
    query.set('targetLineEnd', String(Math.floor(params.targetLineEnd)));
  }
  if (typeof params.stackDepth === 'number' && params.stackDepth >= 1) {
    query.set('stackDepth', String(Math.floor(params.stackDepth)));
  }
  return `/projects/${encodeURIComponent(params.projectId)}/file?${query.toString()}` as Href;
}
