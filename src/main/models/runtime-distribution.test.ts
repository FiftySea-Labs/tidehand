import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { promisify } from 'node:util';
import { create } from 'tar';
import { formatHostError } from '../../../packages/i18n/src/index';
import { HostError } from '../../shared/host';
import { isManagedRuntime, type ManagedRuntime } from '../../shared/model-runtimes';
import { ChildProcesses } from './process';
import { unpackRuntime } from './runtimes/archive';
import {
  darwinArm64Assets,
  darwinX64Assets,
  resolveManagedRuntimeAssets,
  resolveManagedRuntimeFallbacks,
  type RuntimeAsset,
} from './runtimes/assets';
import { downloadRuntime } from './runtimes/download';
import { installRuntime, runtimeDirectory, withInstallLock } from './runtimes/install';
import { createRuntimeManager } from './runtimes/manager';
import { fileDigest, hasMachOArch, localCandidates } from './runtimes/probe';

const execFileAsync = promisify(execFile);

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

test('darwin-x64 managed runtime manifest pins all four runtimes with valid hashes and team metadata', () => {
  const resolved = resolveManagedRuntimeAssets('darwin', 'x64');
  assert.equal(resolved, darwinX64Assets);
  assert.ok(resolveManagedRuntimeFallbacks('darwin', 'x64'));

  const runtimes: ManagedRuntime[] = ['codex', 'pi', 'antigravity', 'opencode'];
  for (const kind of runtimes) {
    const x64 = darwinX64Assets[kind];
    const arm64 = darwinArm64Assets[kind];
    assert.equal(x64.version, arm64.version);
    assert.match(x64.sha256, /^[a-f0-9]{64}$/u);
    assert.notEqual(x64.sha256, arm64.sha256);
    assert.ok(x64.downloadBytes > 0);
    assert.ok(x64.expandedLimit > x64.downloadBytes);
    assert.equal(x64.entry, arm64.entry);
    assert.deepEqual(x64.roots, arm64.roots);
    assert.match(x64.executables[x64.entry] ?? '', /^[a-f0-9]{64}$/u);
    assert.notEqual(x64.executables[x64.entry], arm64.executables[arm64.entry]);
  }
  assert.equal(darwinX64Assets.codex.team, '2DC432GLL2');
  assert.equal(darwinX64Assets.antigravity.team, 'EQHXZ8M8AV');
  assert.equal(darwinX64Assets.opencode.team, '5NZ4Q7NXJ4');
  assert.equal(darwinX64Assets.pi.team, undefined);
  assert.equal(darwinX64Assets.pi.adHocResign, true);
  assert.match(darwinX64Assets.codex.url, /codex-package-x86_64-apple-darwin\.tar\.gz$/u);
  assert.match(darwinX64Assets.pi.url, /pi-darwin-x64\.tar\.gz$/u);
  assert.match(darwinX64Assets.antigravity.url, /agy_cli_mac_x64\.tar\.gz$/u);
  assert.match(darwinX64Assets.opencode.url, /@opencode\/cli-darwin-x64\/-\/cli-darwin-x64-2\.4\.4\.tgz$/u);
});

