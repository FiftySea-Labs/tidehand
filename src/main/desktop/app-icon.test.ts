import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { NativeImage } from 'electron';
import {
  APP_ICON_CATALOG,
  APP_ICON_IDS,
  appIconIdFromIosName,
  DEFAULT_APP_ICON_ID,
  iosAlternateIconName,
  isAppIconId,
  normalizeAppIconId,
} from '../../shared/app-icons';
import { createDesktopAppIconController, resolveDesktopAppIconPath } from './app-icon';
import { persistMacBundleIcon, resolveMacAppBundlePath } from './mac-bundle-icon';

test('shared app icon catalog covers default plus 6 confirmed alternates with clean iOS mapping', () => {
  assert.deepEqual(APP_ICON_IDS, ['default', 'porcelain', 'abyssal', 'coral', 'copper', 'glass', 'blueprint']);
  assert.equal(APP_ICON_CATALOG.length, 7);
  assert.equal(isAppIconId('copper'), true);
  assert.equal(isAppIconId('unknown-icon'), false);
  assert.equal(normalizeAppIconId('not-real'), DEFAULT_APP_ICON_ID);

  assert.equal(iosAlternateIconName('default'), null);
  assert.equal(iosAlternateIconName('porcelain'), 'AppIcon-porcelain');
  assert.equal(appIconIdFromIosName(null), 'default');
  assert.equal(appIconIdFromIosName('AppIcon-copper'), 'copper');
  assert.equal(appIconIdFromIosName('AppIcon-removed'), 'default');
});

test('resolveDesktopAppIconPath chooses platform-appropriate file and dev/packaged root', () => {
  assert.equal(
    resolveDesktopAppIconPath({
      iconId: 'copper',
      platform: 'darwin',
      isPackaged: true,
      resourcesPath: '/Applications/TideHand.app/Contents/Resources',
      sourceRoot: '/repo',
    }),
    '/Applications/TideHand.app/Contents/Resources/app-icons/copper-dock.png',
  );
  assert.equal(
    resolveDesktopAppIconPath({
      iconId: 'glass',
      platform: 'darwin',
      isPackaged: false,
      resourcesPath: '/res',
      sourceRoot: '/repo',
    }),
    '/repo/build/icons/app-icons/glass-dock.png',
  );
  assert.equal(
    resolveDesktopAppIconPath({
      iconId: 'abyssal',
      platform: 'win32',
      isPackaged: true,
      resourcesPath: 'C:/TideHand/resources',
      sourceRoot: '/repo',
    }),
    'C:/TideHand/resources/app-icons/abyssal-square.png',
  );
});

test('macOS packaged startup skips default redraw, switches cleanly, deduplicates, and restores default', () => {
  const dockCalls: string[] = [];
  const controller = createDesktopAppIconController({
    platform: 'darwin',
    isPackaged: true,
    resourcesPath: '/res',
    sourceRoot: '/repo',
    fileExists: () => true,
    setDockIcon: (iconPath) => dockCalls.push(iconPath),
    loadNativeImage: () => null,
    listWindows: () => [],
  });

  // Cold launch on packaged macOS with default icon leaves bundle icon untouched.
  assert.equal(controller.apply('default'), false);
  assert.equal(dockCalls.length, 0);

  // Switching to an alternate icon updates the Dock.
  assert.equal(controller.apply('porcelain'), true);
  assert.deepEqual(dockCalls, ['/res/app-icons/porcelain-dock.png']);

  // Repeating the same icon is a no-op.
  assert.equal(controller.apply('porcelain'), false);
  assert.equal(dockCalls.length, 1);

  // Restoring default after changing away applies default-dock.png.
  assert.equal(controller.apply('default'), true);
  assert.deepEqual(dockCalls, ['/res/app-icons/porcelain-dock.png', '/res/app-icons/default-dock.png']);
  assert.equal(controller.getAppliedIconId(), 'default');
});

test('Windows/Linux controller updates open windows, applies to new windows, and ignores missing files', () => {
  const fakeImage = { isEmpty: () => false } as unknown as NativeImage;
  const openWinCalls: NativeImage[] = [];
  const destroyedWinCalls: NativeImage[] = [];
  const newWinCalls: NativeImage[] = [];

  const controller = createDesktopAppIconController({
    platform: 'linux',
    isPackaged: false,
    resourcesPath: '/res',
    sourceRoot: '/repo',
    fileExists: (p) => !p.includes('blueprint'),
    setDockIcon: () => {
      throw new Error('setDockIcon must not be called on Linux');
    },
    loadNativeImage: () => fakeImage,
    listWindows: () => [
      { isDestroyed: () => false, setIcon: (img) => openWinCalls.push(img) },
      { isDestroyed: () => true, setIcon: (img) => destroyedWinCalls.push(img) },
    ],
  });

  // Missing file degrades silently without throwing.
  assert.equal(controller.apply('blueprint'), false);
  assert.equal(openWinCalls.length, 0);

  // Existing icon updates live windows only.
  assert.equal(controller.apply('coral'), true);
  assert.equal(openWinCalls.length, 1);
  assert.equal(destroyedWinCalls.length, 0);

  // Subsequent windows receive the active icon on creation.
  controller.applyToWindow({ isDestroyed: () => false, setIcon: (img) => newWinCalls.push(img) });
  assert.equal(newWinCalls.length, 1);
  assert.equal(controller.getCurrentIconPath(), '/repo/build/icons/app-icons/coral-square.png');
});

