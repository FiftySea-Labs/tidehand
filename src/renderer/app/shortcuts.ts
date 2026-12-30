import type { DesktopStaticKey, DesktopTranslate } from '@tidehand/i18n/desktop';
import { createSignal } from 'solid-js';

export const PROJECT_SHORTCUTS = [
  { id: 'projectQuickOpen', labelKey: 'desktop.projects.quickOpen', defaultChord: 'Mod+P', scope: 'project' },
  { id: 'projectSearchBody', labelKey: 'desktop.projects.searchBody', defaultChord: 'Mod+Shift+F', scope: 'project' },
  { id: 'projectMarkdown', labelKey: 'desktop.projects.projectMarkdown', defaultChord: null, scope: 'project' },
  { id: 'projectDuplicate', labelKey: 'desktop.projects.moduleDuplicate', defaultChord: null, scope: 'project' },
  { id: 'projectClipboard', labelKey: 'desktop.projects.moduleClipboard', defaultChord: null, scope: 'project' },
  { id: 'projectChoose', labelKey: 'desktop.projects.projectChoose', defaultChord: null, scope: 'project' },
  { id: 'projectPrevious', labelKey: 'desktop.projects.projectPrevious', defaultChord: null, scope: 'project' },
  { id: 'projectReopen', labelKey: 'desktop.projects.projectReopen', defaultChord: null, scope: 'project' },
  { id: 'projectWorksets', labelKey: 'desktop.projects.projectWorksets', defaultChord: null, scope: 'project' },
] as const;
export type ProjectShortcutId = (typeof PROJECT_SHORTCUTS)[number]['id'];

export type AppShortcutId =
  | ProjectShortcutId
  | 'search'
  | 'openInbox'
  | 'openSettings'
  | 'toggleSidebar'
  | 'toggleInspector'
  | 'newItem'
  | 'newConversation'
  | 'findInChat'
  | 'switchHost'
  | 'toggleTerminal'
  | 'summonQuickDock'
  | 'toggleStatusIsland'
  | 'screenAsk';
export type ShortcutOverrides = Record<string, string | null>;

export interface AppShortcutDefinition {
  id: AppShortcutId;
  labelKey: DesktopStaticKey;
  defaultChord: string | null;
  scope?: 'app' | 'global' | 'project';
}

export const APP_SHORTCUT_DEFINITIONS: readonly AppShortcutDefinition[] = [
  { id: 'search', labelKey: 'desktop.nav.shortcut.search', defaultChord: 'Mod+K' },
  { id: 'openInbox', labelKey: 'desktop.nav.shortcut.openInbox', defaultChord: 'Mod+Shift+I' },
  { id: 'openSettings', labelKey: 'desktop.nav.shortcut.openSettings', defaultChord: 'Mod+,' },
  { id: 'toggleSidebar', labelKey: 'desktop.nav.shortcut.toggleSidebar', defaultChord: 'Mod+\\' },
  { id: 'toggleInspector', labelKey: 'desktop.nav.shortcut.toggleInspector', defaultChord: 'Mod+I' },
  { id: 'newItem', labelKey: 'desktop.nav.shortcut.newItem', defaultChord: 'Mod+N' },
  { id: 'newConversation', labelKey: 'desktop.nav.shortcut.newConversation', defaultChord: 'Mod+Shift+O' },
  { id: 'findInChat', labelKey: 'desktop.nav.shortcut.findInChat', defaultChord: 'Mod+F' },
  { id: 'switchHost', labelKey: 'desktop.nav.shortcut.switchHost', defaultChord: 'Mod+Shift+H' },
  { id: 'toggleTerminal', labelKey: 'desktop.nav.shortcut.toggleTerminal', defaultChord: 'Mod+`' },
  {
    id: 'summonQuickDock',
    labelKey: 'desktop.nav.shortcut.summonQuickDock',
    defaultChord: 'Mod+Shift+Space',
    scope: 'global',
  },
  {
    id: 'toggleStatusIsland',
    labelKey: 'desktop.nav.shortcut.toggleStatusIsland',
    defaultChord: null,
    scope: 'global',
  },
  {
    id: 'screenAsk',
    labelKey: 'desktop.nav.shortcut.screenAsk',
    defaultChord: 'Alt+Shift+S',
    scope: 'global',
  },
  ...PROJECT_SHORTCUTS,
];

const STORAGE_KEY = 'tidehand:shortcuts';

function readLocalOverrides(): ShortcutOverrides {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as ShortcutOverrides) : {};
  } catch {
    return {};
  }
}

