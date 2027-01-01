/**
 * Cross-platform hardware keyboard shortcut registry with LIFO priority handling,
 * security lock blocking, and modal scope tracking.
 *
 * - Security blockers (`appLock`, `forcedUpdate`, etc.) reject all command dispatch
 *   so hardware keys can never bypass biometric lock screens or forced-update gates.
 * - Top-most active overlays (modals, sheets, menus) register last and receive
 *   commands like `escape` first; returning `true` (or `void`) stops propagation,
 *   while returning `false` lets the next active handler process the command.
 * - Active modal scopes let background navigators (such as tab switchers) yield
 *   while a modal is open.
 */

export type TideHandKeyCommandId =
  | 'send'
  | 'search'
  | 'toggleSidebar'
  | 'newSession'
  | 'prevTurn'
  | 'nextTurn'
  | 'toggleOutline'
  | 'tabBots'
  | 'tabFlows'
  | 'tabProjects'
  | 'tabInbox'
  | 'tabSettings'
  | 'saveDoc'
  | 'toggleEditMode'
  | 'closeDocTab'
  | 'historyBack'
  | 'historyForward'
  | 'findInDoc'
  | 'formatBold'
  | 'formatItalic'
  | 'formatInlineCode'
  | 'aiInlineEdit'
  | 'quoteInChat'
  | 'escape';

export const ALL_TIDEHAND_KEY_COMMANDS: readonly TideHandKeyCommandId[] = [
  'send',
  'search',
  'toggleSidebar',
  'newSession',
  'prevTurn',
  'nextTurn',
  'toggleOutline',
  'tabBots',
  'tabFlows',
  'tabProjects',
  'tabInbox',
  'tabSettings',
  'saveDoc',
  'toggleEditMode',
  'closeDocTab',
  'historyBack',
  'historyForward',
  'findInDoc',
  'formatBold',
  'formatItalic',
  'formatInlineCode',
  'aiInlineEdit',
  'quoteInChat',
  'escape',
] as const;

// biome-ignore lint/suspicious/noConfusingVoidType: handlers commonly omit return statements (`return;` / `void`).
export type KeyCommandHandler = () => boolean | void;

interface Registration {
  id: number;
  command: TideHandKeyCommandId;
  handler: KeyCommandHandler;
}

let nextRegistrationId = 1;
const registrations: Registration[] = [];
const activeBlockers = new Set<string>();
let activeModalCount = 0;

export function isTideHandKeyCommandId(value: unknown): value is TideHandKeyCommandId {
  return typeof value === 'string' && (ALL_TIDEHAND_KEY_COMMANDS as readonly string[]).includes(value);
}

/**
 * Sets or clears a named global blocker (e.g. `'appLock'`, `'forcedUpdate'`).
 * While any blocker is active, `dispatchKeyCommand` refuses all commands.
 */
export function setKeyCommandBlocker(key: string, blocked: boolean): void {
  if (blocked) {
    activeBlockers.add(key);
  } else {
    activeBlockers.delete(key);
  }
}

export function isKeyCommandsBlocked(): boolean {
  return activeBlockers.size > 0;
}

/**
 * Tracks open modal/menu overlays so background shortcuts (like Cmd+1..4 tab switches)
 * do not fire underneath a presented sheet or dialog.
 */
export function enterModalKeyScope(): () => void {
  activeModalCount += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeModalCount = Math.max(0, activeModalCount - 1);
  };
}

export function hasActiveModalKeyScope(): boolean {
  return activeModalCount > 0;
}

/**
 * Registers a key-command handler on top of the LIFO stack.
 * Returns an unsubscribe function.
 */
export function subscribeKeyCommand(command: TideHandKeyCommandId, handler: KeyCommandHandler): () => void {
  const entry: Registration = {
    id: nextRegistrationId++,
    command,
    handler,
  };
  registrations.push(entry);
  return () => {
    const idx = registrations.findIndex((item) => item.id === entry.id);
    if (idx >= 0) registrations.splice(idx, 1);
  };
}

/**
 * Dispatches an incoming native hardware keyboard command to the most recently
 * registered active handler for that command.
 * Returns `true` if a handler consumed the command.
 */
export function dispatchKeyCommand(command: TideHandKeyCommandId): boolean {
  if (activeBlockers.size > 0) {
    return false;
  }
  for (let i = registrations.length - 1; i >= 0; i--) {
    const entry = registrations[i];
    if (!entry || entry.command !== command) continue;
    const handled = entry.handler();
    if (handled !== false) {
      return true;
    }
  }
  return false;
}

/** Test-only helper to clear any lingering state between unit tests. */
export function __resetKeyCommandsForTest(): void {
  registrations.length = 0;
  activeBlockers.clear();
  activeModalCount = 0;
}
