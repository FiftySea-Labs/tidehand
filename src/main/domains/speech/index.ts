import { HostError, type Data, type Handlers, type Item, type Store } from '../../../shared/host';
import type { DictationReusableConnection } from '../../../shared/dictation';
import {
  clampSpeechSpeed,
  DEFAULT_SPEECH_SETTINGS,
  isValidSpeechCloudProvider,
  isValidSpeechEngineMode,
  isValidSpeechLocalModelId,
  SPEECH_LOCAL_MODELS,
  SPEECH_MAX_TEXT_CHARS,
  type SpeechLocalModelId,
  type SpeechSettings,
  type SpeechSettingsSnapshot,
  type SpeechSynthesizeResult,
} from '../../../shared/speech';
import type { RuntimeFetch } from '../../models/runtimes/download';
import { credentialsFor } from '../../models/settings';
import type { Connection, Secrets } from '../../models/types';
import { optionalText } from '../common';
import { synthesizeCloudElevenLabs, synthesizeCloudOpenAi, type SpeechFetcher } from './cloud';
import { createLocalSpeechAssets, type LocalSpeechAssetsOptions } from './local-assets';
import { createLocalSpeechWorker, type LocalSpeechRunner } from './local-worker';

const SETTINGS_TABLE = 'settings';
const SETTINGS_ID = 'speech_tts';
const CONNECTIONS_TABLE = 'connections';
const CLOUD_API_KEY_SECRET_ID = 'tts:cloudApiKey';
const ELEVENLABS_API_KEY_SECRET_ID = 'tts:elevenlabsApiKey';

type StoredSpeechSettings = Item & Omit<SpeechSettings, 'hasCloudApiKey' | 'hasElevenlabsApiKey'>;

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

function normalizeSpeakerId(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(512, Math.floor(value)));
}

/**
 * High-quality pluggable Speech Synthesis (TTS) domain supporting:
 * - `'system'`: zero-setup browser/OS speechSynthesis (default);
 * - `'local'`: on-demand `sherpa-onnx-offline-tts` runtime + Kokoro v1.1 / Matcha ZH+EN models (0 MB DMG bloat);
 * - `'cloud'`: BYOK OpenAI-compatible `/v1/audio/speech` (reusing F04 connections or custom endpoint) & ElevenLabs.
 */
