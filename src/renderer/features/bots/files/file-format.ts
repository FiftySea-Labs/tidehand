import { insertTrackedMention, reconcileTrackedDraftEdit, type TrackedDraftMention } from '@tidehand/composer-kit';
import { formatCompactBytes } from '@tidehand/i18n';

export type WorkspaceFileSort = 'name' | 'modified' | 'size';

export interface WorkspaceTreeEntry {
  path: string;
  displayPath: string;
  name: string;
  rootLabel: string;
  size: number;
  mtimeMs?: number;
  kind: 'file' | 'directory';
  depth?: number;
  writable?: boolean;
  isRoot?: boolean;
}

export interface WorkspaceMentionPayload {
  kind: 'file' | 'dir';
  relPath: string;
  name: string;
}

export const COMPOSER_FILE_DRAG_MIME = 'application/x-tidehand-workspace-mention';

export function encodeComposerFileDrag(payload: WorkspaceMentionPayload): string {
  return JSON.stringify(payload);
}

export function decodeComposerFileDrag(raw: string): WorkspaceMentionPayload | undefined {
  if (!raw?.trim()) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<WorkspaceMentionPayload>;
    if (
      (parsed.kind === 'file' || parsed.kind === 'dir') &&
      typeof parsed.relPath === 'string' &&
      parsed.relPath.trim().length > 0 &&
      typeof parsed.name === 'string' &&
      parsed.name.trim().length > 0
    ) {
      return {
        kind: parsed.kind,
        relPath: parsed.relPath.trim(),
        name: parsed.name.trim(),
      };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function formatFileBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  return formatCompactBytes(bytes);
}

export function formatFileTimestamp(
  mtimeMs: number | undefined,
  locale: string,
  yesterdayLabel: string,
  nowMs = Date.now(),
): string {
  if (typeof mtimeMs !== 'number' || !Number.isFinite(mtimeMs) || mtimeMs <= 0) return '';
  const date = new Date(mtimeMs);
  const now = new Date(nowMs);
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfYesterday = startOfToday - 86_400_000;
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  if (mtimeMs >= startOfToday && mtimeMs < startOfToday + 86_400_000) {
    return `${hh}:${mm}`;
  }
  if (mtimeMs >= startOfYesterday && mtimeMs < startOfToday) {
    return yesterdayLabel;
  }
  if (date.getFullYear() === now.getFullYear()) {
    try {
      return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(date);
    } catch {
      return `${date.getMonth() + 1}/${date.getDate()}`;
    }
  }
  try {
    return new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'short', day: 'numeric' }).format(date);
  } catch {
    return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`;
  }
}

export function formatFullFileTimestamp(mtimeMs: number | undefined, locale: string): string {
  if (typeof mtimeMs !== 'number' || !Number.isFinite(mtimeMs) || mtimeMs <= 0) return '';
  try {
    return new Intl.DateTimeFormat(locale, {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(mtimeMs));
  } catch {
    return new Date(mtimeMs).toISOString();
  }
}

export function splitDisplayPath(displayPath: string): { base: string; parent: string } {
  const normalized = displayPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const idx = normalized.lastIndexOf('/');
  if (idx < 0) return { base: normalized, parent: '' };
  return {
    base: normalized.slice(idx + 1),
    parent: normalized.slice(0, idx),
  };
}

export function sortWorkspaceEntries<T extends Pick<WorkspaceTreeEntry, 'kind' | 'name' | 'size' | 'mtimeMs'>>(
  entries: readonly T[],
  sortBy: WorkspaceFileSort,
): T[] {
  const copy = [...entries];
  copy.sort((a, b) => {
    const aDir = a.kind === 'directory' ? 0 : 1;
    const bDir = b.kind === 'directory' ? 0 : 1;
    if (aDir !== bDir) return aDir - bDir;
    if (sortBy === 'modified') {
      const diff = (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0);
      if (diff !== 0) return diff;
    } else if (sortBy === 'size' && a.kind === 'file' && b.kind === 'file') {
      const diff = b.size - a.size;
      if (diff !== 0) return diff;
    }
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  });
  return copy;
}

export function validateEntryNameClient(raw: string): 'empty' | 'invalid' | null {
  const trimmed = raw.trim();
  if (!trimmed) return 'empty';
  if (trimmed.length > 255 || trimmed === '.' || trimmed === '..' || /[/\\\0-\x1f\x7f]/.test(trimmed)) {
    return 'invalid';
  }
  return null;
}

/**
 * Returns the `[start, end)` selection range when renaming an entry:
 * selects only the basename stem (excluding the final extension) for regular files,
 * and the entire name for directories or leading-dot filenames like `.gitignore`.
 */
export function renameSelectionRange(name: string, kind: 'file' | 'directory'): [number, number] {
  if (kind === 'directory') return [0, name.length];
  const dot = name.lastIndexOf('.');
  if (dot > 0 && dot < name.length - 1) return [0, dot];
  return [0, name.length];
}

export function prepareExternalMentionRange(
  current: string,
  caret: number,
  selEnd: number,
): { draft: string; start: number; end: number; needsLeadingSpace: boolean } {
  const s = Math.max(0, Math.min(caret, current.length));
  const e = Math.max(s, Math.min(selEnd, current.length));
  const needsLeadingSpace = s > 0 && !/\s$/.test(current.slice(0, s));
  if (!needsLeadingSpace) return { draft: current, start: s, end: e, needsLeadingSpace: false };
  return {
    draft: `${current.slice(0, s)} ${current.slice(e)}`,
    start: s + 1,
    end: s + 1,
    needsLeadingSpace: true,
  };
}

export function applyExternalMentionToDraft(
  current: string,
  tracked: readonly TrackedDraftMention[],
  caret: number,
  selEnd: number,
  ref: { kind: 'file' | 'dir'; id: string; label: string },
) {
  const prep = prepareExternalMentionRange(current, caret, selEnd);
  const nextTracked = prep.needsLeadingSpace ? reconcileTrackedDraftEdit(current, prep.draft, tracked) : tracked;
  return insertTrackedMention(prep.draft, nextTracked, { start: prep.start, end: prep.end }, ref);
}

export function readWorkspaceMentionFromDrop(dataTransfer: DataTransfer | null): WorkspaceMentionPayload | undefined {
  const raw = dataTransfer?.getData(COMPOSER_FILE_DRAG_MIME);
  return raw ? decodeComposerFileDrag(raw) : undefined;
}

export function isWorkspaceMentionDrag(dataTransfer: DataTransfer | null): boolean {
  return Boolean(dataTransfer?.types?.includes(COMPOSER_FILE_DRAG_MIME));
}

export function resolveFileTreeRowPitch(): number {
  if (typeof document === 'undefined') return 31;
  const density = document.documentElement?.dataset?.density;
  if (density === 'compact') return 27;
  if (density === 'spacious') return 35;
  return 31;
}

export function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

/**
 * Builds a directory map from flat `workspace.tree` items (used in remote mode
 * where lazy `workspace.listDir` stays local-only). When multiple approved roots
 * exist (`roots.length > 1`), synthesizes top-level root directory entries under `''`
 * so multi-root remote workspaces render cleanly instead of showing an empty list.
 */
export function buildDirMapFromFlatTree(
  items: readonly WorkspaceTreeEntry[],
  roots: readonly string[] = [],
): Map<string, WorkspaceTreeEntry[]> {
  const map = new Map<string, WorkspaceTreeEntry[]>();
  const seenInBucket = new Map<string, Set<string>>();
  const addToBucket = (dirKey: string, entry: WorkspaceTreeEntry) => {
    let seen = seenInBucket.get(dirKey);
    if (!seen) {
      seen = new Set<string>();
      seenInBucket.set(dirKey, seen);
    }
    if (seen.has(entry.displayPath)) return;
    seen.add(entry.displayPath);
    let bucket = map.get(dirKey);
    if (!bucket) {
      bucket = [];
      map.set(dirKey, bucket);
    }
    bucket.push(entry);
  };

  if (roots.length > 1) {
    for (const label of roots) {
      if (!label) continue;
      addToBucket('', {
        path: '',
        displayPath: label,
        name: label,
        rootLabel: label,
        size: 0,
        kind: 'directory',
        writable: false,
        isRoot: true,
      });
    }
  }

  for (const item of items) {
    const { parent } = splitDisplayPath(item.displayPath);
    addToBucket(parent, item);
  }
  return map;
}
