import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { create } from 'tar';
import { isManagedRuntime } from '../../shared/model-runtimes';
import { unpackRuntime } from './runtimes/archive';
import { darwinArm64Assets, type RuntimeAsset } from './runtimes/assets';
import { downloadRuntime } from './runtimes/download';
import { installRuntime, runtimeDirectory, withInstallLock } from './runtimes/install';

function assetFor(bytes: Uint8Array): RuntimeAsset {
  return {
    version: '1.0.0',
    url: 'https://github.com/example/runtime/releases/download/v1/darwin-arm64.tar.gz',
    downloadBytes: bytes.length,
    expandedLimit: 1_048_576,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    roots: ['pi'],
    entry: 'pi/pi',
    executables: {},
  };
}

test('runtime loading checks each redirect and discards bytes that do not match the lock', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-download-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'runtime.tar.gz');
  const asset = assetFor(new Uint8Array([1, 2, 3]));
  const signal = new AbortController().signal;
  await assert.rejects(
    downloadRuntime(
      asset,
      file,
      async () => Response.redirect('https://localhost/asset'),
      signal,
      () => {},
    ),
    { code: 'MODEL_RUNTIME_DOWNLOAD_SOURCE' },
  );
  await assert.rejects(
    downloadRuntime(
      asset,
      file,
      async () => new Response(new Uint8Array([3, 2, 1])),
      signal,
      () => {},
    ),
    { code: 'MODEL_RUNTIME_VERIFICATION_FAILED' },
  );
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  const attempts: string[] = [];
  await downloadRuntime(
    asset,
    file,
    async (url) => {
      attempts.push(url);
      if (attempts.length === 1) return new Response(null, { status: 503 });
      if (attempts.length === 2) return Response.redirect('https://release-assets.githubusercontent.com/asset');
      return new Response(new Uint8Array([1, 2, 3]));
    },
    signal,
    () => {},
  );
  assert.equal(attempts.length, 3);
  assert.deepEqual(await readFile(file), Buffer.from([1, 2, 3]));
});

test('opencode managed runtime asset is pinned to official npm registry with SHA-256 and team ID', async (t) => {
  assert.equal(isManagedRuntime('opencode'), true);
  const spec = darwinArm64Assets.opencode;
  assert.equal(new URL(spec.url).hostname, 'registry.npmjs.org');
  assert.match(spec.sha256, /^[a-f0-9]{64}$/u);
  assert.equal(spec.entry, 'package/bin/opencode');
  assert.match(spec.executables['package/bin/opencode'] ?? '', /^[a-f0-9]{64}$/u);
  assert.equal(spec.team, '5NZ4Q7NXJ4');

  const dir = await mkdtemp(join(tmpdir(), 'tidehand-npm-host-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'opencode.tgz');
  const bytes = new Uint8Array([9, 8, 7, 6]);
  const npmAsset: RuntimeAsset = {
    ...assetFor(bytes),
    url: 'https://registry.npmjs.org/@opencode/cli-darwin-arm64/-/cli-darwin-arm64-2.2.5.tgz',
  };
  await downloadRuntime(
    npmAsset,
    file,
    async () => new Response(bytes),
    new AbortController().signal,
    () => {},
  );
  assert.deepEqual(await readFile(file), Buffer.from(bytes));
});

test('runtime extraction rejects archives with links before writing anything', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-archive-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'pi'));
  await writeFile(join(dir, 'pi', 'pi'), 'fixture', { mode: 0o700 });
  await symlink('../elsewhere', join(dir, 'pi', 'link'));
  const file = join(dir, 'runtime.tar.gz');
  await create({ file, cwd: dir, gzip: true }, ['pi']);
  const bytes = await readFile(file);
  const destination = join(dir, 'out');
  await mkdir(destination);
  await assert.rejects(unpackRuntime(file, destination, assetFor(bytes), new AbortController().signal), {
    code: 'MODEL_RUNTIME_VERIFICATION_FAILED',
  });
  await assert.rejects(readFile(join(destination, 'pi', 'pi')), { code: 'ENOENT' });
});

test('runtime installation serializes callers and leaves the previous version usable after failed activation', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-install-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'pi'));
  await writeFile(join(dir, 'pi', 'pi'), 'fixture', { mode: 0o700 });
  const archive = join(dir, 'runtime.tar.gz');
  await create({ file: archive, cwd: dir, gzip: true }, ['pi']);
  const bytes = new Uint8Array(await readFile(archive));
  const asset = assetFor(bytes);
  const signal = new AbortController().signal;
  const root = join(dir, 'managed');
  const fetchAsset = async () => new Response(bytes);
  let downloads = 0;
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const first = withInstallLock(root, signal, async () => {
    entered();
    const installed = await installRuntime(
      root,
      asset,
      async () => {
        downloads++;
        return fetchAsset();
      },
      signal,
      () => {},
      async (file) => {
        await delay(50);
        assert.equal(await readFile(file, 'utf8'), 'fixture');
      },
    );
    assert.equal(await readFile(installed, 'utf8'), 'fixture');
  });
  await ready;
  const next = withInstallLock(root, signal, async () => {
    assert.equal(await readFile(join(runtimeDirectory(root, asset), asset.entry), 'utf8'), 'fixture');
  });
  await Promise.all([first, next]);
  assert.equal(downloads, 1);
  const upgrade = { ...asset, version: '1.1.0' };
  await assert.rejects(
    withInstallLock(root, signal, () =>
      installRuntime(
        root,
        upgrade,
        fetchAsset,
        signal,
        () => {},
        async () => {
          throw new Error('incompatible handshake');
        },
      ),
    ),
    /incompatible handshake/u,
  );
  await assert.rejects(readFile(join(runtimeDirectory(root, upgrade), asset.entry)), { code: 'ENOENT' });
  assert.equal(await readFile(join(runtimeDirectory(root, asset), asset.entry), 'utf8'), 'fixture');
});
