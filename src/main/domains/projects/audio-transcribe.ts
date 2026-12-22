import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import {
  DEFAULT_DICTATION_CONFIG,
  encodePcm16ToWav,
  type DictationConfig,
  type DictationLanguage,
  type DictationLocalModelId,
  type DictationMode,
} from '../../../shared/dictation';
import { HostError, type Item, type Store } from '../../../shared/host';
import type { ProjectRecord } from '../../../shared/projects';
import { STORE_TABLES } from '../../../shared/store-tables';
import { credentialsFor } from '../../models/settings';
import type { Connection, Secrets } from '../../models/types';
import { companionNotesRelPathFor, isPathInExcludedSubdir, normalizeProjectRelPath } from '../../policy/project-scope';
import { modelKnownNoVerboseJson, transcribeCloudOpenAi, transcribeCloudOpenAiSegments } from '../dictation/cloud';
import { createLocalDictationAssets } from '../dictation/local-assets';
import { joinDecodedPieces, MAX_LOCAL_ASR_SEGMENT_SECONDS, planDecodeSegments } from '../dictation/local-segments';
import { createLocalDictationWorker, type LocalRunner } from '../dictation/local-worker';
import {
  splitPlainTranscriptIntoInterpolatedSentences,
  splitSherpaTokensIntoSentences,
  type TimestampedTranscriptSegment,
} from './audio-transcribe-segments';
import { resolveSafeProjectPath } from './files';
import { writeFileAtomicChecked } from './manifest';

export {
  splitPlainTranscriptIntoInterpolatedSentences,
  splitSherpaTokensIntoSentences,
  type TimestampedTranscriptSegment,
} from './audio-transcribe-segments';

export const MAX_PROJECT_AUDIO_BYTES = 200 * 1024 * 1024; // 200 MiB
export const MAX_PROJECT_AUDIO_SECONDS = 180 * 60; // 180 minutes
const TARGET_SAMPLE_RATE = 16_000;
const MAX_PCM16_BYTES = MAX_PROJECT_AUDIO_SECONDS * TARGET_SAMPLE_RATE * 2;
const CLOUD_CHUNK_MAX_SECONDS = 10 * 60; // 10 minutes (~19.2 MiB WAV at 16kHz mono PCM16)
const CLOUD_FALLBACK_CHUNK_MAX_SECONDS = 25; // Tighter RMS pause chunks when verbose_json is unavailable
const DICTATION_CONFIG_TABLE = 'dictation_settings';
const DICTATION_CONFIG_ID = 'default';
const CUSTOM_API_KEY_SECRET_ID = 'dictation:cloudApiKey';

export const PROJECT_AUDIO_EXT_MIMES: Readonly<Record<string, string>> = {
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.webm': 'audio/webm',
};

export const PROJECT_VIDEO_TRANSCRIBE_EXTS: ReadonlySet<string> = new Set(['.mp4', '.mov', '.m4v']);

export const MACOS_AFCONVERT_EXTS: ReadonlySet<string> = new Set([
  '.m4a',
  '.aac',
  '.mp3',
  '.aiff',
  '.aif',
  '.caf',
  '.wav',
  '.mp4',
  '.mov',
  '.m4v',
]);

export function isProjectAudioExt(ext: string): boolean {
  return Object.hasOwn(PROJECT_AUDIO_EXT_MIMES, ext.toLowerCase());
}

export function isProjectTranscribableExt(ext: string): boolean {
  const lower = ext.toLowerCase();
  return isProjectAudioExt(lower) || PROJECT_VIDEO_TRANSCRIBE_EXTS.has(lower);
}

export function probeMacOsAfconvertBinary(platform: NodeJS.Platform = process.platform): string | null {
  if (platform !== 'darwin') return null;
  const bin = '/usr/bin/afconvert';
  return existsSync(bin) ? bin : null;
}

export function probeMacOsAfinfoBinary(platform: NodeJS.Platform = process.platform): string | null {
  if (platform !== 'darwin') return null;
  const bin = '/usr/bin/afinfo';
  return existsSync(bin) ? bin : null;
}

