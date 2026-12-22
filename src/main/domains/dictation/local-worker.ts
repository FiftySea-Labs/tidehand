import { execFile, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostError } from '../../../shared/host';
import type { DictationLanguage, DictationLocalModelId } from '../../../shared/dictation';
import type { LocalDictationAssetPaths } from './local-assets';

export const DEFAULT_WORKER_IDLE_MS = 60_000;

export type LocalWorkerPaths = LocalDictationAssetPaths;

export type LocalRunner = (params: {
  paths: LocalWorkerPaths;
  modelId: DictationLocalModelId;
  language: DictationLanguage;
  wavPath: string;
  signal?: AbortSignal;
}) => Promise<string | SherpaParsedResult>;

function defaultThreads(): number {
  const cpus = typeof availableParallelism === 'function' ? availableParallelism() : 4;
  return Math.min(6, Math.max(2, Math.floor(cpus / 2)));
}

/**
 * Builds verified `sherpa-onnx-offline` v2.x CLI arguments for each supported offline ASR family.
 */
export function buildSherpaCliArgs(params: {
  paths: LocalWorkerPaths;
  modelId: DictationLocalModelId;
  language: DictationLanguage;
  wavPath: string;
  numThreads?: number;
}): string[] {
  const { paths, modelId, language, wavPath } = params;
  const threads = params.numThreads ?? defaultThreads();
  const args: string[] = [`--tokens=${paths.tokensPath}`, `--num-threads=${threads}`];

  if (modelId === 'sensevoice-small-int8') {
    if (!paths.modelPath) throw new HostError('DICTATION_LOCAL_NOT_INSTALLED', { modelId });
    args.push(`--sense-voice-model=${paths.modelPath}`, '--sense-voice-use-itn=true');
    args.push(`--sense-voice-language=${language === 'auto' ? 'auto' : language}`);
  } else if (modelId === 'parakeet-tdt-0.6b-v3') {
    if (!paths.encoderPath || !paths.decoderPath || !paths.joinerPath) {
      throw new HostError('DICTATION_LOCAL_NOT_INSTALLED', { modelId });
    }
    args.push(
      `--encoder=${paths.encoderPath}`,
      `--decoder=${paths.decoderPath}`,
      `--joiner=${paths.joinerPath}`,
      '--model-type=nemo_transducer',
    );
  } else {
    if (!paths.encoderPath || !paths.decoderPath) {
      throw new HostError('DICTATION_LOCAL_NOT_INSTALLED', { modelId });
    }
    args.push(
      `--whisper-encoder=${paths.encoderPath}`,
      `--whisper-decoder=${paths.decoderPath}`,
      '--model-type=whisper',
    );
    if (language !== 'auto') args.push(`--whisper-language=${language}`);
  }

  args.push(wavPath);
  return args;
}

export interface SherpaParsedResult {
  text: string;
  tokens?: number;
  /** Optional per-token decoded strings emitted by `sherpa-onnx-offline` (e.g. SenseVoice/Parakeet). */
  tokenTexts?: string[];
  /** Optional per-token start timestamps in seconds aligned 1:1 with `tokenTexts`. */
  timestamps?: number[];
}

/**
 * Extracts recognized transcript text, token count, and optional token-level timestamps
 * from `sherpa-onnx-offline` output. Depending on build version, sherpa-onnx emits the JSON
 * result line (`{"text":"...","tokens":[...],"timestamps":[...]}`) to `stderr` or `stdout`.
 */
export function parseSherpaResult(stdout: string, stderr: string): SherpaParsedResult {
  const combinedLines = [...stdout.split(/\r?\n/), ...stderr.split(/\r?\n/)].map((line) => line.trim()).filter(Boolean);

  for (let i = combinedLines.length - 1; i >= 0; i--) {
    const line = combinedLines[i]!;
    if (!line.startsWith('{') || !line.endsWith('}')) continue;
    try {
      const parsed = JSON.parse(line) as { text?: unknown; tokens?: unknown; timestamps?: unknown };
      if (typeof parsed.text === 'string') {
        const tokenTexts =
          Array.isArray(parsed.tokens) && parsed.tokens.every((t) => typeof t === 'string')
            ? (parsed.tokens as string[])
            : undefined;
        const rawTimestamps =
          Array.isArray(parsed.timestamps) &&
          parsed.timestamps.every((n) => typeof n === 'number' && Number.isFinite(n))
            ? (parsed.timestamps as number[])
            : undefined;
        const timestamps =
          tokenTexts && rawTimestamps && tokenTexts.length > 0 && rawTimestamps.length === tokenTexts.length
            ? rawTimestamps
            : undefined;
        const tokenCount = Array.isArray(parsed.tokens)
          ? parsed.tokens.length
          : typeof parsed.tokens === 'number' && Number.isFinite(parsed.tokens)
            ? parsed.tokens
            : undefined;
        return {
          text: parsed.text.trim(),
          ...(tokenCount !== undefined ? { tokens: tokenCount } : {}),
          ...(tokenTexts && timestamps ? { tokenTexts, timestamps } : {}),
        };
      }
    } catch {
      // Continue scanning earlier JSON lines.
    }
  }

  // Fallback: last non-log stdout line when no JSON object was emitted.
  const stdoutLines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return { text: stdoutLines[stdoutLines.length - 1] ?? '' };
}