const [overrides, setOverridesSignal] = createSignal<ShortcutOverrides>(
  typeof window === 'undefined' ? {} : readLocalOverrides(),
);

export function syncShortcutOverrides(next: ShortcutOverrides | undefined): void {
  const normalized = next && typeof next === 'object' ? { ...next } : {};
  setOverridesSignal(normalized);
  try {
    if (Object.keys(normalized).length === 0) window.localStorage.removeItem(STORAGE_KEY);
    else window.localStorage.setItem(STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // Ignore storage quota errors.
  }
}

export function useShortcutOverrides() {
  return overrides;
}

export function resolveShortcutChord(id: AppShortcutId, map: ShortcutOverrides = overrides()): string | null {
  if (Object.hasOwn(map, id)) return map[id] ?? null;
  return APP_SHORTCUT_DEFINITIONS.find((def) => def.id === id)?.defaultChord ?? null;
}

const CODE_TO_KEY: Record<string, string> = {
  Backslash: '\\',
  BracketLeft: '[',
  BracketRight: ']',
  Comma: ',',
  Period: '.',
  Slash: '/',
  Minus: '-',
  Equal: '=',
  Semicolon: ';',
  Quote: "'",
  Backquote: '`',
};

/**
 * Resolves a stable ASCII key name from a keyboard event.
 * Falls back to `event.code` when macOS Option/Alt produces dead or accented characters (e.g. `å`).
 */
export function normalizeEventKey(event: Pick<KeyboardEvent, 'key' | 'code' | 'altKey'>): string | null {
  const key = event.key;
  if (key === 'Meta' || key === 'Control' || key === 'Shift' || key === 'Alt' || key === 'Escape') {
    return null;
  }
  const code = event.code ?? '';
  if (key === ' ' || code === 'Space') return 'Space';
  if (event.altKey || key === 'Dead' || (key.length === 1 && key.charCodeAt(0) > 127)) {
    if (/^Key([A-Z])$/.test(code)) return code.slice(3);
    if (/^Digit([0-9])$/.test(code)) return code.slice(5);
    if (CODE_TO_KEY[code]) return CODE_TO_KEY[code];
  }
  return key.length === 1 ? key.toUpperCase() : key;
}

export function matchesAppShortcut(event: KeyboardEvent, id: AppShortcutId): boolean {
  const chord = resolveShortcutChord(id);
  if (!chord) return false;
  const parts = chord.split('+').map((p) => p.trim().toLowerCase());
  const keyPart = parts[parts.length - 1];
  if (!keyPart) return false;
  const wantMod = parts.includes('mod');
  const wantShift = parts.includes('shift');
  const wantAlt = parts.includes('alt');
  const hasMod = event.metaKey || event.ctrlKey;
  if (hasMod !== wantMod || event.shiftKey !== wantShift || event.altKey !== wantAlt) return false;
  const normalized = normalizeEventKey(event);
  return event.key.toLowerCase() === keyPart || (normalized !== null && normalized.toLowerCase() === keyPart);
}

export function eventToShortcutChord(
  event: Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'>,
): string | null {
  const normalized = normalizeEventKey(event);
  if (!normalized) return null;
  const hasMod = event.metaKey || event.ctrlKey;
  if (!hasMod && !event.altKey) return null;
  const parts: string[] = [];
  if (hasMod) parts.push('Mod');
  if (event.shiftKey) parts.push('Shift');
  if (event.altKey) parts.push('Alt');
  parts.push(normalized);
  return parts.join('+');
}

/**
 * Returns another shortcut definition that already resolves to the same chord, if any.
 */
export function findShortcutConflict(
  id: AppShortcutId,
  chord: string,
  map: ShortcutOverrides = overrides(),
): AppShortcutDefinition | undefined {
  const target = chord.trim().toLowerCase();
  if (!target) return undefined;
  return APP_SHORTCUT_DEFINITIONS.find((def) => {
    if (def.id === id) return false;
    const resolved = resolveShortcutChord(def.id, map);
    return resolved !== null && resolved.trim().toLowerCase() === target;
  });
}

export function formatShortcutDisplay(chord: string | null, t: DesktopTranslate): string {
  if (!chord) return t('desktop.nav.disabled');
  const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);
  return chord
    .split('+')
    .map((part) => {
      if (part === 'Mod') return isMac ? '⌘' : 'Ctrl';
      if (part === 'Shift') return isMac ? '⇧' : 'Shift';
      if (part === 'Alt') return isMac ? '⌥' : 'Alt';
      return part;
    })
    .join(isMac ? '' : '+');
}