export function createSpeech(
  store: Store,
  secrets: Secrets,
  options: {
    root: string;
    fetchRuntime?: RuntimeFetch;
    cloudFetcher?: SpeechFetcher;
    assetOptions?: LocalSpeechAssetsOptions;
    localRunner?: LocalSpeechRunner;
    idleMs?: number;
    onChange?: () => void;
  },
) {
  const assets = createLocalSpeechAssets(options.root, {
    ...options.assetOptions,
    ...(options.fetchRuntime ? { fetchRuntime: options.fetchRuntime } : {}),
  });
  const worker = createLocalSpeechWorker({
    idleMs: options.idleMs,
    runner: options.localRunner,
    onStateChange: options.onChange,
  });

  function readStoredSettings(): Omit<SpeechSettings, 'hasCloudApiKey' | 'hasElevenlabsApiKey'> {
    const row = store.get<StoredSpeechSettings>(SETTINGS_TABLE, SETTINGS_ID);
    if (!row) {
      const { hasCloudApiKey: _c, hasElevenlabsApiKey: _e, ...defaults } = DEFAULT_SPEECH_SETTINGS;
      return defaults;
    }
    return {
      mode: isValidSpeechEngineMode(row.mode) ? row.mode : DEFAULT_SPEECH_SETTINGS.mode,
      speed: clampSpeechSpeed(row.speed),
      localModelId: isValidSpeechLocalModelId(row.localModelId)
        ? row.localModelId
        : DEFAULT_SPEECH_SETTINGS.localModelId,
      localSpeakerId: normalizeSpeakerId(row.localSpeakerId, DEFAULT_SPEECH_SETTINGS.localSpeakerId),
      cloudProvider: isValidSpeechCloudProvider(row.cloudProvider)
        ? row.cloudProvider
        : DEFAULT_SPEECH_SETTINGS.cloudProvider,
      cloudSource: row.cloudSource === 'custom' ? 'custom' : 'reuse_provider',
      ...(typeof row.cloudConnectionId === 'string' && row.cloudConnectionId
        ? { cloudConnectionId: row.cloudConnectionId }
        : {}),
      ...(typeof row.cloudBaseUrl === 'string' && row.cloudBaseUrl ? { cloudBaseUrl: row.cloudBaseUrl } : {}),
      cloudModel:
        typeof row.cloudModel === 'string' && row.cloudModel.trim()
          ? row.cloudModel.trim()
          : DEFAULT_SPEECH_SETTINGS.cloudModel,
      cloudVoice:
        typeof row.cloudVoice === 'string' && row.cloudVoice.trim()
          ? row.cloudVoice.trim()
          : DEFAULT_SPEECH_SETTINGS.cloudVoice,
      elevenlabsModel:
        typeof row.elevenlabsModel === 'string' && row.elevenlabsModel.trim()
          ? row.elevenlabsModel.trim()
          : DEFAULT_SPEECH_SETTINGS.elevenlabsModel,
      elevenlabsVoiceId:
        typeof row.elevenlabsVoiceId === 'string' && row.elevenlabsVoiceId.trim()
          ? row.elevenlabsVoiceId.trim()
          : DEFAULT_SPEECH_SETTINGS.elevenlabsVoiceId,
    };
  }

  function listReusableConnections(): DictationReusableConnection[] {
    return store
      .list<Connection>(CONNECTIONS_TABLE)
      .filter(isOpenAiCompatibleConnection)
      .map((conn) => ({
        id: conn.id,
        name: conn.name,
        baseUrl: conn.baseUrl!,
        ...(conn.presetId ? { presetId: conn.presetId } : {}),
      }));
  }

  async function hasSecret(secretId: string): Promise<boolean> {
    try {
      const value = await secrets.get(secretId);
      return Boolean(value && value.trim());
    } catch {
      // Treat inaccessible keychain lookup as unset secret.
      return false;
    }
  }

  async function getSettings(): Promise<SpeechSettingsSnapshot> {
    const stored = readStoredSettings();
    const reusableConnections = listReusableConnections();
    const [hasCloudApiKey, hasElevenlabsApiKey] = await Promise.all([
      hasSecret(CLOUD_API_KEY_SECRET_ID),
      hasSecret(ELEVENLABS_API_KEY_SECRET_ID),
    ]);
    const resolvedConnId =
      stored.cloudConnectionId ?? (stored.cloudSource === 'reuse_provider' ? reusableConnections[0]?.id : undefined);
    return {
      settings: {
        ...stored,
        ...(resolvedConnId ? { cloudConnectionId: resolvedConnId } : {}),
        hasCloudApiKey,
        hasElevenlabsApiKey,
      },
      local: assets.getStatus(worker.isRunning()),
      models: [...SPEECH_LOCAL_MODELS],
      reusableConnections,
    };
  }

  async function updateSettings(input: Data): Promise<SpeechSettingsSnapshot> {
    const current = readStoredSettings();
    const next: StoredSpeechSettings = {
      id: SETTINGS_ID,
      mode: Object.hasOwn(input, 'mode') && isValidSpeechEngineMode(input.mode) ? input.mode : current.mode,
      speed: Object.hasOwn(input, 'speed') ? clampSpeechSpeed(input.speed) : current.speed,
      localModelId:
        Object.hasOwn(input, 'localModelId') && isValidSpeechLocalModelId(input.localModelId)
          ? input.localModelId
          : current.localModelId,
      localSpeakerId: Object.hasOwn(input, 'localSpeakerId')
        ? normalizeSpeakerId(input.localSpeakerId, current.localSpeakerId)
        : current.localSpeakerId,
      cloudProvider:
        Object.hasOwn(input, 'cloudProvider') && isValidSpeechCloudProvider(input.cloudProvider)
          ? input.cloudProvider
          : current.cloudProvider,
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
        ? (optionalText(input.cloudModel, 'cloudModel', 160) ?? DEFAULT_SPEECH_SETTINGS.cloudModel)
        : current.cloudModel,
      cloudVoice: Object.hasOwn(input, 'cloudVoice')
        ? (optionalText(input.cloudVoice, 'cloudVoice', 120) ?? DEFAULT_SPEECH_SETTINGS.cloudVoice)
        : current.cloudVoice,
      elevenlabsModel: Object.hasOwn(input, 'elevenlabsModel')
        ? (optionalText(input.elevenlabsModel, 'elevenlabsModel', 160) ?? DEFAULT_SPEECH_SETTINGS.elevenlabsModel)
        : current.elevenlabsModel,
      elevenlabsVoiceId: Object.hasOwn(input, 'elevenlabsVoiceId')
        ? (optionalText(input.elevenlabsVoiceId, 'elevenlabsVoiceId', 120) ?? DEFAULT_SPEECH_SETTINGS.elevenlabsVoiceId)
        : current.elevenlabsVoiceId,
    };

    store.put<StoredSpeechSettings>(SETTINGS_TABLE, next);

    if (Object.hasOwn(input, 'cloudApiKey')) {
      const key = typeof input.cloudApiKey === 'string' ? input.cloudApiKey.trim() : '';
      if (key) await secrets.set(CLOUD_API_KEY_SECRET_ID, key);
      else await secrets.remove(CLOUD_API_KEY_SECRET_ID);
    }

    if (Object.hasOwn(input, 'elevenlabsApiKey')) {
      const key = typeof input.elevenlabsApiKey === 'string' ? input.elevenlabsApiKey.trim() : '';
      if (key) await secrets.set(ELEVENLABS_API_KEY_SECRET_ID, key);
      else await secrets.remove(ELEVENLABS_API_KEY_SECRET_ID);
    }

    options.onChange?.();
    return getSettings();
  }

  async function synthesize(input: Data): Promise<SpeechSynthesizeResult> {
    const startedAt = Date.now();
    const rawText = typeof input.text === 'string' ? input.text.trim() : '';
    if (!rawText) throw new HostError('TTS_TEXT_REQUIRED');
    if (rawText.length > SPEECH_MAX_TEXT_CHARS) {
      throw new HostError('TTS_TEXT_TOO_LONG', { maxChars: SPEECH_MAX_TEXT_CHARS });
    }

    const cfg = readStoredSettings();
    const mode = isValidSpeechEngineMode(input.mode) ? input.mode : cfg.mode;
    if (mode === 'system') {
      throw new HostError('TTS_SYSTEM_MODE_CLIENT_ONLY');
    }

    const speed = Object.hasOwn(input, 'speed') ? clampSpeechSpeed(input.speed) : cfg.speed;
    const language = typeof input.language === 'string' && input.language.trim() ? input.language.trim() : undefined;

    if (mode === 'local') {
      const modelId: SpeechLocalModelId = isValidSpeechLocalModelId(input.localModelId)
        ? input.localModelId
        : cfg.localModelId;
      const speakerId = Object.hasOwn(input, 'localSpeakerId')
        ? normalizeSpeakerId(input.localSpeakerId, cfg.localSpeakerId)
        : cfg.localSpeakerId;
      const paths = assets.resolvePaths(modelId);
      if (!paths) throw new HostError('TTS_LOCAL_NOT_INSTALLED', { modelId });

      const out = await worker.synthesize({
        paths,
        modelId,
        text: rawText,
        speakerId,
        speed,
      });

      return {
        audioBase64: Buffer.from(out.wavBytes).toString('base64'),
        format: 'wav',
        sampleRate: out.sampleRate,
        channels: 1,
        engine: 'local',
        model: modelId,
        durationMs: Math.max(1, Date.now() - startedAt),
        synthesizedSpeed: speed,
      };
    }

    // Cloud BYOK synthesis
    const provider = isValidSpeechCloudProvider(input.cloudProvider) ? input.cloudProvider : cfg.cloudProvider;

    if (provider === 'elevenlabs') {
      const apiKey = (await secrets.get(ELEVENLABS_API_KEY_SECRET_ID).catch(() => undefined))?.trim() ?? '';
      if (!apiKey) throw new HostError('TTS_CLOUD_NOT_CONFIGURED', { provider: 'elevenlabs' });
      const modelId =
        typeof input.elevenlabsModel === 'string' && input.elevenlabsModel.trim()
          ? input.elevenlabsModel.trim()
          : cfg.elevenlabsModel;
      const voiceId =
        typeof input.elevenlabsVoiceId === 'string' && input.elevenlabsVoiceId.trim()
          ? input.elevenlabsVoiceId.trim()
          : cfg.elevenlabsVoiceId;

      const out = await synthesizeCloudElevenLabs({
        text: rawText,
        apiKey,
        modelId,
        voiceId,
        language,
        speed,
        fetcher: options.cloudFetcher,
      });

      return {
        audioBase64: Buffer.from(out.audioBytes).toString('base64'),
        format: out.format,
        sampleRate: out.sampleRate,
        channels: out.channels,
        engine: 'cloud',
        model: modelId,
        durationMs: Math.max(1, Date.now() - startedAt),
        synthesizedSpeed: 1.0,
      };
    }

    // OpenAI-compatible `/v1/audio/speech`
    let baseUrl = '';
    let apiKey: string | undefined;
    if (cfg.cloudSource === 'custom') {
      baseUrl = cfg.cloudBaseUrl?.trim() ?? '';
      apiKey = await secrets.get(CLOUD_API_KEY_SECRET_ID).catch(() => undefined);
    } else {
      const reusable = listReusableConnections();
      const connId = cfg.cloudConnectionId ?? reusable[0]?.id;
      const conn = connId ? store.get<Connection>(CONNECTIONS_TABLE, connId) : undefined;
      if (conn && isOpenAiCompatibleConnection(conn)) {
        baseUrl = conn.baseUrl!;
        const creds = await credentialsFor(secrets, conn).catch(() => ({ apiKey: undefined }));
        apiKey = creds.apiKey;
      }
    }
    if (!baseUrl) throw new HostError('TTS_CLOUD_NOT_CONFIGURED', { provider: 'openai' });

    const model =
      typeof input.cloudModel === 'string' && input.cloudModel.trim() ? input.cloudModel.trim() : cfg.cloudModel;
    const voice =
      typeof input.cloudVoice === 'string' && input.cloudVoice.trim() ? input.cloudVoice.trim() : cfg.cloudVoice;

    const out = await synthesizeCloudOpenAi({
      text: rawText,
      baseUrl,
      apiKey,
      model,
      voice,
      speed,
      fetcher: options.cloudFetcher,
    });

    return {
      audioBase64: Buffer.from(out.audioBytes).toString('base64'),
      format: out.format,
      sampleRate: out.sampleRate,
      channels: out.channels,
      engine: 'cloud',
      model,
      durationMs: Math.max(1, Date.now() - startedAt),
      synthesizedSpeed: speed,
    };
  }

  const handlers: Handlers = {
    'speech.getSettings': () => getSettings(),
    'speech.updateSettings': (input) => updateSettings(input),
    'speech.getLocalStatus': () => assets.getStatus(worker.isRunning()),
    'speech.downloadLocalModel': async (input) => {
      const current = readStoredSettings();
      const modelId = isValidSpeechLocalModelId(input.modelId) ? input.modelId : current.localModelId;
      const local = await assets.downloadLocalModel(modelId, { onProgress: options.onChange });
      if (!local.installedModels.includes(current.localModelId)) {
        await updateSettings({ localModelId: modelId });
      }
      return { local };
    },
    'speech.cancelDownload': () => {
      const local = assets.cancelDownload();
      options.onChange?.();
      return { local };
    },
    'speech.removeLocalModel': (input) => {
      worker.unload();
      const modelId = isValidSpeechLocalModelId(input.modelId) ? input.modelId : undefined;
      const local = assets.removeLocalModel(modelId);
      options.onChange?.();
      return { local };
    },
    'speech.synthesize': (input) => synthesize(input),
    'speech.testVoice': (input) => {
      const language = typeof input.language === 'string' ? input.language : 'en-US';
      const sampleText =
        typeof input.text === 'string' && input.text.trim()
          ? input.text.trim().slice(0, 240)
          : 'Hello, this is a TideHand read aloud voice check.';
      return synthesize({ ...input, text: sampleText, language });
    },
  };

  return {
    handlers,
    getSettings,
    updateSettings,
    getLocalStatus: () => assets.getStatus(worker.isRunning()),
    downloadLocalModel: assets.downloadLocalModel,
    cancelDownload: assets.cancelDownload,
    removeLocalModel: assets.removeLocalModel,
    synthesize,
    isWorkerRunning: worker.isRunning,
    isDownloading: () => Boolean(assets.getStatus(worker.isRunning()).downloading),
    close: () => {
      assets.cancelDownload();
      worker.unload();
    },
  };
}
