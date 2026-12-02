/**
 * Cross-platform hardware keyboard shortcut registry with LIFO priority handling.
 *
 * Top-most active overlays (modals, sheets, menus) register last and receive
 * commands like `escape` first; returning `true` (or `void`) stops propagation,
 * while returning `false` lets the next active handler process the command.
 */

export type TideHandKeyCommandId =
  | 'send'
  | 'search'
  | 'toggleSidebar'
  | 'newSession'
  | 'tabBots'
  | 'tabFlows'
  | 'tabInbox'
  | 'tabSettings'
  | 'escape';

export const ALL_TIDEHAND_KEY_COMMANDS: readonly TideHandKeyCommandId[] = [
  'send',
  'search',
  'toggleSidebar',
  'newSession',
  'tabBots',
  'tabFlows',
  'tabInbox',
  'tabSettings',
  'escape',
] as const;

export type KeyCommandHandler = () => boolean | void;

interface Registration {
  id: number;
  command: TideHandKeyCommandId;
  handler: KeyCommandHandler;
}

let nextRegistrationId = 1;
const registrations: Registration[] = [];

export function isTideHandKeyCommandId(value: unknown): value is TideHandKeyCommandId {
  return typeof value === 'string' && (ALL_TIDEHAND_KEY_COMMANDS as readonly string[]).includes(value);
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

/** Test-only helper to clear any lingering handlers between unit tests. */
export function __resetKeyCommandsForTest(): void {
  registrations.length = 0;
}