test('resolveMacAppBundlePath extracts writable .app root and skips DMG / AppTranslocation / dev paths', () => {
  assert.equal(
    resolveMacAppBundlePath('/Applications/TideHand.app/Contents/MacOS/TideHand'),
    '/Applications/TideHand.app',
  );
  assert.equal(resolveMacAppBundlePath('/Volumes/TideHand/TideHand.app/Contents/MacOS/TideHand'), undefined);
  assert.equal(
    resolveMacAppBundlePath('/private/var/folders/xx/AppTranslocation/ABC/d/TideHand.app/Contents/MacOS/TideHand'),
    undefined,
  );
  assert.equal(resolveMacAppBundlePath('/repo/node_modules/electron/dist/Electron'), undefined);
});

test('persistMacBundleIcon writes custom icon via JXA, refreshes metadata, and degrades cleanly on read-only bundle', async () => {
  const execCalls: Array<{ file: string; args: readonly string[] }> = [];
  let touched = 0;

  const ok = await persistMacBundleIcon({
    bundlePath: '/Applications/TideHand.app',
    iconPath: '/Applications/TideHand.app/Contents/Resources/app-icons/abyssal-dock.png',
    checkWritable: async () => {},
    touchBundle: async () => {
      touched += 1;
    },
    execImpl: async (file, args) => {
      execCalls.push({ file, args });
      return { stdout: 'true\n', stderr: '' };
    },
  });
  assert.equal(ok, true);
  assert.equal(touched, 1);
  assert.equal(execCalls.length, 2);
  assert.equal(execCalls[0]!.file, '/usr/bin/osascript');
  assert.equal(execCalls[0]!.args.at(-2), '/Applications/TideHand.app');
  assert.equal(execCalls[0]!.args.at(-1), '/Applications/TideHand.app/Contents/Resources/app-icons/abyssal-dock.png');
  assert.match(execCalls[1]!.file, /lsregister$/u);

  // Passing null clears the custom icon (passes empty string argv to JXA).
  execCalls.length = 0;
  const resetOk = await persistMacBundleIcon({
    bundlePath: '/Applications/TideHand.app',
    iconPath: null,
    checkWritable: async () => {},
    touchBundle: async () => {},
    execImpl: async (file, args) => {
      execCalls.push({ file, args });
      return { stdout: 'true\n', stderr: '' };
    },
  });
  assert.equal(resetOk, true);
  assert.equal(execCalls[0]!.args.at(-1), '');

  // Read-only bundle degrades gracefully without invoking osascript.
  execCalls.length = 0;
  const roOk = await persistMacBundleIcon({
    bundlePath: '/Applications/TideHand.app',
    iconPath: '/res/app-icons/coral-dock.png',
    checkWritable: async () => {
      throw new Error('EACCES');
    },
    execImpl: async (file, args) => {
      execCalls.push({ file, args });
      return { stdout: 'true\n', stderr: '' };
    },
  });
  assert.equal(roOk, false);
  assert.equal(execCalls.length, 0);
});

test('macOS packaged controller persists custom icon, coalesces rapid switches, and clears stale custom icon on default', async () => {
  const persisted: Array<string | null> = [];
  let releaseFirst!: () => void;
  let callIndex = 0;
  const controller = createDesktopAppIconController({
    platform: 'darwin',
    isPackaged: true,
    resourcesPath: '/res',
    sourceRoot: '/repo',
    fileExists: () => true,
    setDockIcon: () => {},
    loadNativeImage: () => null,
    listWindows: () => [],
    hasPersistedBundleIcon: () => false,
    persistBundleIcon: async (iconPath) => {
      const idx = ++callIndex;
      persisted.push(iconPath);
      if (idx === 1) {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      return true;
    },
  });

  // Rapidly click porcelain -> abyssal -> coral while the first write is still in flight.
  assert.equal(controller.apply('porcelain'), true);
  await Promise.resolve();
  assert.equal(controller.apply('abyssal'), true);
  assert.equal(controller.apply('coral'), true);
  releaseFirst();
  await controller.flushPendingPersistence();
  // Coalesced: porcelain started first, abyssal was superseded by coral.
  assert.deepEqual(persisted, ['/res/app-icons/porcelain-dock.png', '/res/app-icons/coral-dock.png']);

  // Switching back to default clears the persisted custom bundle icon.
  assert.equal(controller.apply('default'), true);
  await controller.flushPendingPersistence();
  assert.deepEqual(persisted, ['/res/app-icons/porcelain-dock.png', '/res/app-icons/coral-dock.png', null]);

  // Cold startup with default preference when a stale custom icon exists both restores
  // the running Dock icon immediately and clears the persisted bundle Icon\r.
  const staleClears: Array<string | null> = [];
  const coldDockCalls: string[] = [];
  const coldController = createDesktopAppIconController({
    platform: 'darwin',
    isPackaged: true,
    resourcesPath: '/res',
    sourceRoot: '/repo',
    fileExists: () => true,
    setDockIcon: (iconPath) => {
      coldDockCalls.push(iconPath);
    },
    loadNativeImage: () => null,
    listWindows: () => [],
    hasPersistedBundleIcon: () => true,
    persistBundleIcon: async (iconPath) => {
      staleClears.push(iconPath);
      return true;
    },
  });
  assert.equal(coldController.apply('default'), true);
  assert.deepEqual(coldDockCalls, ['/res/app-icons/default-dock.png']);
  await coldController.flushPendingPersistence();
  assert.deepEqual(staleClears, [null]);
});