test('hasMachOArch verifies thin arm64, thin x86_64, big-endian, and universal Mach-O binaries', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-macho-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const writeHeader = async (name: string, bytes: Buffer) => {
    const file = join(dir, name);
    await writeFile(file, bytes);
    return file;
  };

  // Thin 64-bit little-endian Mach-O: MH_CIGAM_64 (0xcffaedfe in BE)
  const thinArm64 = Buffer.alloc(16);
  thinArm64.writeUInt32BE(0xcffaedfe, 0);
  thinArm64.writeUInt32LE(0x0100000c, 4);
  const thinArm64Path = await writeHeader('thin-arm64', thinArm64);

  const thinX64 = Buffer.alloc(16);
  thinX64.writeUInt32BE(0xcffaedfe, 0);
  thinX64.writeUInt32LE(0x01000007, 4);
  const thinX64Path = await writeHeader('thin-x64', thinX64);

  // Thin 64-bit big-endian Mach-O: MH_MAGIC_64 (0xfeedfacf)
  const thinX64Be = Buffer.alloc(16);
  thinX64Be.writeUInt32BE(0xfeedfacf, 0);
  thinX64Be.writeUInt32BE(0x01000007, 4);
  const thinX64BePath = await writeHeader('thin-x64-be', thinX64Be);

  // Universal (fat) Mach-O: FAT_MAGIC (0xcafebabe), 2 slices (arm64 + x86_64), stride 20
  const fatUniversal = Buffer.alloc(8 + 2 * 20);
  fatUniversal.writeUInt32BE(0xcafebabe, 0);
  fatUniversal.writeUInt32BE(2, 4);
  fatUniversal.writeUInt32BE(0x0100000c, 8);
  fatUniversal.writeUInt32BE(0x01000007, 28);
  const fatUniversalPath = await writeHeader('fat-universal', fatUniversal);

  // Fat 64-bit Mach-O: FAT_MAGIC_64 (0xcafebabf), 1 slice (x86_64), stride 32
  const fat64X64 = Buffer.alloc(8 + 32);
  fat64X64.writeUInt32BE(0xcafebabf, 0);
  fat64X64.writeUInt32BE(1, 4);
  fat64X64.writeUInt32BE(0x01000007, 8);
  const fat64X64Path = await writeHeader('fat64-x64', fat64X64);

  const nonMachOPath = await writeHeader('script.sh', Buffer.from('#!/bin/sh\necho hi\n'));

  assert.equal(await hasMachOArch(thinArm64Path, 'arm64'), true);
  assert.equal(await hasMachOArch(thinArm64Path, 'x64'), false);
  assert.equal(await hasMachOArch(thinX64Path, 'x64'), true);
  assert.equal(await hasMachOArch(thinX64Path, 'arm64'), false);
  assert.equal(await hasMachOArch(thinX64BePath, 'x64'), true);
  assert.equal(await hasMachOArch(thinX64BePath, 'arm64'), false);
  assert.equal(await hasMachOArch(fatUniversalPath, 'arm64'), true);
  assert.equal(await hasMachOArch(fatUniversalPath, 'x64'), true);
  assert.equal(await hasMachOArch(fat64X64Path, 'x64'), true);
  assert.equal(await hasMachOArch(fat64X64Path, 'arm64'), false);
  assert.equal(await hasMachOArch(nonMachOPath, 'x64'), false);
  assert.equal(await hasMachOArch(thinX64Path, 'ppc64'), false);
});

test('localCandidates resolves npm codex vendor binary matching the requested macOS architecture', async (t) => {
  const fakeHome = await mkdtemp(join(tmpdir(), 'tidehand-local-cand-'));
  t.after(() => rm(fakeHome, { recursive: true, force: true }));

  const binDir = join(fakeHome, 'bin');
  const pkgBinDir = join(fakeHome, 'lib', 'node_modules', '@openai', 'codex', 'bin');
  await mkdir(binDir, { recursive: true, mode: 0o755 });
  await mkdir(pkgBinDir, { recursive: true, mode: 0o755 });
  await chmod(pkgBinDir, 0o755);
  const codexJs = join(pkgBinDir, 'codex.js');
  await writeFile(codexJs, '#!/usr/bin/env node\n', { mode: 0o755 });
  await symlink(codexJs, join(binDir, 'codex'));

  const resolvedHome = await realpath(fakeHome);
  const x64Candidates = [...(await localCandidates('codex', [binDir], 'x64', resolvedHome, 'darwin'))];
  const arm64Candidates = [...(await localCandidates('codex', [binDir], 'arm64', resolvedHome, 'darwin'))];
  const linuxX64Candidates = [...(await localCandidates('codex', [binDir], 'x64', resolvedHome, 'linux'))];

  assert.ok(
    x64Candidates.some((item) => item.endsWith('/@openai/codex-darwin-x64/vendor/x86_64-apple-darwin/bin/codex')),
    `Expected x64 vendor binary, got: ${x64Candidates.join(', ')}`,
  );
  assert.ok(
    arm64Candidates.some((item) => item.endsWith('/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex')),
    `Expected arm64 vendor binary, got: ${arm64Candidates.join(', ')}`,
  );
  assert.ok(
    linuxX64Candidates.some((item) => item.endsWith('/@openai/codex/bin/codex.js')),
    `Expected Linux x64 codex.js to stay unmodified, got: ${linuxX64Candidates.join(', ')}`,
  );
  assert.ok(
    linuxX64Candidates.every((item) => !item.includes('codex-darwin-')),
    `Linux x64 must not rewrite to darwin vendor binary: ${linuxX64Candidates.join(', ')}`,
  );
});

