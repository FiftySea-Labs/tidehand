import { candidateRecencyKey, type MentionKind } from '@tidehand/composer-kit';

const STORAGE_KEY = 'tidehand.composer.mentionRecency.v1';
const MAX_ENTRIES = 80;

export function loadMentionRecency(): Record<string, number> {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

export function recordMentionUsage(kind: MentionKind, id: string): Record<string, number> {
  const current = loadMentionRecency();
  current[candidateRecencyKey({ kind, id })] = Date.now();
  const entries = Object.entries(current)
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_ENTRIES);
  const pruned = Object.fromEntries(entries);
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(pruned));
  } catch {
    // Ignore storage quota errors cleanly.
  }
  return pruned;
}
