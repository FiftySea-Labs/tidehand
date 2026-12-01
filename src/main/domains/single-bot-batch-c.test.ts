import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { HostError, Models } from '../../shared/host';
import { downsampleFloat32ToPcm16, encodePcm16ToWav } from '../../shared/dictation';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createDomains } from './index';
import { createSideQuestion } from './side-question';
import { createDictation } from './dictation';
import { resolveTranscriptionEndpoint } from './dictation/cloud';
import type { DictationModelManifest, DictationRuntimeArchiveAsset } from './dictation/manifest';

function createMemorySecrets() {
  const map = new Map<string, string>();
  return {
    async get(id: string) {
      return map.get(id);
    },
    async set(id: string, value: string) {
      map.set(id, value);
    },
    async remove(id: string) {
      map.delete(id);
    },
  };
}

test('Stateless Side Question enforces zero tools, zero DB pollution, and BOT session isolation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-batch-c-sideq-'));
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, dir);

  let capturedToolCount = -1;
  let capturedSessionMode = '';
  let capturedPromptText = '';
  let toolBlockedCode = '';

  const models: Models = {
    handlers: {},
    execute: async (execution) => {
      capturedToolCount = execution.prepared.tools?.length ?? 0;
      capturedSessionMode = execution.prepared.sessionMode ?? '';
      capturedPromptText = execution.prepared.messages.map((m) => `${m.role}:${m.content}`).join('\n');
      try {
        await execution.callTool('att-1', 'call-1', 'read_file', { path: '/etc/passwd' });
      } catch (err) {
        toolBlockedCode = (err as HostError).code ?? '';
      }
      return { text: 'Use a 1px neutral divider and switch Inspector to overlay mode.' };
    },
  };
  runtime.configure(domains, models);

  try {
    const botA = domains.handlers['bots.save']({ name: 'Atlas', role: 'Architecture advisor' }) as { id: string };
    const botB = domains.handlers['bots.save']({ name: 'Quill', role: 'Writer' }) as { id: string };
    const sessionA = domains.handlers['conversations.create']({ botId: botA.id, title: 'Layout review' }) as {
      id: string;
    };
    const sessionB = domains.handlers['conversations.create']({ botId: botB.id, title: 'Other bot chat' }) as {
      id: string;
    };

    // Seed normal, deleted, and compaction messages in sessionA.
    store.put('messages', {
      id: 'm1',
      botId: botA.id,
      sessionId: sessionA.id,
      seq: 1,
      role: 'user',
      text: 'Should we keep 3 columns max?',
      createdAt: 100,
    });
    store.put('messages', {
      id: 'm2',
      botId: botA.id,
      sessionId: sessionA.id,
      seq: 2,
      role: 'assistant',
      text: 'Yes, AGENTS.md requires calm 3-column discipline.',
      createdAt: 200,
    });
    store.put('messages', {
      id: 'm3',
      botId: botA.id,
      sessionId: sessionA.id,
      seq: 3,
      role: 'user',
      text: 'SECRET_DELETED_TEXT',
      deleted: true,
      createdAt: 300,
    });
    store.put('messages', {
      id: 'm4',
      botId: botA.id,
      sessionId: sessionA.id,
      seq: 4,
      role: 'system',
      kind: 'compaction',
      text: 'Compaction boundary',
      createdAt: 400,
    });

    const beforeMessageCount = store.list('messages').length;
    const beforeRunCount = store.list('runs').length;

    const sideQuestion = createSideQuestion(store, models);
    const res = await sideQuestion.ask({
      botId: botA.id,
      sessionId: sessionA.id,
      quote: 'AGENTS.md requires calm 3-column discipline.',
      question: 'How does split view stay within 3 columns?',
      earlier: [{ question: 'What is the threshold?', answer: '1040px main width.' }],
    });

    assert.equal(capturedToolCount, 0);
    assert.equal(capturedSessionMode, 'new_ephemeral');
    assert.equal(toolBlockedCode, 'SIDE_QUESTION_TOOLS_DISABLED');
    assert.ok(capturedPromptText.includes('Should we keep 3 columns max?'));
    assert.ok(capturedPromptText.includes('1040px main width.'));
    assert.ok(!capturedPromptText.includes('SECRET_DELETED_TEXT'));
    assert.ok(res.answer.includes('1px neutral divider'));

    // Zero writes to main database tables.
    assert.equal(store.list('messages').length, beforeMessageCount);
    assert.equal(store.list('runs').length, beforeRunCount);

    // Cross-BOT sessionId spoofing is rejected.
    await assert.rejects(
      () => sideQuestion.ask({ botId: botA.id, sessionId: sessionB.id, question: 'Leak?' }),
      (err: HostError) => err.code === 'SESSION_NOT_FOUND',
    );
  } finally {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Voice dictation cloud track uploads WAV multipart, keeps keys secret, and enforces polish guard', async () => {
  // 1. WAV encoding & endpoint validation
  const pcm = downsampleFloat32ToPcm16(new Float32Array([0, 0.5, -0.5, 0.25, 0, -0.25]), 48_000, 16_000);
  assert.equal(pcm.length, 2);
  const wav = encodePcm16ToWav(new Uint8Array(pcm.buffer), 16_000);
  assert.equal(Buffer.from(wav.subarray(0, 4)).toString('ascii'), 'RIFF');
  assert.equal(Buffer.from(wav.subarray(8, 12)).toString('ascii'), 'WAVE');
  assert.equal(wav.byteLength, 44 + pcm.byteLength);

  assert.equal(
    resolveTranscriptionEndpoint('https://api.openai.com/v1'),
    'https://api.openai.com/v1/audio/transcriptions',
  );
  assert.equal(resolveTranscriptionEndpoint('http://127.0.0.1:8080'), 'http://127.0.0.1:8080/v1/audio/transcriptions');
  assert.throws(
    () => resolveTranscriptionEndpoint('http://evil.example.com/v1'),
    (err: HostError) => err.code === 'DICTATION_INSECURE_ENDPOINT',
  );

  // 2. Loopback mock OpenAI-compatible STT server
  let receivedAuth = '';
  let receivedBody = '';
  const server = createServer((req, res) => {
    receivedAuth = req.headers.authorization ?? '';
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      receivedBody = Buffer.concat(chunks).toString('latin1');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ text: '嗯帮我查一下今天的 PR 进度' }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;

  const dir = mkdtempSync(join(tmpdir(), 'tidehand-batch-c-dict-cloud-'));
  const store = openWorkspace(dir);
  const secrets = createMemorySecrets();
  let polishSawZeroTools = false;
  const models: Models = {
    handlers: {},
    execute: async (execution) => {
      polishSawZeroTools =
        (execution.prepared.tools?.length ?? 0) === 0 && execution.prepared.sessionMode === 'new_ephemeral';
      return { text: '帮我查一下今天的 PR 进度。' };
    },
  };

  try {
    const dictation = createDictation(store, secrets, models, { root: dir });
    const saved = await dictation.saveConfig({
      mode: 'cloud',
      cloudSource: 'custom',
      cloudBaseUrl: baseUrl,
      cloudModel: 'whisper-large-v3-turbo',
      customApiKey: 'sk-voice-secret-123',
      language: 'zh',
      polishEnabled: true,
    });
    assert.equal(saved.config.hasCustomApiKey, true);
    assert.equal('customApiKey' in saved.config, false);

    const pcmBase64 = Buffer.from(new Int16Array(320).buffer).toString('base64');
    const result = await dictation.transcribe({ pcm16Base64: pcmBase64, sampleRate: 16_000 });
    assert.equal(receivedAuth, 'Bearer sk-voice-secret-123');
    assert.ok(receivedBody.includes('whisper-large-v3-turbo'));
    assert.ok(receivedBody.includes('RIFF'));
    assert.equal(result.engine, 'cloud');
    assert.equal(result.rawText, '嗯帮我查一下今天的 PR 进度');
    assert.equal(result.text, '帮我查一下今天的 PR 进度。');
    assert.equal(result.polished, true);
    assert.equal(polishSawZeroTools, true);

    dictation.close();
  } finally {
    server.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Voice dictation local track installs on-demand with SHA-256 verification and auto-unloads worker after idle', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-batch-c-dict-local-'));
  const fixtureDir = mkdtempSync(join(tmpdir(), 'tidehand-batch-c-dict-fixture-'));
  const store = openWorkspace(dir);
  const secrets = createMemorySecrets();
  const models: Models = { handlers: {}, execute: async () => ({ text: '' }) };

  // Build a real `.tar.bz2` runtime archive with an executable mock `sherpa-onnx-offline` binary.
  const rtRootName = 'sherpa-onnx-v2.0.3-osx-arm64-shared-no-tts';
  const rtRoot = join(fixtureDir, rtRootName);
  mkdirSync(join(rtRoot, 'bin'), { recursive: true });
  mkdirSync(join(rtRoot, 'lib'), { recursive: true });
  const mockBin = join(rtRoot, 'bin', 'sherpa-onnx-offline');
  writeFileSync(mockBin, '#!/bin/sh\necho "--tokens --sense-voice-model"\n', { mode: 0o755 });
  chmodSync(mockBin, 0o755);
  writeFileSync(join(rtRoot, 'lib', 'libonnxruntime.dylib'), Buffer.from('mock-dylib'));
  const runtimeTarPath = join(fixtureDir, 'runtime.tar.bz2');
  execFileSync('/usr/bin/tar', ['-cjf', runtimeTarPath, '-C', fixtureDir, rtRootName]);
  const runtimeBytes = readFileSync(runtimeTarPath);
  const runtimeSha = createHash('sha256').update(runtimeBytes).digest('hex');

  const modelBytes = Buffer.from('mock-sensevoice-small-int8-weights');
  const tokensBytes = Buffer.from('<blk> 0\nhello 1\n');
  const modelSha = createHash('sha256').update(modelBytes).digest('hex');
  const tokensSha = createHash('sha256').update(tokensBytes).digest('hex');

  const runtimeOverride: DictationRuntimeArchiveAsset = {
    id: 'sherpa-onnx-darwin-arm64',
    version: '2.0.3',
    arch: 'arm64',
    urls: ['https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.3/runtime.tar.bz2'],
    bytes: runtimeBytes.byteLength,
    sha256: runtimeSha,
    expandedLimit: 10 * 1024 * 1024,
    rootPrefix: rtRootName,
    entryFile: 'bin/sherpa-onnx-offline',
    requiredFiles: ['bin/sherpa-onnx-offline', 'lib/libonnxruntime.dylib'],
  };

  const modelManifestOverride: DictationModelManifest = {
    id: 'sensevoice-small-int8',
    engine: 'sense-voice',
    repo: 'csukuangfj/mock-sensevoice',
    revision: 'test-rev',
    files: [
      {
        name: 'model.int8.onnx',
        urls: ['https://huggingface.co/csukuangfj/mock-sensevoice/resolve/test-rev/model.int8.onnx'],
        bytes: modelBytes.byteLength,
        sha256: modelSha,
      },
      {
        name: 'tokens.txt',
        urls: ['https://huggingface.co/csukuangfj/mock-sensevoice/resolve/test-rev/tokens.txt'],
        bytes: tokensBytes.byteLength,
        sha256: tokensSha,
      },
    ],
    totalBytes: modelBytes.byteLength + tokensBytes.byteLength,
  };

  try {
    let sawWavExists = false;
    const dictation = createDictation(store, secrets, models, {
      root: dir,
      idleMs: 80,
      assetOptions: {
        runtimeAssetOverride: runtimeOverride,
        modelManifestsOverride: { 'sensevoice-small-int8': modelManifestOverride },
      },
      fetchAsset: async (url) => {
        if (url.endsWith('tokens.txt')) return tokensBytes;
        if (url.endsWith('model.int8.onnx')) return modelBytes;
        return runtimeBytes;
      },
      localRunner: async ({ wavPath, modelId }) => {
        sawWavExists = existsSync(wavPath);
        assert.equal(modelId, 'sensevoice-small-int8');
        return '测试 SenseVoice 中英混说识别成功';
      },
    });

    await dictation.saveConfig({ mode: 'local', localModelId: 'sensevoice-small-int8', language: 'auto' });

    // Before on-demand download, transcribe fails clearly with DICTATION_LOCAL_NOT_INSTALLED.
    await assert.rejects(
      () => dictation.transcribe({ pcm16Base64: Buffer.from(new Int16Array(160).buffer).toString('base64') }),
      (err: HostError) => err.code === 'DICTATION_LOCAL_NOT_INSTALLED',
    );

    // Tampered SHA-256 is rejected before writing marker.
    await assert.rejects(
      () => dictation.installLocal('sensevoice-small-int8', { expectedRuntimeSha256: 'deadbeef'.repeat(8) }),
      (err: HostError) => err.code === 'DICTATION_ASSET_CORRUPT',
    );

    // Valid SHA-256 installs runtime & model cleanly into <root>/dictation-runtimes/.
    const status = await dictation.installLocal('sensevoice-small-int8', {
      expectedRuntimeSha256: runtimeSha,
      expectedModelSha256: modelSha,
    });
    assert.equal(status.runtimeInstalled, true);
    assert.deepEqual(status.installedModels, ['sensevoice-small-int8']);

    // Transcribe warms isolated worker, returns transcript, and auto-unloads after idle timeout.
    const out = await dictation.transcribe({ pcm16Base64: Buffer.from(new Int16Array(320).buffer).toString('base64') });
    assert.equal(sawWavExists, true);
    assert.equal(out.engine, 'local');
    assert.equal(out.text, '测试 SenseVoice 中英混说识别成功');
    assert.equal(dictation.isWorkerRunning(), true);

    await new Promise((resolve) => setTimeout(resolve, 140));
    assert.equal(dictation.isWorkerRunning(), false);

    // Removing local files clears disk footprint cleanly.
    const afterRemove = dictation.removeLocal();
    assert.equal(afterRemove.runtimeInstalled, false);
    assert.deepEqual(afterRemove.installedModels, []);
    dictation.close();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(fixtureDir, { recursive: true, force: true });
  }
});
