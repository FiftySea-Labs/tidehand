import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { HostError } from '../../../shared/host';
import {
  DICTATION_LOCAL_MODELS,
  type DictationDownloadProgress,
  type DictationDownloadStage,
  type DictationLocalModelId,
  type DictationRuntimeStatus,
} from '../../../shared/dictation';
import type { RuntimeFetch } from '../../models/runtimes/download';
import {
  createDictationLogger,
  ensureSufficientDiskSpace,
  extractVerifiedTarBz2,
  streamDownloadFile,
  verifyExistingFile,
  verifyRuntimeExecutable,
} from './downloader';
import {
  DICTATION_MODEL_MANIFESTS,
  DICTATION_RUNTIME_ARCHIVES,
  resolveRuntimeArchiveAsset,
  type DictationModelManifest,
  type DictationRuntimeArchiveAsset,
} from './manifest';

export const SHERPA_RUNTIME_BYTES = resolveRuntimeArchiveAsset()?.bytes ?? DICTATION_RUNTIME_ARCHIVES.arm64.bytes;

export type FetchDictationBytes = (url: string, signal?: AbortSignal) => Promise<Buffer>;

export type LocalDictationAssetPaths = {
  runtimeBin: string;
  runtimeLibDir: string;
  modelDir: string;
  tokensPath: string;
  modelPath?: string;
  encoderPath?: string;
  decoderPath?: string;
  joinerPath?: string;
};

export type LocalDictationAssetsOptions = {
  fetchBytes?: FetchDictationBytes;
  fetchRuntime?: RuntimeFetch;
  runtimeAssetOverride?: DictationRuntimeArchiveAsset | null;
  modelManifestsOverride?: Partial<Record<DictationLocalModelId, DictationModelManifest>>;
  allowCustomHosts?: boolean;
  skipRuntimeSmokeCheck?: boolean;
  archiveExtractor?: typeof extractVerifiedTarBz2;
};

type RuntimeMarker = {
  id: string;
  version: string;
  entry: string;
  libDir: string;
  sha256: string;
  bytes: number;
  installedAt: number;
};

type ModelMarker = {
  id: DictationLocalModelId;
  revision: string;
  files: Array<{ name: string; sha256: string; bytes: number }>;
  totalBytes: number;
  installedAt: number;
};

export function verifyAssetSha256(bytes: Buffer, expectedSha256?: string): string {
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (expectedSha256 && expectedSha256.trim() && actual !== expectedSha256.trim().toLowerCase()) {
    throw new HostError('DICTATION_ASSET_CORRUPT', { expected: expectedSha256, actual });
  }
  return actual;
}

function wrapBufferFetcher(fetchBytes: FetchDictationBytes): RuntimeFetch {
  return async (url, init) => {
    const buf = await fetchBytes(url, init.signal ?? undefined);
    return new Response(new Uint8Array(buf), {
      status: 200,
      headers: { 'content-length': String(buf.byteLength) },
    });
  };
}

/**
 * Manages on-demand local `sherpa-onnx` runtime and offline ASR model directories inside userData.
 * Uses streaming downloads with SHA-256 verification, safe `.tar.bz2` extraction, mirror fallback,
 * real on-disk integrity checks, and structured diagnostics logging.
 */
