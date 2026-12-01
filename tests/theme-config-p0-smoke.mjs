import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { _electron as electron } from 'playwright';

const executablePath = resolve(
  process.env.TIDEHAND_APP_EXECUTABLE ?? 'out/TideHand-darwin-arm64/TideHand.app/Contents/MacOS/TideHand',
);
const evidenceDir = resolve(process.env.TIDEHAND_EVIDENCE ?? 'out/acceptance/theme-config-p0');
const profileDir = mkdtempSync(join(tmpdir(), 'tidehand-theme-p0-profile-'));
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
  // Round 1: Configure Appearance UI, capture multi-preset/bilingual/narrow screenshots, then persist dark slate
  const first = await launch(profileDir);
  await first.page.setViewportSize({ width: 1280, height: 820 });

  // Open General -> switch to Simplified Chinese, verify Appearance row moved out of General
  await first.page.evaluate(() => {
    location.hash = '#/settings/general';
  });
  await first.page.getByRole('button', { name: '简体中文', exact: true }).click();
  await first.page.waitForTimeout(200);
  assert.equal(
    await first.page.locator('.appearance-row').count(),
    0,
    'General settings should no longer contain old Appearance row',
  );

  // Navigate to dedicated Appearance tab
  await first.page.locator('.settings-nav a[href="#/settings/appearance"]').click();
  await first.page.locator('.appearance-preview').waitFor();
  await first.page.waitForTimeout(250);

  // Switch explicitly to Light Stone to capture clean Chinese Light baseline
  await first.page.locator('.mode-thumb-btn[data-mode="light"]').click();
  await first.page.waitForTimeout(250);
  await first.page.screenshot({
    path: join(evidenceDir, 'appearance-light-stone-zh.png'),
    animations: 'disabled',
    scale: 'css',
  });

  // Switch to Dark + Slate + Cobalt + 15px + Compact + High Contrast
  await first.page.locator('.mode-thumb-btn[data-mode="dark"]').click();
  await first.page.locator('.theme-preset-pill[data-preset-id="slate"]').click();
  await first.page.locator('.accent-pill[data-accent-id="cobalt"]').click();
  await first.page.getByRole('button', { name: '大', exact: true }).click();
  await first.page.getByRole('button', { name: '紧凑', exact: true }).click();
  await first.page.getByRole('button', { name: '增强', exact: true }).click();
  await first.page.waitForTimeout(300);

  const darkState = await first.page.evaluate(() => {
    const root = document.documentElement;
    const style = getComputedStyle(root);
    return {
      theme: root.dataset.theme,
      preset: root.dataset.preset,
      accent: root.dataset.accent,
      fontSize: root.dataset.fontSize,
      density: root.dataset.density,
      contrast: root.dataset.contrast,
      sidebar: style.getPropertyValue('--sidebar').trim(),
      textBase: style.getPropertyValue('--text-base').trim(),
      overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    };
  });
  assert.equal(darkState.theme, 'dark');
  assert.equal(darkState.preset, 'slate');
  assert.equal(darkState.accent, 'cobalt');
  assert.equal(darkState.fontSize, 'large');
  assert.equal(darkState.density, 'compact');
  assert.equal(darkState.contrast, 'high');
  assert.equal(darkState.sidebar, '#161b22');
  assert.equal(darkState.textBase, '15px');
  assert.equal(darkState.overflowX, false, 'No horizontal overflow on wide dark Slate');
  await first.page.screenshot({
    path: join(evidenceDir, 'appearance-dark-slate-zh.png'),
    animations: 'disabled',
    scale: 'css',
  });

  // Switch to English + Light Sage + Forest accent
  await first.page.locator('.settings-nav a[href="#/settings/general"]').click();
  await first.page.getByRole('button', { name: 'English', exact: true }).click();
  await first.page.locator('.settings-nav a[href="#/settings/appearance"]').click();
  await first.page.locator('.mode-thumb-btn[data-mode="light"]').click();
  await first.page.locator('.theme-preset-pill[data-preset-id="sage"]').click();
  await first.page.locator('.accent-pill[data-accent-id="theme"]').click();
  await first.page.getByRole('button', { name: 'Default', exact: true }).click();
  await first.page.getByRole('button', { name: 'Standard', exact: true }).first().click();
  await first.page.getByRole('button', { name: 'System', exact: true }).first().click();
  await first.page.waitForTimeout(250);
  await first.page.screenshot({
    path: join(evidenceDir, 'appearance-light-sage-en.png'),
    animations: 'disabled',
    scale: 'css',
  });

  // High Contrast Dark at narrow desktop width (520x800)
  await first.page.setViewportSize({ width: 520, height: 800 });
  await first.page.locator('.mode-thumb-btn[data-mode="dark"]').click();
  await first.page.locator('.theme-preset-pill[data-preset-id="high-contrast"]').click();
  await first.page.waitForTimeout(250);
  const narrowOverflow = await first.page.evaluate(
    () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
  );
  assert.equal(narrowOverflow, false, 'No horizontal overflow at 520px narrow width');
  await first.page.screenshot({
    path: join(evidenceDir, 'appearance-narrow-hc-dark.png'),
    animations: 'disabled',
    scale: 'css',
  });

  // Persist Dark Slate + Violet before closing to verify zero-flicker cold relaunch
  await first.page.setViewportSize({ width: 1280, height: 820 });
  await first.page.locator('.theme-preset-pill[data-preset-id="slate"]').click();
  await first.page.locator('.accent-pill[data-accent-id="violet"]').click();
  await first.page.waitForTimeout(300);
  assert.deepEqual(first.errors, [], `Unexpected page errors in round 1: ${first.errors.join('; ')}`);
  await first.app.close();

  // Verify snapshot & authoritative JSON files on disk
  const snapshotJson = JSON.parse(readFileSync(join(profileDir, 'appearance-snapshot.json'), 'utf8'));
  const authoritativeJson = JSON.parse(readFileSync(join(profileDir, 'workspace', 'appearance.json'), 'utf8'));
  assert.equal(snapshotJson.darkSidebarBg, '#161b22');
  assert.equal(authoritativeJson.mode, 'dark');
  assert.equal(authoritativeJson.themeId, 'slate');
  assert.equal(authoritativeJson.accent, 'violet');

  // Round 2: Cold relaunch — verify BrowserWindow backgroundColor & first-paint DOM match Dark Slate immediately
  const second = await launch(profileDir);
  const windowBg = await second.app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]?.getBackgroundColor(),
  );
  assert.equal(
    windowBg?.toLowerCase(),
    '#161b22',
    `Expected zero-flicker BrowserWindow backgroundColor #161b22, got ${windowBg}`,
  );

  const coldDom = await second.page.evaluate(() => ({
    theme: document.documentElement.dataset.theme,
    preset: document.documentElement.dataset.preset,
    accent: document.documentElement.dataset.accent,
    sidebar: getComputedStyle(document.documentElement).getPropertyValue('--sidebar').trim(),
  }));
  assert.equal(coldDom.theme, 'dark');
  assert.equal(coldDom.preset, 'slate');
  assert.equal(coldDom.accent, 'violet');
  assert.equal(coldDom.sidebar, '#161b22');

  // Reset back to defaults via UI
  await second.page.evaluate(() => {
    location.hash = '#/settings/appearance';
  });
  await second.page.getByRole('button', { name: 'Restore defaults', exact: true }).click();
  await second.page.waitForTimeout(250);
  const afterReset = await second.page.evaluate(() => ({
    preset: document.documentElement.dataset.preset,
    accent: document.documentElement.dataset.accent,
    fontSize: document.documentElement.dataset.fontSize,
    density: document.documentElement.dataset.density,
  }));
  assert.equal(afterReset.preset, 'stone');
  assert.equal(afterReset.accent, 'theme');
  assert.equal(afterReset.fontSize, 'default');
  assert.equal(afterReset.density, 'comfortable');
  assert.deepEqual(second.errors, [], `Unexpected page errors in round 2: ${second.errors.join('; ')}`);
  await second.app.close();

  console.log('THEME_P0_SMOKE_PASSED', { evidenceDir, windowBg, coldDom });
} finally {
  rmSync(profileDir, { recursive: true, force: true });
}
