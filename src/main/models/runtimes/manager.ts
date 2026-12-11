import { access, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { HostError } from '../../../shared/host';
import {
  compareSemver,
  type ManagedRuntime,
  type RuntimeSourcePreference,
  type RuntimeStatus,
} from '../../../shared/model-runtimes';
import { createLogger } from '../../diagnostics/logger';
import { type ChildProcesses, executablePath } from '../process';
import { resolveManagedRuntimeAssets, resolveManagedRuntimeFallbacks, type RuntimeAsset } from './assets';
import type { RuntimeFetch } from './download';
import { installRuntime, runtimeAssetKey, runtimeDirectory, withInstallLock } from './install';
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
  platform?: NodeJS.Platform;
  arch?: string;
  managedAssets?: Readonly<Partial<Record<ManagedRuntime, RuntimeAsset>>>;
  /** Optional hook resolving a newer verified upstream asset for latest-first initial install. */
  resolveLatestAsset?: (kind: ManagedRuntime, signal: AbortSignal) => Promise<RuntimeAsset | undefined>;
  loginPaths?: () => Promise<string[]>;
  localCandidates?: (kind: ManagedRuntime, paths: string[]) => Promise<Iterable<string>>;
  probeRuntime?: typeof probeRuntime;
};

type ActiveRecord = {
  version: string;
  dirName?: string;
  entry?: string;
  executableDigests?: Record<string, string>;
};

const SHA256_HEX_RE = /^[a-f0-9]{64}$/u;
const SAFE_DIR_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const log = createLogger('models:runtimes', { stream: 'runtime' });

const SAFE_RUNTIME_ERROR_DETAIL_KEYS = [
  'stage',
  'reason',
  'expandedBytes',
  'expandedLimit',
  'declaredBytes',
  'expectedBytes',
  'receivedBytes',
  'sizeLimit',
] as const;

function buildSafeRuntimeErrorDetails(kind: ManagedRuntime, error: unknown, version?: string): Record<string, unknown> {
  const details: Record<string, unknown> = { runtime: kind };
  if (version) details.version = version;
  if (error instanceof HostError && error.details) {
    for (const key of SAFE_RUNTIME_ERROR_DETAIL_KEYS) {
      if (error.details[key] !== undefined) {
        details[key] = error.details[key];
      }
    }
  }
  return details;
}

function classifyRuntimeSetupErrorCode(error: unknown, cancelled: boolean): string {
  if (cancelled) return 'MODEL_RUNTIME_CANCELLED';
  if (error instanceof HostError) return error.code;
  if (error instanceof Error && 'code' in error && ['ENOSPC', 'EDQUOT'].includes(String(error.code))) {
    return 'MODEL_RUNTIME_DISK_FULL';
  }
  return 'MODEL_RUNTIME_SETUP_FAILED';
}

function inside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return (
    Boolean(rel) &&
    !isAbsolute(rel) &&
    rel !== '..' &&
    !rel.startsWith(`..${sep}`) &&
    !rel.startsWith('../') &&
    !rel.startsWith('..\\')
  );
}

function isSafeRelativeEntry(entry: string): boolean {
  if (!entry || isAbsolute(entry) || entry.includes('\0') || entry.includes('\\')) return false;
  const parts = entry.split('/');
  return parts.every((part) => part.length > 0 && part !== '.' && part !== '..');
}

