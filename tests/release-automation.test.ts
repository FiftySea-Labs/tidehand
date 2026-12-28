import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  assertDirectApkInstallPermission,
  assertRequiredApksignerSchemes,
  buildApksignerVerifyArgs,
  parseAapt2UsesPermissions,
  parseApksignerCertDigests,
  parseApksignerSchemes,
} from '../scripts/android-apk-release';
import { decodeAppleApiKeyPem, materializeAppleApiKey } from '../scripts/materialize-apple-api-key.mjs';
import { packageUnsignedIosIpa } from '../scripts/package-unsigned-ios-ipa.mjs';
import {
  computeNextVersion,
  prepareRelease,
  updateMobileAppConfig,
  updatePackageJsonVersion,
} from '../scripts/prepare-release.mjs';
import { ARTIFACT_RE as DESKTOP_MIRROR_ARTIFACT_RE } from '../scripts/publish-desktop-mirror.mjs';
import { buildR2MirrorSigV4Headers, encodeR2ObjectKey, resolveR2S3Config } from '../scripts/r2-mirror-io.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '..');

test('computeNextVersion handles patch, minor, major, beta, prerelease graduation, and custom', () => {
  assert.equal(computeNextVersion('0.1.0', 'patch'), '0.1.1');
  assert.equal(computeNextVersion('0.1.0', 'minor'), '0.2.0');
  assert.equal(computeNextVersion('0.1.0', 'major'), '1.0.0');
  assert.equal(computeNextVersion('0.1.0', 'beta'), '0.1.1-beta.1');
  assert.equal(computeNextVersion('0.1.1-beta.1', 'beta'), '0.1.1-beta.2');
  assert.equal(computeNextVersion('0.1.1-beta.2', 'patch'), '0.1.1');
  assert.equal(computeNextVersion('0.1.0', 'custom', 'v0.3.0-rc.1'), '0.3.0-rc.1');
  assert.throws(() => computeNextVersion('0.1.0', 'custom', ''), /requires a non-empty/);
  assert.throws(() => computeNextVersion('0.1.0', 'invalid'), /Unsupported bump type/);
});

