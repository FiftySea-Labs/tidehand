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
  type DictationConfig,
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
import { createLocalDictationWorker, type LocalRunner } from './local-worker';

const CONFIG_TABLE = 'dictation_settings';
const CONFIG_ID = 'default';
const CUSTOM_API_KEY_SECRET_ID = 'dictation:cloudApiKey';
const FAILED_AUDIO_TTL_MS = 10 * 60_000;
const DICTATION_DRIFT_GRACE_BYTES = 160_000; // 5s @ 16kHz 16-bit mono timer drift tolerance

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
    onChange?: () => void;
  },
) {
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

  // In-memory-only buffer for one-click retry after transient ASR failure (never written to disk).
  let lastFailedAudio:
    | {
        pcm16?: Uint8Array;
        sampleRate: number;
        wavBytes: Uint8Array;
        mode: DictationMode;
        language: DictationLanguage;
        failedAt: number;
      }
    | undefined;

  function readValidLastFailed(now = Date.now()) {
    if (!lastFailedAudio) return undefined;
    if (now - lastFailedAudio.failedAt > FAILED_AUDIO_TTL_MS) {
      lastFailedAudio = undefined;
      return undefined;
    }
    return lastFailedAudio;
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
      .list<Connection>('connections')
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
      return Boolean(val && val.trim());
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

  async function transcribe(input: Data): Promise<DictationTranscribeResult> {
    const startedAt = Date.now();
    const cfg = readStoredConfig();
    const mode: DictationMode = isValidMode(input.mode) ? input.mode : cfg.mode;
    const language: DictationLanguage = isValidLanguage(input.language) ? input.language : cfg.language;

    let wavBytes: Uint8Array;
    let rawPcm16: Uint8Array | undefined;
    let sampleRate = 16_000;
    if (typeof input.wavBase64 === 'string' && input.wavBase64.trim()) {
      const raw = Buffer.from(input.wavBase64.trim(), 'base64');
      if (raw.byteLength < 44 || raw.byteLength > MAX_DICTATION_PCM_BYTES + 1024) {
        throw new HostError('DICTATION_AUDIO_INVALID');
      }
      wavBytes = raw;
    } else if (typeof input.pcm16Base64 === 'string' && input.pcm16Base64.trim()) {
      const decoded = Buffer.from(input.pcm16Base64.trim(), 'base64');
      if (decoded.byteLength === 0 || decoded.byteLength > MAX_DICTATION_PCM_BYTES + DICTATION_DRIFT_GRACE_BYTES) {
        throw new HostError('DICTATION_AUDIO_TOO_LARGE');
      }
      const pcm = decoded.byteLength > MAX_DICTATION_PCM_BYTES ? decoded.subarray(0, MAX_DICTATION_PCM_BYTES) : decoded;
      sampleRate =
        typeof input.sampleRate === 'number' && input.sampleRate >= 8000 && input.sampleRate <= 48000
          ? Math.round(input.sampleRate)
          : 16_000;
      rawPcm16 = pcm;
      wavBytes = encodePcm16ToWav(pcm, sampleRate);
    } else {
      throw new HostError('DICTATION_AUDIO_REQUIRED');
    }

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
          const conn = connId ? store.get<Connection>('connections', connId) : undefined;
          if (conn && isOpenAiCompatibleConnection(conn)) {
            baseUrl = conn.baseUrl!;
            const creds = await credentialsFor(secrets, conn).catch(() => ({ apiKey: undefined }));
            apiKey = creds.apiKey;
          }
        }
        if (!baseUrl) throw new HostError('DICTATION_CLOUD_NOT_CONFIGURED');
        usedModel = cfg.cloudModel;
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
        const slices = rawPcm16 ? planDecodeSegments(rawPcm16, sampleRate) : [];
        if (slices.length > 1) {
          const decodedPieces: string[] = [];
          for (const slice of slices) {
            const out = await worker.transcribe({
              wavBytes: encodePcm16ToWav(slice.pcm16, sampleRate),
              paths,
              modelId: cfg.localModelId,
              language,
            });
            decodedPieces.push(out.text);
          }
          rawText = joinDecodedPieces(decodedPieces);
        } else {
          const out = await worker.transcribe({
            wavBytes,
            paths,
            modelId: cfg.localModelId,
            language,
          });
          rawText = out.text;
        }
      }
      lastFailedAudio = undefined;
    } catch (error) {
      lastFailedAudio = {
        pcm16: rawPcm16 ? new Uint8Array(rawPcm16) : undefined,
        sampleRate,
        wavBytes: new Uint8Array(wavBytes),
        mode,
        language,
        failedAt: Date.now(),
      };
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
    'dictation.retryLastFailed': (input) => {
      const cached = readValidLastFailed();
      if (!cached) throw new HostError('DICTATION_NO_FAILED_AUDIO');
      const overrideMode = isValidMode(input.mode) ? input.mode : cached.mode;
      const overrideLang = isValidLanguage(input.language) ? input.language : cached.language;
      return transcribe(
        cached.pcm16
          ? {
              pcm16Base64: Buffer.from(cached.pcm16).toString('base64'),
              sampleRate: cached.sampleRate,
              mode: overrideMode,
              language: overrideLang,
            }
          : {
              wavBase64: Buffer.from(cached.wavBytes).toString('base64'),
              mode: overrideMode,
              language: overrideLang,
            },
      );
    },
    'dictation.clearLastFailed': () => {
      lastFailedAudio = undefined;
      return { cleared: true };
    },
  };

  return {
    handlers,
    getState,
    saveConfig,
    transcribe,
    hasRetryableFailure: () => Boolean(readValidLastFailed()),
    installLocal: assets.installLocalModel,
    cancelInstall: assets.cancelInstall,
    removeLocal: assets.removeLocal,
    isWorkerRunning: worker.isRunning,
    isDownloading: () => Boolean(assets.getStatus(worker.isRunning()).downloading),
    close: () => {
      lastFailedAudio = undefined;
      assets.cancelInstall();
      worker.unload();
    },
  };
}