test('runtime manager prefers usable local CLI before failing with MODEL_RUNTIME_PLATFORM_UNSUPPORTED', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-fallback-mgr-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const localPi = join(dir, 'pi');
  await writeFile(localPi, '#!/bin/sh\necho 1.6.1\n', { mode: 0o755 });

  const processes = new ChildProcesses();
  t.after(() => processes.close());

  let preference: 'auto' | 'local' | 'managed' = 'auto';
  let localCandidatesList = [localPi];
  const probeCalls: Array<{ path: string; managed: boolean; hasAsset: boolean }> = [];

  const manager = createRuntimeManager({
    root: join(dir, 'managed'),
    processes,
    development: false,
    platform: 'linux',
    arch: 'x64',
    managedAssets: {},
    sourcePreference: () => preference,
    loginPaths: async () => [dir],
    localCandidates: async () => localCandidatesList,
    probeRuntime: async (_kind, candidate, asset, _procs, _signal, managed) => {
      probeCalls.push({ path: candidate, managed, hasAsset: Boolean(asset) });
      return '1.6.1';
    },
  });
  t.after(() => manager.close());

  // In auto mode, local CLI is discovered and accepted even with no managed asset for the platform.
  const autoResult = await manager.ensure('pi');
  assert.equal(autoResult.source, 'local');
  assert.equal(autoResult.path, localPi);
  assert.equal(autoResult.version, '1.6.1');
  assert.deepEqual(probeCalls[0], { path: localPi, managed: false, hasAsset: false });

  // In local mode, local CLI is also accepted.
  manager.invalidate('pi');
  preference = 'local';
  const localResult = await manager.ensure('pi');
  assert.equal(localResult.source, 'local');

  // In managed mode on a platform without managed assets, skips local and throws MODEL_RUNTIME_PLATFORM_UNSUPPORTED.
  manager.invalidate('pi');
  preference = 'managed';
  await assert.rejects(manager.ensure('pi'), { code: 'MODEL_RUNTIME_PLATFORM_UNSUPPORTED' });

  // In auto mode with no usable local CLI and no managed assets, throws MODEL_RUNTIME_PLATFORM_UNSUPPORTED.
  manager.invalidate('pi');
  preference = 'auto';
  localCandidatesList = [];
  await assert.rejects(manager.ensure('pi'), { code: 'MODEL_RUNTIME_PLATFORM_UNSUPPORTED' });
});

test('installRuntime verifies pinned upstream SHA-256 before ad-hoc re-signing non-team macOS binaries', async (t) => {
  if (process.platform !== 'darwin') return;
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-adhoc-resign-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await mkdir(join(dir, 'pi'));
  const binaryPath = join(dir, 'pi', 'pi');
  await copyFile('/usr/bin/true', binaryPath);
  await chmod(binaryPath, 0o755);
  // Strip signature so `codesign --verify --strict` fails prior to installRuntime ad-hoc re-signing.
  await execFileAsync('/usr/bin/codesign', ['--remove-signature', binaryPath]);
  const upstreamBinarySha = await fileDigest(binaryPath);

  const archive = join(dir, 'pi.tar.gz');
  await create({ file: archive, cwd: dir, gzip: true }, ['pi']);
  const bytes = new Uint8Array(await readFile(archive));

  const badAsset: RuntimeAsset = {
    ...assetFor(bytes),
    executables: { 'pi/pi': '0'.repeat(64) },
    adHocResign: true,
  };
  const root = join(dir, 'managed');
  await mkdir(root, { recursive: true });
  await assert.rejects(
    installRuntime(
      root,
      badAsset,
      async () => new Response(bytes),
      new AbortController().signal,
      () => {},
      async () => {},
    ),
    { code: 'MODEL_RUNTIME_VERIFICATION_FAILED' },
  );

  const goodAsset: RuntimeAsset = {
    ...assetFor(bytes),
    executables: { 'pi/pi': upstreamBinarySha },
    adHocResign: true,
  };
  let verifiedAsset: RuntimeAsset | undefined;
  const installed = await installRuntime(
    root,
    goodAsset,
    async () => new Response(bytes),
    new AbortController().signal,
    () => {},
    async (candidate, effectiveAsset) => {
      verifiedAsset = effectiveAsset;
      assert.equal(await fileDigest(candidate), effectiveAsset.executables['pi/pi']);
    },
  );
  assert.ok(verifiedAsset);
  assert.notEqual(verifiedAsset.executables['pi/pi'], upstreamBinarySha);
  assert.equal(await fileDigest(installed), verifiedAsset.executables['pi/pi']);
  await execFileAsync('/usr/bin/codesign', ['--verify', '--strict', installed]);
});

