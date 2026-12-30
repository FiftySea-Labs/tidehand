import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, createReadStream, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const entries = new Map([
  ['.apk', 'assets/fingerprint'],
  ['.aab', 'base/assets/fingerprint'],
]);

// Expo's Android file:fingerprint loader reads the entire asset without trimming it.
export function readAndroidRuntime(file) {
  const entry = entries.get(extname(file));
  if (!entry) throw new Error('Expected an APK or AAB.');
  const unzip = (flag) =>
    execFileSync('unzip', [flag, resolve(file), entry], { encoding: 'utf8', maxBuffer: 1024, stdio: 'pipe' });
  if (unzip('-Z1') !== entry + '\n') throw new Error(`Expected exactly one ${entry} in ${basename(file)}.`);
  const runtime = unzip('-p');
  if (!/^[0-9a-f]{40}$/.test(runtime)) throw new Error(`Invalid ${entry} in ${basename(file)}.`);
  return runtime;
}

export function androidAssets(version, variant) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Expected a stable Android release version.');
  const prefix = `tidehand-mobile-${version}-android-production`;
  const assets = [
    { variant: 'production-aab', name: `${prefix}.aab` },
    { variant: 'production-apk', name: `${prefix}-apk.apk` },
  ].filter((asset) => variant === 'all' || variant === asset.variant);
  if (!assets.length) throw new Error('Invalid Android variant.');
  return assets;
}

function releaseInfo(repo, tag) {
  try {
    const metadata = execFileSync(
      'gh',
      ['release', 'view', tag, '--repo', repo, '--json', 'tagName,isDraft,isPrerelease,assets'],
      { encoding: 'utf8', stdio: 'pipe', timeout: 30_000 },
    );
    return JSON.parse(metadata);
  } catch (error) {
    if (/release not found|HTTP 404/i.test(String(error.stderr))) return null;
    throw error;
  }
}

export async function waitForRelease(tag, targets, lookup, maxWaitMs, pause = sleep) {
  const deadline = Date.now() + maxWaitMs;
  const required = targets.flatMap(({ name }) => [name, name + '.sha256']);
  for (;;) {
    const release = lookup();
    if (release && (release.tagName !== tag || release.isPrerelease)) {
      throw new Error(`Expected a stable release for ${tag}.`);
    }
    const missing = required.filter(
      (name) => !release?.assets.some((asset) => asset.name === name && asset.state === 'uploaded' && asset.size > 0),
    );
    if (release && !release.isDraft && !missing.length) return release;
    const remaining = deadline - Date.now();
    const reason = release?.isDraft ? 'still a draft' : `missing ${missing.join(', ')}`;
    if (remaining <= 0)
      throw new Error(`${tag} is not ready (${reason}). Publish the requested native variants first.`);
    console.log(`Waiting for ${tag} (${reason}).`);
    await pause(Math.min(30_000, remaining));
  }
}

export async function verifyAndroidAsset(file, digest) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  const actual = hash.digest('hex');
  const checksum = readFileSync(file + '.sha256', 'utf8').trim();
  if (digest !== 'sha256:' + actual || checksum !== actual + '  ' + basename(file)) {
    throw new Error(`SHA-256 mismatch or missing release digest for ${basename(file)}.`);
  }
  return readAndroidRuntime(file);
}

// A version match alone does not make a newer JS bundle safe for an older native runtime.
export function assertCompatibleInputs(files) {
  const changed = files.filter(
    (file) => file && !/^apps\/mobile\/(?:(?:app|src|e2e)\/|index\.js$|AGENTS\.md$)/.test(file),
  );
  if (changed.length) {
    throw new Error(
      `Native inputs changed since the Android release. Check compatibility before publishing: ${changed.join(', ')}`,
    );
  }
}

async function resolveProduction() {
  const { GITHUB_REPOSITORY: repo, ANDROID_VARIANT: variant, ACTION: action, GITHUB_OUTPUT: output } = process.env;
  const { version } = JSON.parse(readFileSync('apps/mobile/package.json', 'utf8'));
  if (!['publish', 'rollout', 'rollback', 'status'].includes(action)) throw new Error('Invalid OTA action.');
  const targets = androidAssets(version, variant);
  const tag = `mobile-v${version}`;
  const release = await waitForRelease(
    tag,
    targets,
    () => releaseInfo(repo, tag),
    action === 'publish' ? 40 * 60_000 : 0,
  );
  if (action === 'publish') {
    execFileSync('git', ['fetch', '--no-tags', '--depth=1', 'origin', `refs/tags/${tag}`]);
    const files = execFileSync(
      'git',
      ['diff', '--no-renames', '--name-only', '-z', 'FETCH_HEAD', 'HEAD', '--', 'apps/mobile'],
      { encoding: 'utf8' },
    );
    assertCompatibleInputs(files.split('\0'));
  }

  const dir = mkdtempSync(join(tmpdir(), 'android-ota-'));
  try {
    const patterns = targets.flatMap(({ name }) => ['--pattern', name, '--pattern', name + '.sha256']);
    const args = ['release', 'download', tag, '--repo', repo, '--dir', dir, '--clobber', ...patterns];
    try {
      execFileSync('gh', args, { stdio: 'inherit', timeout: 240_000 });
    } catch {
      console.warn('Retrying the Android release download once before verification.');
      await sleep(5000);
      execFileSync('gh', args, { stdio: 'inherit', timeout: 240_000 });
    }
    const results = [];
    for (const target of targets) {
      const asset = release.assets.find((item) => item.name === target.name);
      const runtime = await verifyAndroidAsset(join(dir, target.name), asset.digest);
      console.log(`${tag} ${target.name} ${asset.digest} runtimeVersion=${runtime}`);
      results.push(`${target.variant}=${runtime}\n`);
    }
    appendFileSync(output, results.join(''));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, file] = process.argv.slice(2);
  if (command === 'inspect') {
    const runtime = readAndroidRuntime(file);
    const line = `Android ${basename(file)} runtimeVersion=${runtime}`;
    console.log(line);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, line + '\n');
  } else if (command === 'resolve') {
    resolveProduction().catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
  } else {
    throw new Error('Usage: node scripts/android-ota-runtime.mjs inspect <file.apk|file.aab> | resolve');
  }
}
