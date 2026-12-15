/**
 * Shared contracts for Desktop Global Shortcuts, Top Status Island, and Floating Mini Dock.
 * Pure TypeScript (zero Electron or DOM dependencies) so main, preload, and renderer share one source of truth.
 */

export type OverlayKind = 'island' | 'mini-dock';

export type OverlayRiskLevel = 'low' | 'medium' | 'high';

export type OverlayActionableKind = 'attention_approval' | 'attention_input' | 'browser_handoff' | 'model_switch_offer';

export interface OverlayActiveRunSummary {
  runId: string;
  executorKind: 'bot' | 'flow';
  executorId: string;
  executorName: string;
  sessionId?: string;
  stepSummary?: string;
  startedAt: number;
}

export interface OverlayActionableItem {
  id: string;
  kind: OverlayActionableKind;
  title: string;
  subtitle?: string;
  riskLevel: OverlayRiskLevel;
  botId?: string;
  sessionId?: string;
  flowId?: string;
  runId?: string;
  approvalId?: string;
  expectedVersion?: number;
  route: string;
}

export interface OverlayStateSnapshot {
  statusIslandEnabled: boolean;
  islandPinned: boolean;
  islandExpanded: boolean;
  miniDockOpen: boolean;
  activeHostId: string;
  activeHostName?: string;
  activeRunCount: number;
  actionableCount: number;
  activeRunSummaries: OverlayActiveRunSummary[];
  actionableItems: OverlayActionableItem[];
  updatedAt: number;
}

export type GlobalShortcutId = 'summonQuickDock' | 'toggleStatusIsland';

export const GLOBAL_SHORTCUT_IDS: readonly GlobalShortcutId[] = ['summonQuickDock', 'toggleStatusIsland'];

export const GLOBAL_SHORTCUT_DEFAULTS: Readonly<Record<GlobalShortcutId, string | null>> = {
  summonQuickDock: 'Mod+Shift+Space',
  toggleStatusIsland: null,
};

export interface GlobalShortcutsStatus {
  registered: GlobalShortcutId[];
  failed: GlobalShortcutId[];
  platformSupported: boolean;
  unsupportedReason?: string;
  recording: boolean;
}

export type GlobalShortcutValidationReason = 'missing_modifier' | 'os_reserved' | 'invalid_format';

export interface GlobalShortcutValidationResult {
  valid: boolean;
  reason?: GlobalShortcutValidationReason;
  accelerator?: string;
}

export function isGlobalShortcutId(id: string): id is GlobalShortcutId {
  return id === 'summonQuickDock' || id === 'toggleStatusIsland';
}

const MODIFIER_CANONICAL_MAP: Record<string, 'Mod' | 'Ctrl' | 'Alt' | 'Shift' | 'Super'> = {
  mod: 'Mod',
  cmdorctrl: 'Mod',
  commandorcontrol: 'Mod',
  cmd: 'Mod',
  command: 'Mod',
  meta: 'Mod',
  ctrl: 'Ctrl',
  control: 'Ctrl',
  alt: 'Alt',
  option: 'Alt',
  shift: 'Shift',
  super: 'Super',
};

const MODIFIER_ORDER = ['Mod', 'Ctrl', 'Alt', 'Shift', 'Super'] as const;

const RESERVED_NORMALIZED_CHORDS = new Set([
  'mod+q',
  'mod+w',
  'mod+h',
  'mod+m',
  'mod+tab',
  'mod+shift+tab',
  'mod+space',
  'alt+tab',
  'alt+shift+tab',
  'alt+f4',
  'ctrl+alt+delete',
  'ctrl+alt+del',
  'ctrl+shift+escape',
  'ctrl+shift+esc',
]);

const SPECIAL_KEY_MAP: Record<string, string> = {
  ' ': 'Space',
  space: 'Space',
  spacebar: 'Space',
  tab: 'Tab',
  enter: 'Return',
  return: 'Return',
  escape: 'Escape',
  esc: 'Escape',
  backspace: 'Backspace',
  delete: 'Delete',
  del: 'Delete',
  arrowup: 'Up',
  up: 'Up',
  arrowdown: 'Down',
  down: 'Down',
  arrowleft: 'Left',
  left: 'Left',
  arrowright: 'Right',
  right: 'Right',
};

