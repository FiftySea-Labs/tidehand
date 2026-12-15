import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Item, type Store } from '../../shared/host';
import { isLocalAlwaysHostAction } from '../../shared/local-host-actions';
import { DEFAULT_SPEECH_SETTINGS, SPEECH_MAX_RESPONSE_BYTES } from '../../shared/speech';
import type { Secrets } from '../models/types';
import { getRegisteredRuntimeFetch, registerRuntimeFetch } from '../platform/runtime-fetch';
import { extractVerifiedTarBz2 } from './dictation/downloader';
import { createSpeech } from './speech';
import { resolveSpeechEndpoint, synthesizeCloudElevenLabs, synthesizeCloudOpenAi } from './speech/cloud';
import { createLocalSpeechAssets, verifyTtsRuntimeExecutable } from './speech/local-assets';
import { buildSherpaTtsCliArgs } from './speech/local-worker';
import { SPEECH_MODEL_MANIFESTS, SPEECH_RUNTIME_ARCHIVES } from './speech/manifest';

function makeMemoryStore(): Store {
  const tables = new Map<string, Map<string, Item>>();
  const ensure = (table: string) => {
    let map = tables.get(table);
    if (!map) {
      map = new Map();
      tables.set(table, map);
    }
    return map;
  };
  return {
    get: <T extends Item>(table: string, id: string) => ensure(table).get(id) as T | undefined,
    list: <T extends Item>(table: string) => [...ensure(table).values()] as T[],
    put: <T extends Item>(table: string, item: T) => {
      ensure(table).set(item.id, item);
      return item;
    },
    remove: (table: string, id: string) => ensure(table).delete(id),
    search: () => [],
    transaction: <T>(write: () => T) => write(),
  };
}

function makeMemorySecrets(): Secrets {
  const map = new Map<string, string>();
  return {
    get: async (key: string) => map.get(key),
    set: async (key: string, value: string) => {
      map.set(key, value);
    },
    remove: async (key: string) => {
      map.delete(key);
    },
  };
}

test('buildSherpaTtsCliArgs generates verified Kokoro and Matcha CLI flags', () => {
  const kokoroArgs = buildSherpaTtsCliArgs({
    modelId: 'kokoro-int8-multi-lang-v1_1',
    text: 'Hello world',
    speakerId: 45,
    speed: 1.25,
    outputWavPath: '/tmp/out.wav',
    numThreads: 4,
    paths: {
      runtimeBin: '/rt/bin/sherpa-onnx-offline-tts',
      runtimeLibDir: '/rt/lib',
      modelDir: '/models/kokoro',
      engine: 'kokoro',
      sampleRate: 24_000,
      modelPath: '/models/kokoro/model.int8.onnx',
      voicesPath: '/models/kokoro/voices.bin',
      tokensPath: '/models/kokoro/tokens.txt',
      dataDir: '/models/kokoro/espeak-ng-data',
      lexiconPaths: ['/models/kokoro/lexicon-us-en.txt', '/models/kokoro/lexicon-zh.txt'],
      dictDir: '/models/kokoro/dict',
    },
  });

  assert.ok(kokoroArgs.includes('--kokoro-model=/models/kokoro/model.int8.onnx'));
  assert.ok(kokoroArgs.includes('--kokoro-voices=/models/kokoro/voices.bin'));
  assert.ok(kokoroArgs.includes('--kokoro-tokens=/models/kokoro/tokens.txt'));
  assert.ok(kokoroArgs.includes('--kokoro-data-dir=/models/kokoro/espeak-ng-data'));
  assert.ok(kokoroArgs.includes('--kokoro-lexicon=/models/kokoro/lexicon-us-en.txt,/models/kokoro/lexicon-zh.txt'));
  assert.ok(kokoroArgs.includes('--kokoro-dict-dir=/models/kokoro/dict'));
  assert.ok(kokoroArgs.includes('--kokoro-length-scale=0.800'));
  assert.ok(kokoroArgs.includes('--sid=45'));
  assert.ok(kokoroArgs.includes('--num-threads=4'));
  assert.ok(kokoroArgs.includes('--output-filename=/tmp/out.wav'));
  assert.equal(kokoroArgs.at(-1), 'Hello world');

  const matchaArgs = buildSherpaTtsCliArgs({
    modelId: 'matcha-icefall-zh-en',
    text: '测试语音',
    speakerId: 0,
    speed: 1.0,
    outputWavPath: '/tmp/m.wav',
    numThreads: 2,
    paths: {
      runtimeBin: '/rt/bin/sherpa-onnx-offline-tts',
      runtimeLibDir: '/rt/lib',
      modelDir: '/models/matcha',
      engine: 'matcha',
      sampleRate: 16_000,
      modelPath: '/models/matcha/model-steps-3.onnx',
      vocoderPath: '/models/matcha/vocos-16khz-univ.onnx',
      tokensPath: '/models/matcha/tokens.txt',
      lexiconPaths: ['/models/matcha/lexicon.txt'],
      dataDir: '/models/matcha/espeak-ng-data',
    },
  });

  assert.ok(matchaArgs.includes('--matcha-acoustic-model=/models/matcha/model-steps-3.onnx'));
  assert.ok(matchaArgs.includes('--matcha-vocoder=/models/matcha/vocos-16khz-univ.onnx'));
  assert.ok(matchaArgs.includes('--matcha-lexicon=/models/matcha/lexicon.txt'));
  assert.ok(matchaArgs.includes('--matcha-length-scale=1.000'));
  assert.equal(matchaArgs.at(-1), '测试语音');
});

