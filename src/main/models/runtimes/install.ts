import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, rename, rm, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { HostError } from '../../../shared/host';
import type { RuntimeStatus } from '../../../shared/model-runtimes';
import type { RuntimeAsset } from './assets';
import { resolveArchiveFormat, unpackRuntime } from './archive';
import { downloadRuntime, type RuntimeFetch } from './download';
import { fileDigest } from './probe';

const execute = promisify(execFile);

/**
 * When a non-team managed archive (such as a compiled single-file x64 binary)
 * arrives with an invalidated embedded signature, verify the pinned upstream
 * executable SHA-256 first, then apply a local ad-hoc signature so macOS
 * strict codesign verification and runtime execution succeed cleanly.
 */
async function ensureAdHocSignatureIfNeeded(
  executable: string,
  asset: RuntimeAsset,
  signal: AbortSignal,
): Promise<RuntimeAsset> {
  if (!asset.adHocResign || asset.team || process.platform !== 'darwin') {
    return asset;
  }
  const expectedHash = asset.executables[asset.entry];
  if (expectedHash && (await fileDigest(executable)) !== expectedHash) {
    throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED', {
      stage: 'install',
      reason: 'resign_precheck_hash_mismatch',
    });
  }
  const options = { timeout: 15_000, signal, env: { PATH: '/usr/bin:/bin' } };
  try {
    await execute('/usr/bin/codesign', ['--verify', '--strict', executable], options);
    if (expectedHash) return asset;
    // Dynamic upgrades do not carry a pinned entry digest; record the verified
    // binary's SHA-256 so subsequent launches still detect single-file corruption.
    const verifiedDigest = await fileDigest(executable);
    return {
      ...asset,
      executables: {
        ...asset.executables,
        [asset.entry]: verifiedDigest,
      },
    };
  } catch {
    signal.throwIfAborted();
  }
  try {
    await execute('/usr/bin/codesign', ['--force', '--sign', '-', executable], options);
    await execute('/usr/bin/codesign', ['--verify', '--strict', executable], options);
  } catch {
    signal.throwIfAborted();
    throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED', { stage: 'install', reason: 'ad_hoc_resign_failed' });
  }
  const resignedDigest = await fileDigest(executable);
  return {
    ...asset,
    executables: {
      ...asset.executables,
      [asset.entry]: resignedDigest,
    },
  };
}

export function runtimeAssetKey(asset: RuntimeAsset): string {
  if (asset.sha256 && asset.sha256.length >= 12) {
    return asset.sha256.slice(0, 12);
  }
  return createHash('sha256')
    .update(asset.integrity ?? asset.url)
    .digest('hex')
    .slice(0, 12);
}

export function runtimeDirectory(root: string, asset: RuntimeAsset) {
  return join(root, asset.version + '-' + runtimeAssetKey(asset));
}

export async function withInstallLock<T>(root: string, signal: AbortSignal, work: () => Promise<T>) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const lock = new DatabaseSync(join(root, 'install.sqlite'));
  try {
    for (;;) {
      signal.throwIfAborted();
      try {
        lock.exec('BEGIN IMMEDIATE');
        break;
      } catch (error) {
        if (!(error instanceof Error) || !('errcode' in error) || error.errcode !== 5) throw error;
        await delay(250, undefined, { signal });
      }
    }
    return await work();
  } finally {
    lock.close();
  }
}

export async function installRuntime(
  root: string,
  asset: RuntimeAsset,
  fetchAsset: RuntimeFetch,
  signal: AbortSignal,
  progress: (update: Partial<RuntimeStatus>) => void,
  verify: (executable: string, effectiveAsset: RuntimeAsset) => Promise<void>,
) {
  for (const entry of await readdir(root)) {
    if (/^\.staging-[a-zA-Z0-9]{6}$/u.test(entry)) {
      await rm(join(root, entry), { recursive: true, force: true }).catch(() => {});
    }
  }
  const disk = await statfs(root);
  const downloadAllowance = asset.maxDownloadBytes ?? asset.downloadBytes;
  if (disk.bavail * disk.bsize < downloadAllowance + asset.expandedLimit) {
    throw new HostError('MODEL_RUNTIME_DISK_FULL');
  }
  const staging = await mkdtemp(join(root, '.staging-'));
  try {
    const archiveFormat = resolveArchiveFormat(asset);
    const archiveExt = archiveFormat === 'zip' ? 'zip' : archiveFormat === 'raw' ? 'bin' : 'tar.gz';
    const archive = join(staging, `runtime.${archiveExt}`);
    const unpacked = join(staging, 'runtime');
    await mkdir(unpacked, { mode: 0o700 });
    await downloadRuntime(asset, archive, fetchAsset, signal, (received, total) =>
      progress({ phase: 'downloading', received, total: total ?? asset.downloadBytes }),
    );
    progress({ phase: 'verifying' });
    await unpackRuntime(archive, unpacked, asset, signal);
    const stagedEntry = join(unpacked, asset.entry);
    if (process.platform !== 'win32') {
      await chmod(stagedEntry, 0o755);
    }
    const effectiveAsset = await ensureAdHocSignatureIfNeeded(stagedEntry, asset, signal);
    await verify(stagedEntry, effectiveAsset);
    signal.throwIfAborted();
    progress({ phase: 'installing' });
    const target = runtimeDirectory(root, asset);
    const rejected = join(staging, 'rejected');
    try {
      await rename(target, rejected);
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
    try {
      await rename(unpacked, target);
    } catch (error) {
      await rename(rejected, target).catch(() => {});
      throw error;
    }
    return join(target, asset.entry);
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}
