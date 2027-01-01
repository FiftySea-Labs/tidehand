import type { ProjectActiveSelection, ProjectChatMode } from './live-types';

export const EXPANDED_CHAT_PREF_KEY = 'tidehand.project.expandedChatMode.v1';

const recentlyDeletedProjectIds = new Set<string>();

export function lastActiveProjectStorageKey(host?: {
  hostId?: string;
  effectiveAcl?: { principalId?: string };
}): string {
  const hostId = host?.hostId ?? 'local';
  const principal = host?.effectiveAcl?.principalId ?? 'owner';
  return `tidehand.project.lastActive.v1:${hostId}:${principal}`;
}

export function markProjectDeletedInSession(
  projectId: string,
  host?: { hostId?: string; effectiveAcl?: { principalId?: string } },
): void {
  recentlyDeletedProjectIds.add(projectId);
  try {
    const key = lastActiveProjectStorageKey(host);
    if (globalThis.localStorage?.getItem(key) === projectId) {
      globalThis.localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage errors.
  }
}

export function isProjectRecentlyDeletedInSession(projectId: string): boolean {
  return recentlyDeletedProjectIds.has(projectId);
}

export function reconcileRecentlyDeletedProjects(liveIds: ReadonlySet<string>): void {
  for (const id of [...recentlyDeletedProjectIds]) {
    if (!liveIds.has(id)) recentlyDeletedProjectIds.delete(id);
  }
}

export function readPreferredExpandedChatMode(): 'split' | 'floating' {
  try {
    const raw = globalThis.localStorage?.getItem(EXPANDED_CHAT_PREF_KEY);
    if (raw === 'floating' || raw === 'split') return raw;
  } catch {
    // Ignore storage errors.
  }
  return 'split';
}

export function writePreferredExpandedChatMode(mode: 'split' | 'floating'): void {
  try {
    globalThis.localStorage?.setItem(EXPANDED_CHAT_PREF_KEY, mode);
  } catch {
    // Ignore storage errors.
  }
}

export function resolveExpandedProjectChatMode(hasSecondary = false): 'split' | 'floating' {
  if (hasSecondary) return 'floating';
  return readPreferredExpandedChatMode();
}

export function readingChatMode(
  mode: ProjectChatMode,
  next: ProjectActiveSelection | undefined,
  previous?: ProjectActiveSelection,
): ProjectChatMode {
  if (!next) return 'full';
  if (!previous || mode === 'full') return 'minimized';
  return mode;
}

export function chatWithDocuments(mode: ProjectChatMode, secondary: boolean): ProjectChatMode {
  return secondary && mode === 'split' ? 'floating' : mode;
}
