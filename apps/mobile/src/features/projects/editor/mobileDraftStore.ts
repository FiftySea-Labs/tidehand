import type { KeyValueStorage } from '@tidehand/remote-protocol';

export interface MobileStoredProjectDraft {
  key: string;
  hostId: string;
  projectId: string;
  relPath: string;
  draft: string;
  baseSha256: string;
  updatedAt: number;
}

export interface SimpleLineDiffHunk {
  kind: 'context' | 'added' | 'removed';
  line: string;
}

const DRAFT_STORAGE_KEY = 'tidehand:mobile:project-drafts:v1';
const MAX_MOBILE_DRAFT_BYTES = 512 * 1024;
const MAX_MOBILE_DRAFTS = 20;
const MOBILE_DRAFT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

let boundStorage: KeyValueStorage | null = null;
const memoryDrafts = new Map<string, MobileStoredProjectDraft>();
let hydratedFromStorage = false;

function makeKey(hostId: string, projectId: string, relPath: string): string {
  return `${hostId.trim() || 'default'}::${projectId}::${relPath}`;
}

export function bindMobileProjectDraftStorage(storage: KeyValueStorage): void {
  boundStorage = storage;
  hydratedFromStorage = false;
}

async function ensureHydrated(): Promise<void> {
  if (hydratedFromStorage || !boundStorage) return;
  hydratedFromStorage = true;
  try {
    const raw = await boundStorage.getItem(DRAFT_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as MobileStoredProjectDraft[];
    if (!Array.isArray(parsed)) return;
    const now = Date.now();
    for (const item of parsed) {
      if (
        item &&
        typeof item.key === 'string' &&
        typeof item.draft === 'string' &&
        now - item.updatedAt <= MOBILE_DRAFT_TTL_MS
      ) {
        memoryDrafts.set(item.key, item);
      }
    }
  } catch {
    // Ignore corrupted storage payloads.
  }
}

async function persistAll(): Promise<void> {
  if (!boundStorage) return;
  try {
    const now = Date.now();
    const alive = [...memoryDrafts.values()]
      .filter((d) => now - d.updatedAt <= MOBILE_DRAFT_TTL_MS)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_MOBILE_DRAFTS);
    memoryDrafts.clear();
    for (const item of alive) memoryDrafts.set(item.key, item);
    await boundStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(alive));
  } catch {
    // Ignore storage quota errors.
  }
}

export async function loadMobileProjectDraft(
  hostId: string,
  projectId: string,
  relPath: string,
): Promise<MobileStoredProjectDraft | null> {
  await ensureHydrated();
  const key = makeKey(hostId, projectId, relPath);
  const entry = memoryDrafts.get(key);
  if (!entry) return null;
  if (Date.now() - entry.updatedAt > MOBILE_DRAFT_TTL_MS) {
    memoryDrafts.delete(key);
    await persistAll();
    return null;
  }
  return entry;
}

export async function saveMobileProjectDraft(params: {
  hostId: string;
  projectId: string;
  relPath: string;
  draft: string;
  baseSha256: string;
}): Promise<boolean> {
  if (params.draft.length * 2 > MAX_MOBILE_DRAFT_BYTES) return false;
  await ensureHydrated();
  const key = makeKey(params.hostId, params.projectId, params.relPath);
  memoryDrafts.set(key, {
    key,
    hostId: params.hostId.trim() || 'default',
    projectId: params.projectId,
    relPath: params.relPath,
    draft: params.draft,
    baseSha256: params.baseSha256,
    updatedAt: Date.now(),
  });
  await persistAll();
  return true;
}

export async function deleteMobileProjectDraft(hostId: string, projectId: string, relPath: string): Promise<void> {
  await ensureHydrated();
  const key = makeKey(hostId, projectId, relPath);
  if (memoryDrafts.delete(key)) {
    await persistAll();
  }
}

export async function clearMobileProjectDrafts(hostId?: string): Promise<void> {
  await ensureHydrated();
  if (!hostId) {
    memoryDrafts.clear();
  } else {
    const scope = hostId.trim() || 'default';
    for (const [k, item] of memoryDrafts.entries()) {
      if (item.hostId === scope) memoryDrafts.delete(k);
    }
  }
  await persistAll();
}

/**
 * Compact, zero-dependency line-level diff for the Mobile Conflict Resolution Sheet.
 * Uses bounded LCS on line arrays (gracefully caps huge files to prefix/suffix diffing).
 */
export function computeSimpleLineDiff(diskContent: string, localContent: string, maxLines = 240): SimpleLineDiffHunk[] {
  const a = diskContent.split(/\r?\n/);
  const b = localContent.split(/\r?\n/);

  if (a.length + b.length > maxLines * 2) {
    const out: SimpleLineDiffHunk[] = [];
    const maxLen = Math.min(Math.max(a.length, b.length), maxLines);
    for (let i = 0; i < maxLen; i++) {
      if (a[i] === b[i]) {
        if (a[i] !== undefined) out.push({ kind: 'context', line: a[i]! });
      } else {
        if (a[i] !== undefined) out.push({ kind: 'removed', line: a[i]! });
        if (b[i] !== undefined) out.push({ kind: 'added', line: b[i]! });
      }
    }
    return out;
  }

  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }

  const out: SimpleLineDiffHunk[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      out.push({ kind: 'context', line: a[i]! });
      i += 1;
      j += 1;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      out.push({ kind: 'removed', line: a[i]! });
      i += 1;
    } else {
      out.push({ kind: 'added', line: b[j]! });
      j += 1;
    }
  }
  while (i < m) out.push({ kind: 'removed', line: a[i++]! });
  while (j < n) out.push({ kind: 'added', line: b[j++]! });
  return out;
}