function parseExecutableDigests(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const entries = Object.entries(raw).flatMap(([key, value]) => {
    if (typeof value !== 'string') return [];
    const digest = value.trim().toLowerCase();
    if (!isSafeRelativeEntry(key) || !SHA256_HEX_RE.test(digest)) return [];
    return [[key, digest] as const];
  });
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

async function readActiveRecord(root: string): Promise<ActiveRecord | undefined> {
  try {
    const data = JSON.parse(await readFile(join(root, 'current.json'), 'utf8')) as Partial<ActiveRecord>;
    if (typeof data.version !== 'string') return undefined;
    const executableDigests = parseExecutableDigests(data.executableDigests);
    return {
      version: data.version,
      ...(typeof data.dirName === 'string' ? { dirName: data.dirName } : {}),
      ...(typeof data.entry === 'string' ? { entry: data.entry } : {}),
      ...(executableDigests ? { executableDigests } : {}),
    };
  } catch {
    return undefined;
  }
}

async function setActive(root: string, asset: RuntimeAsset) {
  const staged = join(root, '.current-' + randomUUID());
  const dirName = asset.version + '-' + runtimeAssetKey(asset);
  const executableDigests =
    asset.adHocResign && !asset.team && Object.keys(asset.executables).length > 0 ? asset.executables : undefined;
  try {
    await writeFile(
      staged,
      JSON.stringify({
        version: asset.version,
        dirName,
        entry: asset.entry,
        ...(executableDigests ? { executableDigests } : {}),
      }),
      {
        mode: 0o600,
        flag: 'wx',
      },
    );
    await rename(staged, join(root, 'current.json'));
  } finally {
    await rm(staged, { force: true }).catch(() => {});
  }
}

export function createRuntimeManager(options: Options) {
  const states = new Map<ManagedRuntime, RuntimeStatus>();
  const ready = new Map<ManagedRuntime, Prepared>();
  const tasks = new Map<ManagedRuntime, Preparation>();
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const target = options.managedAssets ?? resolveManagedRuntimeAssets(platform, arch);
  const fallbacks = resolveManagedRuntimeFallbacks(platform, arch);
  const loginPathsImpl = options.loginPaths ?? loginPaths;
  const localCandidatesImpl =
    options.localCandidates ?? ((kind, paths) => localCandidates(kind, paths, arch, undefined, platform));
  const probeRuntimeImpl = options.probeRuntime ?? probeRuntime;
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
  ): Promise<{ path: string; version: string; executableDigests?: Record<string, string> } | undefined> {
    const root = resolve(options.root, kind);
    const active = await readActiveRecord(root);
    if (!active) return undefined;
    const pinned = target?.[kind];
    let dirPath: string | undefined;
    if (active.dirName !== undefined) {
      if (!SAFE_DIR_NAME_RE.test(active.dirName) || active.dirName === '.' || active.dirName === '..') {
        return undefined;
      }
      dirPath = resolve(root, active.dirName);
    } else if (pinned && active.version === pinned.version) {
      dirPath = resolve(runtimeDirectory(root, pinned));
    }
    const entry = active.entry ?? pinned?.entry;
    if (!dirPath || !entry || !isSafeRelativeEntry(entry)) return undefined;
    if (!inside(root, dirPath)) return undefined;
    const fullPath = resolve(dirPath, entry);
    if (!inside(dirPath, fullPath)) return undefined;
    const exists = await access(fullPath).then(
      () => true,
      () => false,
    );
    return exists
      ? {
          path: fullPath,
          version: active.version,
          ...(active.executableDigests ? { executableDigests: active.executableDigests } : {}),
        }
      : undefined;
  }

  function effectiveActiveAsset(
    root: string,
    base: RuntimeAsset,
    active: { path: string; version: string; executableDigests?: Record<string, string> },
  ): RuntimeAsset {
    const recordedEntryDigest = active.executableDigests?.[base.entry];
    const hasValidEntryDigest = Boolean(recordedEntryDigest && SHA256_HEX_RE.test(recordedEntryDigest));
    const canApplyRecordedDigest = Boolean(base.adHocResign && !base.team && hasValidEntryDigest);
    if (active.version === base.version) {
      const pinnedPath = resolve(runtimeDirectory(root, base), base.entry);
      if (canApplyRecordedDigest && resolve(active.path) === pinnedPath) {
        return {
          ...base,
          executables: {
            ...base.executables,
            [base.entry]: recordedEntryDigest!,
          },
        };
      }
      return base;
    }
    return {
      ...base,
      version: active.version,
      executables: canApplyRecordedDigest ? { [base.entry]: recordedEntryDigest! } : {},
    };
  }

  async function prepare(kind: ManagedRuntime, signal: AbortSignal): Promise<Prepared> {
    const pref = options.sourcePreference?.(kind) ?? 'auto';
    const asset = target?.[kind];
    if (options.development && pref !== 'managed') {
      try {
        return { path: await executablePath(undefined, kind), source: 'development' };
      } catch {
        // Fall through to local/managed discovery.
      }
    }
    const root = resolve(options.root, kind);
    const probe = (candidate: string, managed: boolean, release: RuntimeAsset | undefined = asset) =>
      probeRuntimeImpl(kind, candidate, release, options.processes, signal, managed);
    async function usableVersion(
      path: string,
      managed: boolean,
      release: RuntimeAsset | undefined = asset,
    ): Promise<string | undefined> {
      try {
        return await probe(path, managed, release);
      } catch {
        signal.throwIfAborted();
        return undefined;
      }
    }

    const tryLocal = async (): Promise<Prepared | undefined> => {
      search ??= loginPathsImpl();
      for (const candidate of await localCandidatesImpl(kind, await search)) {
        const detected = await usableVersion(candidate, false, undefined);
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
    if (activeManaged && asset) {
      const activeAsset = effectiveActiveAsset(root, asset, activeManaged);
      const detected = await usableVersion(activeManaged.path, true, activeAsset);
      if (detected) {
        return { path: activeManaged.path, source: 'managed', version: detected };
      }
    }

    if (pref === 'auto') {
      const localFound = await tryLocal();
      if (localFound) return localFound;
    }

    if (!asset) throw new HostError('MODEL_RUNTIME_PLATFORM_UNSUPPORTED');

    const installSingleCandidate = async (candidateAsset: RuntimeAsset): Promise<Prepared> => {
      const targetPath = resolve(runtimeDirectory(root, candidateAsset), candidateAsset.entry);
      const latestActive = await resolveActiveManagedPath(kind);
      const installedAsset =
        latestActive?.path === targetPath ? effectiveActiveAsset(root, candidateAsset, latestActive) : candidateAsset;
      let activeToPersist = installedAsset;
      if (!(await usableVersion(targetPath, true, installedAsset))) {
        await installRuntime(
          root,
          candidateAsset,
          options.fetchAsset ?? fetch,
          signal,
          (update) => publish(kind, { phase: 'locating', ...update, version: candidateAsset.version }),
          async (path, effectiveAsset) => {
            activeToPersist = effectiveAsset;
            await probe(path, true, effectiveAsset);
          },
        );
      }
      await setActive(root, activeToPersist);
      return { path: targetPath, source: 'managed', version: candidateAsset.version };
    };

    // Prefer installing the latest verified upstream release on first install, falling back
    // automatically to the pinned known-good baseline if upstream lookup or verification fails.
    let latestAsset: RuntimeAsset | undefined;
    if (options.resolveLatestAsset) {
      try {
        const candidate = await options.resolveLatestAsset(kind, signal);
        if (candidate && compareSemver(asset.version, candidate.version) === -1) {
          latestAsset = candidate;
        }
      } catch {
        signal.throwIfAborted();
      }
    }

    try {
      return await withInstallLock(root, signal, async () => {
        // Re-check active managed runtime after acquiring the lock so a concurrent
        // install or upgrade (e.g. from the Runtime Update Center) is reused rather
        // than overwritten back to the pinned baseline.
        const lockedActive = await resolveActiveManagedPath(kind);
        if (lockedActive) {
          const lockedAsset = effectiveActiveAsset(root, asset, lockedActive);
          const lockedVersion = await usableVersion(lockedActive.path, true, lockedAsset);
          if (lockedVersion) {
            return { path: lockedActive.path, source: 'managed', version: lockedVersion };
          }
        }
        if (latestAsset) {
          try {
            return await installSingleCandidate(latestAsset);
          } catch (error) {
            signal.throwIfAborted();
            const code = classifyRuntimeSetupErrorCode(error, false);
            const safeDetails = buildSafeRuntimeErrorDetails(kind, error, latestAsset.version);
            if (code === 'MODEL_RUNTIME_DISK_FULL') {
              throw new HostError('MODEL_RUNTIME_DISK_FULL', safeDetails);
            }
            log.warn('Dynamic runtime install failed during preparation; falling back to pinned baseline', {
              code,
              ...safeDetails,
              pinnedVersion: asset.version,
            });
          }
        }
        return installSingleCandidate(asset);
      });
    } catch (error) {
      signal.throwIfAborted();
      const savedRecord = await readActiveRecord(root);
      const fallback = fallbacks?.[kind]?.find((item) => item.version === savedRecord?.version);
      if (fallback && savedRecord) {
        const executable = resolve(runtimeDirectory(root, fallback), fallback.entry);
        const fallbackAsset = effectiveActiveAsset(root, fallback, {
          path: executable,
          version: savedRecord.version,
          executableDigests: savedRecord.executableDigests,
        });
        if (await usableVersion(executable, true, fallbackAsset)) {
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
    const root = resolve(options.root, kind);
    publish(kind, { phase: 'locating', version: asset.version });
    try {
      const path = await withInstallLock(root, combined, async () => {
        const targetPath = resolve(runtimeDirectory(root, asset), asset.entry);
        const existingActive = await resolveActiveManagedPath(kind);
        let activeToPersist =
          existingActive?.path === targetPath ? effectiveActiveAsset(root, asset, existingActive) : asset;
        let verified = false;
        try {
          await probeRuntimeImpl(kind, targetPath, activeToPersist, options.processes, combined, true);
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
              async (candidate, effectiveAsset) => {
                activeToPersist = effectiveAsset;
                await probeRuntimeImpl(kind, candidate, effectiveAsset, options.processes, combined, true);
              },
            );
        await setActive(root, activeToPersist);
        return installedPath;
      });
      const prepared: Prepared = { path, source: 'managed', version: asset.version };
      ready.set(kind, prepared);
      publish(kind, { phase: 'ready', source: 'managed', version: asset.version });
      return prepared;
    } catch (error) {
      const code = classifyRuntimeSetupErrorCode(error, combined.aborted || shutdown.signal.aborted);
      const safeDetails = buildSafeRuntimeErrorDetails(kind, error, asset.version);
      if (code !== 'MODEL_RUNTIME_CANCELLED') {
        log.warn('Managed runtime install failed', { code, ...safeDetails });
      }
      publish(kind, code === 'MODEL_RUNTIME_CANCELLED' ? { phase: 'idle' } : { phase: 'failed', error: code });
      throw new HostError(code, safeDetails);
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
          const code = classifyRuntimeSetupErrorCode(error, controller.signal.aborted || shutdown.signal.aborted);
          const safeDetails = buildSafeRuntimeErrorDetails(kind, error, target?.[kind]?.version);
          if (code !== 'MODEL_RUNTIME_CANCELLED') {
            log.warn('Managed runtime preparation failed', { code, ...safeDetails });
          }
          publish(kind, code === 'MODEL_RUNTIME_CANCELLED' ? { phase: 'idle' } : { phase: 'failed', error: code });
          throw new HostError(code, safeDetails);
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
