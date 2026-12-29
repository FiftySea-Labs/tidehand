/**
 * Pure domain rules and persistence helpers for the Desktop primary Activity Rail
 * (default order, drag-and-drop reordering, move in/out of More overflow) and
 * intelligent Context List visibility state machine.
 */

export type CustomizableRailDomain =
  | 'sessions'
  | 'bots'
  | 'flows'
  | 'projects'
  | 'schedules'
  | 'inbox'
  | 'runs'
  | 'library';
export type RailDomain = CustomizableRailDomain | 'settings';

/** Default 6 destinations displayed on the primary Activity Rail in user-confirmed order. */
export const DEFAULT_VISIBLE_RAIL_DOMAINS: readonly CustomizableRailDomain[] = [
  'sessions',
  'bots',
  'flows',
  'projects',
  'schedules',
  'inbox',
];

/** Canonical superset of all customizable rail destinations. */
export const ALL_CUSTOMIZABLE_RAIL_DOMAINS: readonly CustomizableRailDomain[] = [
  'sessions',
  'bots',
  'flows',
  'projects',
  'schedules',
  'inbox',
  'runs',
  'library',
];

export const RAIL_LAYOUT_STORAGE_KEY = 'tidehand.railLayout.v2';
const LEGACY_RAIL_LAYOUT_STORAGE_KEY = 'tidehand.railLayout.v1';

const VALID_CUSTOMIZABLE_SET = new Set<string>(ALL_CUSTOMIZABLE_RAIL_DOMAINS);

export function isCustomizableRailDomain(value: unknown): value is CustomizableRailDomain {
  return typeof value === 'string' && VALID_CUSTOMIZABLE_SET.has(value);
}

/**
 * Checks whether the current visible rail order matches the built-in default exactly.
 */
export function isDefaultRailLayout(visible: readonly CustomizableRailDomain[]): boolean {
  if (visible.length !== DEFAULT_VISIBLE_RAIL_DOMAINS.length) return false;
  return visible.every((domain, idx) => domain === DEFAULT_VISIBLE_RAIL_DOMAINS[idx]);
}

/**
 * Reads the persisted ordered list of visible rail destinations from localStorage.
 * Falls back to `DEFAULT_VISIBLE_RAIL_DOMAINS` when absent, empty, or malformed.
 */
export function readRailVisibleDomains(storage?: Pick<Storage, 'getItem'>): CustomizableRailDomain[] {
  try {
    const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined);
    const rawV2 = store?.getItem(RAIL_LAYOUT_STORAGE_KEY);
    const rawLegacy = rawV2 ? null : store?.getItem(LEGACY_RAIL_LAYOUT_STORAGE_KEY);
    const raw = rawV2 ?? rawLegacy;
    if (!raw) return [...DEFAULT_VISIBLE_RAIL_DOMAINS];
    const parsed = JSON.parse(raw) as unknown;
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { visible?: unknown }).visible)
        ? (parsed as { visible: unknown[] }).visible
        : null;
    if (!list) return [...DEFAULT_VISIBLE_RAIL_DOMAINS];
    const deduped: CustomizableRailDomain[] = [];
    for (const item of list) {
      if (isCustomizableRailDomain(item) && !deduped.includes(item)) {
        deduped.push(item);
      }
    }
    if (deduped.length === 0) return [...DEFAULT_VISIBLE_RAIL_DOMAINS];
    // Seamless v1 -> v2 migration: gently prepend `sessions` (right before `bots` or at index 0)
    // while preserving the user's customized ordering of all other destinations.
    if (!rawV2 && rawLegacy && !deduped.includes('sessions')) {
      const botsIdx = deduped.indexOf('bots');
      if (botsIdx >= 0) deduped.splice(botsIdx, 0, 'sessions');
      else deduped.unshift('sessions');
    }
    return deduped;
  } catch {
    return [...DEFAULT_VISIBLE_RAIL_DOMAINS];
  }
}

/**
 * Persists the ordered visible rail destinations. Removes the storage key when back to defaults.
 */
export function writeRailVisibleDomains(
  next: readonly CustomizableRailDomain[],
  storage?: Pick<Storage, 'setItem' | 'removeItem'>,
): void {
  try {
    const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined);
    if (!store) return;
    const sanitized: CustomizableRailDomain[] = [];
    for (const item of next) {
      if (isCustomizableRailDomain(item) && !sanitized.includes(item)) {
        sanitized.push(item);
      }
    }
    const effective = sanitized.length > 0 ? sanitized : [...DEFAULT_VISIBLE_RAIL_DOMAINS];
    // Always clear legacy v1 key once v2 writes or resets, so resetting to defaults never resurrects v1 on reload.
    store.removeItem(LEGACY_RAIL_LAYOUT_STORAGE_KEY);
    if (isDefaultRailLayout(effective)) {
      store.removeItem(RAIL_LAYOUT_STORAGE_KEY);
    } else {
      store.setItem(RAIL_LAYOUT_STORAGE_KEY, JSON.stringify({ visible: effective }));
    }
  } catch {
    // Ignore storage quota or privacy-mode errors.
  }
}