test('runtime manager persists ad-hoc re-signed executable digests in current.json across restarts', async (t) => {
  if (process.platform !== 'darwin') return;
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-mgr-resign-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await mkdir(join(dir, 'src', 'pi'), { recursive: true });
  const binaryPath = join(dir, 'src', 'pi', 'pi');
  await copyFile('/usr/bin/true', binaryPath);
  await chmod(binaryPath, 0o755);
  await execFileAsync('/usr/bin/codesign', ['--remove-signature', binaryPath]);
  const upstreamBinarySha = await fileDigest(binaryPath);

  const archive = join(dir, 'pi.tar.gz');
  await create({ file: archive, cwd: join(dir, 'src'), gzip: true }, ['pi']);
  const bytes = new Uint8Array(await readFile(archive));
  const piAsset: RuntimeAsset = {
    ...assetFor(bytes),
    executables: { 'pi/pi': upstreamBinarySha },
    adHocResign: true,
  };

  const processes = new ChildProcesses();
  t.after(() => processes.close());
  const managedRoot = join(dir, 'managed');
  let fetchCalls = 0;

  const makeManager = () =>
    createRuntimeManager({
      root: managedRoot,
      processes,
      development: false,
      platform: 'darwin',
      arch: 'x64',
      managedAssets: { pi: piAsset },
      sourcePreference: () => 'managed',
      fetchAsset: async () => {
        fetchCalls += 1;
        return new Response(bytes);
      },
      probeRuntime: async (_kind, candidate, asset, _procs, _signal, managed) => {
        assert.equal(managed, true);
        assert.ok(asset);
        await execFileAsync('/usr/bin/codesign', ['--verify', '--strict', candidate]);
        assert.equal(await fileDigest(candidate), asset.executables[asset.entry]);
        return asset.version;
      },
    });

  const first = makeManager();
  t.after(() => first.close());
  const installed = await first.ensure('pi');
  assert.equal(installed.source, 'managed');
  assert.equal(fetchCalls, 1);

  const currentJson = JSON.parse(await readFile(join(managedRoot, 'pi', 'current.json'), 'utf8')) as {
    executableDigests?: Record<string, string>;
  };
  assert.ok(currentJson.executableDigests?.['pi/pi']);
  assert.notEqual(currentJson.executableDigests['pi/pi'], upstreamBinarySha);

  // Restarted manager reuses the already installed ad-hoc re-signed binary without re-downloading.
  const second = makeManager();
  t.after(() => second.close());
  const reused = await second.ensure('pi');
  assert.equal(reused.source, 'managed');
  assert.equal(reused.path, installed.path);
  assert.equal(fetchCalls, 1);
});

test('current.json rejects path traversal and malformed executableDigests cannot bypass pinned hash checks', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-mgr-security-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const managedRoot = join(dir, 'managed');
  const piRoot = join(managedRoot, 'pi');
  await mkdir(piRoot, { recursive: true });

  // Place a decoy binary outside the managed root.
  const outsideDir = join(dir, 'outside');
  await mkdir(join(outsideDir, 'pi'), { recursive: true });
  await writeFile(join(outsideDir, 'pi', 'pi'), 'decoy', { mode: 0o755 });

  const pinnedBytes = new Uint8Array([1, 2, 3, 4]);
  const pinnedEntrySha = 'a'.repeat(64);
  const piAsset: RuntimeAsset = {
    ...assetFor(pinnedBytes),
    executables: { 'pi/pi': pinnedEntrySha },
    adHocResign: true,
  };
  const pinnedDir = runtimeDirectory(piRoot, piAsset);
  await mkdir(join(pinnedDir, 'pi'), { recursive: true });
  await writeFile(join(pinnedDir, 'pi', 'pi'), 'installed-binary', { mode: 0o755 });

  const processes = new ChildProcesses();
  t.after(() => processes.close());

  const observedHashes: Array<string | undefined> = [];
  const manager = createRuntimeManager({
    root: managedRoot,
    processes,
    development: false,
    platform: 'darwin',
    arch: 'x64',
    managedAssets: { pi: piAsset },
    sourcePreference: () => 'managed',
    fetchAsset: async () => new Response(null, { status: 404 }),
    probeRuntime: async (_kind, _candidate, asset, _procs, _signal, managed) => {
      assert.equal(managed, true);
      observedHashes.push(asset?.executables[asset.entry]);
      throw new Error('stop-after-inspect');
    },
  });
  t.after(() => manager.close());

  // 1. Path traversal via dirName or entry is rejected.
  await writeFile(
    join(piRoot, 'current.json'),
    JSON.stringify({ version: piAsset.version, dirName: '../../outside', entry: 'pi/pi' }),
  );
  assert.equal(await manager.readActiveManaged('pi'), undefined);

  await writeFile(
    join(piRoot, 'current.json'),
    JSON.stringify({
      version: piAsset.version,
      dirName: piAsset.version + '-' + piAsset.sha256.slice(0, 12),
      entry: '../../../outside/pi/pi',
    }),
  );
  assert.equal(await manager.readActiveManaged('pi'), undefined);

  // 2. Empty, non-hex, or missing-entry executableDigests must never clear pinned base.executables['pi/pi'].
  for (const badDigests of [{ 'pi/pi': '' }, { 'pi/pi': 'not-a-sha256' }, { other: 'b'.repeat(64) }]) {
    observedHashes.length = 0;
    await writeFile(
      join(piRoot, 'current.json'),
      JSON.stringify({
        version: piAsset.version,
        dirName: piAsset.version + '-' + piAsset.sha256.slice(0, 12),
        entry: 'pi/pi',
        executableDigests: badDigests,
      }),
    );
    await assert.rejects(manager.ensure('pi'));
    assert.ok(observedHashes.length > 0);
    assert.ok(
      observedHashes.every((hash) => hash === pinnedEntrySha),
      `Expected pinned hash ${pinnedEntrySha} to remain enforced, got: ${JSON.stringify(observedHashes)}`,
    );
  }
});