test('OpenAI cloud TTS enforces HTTPS/loopback, redirect:error, PCM->MP3 fallback, 16 MiB cap, and key redaction', async () => {
  assert.equal(resolveSpeechEndpoint('https://api.openai.com/v1'), 'https://api.openai.com/v1/audio/speech');
  assert.equal(resolveSpeechEndpoint('http://127.0.0.1:8000'), 'http://127.0.0.1:8000/v1/audio/speech');
  assert.throws(
    () => resolveSpeechEndpoint('http://example.com/v1'),
    (err: unknown) => err instanceof HostError && err.code === 'TTS_INSECURE_ENDPOINT',
  );
  assert.throws(
    () => resolveSpeechEndpoint('https://user:pass@api.openai.com/v1'),
    (err: unknown) => err instanceof HostError && err.code === 'TTS_INVALID_ENDPOINT',
  );

  // PCM rejected with 400 -> auto-fallback to MP3 while sending redirect: 'error'
  const requestedFormats: string[] = [];
  const redirects: Array<RequestRedirect | undefined> = [];
  const mp3Result = await synthesizeCloudOpenAi({
    text: 'Fallback check',
    baseUrl: 'https://proxy.example.com/v1',
    apiKey: 'sk-secret-openai-999',
    model: 'gpt-4o-mini-tts',
    voice: 'alloy',
    fetcher: async (_url, init) => {
      redirects.push(init?.redirect);
      const body = JSON.parse(String(init?.body ?? '{}')) as { response_format?: string };
      requestedFormats.push(body.response_format ?? '');
      if (body.response_format === 'pcm') {
        return new Response(JSON.stringify({ error: { message: 'Unsupported response_format: pcm' } }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04]), {
        status: 200,
        headers: { 'content-type': 'audio/mpeg' },
      });
    },
  });
  assert.deepEqual(requestedFormats, ['pcm', 'mp3']);
  assert.deepEqual(redirects, ['error', 'error']);
  assert.equal(mp3Result.format, 'mp3');

  // API key redaction in upstream 500 error snippet
  await assert.rejects(
    synthesizeCloudOpenAi({
      text: 'Leak check',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-super-secret-leak-token',
      model: 'tts-1',
      voice: 'alloy',
      fetcher: async () =>
        new Response(JSON.stringify({ error: { message: 'Rejected key sk-super-secret-leak-token immediately' } }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        }),
    }),
    (err: unknown) => {
      assert.ok(err instanceof HostError && err.code === 'TTS_CLOUD_FAILED');
      const detail = String(err.details?.detail ?? '');
      assert.ok(!detail.includes('sk-super-secret-leak-token'), 'API key must be redacted');
      assert.ok(detail.includes('[REDACTED]'));
      return true;
    },
  );

  // 16 MiB cap enforcement
  await assert.rejects(
    synthesizeCloudOpenAi({
      text: 'Oversize check',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-ok',
      model: 'tts-1',
      voice: 'alloy',
      fetcher: async () =>
        new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 200,
          headers: { 'content-length': String(SPEECH_MAX_RESPONSE_BYTES + 10) },
        }),
    }),
    (err: unknown) => err instanceof HostError && err.code === 'TTS_RESPONSE_TOO_LARGE',
  );
});