/**
 * Returns the overflow destinations housed inside the `···` menu in canonical order.
 */
export function resolveRailOverflowDomains(visible: readonly CustomizableRailDomain[]): CustomizableRailDomain[] {
  const visibleSet = new Set(visible);
  return ALL_CUSTOMIZABLE_RAIL_DOMAINS.filter((domain) => !visibleSet.has(domain));
}

/**
 * Reorders a destination within the visible rail OR inserts an overflow destination
 * directly before/after a target visible rail item.
 */
export function reorderRailDomain(
  visible: readonly CustomizableRailDomain[],
  dragged: CustomizableRailDomain,
  target: CustomizableRailDomain,
  position: 'before' | 'after',
): CustomizableRailDomain[] {
  if (dragged === target) return [...visible];
  const withoutDragged = visible.filter((item) => item !== dragged);
  const targetIdx = withoutDragged.indexOf(target);
  if (targetIdx < 0) return [...visible];
  const insertIdx = position === 'before' ? targetIdx : targetIdx + 1;
  const next = [...withoutDragged];
  next.splice(insertIdx, 0, dragged);
  return next;
}

/**
 * Moves a visible rail destination out into the `···` overflow menu.
 * Enforces a minimum of 1 visible destination on the rail so it can never become empty.
 */
export function moveRailDomainToOverflow(
  visible: readonly CustomizableRailDomain[],
  domain: CustomizableRailDomain,
): CustomizableRailDomain[] {
  if (!visible.includes(domain) || visible.length <= 1) return [...visible];
  return visible.filter((item) => item !== domain);
}

/**
 * Moves an overflow destination into the visible rail (appending or inserting at an index).
 */
export function moveRailDomainToVisible(
  visible: readonly CustomizableRailDomain[],
  domain: CustomizableRailDomain,
  insertAtIndex?: number,
): CustomizableRailDomain[] {
  const without = visible.filter((item) => item !== domain);
  if (insertAtIndex === undefined || insertAtIndex < 0 || insertAtIndex >= without.length) {
    return [...without, domain];
  }
  const next = [...without];
  next.splice(insertAtIndex, 0, domain);
  return next;
}

/**
 * Maps a top-level hash route page segment to the active primary rail domain.
 */
export function resolveActiveRailDomain(page: string): RailDomain {
  switch (page) {
    case 'sessions':
      return 'sessions';
    case 'home':
    case 'bots':
    case 'groups':
      return 'bots';
    case 'inbox':
    case 'attention':
      return 'inbox';
    case 'flows':
      return 'flows';
    case 'projects':
      return 'projects';
    case 'schedules':
      return 'schedules';
    case 'runs':
      return 'runs';
    case 'library':
      return 'library';
    case 'settings':
      return 'settings';
    default:
      return 'bots';
  }
}

export type ContextListMode = 'docked' | 'auto-collapsed' | 'hidden';

/**
 * Determines how the secondary Context List pane behaves for the current route:
 * - `docked`: entity list domains (`bots`, `groups`, `flows`, and root `projects` listing).
 * - `auto-collapsed`: inside an active project (`projects/:id`), which owns its own internal rail
 *   so the outer project list auto-collapses by default while staying expandable on demand.
 * - `hidden`: standalone full-stage pages (`inbox`, `schedules`, `runs`, `library`, `settings`).
 */
export function resolveContextListMode(page: string, parts: readonly string[]): ContextListMode {
  switch (page) {
    case 'sessions':
    case 'home':
    case 'bots':
    case 'groups':
    case 'flows':
      return 'docked';
    case 'projects':
      return parts[1] ? 'auto-collapsed' : 'docked';
    case 'inbox':
    case 'attention':
    case 'schedules':
    case 'runs':
    case 'library':
    case 'settings':
      return 'hidden';
    default:
      return 'docked';
  }
}

/**
 * Case-insensitive substring matcher for the inline Context List filter input.
 */
export function matchesSidebarFilter(query: string, fields: readonly (string | undefined | null)[]): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  for (const field of fields) {
    if (field?.toLowerCase().includes(needle)) return true;
  }
  return false;
}
