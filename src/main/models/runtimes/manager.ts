import { access, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { HostError } from '../../../shared/host';
import type { ManagedRuntime, RuntimeSourcePreference, RuntimeStatus } from '../../../shared/model-runtimes';
import { type ChildProcesses, executablePath } from '../process';
import { darwinArm64Fallbacks, resolveManagedRuntimeAssets, type RuntimeAsset } from './assets';
import type { RuntimeFetch } from './download';
import { installRuntime, runtimeDirectory, withInstallLock } from './install';
import { localCandidates, loginPaths, probeRuntime } from './probe';

type Prepared = { path: string; source: NonNullable<RuntimeStatus['source']>; version?: string };
type Preparation = { controller: AbortController; promise: Promise<Prepared>; waiters: number };
export type ResolveRuntime = (path: string | undefined, kind: ManagedRuntime, signal?: AbortSignal) => Promise<string>;
type Options = {
  root: string;
  processes: ChildProcesses;
  fetchAsset?: RuntimeFetch;
  onChange?: (status: RuntimeStatus) => void;
  development?: boolean;
  sourcePreference?: (kind: ManagedRuntime) => RuntimeSourcePreference;
};

type ActiveRecord = { version: string; dirName?: string; entry?: string };

async function readActiveRecord(root: string): Promise<ActiveRecord | undefined> {
  try {
    const data = JSON.parse(await readFile(join(root, 'current.json'), 'utf8')) as Partial<ActiveRecord>;
    if (typeof data.version !== 'string') return undefined;
    return {
      version: data.version,
      ...(typeof data.dirName === 'string' ? { dirName: data.dirName } : {}),
      ...(typeof data.entry === 'string' ? { entry: data.entry } : {}),
    };
  } catch {
    return undefined;
  }
}

async function setActive(root: string, asset: RuntimeAsset) {
  const staged = join(root, '.current-' + randomUUID());
  const dirName = asset.version + '-' + asset.sha256.slice(0, 12);
  try {
    await writeFile(staged, JSON.stringify({ version: asset.version, dirName, entry: asset.entry }), {
      mode: 0o600,
      flag: 'wx',
    });
    await rename(staged, join(root, 'current.json'));
  } finally {
    await rm(staged, { force: true }).catch(() => {});
  }
}

export function createRuntimeManager(options: Options) {
  const states = new Map<ManagedRuntime, RuntimeStatus>();
  const ready = new Map<ManagedRuntime, Prepared>();
  const tasks = new Map<ManagedRuntime, Preparation>();
  const target = resolveManagedRuntimeAssets();
  const shutdown = new AbortController();
  let search: Promise<string[]> | undefined;
  function status(kind: ManagedRuntime): RuntimeStatus {
    return states.get(kind) ?? { kind, phase: 'idle' };
  }

  function publish(kind: ManagedRuntime, update: Omit<RuntimeStatus, 'kind'>) {
    const state = { kind, ...update };
    const previous = states.get(kind);
    if (
      state.phase === previous?.phase &&
      state.phase === 'downloading' &&
      state.received !== 0 &&
      state.received !== state.total &&
      (state.received ?? 0) - (previous.received ?? 0) < 512 * 1024
    )
      return;
    states.set(kind, state);
    options.onChange?.(state);
  }

  async function resolveActiveManagedPath(
    kind: ManagedRuntime,
  ): Promise<{ path: string; version: string } | undefined> {
    const root = join(options.root, kind);
    const active = await readActiveRecord(root);
    if (!active) return undefined;
    const pinned = target?.[kind];
    const dirPath = active.dirName
      ? join(root, active.dirName)
      : pinned && active.version === pinned.version
        ? runtimeDirectory(root, pinned)
        : undefined;
    const entry = active.entry ?? pinned?.entry;
    if (!dirPath || !entry) return undefined;
    const fullPath = join(dirPath, entry);
    const exists = await access(fullPath).then(
      () => true,
      () => false,
    );
    return exists ? { path: fullPath, version: active.version } : undefined;
  }

  async function prepare(kind: ManagedRuntime, signal: AbortSignal): Promise<Prepared> {
    const pref = options.sourcePreference?.(kind) ?? 'auto';
    if (options.development && pref !== 'managed') {
      try {
        return { path: await executablePath(undefined, kind), source: 'development' };
      } catch (error) {
        if (!target) throw error;
      }
    }
    const asset = target?.[kind];
    if (!asset) throw new HostError('MODEL_RUNTIME_PLATFORM_UNSUPPORTED');
    const root = join(options.root, kind);
    const installed = join(runtimeDirectory(root, asset), asset.entry);
    const probe = (candidate: string, managed: boolean, release = asset) =>
      probeRuntime(kind, candidate, release, options.processes, signal, managed);
    async function usableVersion(path: string, managed: boolean, release = asset): Promise<string | undefined> {
      try {
        return await probe(path, managed, release);
      } catch {
        signal.throwIfAborted();
        return undefined;
      }
    }

    const tryLocal = async (): Promise<Prepared | undefined> => {
      search ??= loginPaths();
      for (const candidate of await localCandidates(kind, await search)) {
        const detected = await usableVersion(candidate, false);
        if (detected) return { path: candidate, source: 'local', version: detected };
      }
      return undefined;
    };

    if (pref === 'local') {
      const localFound = await tryLocal();
      if (localFound) return localFound;
    }

    // Check active managed install (supports both pinned and dynamically upgraded releases).
    const activeManaged = await resolveActiveManagedPath(kind);
    if (activeManaged) {
      const activeAsset =
        activeManaged.version === asset.version ? asset : { ...asset, version: activeManaged.version, executables: {} };
      const detected = await usableVersion(activeManaged.path, true, activeAsset);
      if (detected) {
        return { path: activeManaged.path, source: 'managed', version: detected };
      }
    }

    if (pref === 'auto') {
      const localFound = await tryLocal();
      if (localFound) return localFound;
    }

    const managed = { path: installed, source: 'managed', version: asset.version } as const;
    try {
      return await withInstallLock(root, signal, async () => {
        if (!(await usableVersion(installed, true))) {
          await installRuntime(
            root,
            asset,
            options.fetchAsset ?? fetch,
            signal,
            (update) => publish(kind, { phase: 'locating', ...update, version: asset.version }),
            async (path) => {
              await probe(path, true);
            },
          );
        }
        await setActive(root, asset);
        return managed;
      });
    } catch (error) {
      signal.throwIfAborted();
      const saved = (await readActiveRecord(root))?.version;
      const fallback = darwinArm64Fallbacks[kind].find((item) => item.version === saved);
      if (fallback) {
        const executable = join(runtimeDirectory(root, fallback), fallback.entry);
        if (await usableVersion(executable, true, fallback)) {
          return { path: executable, source: 'managed', version: fallback.version };
        }
      }
      throw error;
    }
  }

  async function installSpecificAsset(
    kind: ManagedRuntime,
    asset: RuntimeAsset,
    signal?: AbortSignal,
  ): Promise<Prepared> {
    const controller = new AbortController();
    const combined = signal
      ? AbortSignal.any([signal, controller.signal, shutdown.signal, AbortSignal.timeout(19 * 60_000)])
      : AbortSignal.any([controller.signal, shutdown.signal, AbortSignal.timeout(19 * 60_000)]);
    const root = join(options.root, kind);
    publish(kind, { phase: 'locating', version: asset.version });
    try {
      const path = await withInstallLock(root, combined, async () => {
        const targetPath = join(runtimeDirectory(root, asset), asset.entry);
        let verified = false;
        try {
          await probeRuntime(kind, targetPath, asset, options.processes, combined, true);
          verified = true;
        } catch {
          combined.throwIfAborted();
        }
        const installedPath = verified
          ? targetPath
          : await installRuntime(
              root,
              asset,
              options.fetchAsset ?? fetch,
              combined,
              (update) => publish(kind, { phase: 'locating', ...update, version: asset.version }),
              async (candidate) => {
                await probeRuntime(kind, candidate, asset, options.processes, combined, true);
              },
            );
        await setActive(root, asset);
        return installedPath;
      });
      const prepared: Prepared = { path, source: 'managed', version: asset.version };
      ready.set(kind, prepared);
      publish(kind, { phase: 'ready', source: 'managed', version: asset.version });
      return prepared;
    } catch (error) {
      const code =
        combined.aborted || shutdown.signal.aborted
          ? 'MODEL_RUNTIME_CANCELLED'
          : error instanceof HostError
            ? error.code
            : 'MODEL_RUNTIME_SETUP_FAILED';
      publish(kind, code === 'MODEL_RUNTIME_CANCELLED' ? { phase: 'idle' } : { phase: 'failed', error: code });
      throw new HostError(code);
    }
  }

  function start(kind: ManagedRuntime) {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, shutdown.signal, AbortSignal.timeout(19 * 60_000)]);
    const task: Preparation = {
      controller,
      waiters: 0,
      promise: Promise.resolve()
        .then(() => {
          publish(kind, { phase: 'locating' });
          return prepare(kind, signal);
        })
        .then((result) => {
          ready.set(kind, result);
          publish(kind, { phase: 'ready', source: result.source, version: result.version });
          return result;
        })
        .catch((error: unknown) => {
          const code =
            controller.signal.aborted || shutdown.signal.aborted
              ? 'MODEL_RUNTIME_CANCELLED'
              : error instanceof HostError
                ? error.code
                : error instanceof Error && 'code' in error && ['ENOSPC', 'EDQUOT'].includes(String(error.code))
                  ? 'MODEL_RUNTIME_DISK_FULL'
                  : 'MODEL_RUNTIME_SETUP_FAILED';
          publish(kind, code === 'MODEL_RUNTIME_CANCELLED' ? { phase: 'idle' } : { phase: 'failed', error: code });
          throw new HostError(code);
        })
        .finally(() => {
          if (tasks.get(kind) === task) tasks.delete(kind);
        }),
    };
    tasks.set(kind, task);
    return task;
  }

  async function ensure(kind: ManagedRuntime, signal?: AbortSignal): Promise<Prepared> {
    if (signal?.aborted || shutdown.signal.aborted) throw new HostError('MODEL_RUNTIME_CANCELLED');
    const cached = ready.get(kind);
    if (cached) {
      if (
        await access(cached.path).then(
          () => true,
          () => false,
        )
      ) {
        if (signal?.aborted || shutdown.signal.aborted) throw new HostError('MODEL_RUNTIME_CANCELLED');
        return cached;
      }
      ready.delete(kind);
    }
    let task = tasks.get(kind);
    if (task?.controller.signal.aborted) {
      await task.promise.catch(() => {});
      return ensure(kind, signal);
    }
    task ??= start(kind);
    task.waiters++;
    if (!signal) {
      try {
        return await task.promise;
      } finally {
        task.waiters--;
      }
    }
    const active = task;
    let abort: () => void;
    return new Promise<Prepared>((resolve, reject) => {
      abort = () => reject(new HostError('MODEL_RUNTIME_CANCELLED'));
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      void active.promise.then(resolve, reject);
    }).finally(() => {
      signal.removeEventListener('abort', abort);
      active.waiters--;
      if (signal.aborted && active.waiters === 0) active.controller.abort();
    });
  }

  const executable: ResolveRuntime = async (override, kind, signal) => {
    if (override) {
      try {
        return await executablePath(override, kind);
      } catch {
        throw new HostError('MODEL_RUNTIME_OVERRIDE_MISSING');
      }
    }
    return (await ensure(kind, signal)).path;
  };
  function activeDownloadCount(): number {
    let count = 0;
    for (const state of states.values()) {
      if (state.phase === 'downloading' || state.phase === 'verifying' || state.phase === 'installing') count += 1;
    }
    return count;
  }

  function invalidate(kind: ManagedRuntime) {
    ready.delete(kind);
  }

  async function restorePinned(kind: ManagedRuntime, signal?: AbortSignal): Promise<Prepared> {
    const asset = target?.[kind];
    if (!asset) throw new HostError('MODEL_RUNTIME_PLATFORM_UNSUPPORTED');
    ready.delete(kind);
    return installSpecificAsset(kind, asset, signal);
  }

  return {
    status,
    ensure,
    executable,
    activeDownloadCount,
    invalidate,
    readActiveManaged: resolveActiveManagedPath,
    installSpecificAsset,
    restorePinned,
    async close() {
      shutdown.abort();
      await Promise.allSettled([...tasks.values()].map((task) => task.promise));
    },
  };
}

export type RuntimeManager = ReturnType<typeof createRuntimeManager>;
