import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { translateForShared } from '@tidehand/i18n/shared';
import type { HostError } from '../../shared/host';
import { DICTATION_LOCAL_MODELS } from '../../shared/dictation';
import { extractVerifiedTarBz2, streamDownloadFile } from './dictation/downloader';
import { createLocalDictationAssets } from './dictation/local-assets';
import { buildSherpaCliArgs, parseSherpaOutput } from './dictation/local-worker';
import {
  DICTATION_MODEL_MANIFESTS,
  DICTATION_RUNTIME_ARCHIVES,
  isAllowedDictationDownloadHost,
  type DictationModelManifest,
  type DictationRuntimeArchiveAsset,
} from './dictation/manifest';

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

test('Dictation manifests stay synchronized with localized descriptors and strict host allowlist', () => {
  const tZh = translateForShared('zh-CN');
  for (const descriptor of DICTATION_LOCAL_MODELS) {
    assert.ok(tZh(descriptor.summaryKey).trim().length > 0, `Missing zh-CN summary for ${descriptor.id}`);
    assert.ok(tZh(descriptor.languagesKey).trim().length > 0, `Missing zh-CN languages for ${descriptor.id}`);
    const manifest = DICTATION_MODEL_MANIFESTS[descriptor.id];
    assert.ok(manifest, `Missing manifest for ${descriptor.id}`);
    assert.equal(descriptor.downloadBytes, manifest.totalBytes, `Byte count mismatch for ${descriptor.id}`);
    for (const file of manifest.files) {
      assert.equal(file.sha256.length, 64, `Invalid sha256 length for ${descriptor.id}/${file.name}`);
      assert.ok(file.urls.length >= 2, `Expected primary + mirror fallback URLs for ${descriptor.id}/${file.name}`);
      assert.ok(file.urls[0]!.startsWith('https://huggingface.co/'));
      assert.ok(file.urls[1]!.startsWith('https://hf-mirror.com/'));
    }
  }

  assert.equal(DICTATION_RUNTIME_ARCHIVES.arm64.sha256.length, 64);
  assert.equal(DICTATION_RUNTIME_ARCHIVES.x64.sha256.length, 64);

  assert.equal(isAllowedDictationDownloadHost('github.com'), true);
  assert.equal(isAllowedDictationDownloadHost('release-assets.githubusercontent.com'), true);
  assert.equal(isAllowedDictationDownloadHost('huggingface.co'), true);
  assert.equal(isAllowedDictationDownloadHost('us.aws.cdn.hf.co'), true);
  assert.equal(isAllowedDictationDownloadHost('hf-mirror.com'), true);
  assert.equal(isAllowedDictationDownloadHost('evil.example.com'), false);
  assert.equal(isAllowedDictationDownloadHost('github.com.evil.com'), false);
});