test('concurrent managers preparing an adHocResign runtime share the install without redundant downloads', async (t) => {
  if (process.platform !== 'darwin') return;
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-mgr-race-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await mkdir(join(dir, 'src', 'pi'), { recursive: true });
  const binaryPath = join(dir, 'src', 'pi', 'pi');
  await copyFile('/usr/bin/true', binaryPath);
  await chmod(binaryPath, 0o755);
  await execFileAsync('/usr/bin/codesign', ['--remove-signature', binaryPath]);
  const upstreamBinarySha = await fileDigest(binaryPath);

  const archive = join(dir, 'pi.tar.gz');
  await create({ file: archive, cwd: join(dir, 'src'), gzip: true }, ['pi']);
  const bytes = new Uint8Array(await readFile(archive));
  const piAsset: RuntimeAsset = {
    ...assetFor(bytes),
    executables: { 'pi/pi': upstreamBinarySha },
    adHocResign: true,
  };

  const processes = new ChildProcesses();
  t.after(() => processes.close());
  const managedRoot = join(dir, 'managed');
  let fetchCalls = 0;

  const makeManager = () =>
    createRuntimeManager({
      root: managedRoot,
      processes,
      development: false,
      platform: 'darwin',
      arch: 'x64',
      managedAssets: { pi: piAsset },
      sourcePreference: () => 'managed',
      fetchAsset: async () => {
        fetchCalls += 1;
        await delay(40);
        return new Response(bytes);
      },
      probeRuntime: async (_kind, candidate, asset, _procs, _signal, managed) => {
        assert.equal(managed, true);
        assert.ok(asset);
        await execFileAsync('/usr/bin/codesign', ['--verify', '--strict', candidate]);
        assert.equal(await fileDigest(candidate), asset.executables[asset.entry]);
        return asset.version;
      },
    });

  const m1 = makeManager();
  const m2 = makeManager();
  t.after(() => m1.close());
  t.after(() => m2.close());

  const [r1, r2] = await Promise.all([m1.ensure('pi'), m2.ensure('pi')]);
  assert.equal(r1.path, r2.path);
  assert.equal(fetchCalls, 1);
});

test('installRuntime records executable SHA-256 for dynamic adHocResign updates even when signature is already valid', async (t) => {
  if (process.platform !== 'darwin') return;
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-dynamic-valid-sig-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await mkdir(join(dir, 'src', 'pi'), { recursive: true });
  const binaryPath = join(dir, 'src', 'pi', 'pi');
  await copyFile('/usr/bin/true', binaryPath);
  await chmod(binaryPath, 0o755);
  await execFileAsync('/usr/bin/codesign', ['--force', '--sign', '-', binaryPath]);
  const expectedSha = await fileDigest(binaryPath);

  const archive = join(dir, 'pi.tar.gz');
  await create({ file: archive, cwd: join(dir, 'src'), gzip: true }, ['pi']);
  const bytes = new Uint8Array(await readFile(archive));

  const dynamicAsset: RuntimeAsset = {
    ...assetFor(bytes),
    executables: {},
    adHocResign: true,
  };
  const root = join(dir, 'managed');
  await mkdir(root, { recursive: true });
  let verifiedDigest: string | undefined;
  await installRuntime(
    root,
    dynamicAsset,
    async () => new Response(bytes),
    new AbortController().signal,
    () => {},
    async (_candidate, effectiveAsset) => {
      verifiedDigest = effectiveAsset.executables['pi/pi'];
    },
  );
  assert.equal(verifiedDigest, expectedSha);
});

test('MODEL_RUNTIME_PLATFORM_UNSUPPORTED copy is platform-neutral and guides local CLI installation', () => {
  const en = formatHostError('MODEL_RUNTIME_PLATFORM_UNSUPPORTED', 'en').message;
  const zh = formatHostError('MODEL_RUNTIME_PLATFORM_UNSUPPORTED', 'zh-CN').message;
  assert.ok(!/Mac/u.test(en), `Expected platform-neutral English copy, got: ${en}`);
  assert.ok(!/Mac/u.test(zh), `Expected platform-neutral Chinese copy, got: ${zh}`);
  assert.match(en, /CLI/u);
  assert.match(zh, /CLI/u);
});

