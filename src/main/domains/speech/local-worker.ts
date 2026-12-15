import { execFile, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostError } from '../../../shared/host';
import { clampSpeechSpeed, type SpeechLocalModelId } from '../../../shared/speech';
import type { LocalSpeechAssetPaths } from './local-assets';

const DEFAULT_TTS_TIMEOUT_MS = 45_000;
const DEFAULT_WORKER_IDLE_MS = 60_000;

export type LocalSpeechRunner = (params: {
  paths: LocalSpeechAssetPaths;
  modelId: SpeechLocalModelId;
  text: string;
  speakerId: number;
  speed: number;
  outputWavPath: string;
  signal?: AbortSignal;
}) => Promise<Uint8Array>;

function defaultThreads(): number {
  const cpus = typeof availableParallelism === 'function' ? availableParallelism() : 4;
  return Math.min(6, Math.max(2, Math.floor(cpus / 2)));
}

/**
 * Builds verified `sherpa-onnx-offline-tts` v2.x CLI arguments for Kokoro and Matcha local TTS models.
 */
export function buildSherpaTtsCliArgs(params: {
  paths: LocalSpeechAssetPaths;
  modelId: SpeechLocalModelId;
  text: string;
  speakerId?: number;
  speed?: number;
  outputWavPath: string;
  numThreads?: number;
}): string[] {
  const { paths, modelId, text, outputWavPath } = params;
  const speed = clampSpeechSpeed(params.speed ?? 1.0);
  const lengthScale = (1 / speed).toFixed(3);
  const speakerId =
    typeof params.speakerId === 'number' && Number.isFinite(params.speakerId) && params.speakerId >= 0
      ? Math.floor(params.speakerId)
      : 0;
  const threads = params.numThreads ?? defaultThreads();

  const args: string[] = [];

  if (modelId === 'kokoro-int8-multi-lang-v1_1') {
    if (!paths.modelPath || !paths.voicesPath || !paths.tokensPath || !paths.dataDir) {
      throw new HostError('TTS_LOCAL_NOT_INSTALLED', { modelId });
    }
    args.push(
      `--kokoro-model=${paths.modelPath}`,
      `--kokoro-voices=${paths.voicesPath}`,
      `--kokoro-tokens=${paths.tokensPath}`,
      `--kokoro-data-dir=${paths.dataDir}`,
      `--kokoro-length-scale=${lengthScale}`,
    );
    if (paths.lexiconPaths?.length) {
      args.push(`--kokoro-lexicon=${paths.lexiconPaths.join(',')}`);
    }
    if (paths.dictDir) {
      args.push(`--kokoro-dict-dir=${paths.dictDir}`);
    }
  } else {
    if (!paths.modelPath || !paths.vocoderPath || !paths.tokensPath || !paths.dataDir || !paths.lexiconPaths?.length) {
      throw new HostError('TTS_LOCAL_NOT_INSTALLED', { modelId });
    }
    args.push(
      `--matcha-acoustic-model=${paths.modelPath}`,
      `--matcha-vocoder=${paths.vocoderPath}`,
      `--matcha-tokens=${paths.tokensPath}`,
      `--matcha-lexicon=${paths.lexiconPaths[0]}`,
      `--matcha-data-dir=${paths.dataDir}`,
      `--matcha-length-scale=${lengthScale}`,
    );
    if (paths.dictDir) {
      args.push(`--matcha-dict-dir=${paths.dictDir}`);
    }
  }

  // Terminate option parsing with `--` and prefix leading `-` with a space so Kaldi ParseOptions
  // never treats arbitrary spoken text (e.g. `--output-filename=...`) as a CLI flag.
  const safeText = text.trimStart().startsWith('-') ? ` ${text}` : text;
  args.push(`--sid=${speakerId}`, `--num-threads=${threads}`, `--output-filename=${outputWavPath}`, '--', safeText);
  return args;
}

