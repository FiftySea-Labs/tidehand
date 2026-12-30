import type { SessionHubDensity, SessionHubGroupBy } from '@tidehand/composer-kit';

export interface SessionsViewPrefs {
  groupBy: SessionHubGroupBy;
  density: SessionHubDensity;
  includeAutomation: boolean;
}

const PREFS_STORAGE_KEY = 'tidehand.sessionsHubPrefs.v1';

export function readSessionsPrefs(): SessionsViewPrefs {
  try {
    const raw = localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return { groupBy: 'workspace', density: 'comfortable', includeAutomation: false };
    const parsed = JSON.parse(raw) as Partial<SessionsViewPrefs>;
    return {
      groupBy:
        parsed.groupBy === 'entity' || parsed.groupBy === 'timeline' || parsed.groupBy === 'workspace'
          ? parsed.groupBy
          : 'workspace',
      density: parsed.density === 'compact' ? 'compact' : 'comfortable',
      includeAutomation: parsed.includeAutomation === true,
    };
  } catch {
    return { groupBy: 'workspace', density: 'comfortable', includeAutomation: false };
  }
}

export function writeSessionsPrefs(prefs: SessionsViewPrefs): void {
  try {
    localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage errors.
  }
}

export function readCollapsedGroups(hostId: string): Set<string> {
  try {
    const raw = localStorage.getItem(`tidehand.sessionsCollapsed:${hostId}`);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.filter((v): v is string => typeof v === 'string')) : new Set();
  } catch {
    return new Set();
  }
}

export function writeCollapsedGroups(hostId: string, set: ReadonlySet<string>): void {
  try {
    localStorage.setItem(`tidehand.sessionsCollapsed:${hostId}`, JSON.stringify([...set]));
  } catch {
    // Ignore storage errors.
  }
}
