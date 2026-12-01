/**
 * Persisted anti-loop guard and emergency recovery for mobile OTA updates.
 *
 * Prevents an unbootable or corrupt OTA bundle from trapping a device in an infinite
 * reload loop by persisting attempt counts per `updateId` BEFORE calling `reloadAsync()`.
 */

export const MAX_OTA_RELOAD_ATTEMPTS = 2;
const GUARD_STORAGE_KEY = 'tidehand.mobile.ota.reloadGuard.v1';

export interface KeyValueStoreLike {
  getItem(key: string): string | null | Promise<string | null>;
  setItem(key: string, value: string): void | Promise<void>;
}

interface ReloadGuardState {
  attemptsById: Record<string, number>;
}

export interface OtaReloadGuard {
  isBlocked(updateId: string): Promise<boolean>;
  getAttempts(updateId: string): Promise<number>;
  recordAttempt(updateId: string): Promise<number>;
  markConfirmedGood(updateId: string): Promise<void>;
}

function parseState(raw: string | null): ReloadGuardState {
  if (!raw) return { attemptsById: {} };
  try {
    const parsed = JSON.parse(raw) as Partial<ReloadGuardState>;
    if (!parsed || typeof parsed.attemptsById !== 'object' || !parsed.attemptsById) {
      return { attemptsById: {} };
    }
    const clean: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed.attemptsById)) {
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
        clean[k] = Math.floor(v);
      }
    }
    return { attemptsById: clean };
  } catch {
    return { attemptsById: {} };
  }
}

export function createOtaReloadGuard(storage: KeyValueStoreLike): OtaReloadGuard {
  async function read(): Promise<ReloadGuardState> {
    return parseState(await storage.getItem(GUARD_STORAGE_KEY));
  }

  async function write(state: ReloadGuardState): Promise<void> {
    // Bound stored keys to the most recent 20 update IDs.
    const entries = Object.entries(state.attemptsById).slice(-20);
    await storage.setItem(
      GUARD_STORAGE_KEY,
      JSON.stringify({ attemptsById: Object.fromEntries(entries) }),
    );
  }

  return {
    async getAttempts(updateId: string): Promise<number> {
      const state = await read();
      return state.attemptsById[updateId] ?? 0;
    },

    async isBlocked(updateId: string): Promise<boolean> {
      const state = await read();
      return (state.attemptsById[updateId] ?? 0) >= MAX_OTA_RELOAD_ATTEMPTS;
    },

    async recordAttempt(updateId: string): Promise<number> {
      const state = await read();
      const next = (state.attemptsById[updateId] ?? 0) + 1;
      state.attemptsById[updateId] = next;
      await write(state);
      return next;
    },

    async markConfirmedGood(updateId: string): Promise<void> {
      const state = await read();
      if (state.attemptsById[updateId] !== undefined) {
        delete state.attemptsById[updateId];
        await write(state);
      }
    },
  };
}