test('downloadRuntime supports npm SHA-512 SRI integrity with bounded maxDownloadBytes and rejects mismatches', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-sri-download-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const bytes = new Uint8Array([10, 20, 30, 40, 50, 60]);
  const sri = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
  const sriAsset: RuntimeAsset = {
    version: '2.5.0',
    url: 'https://registry.npmjs.org/@opencode/cli-darwin-arm64/-/cli-darwin-arm64-2.5.0.tgz',
    downloadBytes: 100,
    maxDownloadBytes: 1024,
    expandedLimit: 4096,
    sha256: '',
    integrity: sri,
    roots: ['package'],
    entry: 'package/bin/opencode',
    executables: {},
  };

  const okFile = join(dir, 'ok.tgz');
  await downloadRuntime(
    sriAsset,
    okFile,
    async () => new Response(bytes, { headers: { 'content-length': String(bytes.byteLength) } }),
    new AbortController().signal,
    () => {},
  );
  assert.deepEqual(await readFile(okFile), Buffer.from(bytes));

  // Corrupt payload fails closed with MODEL_RUNTIME_VERIFICATION_FAILED.
  const badFile = join(dir, 'bad.tgz');
  await assert.rejects(
    downloadRuntime(
      sriAsset,
      badFile,
      async () => new Response(new Uint8Array([10, 20, 30, 40, 50, 99])),
      new AbortController().signal,
      () => {},
    ),
    { code: 'MODEL_RUNTIME_VERIFICATION_FAILED' },
  );

  // Oversize payload beyond maxDownloadBytes fails closed.
  const bigFile = join(dir, 'big.tgz');
  await assert.rejects(
    downloadRuntime(
      { ...sriAsset, maxDownloadBytes: 4 },
      bigFile,
      async () => new Response(bytes),
      new AbortController().signal,
      () => {},
    ),
    { code: 'MODEL_RUNTIME_VERIFICATION_FAILED' },
  );

  // Malformed sha256, malformed integrity, and non-finite maxDownloadBytes fail closed.
  for (const malformed of [
    { ...sriAsset, sha256: 'not-hex' },
    { ...sriAsset, integrity: 'md5-deadbeef' },
    { ...sriAsset, maxDownloadBytes: Number.POSITIVE_INFINITY },
    { ...sriAsset, maxDownloadBytes: Number.NaN },
  ]) {
    await assert.rejects(
      downloadRuntime(
        malformed,
        join(dir, `malformed-${Math.random().toString(16).slice(2)}.tgz`),
        async () => {
          throw new Error('fetch should not be called for malformed verification metadata');
        },
        new AbortController().signal,
        () => {},
      ),
      { code: 'MODEL_RUNTIME_VERIFICATION_FAILED' },
    );
  }
});