function normalizeKeyToken(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (SPECIAL_KEY_MAP[lower]) return SPECIAL_KEY_MAP[lower];
  if (/^f([1-9]|1[0-9]|2[0-4])$/i.test(trimmed)) return trimmed.toUpperCase();
  if (trimmed.length === 1) {
    const code = trimmed.charCodeAt(0);
    if (code >= 33 && code <= 126) return trimmed.toUpperCase();
    return null;
  }
  return null;
}

function parseGlobalChordParts(chord: string): { modifiers: string[]; key: string } | null {
  const rawParts = chord
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean);
  if (rawParts.length === 0) return null;

  const modifiers = new Set<string>();
  let key: string | null = null;
  for (let i = 0; i < rawParts.length; i += 1) {
    const token = rawParts[i]!;
    const mod = MODIFIER_CANONICAL_MAP[token.toLowerCase()];
    if (mod && i < rawParts.length - 1) {
      modifiers.add(mod);
      continue;
    }
    if (i === rawParts.length - 1 && !mod) {
      key = normalizeKeyToken(token);
      continue;
    }
    return null;
  }
  if (!key) return null;

  const orderedModifiers = MODIFIER_ORDER.filter((m) => modifiers.has(m));
  return { modifiers: orderedModifiers, key };
}

/**
 * Returns true if the chord includes at least one primary modifier (`Mod`, `Ctrl`, `Alt`, or `Super`).
 * Shift alone is rejected for global shortcuts so normal typing is never intercepted.
 */
export function hasGlobalShortcutModifier(chord: string): boolean {
  const parsed = parseGlobalChordParts(chord);
  if (!parsed) return false;
  return parsed.modifiers.some((m) => m === 'Mod' || m === 'Ctrl' || m === 'Alt' || m === 'Super');
}

/**
 * Returns true if the chord collides with an OS-reserved system shortcut
 * (e.g. `Cmd+Q`, `Cmd+Tab`, `Cmd+Space`, `Alt+Tab`, `Alt+F4`).
 */
export function isReservedGlobalShortcut(chord: string): boolean {
  const parsed = parseGlobalChordParts(chord);
  if (!parsed) return false;
  const canonical = [...parsed.modifiers, parsed.key].join('+').toLowerCase();
  return RESERVED_NORMALIZED_CHORDS.has(canonical);
}

/**
 * Validates a user-configured global shortcut chord and converts it into an
 * Electron `globalShortcut` accelerator string (`Mod` -> `CommandOrControl`).
 */
export function validateGlobalShortcutChord(chord: string | null): GlobalShortcutValidationResult {
  if (chord === null) return { valid: true };
  if (typeof chord !== 'string' || !chord.trim() || chord.trim().length > 40) {
    return { valid: false, reason: 'invalid_format' };
  }
  const parsed = parseGlobalChordParts(chord);
  if (!parsed) {
    return { valid: false, reason: 'invalid_format' };
  }
  if (!parsed.modifiers.some((m) => m === 'Mod' || m === 'Ctrl' || m === 'Alt' || m === 'Super')) {
    return { valid: false, reason: 'missing_modifier' };
  }
  const canonical = [...parsed.modifiers, parsed.key].join('+').toLowerCase();
  if (RESERVED_NORMALIZED_CHORDS.has(canonical)) {
    return { valid: false, reason: 'os_reserved' };
  }

  const electronParts = parsed.modifiers.map((m) => {
    if (m === 'Mod') return 'CommandOrControl';
    if (m === 'Ctrl') return 'Control';
    return m;
  });
  electronParts.push(parsed.key);
  return { valid: true, accelerator: electronParts.join('+') };
}

/**
 * Normalizes a TideHand shortcut chord into an Electron globalShortcut accelerator,
 * returning `null` if invalid, modifier-less, or OS-reserved.
 */
export function normalizeGlobalAccelerator(chord: string): string | null {
  const res = validateGlobalShortcutChord(chord);
  return res.valid && res.accelerator ? res.accelerator : null;
}

/**
 * Resolves `#overlay/island` or `#overlay/mini-dock` from a window hash string.
 */
export function parseOverlayHashRoute(hash: string): OverlayKind | null {
  const cleaned = hash.replace(/^#\/?/, '').split('?')[0]?.trim().toLowerCase();
  if (cleaned === 'overlay/island') return 'island';
  if (cleaned === 'overlay/mini-dock') return 'mini-dock';
  return null;
}
