import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { parse } from 'yaml';
import {
  androidAssets,
  assertCompatibleInputs,
  readAndroidRuntime,
  verifyAndroidAsset,
  waitForRelease,
} from '../../scripts/android-ota-runtime.mjs';

const root = resolve(import.meta.dirname, '../..');
const version = '1.2.3';
const tag = 'mobile-v' + version;
const apk = 'a'.repeat(40);
const aab = 'b'.repeat(40);
const targets = androidAssets(version, 'all');
const release = {
  tagName: tag,
  isDraft: false,
  isPrerelease: false,
  assets: targets.flatMap(({ name }) =>
    [name, name + '.sha256'].map((file) => ({ name: file, state: 'uploaded', size: 1024 })),
  ),
};

function scratch(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'android-runtime-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('Android OTA uses exactly the requested production asset names, never preview or another release', () => {
  assert.deepEqual(targets, [
    { variant: 'production-aab', name: 'tidehand-mobile-1.2.3-android-production.aab' },
    { variant: 'production-apk', name: 'tidehand-mobile-1.2.3-android-production-apk.apk' },
  ]);
  for (const target of targets) assert.deepEqual(androidAssets(version, target.variant), [target]);
  assert.throws(() => androidAssets('1.2.3-beta.4', 'all'));
  assert.throws(() => androidAssets(version, 'preview'));
});

test('Android production waits for both binaries and checksums, including a late APK', async () => {
  const partial = { ...release, assets: release.assets.slice(0, 2) };
  const sequence = [
    null,
    { ...release, isDraft: true },
    partial,
    { ...release, assets: release.assets.slice(0, 3) },
    release,
  ];
  let pauses = 0;
  const result = await waitForRelease(
    tag,
    targets,
    () => sequence.shift(),
    30000,
    () => {
      pauses++;
    },
  );
  assert.equal(result, release);
  assert.equal(pauses, 4);
  assert.equal(await waitForRelease(tag, [targets[0]], () => partial, 0), partial);
  for (const bad of [
    partial,
    { ...release, isDraft: true },
    { ...release, isPrerelease: true },
    { ...release, tagName: 'mobile-v1.2.2' },
  ]) {
    await assert.rejects(waitForRelease(tag, targets, () => bad, 0));
  }
});

test('Read the shipped Expo runtime from the correct ZIP entry only after digest and checksum verification', async (t) => {
  const dir = scratch(t);
  for (const { name } of targets) {
    const file = join(dir, name);
    const bytes = zipSync({ 'assets/fingerprint': strToU8(apk), 'base/assets/fingerprint': strToU8(aab) });
    writeFileSync(file, bytes);
    const sha = createHash('sha256').update(bytes).digest('hex');
    writeFileSync(file + '.sha256', sha + '  ' + name + '\n');
    assert.equal(await verifyAndroidAsset(file, 'sha256:' + sha), name.endsWith('.apk') ? apk : aab);
    await assert.rejects(verifyAndroidAsset(file, 'sha256:' + '0'.repeat(64)), /SHA-256/);
    writeFileSync(file + '.sha256', sha + '  wrong.apk\n');
    await assert.rejects(verifyAndroidAsset(file, 'sha256:' + sha), /SHA-256/);
    for (const value of ['', 'file:fingerprint', apk + '\n', 'x'.repeat(40)]) {
      writeFileSync(file, zipSync({ 'assets/fingerprint': strToU8(value), 'base/assets/fingerprint': strToU8(value) }));
      assert.throws(() => readAndroidRuntime(file), /Invalid/);
    }
    writeFileSync(file, zipSync({ 'other/fingerprint': strToU8(apk) }));
    assert.throws(() => readAndroidRuntime(file));
  }
});

