import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { chmod, mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { HostError, type Data } from '../../../shared/host';
import {
  SPEECH_LOCAL_MODELS,
  type SpeechDownloadProgress,
  type SpeechDownloadStage,
  type SpeechLocalModelId,
  type SpeechLocalStatus,
} from '../../../shared/speech';
import type { RuntimeFetch } from '../../models/runtimes/download';
import {
  createDictationLogger,
  ensureSufficientDiskSpace,
  extractVerifiedTarBz2,
  streamDownloadFile,
  verifyExistingFile,
} from '../dictation/downloader';
import {
  resolveSpeechRuntimeArchiveAsset,
  SPEECH_MODEL_MANIFESTS,
  type SpeechModelArchiveAsset,
  type SpeechRuntimeArchiveAsset,
} from './manifest';

const execFileAsync = promisify(execFile);
const ESTIMATED_TTS_RUNTIME_BYTES = 28 * 1024 * 1024;

function matchesTtsHelpOutput(combined: string): boolean {
  const hasOutputFlag = combined.includes('--output-filename');
  const hasTtsEngineFlag =
    combined.includes('--sid') ||
    combined.includes('--kokoro-') ||
    combined.includes('--matcha-') ||
    combined.includes('--vits-');
  return hasOutputFlag && hasTtsEngineFlag;
}

/**
 * Verifies that the extracted `sherpa-onnx-offline-tts` binary launches cleanly,
 * resolves its `@rpath` dylibs, and exposes TTS CLI flags (`--output-filename` and
 * `--sid` / `--kokoro-` / `--matcha-` / `--vits-`).
 */
export async function verifyTtsRuntimeExecutable(
  runtimeBin: string,
  runtimeLibDir: string,
  signal?: AbortSignal,
): Promise<void> {
  if (!existsSync(runtimeBin)) {
    throw new HostError('TTS_EXTRACT_FAILED', { stage: 'verifying', detail: 'binary-missing' });
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DYLD_LIBRARY_PATH: runtimeLibDir
      ? [runtimeLibDir, process.env.DYLD_LIBRARY_PATH].filter(Boolean).join(':')
      : process.env.DYLD_LIBRARY_PATH,
  };
  try {
    const res = await execFileAsync(runtimeBin, ['--help'], {
      timeout: 10_000,
      maxBuffer: 1024 * 1024,
      env,
      signal,
    });
    const combined = `${res.stdout}\n${res.stderr}`;
    if (!matchesTtsHelpOutput(combined)) {
      throw new HostError('TTS_EXTRACT_FAILED', { stage: 'verifying', detail: 'unexpected-tts-help-output' });
    }
  } catch (error) {
    if (error instanceof HostError) throw error;
    // Some CLI builds print --help with non-zero exit code; accept when help output confirms dylib loading and TTS flags.
    const stdout = typeof (error as Data)?.stdout === 'string' ? String((error as Data).stdout) : '';
    const stderr = typeof (error as Data)?.stderr === 'string' ? String((error as Data).stderr) : '';
    const combined = `${stdout}\n${stderr}`;
    if (matchesTtsHelpOutput(combined)) {
      return;
    }
    throw new HostError('TTS_EXTRACT_FAILED', {
      stage: 'verifying',
      detail: error instanceof Error ? error.message.slice(0, 200) : 'tts-smoke-check-failed',
    });
  }
}

export type LocalSpeechAssetPaths = {
  runtimeBin: string;
  runtimeLibDir: string;
  modelDir: string;
  engine: 'kokoro' | 'matcha';
  sampleRate: number;
  modelPath: string;
  tokensPath: string;
  dataDir: string;
  voicesPath?: string;
  vocoderPath?: string;
  lexiconPaths?: string[];
  dictDir?: string;
};

export type LocalSpeechAssetsOptions = {
  fetchRuntime?: RuntimeFetch;
  runtimeAssetOverride?: SpeechRuntimeArchiveAsset | null;
  modelManifestsOverride?: Partial<Record<SpeechLocalModelId, SpeechModelArchiveAsset>>;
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
  id: SpeechLocalModelId;
  version: string;
  sha256: string;
  bytes: number;
  installedAt: number;
};

/**
 * Manages on-demand local `sherpa-onnx-offline-tts` runtime and neural TTS models under `<root>/tts-runtimes/`.
 * Reuses the dictation downloader (SHA-256 verification, `hf-mirror.com` fallback, disk space checks, atomic swap).
 */
export function createLocalSpeechAssets(rootDir: string, options?: LocalSpeechAssetsOptions) {
  const opts = options ?? {};
  const baseDir = join(rootDir, 'tts-runtimes');
  const runtimeDir = join(baseDir, 'sherpa-onnx');
  const modelsDir = join(baseDir, 'models');
  const logPath = join(baseDir, 'install.log');
  const log = createDictationLogger(logPath);

  const runtimeAsset =
    opts.runtimeAssetOverride !== undefined ? opts.runtimeAssetOverride : resolveSpeechRuntimeArchiveAsset();
  const extractArchive = opts.archiveExtractor ?? extractVerifiedTarBz2;

  let downloading: SpeechDownloadProgress | undefined;
  let activeController: AbortController | undefined;
  let lastError: string | undefined;
  let lastErrorStage: SpeechDownloadStage | undefined;

  function modelManifestFor(modelId: SpeechLocalModelId): SpeechModelArchiveAsset | undefined {
    return opts.modelManifestsOverride?.[modelId] ?? SPEECH_MODEL_MANIFESTS[modelId];
  }

  function runtimeMarkerPath(): string {
    return join(runtimeDir, 'installed.json');
  }

  function modelDir(modelId: SpeechLocalModelId): string {
    return join(modelsDir, modelId);
  }

  function modelMarkerPath(modelId: SpeechLocalModelId): string {
    return join(modelDir(modelId), 'installed.json');
  }

  function readRuntimeMarker(): RuntimeMarker | undefined {
    if (!existsSync(runtimeMarkerPath())) return undefined;
    try {
      const parsed = JSON.parse(readFileSync(runtimeMarkerPath(), 'utf8')) as Partial<RuntimeMarker>;
      if (!parsed || typeof parsed.entry !== 'string') return undefined;
      return {
        id: parsed.id ?? runtimeAsset?.id ?? 'sherpa-onnx-tts',
        version: parsed.version ?? '',
        entry: parsed.entry,
        libDir: typeof parsed.libDir === 'string' ? parsed.libDir : 'lib',
        sha256: parsed.sha256 ?? '',
        bytes: typeof parsed.bytes === 'number' ? parsed.bytes : 0,
        installedAt: typeof parsed.installedAt === 'number' ? parsed.installedAt : 0,
      };
    } catch {
      // Treat unreadable marker JSON as uninstalled.
      return undefined;
    }
  }

  function readModelMarker(modelId: SpeechLocalModelId): ModelMarker | undefined {
    if (!existsSync(modelMarkerPath(modelId))) return undefined;
    try {
      const parsed = JSON.parse(readFileSync(modelMarkerPath(modelId), 'utf8')) as Partial<ModelMarker>;
      if (!parsed || typeof parsed.version !== 'string') return undefined;
      return {
        id: modelId,
        version: parsed.version,
        sha256: parsed.sha256 ?? '',
        bytes: typeof parsed.bytes === 'number' ? parsed.bytes : 0,
        installedAt: typeof parsed.installedAt === 'number' ? parsed.installedAt : 0,
      };
    } catch {
      // Treat unreadable model marker JSON as uninstalled.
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

  function isModelInstalled(modelId: SpeechLocalModelId): boolean {
    const manifest = modelManifestFor(modelId);
    const marker = readModelMarker(modelId);
    if (!manifest || !marker) return false;
    if (marker.version !== manifest.version) return false;
    const dir = modelDir(modelId);
    const reqOk = manifest.requiredFiles.every((file) => existsSync(join(dir, file)));
    if (!reqOk) return false;
    if (manifest.extraFiles) {
      return manifest.extraFiles.every((file) => existsSync(join(dir, file.name)));
    }
    return true;
  }

  function installedModels(): SpeechLocalModelId[] {
    return SPEECH_LOCAL_MODELS.map((m) => m.id).filter((id) => isModelInstalled(id));
  }

  function getStatus(workerRunning: boolean): SpeechLocalStatus {
    return {
      runtimeInstalled: isRuntimeInstalled(),
      runtimeBytes: runtimeAsset?.bytes || ESTIMATED_TTS_RUNTIME_BYTES,
      installedModels: installedModels(),
      ...(downloading ? { downloading: { ...downloading } } : {}),
      workerRunning,
      ...(lastError ? { error: lastError } : {}),
      ...(lastErrorStage ? { errorStage: lastErrorStage } : {}),
      logPath,
    };
  }

  function resolvePaths(modelId: SpeechLocalModelId): LocalSpeechAssetPaths | undefined {
    if (!isRuntimeInstalled() || !isModelInstalled(modelId)) return undefined;
    const runtimeMarker = readRuntimeMarker();
    const manifest = modelManifestFor(modelId);
    if (!runtimeMarker || !manifest) return undefined;
    const dir = modelDir(modelId);
    const runtimeBin = join(runtimeDir, runtimeMarker.entry);
    const runtimeLibDir = join(runtimeDir, runtimeMarker.libDir);

    if (manifest.engine === 'kokoro') {
      const lexicons = ['lexicon-us-en.txt', 'lexicon-zh.txt']
        .map((name) => join(dir, name))
        .filter((filePath) => existsSync(filePath));
      const dictCandidate = join(dir, 'dict');
      return {
        runtimeBin,
        runtimeLibDir,
        modelDir: dir,
        engine: 'kokoro',
        sampleRate: manifest.sampleRate,
        modelPath: join(dir, 'model.int8.onnx'),
        voicesPath: join(dir, 'voices.bin'),
        tokensPath: join(dir, 'tokens.txt'),
        dataDir: join(dir, 'espeak-ng-data'),
        ...(lexicons.length > 0 ? { lexiconPaths: lexicons } : {}),
        ...(existsSync(dictCandidate) ? { dictDir: dictCandidate } : {}),
      };
    }

    const dictCandidate = join(dir, 'dict');
    return {
      runtimeBin,
      runtimeLibDir,
      modelDir: dir,
      engine: 'matcha',
      sampleRate: manifest.sampleRate,
      modelPath: join(dir, 'model-steps-3.onnx'),
      vocoderPath: join(dir, 'vocos-16khz-univ.onnx'),
      tokensPath: join(dir, 'tokens.txt'),
      lexiconPaths: [join(dir, 'lexicon.txt')],
      dataDir: join(dir, 'espeak-ng-data'),
      ...(existsSync(dictCandidate) ? { dictDir: dictCandidate } : {}),
    };
  }

  function resolveRuntimeFetch(): RuntimeFetch {
    if (opts.fetchRuntime) return opts.fetchRuntime;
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

  async function downloadLocalModel(
    modelId: SpeechLocalModelId,
    options?: {
      expectedRuntimeSha256?: string;
      expectedModelSha256?: string;
      signal?: AbortSignal;
      onProgress?: () => void;
    },
  ): Promise<SpeechLocalStatus> {
    const manifest = modelManifestFor(modelId);
    if (!manifest) throw new HostError('INVALID_FIELD', { field: 'modelId' });
    if (!runtimeAsset) throw new HostError('TTS_PLATFORM_UNSUPPORTED');
    if (downloading) throw new HostError('TTS_INSTALL_IN_PROGRESS');

    const controller = new AbortController();
    activeController = controller;
    const signal = options?.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    const fetchRuntime = resolveRuntimeFetch();
    const allowCustomHosts = Boolean(opts.allowCustomHosts);

    let lastNotify = 0;
    const emitProgress = (next: SpeechDownloadProgress, force = false) => {
      downloading = next;
      const now = Date.now();
      if (force || now - lastNotify >= 120) {
        lastNotify = now;
        options?.onProgress?.();
      }
    };

    lastError = undefined;
    lastErrorStage = undefined;
    let currentStage: SpeechDownloadStage = 'runtime';

    const descriptor = SPEECH_LOCAL_MODELS.find((m) => m.id === modelId);
    const estRuntimeBytes = runtimeAsset.bytes || ESTIMATED_TTS_RUNTIME_BYTES;
    const estModelBytes = manifest.bytes || descriptor?.downloadBytes || 100 * 1024 * 1024;
    const needRuntime = !isRuntimeInstalled();
    const needModel = !isModelInstalled(modelId);
    const totalExpectedBytes = (needRuntime ? estRuntimeBytes : 0) + (needModel ? estModelBytes : 0);

    log({
      event: 'tts_install_start',
      assetId: modelId,
      bytes: totalExpectedBytes,
      detail: `needRuntime=${needRuntime} needModel=${needModel}`,
    });

    try {
      mkdirSync(baseDir, { recursive: true, mode: 0o700 });
      mkdirSync(modelsDir, { recursive: true, mode: 0o700 });
      await cleanupStaleStagingDirs();

      if (needRuntime) {
        await ensureSufficientDiskSpace(baseDir, estRuntimeBytes + runtimeAsset.expandedLimit, 'runtime');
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
              fileName: `sherpa-onnx-tts v${runtimeAsset.version}`,
              receivedBytes: 0,
              totalBytes: Math.max(1, totalExpectedBytes),
              progress: 0.01,
            },
            true,
          );

          const expectedRuntimeSha = (options?.expectedRuntimeSha256 ?? runtimeAsset.sha256).trim();
          if (!allowCustomHosts && !expectedRuntimeSha) {
            throw new HostError('TTS_ASSET_CORRUPT', { stage: 'runtime', detail: 'missing-expected-sha256' });
          }

          const downloaded = await streamDownloadFile({
            urls: runtimeAsset.urls,
            destination: archivePath,
            expectedBytes: runtimeAsset.bytes,
            expectedSha256: expectedRuntimeSha,
            stage: 'runtime',
            assetId: runtimeAsset.id,
            fileName: `sherpa-onnx-tts-${runtimeAsset.version}.tar.bz2`,
            fetchRuntime,
            signal,
            allowCustomHosts,
            log,
            onProgress: (received, fileTotal, sourceHost) => {
              const denom = Math.max(1, totalExpectedBytes || fileTotal);
              emitProgress({
                target: modelId,
                assetId: runtimeAsset.id,
                stage: 'runtime',
                fileName: `sherpa-onnx-tts v${runtimeAsset.version}`,
                receivedBytes: received,
                totalBytes: denom,
                progress: Math.min(0.45, received / denom),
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
              fileName: `sherpa-onnx-tts v${runtimeAsset.version}`,
              receivedBytes: downloaded.bytes,
              totalBytes: Math.max(1, totalExpectedBytes),
              progress: 0.48,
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
            await verifyTtsRuntimeExecutable(entryPath, join(extractedRoot, 'lib'), signal);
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
        await ensureSufficientDiskSpace(modelsDir, estModelBytes + manifest.expandedLimit, 'model');
        currentStage = 'model';
        const stagingDir = await mkdtemp(join(baseDir, '.staging-model-'));
        try {
          const archivePath = join(stagingDir, `${modelId}.tar.bz2`);
          const unpackDir = join(stagingDir, 'unpacked');
          const baseCompleted = needRuntime ? estRuntimeBytes : 0;

          emitProgress(
            {
              target: modelId,
              assetId: modelId,
              stage: 'model',
              fileName: `${modelId}.tar.bz2`,
              receivedBytes: baseCompleted,
              totalBytes: Math.max(1, totalExpectedBytes),
              progress: Math.min(0.95, Math.max(0.02, baseCompleted / Math.max(1, totalExpectedBytes))),
            },
            true,
          );

          const expectedModelSha = (options?.expectedModelSha256 ?? manifest.sha256).trim();
          if (!allowCustomHosts && !expectedModelSha) {
            throw new HostError('TTS_ASSET_CORRUPT', { stage: 'model', detail: 'missing-expected-sha256' });
          }

          const downloaded = await streamDownloadFile({
            urls: manifest.urls,
            destination: archivePath,
            expectedBytes: manifest.bytes,
            expectedSha256: expectedModelSha,
            stage: 'model',
            assetId: modelId,
            fileName: `${modelId}.tar.bz2`,
            fetchRuntime,
            signal,
            allowCustomHosts,
            log,
            onProgress: (received, fileTotal, sourceHost) => {
              const denom = Math.max(1, totalExpectedBytes || fileTotal);
              emitProgress({
                target: modelId,
                assetId: modelId,
                stage: 'model',
                fileName: `${modelId}.tar.bz2`,
                receivedBytes: baseCompleted + received,
                totalBytes: denom,
                progress: Math.min(0.92, (baseCompleted + received) / denom),
                sourceHost,
              });
            },
          });

          currentStage = 'extracting';
          emitProgress(
            {
              target: modelId,
              assetId: modelId,
              stage: 'extracting',
              fileName: `${modelId}.tar.bz2`,
              receivedBytes: baseCompleted + downloaded.bytes,
              totalBytes: Math.max(1, totalExpectedBytes),
              progress: 0.94,
              sourceHost: downloaded.sourceHost,
            },
            true,
          );

          const syntheticArchiveAsset: SpeechRuntimeArchiveAsset = {
            id: manifest.id,
            version: manifest.version,
            arch: runtimeAsset.arch,
            urls: manifest.urls,
            bytes: manifest.bytes,
            sha256: manifest.sha256,
            expandedLimit: manifest.expandedLimit,
            rootPrefix: manifest.rootPrefix,
            entryFile: manifest.requiredFiles[0]!,
            requiredFiles: manifest.requiredFiles,
          };

          const { rootDir: extractedModelRoot } = await extractArchive({
            archivePath,
            destinationDir: unpackDir,
            asset: syntheticArchiveAsset,
            chmodEntry: false,
            signal,
            log,
          });
          // Ensure non-executable model weight files do not carry execute bits.
          for (const reqFile of manifest.requiredFiles) {
            if (reqFile.endsWith('.onnx')) {
              await chmod(join(extractedModelRoot, reqFile), 0o644).catch(() => {
                // Best-effort permission normalization on extracted model weights.
              });
            }
          }

          if (manifest.extraFiles?.length) {
            currentStage = 'model';
            for (const extra of manifest.extraFiles) {
              if (!allowCustomHosts && !extra.sha256.trim()) {
                throw new HostError('TTS_ASSET_CORRUPT', { stage: 'model', detail: 'missing-expected-sha256' });
              }
              const extraDest = join(extractedModelRoot, extra.name);
              const alreadyValid = await verifyExistingFile(extraDest, extra.bytes, extra.sha256);
              if (!alreadyValid) {
                await streamDownloadFile({
                  urls: extra.urls,
                  destination: extraDest,
                  expectedBytes: extra.bytes,
                  expectedSha256: extra.sha256,
                  stage: 'model',
                  assetId: modelId,
                  fileName: extra.name,
                  fetchRuntime,
                  signal,
                  allowCustomHosts,
                  log,
                });
              }
              if (extra.name.endsWith('.onnx')) {
                await chmod(extraDest, 0o644).catch(() => {
                  // Best-effort permission normalization on downloaded model weights.
                });
              }
            }
          }

          currentStage = 'verifying';
          const marker: ModelMarker = {
            id: modelId,
            version: manifest.version,
            sha256: downloaded.sha256,
            bytes: downloaded.bytes,
            installedAt: Date.now(),
          };
          writeFileSync(join(extractedModelRoot, 'installed.json'), JSON.stringify(marker, null, 2), { mode: 0o600 });

          const finalDir = modelDir(modelId);
          const backupDir = join(stagingDir, 'previous-model');
          if (existsSync(finalDir)) {
            await rename(finalDir, backupDir);
          }
          try {
            await rename(extractedModelRoot, finalDir);
          } catch (swapErr) {
            if (existsSync(backupDir) && !existsSync(finalDir)) {
              await rename(backupDir, finalDir).catch(() => {});
            }
            throw swapErr;
          }
        } finally {
          await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
        }
      }

      log({ event: 'tts_install_complete', assetId: modelId, bytes: totalExpectedBytes });
      return getStatus(false);
    } catch (err) {
      const hostErr = err instanceof HostError ? err : new HostError('TTS_DOWNLOAD_FAILED', { stage: currentStage });
      lastError = hostErr.code;
      lastErrorStage =
        typeof hostErr.details?.stage === 'string' ? (hostErr.details.stage as SpeechDownloadStage) : currentStage;
      log({
        event: 'tts_install_error',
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

  function cancelDownload(): SpeechLocalStatus {
    if (activeController) {
      activeController.abort(new Error('cancelled-by-user'));
    }
    return getStatus(false);
  }

  function removeLocalModel(modelId?: SpeechLocalModelId): SpeechLocalStatus {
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
    downloadLocalModel,
    cancelDownload,
    removeLocalModel,
  };
}
