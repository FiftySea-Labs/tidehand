import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { _electron as electron } from 'playwright';

const executablePath = resolve(
  process.env.TIDEHAND_APP_EXECUTABLE ?? 'out/TideHand-darwin-arm64/TideHand.app/Contents/MacOS/TideHand',
);
const evidenceDir = resolve(process.env.TIDEHAND_EVIDENCE ?? 'out/acceptance/theme-config-p1');
const profileDir = mkdtempSync(join(tmpdir(), 'tidehand-theme-p1-profile-'));
mkdirSync(evidenceDir, { recursive: true });

async function launch(userData) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    executablePath,
    env,
    args: [`--tidehand-test-data=${userData}`, '--use-mock-keychain'],
  });
  const page = await app.firstWindow();
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await page.waitForFunction(() => typeof window.tidehand?.invoke === 'function');
  return { app, page, errors };
}

try {
  // Round 1: Verify custom theme import (needs_fix -> autoFix), hot directory watch, fonts, width, style, vibrancy
  const first = await launch(profileDir);
  await first.page.setViewportSize({ width: 1280, height: 900 });

  await first.page.evaluate(() => {
    location.hash = '#/settings/general';
  });
  await first.page.getByRole('button', { name: '简体中文', exact: true }).click();
  await first.page.locator('.settings-nav a[href="#/settings/appearance"]').click();
  await first.page.locator('.appearance-preview').waitFor();

  // 1. Test low-contrast custom theme -> needs_fix, then autoFix import
  const lowContrastTheme = JSON.stringify({
    schemaVersion: 1,
    id: 'nord-calm',
    name: 'Nord Calm',
    author: 'smoke',
    variants: {
      light: {
        surface: '#fcfdfe',
        sidebar: '#eef1f6',
        inspector: '#f6f8fb',
        text: '#888888',
        muted: '#aaaaaa',
        line: '#d8dee9',
        accent: '#2c5a8f',
        action: '#cccccc',
        onAction: '#ffffff',
        codeBg: '#f3f6fa',
      },
      dark: {
        surface: '#1c2028',
        sidebar: '#232833',
        inspector: '#20252f',
        text: '#eceff4',
        muted: '#9aa5b8',
        line: '#353d4d',
        accent: '#88c0d0',
        action: '#3e628e',
        onAction: '#ffffff',
        codeBg: '#171a21',
      },
    },
  });

  const needsFix = await first.page.evaluate(
    (rawJson) => window.tidehand.invoke('appearance.importTheme', { rawJson, autoFix: false }),
    lowContrastTheme,
  );
  assert.equal(needsFix.ok, true);
  assert.equal(needsFix.value.status, 'needs_fix');

  const imported = await first.page.evaluate(
    (rawJson) => window.tidehand.invoke('appearance.importTheme', { rawJson, autoFix: true }),
    lowContrastTheme,
  );
  assert.equal(imported.ok, true);
  assert.equal(imported.value.status, 'imported');
  assert.equal(imported.value.themeId, 'custom:nord-calm');

  // 2. Drop a dark-only custom theme into workspace/themes/ to verify directory hot-reload
  const themesDir = join(profileDir, 'workspace', 'themes');
  mkdirSync(themesDir, { recursive: true });
  writeFileSync(
    join(themesDir, 'midnight-only.json'),
    JSON.stringify(
      {
        schemaVersion: 1,
        id: 'midnight-only',
        name: 'Midnight Ink',
        variants: {
          dark: {
            surface: '#101218',
            sidebar: '#171a24',
            inspector: '#141720',
            text: '#eef1f7',
            muted: '#98a3b8',
            line: '#2a3040',
            accent: '#8cb4ff',
            action: '#3560c4',
            onAction: '#ffffff',
          },
        },
      },
      null,
      2,
    ),
  );

  // Wait for fs.watch hot reload to surface Midnight Ink pill
  await first.page.locator('.theme-preset-pill[data-preset-id="custom:midnight-only"]').waitFor({ timeout: 5000 });
  assert.ok(
    await first.page
      .locator('.theme-preset-pill[data-preset-id="custom:midnight-only"] .theme-variant-tag')
      .isVisible(),
    'Single-variant dark-only theme should display variant tag',
  );

  // Select Nord Calm + Dark + JetBrains Mono + Wide + Document style
  await first.page.locator('.mode-thumb-btn[data-mode="dark"]').click();
  await first.page.locator('.theme-preset-pill[data-preset-id="custom:nord-calm"]').click();
  await first.page.getByLabel('界面字体').selectOption('Inter');
  await first.page.getByLabel('代码字体').selectOption('JetBrains Mono');
  await first.page.getByRole('button', { name: '宽屏', exact: true }).click();
  await first.page.getByRole('button', { name: '文档流', exact: true }).click();
  await first.page.waitForTimeout(350);

  await first.page.screenshot({
    path: join(evidenceDir, 'p1-custom-nord-dark-zh.png'),
    animations: 'disabled',
    scale: 'css',
  });

  // Switch to Midnight Ink (dark-only) while user selects Light -> verify mode lock hint
  await first.page.locator('.mode-thumb-btn[data-mode="light"]').click();
  await first.page.locator('.theme-preset-pill[data-preset-id="custom:midnight-only"]').click();
  await first.page.waitForTimeout(250);
  const lockedCheck = await first.page.evaluate(() => ({
    theme: document.documentElement.dataset.theme,
    preset: document.documentElement.dataset.preset,
    modeDisabled: document.querySelector('.mode-thumb-btn[data-mode="light"]')?.hasAttribute('disabled'),
  }));
  assert.equal(lockedCheck.theme, 'dark');
  assert.equal(lockedCheck.preset, 'custom:midnight-only');
  assert.equal(lockedCheck.modeDisabled, true);

  // Switch to English & scroll down to capture full P1 Typography / Accessibility / Custom Themes UI
  await first.page.locator('.settings-nav a[href="#/settings/general"]').click();
  await first.page.getByRole('button', { name: 'English', exact: true }).click();
  await first.page.locator('.settings-nav a[href="#/settings/appearance"]').click();
  await first.page.locator('.theme-preset-pill[data-preset-id="custom:nord-calm"]').click();
  await first.page.locator('.mode-thumb-btn[data-mode="dark"]').click();
  await first.page.evaluate(() => {
    const scroller = document.getElementById('main-content');
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  });
  await first.page.waitForTimeout(300);
  await first.page.screenshot({
    path: join(evidenceDir, 'p1-typography-custom-en.png'),
    animations: 'disabled',
    scale: 'css',
  });

  // Verify macOS vibrancy switch toggles dataset.vibrancy cleanly, then turn off before cold-relaunch solid bg check
  const vibSwitch = first.page.getByRole('switch', { name: 'Sidebar translucency' });
  await vibSwitch.click();
  await first.page.waitForTimeout(200);
  assert.equal(await first.page.evaluate(() => document.documentElement.dataset.vibrancy), 'true');
  await vibSwitch.click();
  await first.page.waitForTimeout(250);
  assert.equal(await first.page.evaluate(() => document.documentElement.dataset.vibrancy), 'false');

  assert.deepEqual(first.errors, [], `Unexpected page errors in round 1: ${first.errors.join('; ')}`);
  await first.app.close();

  // Round 2: Cold relaunch — verify BrowserWindow backgroundColor & first-paint DOM match custom Nord Calm Dark (#232833)
  const second = await launch(profileDir);
  const windowBg = await second.app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]?.getBackgroundColor(),
  );
  assert.equal(windowBg?.toLowerCase(), '#232833', `Expected zero-flicker custom theme bg #232833, got ${windowBg}`);

  const coldState = await second.page.evaluate(() => {
    const root = document.documentElement;
    const style = getComputedStyle(root);
    return {
      theme: root.dataset.theme,
      preset: root.dataset.preset,
      chatWidth: root.dataset.chatWidth,
      chatStyle: root.dataset.chatStyle,
      sidebar: style.getPropertyValue('--sidebar').trim(),
      fontSans: style.getPropertyValue('--font-sans').trim(),
      fontMono: style.getPropertyValue('--font-mono').trim(),
      measure: style.getPropertyValue('--workspace-measure').trim(),
    };
  });
  assert.equal(coldState.theme, 'dark');
  assert.equal(coldState.preset, 'custom:nord-calm');
  assert.equal(coldState.chatWidth, 'wide');
  assert.equal(coldState.chatStyle, 'document');
  assert.equal(coldState.sidebar, '#232833');
  assert.ok(coldState.fontSans.startsWith('"Inter"'));
  assert.ok(coldState.fontMono.startsWith('"JetBrains Mono"'));
  assert.equal(coldState.measure, '940px');

  // Delete active custom theme -> cleanly falls back to built-in Stone
  await second.page.evaluate(() => {
    location.hash = '#/settings/appearance';
  });
  await second.page.getByRole('button', { name: 'Remove Nord Calm' }).click({ force: true });
  await second.page.waitForTimeout(300);
  const afterDelete = await second.page.evaluate(() => document.documentElement.dataset.preset);
  assert.equal(afterDelete, 'stone');
  assert.deepEqual(second.errors, [], `Unexpected page errors in round 2: ${second.errors.join('; ')}`);
  await second.app.close();

  console.log('THEME_P1_SMOKE_PASSED', { evidenceDir, windowBg, coldState });
} finally {
  rmSync(profileDir, { recursive: true, force: true });
}
