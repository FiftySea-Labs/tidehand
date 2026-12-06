export const SIDEBAR_WIDTH_STORAGE_KEY = 'tidehand.sidebarWidth';
export const SIDEBAR_MIN_WIDTH = 210;
export const SIDEBAR_MAX_WIDTH = 420;
export const SIDEBAR_DEFAULT_WIDTH = 256;
export const SIDEBAR_KEYBOARD_STEP = 16;

export const AVATAR_SEEN_STORAGE_KEY = 'tidehand.avatarSeenAt.v1';
export const AVATAR_SEEN_TTL_MS = 60 * 60 * 1000;

export function clampSidebarWidth(value: number): number {
  return Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, Math.round(value)));
}

export function readStoredSidebarWidth(storage?: Pick<Storage, 'getItem'>): number | null {
  try {
    const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined);
    const raw = store?.getItem(SIDEBAR_WIDTH_STORAGE_KEY);
    if (!raw) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? clampSidebarWidth(parsed) : null;
  } catch {
    return null;
  }
}

export function writeStoredSidebarWidth(next: number | null, storage?: Pick<Storage, 'setItem' | 'removeItem'>): void {
  try {
    const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined);
    if (!store) return;
    if (next === null) store.removeItem(SIDEBAR_WIDTH_STORAGE_KEY);
    else store.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(clampSidebarWidth(next)));
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
}

export function computeKeyboardSidebarWidth(
  key: string,
  currentWidth: number,
): { handled: boolean; nextWidth: number | null } {
  if (key === 'ArrowLeft') {
    return { handled: true, nextWidth: clampSidebarWidth(currentWidth - SIDEBAR_KEYBOARD_STEP) };
  }
  if (key === 'ArrowRight') {
    return { handled: true, nextWidth: clampSidebarWidth(currentWidth + SIDEBAR_KEYBOARD_STEP) };
  }
  if (key === 'Home') {
    return { handled: true, nextWidth: null };
  }
  return { handled: false, nextWidth: currentWidth };
}

export function readPersistedAvatarSeenAt(
  nowMs = Date.now(),
  storage?: Pick<Storage, 'getItem'>,
): ReadonlyMap<string, number> {
  try {
    const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined);
    const raw = store?.getItem(AVATAR_SEEN_STORAGE_KEY);
    if (!raw) return new Map();
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return new Map();
    const cutoff = nowMs - AVATAR_SEEN_TTL_MS;
    const map = new Map<string, number>();
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v) && v >= cutoff) map.set(k, v);
    }
    return map;
  } catch {
    return new Map();
  }
}

export function persistAvatarSeenAt(
  map: ReadonlyMap<string, number>,
  nowMs = Date.now(),
  storage?: Pick<Storage, 'setItem'>,
): void {
  try {
    const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined);
    if (!store) return;
    const cutoff = nowMs - AVATAR_SEEN_TTL_MS;
    const obj: Record<string, number> = {};
    for (const [k, v] of map.entries()) {
      if (v >= cutoff) obj[k] = v;
    }
    store.setItem(AVATAR_SEEN_STORAGE_KEY, JSON.stringify(obj));
  } catch {
    // Ignore storage unavailability.
  }
}
