/**
 * Desktop runtime App Icon controller (macOS Dock + Windows/Linux window & taskbar icons).
 *
 * Keeps Dock/window icon updates isolated, idempotent, and fault-tolerant so missing
 * or unreadable icon files never block app startup or settings writes.
 */

import { app, BrowserWindow, nativeImage, type NativeImage } from 'electron';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_APP_ICON_ID, normalizeAppIconId, type AppIconId } from '../../shared/app-icons';
import { hasMacCustomBundleIcon, persistMacBundleIcon, resolveMacAppBundlePath } from './mac-bundle-icon';

export interface ResolveDesktopAppIconPathOptions {
  iconId: AppIconId;
  platform: NodeJS.Platform;
  isPackaged: boolean;
  resourcesPath: string;
  sourceRoot: string;
}

/**
 * Resolves the on-disk PNG for the selected icon ID.
 * - macOS uses pre-baked 824/1024 Apple grid PNGs (`<id>-dock.png`) because
 *   `app.dock.setIcon` renders raw pixels without applying system squircle masking.
 * - Windows & Linux use crisp 256px squircle PNGs (`<id>-square.png`).
 */
export function resolveDesktopAppIconPath(options: ResolveDesktopAppIconPathOptions): string {
  const safeId = normalizeAppIconId(options.iconId);
  const fileName = options.platform === 'darwin' ? `${safeId}-dock.png` : `${safeId}-square.png`;
  return options.isPackaged
    ? join(options.resourcesPath, 'app-icons', fileName)
    : join(options.sourceRoot, 'build', 'icons', 'app-icons', fileName);
}

export interface DesktopAppIconDeps {
  platform: NodeJS.Platform;
  isPackaged: boolean;
  resourcesPath: string;
  sourceRoot: string;
  fileExists: (filePath: string) => boolean;
  setDockIcon: (iconPath: string) => void;
  loadNativeImage: (iconPath: string) => NativeImage | null;
  listWindows: () => readonly { isDestroyed(): boolean; setIcon(icon: NativeImage): void }[];
  /** Optional macOS `.app` bundle persistence hook (`null` clears custom icon back to default). */
  persistBundleIcon?: (iconPath: string | null) => Promise<boolean>;
  /** Optional probe reporting whether the `.app` bundle currently has a persisted custom icon. */
  hasPersistedBundleIcon?: () => boolean;
  onError?: (error: unknown, iconId: AppIconId) => void;
}

export function createDesktopAppIconController(deps: DesktopAppIconDeps) {
  let appliedIconId: AppIconId | null = null;
  let currentWindowImage: NativeImage | null = null;
  let currentIconPath: string | undefined;
  let persistedBundleIconId: AppIconId | null = null;
  let queuedPersistence: { iconId: AppIconId; iconPath: string | null } | null = null;
  let persistenceChain: Promise<void> = Promise.resolve();
  let flushingPersistence = false;

  function scheduleBundlePersistence(iconId: AppIconId, iconPath: string | null): void {
    if (deps.platform !== 'darwin' || !deps.isPackaged || !deps.persistBundleIcon) return;
    queuedPersistence = { iconId, iconPath };
    if (flushingPersistence) return;
    flushingPersistence = true;
    persistenceChain = persistenceChain.then(async () => {
      try {
        while (queuedPersistence) {
          const next = queuedPersistence;
          queuedPersistence = null;
          if (persistedBundleIconId === next.iconId) continue;
          try {
            const ok = await deps.persistBundleIcon!(next.iconPath);
            if (ok) {
              persistedBundleIconId = next.iconId;
            }
          } catch (error) {
            deps.onError?.(error, next.iconId);
          }
        }
      } finally {
        flushingPersistence = false;
      }
    });
  }

  function apply(rawIconId: unknown): boolean {
    const iconId = normalizeAppIconId(rawIconId);
    const iconPath = resolveDesktopAppIconPath({
      iconId,
      platform: deps.platform,
      isPackaged: deps.isPackaged,
      resourcesPath: deps.resourcesPath,
      sourceRoot: deps.sourceRoot,
    });

    if (deps.fileExists(iconPath)) {
      currentIconPath = iconPath;
    }

    // Packaged macOS builds already display the signed bundle `.icns` for the default icon;
    // avoid a redundant `dock.setIcon` redraw on startup unless another icon was applied earlier
    // or a stale custom bundle icon still needs to be cleared.
    if (deps.platform === 'darwin' && deps.isPackaged && iconId === DEFAULT_APP_ICON_ID && appliedIconId === null) {
      if (deps.hasPersistedBundleIcon?.()) {
        // Immediately restore the default icon for the running Dock session as well,
        // since LaunchServices launched this process with the stale persisted Icon\r.
        if (deps.fileExists(iconPath)) {
          try {
            deps.setDockIcon(iconPath);
          } catch (error) {
            deps.onError?.(error, DEFAULT_APP_ICON_ID);
          }
        }
        scheduleBundlePersistence(DEFAULT_APP_ICON_ID, null);
        appliedIconId = DEFAULT_APP_ICON_ID;
        return true;
      }
      return false;
    }

    if (appliedIconId === iconId) {
      return false;
    }

    if (!deps.fileExists(iconPath)) {
      return false;
    }

    try {
      if (deps.platform === 'darwin') {
        deps.setDockIcon(iconPath);
        appliedIconId = iconId;
        scheduleBundlePersistence(iconId, iconId === DEFAULT_APP_ICON_ID ? null : iconPath);
        return true;
      }

      const image = deps.loadNativeImage(iconPath);
      if (!image || image.isEmpty()) {
        return false;
      }
      currentWindowImage = image;
      for (const win of deps.listWindows()) {
        if (!win.isDestroyed()) {
          win.setIcon(image);
        }
      }
      appliedIconId = iconId;
      return true;
    } catch (error) {
      deps.onError?.(error, iconId);
      return false;
    }
  }

  function applyToWindow(win: { isDestroyed(): boolean; setIcon(icon: NativeImage): void }): void {
    if (deps.platform === 'darwin' || !currentWindowImage || win.isDestroyed()) return;
    try {
      win.setIcon(currentWindowImage);
    } catch (error) {
      deps.onError?.(error, appliedIconId ?? DEFAULT_APP_ICON_ID);
    }
  }

  return {
    apply,
    applyToWindow,
    getAppliedIconId: (): AppIconId | null => appliedIconId,
    getCurrentIconPath: (): string | undefined => currentIconPath,
    flushPendingPersistence: (): Promise<void> => persistenceChain,
  };
}

export type DesktopAppIconController = ReturnType<typeof createDesktopAppIconController>;

export function createElectronAppIconController(
  onError?: (error: unknown, iconId: AppIconId) => void,
): DesktopAppIconController {
  const macBundlePath =
    process.platform === 'darwin' && app.isPackaged ? resolveMacAppBundlePath(process.execPath) : undefined;
  return createDesktopAppIconController({
    platform: process.platform,
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    sourceRoot: join(__dirname, '..', '..'),
    fileExists: existsSync,
    setDockIcon(iconPath) {
      app.dock?.setIcon(iconPath);
    },
    loadNativeImage(iconPath) {
      return nativeImage.createFromPath(iconPath);
    },
    listWindows: () => BrowserWindow.getAllWindows(),
    persistBundleIcon: macBundlePath
      ? (iconPath) => persistMacBundleIcon({ bundlePath: macBundlePath, iconPath })
      : undefined,
    hasPersistedBundleIcon: macBundlePath ? () => hasMacCustomBundleIcon(macBundlePath) : undefined,
    onError,
  });
}
