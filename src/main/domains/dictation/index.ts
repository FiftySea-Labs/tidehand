import {
  HostError,
  type Data,
  type Execution,
  type Handlers,
  type Item,
  type ModelSelection,
  type Models,
  type Store,
} from '../../../shared/host';
import {
  DEFAULT_DICTATION_CONFIG,
  DICTATION_LOCAL_MODELS,
  encodePcm16ToWav,
  MAX_DICTATION_PCM_BYTES,
  measurePcm16AudioStats,
  MIN_FAILED_AUDIO_DURATION_MS,
  type DictationConfig,
  type DictationFailedAudioMeta,
  type DictationFailedAudioWavResult,
  type DictationLanguage,
  type DictationLocalModelId,
  type DictationMode,
  type DictationReusableConnection,
  type DictationStateSnapshot,
  type DictationTranscribeResult,
  type MicPermissionStatus,
} from '../../../shared/dictation';
import type { Connection, Secrets } from '../../models/types';
import type { RuntimeFetch } from '../../models/runtimes/download';
import { credentialsFor } from '../../models/settings';
import { id, optionalText } from '../common';
import { transcribeCloudOpenAi } from './cloud';
import { createLocalDictationAssets, type FetchDictationBytes, type LocalDictationAssetsOptions } from './local-assets';
import { joinDecodedPieces, planDecodeSegments } from './local-segments';
import { detectWhisperRepeatLoop } from './whisper-repeat-filter';
import { createLocalDictationWorker, type LocalRunner } from './local-worker';
import { STORE_TABLES } from '../../../shared/store-tables';

const CONFIG_TABLE = 'dictation_settings';
const CONFIG_ID = 'default';
const CUSTOM_API_KEY_SECRET_ID = 'dictation:cloudApiKey';
const FAILED_AUDIO_TTL_MS = 10 * 60_000;
const DICTATION_DRIFT_GRACE_BYTES = 160_000; // 5s @ 16kHz 16-bit mono timer drift tolerance
const NON_RETAINABLE_ERROR_CODES = new Set([
  'DICTATION_ABORTED',
  'DICTATION_MIC_DENIED',
  'DICTATION_MIC_UNAVAILABLE',
  'DICTATION_AUDIO_REQUIRED',
  'DICTATION_AUDIO_INVALID',
  'DICTATION_AUDIO_TOO_LARGE',
]);

/**
 * Extracts raw 16-bit PCM bytes and sample rate from a standard RIFF WAV buffer so failed-audio
 * retention always stores a single raw PCM16 copy without duplicating WAV header overhead.
 */
function extractPcm16FromWav(wav: Uint8Array): { pcm16: Uint8Array; sampleRate: number } | undefined {
  if (wav.byteLength < 44) return undefined;
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const riff = String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3));
  const wave = String.fromCharCode(view.getUint8(8), view.getUint8(9), view.getUint8(10), view.getUint8(11));
  if (riff !== 'RIFF' || wave !== 'WAVE') return undefined;
  const sampleRate = view.getUint32(24, true);
  // Scan chunks to find `data` cleanly even if extra metadata chunks are present.
  let offset = 12;
  while (offset + 8 <= wav.byteLength) {
    const idStr = String.fromCharCode(
      view.getUint8(offset),
      view.getUint8(offset + 1),
      view.getUint8(offset + 2),
      view.getUint8(offset + 3),
    );
    const chunkSize = view.getUint32(offset + 4, true);
    const dataStart = offset + 8;
    if (idStr === 'data') {
      const dataEnd = Math.min(wav.byteLength, dataStart + chunkSize);
      return {
        pcm16: wav.subarray(dataStart, dataEnd),
        sampleRate: sampleRate >= 8000 && sampleRate <= 48000 ? sampleRate : 16_000,
      };
    }
    offset = dataStart + chunkSize + (chunkSize % 2);
  }
  return undefined;
}

type StoredDictationConfig = Item & Omit<DictationConfig, 'hasCustomApiKey'>;

function isValidMode(value: unknown): value is DictationMode {
  return value === 'cloud' || value === 'local';
}

function isValidLocalModel(value: unknown): value is DictationLocalModelId {
  return value === 'sensevoice-small-int8' || value === 'parakeet-tdt-0.6b-v3' || value === 'whisper-turbo-int8';
}

function isValidLanguage(value: unknown): value is DictationLanguage {
  return value === 'auto' || value === 'zh' || value === 'en';
}

