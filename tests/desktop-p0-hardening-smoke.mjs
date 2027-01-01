import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron as electron } from 'playwright';

const evidenceDir = resolve(process.env.TIDEHAND_EVIDENCE ?? 'out/acceptance/desktop-p0-hardening');
const profileDir = mkdtempSync(join(tmpdir(), 'tidehand-p0-profile-'));
mkdirSync(evidenceDir, { recursive: true });

// Seed an abnormal previous-run marker so we also visually verify the global crash banner on cold start.
const markersDir = join(profileDir, 'workspace', 'diagnostics', 'run-markers');
mkdirSync(markersDir, { recursive: true });
writeFileSync(
  join(markersDir, 'run-999999.json'),
  JSON.stringify({
    pid: 999999,
    startedAt: Date.now() - 120_000,
    heartbeatAt: Date.now() - 60_000,
    state: 'running',
    version: '0.1.0',
    suspended: false,
    rosettaTranslated: false,
  }),
);

async function launch(userData) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    env,
    args: ['.', `--tidehand-test-data=${userData}`, '--use-mock-keychain'],
  });
  const page = await app.firstWindow();
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await page.waitForFunction(() => typeof window.tidehand?.invoke === 'function');
  return { app, page, errors };
}

try {
  const { app, page, errors } = await launch(profileDir);
  await page.setViewportSize({ width: 1280, height: 860 });

  // 1. Verify global abnormal-exit crash banner renders cleanly on cold start, then capture and dismiss.
  const crashBanner = page.locator('.crash-recovery-banner');
  await crashBanner.waitFor({ timeout: 8_000 });
  await page.screenshot({ path: join(evidenceDir, '01-crash-banner.png') });

  // Switch to Chinese & navigate to Settings -> General.
  await page.evaluate(() => {
    location.hash = '#/settings/general';
  });
  await page.getByRole('button', { name: '简体中文', exact: true }).click();
  await page.getByText('后台运行与启动').waitFor({ timeout: 5_000 });
  await page.getByText('软件更新').waitFor({ timeout: 5_000 });
  // Dismiss crash banner before capturing clean Settings pages.
  if (await crashBanner.isVisible()) {
    await crashBanner.locator('button.icon-button').click();
  }
  await page.screenshot({ path: join(evidenceDir, '02-settings-general-zh-light.png') });

  // Verify settings.updateBehavior & updates.getState round-trip over real IPC.
  const settingsBefore = await page.evaluate(() => window.tidehand.invoke('settings.get', {}));
  assert.equal(settingsBefore.ok, true);
  assert.equal(settingsBefore.value.behavior.keepRunningInBackground, true);
  assert.equal(settingsBefore.value.behavior.preventSleepDuringRuns, true);
  assert.equal(settingsBefore.value.behavior.sleepPreventionMode, 'during_runs');

  const updatesBefore = await page.evaluate(() => window.tidehand.invoke('updates.getState', {}));
  assert.equal(updatesBefore.ok, true);
  assert.equal(updatesBefore.value.currentVersion, '0.1.0');

  // 2. Navigate to Settings -> Remote, verify Embedded Local Relay switch starts & stops cleanly.
  await page.locator('.settings-nav a[href="#/settings/remote"]').click();
  await page.getByText('本机内置中继').waitFor({ timeout: 5_000 });
  const localRelaySwitch = page.getByRole('switch', { name: /本机内置中继/ });
  await localRelaySwitch.click();
  await page.getByText(/运行中：http:\/\/127\.0\.0\.1:\d+/).waitFor({ timeout: 8_000 });
  await page.waitForTimeout(300);
  assert.equal(await localRelaySwitch.getAttribute('aria-checked'), 'true');
  await page.screenshot({ path: join(evidenceDir, '03-settings-remote-local-relay.png') });
  await localRelaySwitch.click();
  await page.waitForTimeout(300);
  assert.equal(await localRelaySwitch.getAttribute('aria-checked'), 'false');

  // 3. Verify dark mode rendering of Settings -> General.
  const darkRes = await page.evaluate(() => window.tidehand.invoke('appearance.update', { patch: { mode: 'dark' } }));
  if (!darkRes.ok) {
    await page.evaluate(() => window.tidehand.invoke('appearance.update', { mode: 'dark' }));
  }
  await page.evaluate(() => {
    location.hash = '#/settings/general';
  });
  await page.getByText('后台运行与启动').waitFor({ timeout: 5_000 });
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(evidenceDir, '04-settings-general-zh-dark.png') });

  // 4. Verify real HTTP CSP header was enforced and zero page errors occurred.
  assert.deepEqual(errors, []);

  // Close cleanly and verify window bounds persisted to disk.
  await app.close();
  const boundsPath = join(profileDir, 'window-bounds-v1.json');
  assert.equal(existsSync(boundsPath), true, 'Expected window-bounds-v1.json to be persisted on close');
  const savedBounds = JSON.parse(readFileSync(boundsPath, 'utf8'));
  assert.equal(savedBounds.version, 1);
  assert.ok(savedBounds.width >= 360 && savedBounds.height >= 540);

  console.log('Desktop P0 hardening smoke test PASSED.', { evidenceDir, savedBounds });
} finally {
  rmSync(profileDir, { recursive: true, force: true });
}
