import type { DictationLocalModelId } from '../../../shared/dictation';

export const SHERPA_RUNTIME_VERSION = '2.0.3';

export type DictationRuntimeArchiveAsset = {
  id: string;
  version: string;
  arch: 'arm64' | 'x64';
  urls: readonly string[];
  bytes: number;
  sha256: string;
  expandedLimit: number;
  rootPrefix: string;
  entryFile: string;
  requiredFiles: readonly string[];
};

export type DictationModelFileAsset = {
  name: string;
  urls: readonly string[];
  bytes: number;
  sha256: string;
};

export type DictationModelManifest = {
  id: DictationLocalModelId;
  engine: 'sense-voice' | 'nemo-transducer' | 'whisper';
  repo: string;
  revision: string;
  files: readonly DictationModelFileAsset[];
  totalBytes: number;
};

/**
 * Pinned macOS `sherpa-onnx` v2.0.3 no-TTS shared runtime archives from official GitHub Releases.
 * Zero native dylibs or model weights are bundled in the TideHand `.app` / `.dmg` installer.
 */
export const DICTATION_RUNTIME_ARCHIVES: Readonly<Record<'arm64' | 'x64', DictationRuntimeArchiveAsset>> = {
  arm64: {
    id: 'sherpa-onnx-darwin-arm64',
    version: SHERPA_RUNTIME_VERSION,
    arch: 'arm64',
    urls: [
      `https://github.com/k2-fsa/sherpa-onnx/releases/download/v${SHERPA_RUNTIME_VERSION}/sherpa-onnx-v${SHERPA_RUNTIME_VERSION}-osx-arm64-shared-no-tts.tar.bz2`,
    ],
    bytes: 20_241_643,
    sha256: '611aee84500fbc8a1295c05c15afeefa74380602ddc1a212e8a703cfe76981fd',
    expandedLimit: 180 * 1024 * 1024,
    rootPrefix: `sherpa-onnx-v${SHERPA_RUNTIME_VERSION}-osx-arm64-shared-no-tts`,
    entryFile: 'bin/sherpa-onnx-offline',
    requiredFiles: ['bin/sherpa-onnx-offline', 'lib/libonnxruntime.dylib'],
  },
  x64: {
    id: 'sherpa-onnx-darwin-x64',
    version: SHERPA_RUNTIME_VERSION,
    arch: 'x64',
    urls: [
      `https://github.com/k2-fsa/sherpa-onnx/releases/download/v${SHERPA_RUNTIME_VERSION}/sherpa-onnx-v${SHERPA_RUNTIME_VERSION}-osx-x64-shared-no-tts.tar.bz2`,
    ],
    bytes: 22_792_603,
    sha256: 'd44a9a15dfd318e4db403676056fd89a4984b363dd466a74f130928eb62a325d',
    expandedLimit: 200 * 1024 * 1024,
    rootPrefix: `sherpa-onnx-v${SHERPA_RUNTIME_VERSION}-osx-x64-shared-no-tts`,
    entryFile: 'bin/sherpa-onnx-offline',
    requiredFiles: ['bin/sherpa-onnx-offline', 'lib/libonnxruntime.dylib'],
  },
};

function hfFileUrls(repo: string, revision: string, fileName: string): readonly string[] {
  return [
    `https://huggingface.co/${repo}/resolve/${revision}/${fileName}`,
    `https://hf-mirror.com/${repo}/resolve/${revision}/${fileName}`,
  ];
}

function buildModelManifest(params: {
  id: DictationLocalModelId;
  engine: DictationModelManifest['engine'];
  repo: string;
  revision: string;
  files: ReadonlyArray<{ name: string; bytes: number; sha256: string }>;
}): DictationModelManifest {
  const files: DictationModelFileAsset[] = params.files.map((file) => ({
    name: file.name,
    urls: hfFileUrls(params.repo, params.revision, file.name),
    bytes: file.bytes,
    sha256: file.sha256,
  }));
  return {
    id: params.id,
    engine: params.engine,
    repo: params.repo,
    revision: params.revision,
    files,
    totalBytes: files.reduce((sum, file) => sum + file.bytes, 0),
  };
}

