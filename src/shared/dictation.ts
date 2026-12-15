import type { SharedStaticKey } from '@tidehand/i18n/shared';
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
export const MIN_FAILED_AUDIO_DURATION_MS = 120;
export const MIN_FAILED_AUDIO_RMS = 0.008;

export type DictationFailedAudioMeta = {
  available: boolean;
  durationMs: number;
  sampleRate: number;
  mode: DictationMode;
  language: DictationLanguage;
  failedAt: number;
  expiresAt: number;
  canRetryWithLocal: boolean;
  canRetryWithCloud: boolean;
};

export type DictationFailedAudioWavResult = {
  wavBase64: string;
  durationMs: number;
  sampleRate: number;
};

export type DictationConfig = {
  enabled: boolean;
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
  summaryKey: SharedStaticKey;
  downloadBytes: number;
  recommended?: boolean;
  supportsMixedZhEn: boolean;
  languagesKey: SharedStaticKey;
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
    summaryKey: 'presets.dictation.sensevoice.summary',
    downloadBytes: 237_431_441,
    recommended: true,
    supportsMixedZhEn: true,
    languagesKey: 'presets.dictation.sensevoice.languages',
  },
  {
    id: 'parakeet-tdt-0.6b-v3',
    name: 'Parakeet TDT 0.6B v3',
    summaryKey: 'presets.dictation.parakeet.summary',
    downloadBytes: 670_576_784,
    supportsMixedZhEn: false,
    languagesKey: 'presets.dictation.parakeet.languages',
  },
  {
    id: 'whisper-turbo-int8',
    name: 'Whisper Large v3 Turbo (int8)',
    summaryKey: 'presets.dictation.whisper.summary',
    downloadBytes: 1_311_742_559,
    supportsMixedZhEn: true,
    languagesKey: 'presets.dictation.whisper.languages',
  },
] as const;

export const DEFAULT_DICTATION_CONFIG: DictationConfig = {
  enabled: true,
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

/**
 * Computes duration and normalized RMS energy for 16-bit signed little-endian mono PCM bytes.
 * Used to filter silent or ultra-short recordings (< 120 ms) before retaining failed-audio replay buffers.
 */
export function measurePcm16AudioStats(
  pcm16Bytes: Uint8Array,
  sampleRate = DICTATION_SAMPLE_RATE,
): { durationMs: number; rms: number; hasSound: boolean } {
  const sampleCount = Math.floor(pcm16Bytes.byteLength / 2);
  if (sampleCount <= 0 || sampleRate <= 0) {
    return { durationMs: 0, rms: 0, hasSound: false };
  }
  const view = new DataView(pcm16Bytes.buffer, pcm16Bytes.byteOffset, sampleCount * 2);
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i += 1) {
    const normalized = view.getInt16(i * 2, true) / 32768;
    sumSq += normalized * normalized;
  }
  const rms = Math.sqrt(sumSq / sampleCount);
  const durationMs = Math.round((sampleCount / sampleRate) * 1000);
  return {
    durationMs,
    rms,
    hasSound: rms >= MIN_FAILED_AUDIO_RMS && durationMs >= MIN_FAILED_AUDIO_DURATION_MS,
  };
}