test('createRuntimeManager prefers latest verified upstream asset on first install and falls back to pinned baseline on failure', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-latest-first-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const makeArchive = async (label: string) => {
    const src = join(dir, `src-${label}`);
    await mkdir(join(src, 'pi'), { recursive: true });
    await writeFile(join(src, 'pi', 'pi'), `#!/bin/sh\necho ${label}\n`, { mode: 0o755 });
    const tgz = join(dir, `${label}.tar.gz`);
    await create({ file: tgz, cwd: src, gzip: true }, ['pi']);
    return new Uint8Array(await readFile(tgz));
  };

  const pinnedBytes = await makeArchive('1.6.1');
  const latestBytes = await makeArchive('1.9.0');
  const pinnedAsset: RuntimeAsset = {
    ...assetFor(pinnedBytes),
    version: '1.6.1',
    url: 'https://github.com/org/pi-1.6.1.tgz',
  };
  const latestAsset: RuntimeAsset = {
    ...assetFor(latestBytes),
    version: '1.9.0',
    url: 'https://github.com/org/pi-1.9.0.tgz',
    sha256: '',
    integrity: `sha512-${createHash('sha512').update(latestBytes).digest('base64')}`,
    maxDownloadBytes: 1024 * 1024,
    executables: {},
  };

  // Case 1: Latest upstream asset succeeds verification -> installed directly on first run.
  const processes = new ChildProcesses();
  t.after(() => processes.close());
  const root1 = join(dir, 'mgr-latest');
  const mgr1 = createRuntimeManager({
    root: root1,
    processes,
    development: false,
    platform: 'darwin',
    arch: 'arm64',
    managedAssets: { pi: pinnedAsset },
    sourcePreference: () => 'managed',
    loginPaths: async () => [],
    localCandidates: async () => [],
    resolveLatestAsset: async () => latestAsset,
    fetchAsset: async (url) => new Response(url.includes('1.9.0') ? latestBytes : pinnedBytes),
    probeRuntime: async (_kind, exe, asset) => {
      await readFile(exe);
      return asset?.version ?? '1.9.0';
    },
  });
  t.after(() => mgr1.close());
  const res1 = await mgr1.ensure('pi');
  assert.equal(res1.source, 'managed');
  assert.equal(res1.version, '1.9.0');

  // Case 2: Latest upstream asset fails probe verification -> automatically falls back to pinned 1.6.1.
  const root2 = join(dir, 'mgr-fallback');
  const mgr2 = createRuntimeManager({
    root: root2,
    processes,
    development: false,
    platform: 'darwin',
    arch: 'arm64',
    managedAssets: { pi: pinnedAsset },
    sourcePreference: () => 'managed',
    loginPaths: async () => [],
    localCandidates: async () => [],
    resolveLatestAsset: async () => latestAsset,
    fetchAsset: async (url) => new Response(url.includes('1.9.0') ? latestBytes : pinnedBytes),
    probeRuntime: async (_kind, _exe, asset) => {
      if (asset?.version === '1.9.0') throw new HostError('MODEL_RUNTIME_INCOMPATIBLE');
      return asset?.version ?? '1.6.1';
    },
  });
  t.after(() => mgr2.close());
  const res2 = await mgr2.ensure('pi');
  assert.equal(res2.source, 'managed');
  assert.equal(res2.version, '1.6.1');

  // Case 3: Concurrent upgrade completes while prepare() is resolving latest -> re-check inside
  // the install lock reuses the newer 1.9.0 release instead of downgrading to pinned 1.6.1.
  const root3 = join(dir, 'mgr-concurrent-upgrade');
  let fetchPinnedCalls = 0;
  let releaseResolve!: () => void;
  let resolveEntered!: () => void;
  const resolveEnteredPromise = new Promise<void>((r) => {
    resolveEntered = r;
  });
  const mgr3 = createRuntimeManager({
    root: root3,
    processes,
    development: false,
    platform: 'darwin',
    arch: 'arm64',
    managedAssets: { pi: pinnedAsset },
    sourcePreference: () => 'managed',
    loginPaths: async () => [],
    localCandidates: async () => [],
    resolveLatestAsset: async () => {
      resolveEntered();
      await new Promise<void>((r) => {
        releaseResolve = r;
      });
      return undefined; // Simulate upstream lookup timing out while concurrent update installed 1.9.0.
    },
    fetchAsset: async (url) => {
      if (url.includes('1.6.1')) fetchPinnedCalls += 1;
      return new Response(url.includes('1.9.0') ? latestBytes : pinnedBytes);
    },
    probeRuntime: async (_kind, exe, asset) => {
      await readFile(exe);
      return asset?.version ?? '1.9.0';
    },
  });
  t.after(() => mgr3.close());
  const pendingEnsure = mgr3.ensure('pi');
  await resolveEnteredPromise;
  await mgr3.installSpecificAsset('pi', latestAsset);
  releaseResolve();
  const res3 = await pendingEnsure;
  assert.equal(res3.source, 'managed');
  assert.equal(res3.version, '1.9.0');
  assert.equal(fetchPinnedCalls, 0);
});