/**
 * Formats seconds as `[mm:ss]` timestamp anchor (supports durations up to 180+ min cleanly).
 */
export function formatAudioTimestamp(totalSeconds: number): string {
  const safe = Number.isFinite(totalSeconds) ? Math.max(0, Math.floor(totalSeconds)) : 0;
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `[${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}]`;
}

/**
 * Probes for an installed `ffmpeg` binary (matching `ffmpeg-video-transcoder.ts` discovery order).
 */
export function probeAudioFfmpegBinary(): string | null {
  const candidates =
    process.platform === 'darwin' ? ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', 'ffmpeg'] : ['ffmpeg'];
  for (const bin of candidates) {
    try {
      execFileSync(bin, ['-version'], {
        encoding: 'utf8',
        timeout: 2_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return bin;
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

/**
 * Decodes standard PCM16 RIFF/WAV bytes directly in pure JS to 16kHz mono PCM16
 * (zero external binaries required for WAV pass-through and tests).
 */
export function decodeWavToPcm16Mono16k(wav: Uint8Array): { pcm16: Uint8Array; durationSeconds: number } | null {
  if (wav.byteLength < 44) return null;
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const riff = String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3));
  const wave = String.fromCharCode(view.getUint8(8), view.getUint8(9), view.getUint8(10), view.getUint8(11));
  if (riff !== 'RIFF' || wave !== 'WAVE') return null;

  let audioFormat = 0;
  let numChannels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataStart = -1;
  let dataLen = 0;

  let offset = 12;
  while (offset + 8 <= wav.byteLength) {
    const chunkId = String.fromCharCode(
      view.getUint8(offset),
      view.getUint8(offset + 1),
      view.getUint8(offset + 2),
      view.getUint8(offset + 3),
    );
    const chunkSize = view.getUint32(offset + 4, true);
    const bodyStart = offset + 8;
    if (chunkId === 'fmt ' && bodyStart + 16 <= wav.byteLength) {
      audioFormat = view.getUint16(bodyStart, true);
      numChannels = view.getUint16(bodyStart + 2, true);
      sampleRate = view.getUint32(bodyStart + 4, true);
      bitsPerSample = view.getUint16(bodyStart + 14, true);
    } else if (chunkId === 'data') {
      dataStart = bodyStart;
      dataLen = Math.min(chunkSize, wav.byteLength - bodyStart);
      break;
    }
    offset = bodyStart + chunkSize + (chunkSize % 2);
  }

  if (
    audioFormat !== 1 ||
    bitsPerSample !== 16 ||
    numChannels < 1 ||
    numChannels > 8 ||
    sampleRate < 8000 ||
    dataStart < 0
  ) {
    return null;
  }

  const bytesPerFrame = numChannels * 2;
  const totalFrames = Math.floor(dataLen / bytesPerFrame);
  if (totalFrames <= 0) return null;

  const durationSeconds = totalFrames / sampleRate;
  if (durationSeconds > MAX_PROJECT_AUDIO_SECONDS) {
    throw new HostError('AUDIO_TOO_LONG', { durationSeconds, maxSeconds: MAX_PROJECT_AUDIO_SECONDS });
  }

  // Fast pass-through when already 16kHz mono PCM16.
  if (numChannels === 1 && sampleRate === TARGET_SAMPLE_RATE) {
    const aligned = totalFrames * 2;
    return {
      pcm16: wav.subarray(dataStart, dataStart + aligned),
      durationSeconds,
    };
  }

  // Downmix to mono float then linearly resample to 16kHz PCM16.
  const mono = new Float32Array(totalFrames);
  for (let frame = 0; frame < totalFrames; frame++) {
    let sum = 0;
    const base = dataStart + frame * bytesPerFrame;
    for (let ch = 0; ch < numChannels; ch++) {
      sum += view.getInt16(base + ch * 2, true);
    }
    mono[frame] = sum / numChannels;
  }

  const outFrames = Math.max(1, Math.round((totalFrames * TARGET_SAMPLE_RATE) / sampleRate));
  const outSamples = new Int16Array(outFrames);
  const ratio = totalFrames / outFrames;
  for (let i = 0; i < outFrames; i++) {
    const srcPos = i * ratio;
    const lo = Math.min(totalFrames - 1, Math.floor(srcPos));
    const hi = Math.min(totalFrames - 1, lo + 1);
    const frac = srcPos - lo;
    const sample = mono[lo]! * (1 - frac) + mono[hi]! * frac;
    outSamples[i] = Math.max(-32768, Math.min(32767, Math.round(sample)));
  }

  return {
    pcm16: new Uint8Array(outSamples.buffer, outSamples.byteOffset, outSamples.byteLength),
    durationSeconds: outFrames / TARGET_SAMPLE_RATE,
  };
}

/**
 * Decodes audio (`.wav`, `.mp3`, `.m4a`, `.ogg`, `.opus`, `.flac`, `.aac`, `.webm`) and
 * video audio tracks (`.mp4`, `.mov`, `.m4v`) into `16kHz mono PCM16`.
 * Resolution order:
 *   1. Pure-JS RIFF/WAV fast path;
 *   2. `ffmpeg` (all formats + video track extraction);
 *   3. macOS `/usr/bin/afconvert` zero-`ffmpeg` fallback for CoreAudio-supported containers.
 */
export async function decodeAudioToPcm16Mono16k(
  filePath: string,
  options: {
    ffmpegBin?: string | null;
    afconvertBin?: string | null;
    afinfoBin?: string | null;
    platform?: NodeJS.Platform;
    execFileFn?: typeof execFile;
  } = {},
): Promise<{ pcm16: Uint8Array; durationSeconds: number }> {
  // Resolve to an absolute path up front so relative paths starting with `-` can never
  // be interpreted as CLI options by `ffmpeg`, `afinfo`, or `afconvert`.
  const absInputPath = resolve(filePath);
  const ext = extname(absInputPath).toLowerCase();
  if (!isProjectTranscribableExt(ext)) {
    throw new HostError('UNSUPPORTED_AUDIO_FORMAT', { ext });
  }

  const st = statSync(absInputPath);
  if (!st.isFile() || st.size === 0) {
    throw new HostError('FILE_NOT_FOUND');
  }
  if (st.size > MAX_PROJECT_AUDIO_BYTES) {
    throw new HostError('FILE_TOO_LARGE', { bytes: st.size, maxBytes: MAX_PROJECT_AUDIO_BYTES });
  }

  if (ext === '.wav') {
    const raw = readFileSync(absInputPath);
    const decoded = decodeWavToPcm16Mono16k(raw);
    if (decoded) return decoded;
  }

  const execFn = options.execFileFn ?? execFile;
  const ffmpegBin = options.ffmpegBin !== undefined ? options.ffmpegBin : probeAudioFfmpegBinary();
  if (ffmpegBin) {
    const workDir = mkdtempSync(join(tmpdir(), 'tidehand-audio-pcm-'));
    const outPath = join(workDir, 'mono16k.pcm');
    try {
      await new Promise<void>((res, reject) => {
        execFn(
          ffmpegBin,
          [
            '-y',
            '-v',
            'error',
            '-i',
            absInputPath,
            '-vn',
            '-t',
            String(MAX_PROJECT_AUDIO_SECONDS),
            '-ac',
            '1',
            '-ar',
            String(TARGET_SAMPLE_RATE),
            '-f',
            's16le',
            '-acodec',
            'pcm_s16le',
            outPath,
          ],
          { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 },
          (err, _stdout, stderr) => {
            if (err) {
              reject(
                new HostError('AUDIO_DECODE_FAILED', {
                  ext,
                  detail: String(stderr || err.message || '').slice(-240),
                }),
              );
              return;
            }
            res();
          },
        );
      });
      const outStat = statSync(outPath);
      if (outStat.size > MAX_PCM16_BYTES + 1024 * 1024) {
        throw new HostError('AUDIO_TOO_LONG', {
          bytes: outStat.size,
          maxBytes: MAX_PCM16_BYTES,
          maxSeconds: MAX_PROJECT_AUDIO_SECONDS,
        });
      }
      const pcmBuf = readFileSync(outPath);
      if (pcmBuf.byteLength === 0) {
        throw new HostError('AUDIO_DECODE_FAILED', { ext, detail: 'Empty decoded audio stream.' });
      }
      const clamped = pcmBuf.byteLength > MAX_PCM16_BYTES ? pcmBuf.subarray(0, MAX_PCM16_BYTES) : pcmBuf;
      const alignedLen = clamped.byteLength - (clamped.byteLength % 2);
      const pcm16 = new Uint8Array(clamped.buffer, clamped.byteOffset, alignedLen);
      return {
        pcm16,
        durationSeconds: alignedLen / 2 / TARGET_SAMPLE_RATE,
      };
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  }

  const platform = options.platform ?? process.platform;
  const afconvertBin = options.afconvertBin !== undefined ? options.afconvertBin : probeMacOsAfconvertBinary(platform);
  if (platform === 'darwin' && afconvertBin && MACOS_AFCONVERT_EXTS.has(ext)) {
    // Guard against compressed audio bombs (e.g. tiny silent M4A decoding to multi-GB WAV):
    // probe duration with macOS `/usr/bin/afinfo` before decompressing.
    const afinfoBin = options.afinfoBin !== undefined ? options.afinfoBin : probeMacOsAfinfoBinary(platform);
    if (afinfoBin) {
      const probedDuration = await new Promise<number | null>((res) => {
        execFn(afinfoBin, [absInputPath], { timeout: 10_000, maxBuffer: 1024 * 1024 }, (err, stdout) => {
          if (err || !stdout) {
            res(null);
            return;
          }
          const match = /estimated duration:\s*([0-9]+(?:\.[0-9]+)?)\s*sec/i.exec(String(stdout));
          const sec = match?.[1] ? Number(match[1]) : Number.NaN;
          res(Number.isFinite(sec) && sec >= 0 ? sec : null);
        });
      });
      if (probedDuration !== null && probedDuration > MAX_PROJECT_AUDIO_SECONDS) {
        throw new HostError('AUDIO_TOO_LONG', {
          durationSeconds: probedDuration,
          maxSeconds: MAX_PROJECT_AUDIO_SECONDS,
        });
      }
    }

    const workDir = mkdtempSync(join(tmpdir(), 'tidehand-afconvert-'));
    const tmpWav = join(workDir, 'mono16k.wav');
    try {
      await new Promise<void>((res, reject) => {
        execFn(
          afconvertBin,
          ['-f', 'WAVE', '-d', `LEI16@${TARGET_SAMPLE_RATE}`, '-c', '1', absInputPath, tmpWav],
          { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 },
          (err, _stdout, stderr) => {
            if (err) {
              reject(
                new HostError('AUDIO_DECODE_FAILED', {
                  ext,
                  detail: String(stderr || err.message || '').slice(-240),
                }),
              );
              return;
            }
            res();
          },
        );
      });
      try {
        chmodSync(tmpWav, 0o600);
      } catch {
        // Best-effort permission tightening before immediate read & cleanup.
      }
      // Enforce decoded file-size cap BEFORE reading into Node heap to prevent OOM DoS.
      const outStat = statSync(tmpWav);
      if (outStat.size > MAX_PCM16_BYTES + 1024 * 1024) {
        throw new HostError('AUDIO_TOO_LONG', {
          bytes: outStat.size,
          maxBytes: MAX_PCM16_BYTES,
          maxSeconds: MAX_PROJECT_AUDIO_SECONDS,
        });
      }
      const wavBuf = readFileSync(tmpWav);
      const decoded = decodeWavToPcm16Mono16k(wavBuf);
      if (!decoded || decoded.pcm16.byteLength === 0) {
        throw new HostError('AUDIO_DECODE_FAILED', { ext, detail: 'Empty decoded WAV stream from afconvert.' });
      }
      return decoded;
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  }

  throw new HostError('AUDIO_DECODER_UNAVAILABLE', {
    ext,
    reason: 'Install ffmpeg to transcribe compressed audio formats (16-bit PCM WAV works without ffmpeg).',
  });
}

type StoredDictationConfig = Item & Omit<DictationConfig, 'hasCustomApiKey'>;

function isOpenAiCompatibleConnection(conn: Connection): boolean {
  if (!conn.enabled || conn.removed || conn.disconnected) return false;
  if (!conn.baseUrl || !/^https?:\/\//i.test(conn.baseUrl)) return false;
  return (
    conn.protocol === 'openai-chat' ||
    conn.protocol === 'openai-responses' ||
    conn.presetId === 'openai' ||
    conn.presetId === 'groq' ||
    conn.presetId === 'openrouter' ||
    conn.kind === 'pi'
  );
}

const ALLOWED_AUDIO_LANGS: ReadonlySet<DictationLanguage> = new Set(['auto', 'zh', 'en']);

function normalizeAudioLanguage(raw: unknown, fallback: DictationLanguage): DictationLanguage {
  if (typeof raw === 'string' && ALLOWED_AUDIO_LANGS.has(raw as DictationLanguage)) {
    return raw as DictationLanguage;
  }
  return fallback;
}

function readDictationConfig(store: Store): Omit<DictationConfig, 'hasCustomApiKey'> {
  const row = store.get<StoredDictationConfig>(DICTATION_CONFIG_TABLE, DICTATION_CONFIG_ID);
  if (!row) {
    const { hasCustomApiKey: _omit, ...defaults } = DEFAULT_DICTATION_CONFIG;
    return defaults;
  }
  return {
    enabled: typeof row.enabled === 'boolean' ? row.enabled : DEFAULT_DICTATION_CONFIG.enabled,
    mode: row.mode === 'local' ? 'local' : 'cloud',
    cloudSource: row.cloudSource === 'custom' ? 'custom' : 'reuse_provider',
    ...(typeof row.cloudConnectionId === 'string' && row.cloudConnectionId
      ? { cloudConnectionId: row.cloudConnectionId }
      : {}),
    ...(typeof row.cloudBaseUrl === 'string' && row.cloudBaseUrl ? { cloudBaseUrl: row.cloudBaseUrl } : {}),
    cloudModel:
      typeof row.cloudModel === 'string' && row.cloudModel.trim()
        ? row.cloudModel.trim()
        : DEFAULT_DICTATION_CONFIG.cloudModel,
    localModelId:
      row.localModelId === 'parakeet-tdt-0.6b-v3' || row.localModelId === 'whisper-turbo-int8'
        ? row.localModelId
        : 'sensevoice-small-int8',
    language: normalizeAudioLanguage(row.language, 'auto'),
    polishEnabled: Boolean(row.polishEnabled),
    ...(Array.isArray(row.hotwords) ? { hotwords: row.hotwords } : {}),
  };
}

export function formatAudioTranscriptNotesMarkdown(params: {
  fileName: string;
  relPath: string;
  engine: DictationMode;
  model: string;
  durationSeconds: number;
  segments: readonly TimestampedTranscriptSegment[];
  transcribedAtIso: string;
}): string {
  const lines: string[] = [
    '---',
    `title: "${params.fileName.replace(/"/g, '\\"')} Transcript"`,
    `source: "${params.relPath.replace(/"/g, '\\"')}"`,
    'kind: audio-transcript',
    `engine: ${params.engine}`,
    `model: "${params.model.replace(/"/g, '\\"')}"`,
    `durationSeconds: ${Math.round(params.durationSeconds)}`,
    `transcribedAt: ${params.transcribedAtIso}`,
    '---',
    '',
    `# ${params.fileName} — Transcript`,
    '',
  ];

  const nonEmpty = params.segments.filter((s) => s.text.trim().length > 0);
  if (nonEmpty.length === 0) {
    lines.push('_No speech detected._', '');
  } else {
    for (const seg of nonEmpty) {
      lines.push(`- ${formatAudioTimestamp(seg.startSeconds)} ${seg.text.trim()}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

export interface TranscribeProjectAudioResult {
  relPath: string;
  companionNotesRelPath: string;
  sha256: string;
  engine: DictationMode;
  model: string;
  durationSeconds: number;
  segmentCount: number;
  content: string;
}

export interface TranscribeProjectAudioOptions {
  store: Store;
  secrets?: Secrets;
  dataRoot?: string;
  project: ProjectRecord;
  relPath: string;
  mode?: 'auto' | DictationMode;
  language?: DictationLanguage;
  excludedSubdirs?: readonly string[];
  now?: () => number;
  ffmpegBin?: string | null;
  /** Test / custom hook overrides reusing dictation contracts cleanly. */
  localRunner?: LocalRunner;
  cloudTranscriber?: typeof transcribeCloudOpenAi;
  cloudSegmentedTranscriber?: typeof transcribeCloudOpenAiSegments;
  onProgress?: (progress: { completedSegments: number; totalSegments: number; percent: number }) => void;
}

/**
 * Dual-track long-audio transcription for Project audio assets:
 * - Decodes `.mp3/.m4a/.wav/.ogg/.flac` (max 200 MiB / 180 min) to 16kHz mono PCM16.
 * - Reuses TideHand's `dictation/` dual-track engine:
 *   - Local track: `planDecodeSegments` (<= 28s RMS-quiet chunks) + `sherpa-onnx` local worker.
 *   - Cloud track: <= 10 min RMS-aligned WAV chunks via `transcribeCloudOpenAi`.
 * - Writes `[mm:ss]` timestamped Markdown transcript into companion `<audio>.notes.md`
 *   (allowed even when the source audio lives inside `immutableDirs`).
 */
export async function transcribeProjectAudio(
  options: TranscribeProjectAudioOptions,
): Promise<TranscribeProjectAudioResult> {
  const { store, secrets, project, excludedSubdirs } = options;
  if (
    excludedSubdirs &&
    excludedSubdirs.length > 0 &&
    isPathInExcludedSubdir(project.rootPath, options.relPath, excludedSubdirs)
  ) {
    throw new HostError('FILE_NOT_FOUND', { relPath: normalizeProjectRelPath(options.relPath) });
  }
  const { realRoot, relPath, absPath } = resolveSafeProjectPath(project.rootPath, options.relPath, { mustExist: true });
  if (isPathInExcludedSubdir(realRoot, absPath, excludedSubdirs)) {
    throw new HostError('FILE_NOT_FOUND', { relPath });
  }

  const { pcm16, durationSeconds } = await decodeAudioToPcm16Mono16k(absPath, {
    ffmpegBin: options.ffmpegBin,
  });

  const cfg = readDictationConfig(store);
  const language: DictationLanguage = normalizeAudioLanguage(options.language, cfg.language);

  const assets = options.dataRoot ? createLocalDictationAssets(options.dataRoot) : undefined;
  const localPaths = assets?.resolvePaths(cfg.localModelId);

  let mode: DictationMode;
  if (options.mode === 'local' || options.mode === 'cloud') {
    mode = options.mode;
  } else {
    mode = cfg.mode;
    if (mode === 'local' && !localPaths && !options.localRunner) {
      mode = 'cloud';
    }
  }

  const segments: TimestampedTranscriptSegment[] = [];
  let usedModel = '';

  if (mode === 'local') {
    const resolvedPaths =
      localPaths ??
      (options.localRunner
        ? {
            runtimeBin: 'mock-sherpa',
            runtimeLibDir: '',
            modelDir: 'mock-dir',
            tokensPath: 'mock-tokens.txt',
            modelPath: 'mock-model.onnx',
          }
        : undefined);
    if (!resolvedPaths) {
      throw new HostError('DICTATION_LOCAL_NOT_INSTALLED', { modelId: cfg.localModelId });
    }
    const modelId: DictationLocalModelId = cfg.localModelId;
    usedModel = modelId;
    const worker = createLocalDictationWorker({ runner: options.localRunner, idleMs: 5_000 });
    const slices = planDecodeSegments(pcm16, TARGET_SAMPLE_RATE, MAX_LOCAL_ASR_SEGMENT_SECONDS);
    try {
      for (let i = 0; i < slices.length; i++) {
        const slice = slices[i]!;
        const sliceStartSec = slice.startSample / TARGET_SAMPLE_RATE;
        const sliceEndSec = slice.endSample / TARGET_SAMPLE_RATE;
        const out = await worker.transcribe({
          wavBytes: encodePcm16ToWav(slice.pcm16, TARGET_SAMPLE_RATE),
          paths: resolvedPaths,
          modelId,
          language,
        });
        if (
          out.tokenTexts &&
          out.timestamps &&
          out.tokenTexts.length > 0 &&
          out.tokenTexts.length === out.timestamps.length
        ) {
          const sentenceSegs = splitSherpaTokensIntoSentences(
            out.tokenTexts,
            out.timestamps,
            sliceStartSec,
            sliceEndSec - sliceStartSec,
          );
          segments.push(...sentenceSegs);
        } else {
          const cleaned = joinDecodedPieces([out.text]);
          if (cleaned) {
            segments.push(...splitPlainTranscriptIntoInterpolatedSentences(cleaned, sliceStartSec, sliceEndSec));
          }
        }
        options.onProgress?.({
          completedSegments: i + 1,
          totalSegments: slices.length,
          percent: Math.round(((i + 1) / Math.max(1, slices.length)) * 100),
        });
      }
    } finally {
      worker.unload();
    }
  } else {
    let baseUrl = '';
    let apiKey: string | undefined;
    if (cfg.cloudSource === 'custom') {
      baseUrl = cfg.cloudBaseUrl?.trim() ?? '';
      if (secrets) {
        apiKey = await secrets.get(CUSTOM_API_KEY_SECRET_ID).catch(() => undefined);
      }
    } else {
      const reusable = store.list<Connection>(STORE_TABLES.connections).filter(isOpenAiCompatibleConnection);
      const connId = cfg.cloudConnectionId ?? reusable[0]?.id;
      const conn = connId ? store.get<Connection>(STORE_TABLES.connections, connId) : undefined;
      if (conn && isOpenAiCompatibleConnection(conn)) {
        baseUrl = conn.baseUrl!;
        if (secrets) {
          const creds = await credentialsFor(secrets, conn).catch(() => ({ apiKey: undefined }));
          apiKey = creds.apiKey;
        }
      }
    }
    if (!baseUrl && !options.cloudTranscriber && !options.cloudSegmentedTranscriber) {
      throw new HostError('DICTATION_CLOUD_NOT_CONFIGURED');
    }
    usedModel = cfg.cloudModel;
    const effectiveBaseUrl = baseUrl || 'https://api.openai.com/v1';

    if (options.cloudTranscriber && !options.cloudSegmentedTranscriber) {
      const slices = planDecodeSegments(pcm16, TARGET_SAMPLE_RATE, CLOUD_CHUNK_MAX_SECONDS);
      for (let i = 0; i < slices.length; i++) {
        const slice = slices[i]!;
        const sliceStartSec = slice.startSample / TARGET_SAMPLE_RATE;
        const sliceEndSec = slice.endSample / TARGET_SAMPLE_RATE;
        const wavBytes = encodePcm16ToWav(slice.pcm16, TARGET_SAMPLE_RATE);
        const out = await options.cloudTranscriber({
          wavBytes,
          baseUrl: effectiveBaseUrl,
          apiKey,
          model: usedModel,
          language,
          hotwords: cfg.hotwords,
        });
        const cleaned = out.text.trim();
        if (cleaned) {
          segments.push(...splitPlainTranscriptIntoInterpolatedSentences(cleaned, sliceStartSec, sliceEndSec));
        }
        options.onProgress?.({
          completedSegments: i + 1,
          totalSegments: slices.length,
          percent: Math.round(((i + 1) / Math.max(1, slices.length)) * 100),
        });
      }
    } else {
      const segmentedFn = options.cloudSegmentedTranscriber ?? transcribeCloudOpenAiSegments;
      let verboseJsonSupported = !modelKnownNoVerboseJson(usedModel);
      const initialMaxSec = verboseJsonSupported ? CLOUD_CHUNK_MAX_SECONDS : CLOUD_FALLBACK_CHUNK_MAX_SECONDS;
      let slices = planDecodeSegments(pcm16, TARGET_SAMPLE_RATE, initialMaxSec);
      for (let i = 0; i < slices.length; i++) {
        const slice = slices[i]!;
        const sliceStartSec = slice.startSample / TARGET_SAMPLE_RATE;
        const sliceEndSec = slice.endSample / TARGET_SAMPLE_RATE;
        const sliceDurationSec = Math.max(0, sliceEndSec - sliceStartSec);
        const wavBytes = encodePcm16ToWav(slice.pcm16, TARGET_SAMPLE_RATE);
        const out = await segmentedFn({
          wavBytes,
          baseUrl: effectiveBaseUrl,
          apiKey,
          model: usedModel,
          language,
          hotwords: cfg.hotwords,
          ...(verboseJsonSupported ? {} : { skipVerboseJson: true }),
        });
        if (verboseJsonSupported && out.usedVerboseJson === false) {
          verboseJsonSupported = false;
          const remainingByteOffset = slice.endSample * 2;
          if (remainingByteOffset < pcm16.byteLength) {
            const remainingSlices = planDecodeSegments(
              pcm16.subarray(remainingByteOffset),
              TARGET_SAMPLE_RATE,
              CLOUD_FALLBACK_CHUNK_MAX_SECONDS,
            ).map((rem) => ({
              startSample: rem.startSample + slice.endSample,
              endSample: rem.endSample + slice.endSample,
              pcm16: rem.pcm16,
            }));
            slices = [...slices.slice(0, i + 1), ...remainingSlices];
          }
        }
        if (out.segments && out.segments.length > 0) {
          let lastSegEnd = 0;
          for (const seg of out.segments) {
            const trimmed = seg.text.trim();
            if (!trimmed) continue;
            const rawStart = Number.isFinite(seg.startSeconds) ? seg.startSeconds : lastSegEnd;
            const clampedStart = Math.max(0, Math.min(sliceDurationSec, rawStart));
            const rawEnd = Number.isFinite(seg.endSeconds) ? seg.endSeconds : clampedStart;
            const clampedEnd = Math.max(clampedStart, Math.min(sliceDurationSec, rawEnd));
            lastSegEnd = clampedEnd;
            segments.push({
              startSeconds: sliceStartSec + clampedStart,
              endSeconds: sliceStartSec + clampedEnd,
              text: trimmed,
            });
          }
        } else {
          const cleaned = out.text.trim();
          if (cleaned) {
            segments.push(...splitPlainTranscriptIntoInterpolatedSentences(cleaned, sliceStartSec, sliceEndSec));
          }
        }
        options.onProgress?.({
          completedSegments: i + 1,
          totalSegments: slices.length,
          percent: Math.round(((i + 1) / Math.max(1, slices.length)) * 100),
        });
      }
    }
  }

  const companionRelPath = companionNotesRelPathFor(relPath);
  const resolvedCompanion = resolveSafeProjectPath(project.rootPath, companionRelPath);
  if (isPathInExcludedSubdir(resolvedCompanion.realRoot, resolvedCompanion.absPath, excludedSubdirs)) {
    throw new HostError('FILE_NOT_FOUND', { relPath: companionRelPath });
  }

  const nowMs = (options.now ?? Date.now)();
  const content = formatAudioTranscriptNotesMarkdown({
    fileName: basename(relPath),
    relPath,
    engine: mode,
    model: usedModel,
    durationSeconds,
    segments,
    transcribedAtIso: new Date(nowMs).toISOString(),
  });

  const written = writeFileAtomicChecked(resolvedCompanion.absPath, content);
  return {
    relPath,
    companionNotesRelPath: resolvedCompanion.relPath,
    sha256: written.sha256,
    engine: mode,
    model: usedModel,
    durationSeconds,
    segmentCount: segments.length,
    content,
  };
}