export function createLocalDictationAssets(
  rootDir: string,
  fetchOrOptions?: FetchDictationBytes | LocalDictationAssetsOptions,
) {
  const opts: LocalDictationAssetsOptions =
    typeof fetchOrOptions === 'function' ? { fetchBytes: fetchOrOptions } : (fetchOrOptions ?? {});

  const baseDir = join(rootDir, 'dictation-runtimes');
  const runtimeDir = join(baseDir, 'sherpa-onnx');
  const modelsDir = join(baseDir, 'models');
  const logPath = join(baseDir, 'install.log');
  const log = createDictationLogger(logPath);

  const runtimeAsset =
    opts.runtimeAssetOverride !== undefined ? opts.runtimeAssetOverride : resolveRuntimeArchiveAsset();
  const extractArchive = opts.archiveExtractor ?? extractVerifiedTarBz2;

  let downloading: DictationDownloadProgress | undefined;
  let activeController: AbortController | undefined;
  let lastError: string | undefined;
  let lastErrorStage: DictationDownloadStage | undefined;

  function modelManifestFor(modelId: DictationLocalModelId): DictationModelManifest | undefined {
    return opts.modelManifestsOverride?.[modelId] ?? DICTATION_MODEL_MANIFESTS[modelId];
  }

  function runtimeMarkerPath(): string {
    return join(runtimeDir, 'installed.json');
  }

  function modelDir(modelId: DictationLocalModelId): string {
    return join(modelsDir, modelId);
  }

  function modelMarkerPath(modelId: DictationLocalModelId): string {
    return join(modelDir(modelId), 'installed.json');
  }

  function readRuntimeMarker(): RuntimeMarker | undefined {
    if (!existsSync(runtimeMarkerPath())) return undefined;
    try {
      const parsed = JSON.parse(readFileSync(runtimeMarkerPath(), 'utf8')) as Partial<RuntimeMarker>;
      if (!parsed || typeof parsed.entry !== 'string') return undefined;
      return {
        id: parsed.id ?? runtimeAsset?.id ?? 'sherpa-onnx',
        version: parsed.version ?? '',
        entry: parsed.entry,
        libDir: typeof parsed.libDir === 'string' ? parsed.libDir : 'lib',
        sha256: parsed.sha256 ?? '',
        bytes: typeof parsed.bytes === 'number' ? parsed.bytes : 0,
        installedAt: typeof parsed.installedAt === 'number' ? parsed.installedAt : 0,
      };
    } catch {
      return undefined;
    }
  }

  function readModelMarker(modelId: DictationLocalModelId): ModelMarker | undefined {
    if (!existsSync(modelMarkerPath(modelId))) return undefined;
    try {
      const parsed = JSON.parse(readFileSync(modelMarkerPath(modelId), 'utf8')) as Partial<ModelMarker>;
      if (!parsed || !Array.isArray(parsed.files)) return undefined;
      return parsed as ModelMarker;
    } catch {
      return undefined;
    }
  }

  function isRuntimeInstalled(): boolean {
    const marker = readRuntimeMarker();
    if (!marker) return false;
    if (runtimeAsset && marker.version !== runtimeAsset.version) return false;
    const binPath = join(runtimeDir, marker.entry);
    if (!existsSync(binPath)) return false;
    if (runtimeAsset) {
      for (const reqFile of runtimeAsset.requiredFiles) {
        if (!existsSync(join(runtimeDir, reqFile))) return false;
      }
    }
    return true;
  }

  function isModelInstalled(modelId: DictationLocalModelId): boolean {
    const manifest = modelManifestFor(modelId);
    const marker = readModelMarker(modelId);
    if (!manifest || !marker) return false;
    if (marker.revision !== manifest.revision) return false;
    const dir = modelDir(modelId);
    return manifest.files.every((file) => existsSync(join(dir, file.name)));
  }

  function installedModels(): DictationLocalModelId[] {
    return DICTATION_LOCAL_MODELS.map((m) => m.id).filter((id) => isModelInstalled(id));
  }

  function getStatus(workerRunning: boolean): DictationRuntimeStatus {
    return {
      runtimeInstalled: isRuntimeInstalled(),
      runtimeBytes: runtimeAsset?.bytes ?? SHERPA_RUNTIME_BYTES,
      installedModels: installedModels(),
      ...(downloading ? { downloading: { ...downloading } } : {}),
      workerRunning,
      ...(lastError ? { error: lastError } : {}),
      ...(lastErrorStage ? { errorStage: lastErrorStage } : {}),
      logPath,
    };
  }

  function resolvePaths(modelId: DictationLocalModelId): LocalDictationAssetPaths | undefined {
    if (!isRuntimeInstalled() || !isModelInstalled(modelId)) return undefined;
    const runtimeMarker = readRuntimeMarker();
    const manifest = modelManifestFor(modelId);
    if (!runtimeMarker || !manifest) return undefined;
    const dir = modelDir(modelId);
    const runtimeBin = join(runtimeDir, runtimeMarker.entry);
    const runtimeLibDir = join(runtimeDir, runtimeMarker.libDir);

    if (manifest.engine === 'sense-voice') {
      return {
        runtimeBin,
        runtimeLibDir,
        modelDir: dir,
        modelPath: join(dir, 'model.int8.onnx'),
        tokensPath: join(dir, 'tokens.txt'),
      };
    }
    if (manifest.engine === 'nemo-transducer') {
      return {
        runtimeBin,
        runtimeLibDir,
        modelDir: dir,
        encoderPath: join(dir, 'encoder.int8.onnx'),
        decoderPath: join(dir, 'decoder.int8.onnx'),
        joinerPath: join(dir, 'joiner.int8.onnx'),
        tokensPath: join(dir, 'tokens.txt'),
      };
    }
    return {
      runtimeBin,
      runtimeLibDir,
      modelDir: dir,
      encoderPath: join(dir, 'turbo-encoder.int8.onnx'),
      decoderPath: join(dir, 'turbo-decoder.onnx'),
      tokensPath: join(dir, 'turbo-tokens.txt'),
    };
  }

  function resolveRuntimeFetch(): RuntimeFetch {
    if (opts.fetchRuntime) return opts.fetchRuntime;
    if (opts.fetchBytes) return wrapBufferFetcher(opts.fetchBytes);
    return (url, init) => fetch(url, init);
  }

  async function cleanupStaleStagingDirs() {
    if (!existsSync(baseDir)) return;
    for (const entry of await readdir(baseDir).catch(() => [] as string[])) {
      if (entry.startsWith('.staging-')) {
        await rm(join(baseDir, entry), { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  async function installLocalModel(
    modelId: DictationLocalModelId,
    options?: {
      expectedRuntimeSha256?: string;
      expectedModelSha256?: string;
      signal?: AbortSignal;
      onProgress?: () => void;
    },
  ): Promise<DictationRuntimeStatus> {
    const manifest = modelManifestFor(modelId);
    if (!manifest) throw new HostError('INVALID_FIELD', { field: 'modelId' });
    if (!runtimeAsset) throw new HostError('DICTATION_PLATFORM_UNSUPPORTED');
    if (downloading) throw new HostError('DICTATION_INSTALL_IN_PROGRESS');

    const controller = new AbortController();
    activeController = controller;
    const signal = options?.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;

    const fetchRuntime = resolveRuntimeFetch();
    const allowCustomHosts = Boolean(opts.allowCustomHosts || opts.fetchBytes);
    let lastNotify = 0;

    const emitProgress = (next: DictationDownloadProgress, force = false) => {
      downloading = next;
      const now = Date.now();
      if (force || now - lastNotify >= 120) {
        lastNotify = now;
        options?.onProgress?.();
      }
    };

    lastError = undefined;
    lastErrorStage = undefined;
    let currentStage: DictationDownloadStage = 'runtime';

    const needRuntime = !isRuntimeInstalled();
    const needModel = !isModelInstalled(modelId);
    const totalExpectedBytes = (needRuntime ? runtimeAsset.bytes : 0) + (needModel ? manifest.totalBytes : 0);

    log({
      event: 'install_start',
      assetId: modelId,
      bytes: totalExpectedBytes,
      detail: `needRuntime=${needRuntime} needModel=${needModel}`,
    });

    try {
      mkdirSync(baseDir, { recursive: true, mode: 0o700 });
      mkdirSync(modelsDir, { recursive: true, mode: 0o700 });
      await cleanupStaleStagingDirs();

      if (needRuntime) {
        await ensureSufficientDiskSpace(baseDir, runtimeAsset.bytes + runtimeAsset.expandedLimit, 'runtime');
        currentStage = 'runtime';
        const stagingDir = await mkdtemp(join(baseDir, '.staging-rt-'));
        try {
          const archivePath = join(stagingDir, 'runtime.tar.bz2');
          const unpackDir = join(stagingDir, 'unpacked');

          emitProgress(
            {
              target: modelId,
              assetId: runtimeAsset.id,
              stage: 'runtime',
              fileName: `sherpa-onnx v${runtimeAsset.version}`,
              receivedBytes: 0,
              totalBytes: totalExpectedBytes || runtimeAsset.bytes,
              progress: 0.01,
            },
            true,
          );

          const downloaded = await streamDownloadFile({
            urls: runtimeAsset.urls,
            destination: archivePath,
            expectedBytes: runtimeAsset.bytes,
            expectedSha256: options?.expectedRuntimeSha256 ?? runtimeAsset.sha256,
            stage: 'runtime',
            assetId: runtimeAsset.id,
            fileName: `sherpa-onnx-${runtimeAsset.version}.tar.bz2`,
            fetchRuntime,
            signal,
            allowCustomHosts,
            log,
            onProgress: (received, _fileTotal, sourceHost) => {
              const denom = Math.max(1, totalExpectedBytes || runtimeAsset.bytes);
              emitProgress({
                target: modelId,
                assetId: runtimeAsset.id,
                stage: 'runtime',
                fileName: `sherpa-onnx v${runtimeAsset.version}`,
                receivedBytes: received,
                totalBytes: denom,
                progress: Math.min(0.95, received / denom),
                sourceHost,
              });
            },
          });

          currentStage = 'extracting';
          emitProgress(
            {
              target: modelId,
              assetId: runtimeAsset.id,
              stage: 'extracting',
              fileName: `sherpa-onnx v${runtimeAsset.version}`,
              receivedBytes: runtimeAsset.bytes,
              totalBytes: Math.max(1, totalExpectedBytes || runtimeAsset.bytes),
              progress: Math.min(0.95, runtimeAsset.bytes / Math.max(1, totalExpectedBytes || runtimeAsset.bytes)),
              sourceHost: downloaded.sourceHost,
            },
            true,
          );

          const { rootDir: extractedRoot, entryPath } = await extractArchive({
            archivePath,
            destinationDir: unpackDir,
            asset: runtimeAsset,
            signal,
            log,
          });

          currentStage = 'verifying';
          if (!opts.skipRuntimeSmokeCheck) {
            await verifyRuntimeExecutable(entryPath, join(extractedRoot, 'lib'), signal);
          }

          const marker: RuntimeMarker = {
            id: runtimeAsset.id,
            version: runtimeAsset.version,
            entry: runtimeAsset.entryFile,
            libDir: 'lib',
            sha256: downloaded.sha256,
            bytes: downloaded.bytes,
            installedAt: Date.now(),
          };
          writeFileSync(join(extractedRoot, 'installed.json'), JSON.stringify(marker, null, 2), { mode: 0o600 });

          // Atomically swap staging runtime into final `sherpa-onnx` directory.
          const backupDir = join(stagingDir, 'previous-runtime');
          if (existsSync(runtimeDir)) {
            await rename(runtimeDir, backupDir);
          }
          try {
            await rename(extractedRoot, runtimeDir);
          } catch (swapErr) {
            if (existsSync(backupDir) && !existsSync(runtimeDir)) {
              await rename(backupDir, runtimeDir).catch(() => {});
            }
            throw swapErr;
          }
        } finally {
          await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
        }
      }

      if (needModel) {
        await ensureSufficientDiskSpace(modelsDir, Math.ceil(manifest.totalBytes * 1.15), 'model');
        currentStage = 'model';
        const targetDir = modelDir(modelId);
        await mkdir(targetDir, { recursive: true, mode: 0o700 });

        // Clean legacy unextracted `model.archive` from earlier versions if present.
        await rm(join(targetDir, 'model.archive'), { force: true }).catch(() => {});

        const baseCompleted = needRuntime ? runtimeAsset.bytes : 0;
        let completedModelBytes = 0;
        emitProgress(
          {
            target: modelId,
            assetId: modelId,
            stage: 'model',
            fileName: manifest.files[0]?.name ?? modelId,
            receivedBytes: baseCompleted,
            totalBytes: Math.max(1, totalExpectedBytes || manifest.totalBytes),
            progress: Math.min(0.99, baseCompleted / Math.max(1, totalExpectedBytes || manifest.totalBytes)),
          },
          true,
        );
        const verifiedFiles: Array<{ name: string; sha256: string; bytes: number }> = [];

        for (let i = 0; i < manifest.files.length; i++) {
          const file = manifest.files[i]!;
          const destPath = join(targetDir, file.name);
          const expectedFileSha = i === 0 && options?.expectedModelSha256 ? options.expectedModelSha256 : file.sha256;

          const alreadyValid = await verifyExistingFile(destPath, file.bytes, expectedFileSha);
          if (alreadyValid) {
            completedModelBytes += file.bytes;
            verifiedFiles.push({ name: file.name, sha256: expectedFileSha, bytes: file.bytes });
            const overallReceived = baseCompleted + completedModelBytes;
            const denom = Math.max(1, totalExpectedBytes || manifest.totalBytes);
            emitProgress(
              {
                target: modelId,
                assetId: modelId,
                stage: 'model',
                fileName: file.name,
                receivedBytes: overallReceived,
                totalBytes: denom,
                progress: Math.min(0.99, overallReceived / denom),
              },
              true,
            );
            continue;
          }

          await rm(destPath, { force: true }).catch(() => {});
          const downloaded = await streamDownloadFile({
            urls: file.urls,
            destination: destPath,
            expectedBytes: file.bytes,
            expectedSha256: expectedFileSha,
            stage: 'model',
            assetId: modelId,
            fileName: file.name,
            fetchRuntime,
            signal,
            allowCustomHosts,
            log,
            onProgress: (received, _fileTotal, sourceHost) => {
              const overallReceived = baseCompleted + completedModelBytes + received;
              const denom = Math.max(1, totalExpectedBytes || manifest.totalBytes);
              emitProgress({
                target: modelId,
                assetId: modelId,
                stage: 'model',
                fileName: file.name,
                receivedBytes: overallReceived,
                totalBytes: denom,
                progress: Math.min(0.99, overallReceived / denom),
                sourceHost,
              });
            },
          });

          completedModelBytes += downloaded.bytes;
          verifiedFiles.push({ name: file.name, sha256: downloaded.sha256, bytes: downloaded.bytes });
        }

        currentStage = 'verifying';
        const marker: ModelMarker = {
          id: modelId,
          revision: manifest.revision,
          files: verifiedFiles,
          totalBytes: completedModelBytes,
          installedAt: Date.now(),
        };
        writeFileSync(modelMarkerPath(modelId), JSON.stringify(marker, null, 2), { mode: 0o600 });
      }

      log({ event: 'install_complete', assetId: modelId, bytes: totalExpectedBytes });
      return getStatus(false);
    } catch (err) {
      const hostErr =
        err instanceof HostError ? err : new HostError('DICTATION_DOWNLOAD_FAILED', { stage: currentStage });
      lastError = hostErr.code;
      lastErrorStage =
        typeof hostErr.details?.stage === 'string' ? (hostErr.details.stage as DictationDownloadStage) : currentStage;
      log({
        event: 'install_error',
        stage: lastErrorStage,
        assetId: modelId,
        errorCode: hostErr.code,
        detail: hostErr.details ? JSON.stringify(hostErr.details) : err instanceof Error ? err.message : undefined,
      });
      throw hostErr;
    } finally {
      if (activeController === controller) activeController = undefined;
      downloading = undefined;
      options?.onProgress?.();
    }
  }

  function cancelInstall(): DictationRuntimeStatus {
    if (activeController) {
      activeController.abort(new Error('cancelled-by-user'));
    }
    return getStatus(false);
  }

  function removeLocal(modelId?: DictationLocalModelId): DictationRuntimeStatus {
    if (activeController) {
      activeController.abort(new Error('removed-during-install'));
    }
    lastError = undefined;
    lastErrorStage = undefined;
    if (modelId) {
      rmSync(modelDir(modelId), { recursive: true, force: true });
    } else {
      rmSync(baseDir, { recursive: true, force: true });
    }
    return getStatus(false);
  }

  return {
    baseDir,
    logPath,
    getStatus,
    resolvePaths,
    installLocalModel,
    cancelInstall,
    removeLocal,
  };
}