test('prepareRelease updates desktop, mobile, and relay versions and increments mobile build numbers', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'tidehand-prepare-release-'));
  try {
    mkdirSync(join(sandbox, 'apps/mobile'), { recursive: true });
    mkdirSync(join(sandbox, 'packages/remote-relay'), { recursive: true });
    mkdirSync(join(sandbox, 'packages/remote-protocol'), { recursive: true });
    mkdirSync(join(sandbox, 'packages/remote-client'), { recursive: true });

    writeFileSync(join(sandbox, 'package.json'), '{\n  "name": "tidehand",\n  "version": "0.1.0"\n}\n');
    writeFileSync(
      join(sandbox, 'apps/mobile/package.json'),
      '{\n  "name": "@tidehand/mobile",\n  "version": "0.1.0"\n}\n',
    );
    writeFileSync(
      join(sandbox, 'packages/remote-relay/package.json'),
      '{\n  "name": "@tidehand/remote-relay",\n  "version": "0.1.0"\n}\n',
    );
    writeFileSync(
      join(sandbox, 'packages/remote-protocol/package.json'),
      '{\n  "name": "@tidehand/remote-protocol",\n  "version": "0.1.0"\n}\n',
    );
    writeFileSync(
      join(sandbox, 'packages/remote-client/package.json'),
      '{\n  "name": "@tidehand/remote-client",\n  "version": "0.1.0"\n}\n',
    );
    writeFileSync(
      join(sandbox, 'apps/mobile/app.config.ts'),
      [
        'export default {',
        '  expo: {',
        "    name: 'TideHand',",
        "    version: '0.1.0',",
        '    ios: {',
        "      buildNumber: '16',",
        '    },',
        '    android: {',
        '      versionCode: 3,',
        '    },',
        '  },',
        '};',
        '',
      ].join('\n'),
    );

    const dry = prepareRelease({ rootDir: sandbox, target: 'all', bump: 'minor', dryRun: true });
    assert.equal(dry.version, '0.2.0');
    assert.deepEqual(dry.tags, ['v0.2.0', 'mobile-v0.2.0', 'relay-v0.2.0']);
    assert.equal(JSON.parse(readFileSync(join(sandbox, 'package.json'), 'utf8')).version, '0.1.0');

    const live = prepareRelease({ rootDir: sandbox, target: 'all', bump: 'minor', dryRun: false });
    assert.equal(live.version, '0.2.0');
    assert.deepEqual(live.mobileBuild, { iosBuildNumber: '17', androidVersionCode: 4 });
    assert.equal(JSON.parse(readFileSync(join(sandbox, 'package.json'), 'utf8')).version, '0.2.0');
    assert.equal(JSON.parse(readFileSync(join(sandbox, 'apps/mobile/package.json'), 'utf8')).version, '0.2.0');
    assert.equal(
      JSON.parse(readFileSync(join(sandbox, 'packages/remote-relay/package.json'), 'utf8')).version,
      '0.2.0',
    );

    const updatedConfig = readFileSync(join(sandbox, 'apps/mobile/app.config.ts'), 'utf8');
    assert.match(updatedConfig, /version: '0\.2\.0'/);
    assert.match(updatedConfig, /buildNumber: '17'/);
    assert.match(updatedConfig, /versionCode: 4/);

    const noInc = updateMobileAppConfig(updatedConfig, '0.2.1', { incrementBuild: false });
    assert.equal(noInc.iosBuildNumber, '17');
    assert.equal(noInc.androidVersionCode, 4);
    assert.equal(updatePackageJsonVersion('{\n  "version": "0.1.0"\n}\n', '0.2.0'), '{\n  "version": "0.2.0"\n}\n');
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('packageUnsignedIosIpa strips _CodeSignature and embedded.mobileprovision from both .app and signed .ipa', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'tidehand-unsigned-ipa-test-'));
  try {
    const appDir = join(sandbox, 'TideHand.app');
    mkdirSync(join(appDir, '_CodeSignature'), { recursive: true });
    mkdirSync(join(appDir, 'PlugIns/TideHandNotificationService.appex/_CodeSignature'), { recursive: true });
    mkdirSync(join(appDir, 'Frameworks/Foo.framework/_CodeSignature'), { recursive: true });

    writeFileSync(join(appDir, 'Info.plist'), '<plist>app</plist>');
    writeFileSync(join(appDir, '_CodeSignature/CodeResources'), 'sig');
    writeFileSync(join(appDir, 'embedded.mobileprovision'), 'prov');
    writeFileSync(join(appDir, 'PlugIns/TideHandNotificationService.appex/_CodeSignature/CodeResources'), 'sig');
    writeFileSync(join(appDir, 'PlugIns/TideHandNotificationService.appex/embedded.mobileprovision'), 'prov');
    writeFileSync(join(appDir, 'Frameworks/Foo.framework/_CodeSignature/CodeResources'), 'sig');

    // Mode 1: directly from an .app bundle
    const fromAppOut = join(sandbox, 'out/from-app-unsigned.ipa');
    const appResult = packageUnsignedIosIpa({ appPath: appDir, outputPath: fromAppOut });
    assert.ok(existsSync(appResult.outputPath));
    assert.ok(existsSync(appResult.sha256Path));
    assert.match(readFileSync(appResult.sha256Path, 'utf8'), /^[0-9a-f]{64} {2}from-app-unsigned\.ipa\n$/);

    const appEntries = execFileSync('unzip', ['-Z1', fromAppOut], { encoding: 'utf8' });
    assert.match(appEntries, /Payload\/TideHand\.app\/Info\.plist/);
    assert.doesNotMatch(appEntries, /_CodeSignature/);
    assert.doesNotMatch(appEntries, /embedded\.mobileprovision/);

    // Mode 2: from a signed .ipa
    const payloadWrap = join(sandbox, 'signed-src/Payload/TideHand.app');
    mkdirSync(join(payloadWrap, '_CodeSignature'), { recursive: true });
    writeFileSync(join(payloadWrap, 'Info.plist'), '<plist>signed</plist>');
    writeFileSync(join(payloadWrap, '_CodeSignature/CodeResources'), 'sig');
    writeFileSync(join(payloadWrap, 'embedded.mobileprovision'), 'prov');
    const signedIpa = join(sandbox, 'signed.ipa');
    execFileSync('zip', ['-qry', signedIpa, 'Payload'], { cwd: join(sandbox, 'signed-src') });

    const fromSignedOut = join(sandbox, 'out/from-signed-unsigned.ipa');
    const signedResult = packageUnsignedIosIpa({ signedIpaPath: signedIpa, outputPath: fromSignedOut });
    assert.ok(signedResult.removedCount >= 2);
    const signedEntries = execFileSync('unzip', ['-Z1', fromSignedOut], { encoding: 'utf8' });
    assert.match(signedEntries, /Payload\/TideHand\.app\/Info\.plist/);
    assert.doesNotMatch(signedEntries, /_CodeSignature/);
    assert.doesNotMatch(signedEntries, /embedded\.mobileprovision/);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('release workflows enforce human-triggered policy, valid syntax, English headers, and GitHub Release uploads', () => {
  const workflowDir = join(REPO_ROOT, '.github/workflows');
  const readWf = (name: string) => readFileSync(join(workflowDir, name), 'utf8');

  const expectedWorkflows = [
    'ci.yml',
    'deploy-remote-workers.yml',
    'mobile-ota.yml',
    'prepare-release.yml',
    'publish-relay-docker.yml',
    'release-mobile.yml',
    'release.yml',
  ];

  // Redundant legacy split workflows must remain deleted.
  for (const removed of ['release-android.yml', 'release-ios.yml', 'mobile-updates-deploy.yml']) {
    assert.equal(existsSync(join(workflowDir, removed)), false, `Redundant workflow ${removed} should be removed`);
  }

  // Every active workflow must have an English `# Purpose:` header and never reference `secrets.` in step `if:`.
  for (const name of expectedWorkflows) {
    const content = readWf(name);
    assert.match(content, /^# Purpose:/m, `${name} must include an English '# Purpose:' header description`);
    for (const line of content.split('\n')) {
      if (/^\s+if:\s*/.test(line)) {
        assert.doesNotMatch(line, /\bsecrets\./, `${name} must not reference secrets in step if: ${line.trim()}`);
      }
    }
  }

  // No release/deploy workflow auto-publishes on push to `main`.
  for (const name of [
    'publish-relay-docker.yml',
    'deploy-remote-workers.yml',
    'release-mobile.yml',
    'mobile-ota.yml',
  ]) {
    const content = readWf(name);
    assert.doesNotMatch(
      content,
      /branches:\s*(\[\s*main\s*\]|\n\s*-\s*main)/,
      `${name} must not auto-run on push main`,
    );
  }

  // Unified Workers workflow covers all three Cloudflare Workers.
  const workersDeploy = readWf('deploy-remote-workers.yml');
  for (const service of ['relay-cf', 'push-cf', 'mobile-updates-worker']) {
    assert.match(workersDeploy, new RegExp(`- ${service}`), `deploy-remote-workers.yml must include ${service}`);
  }

  // Desktop release enables automatic release notes, SHA256SUMS, concurrency lock, manual tag_name,
  // .p8 key file materialization, Team ID verification, runner-temp key cleanup, and R2 mirror sync.
  const desktopRelease = readWf('release.yml');
  assert.match(desktopRelease, /generate_release_notes:\s*true/);
  assert.match(desktopRelease, /SHA256SUMS\.txt/);
  assert.match(desktopRelease, /concurrency:/);
  assert.match(desktopRelease, /tag_name:/);
  assert.match(desktopRelease, /materialize-apple-api-key\.mjs/);
  assert.match(desktopRelease, /APPLE_API_KEY:\s*\$\{\{\s*env\.APPLE_API_KEY_PATH\s*\}\}/);
  assert.match(desktopRelease, /rm -f "\$RUNNER_TEMP\/AuthKey\.p8"/);
  assert.doesNotMatch(desktopRelease, /APPLE_API_KEY:\s*\$\{\{\s*secrets\.APPLE_API_KEY\s*\}\}/);
  assert.match(desktopRelease, /sync_r2_mirror:/);
  assert.match(desktopRelease, /publish-desktop-mirror\.mjs/);
  assert.match(desktopRelease, /MOBILE_OTA_R2_ACCESS_KEY_ID/);

  // Mobile, OTA, and Relay all upload to GitHub Release with `make_latest: false`.
  for (const name of ['release-mobile.yml', 'mobile-ota.yml', 'publish-relay-docker.yml']) {
    const content = readWf(name);
    assert.match(content, /softprops\/action-gh-release@v2/, `${name} must upload assets to GitHub Release`);
    assert.match(content, /make_latest:\s*false/, `${name} must not override desktop Latest release badge`);
  }

  // Mobile release uploads unsigned iOS IPA using our stripping/packaging script, guards TestFlight/Android-only
  // profiles, and syncs non-draft production-apk artifacts + policy.json to the Cloudflare R2 mirror.
  const mobileRelease = readWf('release-mobile.yml');
  assert.match(mobileRelease, /package-unsigned-ios-ipa\.mjs/);
  assert.match(mobileRelease, /unsigned\.ipa/);
  assert.match(mobileRelease, /TestFlight submission requires profile=production/);
  assert.match(mobileRelease, /-\s*production-apk/);
  assert.match(mobileRelease, /profile=production-apk is Android-only/);
  assert.match(mobileRelease, /inputs\.profile == 'preview' \|\| inputs\.profile == 'production-apk'/);
  assert.match(mobileRelease, /EAS_SLUG:\s*\$\{\{\s*vars\.EAS_SLUG \|\| 'tidehand'\s*\}\}/);
  assert.doesNotMatch(mobileRelease, /EAS_SLUG:\s*\$\{\{\s*vars\.EAS_SLUG\s*\}\}/);
  assert.match(mobileRelease, /sync_r2_mirror:/);
  assert.match(mobileRelease, /publish-android-mirror\.mjs/);
  assert.match(
    mobileRelease,
    /if: inputs\.profile == 'production-apk' && inputs\.publish_github_release == true && inputs\.release_draft != true && inputs\.sync_r2_mirror != false/,
  );

  // Mobile OTA workflow passes platform & canonical EAS_SLUG fallback, resolves Android production APK + AAB
  // variants, and supports validated optional `extra_runtime_versions` transition targeting.
  const mobileOta = readWf('mobile-ota.yml');
  assert.match(mobileOta, /EAS_SLUG:\s*\$\{\{\s*vars\.EAS_SLUG \|\| 'tidehand'\s*\}\}/);
  assert.doesNotMatch(mobileOta, /EAS_SLUG:\s*\$\{\{\s*vars\.EAS_SLUG\s*\}\}/);
  assert.match(mobileOta, /TIDEHAND_MOBILE_PLATFORM="\$\{PLATFORM\}"/);
  assert.match(mobileOta, /TIDEHAND_ENABLE_SELF_UPDATE_APK="\$\{self_update_apk\}"/);
  assert.match(mobileOta, /android_variant:/);
  assert.match(mobileOta, /extra_runtime_versions:/);
  assert.match(mobileOta, /\^\[A-Za-z0-9\]\[A-Za-z0-9\._\+-\]\{0,127\}\$/);
  assert.match(mobileOta, /production-apk/);
  assert.match(mobileOta, /production-aab/);
});

test('materializeAppleApiKey decodes raw PEM and base64 secrets to a 0600 file and validates completeness', () => {
  const samplePem = [
    '-----BEGIN PRIVATE KEY-----',
    'MIGTAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBHkwdwIBAQQgAAAAAAAAAAAAAAAA',
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==',
    '-----END PRIVATE KEY-----',
  ].join('\n');
  const sampleBase64 = Buffer.from(samplePem, 'utf8').toString('base64');

  assert.equal(decodeAppleApiKeyPem(samplePem), `${samplePem}\n`);
  assert.equal(decodeAppleApiKeyPem(sampleBase64), `${samplePem}\n`);
  assert.equal(decodeAppleApiKeyPem(`${sampleBase64.slice(0, 20)}\n${sampleBase64.slice(20)}`), `${samplePem}\n`);
  assert.throws(() => decodeAppleApiKeyPem('not-a-valid-key'), /neither a valid PEM/);
  assert.throws(
    () => decodeAppleApiKeyPem(Buffer.from('hello world').toString('base64')),
    /does not contain a valid PEM/,
  );

  const sandbox = mkdtempSync(join(tmpdir(), 'tidehand-apple-api-key-'));
  try {
    const outPath = join(sandbox, 'AuthKey.p8');
    const githubEnv = join(sandbox, 'github.env');

    // Skips cleanly when signing cert or notarization secrets are absent.
    const noCert = materializeAppleApiKey({
      outPath,
      githubEnvPath: githubEnv,
      env: {
        MAC_CSC_LINK: '',
        APPLE_API_KEY_CONTENT: samplePem,
        APPLE_API_KEY_ID: 'ABC1234567',
        APPLE_API_ISSUER: 'uuid',
      },
    });
    assert.equal(noCert.materialized, false);
    assert.equal(existsSync(outPath), false);

    const noNotary = materializeAppleApiKey({
      outPath,
      githubEnvPath: githubEnv,
      env: { MAC_CSC_LINK: 'cert-b64' },
    });
    assert.equal(noNotary.materialized, false);

    // Rejects partially configured notarization secrets.
    assert.throws(
      () =>
        materializeAppleApiKey({
          outPath,
          githubEnvPath: githubEnv,
          env: { MAC_CSC_LINK: 'cert-b64', APPLE_API_KEY_CONTENT: sampleBase64, APPLE_API_KEY_ID: 'ABC1234567' },
        }),
      /Incomplete Apple notarization secrets.*APPLE_API_ISSUER/,
    );

    // Materializes base64 secret with 0600 permissions and exports APPLE_API_KEY_PATH.
    const ok = materializeAppleApiKey({
      outPath,
      githubEnvPath: githubEnv,
      env: {
        MAC_CSC_LINK: 'cert-b64',
        APPLE_API_KEY_CONTENT: sampleBase64,
        APPLE_API_KEY_ID: 'ABC1234567',
        APPLE_API_ISSUER: '00000000-0000-0000-0000-000000000000',
      },
    });
    assert.equal(ok.materialized, true);
    assert.equal(readFileSync(outPath, 'utf8'), `${samplePem}\n`);
    if (process.platform !== 'win32') {
      assert.equal(statSync(outPath).mode & 0o777, 0o600);
    }
    assert.equal(readFileSync(githubEnv, 'utf8'), `APPLE_API_KEY_PATH=${outPath}\n`);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('parseApksignerSchemes and assertRequiredApksignerSchemes enforce v1 + v2 + v3 Android APK signatures', () => {
  const fullVerbose = [
    'Verifies',
    'Verified using v1 scheme (JAR signing): true',
    'Verified using v2 scheme (APK Signature Scheme v2): true',
    'Verified using v3 scheme (APK Signature Scheme v3): true',
    'Verified using v3.1 scheme (APK Signature Scheme v3.1): false',
    'Signer #1 certificate DN: CN=TideHand, OU=Mobile, O=FiftySea, C=CN',
    'Signer #1 certificate SHA-256 digest: 92540abe09312dc27daccb6410e38223d6dadd89ceede22c8a77d54873138285',
  ].join('\n');

  const schemes = parseApksignerSchemes(fullVerbose);
  assert.deepEqual(schemes, { v1: true, v2: true, v3: true });
  assert.doesNotThrow(() => assertRequiredApksignerSchemes(schemes));
  assert.deepEqual(parseApksignerCertDigests(fullVerbose), [
    '92540abe09312dc27daccb6410e38223d6dadd89ceede22c8a77d54873138285',
  ]);

  const v2OnlyVerbose = [
    'Verifies',
    'Verified using v1 scheme (JAR signing): false',
    'Verified using v2 scheme (APK Signature Scheme v2): true',
    'Verified using v3 scheme (APK Signature Scheme v3): false',
  ].join('\n');
  const v2Only = parseApksignerSchemes(v2OnlyVerbose);
  assert.deepEqual(v2Only, { v1: false, v2: true, v3: false });
  assert.throws(() => assertRequiredApksignerSchemes(v2Only), /missing required signing scheme\(s\): v1, v3/);
  assert.deepEqual(buildApksignerVerifyArgs('/tmp/app.apk'), [
    'verify',
    '--verbose',
    '--print-certs',
    '--min-sdk-version',
    '21',
    '/tmp/app.apk',
  ]);

  const directBadging = [
    "package: name='com.fiftysea.tidehand.mobile' versionCode='50' versionName='0.1.7'",
    "uses-permission: name='android.permission.INTERNET'",
    "uses-permission: name='android.permission.REQUEST_INSTALL_PACKAGES'",
  ].join('\n');
  const directPerms = parseAapt2UsesPermissions(directBadging);
  assert.deepEqual(directPerms, ['android.permission.INTERNET', 'android.permission.REQUEST_INSTALL_PACKAGES']);
  assert.doesNotThrow(() => assertDirectApkInstallPermission(directPerms));

  const playBadging = [
    "package: name='com.fiftysea.tidehand.mobile' versionCode='50' versionName='0.1.7'",
    "uses-permission: name='android.permission.INTERNET'",
  ].join('\n');
  assert.throws(
    () => assertDirectApkInstallPermission(parseAapt2UsesPermissions(playBadging)),
    /missing android\.permission\.REQUEST_INSTALL_PACKAGES/,
  );
});

test('desktop mirror artifact allowlist and R2 SigV4 transport helper cover all release targets', () => {
  for (const valid of [
    'TideHand-0.1.40-mac-arm64.zip',
    'TideHand-0.1.40-mac-arm64.zip.blockmap',
    'TideHand-0.1.40-mac-x64.dmg',
    'TideHand-0.1.40-win-x64.exe',
    'TideHand-0.1.40-win-x64.exe.blockmap',
    'TideHand-0.1.40-linux-x86_64.AppImage',
    'TideHand-0.1.40-linux-arm64.AppImage',
  ]) {
    assert.match(valid, DESKTOP_MIRROR_ARTIFACT_RE, `Expected desktop mirror allowlist to accept ${valid}`);
  }
  assert.doesNotMatch('arbitrary.exe', DESKTOP_MIRROR_ARTIFACT_RE);
  assert.doesNotMatch('../policy.json', DESKTOP_MIRROR_ARTIFACT_RE);

  assert.equal(resolveR2S3Config({}), null);
  const s3 = resolveR2S3Config({
    CLOUDFLARE_ACCOUNT_ID: 'acc123',
    MOBILE_OTA_R2_ACCESS_KEY_ID: 'ak_test',
    MOBILE_OTA_R2_SECRET_ACCESS_KEY: 'sk_test',
  });
  assert.deepEqual(s3, {
    accountId: 'acc123',
    accessKeyId: 'ak_test',
    secretAccessKey: 'sk_test',
    endpoint: 'https://acc123.r2.cloudflarestorage.com',
    region: 'auto',
  });
  assert.equal(encodeR2ObjectKey('/desktop/TideHand 0.1.40.zip'), 'desktop/TideHand%200.1.40.zip');

  const headers = buildR2MirrorSigV4Headers({
    method: 'PUT',
    url: new URL('https://acc123.r2.cloudflarestorage.com/tidehand-mobile-updates/desktop/latest-mac.yml'),
    payloadHash: 'UNSIGNED-PAYLOAD',
    contentType: 'text/yaml; charset=utf-8',
    cacheControl: 'public, max-age=60, stale-while-revalidate=60',
    accessKeyId: 'ak_test',
    secretAccessKey: 'sk_test',
    now: new Date('2026-12-28T12:00:00.000Z'),
  });
  assert.equal(headers['x-amz-content-sha256'], 'UNSIGNED-PAYLOAD');
  assert.equal(headers['x-amz-date'], '20261228T120000Z');
  assert.equal(headers['content-type'], 'text/yaml; charset=utf-8');
  assert.equal(headers['cache-control'], 'public, max-age=60, stale-while-revalidate=60');
  assert.match(
    headers.authorization,
    /^AWS4-HMAC-SHA256 Credential=ak_test\/20261228\/auto\/s3\/aws4_request, SignedHeaders=cache-control;content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
  );
});