export type MobileDraftFrontmatterVal = string | string[] | number | boolean;

function formatYamlScalar(val: MobileDraftFrontmatterVal): string {
  if (typeof val === 'boolean' || typeof val === 'number') return String(val);
  if (Array.isArray(val)) {
    return `[${val.map((item) => (/[,\[\]#:"]/.test(item) ? JSON.stringify(item) : item)).join(', ')}]`;
  }
  return /[:#\n"'\[\]{}]|^\s|\s$/.test(val) ? JSON.stringify(val) : val;
}

/**
 * Zero-dependency lossless frontmatter patcher for in-memory Mobile Markdown drafts so editing
 * Properties while `dirty === true` never writes out-of-band to disk or triggers `FILE_CONFLICT`.
 */
export function patchMobileDraftFrontmatter(
  content: string,
  patch: Record<string, MobileDraftFrontmatterVal | null>,
): string {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  let fmLines: string[] = [];
  let body = content;
  if (content.startsWith('---\n') || content.startsWith('---\r\n')) {
    const close = content.slice(3).match(/\r?\n---(?=\r?\n|$)/);
    if (close && close.index !== undefined) {
      const start = content.startsWith('---\r\n') ? 5 : 4;
      const blockEnd = 3 + close.index;
      const after = blockEnd + close[0].length;
      const bodyStart =
        content.slice(after, after + 2) === '\r\n'
          ? after + 2
          : content.slice(after, after + 1) === '\n'
            ? after + 1
            : after;
      fmLines = content.slice(start, blockEnd).split(/\r?\n/);
      body = content.slice(bodyStart);
    }
  }

  for (const [key, value] of Object.entries(patch)) {
    if (!/^[a-zA-Z0-9_.-]+$/.test(key)) continue;
    const keyRe = new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:(?:\\s|$)`);
    const existingIdx = fmLines.findIndex((line) => keyRe.test(line));
    // Remove any indented YAML list items belonging to an existing key.
    if (existingIdx >= 0) {
      let endIdx = existingIdx + 1;
      while (endIdx < fmLines.length && /^\s+-\s/.test(fmLines[endIdx] ?? '')) endIdx += 1;
      if (value === null || (Array.isArray(value) && value.length === 0)) {
        fmLines.splice(existingIdx, endIdx - existingIdx);
      } else {
        fmLines.splice(existingIdx, endIdx - existingIdx, `${key}: ${formatYamlScalar(value)}`);
      }
    } else if (value !== null && !(Array.isArray(value) && value.length === 0)) {
      fmLines.push(`${key}: ${formatYamlScalar(value)}`);
    }
  }

  const nonEmpty = fmLines.filter((l) => l.trim().length > 0);
  if (nonEmpty.length === 0) return body;
  return `---${eol}${fmLines.join(eol)}${eol}---${eol}${body}`;
}

export function parseMobileDraftFrontmatter(content: string): Record<string, MobileDraftFrontmatterVal> | undefined {
  if (!content.startsWith('---\n') && !content.startsWith('---\r\n')) return undefined;
  const close = content.slice(3).match(/\r?\n---(?=\r?\n|$)/);
  if (!close || close.index === undefined) return undefined;
  const start = content.startsWith('---\r\n') ? 5 : 4;
  const lines = content.slice(start, 3 + close.index).split(/\r?\n/);
  const out: Record<string, MobileDraftFrontmatterVal> = {};
  let currentListKey: string | null = null;
  for (const line of lines) {
    if (/^\s*#/.test(line) || !line.trim()) continue;
    const listItem = line.match(/^\s+-\s+(.+)$/);
    if (listItem?.[1] && currentListKey) {
      const existing = Array.isArray(out[currentListKey]) ? (out[currentListKey] as string[]) : [];
      existing.push(listItem[1].trim().replace(/^["']|["']$/g, ''));
      out[currentListKey] = existing;
      continue;
    }
    const kv = line.match(/^([a-zA-Z0-9_.-]+):\s*(.*)$/);
    if (!kv?.[1]) continue;
    const key = kv[1];
    const raw = (kv[2] ?? '').trim();
    currentListKey = null;
    if (!raw) {
      currentListKey = key;
      out[key] = [];
    } else if (raw.startsWith('[') && raw.endsWith(']')) {
      out[key] = raw
        .slice(1, -1)
        .split(',')
        .map((s) => s.trim().replace(/^["']|["']$/g, ''))
        .filter(Boolean);
    } else if (raw === 'true' || raw === 'false') {
      out[key] = raw === 'true';
    } else if (/^-?\d+(?:\.\d+)?$/.test(raw)) {
      out[key] = Number(raw);
    } else {
      out[key] = raw.replace(/^["']|["']$/g, '');
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function showMobileUnsavedAlert(params: {
  Alert: {
    alert: (
      title: string,
      message?: string,
      buttons?: Array<{ text?: string; style?: 'default' | 'cancel' | 'destructive'; onPress?: () => void }>,
    ) => void;
  };
  title: string;
  message: string;
  stayLabel: string;
  discardLabel: string;
  saveAndLeaveLabel: string;
  onDiscard: () => void;
  onSaveAndLeave?: () => void;
}): void {
  params.Alert.alert(params.title, params.message, [
    { text: params.stayLabel, style: 'cancel' },
    { text: params.discardLabel, style: 'destructive', onPress: params.onDiscard },
    ...(params.onSaveAndLeave ? [{ text: params.saveAndLeaveLabel, onPress: params.onSaveAndLeave }] : []),
  ]);
}