/**
 * Immutable commit-pinned per-file offline ASR model manifests on HuggingFace,
 * paired with `hf-mirror.com` fallback verified against identical SHA-256 digests.
 */
export const DICTATION_MODEL_MANIFESTS: Readonly<Record<DictationLocalModelId, DictationModelManifest>> = {
  'sensevoice-small-int8': buildModelManifest({
    id: 'sensevoice-small-int8',
    engine: 'sense-voice',
    repo: 'csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09',
    revision: '355f4d4884d8afd08aef04b9007a8556d7b463b2',
    files: [
      {
        name: 'model.int8.onnx',
        bytes: 237_115_547,
        sha256: '12ca1a2ae7ecf3e0019ef2822307ee0b5cadc9196569e379b4c4026f8205276d',
      },
      {
        name: 'tokens.txt',
        bytes: 315_894,
        sha256: 'f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc',
      },
    ],
  }),
  'parakeet-tdt-0.6b-v3': buildModelManifest({
    id: 'parakeet-tdt-0.6b-v3',
    engine: 'nemo-transducer',
    repo: 'csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8',
    revision: 'ed5d745623472f97cfc2e6c2916ee248798fc5a8',
    files: [
      {
        name: 'encoder.int8.onnx',
        bytes: 652_282_294,
        sha256: '1afbe69c1ffdabee94755f42e4daf1d93549131a3da11356bda84fcef0f2c479',
      },
      {
        name: 'decoder.int8.onnx',
        bytes: 11_845_274,
        sha256: '0222a86147299d4dee90edf95b6d13827edb42ad8b7c9cf0b2582f030937c0b5',
      },
      {
        name: 'joiner.int8.onnx',
        bytes: 6_355_277,
        sha256: 'cbd02f3696e9944970111fb439d9c3fd365a80374565f13f2b9c7007d253fc98',
      },
      {
        name: 'tokens.txt',
        bytes: 93_939,
        sha256: 'd58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d',
      },
    ],
  }),
  'whisper-turbo-int8': buildModelManifest({
    id: 'whisper-turbo-int8',
    engine: 'whisper',
    repo: 'csukuangfj/sherpa-onnx-whisper-turbo',
    revision: '2ca6ff69fc878651b770880507669577ac41c2ff',
    files: [
      {
        name: 'turbo-encoder.int8.onnx',
        bytes: 674_716_297,
        sha256: 'b02dcdf54f348741e93fe732b67d933c8dcb6735655f710640143081db38878b',
      },
      {
        name: 'turbo-decoder.onnx',
        bytes: 636_209_532,
        sha256: 'b24db5d90fa230c5eaa6b823d74862ced9e0d1dc3e01ec46601968e8db0e09ec',
      },
      {
        name: 'turbo-tokens.txt',
        bytes: 816_730,
        sha256: 'b34b360dbb493e781e479794586d661700670d65564001f23024971d1f2fa126',
      },
    ],
  }),
};

export function resolveRuntimeArchiveAsset(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): DictationRuntimeArchiveAsset | null {
  if (platform !== 'darwin') return null;
  if (arch === 'arm64') return DICTATION_RUNTIME_ARCHIVES.arm64;
  if (arch === 'x64') return DICTATION_RUNTIME_ARCHIVES.x64;
  return null;
}

const EXACT_ALLOWED_HOSTS = new Set([
  'github.com',
  'huggingface.co',
  'hf-mirror.com',
]);

const SUFFIX_ALLOWED_HOSTS = [
  '.githubusercontent.com',
  '.hf.co',
  '.huggingface.co',
  '.hf-mirror.com',
] as const;

export function isAllowedDictationDownloadHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  if (EXACT_ALLOWED_HOSTS.has(normalized)) return true;
  return SUFFIX_ALLOWED_HOSTS.some((suffix) => normalized.endsWith(suffix));
}
