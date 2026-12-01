import type { ModelSelection } from './host';

export type DictationMode = 'cloud' | 'local';
export type DictationCloudSource = 'reuse_provider' | 'custom';
export type DictationLocalModelId = 'sensevoice-small-int8' | 'parakeet-tdt-0.6b-v3' | 'whisper-turbo-int8';
export type DictationLanguage = 'auto' | 'zh' | 'en';
export type MicPermissionStatus = 'granted' | 'denied' | 'not-determined' | 'unsupported';
export type DictationDownloadStage = 'runtime' | 'extracting' | 'model' | 'verifying';

export const MAX_DICTATION_SECONDS = 300;
export const DICTATION_SAMPLE_RATE = 16_000;
export const MAX_DICTATION_PCM_BYTES = DICTATION_SAMPLE_RATE * 2 * MAX_DICTATION_SECONDS; // ~9.6 MB

export type DictationConfig = {
  mode: DictationMode;
  cloudSource: DictationCloudSource;
  cloudConnectionId?: string;
  cloudBaseUrl?: string;
  cloudModel: string;
  localModelId: DictationLocalModelId;
  language: DictationLanguage;
  polishEnabled: boolean;
  polishSelection?: ModelSelection;
  hotwords?: string[];
  hasCustomApiKey: boolean;
};

export type DictationLocalModelDescriptor = {
  id: DictationLocalModelId;
  name: string;
  summary: string;
  summaryZh: string;
  downloadBytes: number;
  recommended?: boolean;
  supportsMixedZhEn: boolean;
  languages: string;
  languagesZh: string;
};

export type DictationDownloadProgress = {
  target: string;
  assetId: string;
  stage: DictationDownloadStage;
  fileName?: string;
  receivedBytes: number;
  totalBytes: number;
  progress: number;
  sourceHost?: string;
};

export type DictationRuntimeStatus = {
  runtimeInstalled: boolean;
  runtimeBytes: number;
  installedModels: DictationLocalModelId[];
  downloading?: DictationDownloadProgress;
  workerRunning: boolean;
  error?: string;
  errorStage?: DictationDownloadStage;
  logPath?: string;
};

export type DictationReusableConnection = {
  id: string;
  name: string;
  baseUrl: string;
  presetId?: string;
};

export type DictationStateSnapshot = {
  config: DictationConfig;
  micPermission: MicPermissionStatus;
  runtime: DictationRuntimeStatus;
  models: DictationLocalModelDescriptor[];
  reusableConnections: DictationReusableConnection[];
};

export type DictationTranscribeResult = {
  text: string;
  rawText?: string;
  engine: DictationMode;
  model: string;
  durationMs: number;
  polished?: boolean;
};

export const DICTATION_LOCAL_MODELS: readonly DictationLocalModelDescriptor[] = [
  {
    id: 'sensevoice-small-int8',
    name: 'SenseVoiceSmall (int8)',
    summary: 'Recommended for Chinese/English mixed speech, <150ms local latency, built-in punctuation.',
    summaryZh: '推荐中英混说日常听写，本机延迟 <150ms，自带标点恢复。',
    downloadBytes: 237_431_441,
    recommended: true,
    supportsMixedZhEn: true,
    languages: 'zh / en / yue / ja / ko',
    languagesZh: '中文 / 英文 / 粤语 / 日语 / 韩语',
  },
  {
    id: 'parakeet-tdt-0.6b-v3',
    name: 'Parakeet TDT 0.6B v3',
    summary: 'High-accuracy English dictation for technical terms and fast speech.',
    summaryZh: '高精度英文听写，擅长技术术语与较快语速。',
    downloadBytes: 670_576_784,
    supportsMixedZhEn: false,
    languages: 'en',
    languagesZh: '英文',
  },
  {
    id: 'whisper-turbo-int8',
    name: 'Whisper Large v3 Turbo (int8)',
    summary: 'Broad 99-language offline coverage.',
    summaryZh: '覆盖 99 种语言的通用离线语音识别模型。',
    downloadBytes: 1_311_742_559,
    supportsMixedZhEn: true,
    languages: '99 languages',
    languagesZh: '99 种语言',
  },
] as const;

export const DEFAULT_DICTATION_CONFIG: DictationConfig = {
  mode: 'cloud',
  cloudSource: 'reuse_provider',
  cloudModel: 'gpt-4o-mini-transcribe',
  localModelId: 'sensevoice-small-int8',
  language: 'auto',
  polishEnabled: false,
  hasCustomApiKey: false,
};

/**
 * Wraps raw 16kHz 16-bit signed little-endian mono PCM bytes into a standard 44-byte RIFF WAV buffer.
 */
export function encodePcm16ToWav(pcm16Bytes: Uint8Array, sampleRate = DICTATION_SAMPLE_RATE): Uint8Array {
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = sampleRate * numChannels * (bitsPerSample / 8);
  const blockAlign = numChannels * (bitsPerSample / 8);
  const dataSize = pcm16Bytes.byteLength;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i));
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeAscii(36, 'data');
  view.setUint32(40, dataSize, true);

  const out = new Uint8Array(buffer);
  out.set(pcm16Bytes, 44);
  return out;
}

/**
 * Downsamples Float32 audio frames from any AudioContext sample rate to 16kHz signed Int16 PCM.
 */
export function downsampleFloat32ToPcm16(
  input: Float32Array,
  inputSampleRate: number,
  targetSampleRate = DICTATION_SAMPLE_RATE,
): Int16Array {
  if (inputSampleRate <= 0 || !input.length) return new Int16Array(0);
  const ratio = inputSampleRate / targetSampleRate;
  const outLength = Math.max(1, Math.floor(input.length / ratio));
  const out = new Int16Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.max(start + 1, Math.floor((i + 1) * ratio)));
    let sum = 0;
    for (let j = start; j < end; j++) sum += input[j]!;
    const sample = Math.max(-1, Math.min(1, sum / (end - start)));
    out[i] = sample < 0 ? Math.round(sample * 0x8000) : Math.round(sample * 0x7fff);
  }
  return out;
}
