import { access, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { HostError } from '../../../shared/host';
import type { ManagedRuntime, RuntimeStatus } from '../../../shared/model-runtimes';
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
};

async function activeVersion(root: string) {
  try {
    const data = JSON.parse(await readFile(join(root, 'current.json'), 'utf8'));
    return typeof data.version === 'string' ? data.version : undefined;
  } catch {
    return undefined;
  }
}

async function setActive(root: string, asset: RuntimeAsset) {
  const staged = join(root, '.current-' + randomUUID());
  try {
    await writeFile(staged, JSON.stringify({ version: asset.version }), { mode: 0o600, flag: 'wx' });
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

  async function prepare(kind: ManagedRuntime, signal: AbortSignal): Promise<Prepared> {
    if (options.development) {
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
    async function usable(path: string, managed: boolean, release = asset) {
      try {
        await probe(path, managed, release);
        return true;
      } catch {
        signal.throwIfAborted();
        return false;
      }
    }
    const managed = { path: installed, source: 'managed', version: asset.version } as const;
    if ((await activeVersion(root)) === asset.version && (await usable(installed, true))) return managed;

    search ??= loginPaths();
    for (const candidate of await localCandidates(kind, await search)) {
      if (await usable(candidate, false)) return { path: candidate, source: 'local', version: asset.version };
    }
    try {
      return await withInstallLock(root, signal, async () => {
        if (!(await usable(installed, true))) {
          await installRuntime(
            root,
            asset,
            options.fetchAsset ?? fetch,
            signal,
            (update) => publish(kind, { phase: 'locating', ...update, version: asset.version }),
            (path) => probe(path, true),
          );
        }
        await setActive(root, asset);
        return managed;
      });
    } catch (error) {
      signal.throwIfAborted();
      const saved = await activeVersion(root);
      const fallback = darwinArm64Fallbacks[kind].find((item) => item.version === saved);
      if (fallback) {
        const executable = join(runtimeDirectory(root, fallback), fallback.entry);
        if (await usable(executable, true, fallback)) {
          return { path: executable, source: 'managed', version: fallback.version };
        }
      }
      throw error;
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

  return {
    status,
    ensure,
    executable,
    activeDownloadCount,
    async close() {
      shutdown.abort();
      await Promise.allSettled([...tasks.values()].map((task) => task.promise));
    },
  };
}

export type RuntimeManager = ReturnType<typeof createRuntimeManager>;
