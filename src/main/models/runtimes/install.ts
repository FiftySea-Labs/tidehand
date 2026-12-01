import { mkdir, mkdtemp, readdir, rename, rm, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { HostError } from '../../../shared/host';
import type { RuntimeStatus } from '../../../shared/model-runtimes';
import type { RuntimeAsset } from './assets';
import { unpackRuntime } from './archive';
import { downloadRuntime, type RuntimeFetch } from './download';

export function runtimeDirectory(root: string, asset: RuntimeAsset) {
  return join(root, asset.version + '-' + asset.sha256.slice(0, 12));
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
  verify: (executable: string) => Promise<void>,
) {
  for (const entry of await readdir(root)) {
    if (/^\.staging-[a-zA-Z0-9]{6}$/u.test(entry)) {
      await rm(join(root, entry), { recursive: true, force: true }).catch(() => {});
    }
  }
  const disk = await statfs(root);
  if (disk.bavail * disk.bsize < asset.downloadBytes + asset.expandedLimit) {
    throw new HostError('MODEL_RUNTIME_DISK_FULL');
  }
  const staging = await mkdtemp(join(root, '.staging-'));
  try {
    const archive = join(staging, 'runtime.tar.gz');
    const unpacked = join(staging, 'runtime');
    await mkdir(unpacked, { mode: 0o700 });
    await downloadRuntime(asset, archive, fetchAsset, signal, (received) =>
      progress({ phase: 'downloading', received, total: asset.downloadBytes }),
    );
    progress({ phase: 'verifying' });
    await unpackRuntime(archive, unpacked, asset, signal);
    await verify(join(unpacked, asset.entry));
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
