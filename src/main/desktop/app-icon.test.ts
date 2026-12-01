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
  assert.deepEqual(dockCalls, [
    '/res/app-icons/porcelain-dock.png',
    '/res/app-icons/default-dock.png',
  ]);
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
});