function normalizeHotwords(raw: unknown): string[] {
  const list = Array.isArray(raw)
    ? raw.filter((v): v is string => typeof v === 'string')
    : typeof raw === 'string'
      ? raw.split(/[\n,，;；]+/)
      : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    const cleaned = item.trim().slice(0, 64);
    if (!cleaned || seen.has(cleaned.toLowerCase())) continue;
    seen.add(cleaned.toLowerCase());
    out.push(cleaned);
    if (out.length >= 64) break;
  }
  return out;
}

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

/**
 * Dual-track zero-bundle-bloat voice dictation domain:
 * 1. Cloud track: OpenAI-compatible `/v1/audio/transcriptions` (reusing F04 provider credentials or custom endpoint/key).
 * 2. Local offline track: On-demand `sherpa-onnx` + `SenseVoiceSmall-int8` downloaded into userData (0 MB DMG bloat)
 *    with process isolation and 60s idle auto-unload.
 */
export function createDictation(
  store: Store,
  secrets: Secrets,
  models: Models,
  options: {
    root: string;
    probeMicPermission?: () => MicPermissionStatus;
    requestMicPermission?: () => Promise<MicPermissionStatus>;
    fetchAsset?: FetchDictationBytes;
    fetchRuntime?: RuntimeFetch;
    assetOptions?: LocalDictationAssetsOptions;
    localRunner?: LocalRunner;
    idleMs?: number;
    failedAudioTtlMs?: number;
    onChange?: () => void;
  },
) {
  const failedAudioTtlMs = options.failedAudioTtlMs ?? FAILED_AUDIO_TTL_MS;
  const assets = createLocalDictationAssets(options.root, {
    ...options.assetOptions,
    ...(options.fetchAsset ? { fetchBytes: options.fetchAsset } : {}),
    ...(options.fetchRuntime ? { fetchRuntime: options.fetchRuntime } : {}),
  });
  const worker = createLocalDictationWorker({
    idleMs: options.idleMs,
    runner: options.localRunner,
    onStateChange: options.onChange,
  });

  // Single-source in-memory-only PCM16 buffer for replay & cross-engine retry (never written to disk).
  // WAV headers are synthesized on demand so peak retention stays <= 9.6 MB.
  let lastFailedAudio:
    | {
        pcm16: Uint8Array;
        sampleRate: number;
        durationMs: number;
        mode: DictationMode;
        language: DictationLanguage;
        failedAt: number;
        expiresAt: number;
      }
    | undefined;
  let failedAudioTimer: ReturnType<typeof setTimeout> | undefined;

  function clearLastFailedAudio() {
    if (failedAudioTimer !== undefined) {
      clearTimeout(failedAudioTimer);
      failedAudioTimer = undefined;
    }
    lastFailedAudio = undefined;
  }

  function storeLastFailedAudio(entry: {
    pcm16: Uint8Array;
    sampleRate: number;
    mode: DictationMode;
    language: DictationLanguage;
  }) {
    clearLastFailedAudio();
    const stats = measurePcm16AudioStats(entry.pcm16, entry.sampleRate);
    if (!stats.hasSound || stats.durationMs < MIN_FAILED_AUDIO_DURATION_MS) {
      return;
    }
    const failedAt = Date.now();
    const expiresAt = failedAt + failedAudioTtlMs;
    lastFailedAudio = {
      pcm16: new Uint8Array(entry.pcm16),
      sampleRate: entry.sampleRate,
      durationMs: stats.durationMs,
      mode: entry.mode,
      language: entry.language,
      failedAt,
      expiresAt,
    };
    failedAudioTimer = setTimeout(() => {
      failedAudioTimer = undefined;
      lastFailedAudio = undefined;
      options.onChange?.();
    }, failedAudioTtlMs);
    failedAudioTimer.unref?.();
  }

  function readValidLastFailed(now = Date.now()) {
    if (!lastFailedAudio) return undefined;
    if (now >= lastFailedAudio.expiresAt) {
      clearLastFailedAudio();
      return undefined;
    }
    return lastFailedAudio;
  }

  function hasConfiguredCloudEndpoint(cfg: Omit<DictationConfig, 'hasCustomApiKey'>): boolean {
    if (cfg.cloudSource === 'custom') {
      return Boolean(cfg.cloudBaseUrl?.trim());
    }
    const reusable = listReusableConnections();
    const connId = cfg.cloudConnectionId ?? reusable[0]?.id;
    return Boolean(connId && reusable.some((c) => c.id === connId));
  }

  function getLastFailedMeta(): DictationFailedAudioMeta | null {
    const cached = readValidLastFailed();
    if (!cached) return null;
    const cfg = readStoredConfig();
    return {
      available: true,
      durationMs: cached.durationMs,
      sampleRate: cached.sampleRate,
      mode: cached.mode,
      language: cached.language,
      failedAt: cached.failedAt,
      expiresAt: cached.expiresAt,
      canRetryWithLocal: Boolean(assets.resolvePaths(cfg.localModelId)),
      canRetryWithCloud: hasConfiguredCloudEndpoint(cfg),
    };
  }

  function getLastFailedAudioWav(): DictationFailedAudioWavResult {
    const cached = readValidLastFailed();
    if (!cached) throw new HostError('DICTATION_NO_FAILED_AUDIO');
    const wav = encodePcm16ToWav(cached.pcm16, cached.sampleRate);
    return {
      wavBase64: Buffer.from(wav).toString('base64'),
      durationMs: cached.durationMs,
      sampleRate: cached.sampleRate,
    };
  }

  function readStoredConfig(): Omit<DictationConfig, 'hasCustomApiKey'> {
    const row = store.get<StoredDictationConfig>(CONFIG_TABLE, CONFIG_ID);
    if (!row) {
      const { hasCustomApiKey: _unused, ...defaults } = DEFAULT_DICTATION_CONFIG;
      return defaults;
    }
    return {
      enabled: typeof row.enabled === 'boolean' ? row.enabled : DEFAULT_DICTATION_CONFIG.enabled,
      mode: isValidMode(row.mode) ? row.mode : 'cloud',
      cloudSource: row.cloudSource === 'custom' ? 'custom' : 'reuse_provider',
      ...(typeof row.cloudConnectionId === 'string' && row.cloudConnectionId
        ? { cloudConnectionId: row.cloudConnectionId }
        : {}),
      ...(typeof row.cloudBaseUrl === 'string' && row.cloudBaseUrl ? { cloudBaseUrl: row.cloudBaseUrl } : {}),
      cloudModel:
        typeof row.cloudModel === 'string' && row.cloudModel.trim()
          ? row.cloudModel.trim()
          : DEFAULT_DICTATION_CONFIG.cloudModel,
      localModelId: isValidLocalModel(row.localModelId) ? row.localModelId : DEFAULT_DICTATION_CONFIG.localModelId,
      language: isValidLanguage(row.language) ? row.language : 'auto',
      polishEnabled: Boolean(row.polishEnabled),
      ...(row.polishSelection ? { polishSelection: row.polishSelection } : {}),
      ...(Array.isArray(row.hotwords) && row.hotwords.length ? { hotwords: normalizeHotwords(row.hotwords) } : {}),
    };
  }

  function listReusableConnections(): DictationReusableConnection[] {
    return store
      .list<Connection>(STORE_TABLES.connections)
      .filter(isOpenAiCompatibleConnection)
      .map((c) => ({
        id: c.id,
        name: c.name,
        baseUrl: c.baseUrl!,
        ...(c.presetId ? { presetId: c.presetId } : {}),
      }));
  }

  async function hasCustomKey(): Promise<boolean> {
    try {
      const val = await secrets.get(CUSTOM_API_KEY_SECRET_ID);
      return Boolean(val?.trim());
    } catch {
      return false;
    }
  }

  async function getState(): Promise<DictationStateSnapshot> {
    const stored = readStoredConfig();
    const reusableConnections = listReusableConnections();
    const hasKey = await hasCustomKey();
    const resolvedConnId =
      stored.cloudConnectionId ?? (stored.cloudSource === 'reuse_provider' ? reusableConnections[0]?.id : undefined);
    return {
      config: {
        ...stored,
        ...(resolvedConnId ? { cloudConnectionId: resolvedConnId } : {}),
        hasCustomApiKey: hasKey,
      },
      micPermission: options.probeMicPermission ? options.probeMicPermission() : 'unsupported',
      runtime: assets.getStatus(worker.isRunning()),
      models: [...DICTATION_LOCAL_MODELS],
      reusableConnections,
    };
  }

  async function saveConfig(input: Data): Promise<DictationStateSnapshot> {
    const current = readStoredConfig();
    const next: StoredDictationConfig = {
      id: CONFIG_ID,
      enabled: Object.hasOwn(input, 'enabled') ? Boolean(input.enabled) : current.enabled,
      mode: Object.hasOwn(input, 'mode') && isValidMode(input.mode) ? input.mode : current.mode,
      cloudSource: Object.hasOwn(input, 'cloudSource')
        ? input.cloudSource === 'custom'
          ? 'custom'
          : 'reuse_provider'
        : current.cloudSource,
      cloudConnectionId: Object.hasOwn(input, 'cloudConnectionId')
        ? optionalText(input.cloudConnectionId, 'cloudConnectionId', 200)
        : current.cloudConnectionId,
      cloudBaseUrl: Object.hasOwn(input, 'cloudBaseUrl')
        ? optionalText(input.cloudBaseUrl, 'cloudBaseUrl', 500)
        : current.cloudBaseUrl,
      cloudModel: Object.hasOwn(input, 'cloudModel')
        ? (optionalText(input.cloudModel, 'cloudModel', 160) ?? DEFAULT_DICTATION_CONFIG.cloudModel)
        : current.cloudModel,
      localModelId:
        Object.hasOwn(input, 'localModelId') && isValidLocalModel(input.localModelId)
          ? input.localModelId
          : current.localModelId,
      language: Object.hasOwn(input, 'language') && isValidLanguage(input.language) ? input.language : current.language,
      polishEnabled: Object.hasOwn(input, 'polishEnabled') ? Boolean(input.polishEnabled) : current.polishEnabled,
      ...(Object.hasOwn(input, 'polishSelection')
        ? input.polishSelection && typeof input.polishSelection === 'object'
          ? { polishSelection: input.polishSelection as ModelSelection }
          : {}
        : current.polishSelection
          ? { polishSelection: current.polishSelection }
          : {}),
      ...(Object.hasOwn(input, 'hotwords')
        ? (() => {
            const cleaned = normalizeHotwords(input.hotwords);
            return cleaned.length > 0 ? { hotwords: cleaned } : {};
          })()
        : current.hotwords?.length
          ? { hotwords: current.hotwords }
          : {}),
    };
    store.put<StoredDictationConfig>(CONFIG_TABLE, next);

    if (Object.hasOwn(input, 'customApiKey')) {
      const key = typeof input.customApiKey === 'string' ? input.customApiKey.trim() : '';
      if (key) await secrets.set(CUSTOM_API_KEY_SECRET_ID, key);
      else await secrets.remove(CUSTOM_API_KEY_SECRET_ID);
    }

    options.onChange?.();
    return getState();
  }

  async function polishTranscript(rawText: string, selection?: ModelSelection): Promise<string> {
    const startedAt = Date.now();
    const runId = `dictation-polish:${id()}`;
    let streamed = '';
    const execution: Execution = {
      run: {
        id: runId,
        request: {
          requestId: runId,
          trigger: 'bot_message',
          executor: { kind: 'bot', id: 'dictation-polish' },
          target: {},
          input: { text: rawText },
        },
        status: 'running',
        lastSeq: 0,
        text: '',
        createdAt: startedAt,
        updatedAt: startedAt,
      },
      prepared: {
        selection,
        messages: [
          {
            role: 'system',
            content:
              'Clean up punctuation, spacing, and obvious speech-to-text typos ONLY. Preserve the original language, tone, and meaning. NEVER answer questions, add commentary, or expand content. Output ONLY the cleaned transcript.',
          },
          { role: 'user', content: rawText },
        ],
        tools: [],
        sessionMode: 'new_ephemeral',
        metadata: { dictationPolish: true },
      },
      signal: new AbortController().signal,
      attempt: () => `attempt:${runId}`,
      delta: (chunk) => {
        streamed += chunk;
      },
      phase: () => {},
      callTool: async () => {
        throw new HostError('DICTATION_POLISH_TOOLS_DISABLED');
      },
      ask: async () => {
        throw new HostError('DICTATION_POLISH_TOOLS_DISABLED');
      },
    };
    const res = await models.execute(execution);
    const cleaned = (res.text ?? streamed).trim();
    return cleaned || rawText;
  }

  async function transcribePcm16(params: {
    pcm16: Uint8Array;
    sampleRate: number;
    mode: DictationMode;
    language: DictationLanguage;
    cfg: Omit<DictationConfig, 'hasCustomApiKey'>;
    startedAt: number;
  }): Promise<DictationTranscribeResult> {
    const { pcm16, sampleRate, mode, language, cfg, startedAt } = params;
    let rawText = '';
    let usedModel = '';

    try {
      if (mode === 'cloud') {
        let baseUrl = '';
        let apiKey: string | undefined;
        if (cfg.cloudSource === 'custom') {
          baseUrl = cfg.cloudBaseUrl?.trim() ?? '';
          apiKey = await secrets.get(CUSTOM_API_KEY_SECRET_ID).catch(() => undefined);
        } else {
          const reusable = listReusableConnections();
          const connId = cfg.cloudConnectionId ?? reusable[0]?.id;
          const conn = connId ? store.get<Connection>(STORE_TABLES.connections, connId) : undefined;
          if (conn && isOpenAiCompatibleConnection(conn)) {
            baseUrl = conn.baseUrl!;
            const creds = await credentialsFor(secrets, conn).catch(() => ({ apiKey: undefined }));
            apiKey = creds.apiKey;
          }
        }
        if (!baseUrl) throw new HostError('DICTATION_CLOUD_NOT_CONFIGURED');
        usedModel = cfg.cloudModel;
        const wavBytes = encodePcm16ToWav(pcm16, sampleRate);
        const out = await transcribeCloudOpenAi({
          wavBytes,
          baseUrl,
          apiKey,
          model: usedModel,
          language,
          hotwords: cfg.hotwords,
        });
        rawText = out.text;
      } else {
        const paths = assets.resolvePaths(cfg.localModelId);
        if (!paths) throw new HostError('DICTATION_LOCAL_NOT_INSTALLED', { modelId: cfg.localModelId });
        usedModel = cfg.localModelId;
        const isWhisper = cfg.localModelId === 'whisper-turbo-int8';
        const slices = planDecodeSegments(pcm16, sampleRate);
        const decodedPieces: string[] = [];
        let filteredLoopCount = 0;
        for (const slice of slices) {
          const out = await worker.transcribe({
            wavBytes: encodePcm16ToWav(slice.pcm16, sampleRate),
            paths,
            modelId: cfg.localModelId,
            language,
          });
          if (isWhisper && out.text.trim()) {
            const sliceDurationSec = slice.pcm16.length / Math.max(1, sampleRate);
            const loopCheck = detectWhisperRepeatLoop({
              text: out.text,
              tokens: out.tokens,
              durationSeconds: sliceDurationSec,
            });
            if (loopCheck.isLoop) {
              filteredLoopCount += 1;
              continue;
            }
          }
          if (out.text.trim()) decodedPieces.push(out.text);
        }
        rawText = slices.length > 1 ? joinDecodedPieces(decodedPieces) : (decodedPieces[0] ?? '');
        if (isWhisper && filteredLoopCount > 0 && !rawText.trim()) {
          throw new HostError('DICTATION_NOT_UNDERSTOOD', {
            modelId: cfg.localModelId,
            reason: 'whisper_repeat_loop',
          });
        }
      }
      clearLastFailedAudio();
    } catch (error) {
      const nonRetainable = error instanceof HostError && NON_RETAINABLE_ERROR_CODES.has(error.code);
      if (!nonRetainable) {
        storeLastFailedAudio({ pcm16, sampleRate, mode, language });
      }
      throw error;
    }

    let finalText = rawText;
    let polished = false;
    if (cfg.polishEnabled && rawText.trim()) {
      try {
        finalText = await polishTranscript(rawText, cfg.polishSelection);
        polished = finalText !== rawText;
      } catch {
        // Fail open to accurate raw transcript if optional polish model fails.
        finalText = rawText;
      }
    }

    return {
      text: finalText,
      ...(polished ? { rawText } : {}),
      engine: mode,
      model: usedModel,
      durationMs: Math.max(1, Date.now() - startedAt),
      ...(polished ? { polished: true } : {}),
    };
  }

  async function transcribe(input: Data): Promise<DictationTranscribeResult> {
    const startedAt = Date.now();
    const cfg = readStoredConfig();
    const mode: DictationMode = isValidMode(input.mode) ? input.mode : cfg.mode;
    const language: DictationLanguage = isValidLanguage(input.language) ? input.language : cfg.language;

    // A fresh dictation attempt clears any previous failed buffer immediately.
    clearLastFailedAudio();

    let rawPcm16: Uint8Array;
    let sampleRate = 16_000;
    if (typeof input.wavBase64 === 'string' && input.wavBase64.trim()) {
      const raw = Buffer.from(input.wavBase64.trim(), 'base64');
      if (raw.byteLength < 44 || raw.byteLength > MAX_DICTATION_PCM_BYTES + 1024) {
        throw new HostError('DICTATION_AUDIO_INVALID');
      }
      const extracted = extractPcm16FromWav(raw);
      if (!extracted) throw new HostError('DICTATION_AUDIO_INVALID');
      rawPcm16 =
        extracted.pcm16.byteLength > MAX_DICTATION_PCM_BYTES
          ? extracted.pcm16.subarray(0, MAX_DICTATION_PCM_BYTES)
          : extracted.pcm16;
      sampleRate = extracted.sampleRate;
    } else if (typeof input.pcm16Base64 === 'string' && input.pcm16Base64.trim()) {
      const decoded = Buffer.from(input.pcm16Base64.trim(), 'base64');
      if (decoded.byteLength === 0 || decoded.byteLength > MAX_DICTATION_PCM_BYTES + DICTATION_DRIFT_GRACE_BYTES) {
        throw new HostError('DICTATION_AUDIO_TOO_LARGE');
      }
      rawPcm16 = decoded.byteLength > MAX_DICTATION_PCM_BYTES ? decoded.subarray(0, MAX_DICTATION_PCM_BYTES) : decoded;
      sampleRate =
        typeof input.sampleRate === 'number' && input.sampleRate >= 8000 && input.sampleRate <= 48000
          ? Math.round(input.sampleRate)
          : 16_000;
    } else {
      throw new HostError('DICTATION_AUDIO_REQUIRED');
    }

    return transcribePcm16({
      pcm16: rawPcm16,
      sampleRate,
      mode,
      language,
      cfg,
      startedAt,
    });
  }

  const handlers: Handlers = {
    'dictation.getState': () => getState(),
    'dictation.saveConfig': (input) => saveConfig(input),
    'dictation.requestMicPermission': async () => {
      const status = options.requestMicPermission
        ? await options.requestMicPermission()
        : options.probeMicPermission
          ? options.probeMicPermission()
          : 'unsupported';
      return { micPermission: status };
    },
    'dictation.installLocal': async (input) => {
      const current = readStoredConfig();
      const modelId = isValidLocalModel(input.modelId) ? input.modelId : current.localModelId;
      const runtime = await assets.installLocalModel(modelId, { onProgress: options.onChange });
      // Auto-select newly downloaded model if the currently configured model is not installed yet.
      if (!runtime.installedModels.includes(current.localModelId)) {
        await saveConfig({ localModelId: modelId });
      }
      return { runtime };
    },
    'dictation.cancelInstall': () => {
      const runtime = assets.cancelInstall();
      options.onChange?.();
      return { runtime };
    },
    'dictation.removeLocal': (input) => {
      worker.unload();
      const modelId = isValidLocalModel(input.modelId) ? input.modelId : undefined;
      const runtime = assets.removeLocal(modelId);
      options.onChange?.();
      return { runtime };
    },
    'dictation.transcribe': (input) => transcribe(input),
    'dictation.getLastFailedMeta': () => getLastFailedMeta(),
    'dictation.getLastFailedAudioWav': () => getLastFailedAudioWav(),
    'dictation.retryLastFailed': (input) => {
      const cached = readValidLastFailed();
      if (!cached) throw new HostError('DICTATION_NO_FAILED_AUDIO');
      const cfg = readStoredConfig();
      const overrideMode = isValidMode(input.mode) ? input.mode : cached.mode;
      const overrideLang = isValidLanguage(input.language) ? input.language : cached.language;
      return transcribePcm16({
        pcm16: cached.pcm16,
        sampleRate: cached.sampleRate,
        mode: overrideMode,
        language: overrideLang,
        cfg,
        startedAt: Date.now(),
      });
    },
    'dictation.clearLastFailed': () => {
      clearLastFailedAudio();
      return { cleared: true };
    },
  };

  return {
    handlers,
    getState,
    saveConfig,
    transcribe,
    getLastFailedMeta,
    getLastFailedAudioWav,
    clearLastFailed: clearLastFailedAudio,
    hasRetryableFailure: () => Boolean(readValidLastFailed()),
    installLocal: assets.installLocalModel,
    cancelInstall: assets.cancelInstall,
    removeLocal: assets.removeLocal,
    isWorkerRunning: worker.isRunning,
    isDownloading: () => Boolean(assets.getStatus(worker.isRunning()).downloading),
    close: () => {
      clearLastFailedAudio();
      assets.cancelInstall();
      worker.unload();
    },
  };
}