test('Dictation downloader follows redirects, falls back to mirror on 404/503, resumes verified files, and logs diagnostics', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-dict-dl-root-'));
  const fixture = mkdtempSync(join(tmpdir(), 'tidehand-dict-dl-fix-'));

  const rtPrefix = 'sherpa-onnx-v2.0.3-osx-arm64-shared-no-tts';
  const rtDir = join(fixture, rtPrefix);
  mkdirSync(join(rtDir, 'bin'), { recursive: true });
  mkdirSync(join(rtDir, 'lib'), { recursive: true });
  writeFileSync(join(rtDir, 'bin', 'sherpa-onnx-offline'), '#!/bin/sh\necho "usage: --tokens --sense-voice-model"\n', {
    mode: 0o755,
  });
  writeFileSync(join(rtDir, 'lib', 'libonnxruntime.dylib'), Buffer.from('fake-ort-dylib'));
  const archivePath = join(fixture, 'rt.tar.bz2');
  execFileSync('/usr/bin/tar', ['-cjf', archivePath, '-C', fixture, rtPrefix]);
  const rtBuf = readFileSync(archivePath);

  const modelBuf = Buffer.from('verified-sensevoice-onnx-bytes-0123456789');
  const tokensBuf = Buffer.from('<blk> 0\n你好 1\n');
  const requests: string[] = [];

  const server = createServer((req, res) => {
    const reqUrl = req.url ?? '/';
    requests.push(reqUrl);
    if (reqUrl === '/rt-redirect') {
      res.writeHead(302, { Location: '/rt-final.tar.bz2' });
      res.end();
      return;
    }
    if (reqUrl === '/rt-final.tar.bz2') {
      res.writeHead(200, { 'Content-Length': String(rtBuf.byteLength) });
      res.end(rtBuf);
      return;
    }
    if (reqUrl === '/primary/model.int8.onnx') {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    if (reqUrl === '/mirror/model.int8.onnx') {
      res.writeHead(200, { 'Content-Length': String(modelBuf.byteLength) });
      res.end(modelBuf);
      return;
    }
    if (reqUrl === '/primary/tokens.txt') {
      res.writeHead(200, { 'Content-Length': String(tokensBuf.byteLength) });
      res.end(tokensBuf);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const base = `http://127.0.0.1:${addr.port}`;

  const runtimeAsset: DictationRuntimeArchiveAsset = {
    id: 'sherpa-onnx-darwin-arm64',
    version: '2.0.3',
    arch: 'arm64',
    urls: [`${base}/rt-redirect`],
    bytes: rtBuf.byteLength,
    sha256: sha256(rtBuf),
    expandedLimit: 5 * 1024 * 1024,
    rootPrefix: rtPrefix,
    entryFile: 'bin/sherpa-onnx-offline',
    requiredFiles: ['bin/sherpa-onnx-offline', 'lib/libonnxruntime.dylib'],
  };

  const modelManifest: DictationModelManifest = {
    id: 'sensevoice-small-int8',
    engine: 'sense-voice',
    repo: 'test/sensevoice',
    revision: 'rev1',
    files: [
      {
        name: 'model.int8.onnx',
        urls: [`${base}/primary/model.int8.onnx`, `${base}/mirror/model.int8.onnx`],
        bytes: modelBuf.byteLength,
        sha256: sha256(modelBuf),
      },
      {
        name: 'tokens.txt',
        urls: [`${base}/primary/tokens.txt`],
        bytes: tokensBuf.byteLength,
        sha256: sha256(tokensBuf),
      },
    ],
    totalBytes: modelBuf.byteLength + tokensBuf.byteLength,
  };

  try {
    const assets = createLocalDictationAssets(root, {
      fetchRuntime: (url, init) => fetch(url, init),
      runtimeAssetOverride: runtimeAsset,
      modelManifestsOverride: { 'sensevoice-small-int8': modelManifest },
      allowCustomHosts: true,
    });

    const stages: string[] = [];
    const installed = await assets.installLocalModel('sensevoice-small-int8', {
      onProgress: () => {
        const s = assets.getStatus(false).downloading?.stage;
        if (s && stages[stages.length - 1] !== s) stages.push(s);
      },
    });

    assert.equal(installed.runtimeInstalled, true);
    assert.deepEqual(installed.installedModels, ['sensevoice-small-int8']);
    assert.ok(requests.includes('/rt-redirect'));
    assert.ok(requests.includes('/rt-final.tar.bz2'));
    assert.ok(requests.includes('/primary/model.int8.onnx'));
    assert.ok(requests.includes('/mirror/model.int8.onnx'));
    assert.ok(stages.includes('runtime'));
    assert.ok(stages.includes('extracting'));
    assert.ok(stages.includes('model'));

    const paths = assets.resolvePaths('sensevoice-small-int8');
    assert.ok(paths);
    assert.equal(existsSync(paths.runtimeBin), true);
    assert.equal(existsSync(paths.modelPath!), true);
    assert.equal(existsSync(paths.tokensPath), true);

    // Diagnostic log exists and records fallback event.
    assert.equal(existsSync(assets.logPath), true);
    const logContent = readFileSync(assets.logPath, 'utf8');
    assert.ok(logContent.includes('download_fallback'));
    assert.ok(logContent.includes('install_complete'));

    // Removing `tokens.txt` and re-installing resumes without re-downloading `model.int8.onnx`.
    rmSync(paths.tokensPath, { force: true });
    rmSync(join(paths.modelDir, 'installed.json'), { force: true });
    requests.length = 0;
    await assets.installLocalModel('sensevoice-small-int8');
    assert.equal(
      requests.includes('/mirror/model.int8.onnx'),
      false,
      'Already-verified model file should be skipped on resume',
    );
    assert.equal(requests.includes('/primary/tokens.txt'), true);
  } finally {
    server.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(fixture, { recursive: true, force: true });
  }
});

test('Dictation archive extractor rejects symlinks before unpacking and blocks disallowed hosts', async () => {
  const fixture = mkdtempSync(join(tmpdir(), 'tidehand-dict-evil-tar-'));
  const dest = mkdtempSync(join(tmpdir(), 'tidehand-dict-evil-dest-'));
  try {
    const pkg = join(fixture, 'bad-rt');
    mkdirSync(join(pkg, 'bin'), { recursive: true });
    symlinkSync('/etc/passwd', join(pkg, 'bin', 'sherpa-onnx-offline'));
    const badTar = join(fixture, 'bad.tar.bz2');
    execFileSync('/usr/bin/tar', ['-cjf', badTar, '-C', fixture, 'bad-rt']);

    await assert.rejects(
      () =>
        extractVerifiedTarBz2({
          archivePath: badTar,
          destinationDir: dest,
          asset: {
            rootPrefix: 'bad-rt',
            entryFile: 'bin/sherpa-onnx-offline',
            requiredFiles: ['bin/sherpa-onnx-offline'],
            expandedLimit: 1024 * 1024,
          },
        }),
      (err: HostError) => err.code === 'DICTATION_EXTRACT_FAILED',
    );

    await assert.rejects(
      () =>
        streamDownloadFile({
          urls: ['https://untrusted.example.com/file.onnx'],
          destination: join(dest, 'file.onnx'),
          stage: 'model',
          assetId: 'test',
          fileName: 'file.onnx',
          fetchRuntime: async () => new Response('nope', { status: 200 }),
        }),
      (err: HostError) => err.code === 'DICTATION_DOWNLOAD_SOURCE',
    );
  } finally {
    rmSync(fixture, { recursive: true, force: true });
    rmSync(dest, { recursive: true, force: true });
  }
});

test('Sherpa CLI builder supports all three model families and parses stderr JSON output', () => {
  const svArgs = buildSherpaCliArgs({
    paths: {
      runtimeBin: '/rt/bin/sherpa-onnx-offline',
      runtimeLibDir: '/rt/lib',
      modelDir: '/m/sv',
      modelPath: '/m/sv/model.int8.onnx',
      tokensPath: '/m/sv/tokens.txt',
    },
    modelId: 'sensevoice-small-int8',
    language: 'auto',
    wavPath: '/tmp/in.wav',
    numThreads: 4,
  });
  assert.ok(svArgs.includes('--sense-voice-model=/m/sv/model.int8.onnx'));
  assert.ok(svArgs.includes('--sense-voice-use-itn=true'));
  assert.ok(svArgs.includes('--sense-voice-language=auto'));

  const pkArgs = buildSherpaCliArgs({
    paths: {
      runtimeBin: '/rt/bin/sherpa-onnx-offline',
      runtimeLibDir: '/rt/lib',
      modelDir: '/m/pk',
      encoderPath: '/m/pk/encoder.int8.onnx',
      decoderPath: '/m/pk/decoder.int8.onnx',
      joinerPath: '/m/pk/joiner.int8.onnx',
      tokensPath: '/m/pk/tokens.txt',
    },
    modelId: 'parakeet-tdt-0.6b-v3',
    language: 'en',
    wavPath: '/tmp/in.wav',
    numThreads: 4,
  });
  assert.ok(pkArgs.includes('--encoder=/m/pk/encoder.int8.onnx'));
  assert.ok(pkArgs.includes('--decoder=/m/pk/decoder.int8.onnx'));
  assert.ok(pkArgs.includes('--joiner=/m/pk/joiner.int8.onnx'));
  assert.ok(pkArgs.includes('--model-type=nemo_transducer'));

  const whArgs = buildSherpaCliArgs({
    paths: {
      runtimeBin: '/rt/bin/sherpa-onnx-offline',
      runtimeLibDir: '/rt/lib',
      modelDir: '/m/wh',
      encoderPath: '/m/wh/turbo-encoder.int8.onnx',
      decoderPath: '/m/wh/turbo-decoder.onnx',
      tokensPath: '/m/wh/turbo-tokens.txt',
    },
    modelId: 'whisper-turbo-int8',
    language: 'zh',
    wavPath: '/tmp/in.wav',
    numThreads: 4,
  });
  assert.ok(whArgs.includes('--whisper-encoder=/m/wh/turbo-encoder.int8.onnx'));
  assert.ok(whArgs.includes('--whisper-decoder=/m/wh/turbo-decoder.onnx'));
  assert.ok(whArgs.includes('--model-type=whisper'));
  assert.ok(whArgs.includes('--whisper-language=zh'));

  // Real sherpa-onnx-offline prints JSON result on stderr.
  const parsed = parseSherpaOutput(
    '',
    '/tmp/in.wav\n{"lang": "<|zh|>", "emotion": "<|NEUTRAL|>", "text": "你好，这是本地离线语音测试。"}\n----\nElapsed seconds: 0.12',
  );
  assert.equal(parsed, '你好，这是本地离线语音测试。');
});