test('Android production allows JS-only updates and rejects changed native inputs', () => {
  assert.doesNotThrow(() => assertCompatibleInputs(['apps/mobile/src/chat.tsx', 'apps/mobile/app/index.tsx']));
  for (const file of [
    'app.config.ts',
    'package.json',
    'package-lock.json',
    'eas.json',
    'fingerprint.config.cjs',
    'certs/ota-cert.pem',
    'plugins/config.js',
    'modules/live/android/Main.kt',
    'assets/icons/alternate.png',
  ]) {
    assert.throws(
      () => assertCompatibleInputs(['apps/mobile/src/chat.tsx', 'apps/mobile/' + file]),
      /Native inputs changed/,
    );
  }
});

type Step = { id?: string; run: string; uses?: string; if: string; env: Record<string, string> };

function workflow(name: string, job: string): Step[] {
  return parse(readFileSync(join(root, '.github/workflows', name), 'utf8')).jobs[job].steps;
}

test('Native verification gates upload and shipped runtimes gate every Android production OTA operation', () => {
  const build = workflow('release-mobile.yml', 'build-android');
  const check = build.findIndex((s) => s.run?.includes('android-ota-runtime.mjs inspect'));
  assert.ok(check >= 0 && check < build.findIndex((s) => s.uses?.startsWith('actions/upload-artifact')));
  assert.match(build[check].if, /'production'.*'production-apk'/);
  const ota = workflow('mobile-ota.yml', 'mobile-ota');
  const shipped = ota.findIndex((s) => s.id === 'shipped');
  assert.ok(shipped >= 0 && shipped < ota.findIndex((s) => s.id === 'runtime'));
  assert.match(ota[shipped].if, /'android'.*'production'.*runtime_version == ''/);
  assert.match(ota[shipped].run, /android-ota-runtime.mjs resolve/);
  const runtime = ota.find((s) => s.id === 'runtime');
  assert.match(runtime?.env.SHIPPED_APK ?? '', /steps\.shipped\.outputs\.production-apk/);
  assert.match(runtime?.env.SHIPPED_AAB ?? '', /steps\.shipped\.outputs\.production-aab/);
});

test('Run the OTA workflow resolver shell with shipped hashes, variants, overrides and legacy deduplication', (t) => {
  const dir = scratch(t);
  const script = workflow('mobile-ota.yml', 'mobile-ota').find((s) => s.id === 'runtime')?.run;
  assert.ok(script);
  const output = join(dir, 'outputs');
  const run = (overrides: Record<string, string> = {}) => {
    writeFileSync(output, '');
    execFileSync('bash', ['-c', script], {
      cwd: root,
      stdio: 'pipe',
      env: {
        ...process.env,
        GITHUB_SHA: 'c'.repeat(40),
        GITHUB_OUTPUT: output,
        PLATFORM: 'android',
        CHANNEL: 'production',
        INPUT_RUNTIME_VERSION: '',
        EXTRA_RUNTIME_VERSIONS: '',
        INPUT_TAG: '',
        ANDROID_VARIANT: 'all',
        SHIPPED_AAB: aab,
        SHIPPED_APK: apk,
        ...overrides,
      },
    });
    return readFileSync(output, 'utf8').match(/^runtime_targets=(.*)$/m)?.[1];
  };
  assert.equal(run(), `production-aab:${aab},production-apk:${apk}`);
  assert.equal(run({ ANDROID_VARIANT: 'production-apk', SHIPPED_AAB: '' }), 'production-apk:' + apk);
  assert.equal(run({ ANDROID_VARIANT: 'production-aab', SHIPPED_APK: '' }), 'production-aab:' + aab);
  assert.equal(
    run({ INPUT_RUNTIME_VERSION: 'manual', SHIPPED_AAB: '', SHIPPED_APK: '', EXTRA_RUNTIME_VERSIONS: 'legacy,manual' }),
    'explicit:manual,legacy-1:legacy',
  );
  assert.equal(run({ SHIPPED_APK: aab }), 'production-aab:' + aab);
  assert.throws(() => run({ SHIPPED_APK: '' }));
  assert.throws(() => run({ EXTRA_RUNTIME_VERSIONS: 'bad/input' }));
});
