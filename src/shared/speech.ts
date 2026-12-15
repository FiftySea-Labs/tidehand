import type { DictationReusableConnection } from './dictation';

export type SpeechEngineMode = 'system' | 'local' | 'cloud';
export type SpeechLocalModelId = 'kokoro-int8-multi-lang-v1_1' | 'matcha-icefall-zh-en';
export type SpeechCloudProvider = 'openai' | 'elevenlabs';
export type SpeechCloudSource = 'reuse_provider' | 'custom';
export type SpeechAudioFormat = 'pcm' | 'mp3' | 'wav';
export type SpeechDownloadStage = 'runtime' | 'extracting' | 'model' | 'verifying';

export const MIN_SPEECH_SPEED = 0.75;
export const MAX_SPEECH_SPEED = 2.0;
export const DEFAULT_SPEECH_SPEED = 1.0;
export const SPEECH_MAX_TEXT_CHARS = 4_000;
export const SPEECH_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

export type SpeechSettings = {
  mode: SpeechEngineMode;
  speed: number;
  localModelId: SpeechLocalModelId;
  localSpeakerId: number;
  cloudProvider: SpeechCloudProvider;
  cloudSource: SpeechCloudSource;
  cloudConnectionId?: string;
  cloudBaseUrl?: string;
  cloudModel: string;
  cloudVoice: string;
  elevenlabsModel: string;
  elevenlabsVoiceId: string;
  hasCloudApiKey: boolean;
  hasElevenlabsApiKey: boolean;
};

export type SpeechLocalModelDescriptor = {
  id: SpeechLocalModelId;
  name: string;
  downloadBytes: number;
  sampleRate: number;
  speakerCount: number;
  recommended?: boolean;
  languages: 'zh-en';
};

export type SpeechDownloadProgress = {
  target: string;
  assetId: string;
  stage: SpeechDownloadStage;
  fileName?: string;
  receivedBytes: number;
  totalBytes: number;
  progress: number;
  sourceHost?: string;
};

export type SpeechLocalStatus = {
  runtimeInstalled: boolean;
  runtimeBytes: number;
  installedModels: SpeechLocalModelId[];
  downloading?: SpeechDownloadProgress;
  workerRunning: boolean;
  error?: string;
  errorStage?: SpeechDownloadStage;
  logPath?: string;
};

export type SpeechSettingsSnapshot = {
  settings: SpeechSettings;
  local: SpeechLocalStatus;
  models: SpeechLocalModelDescriptor[];
  reusableConnections: DictationReusableConnection[];
};

export type SpeechSynthesizeResult = {
  audioBase64: string;
  format: SpeechAudioFormat;
  sampleRate: number;
  channels: number;
  engine: Exclude<SpeechEngineMode, 'system'>;
  model: string;
  durationMs: number;
  /** Speed factor already baked into the synthesized audio waveform (1.0 when unmodified, e.g. ElevenLabs). */
  synthesizedSpeed?: number;
};

export type SpeechVoiceOption = {
  id: string;
  label: string;
};

export type ElevenLabsModelOption = {
  id: string;
  label: string;
  supportsLanguageCode: boolean;
};

export const SPEECH_LOCAL_MODELS: readonly SpeechLocalModelDescriptor[] = [
  {
    id: 'kokoro-int8-multi-lang-v1_1',
    name: 'Kokoro v1.1 (int8)',
    downloadBytes: 147_052_523,
    sampleRate: 24_000,
    speakerCount: 103,
    recommended: true,
    languages: 'zh-en',
  },
  {
    id: 'matcha-icefall-zh-en',
    name: 'Matcha Icefall (ZH+EN)',
    downloadBytes: 79_033_838 + 53_882_848,
    sampleRate: 16_000,
    speakerCount: 1,
    languages: 'zh-en',
  },
] as const;

export const KOKORO_SPEAKER_PRESETS: readonly { id: number; label: string }[] = [
  { id: 0, label: 'af_maple (EN)' },
  { id: 1, label: 'af_sol (EN)' },
  { id: 45, label: 'zf_001 (ZH)' },
  { id: 50, label: 'zf_006 (ZH)' },
  { id: 92, label: 'zm_010 (ZH)' },
] as const;

export const OPENAI_SPEECH_MODELS: readonly string[] = ['gpt-4o-mini-tts', 'tts-1', 'tts-1-hd'] as const;

export const OPENAI_SPEECH_VOICES: readonly SpeechVoiceOption[] = [
  { id: 'alloy', label: 'Alloy' },
  { id: 'ash', label: 'Ash' },
  { id: 'coral', label: 'Coral' },
  { id: 'echo', label: 'Echo' },
  { id: 'fable', label: 'Fable' },
  { id: 'nova', label: 'Nova' },
  { id: 'onyx', label: 'Onyx' },
  { id: 'sage', label: 'Sage' },
  { id: 'shimmer', label: 'Shimmer' },
] as const;

export const ELEVENLABS_SPEECH_MODELS: readonly ElevenLabsModelOption[] = [
  { id: 'eleven_multilingual_v2', label: 'Multilingual v2', supportsLanguageCode: false },
  { id: 'eleven_flash_v2_5', label: 'Flash v2.5', supportsLanguageCode: true },
  { id: 'eleven_turbo_v2_5', label: 'Turbo v2.5', supportsLanguageCode: true },
] as const;

export const ELEVENLABS_SPEECH_VOICES: readonly SpeechVoiceOption[] = [
  { id: 'EXAVITQu4vr4xnSDxMaL', label: 'Sarah' },
  { id: 'Xb7hH8MSUJpSbSDYk0k2', label: 'Alice' },
  { id: 'iP95p4xoKVk53GoZ742B', label: 'Chris' },
  { id: 'cjVigY5qzO86Huf0OWal', label: 'Eric' },
  { id: 'JBFqnCBsd6RMkjVDRZzb', label: 'George' },
  { id: 'cgSgspJ2msm6clMCkdW9', label: 'Jessica' },
] as const;

export const DEFAULT_SPEECH_SETTINGS: SpeechSettings = {
  mode: 'system',
  speed: DEFAULT_SPEECH_SPEED,
  localModelId: 'kokoro-int8-multi-lang-v1_1',
  localSpeakerId: 0,
  cloudProvider: 'openai',
  cloudSource: 'reuse_provider',
  cloudModel: 'gpt-4o-mini-tts',
  cloudVoice: 'alloy',
  elevenlabsModel: 'eleven_multilingual_v2',
  elevenlabsVoiceId: 'EXAVITQu4vr4xnSDxMaL',
  hasCloudApiKey: false,
  hasElevenlabsApiKey: false,
};

export function clampSpeechSpeed(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_SPEECH_SPEED;
  const clamped = Math.max(MIN_SPEECH_SPEED, Math.min(MAX_SPEECH_SPEED, raw));
  return Math.round(clamped * 100) / 100;
}

export function isValidSpeechEngineMode(value: unknown): value is SpeechEngineMode {
  return value === 'system' || value === 'local' || value === 'cloud';
}

export function isValidSpeechLocalModelId(value: unknown): value is SpeechLocalModelId {
  return value === 'kokoro-int8-multi-lang-v1_1' || value === 'matcha-icefall-zh-en';
}

export function isValidSpeechCloudProvider(value: unknown): value is SpeechCloudProvider {
  return value === 'openai' || value === 'elevenlabs';
}
