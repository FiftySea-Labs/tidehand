import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);

function readPngHeader(relPath: string): { width: number; height: number; colorType: number } {
  const buf = fs.readFileSync(path.join(repoRoot, relPath));
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${relPath} must be a valid PNG`);
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
    colorType: buf[25],
  };
}

test('design asset sync verification and directory allowlist gate pass', () => {
  execFileSync(process.execPath, [path.join(repoRoot, 'scripts/sync-design-assets.mjs'), '--check'], {
    cwd: repoRoot,
    stdio: 'pipe',
  });
  execFileSync(process.execPath, [path.join(repoRoot, 'scripts/check-image-assets.mjs')], {
    cwd: repoRoot,
    stdio: 'pipe',
  });
  assert.equal(
    fs.existsSync(path.join(repoRoot, 'assets/tidehand.icns')),
    false,
    'Legacy assets/tidehand.icns must be removed',
  );
  assert.equal(
    fs.existsSync(path.join(repoRoot, 'apps/mobile/assets/tidehand-icon.png')),
    false,
    'Legacy apps/mobile/assets/tidehand-icon.png must be removed',
  );
});

test('desktop electron-builder icons, tray assets, and DMG backgrounds exist with valid binary formats', () => {
  const icns = fs.readFileSync(path.join(repoRoot, 'build/icons/icon.icns'));
  assert.equal(icns.subarray(0, 4).toString('ascii'), 'icns', 'build/icons/icon.icns must have icns magic header');

  const ico = fs.readFileSync(path.join(repoRoot, 'build/icons/icon.ico'));
  assert.equal(ico.readUInt16LE(0), 0, 'ICO reserved word must be 0');
  assert.equal(ico.readUInt16LE(2), 1, 'ICO type must be 1');
  assert.ok(ico.readUInt16LE(4) >= 6, 'ICO must embed at least 6 icon sizes');

  const linuxIcon = readPngHeader('build/icons/icon.png');
  assert.deepEqual({ width: linuxIcon.width, height: linuxIcon.height }, { width: 1024, height: 1024 });

  const tray1x = readPngHeader('build/icons/tray/trayTemplate.png');
  const tray2x = readPngHeader('build/icons/tray/trayTemplate@2x.png');
  assert.deepEqual({ width: tray1x.width, height: tray1x.height }, { width: 18, height: 18 });
  assert.deepEqual({ width: tray2x.width, height: tray2x.height }, { width: 36, height: 36 });

  const dmg1x = readPngHeader('build/dmg-background.png');
  const dmg2x = readPngHeader('build/dmg-background@2x.png');
  assert.deepEqual({ width: dmg1x.width, height: dmg1x.height }, { width: 580, height: 360 });
  assert.deepEqual({ width: dmg2x.width, height: dmg2x.height }, { width: 1160, height: 720 });
});

test('iOS AppIcon PNGs are 1024x1024 opaque RGB (no alpha channel for App Store Connect)', () => {
  const iosIcons = [
    'apps/mobile/assets/icons/app-icon.png',
    'apps/mobile/assets/icons/app-icon-dark.png',
    'apps/mobile/assets/icons/app-icon-tinted.png',
  ];
  for (const relPath of iosIcons) {
    const hdr = readPngHeader(relPath);
    assert.equal(hdr.width, 1024, `${relPath} width must be 1024`);
    assert.equal(hdr.height, 1024, `${relPath} height must be 1024`);
    assert.equal(hdr.colorType, 2, `${relPath} must use PNG color type 2 (opaque RGB without alpha)`);
  }
});

test('Android adaptive icons, notification icon, and Expo CNG iOS brand assets plugin are wired cleanly', () => {
  const fg = readPngHeader('apps/mobile/assets/icons/android-adaptive-foreground.png');
  assert.deepEqual(
    { width: fg.width, height: fg.height, colorType: fg.colorType },
    { width: 1024, height: 1024, colorType: 6 },
  );

  const mono = readPngHeader('apps/mobile/assets/icons/android-adaptive-monochrome.png');
  assert.deepEqual(
    { width: mono.width, height: mono.height, colorType: mono.colorType },
    { width: 1024, height: 1024, colorType: 6 },
  );

  const notif = readPngHeader('apps/mobile/assets/icons/notification-icon.png');
  assert.deepEqual(
    { width: notif.width, height: notif.height, colorType: notif.colorType },
    { width: 96, height: 96, colorType: 6 },
  );

  const splashLight = readPngHeader('apps/mobile/assets/splash/splash-light.png');
  const splashDark = readPngHeader('apps/mobile/assets/splash/splash-dark.png');
  assert.deepEqual({ width: splashLight.width, height: splashLight.height }, { width: 512, height: 512 });
  assert.deepEqual({ width: splashDark.width, height: splashDark.height }, { width: 512, height: 512 });

  const brandPlugin = require(path.join(repoRoot, 'apps/mobile/plugins/with-brand-assets.js'));
  const storyboard = brandPlugin.buildSplashStoryboardXml();
  assert.match(storyboard, /id="EXPO-SplashScreen"/);
  assert.match(storyboard, /image="SplashScreenLogo"/);
  assert.match(storyboard, /name="SplashScreenBackground"/);

  const appIcons = JSON.parse(brandPlugin.buildAppIconContentsJson());
  assert.equal(appIcons.images.length, 3, 'AppIcon Contents.json must declare light, dark, and tinted appearances');

  const bgColorset = JSON.parse(brandPlugin.buildSplashBackgroundColorsetJson());
  assert.equal(bgColorset.colors.length, 2, 'SplashScreenBackground must declare light and dark appearances');

  const logoImageset = JSON.parse(brandPlugin.buildSplashLogoImagesetJson());
  assert.equal(logoImageset.images.length, 6, 'SplashScreenLogo must declare 1x/2x/3x light and dark images');
});

test('selectable App Icon variants have valid Desktop/Renderer/Mobile assets and CNG plugin wiring', () => {
  const allIds = ['default', 'porcelain', 'abyssal', 'coral', 'copper', 'glass', 'blueprint'];
  for (const id of allIds) {
    const dock = readPngHeader(`build/icons/app-icons/${id}-dock.png`);
    assert.deepEqual({ width: dock.width, height: dock.height }, { width: 512, height: 512 });

    const square = readPngHeader(`build/icons/app-icons/${id}-square.png`);
    assert.deepEqual({ width: square.width, height: square.height }, { width: 256, height: 256 });

    const rendererPreview = readPngHeader(`src/renderer/assets/app-icons/${id}.png`);
    assert.deepEqual({ width: rendererPreview.width, height: rendererPreview.height }, { width: 128, height: 128 });

    const mobilePreview = readPngHeader(`apps/mobile/assets/icons/alternates/${id}-preview.png`);
    assert.deepEqual(
      { width: mobilePreview.width, height: mobilePreview.height, colorType: mobilePreview.colorType },
      { width: 180, height: 180, colorType: 2 },
    );

    if (id !== 'default') {
      const iosAlt = readPngHeader(`apps/mobile/assets/icons/alternates/${id}.png`);
      assert.equal(iosAlt.width, 1024, `${id} iOS alternate icon width must be 1024`);
      assert.equal(iosAlt.height, 1024, `${id} iOS alternate icon height must be 1024`);
      assert.equal(iosAlt.colorType, 2, `${id} iOS alternate icon must be opaque RGB (colorType 2)`);

      const androidFg = readPngHeader(`apps/mobile/assets/icons/alternates/${id}-adaptive-fg.png`);
      assert.deepEqual(
        { width: androidFg.width, height: androidFg.height, colorType: androidFg.colorType },
        { width: 1024, height: 1024, colorType: 6 },
      );
    }
  }

  const brandPlugin = require(path.join(repoRoot, 'apps/mobile/plugins/with-brand-assets.js'));
  const alternates = brandPlugin.readAlternateAppIcons(repoRoot);
  assert.deepEqual(
    alternates.map((item: { id: string }) => item.id),
    ['porcelain', 'abyssal', 'coral', 'copper', 'glass', 'blueprint'],
  );

  const altContents = JSON.parse(brandPlugin.buildAlternateAppIconContentsJson('icon-1024.png'));
  assert.equal(altContents.images.length, 1);
  assert.equal(altContents.images[0].filename, 'icon-1024.png');

  const drawables = brandPlugin.buildAndroidAlternateDrawables(alternates[0]);
  assert.equal(drawables.length, 3);
  assert.match(drawables[2][2], /<adaptive-icon/);

  const mockManifest = {
    manifest: {
      application: [
        {
          activity: [
            {
              $: { 'android:name': '.MainActivity' },
              'intent-filter': [
                {
                  action: [{ $: { 'android:name': 'android.intent.action.MAIN' } }],
                  category: [{ $: { 'android:name': 'android.intent.category.LAUNCHER' } }],
                },
                {
                  action: [{ $: { 'android:name': 'android.intent.action.VIEW' } }],
                  category: [{ $: { 'android:name': 'android.intent.category.DEFAULT' } }],
                },
              ],
            },
          ],
        },
      ],
    },
  };
  const updated = brandPlugin.applyAndroidAppIconAliases(mockManifest, alternates);
  const app = updated.manifest.application[0];
  assert.equal(app.activity[0]['intent-filter'].length, 1, 'VIEW deep-link filter stays on MainActivity');
  assert.equal(app['activity-alias'].length, 7, 'Default + 6 alternate launcher aliases generated');
  assert.equal(app['activity-alias'][0].$['android:name'], '.AppIconDefault');
  assert.equal(app['activity-alias'][0].$['android:enabled'], 'true');
  assert.equal(app['activity-alias'][1].$['android:name'], '.AppIconPorcelain');
  assert.equal(app['activity-alias'][1].$['android:enabled'], 'false');
});