/**
 * Extracts recognized transcript text from `sherpa-onnx-offline` output.
 */
export function parseSherpaOutput(stdout: string, stderr: string): string {
  return parseSherpaResult(stdout, stderr).text;
}

function defaultSherpaRunner(params: {
  paths: LocalWorkerPaths;
  modelId: DictationLocalModelId;
  language: DictationLanguage;
  wavPath: string;
  signal?: AbortSignal;
}): Promise<SherpaParsedResult> {
  const { paths, modelId, language, wavPath, signal } = params;
  if (!existsSync(paths.runtimeBin)) {
    return Promise.reject(new HostError('DICTATION_LOCAL_BINARY_MISSING'));
  }
  const args = buildSherpaCliArgs({ paths, modelId, language, wavPath });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(paths.runtimeLibDir
      ? {
          DYLD_LIBRARY_PATH: [paths.runtimeLibDir, process.env.DYLD_LIBRARY_PATH].filter(Boolean).join(':'),
        }
      : {}),
  };

  return new Promise((resolve, reject) => {
    const child: ChildProcess = execFile(
      paths.runtimeBin,
      args,
      {
        timeout: 60_000,
        maxBuffer: 4 * 1024 * 1024,
        env,
      },
      (error, stdout, stderr) => {
        if (error) {
          const errTail = String(stderr || error.message || '')
            .trim()
            .slice(-240);
          reject(new HostError('DICTATION_LOCAL_INFERENCE_FAILED', { detail: errTail || 'exit-error' }));
          return;
        }
        resolve(parseSherpaResult(stdout, stderr));
      },
    );
    if (signal) {
      const onAbort = () => {
        child.kill('SIGTERM');
        reject(new HostError('DICTATION_ABORTED'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      child.once('exit', () => signal.removeEventListener('abort', onAbort));
    }
  });
}

/**
 * Process-isolated local offline ASR worker controller with automatic 60-second idle teardown
 * to reclaim 300–600 MB of model memory when the user finishes dictating.
 */
export function createLocalDictationWorker(options?: {
  idleMs?: number;
  runner?: LocalRunner;
  onStateChange?: () => void;
}) {
  const idleMs = options?.idleMs ?? DEFAULT_WORKER_IDLE_MS;
  const runner = options?.runner ?? defaultSherpaRunner;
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

  async function transcribe(params: {
    wavBytes: Uint8Array;
    paths: LocalWorkerPaths;
    modelId: DictationLocalModelId;
    language: DictationLanguage;
    signal?: AbortSignal;
  }): Promise<SherpaParsedResult> {
    const tempDir = mkdtempSync(join(tmpdir(), 'tidehand-dictation-'));
    const wavPath = join(tempDir, 'input.wav');
    try {
      writeFileSync(wavPath, params.wavBytes, { mode: 0o600 });
      if (!warm) {
        warm = true;
        options?.onStateChange?.();
      }
      const rawResult = await runner({
        paths: params.paths,
        modelId: params.modelId,
        language: params.language,
        wavPath,
        signal: params.signal,
      });
      scheduleIdleUnload();
      const parsed: SherpaParsedResult =
        typeof rawResult === 'string'
          ? { text: rawResult.trim() }
          : {
              text: rawResult.text.trim(),
              ...(rawResult.tokens !== undefined ? { tokens: rawResult.tokens } : {}),
              ...(rawResult.tokenTexts && rawResult.timestamps
                ? { tokenTexts: rawResult.tokenTexts, timestamps: rawResult.timestamps }
                : {}),
            };
      return parsed;
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  return {
    isRunning: () => warm,
    transcribe,
    unload,
  };
}