function defaultSherpaTtsRunner(params: {
  paths: LocalSpeechAssetPaths;
  modelId: SpeechLocalModelId;
  text: string;
  speakerId: number;
  speed: number;
  outputWavPath: string;
  signal?: AbortSignal;
}): Promise<Uint8Array> {
  const { paths, modelId, text, speakerId, speed, outputWavPath, signal } = params;
  if (!existsSync(paths.runtimeBin)) {
    return Promise.reject(new HostError('TTS_LOCAL_BINARY_MISSING'));
  }

  const args = buildSherpaTtsCliArgs({ paths, modelId, text, speakerId, speed, outputWavPath });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(paths.runtimeLibDir
      ? {
          DYLD_LIBRARY_PATH: [paths.runtimeLibDir, process.env.DYLD_LIBRARY_PATH].filter(Boolean).join(':'),
        }
      : {}),
  };

  return new Promise((resolve, reject) => {
    let settled = false;
    const child: ChildProcess = execFile(
      paths.runtimeBin,
      args,
      {
        timeout: DEFAULT_TTS_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
        env,
      },
      (error, _stdout, stderr) => {
        if (settled) return;
        settled = true;
        if (error) {
          if (signal?.aborted) {
            reject(new HostError('TTS_ABORTED'));
            return;
          }
          if (error.killed) {
            reject(new HostError('TTS_TIMEOUT'));
            return;
          }
          const detail = String(stderr || error.message || '')
            .trim()
            .slice(-240);
          reject(new HostError('TTS_LOCAL_SYNTHESIS_FAILED', { detail: detail || 'exit-error' }));
          return;
        }
        if (!existsSync(outputWavPath)) {
          reject(new HostError('TTS_LOCAL_SYNTHESIS_FAILED', { detail: 'missing-wav-output' }));
          return;
        }
        try {
          const wav = readFileSync(outputWavPath);
          if (wav.byteLength < 44) {
            reject(new HostError('TTS_LOCAL_SYNTHESIS_FAILED', { detail: 'empty-wav-output' }));
            return;
          }
          resolve(new Uint8Array(wav.buffer, wav.byteOffset, wav.byteLength));
        } catch {
          reject(new HostError('TTS_LOCAL_SYNTHESIS_FAILED', { detail: 'unreadable-wav-output' }));
        }
      },
    );

    if (signal) {
      const onAbort = () => {
        if (settled) return;
        settled = true;
        child.kill('SIGTERM');
        reject(new HostError('TTS_ABORTED'));
      };
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
        child.once('exit', () => signal.removeEventListener('abort', onAbort));
      }
    }
  });
}

/**
 * Process-isolated local neural TTS worker with automatic temp directory cleanup and idle tracking.
 */
export function createLocalSpeechWorker(options?: {
  idleMs?: number;
  runner?: LocalSpeechRunner;
  onStateChange?: () => void;
}) {
  const idleMs = options?.idleMs ?? DEFAULT_WORKER_IDLE_MS;
  const runner = options?.runner ?? defaultSherpaTtsRunner;
  let warm = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;

  function scheduleIdleUnload() {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      if (warm) {
        warm = false;
        options?.onStateChange?.();
      }
    }, idleMs);
    idleTimer.unref?.();
  }

  function unload() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
    if (warm) {
      warm = false;
      options?.onStateChange?.();
    }
  }

  async function synthesize(params: {
    paths: LocalSpeechAssetPaths;
    modelId: SpeechLocalModelId;
    text: string;
    speakerId: number;
    speed: number;
    signal?: AbortSignal;
  }): Promise<{ wavBytes: Uint8Array; sampleRate: number }> {
    const tempDir = mkdtempSync(join(tmpdir(), 'tidehand-tts-'));
    const outputWavPath = join(tempDir, 'output.wav');
    try {
      if (!warm) {
        warm = true;
        options?.onStateChange?.();
      }
      const wavBytes = await runner({
        paths: params.paths,
        modelId: params.modelId,
        text: params.text,
        speakerId: params.speakerId,
        speed: params.speed,
        outputWavPath,
        signal: params.signal,
      });
      scheduleIdleUnload();
      return { wavBytes, sampleRate: params.paths.sampleRate };
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  return {
    isRunning: () => warm,
    synthesize,
    unload,
  };
}