test('runtime verification failures attach safe structured stage/reason details and survive manager propagation', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-verify-details-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Build a valid tar.gz containing a 64 KiB file, then enforce a smaller expandedLimit.
  await mkdir(join(dir, 'antigravity-src'), { recursive: true });
  const payload = Buffer.alloc(64 * 1024, 0x41);
  await writeFile(join(dir, 'antigravity-src', 'antigravity'), payload, { mode: 0o755 });
  const archivePath = join(dir, 'agy.tar.gz');
  await create({ gzip: true, cwd: join(dir, 'antigravity-src'), file: archivePath }, ['antigravity']);
  const archiveBytes = await readFile(archivePath);

  const tightAsset: RuntimeAsset = {
    version: '1.5.28',
    url: 'https://github.com/google-antigravity/antigravity-cli/releases/download/1.5.28/agy_cli_mac_arm64.tar.gz',
    downloadBytes: archiveBytes.length,
    expandedLimit: 32 * 1024,
    sha256: createHash('sha256').update(archiveBytes).digest('hex'),
    roots: ['antigravity'],
    entry: 'antigravity',
    executables: {},
  };

  await assert.rejects(
    unpackRuntime(archivePath, join(dir, 'out-tight'), tightAsset, new AbortController().signal),
    (err: unknown) => {
      assert.ok(err instanceof HostError);
      assert.equal(err.code, 'MODEL_RUNTIME_VERIFICATION_FAILED');
      assert.equal(err.details?.stage, 'unpack');
      assert.equal(err.details?.reason, 'expanded_limit_exceeded');
      assert.equal(err.details?.expandedBytes, 64 * 1024);
      assert.equal(err.details?.expandedLimit, 32 * 1024);
      return true;
    },
  );

  // Manager preserves structured safe details (plus runtime & version) on installSpecificAsset failure.
  const processes = new ChildProcesses();
  const mgr = createRuntimeManager({
    root: join(dir, 'managed-root'),
    processes,
    development: false,
    platform: 'darwin',
    arch: 'arm64',
    managedAssets: { antigravity: tightAsset },
    fetchAsset: async () => new Response(archiveBytes),
    probeRuntime: async (_kind, exe) => {
      await readFile(exe);
      return '1.5.28';
    },
  });
  t.after(() => mgr.close());

  await assert.rejects(mgr.installSpecificAsset('antigravity', tightAsset), (err: unknown) => {
    assert.ok(err instanceof HostError);
    assert.equal(err.code, 'MODEL_RUNTIME_VERIFICATION_FAILED');
    assert.equal(err.details?.runtime, 'antigravity');
    assert.equal(err.details?.version, '1.5.28');
    assert.equal(err.details?.stage, 'unpack');
    assert.equal(err.details?.reason, 'expanded_limit_exceeded');
    assert.equal(err.details?.expandedBytes, 64 * 1024);
    assert.equal(err.details?.expandedLimit, 32 * 1024);
    return true;
  });

  // Download SHA-256 mismatch also reports structured stage + reason.
  await assert.rejects(
    downloadRuntime(
      { ...tightAsset, sha256: '0'.repeat(64) },
      join(dir, 'bad-hash.tar.gz'),
      async () => new Response(archiveBytes),
      new AbortController().signal,
      () => {},
    ),
    (err: unknown) => {
      assert.ok(err instanceof HostError);
      assert.equal(err.code, 'MODEL_RUNTIME_VERIFICATION_FAILED');
      assert.equal(err.details?.stage, 'download');
      assert.equal(err.details?.reason, 'sha256_mismatch');
      return true;
    },
  );

  // installSpecificAsset classifies ENOSPC/EDQUOT during extraction/verification as MODEL_RUNTIME_DISK_FULL,
  // and prepare() short-circuits MODEL_RUNTIME_DISK_FULL without falling back to the pinned baseline.
  const enospcAsset: RuntimeAsset = { ...tightAsset, expandedLimit: 256 * 1024 };
  const enospc = Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
  const diskFullMgr = createRuntimeManager({
    root: join(dir, 'managed-disk-full'),
    processes,
    development: false,
    platform: 'darwin',
    arch: 'arm64',
    managedAssets: { antigravity: { ...enospcAsset, version: '1.5.18' } },
    sourcePreference: () => 'managed',
    loginPaths: async () => [],
    localCandidates: async () => [],
    resolveLatestAsset: async () => enospcAsset,
    fetchAsset: async () => new Response(archiveBytes),
    probeRuntime: async (_kind, exe) => {
      await readFile(exe);
      throw enospc;
    },
  });
  t.after(() => diskFullMgr.close());

  await assert.rejects(diskFullMgr.installSpecificAsset('antigravity', enospcAsset), {
    code: 'MODEL_RUNTIME_DISK_FULL',
  });

  let pinnedFetchCount = 0;
  const prepareDiskFullMgr = createRuntimeManager({
    root: join(dir, 'managed-prepare-disk-full'),
    processes,
    development: false,
    platform: 'darwin',
    arch: 'arm64',
    managedAssets: {
      antigravity: { ...enospcAsset, version: '1.5.18', url: 'https://github.com/example/pinned.tar.gz' },
    },
    sourcePreference: () => 'managed',
    loginPaths: async () => [],
    localCandidates: async () => [],
    resolveLatestAsset: async () => enospcAsset,
    fetchAsset: async (url) => {
      if (url.includes('pinned.tar.gz')) pinnedFetchCount += 1;
      return new Response(archiveBytes);
    },
    probeRuntime: async (_kind, exe) => {
      await readFile(exe);
      throw enospc;
    },
  });
  t.after(() => prepareDiskFullMgr.close());

  await assert.rejects(prepareDiskFullMgr.ensure('antigravity'), { code: 'MODEL_RUNTIME_DISK_FULL' });
  assert.equal(pinnedFetchCount, 0);
});
