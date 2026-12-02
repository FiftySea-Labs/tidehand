import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron as electron } from 'playwright';

const evidenceDir = resolve(process.env.TIDEHAND_EVIDENCE ?? 'out/acceptance/auto-update-p0-p1');
const profileDir = mkdtempSync(join(tmpdir(), 'tidehand-autoupdate-profile-'));
mkdirSync(evidenceDir, { recursive: true });

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const app = await electron.launch({
  env,
  args: ['.', `--tidehand-test-data=${profileDir}`, '--use-mock-keychain'],
});

try {
  const page = await app.firstWindow();
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await page.waitForFunction(() => typeof window.tidehand?.invoke === 'function');
  await page.setViewportSize({ width: 1280, height: 860 });

  await page.evaluate(() => {
    location.hash = '#/settings/general';
  });
  await page.getByRole('button', { name: '简体中文', exact: true }).click();
  await page.evaluate(() => {
    location.hash = '#/settings/updates';
  });
  await page.getByText('软件更新').waitFor({ timeout: 5_000 });
  assert.equal(await page.getByText('更新源').count(), 0, 'Update source selector must be removed (M3)');
  await page.waitForTimeout(250);

  // Verify default official source state over IPC.
  const initialState = await page.evaluate(() => window.tidehand.invoke('updates.getState', {}));
  assert.equal(initialState.ok, true);
  assert.equal(initialState.value.preferences.sourceMode, 'official');
  assert.equal(initialState.value.preferences.autoDownload, true);
  assert.equal(initialState.value.preferences.autoInstallOnIdle, false);

  await page.screenshot({ path: join(evidenceDir, '01-updates-zh-light-official.png') });

  // Attempting to set legacy custom/disabled sourceMode must remain pinned to official.
  const customRes = await page.evaluate(() =>
    window.tidehand.invoke('updates.setPreferences', {
      sourceMode: 'custom',
      customFeedUrl: 'https://updates.example.com/desktop',
    }),
  );
  assert.equal(customRes.ok, true);
  assert.equal(customRes.value.preferences.sourceMode, 'official');
  assert.equal(customRes.value.preferences.customFeedUrl, undefined);

  const disabledRes = await page.evaluate(() =>
    window.tidehand.invoke('updates.setPreferences', { sourceMode: 'disabled', autoCheck: false }),
  );
  assert.equal(disabledRes.ok, true);
  assert.equal(disabledRes.value.preferences.sourceMode, 'official');
  assert.equal(disabledRes.value.preferences.autoCheck, false);
  await page.evaluate(() => window.tidehand.invoke('appearance.update', { patch: { mode: 'dark' } }));
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(evidenceDir, '02-updates-zh-dark-official.png') });

  // Restore autoCheck and verify zero page errors.
  await page.evaluate(() => window.tidehand.invoke('updates.setPreferences', { autoCheck: true }));
  await page.waitForTimeout(250);

  assert.deepEqual(errors, []);
  console.log('Desktop auto-update visual smoke test PASSED.', { evidenceDir });
} finally {
  await app.close();
  rmSync(profileDir, { recursive: true, force: true });
}