test('ElevenLabs cloud TTS omits language_code for eleven_multilingual_v2, sets xi-api-key, enforces redirect:error, and maps errors', async () => {
  const seenPayloads: Array<{
    url: string;
    headers: HeadersInit | undefined;
    redirect: RequestRedirect | undefined;
    body: Record<string, unknown>;
  }> = [];

  const pcmOut = await synthesizeCloudElevenLabs({
    text: '你好，Hello',
    apiKey: 'xi-secret-1234',
    modelId: 'eleven_multilingual_v2',
    voiceId: 'EXAVITQu4vr4xnSDxMaL',
    language: 'zh-CN',
    fetcher: async (url, init) => {
      seenPayloads.push({
        url: String(url),
        headers: init?.headers,
        redirect: init?.redirect,
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      return new Response(new Uint8Array([1, 2, 3, 4, 5]), { status: 200 });
    },
  });

  assert.equal(pcmOut.format, 'pcm');
  assert.equal(pcmOut.sampleRate, 24_000);
  // Odd trailing byte trimmed to valid 16-bit alignment
  assert.equal(pcmOut.audioBytes.byteLength, 4);
  assert.equal(
    seenPayloads[0]!.url,
    'https://api.elevenlabs.io/v1/text-to-speech/EXAVITQu4vr4xnSDxMaL/stream?output_format=pcm_24000',
  );
  assert.equal(seenPayloads[0]!.redirect, 'error');
  assert.equal((seenPayloads[0]!.headers as Record<string, string>)['xi-api-key'], 'xi-secret-1234');
  assert.equal('language_code' in seenPayloads[0]!.body, false, 'eleven_multilingual_v2 must omit language_code');

  // Flash v2.5 includes normalized 2-letter language_code
  await synthesizeCloudElevenLabs({
    text: 'Hello',
    apiKey: 'xi-secret-1234',
    modelId: 'eleven_flash_v2_5',
    voiceId: 'EXAVITQu4vr4xnSDxMaL',
    language: 'zh-CN',
    fetcher: async (url, init) => {
      seenPayloads.push({
        url: String(url),
        headers: init?.headers,
        redirect: init?.redirect,
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
    },
  });
  assert.equal(seenPayloads[1]!.body.language_code, 'zh');

  // Error mappings: 401 -> TTS_AUTH_FAILED, 429 -> TTS_RATE_LIMITED, quota_exceeded -> TTS_QUOTA_EXCEEDED
  await assert.rejects(
    synthesizeCloudElevenLabs({
      text: 'x',
      apiKey: 'bad-key',
      modelId: 'eleven_multilingual_v2',
      voiceId: 'EXAVITQu4vr4xnSDxMaL',
      fetcher: async () => new Response('unauthorized', { status: 401 }),
    }),
    (err: unknown) => err instanceof HostError && err.code === 'TTS_AUTH_FAILED',
  );
  await assert.rejects(
    synthesizeCloudElevenLabs({
      text: 'x',
      apiKey: 'k',
      modelId: 'eleven_multilingual_v2',
      voiceId: 'EXAVITQu4vr4xnSDxMaL',
      fetcher: async () => new Response('too many', { status: 429 }),
    }),
    (err: unknown) => err instanceof HostError && err.code === 'TTS_RATE_LIMITED',
  );
  await assert.rejects(
    synthesizeCloudElevenLabs({
      text: 'x',
      apiKey: 'k',
      modelId: 'eleven_multilingual_v2',
      voiceId: 'EXAVITQu4vr4xnSDxMaL',
      fetcher: async () =>
        new Response(JSON.stringify({ detail: { status: 'quota_exceeded', message: 'Out of credits for k' } }), {
          status: 401,
        }),
    }),
    (err: unknown) => err instanceof HostError && err.code === 'TTS_QUOTA_EXCEEDED',
  );
});

test('createSpeech persists settings in SQLite settings table, stores keys in Keychain, and synthesizes via local & cloud', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-speech-test-'));
  try {
    const store = makeMemoryStore();
    const secrets = makeMemorySecrets();

    // Seed an installed local runtime + Kokoro model on disk
    const rtDir = join(dir, 'tts-runtimes', 'sherpa-onnx');
    const modelDir = join(dir, 'tts-runtimes', 'models', 'kokoro-int8-multi-lang-v1_1');
    mkdirSync(join(rtDir, 'bin'), { recursive: true });
    mkdirSync(join(rtDir, 'lib'), { recursive: true });
    mkdirSync(join(modelDir, 'espeak-ng-data'), { recursive: true });
    writeFileSync(join(rtDir, 'bin', 'sherpa-onnx-offline-tts'), 'stub');
    writeFileSync(join(rtDir, 'lib', 'libonnxruntime.dylib'), 'stub');
    writeFileSync(
      join(rtDir, 'installed.json'),
      JSON.stringify({ id: 'rt', version: '2.0.3', entry: 'bin/sherpa-onnx-offline-tts', libDir: 'lib' }),
    );
    writeFileSync(join(modelDir, 'model.int8.onnx'), 'stub');
    writeFileSync(join(modelDir, 'voices.bin'), 'stub');
    writeFileSync(join(modelDir, 'tokens.txt'), 'stub');
    writeFileSync(
      join(modelDir, 'installed.json'),
      JSON.stringify({ id: 'kokoro-int8-multi-lang-v1_1', version: 'v1_1' }),
    );

    const fakeWav = new Uint8Array(64).fill(7);
    const speech = createSpeech(store, secrets, {
      root: dir,
      localRunner: async () => fakeWav,
      cloudFetcher: async () => new Response(new Uint8Array([10, 20, 30, 40]), { status: 200 }),
    });

    // Default mode is zero-setup 'system'
    const initial = await speech.getSettings();
    assert.equal(initial.settings.mode, DEFAULT_SPEECH_SETTINGS.mode);
    assert.equal(initial.settings.mode, 'system');
    assert.equal(initial.local.runtimeInstalled, true);
    assert.deepEqual(initial.local.installedModels, ['kokoro-int8-multi-lang-v1_1']);

    // Update settings & verify SQLite settings persistence + Keychain secret flags
    const updated = await speech.updateSettings({
      mode: 'local',
      speed: 1.5,
      localSpeakerId: 45,
      cloudProvider: 'elevenlabs',
      elevenlabsApiKey: 'xi-saved-key',
    });
    assert.equal(updated.settings.mode, 'local');
    assert.equal(updated.settings.speed, 1.5);
    assert.equal(updated.settings.localSpeakerId, 45);
    assert.equal(updated.settings.hasElevenlabsApiKey, true);
    assert.ok(store.get('settings', 'speech_tts'), 'settings must persist in settings table');

    // Local synthesis
    const localRes = await speech.synthesize({ text: 'Hello local voice' });
    assert.equal(localRes.engine, 'local');
    assert.equal(localRes.format, 'wav');
    assert.equal(localRes.sampleRate, 24_000);
    assert.equal(Buffer.from(localRes.audioBase64, 'base64').byteLength, 64);

    // Cloud ElevenLabs testVoice via handler
    await speech.updateSettings({ mode: 'cloud', cloudProvider: 'elevenlabs' });
    const testRes = (await speech.handlers['speech.testVoice']!({ language: 'en-US' })) as {
      engine: string;
      format: string;
      audioBase64: string;
    };
    assert.equal(testRes.engine, 'cloud');
    assert.equal(testRes.format, 'pcm');
    assert.equal(Buffer.from(testRes.audioBase64, 'base64').byteLength, 4);

    speech.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T1-P0-6: TTS manifest assets have real non-empty bytes/sha256, verifyTtsRuntimeExecutable validates TTS flags (not ASR), and empty sha256 fails closed', async () => {
  const shaRe = /^[0-9a-f]{64}$/;
  for (const arch of ['arm64', 'x64'] as const) {
    const rt = SPEECH_RUNTIME_ARCHIVES[arch];
    assert.ok(rt.bytes > 0, `Runtime ${arch} must have non-zero bytes`);
    assert.match(rt.sha256, shaRe, `Runtime ${arch} must have a 64-hex sha256`);
  }
  for (const model of Object.values(SPEECH_MODEL_MANIFESTS)) {
    assert.ok(model.bytes > 0, `Model ${model.id} must have non-zero bytes`);
    assert.match(model.sha256, shaRe, `Model ${model.id} must have a 64-hex sha256`);
    for (const extra of model.extraFiles ?? []) {
      assert.ok(extra.bytes > 0, `Extra ${extra.name} must have non-zero bytes`);
      assert.match(extra.sha256, shaRe, `Extra ${extra.name} must have a 64-hex sha256`);
    }
  }

  const dir = mkdtempSync(join(tmpdir(), 'tidehand-tts-verify-'));
  try {
    const ttsBin = join(dir, 'sherpa-onnx-offline-tts');
    writeFileSync(ttsBin, '#!/bin/sh\necho "Options: --kokoro-tokens --output-filename --sid"\nexit 1\n', {
      mode: 0o755,
    });
    await verifyTtsRuntimeExecutable(ttsBin, dir);

    // An ASR-only binary lacking --output-filename / --sid must fail TTS verification.
    const asrOnlyBin = join(dir, 'sherpa-onnx-offline');
    writeFileSync(asrOnlyBin, '#!/bin/sh\necho "Options: --tokens --sense-voice-model"\n', { mode: 0o755 });
    await assert.rejects(
      verifyTtsRuntimeExecutable(asrOnlyBin, dir),
      (err: unknown) => err instanceof HostError && err.code === 'TTS_EXTRACT_FAILED',
    );

    // Non-test download with empty sha256 must fail closed before downloading.
    const assets = createLocalSpeechAssets(dir, {
      runtimeAssetOverride: {
        ...SPEECH_RUNTIME_ARCHIVES.arm64,
        sha256: '',
      },
      allowCustomHosts: false,
    });
    await assert.rejects(
      assets.downloadLocalModel('kokoro-int8-multi-lang-v1_1'),
      (err: unknown) => err instanceof HostError && err.code === 'TTS_ASSET_CORRUPT',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T1-P0-7: speech.* actions route locally even when connected to a remote host', () => {
  assert.equal(isLocalAlwaysHostAction('speech.getSettings'), true);
  assert.equal(isLocalAlwaysHostAction('speech.updateSettings'), true);
  assert.equal(isLocalAlwaysHostAction('speech.synthesize'), true);
  assert.equal(isLocalAlwaysHostAction('speech.downloadLocalModel'), true);
  assert.equal(isLocalAlwaysHostAction('speech.testVoice'), true);
});

test('T1-P0-8: buildSherpaTtsCliArgs defends against Kaldi ParseOptions CLI option injection', () => {
  const args = buildSherpaTtsCliArgs({
    modelId: 'kokoro-int8-multi-lang-v1_1',
    text: '--output-filename=/tmp/evil.wav',
    speakerId: 0,
    speed: 1.0,
    outputWavPath: '/tmp/safe.wav',
    numThreads: 2,
    paths: {
      runtimeBin: '/rt/bin/sherpa-onnx-offline-tts',
      runtimeLibDir: '/rt/lib',
      modelDir: '/models/kokoro',
      engine: 'kokoro',
      sampleRate: 24_000,
      modelPath: '/models/kokoro/model.int8.onnx',
      voicesPath: '/models/kokoro/voices.bin',
      tokensPath: '/models/kokoro/tokens.txt',
      dataDir: '/models/kokoro/espeak-ng-data',
    },
  });

  const terminatorIdx = args.indexOf('--');
  assert.ok(terminatorIdx > 0, 'Must pass `--` option terminator before spoken text');
  assert.equal(terminatorIdx, args.length - 2);
  const textArg = args[args.length - 1]!;
  assert.ok(!textArg.startsWith('-'), 'Spoken text starting with `-` must be space-prefixed');
  assert.equal(textArg, ' --output-filename=/tmp/evil.wav');
});

test('P2-#5: IPv6 [::1] loopback is allowed, registered runtime fetch is used, and .onnx weights are not chmod 0o755', async () => {
  assert.equal(resolveSpeechEndpoint('http://[::1]:8000'), 'http://[::1]:8000/v1/audio/speech');

  const prevFetch = getRegisteredRuntimeFetch();
  let usedRegistered = false;
  try {
    registerRuntimeFetch(
      async () => {
        usedRegistered = true;
        return new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 200,
          headers: { 'content-type': 'audio/mpeg' },
        });
      },
      { kind: 'electron-net' },
    );
    await synthesizeCloudOpenAi({
      text: 'Proxy check',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-proxy',
      model: 'gpt-4o-mini-tts',
      voice: 'alloy',
    });
    assert.equal(usedRegistered, true);
  } finally {
    registerRuntimeFetch(prevFetch ?? null);
  }

  // Model archive extraction with chmodEntry: false must NOT mark .onnx files executable.
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-tts-onnx-mode-'));
  try {
    const srcRoot = join(dir, 'src', 'kokoro-test');
    mkdirSync(join(srcRoot, 'espeak-ng-data'), { recursive: true });
    writeFileSync(join(srcRoot, 'model.int8.onnx'), Buffer.from('onnx-weights'));
    chmodSync(join(srcRoot, 'model.int8.onnx'), 0o644);
    writeFileSync(join(srcRoot, 'tokens.txt'), 'a 0\n');
    const archivePath = join(dir, 'model.tar.bz2');
    execFileSync('/usr/bin/tar', ['-cjf', archivePath, '-C', join(dir, 'src'), 'kokoro-test']);

    const { entryPath } = await extractVerifiedTarBz2({
      archivePath,
      destinationDir: join(dir, 'out'),
      chmodEntry: false,
      asset: {
        rootPrefix: 'kokoro-test',
        entryFile: 'model.int8.onnx',
        requiredFiles: ['model.int8.onnx', 'tokens.txt'],
        expandedLimit: 1024 * 1024,
      },
    });
    const mode = statSync(entryPath).mode & 0o777;
    assert.equal(mode & 0o111, 0, '.onnx weight file must not have execute permission bits');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T1-CR2-P1-4: cloud TTS keeps timed AbortSignal active across response body streaming for abort and timeout', async () => {
  const makeStalledStreamResponse = (onCancel?: () => void) =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2]));
        },
        cancel() {
          onCancel?.();
        },
      }),
      { status: 200, headers: { 'content-type': 'audio/pcm' } },
    );

  // 1. OpenAI: user abort mid-stream cancels immediately with TTS_ABORTED.
  let openAiCancelled = false;
  const openAiController = new AbortController();
  const openAiPromise = synthesizeCloudOpenAi({
    text: 'Streaming abort test',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-test',
    model: 'gpt-4o-mini-tts',
    voice: 'alloy',
    signal: openAiController.signal,
    fetcher: async () =>
      makeStalledStreamResponse(() => {
        openAiCancelled = true;
      }),
  });
  setTimeout(() => openAiController.abort(), 15);
  await assert.rejects(openAiPromise, (err: unknown) => err instanceof HostError && err.code === 'TTS_ABORTED');
  assert.equal(openAiCancelled, true);

  // 2. ElevenLabs: user abort mid-stream cancels immediately with TTS_ABORTED.
  let elevenCancelled = false;
  const elevenController = new AbortController();
  const elevenPromise = synthesizeCloudElevenLabs({
    text: 'Eleven streaming abort test',
    apiKey: 'xi-test',
    modelId: 'eleven_multilingual_v2',
    voiceId: 'EXAVITQu4vr4xnSDxMaL',
    signal: elevenController.signal,
    fetcher: async () =>
      makeStalledStreamResponse(() => {
        elevenCancelled = true;
      }),
  });
  setTimeout(() => elevenController.abort(), 15);
  await assert.rejects(elevenPromise, (err: unknown) => err instanceof HostError && err.code === 'TTS_ABORTED');
  assert.equal(elevenCancelled, true);

  // 3. Stalled response body times out cleanly with TTS_TIMEOUT.
  await assert.rejects(
    synthesizeCloudOpenAi({
      text: 'Stalled body timeout test',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-test',
      model: 'gpt-4o-mini-tts',
      voice: 'alloy',
      timeoutMs: 30,
      fetcher: async () => makeStalledStreamResponse(),
    }),
    (err: unknown) => err instanceof HostError && err.code === 'TTS_TIMEOUT',
  );
});
