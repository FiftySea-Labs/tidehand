import type { SpeechLocalModelId } from '../../../shared/speech';
import type { DictationRuntimeArchiveAsset } from '../dictation/manifest';

export const SHERPA_TTS_RUNTIME_VERSION = '2.0.3';

export type SpeechRuntimeArchiveAsset = DictationRuntimeArchiveAsset;

export type SpeechModelArchiveAsset = {
  id: SpeechLocalModelId;
  engine: 'kokoro' | 'matcha';
  version: string;
  sampleRate: number;
  urls: readonly string[];
  bytes: number;
  sha256: string;
  expandedLimit: number;
  rootPrefix: string;
  requiredFiles: readonly string[];
  /** Optional standalone extra files (e.g. vocoder ONNX for Matcha). */
  extraFiles?: readonly {
    name: string;
    urls: readonly string[];
    bytes: number;
    sha256: string;
  }[];
};

/**
 * On-demand macOS `sherpa-onnx` v2.0.3 full shared runtime archives containing `bin/sherpa-onnx-offline-tts`.
 * Downloaded separately into `<userData>/tts-runtimes/sherpa-onnx` so the TideHand installer stays 0 MB heavier.
 */
export const SPEECH_RUNTIME_ARCHIVES: Readonly<Record<'arm64' | 'x64', SpeechRuntimeArchiveAsset>> = {
  arm64: {
    id: 'sherpa-onnx-tts-darwin-arm64',
    version: SHERPA_TTS_RUNTIME_VERSION,
    arch: 'arm64',
    urls: [
      `https://github.com/k2-fsa/sherpa-onnx/releases/download/v${SHERPA_TTS_RUNTIME_VERSION}/sherpa-onnx-v${SHERPA_TTS_RUNTIME_VERSION}-osx-arm64-shared.tar.bz2`,
    ],
    bytes: 0,
    sha256: '',
    expandedLimit: 240 * 1024 * 1024,
    rootPrefix: `sherpa-onnx-v${SHERPA_TTS_RUNTIME_VERSION}-osx-arm64-shared`,
    entryFile: 'bin/sherpa-onnx-offline-tts',
    requiredFiles: ['bin/sherpa-onnx-offline-tts', 'lib/libonnxruntime.dylib'],
  },
  x64: {
    id: 'sherpa-onnx-tts-darwin-x64',
    version: SHERPA_TTS_RUNTIME_VERSION,
    arch: 'x64',
    urls: [
      `https://github.com/k2-fsa/sherpa-onnx/releases/download/v${SHERPA_TTS_RUNTIME_VERSION}/sherpa-onnx-v${SHERPA_TTS_RUNTIME_VERSION}-osx-x64-shared.tar.bz2`,
    ],
    bytes: 0,
    sha256: '',
    expandedLimit: 260 * 1024 * 1024,
    rootPrefix: `sherpa-onnx-v${SHERPA_TTS_RUNTIME_VERSION}-osx-x64-shared`,
    entryFile: 'bin/sherpa-onnx-offline-tts',
    requiredFiles: ['bin/sherpa-onnx-offline-tts', 'lib/libonnxruntime.dylib'],
  },
};

/**
 * Offline neural TTS model manifests hosted on official GitHub Releases with `hf-mirror.com` fallback.
 */
export const SPEECH_MODEL_MANIFESTS: Readonly<Record<SpeechLocalModelId, SpeechModelArchiveAsset>> = {
  'kokoro-int8-multi-lang-v1_1': {
    id: 'kokoro-int8-multi-lang-v1_1',
    engine: 'kokoro',
    version: 'v1_1',
    sampleRate: 24_000,
    urls: [
      'https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-int8-multi-lang-v1_1.tar.bz2',
      'https://hf-mirror.com/csukuangfj/kokoro-int8-multi-lang-v1_1/resolve/main/kokoro-int8-multi-lang-v1_1.tar.bz2',
    ],
    bytes: 0,
    sha256: '',
    expandedLimit: 320 * 1024 * 1024,
    rootPrefix: 'kokoro-int8-multi-lang-v1_1',
    requiredFiles: ['model.int8.onnx', 'voices.bin', 'tokens.txt', 'espeak-ng-data'],
  },
  'matcha-icefall-zh-en': {
    id: 'matcha-icefall-zh-en',
    engine: 'matcha',
    version: '2025-04',
    sampleRate: 16_000,
    urls: [
      'https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/matcha-icefall-zh-en.tar.bz2',
      'https://hf-mirror.com/csukuangfj/matcha-icefall-zh-en/resolve/main/matcha-icefall-zh-en.tar.bz2',
    ],
    bytes: 0,
    sha256: '',
    expandedLimit: 240 * 1024 * 1024,
    rootPrefix: 'matcha-icefall-zh-en',
    requiredFiles: ['model-steps-3.onnx', 'tokens.txt', 'lexicon.txt', 'espeak-ng-data'],
    extraFiles: [
      {
        name: 'vocos-16khz-univ.onnx',
        urls: [
          'https://github.com/k2-fsa/sherpa-onnx/releases/download/vocoder-models/vocos-16khz-univ.onnx',
          'https://hf-mirror.com/csukuangfj/sherpa-onnx-vocoder-models/resolve/main/vocos-16khz-univ.onnx',
        ],
        bytes: 0,
        sha256: '',
      },
    ],
  },
};

export function resolveSpeechRuntimeArchiveAsset(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): SpeechRuntimeArchiveAsset | null {
  if (platform !== 'darwin') return null;
  if (arch === 'arm64') return SPEECH_RUNTIME_ARCHIVES.arm64;
  if (arch === 'x64') return SPEECH_RUNTIME_ARCHIVES.x64;
  return null;
}
