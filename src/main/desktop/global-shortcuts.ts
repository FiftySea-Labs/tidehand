import {
  GLOBAL_SHORTCUT_DEFAULTS,
  GLOBAL_SHORTCUT_IDS,
  type GlobalShortcutId,
  type GlobalShortcutsStatus,
  validateGlobalShortcutChord,
} from '../../shared/overlay';
import type { ShortcutOverrides } from '../../shared/settings-places';

export interface ElectronGlobalShortcutLike {
  register(accelerator: string, callback: () => void): boolean;
  unregister(accelerator: string): void;
  unregisterAll?(): void;
}

export interface RecordingSenderLike {
  id: number;
  isDestroyed?(): boolean;
  once(event: 'destroyed' | 'render-process-gone', listener: () => void): void;
  removeListener?(event: 'destroyed' | 'render-process-gone', listener: () => void): void;
}

export interface GlobalShortcutManagerOptions {
  globalShortcut: ElectronGlobalShortcutLike;
  onTrigger: (id: GlobalShortcutId) => void;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

/**
 * Detects whether the current Linux session is running under pure Wayland where
 * Electron's `globalShortcut` API cannot intercept system-wide hotkeys reliably.
 */
export function detectGlobalShortcutPlatformSupport(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): { supported: boolean; unsupportedReason?: string } {
  if (platform !== 'linux') {
    return { supported: true };
  }
  const sessionType = (env.XDG_SESSION_TYPE ?? '').trim().toLowerCase();
  if (sessionType === 'wayland') {
    return { supported: false, unsupportedReason: 'wayland' };
  }
  if (env.WAYLAND_DISPLAY && !env.DISPLAY) {
    return { supported: false, unsupportedReason: 'wayland' };
  }
  return { supported: true };
}

/**
 * Manages OS-wide Electron `globalShortcut` registrations with:
 * - OS-reserved & modifier-less shortcut rejection
 * - Conflict/occupation tracking (`registered` vs `failed`)
 * - Recording suspension (`setRecording(true/false)`) with automatic restore on
 *   settings window crash (`render-process-gone`) or close (`destroyed`)
 * - Graceful Linux Wayland degradation
 */
export class GlobalShortcutManager {
  private readonly globalShortcut: ElectronGlobalShortcutLike;
  private readonly onTrigger: (id: GlobalShortcutId) => void;
  private readonly platformSupported: boolean;
  private readonly unsupportedReason?: string;

  private activeAccelerators = new Map<GlobalShortcutId, string>();
  private registeredIds: GlobalShortcutId[] = [];
  private failedIds: GlobalShortcutId[] = [];
  private latestOverrides: ShortcutOverrides = {};
  private recording = false;
  private recordingSenderId: number | null = null;
  private detachSenderListeners: (() => void) | null = null;
  private disposed = false;

  constructor(options: GlobalShortcutManagerOptions) {
    this.globalShortcut = options.globalShortcut;
    this.onTrigger = options.onTrigger;
    const support = detectGlobalShortcutPlatformSupport(options.platform, options.env);
    this.platformSupported = support.supported;
    this.unsupportedReason = support.unsupportedReason;
  }

  /**
   * Resolves the desired chord for a global shortcut ID using overrides and defaults.
   */
  resolveDesiredChord(id: GlobalShortcutId, overrides: ShortcutOverrides = this.latestOverrides): string | null {
    if (Object.hasOwn(overrides, id)) {
      return overrides[id] ?? null;
    }
    return GLOBAL_SHORTCUT_DEFAULTS[id];
  }

  /**
   * Reconciles OS global shortcut registrations against the latest persisted overrides.
   * When recording is active, defers registration until recording ends.
   */
  reconcile(overrides: ShortcutOverrides): GlobalShortcutsStatus {
    this.latestOverrides = { ...overrides };
    if (this.disposed) return this.getStatus();
    if (this.recording) {
      return this.getStatus();
    }
    this.unregisterActive();
    this.registeredIds = [];
    this.failedIds = [];

    if (!this.platformSupported) {
      return this.getStatus();
    }

    const usedAccelerators = new Set<string>();
    for (const id of GLOBAL_SHORTCUT_IDS) {
      const chord = this.resolveDesiredChord(id, this.latestOverrides);
      if (chord === null) continue;
      const check = validateGlobalShortcutChord(chord);
      if (!check.valid || !check.accelerator) {
        this.failedIds.push(id);
        continue;
      }
      const accelKey = check.accelerator.toLowerCase();
      if (usedAccelerators.has(accelKey)) {
        this.failedIds.push(id);
        continue;
      }
      let ok = false;
      try {
        ok = this.globalShortcut.register(check.accelerator, () => {
          if (!this.recording && !this.disposed) {
            this.onTrigger(id);
          }
        });
      } catch {
        ok = false;
      }
      if (ok) {
        usedAccelerators.add(accelKey);
        this.activeAccelerators.set(id, check.accelerator);
        this.registeredIds.push(id);
      } else {
        this.failedIds.push(id);
      }
    }

    return this.getStatus();
  }

  /**
   * Temporarily suspends all global shortcuts while the user is recording a new
   * shortcut in Settings, preventing existing global hotkeys from firing mid-capture.
   * Automatically restores registrations if the recording renderer closes or crashes.
   */
  setRecording(active: boolean, sender?: RecordingSenderLike): GlobalShortcutsStatus {
    if (this.disposed) return this.getStatus();
    if (active) {
      this.clearSenderListeners();
      this.recording = true;
      this.recordingSenderId = sender?.id ?? null;
      this.unregisterActive();

      if (sender && !sender.isDestroyed?.()) {
        const expectedSenderId = sender.id;
        const onGone = () => {
          if (this.recording && this.recordingSenderId === expectedSenderId) {
            this.setRecording(false);
          }
        };
        sender.once('destroyed', onGone);
        sender.once('render-process-gone', onGone);
        this.detachSenderListeners = () => {
          sender.removeListener?.('destroyed', onGone);
          sender.removeListener?.('render-process-gone', onGone);
        };
      }
      return this.getStatus();
    }

    this.clearSenderListeners();
    const wasRecording = this.recording;
    this.recording = false;
    this.recordingSenderId = null;
    if (wasRecording) {
      return this.reconcile(this.latestOverrides);
    }
    return this.getStatus();
  }

  getStatus(): GlobalShortcutsStatus {
    return {
      registered: [...this.registeredIds],
      failed: [...this.failedIds],
      platformSupported: this.platformSupported,
      ...(this.unsupportedReason ? { unsupportedReason: this.unsupportedReason } : {}),
      recording: this.recording,
    };
  }

  dispose(): void {
    this.disposed = true;
    this.clearSenderListeners();
    this.recording = false;
    this.recordingSenderId = null;
    this.unregisterActive();
    this.registeredIds = [];
    this.failedIds = [];
  }

  private unregisterActive(): void {
    for (const accelerator of this.activeAccelerators.values()) {
      try {
        this.globalShortcut.unregister(accelerator);
      } catch {
        // Ignore platform unregister errors during shutdown or reconcile.
      }
    }
    this.activeAccelerators.clear();
  }

  private clearSenderListeners(): void {
    const detach = this.detachSenderListeners;
    this.detachSenderListeners = null;
    detach?.();
  }
}
