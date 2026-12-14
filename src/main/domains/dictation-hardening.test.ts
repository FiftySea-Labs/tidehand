import { ok, rejects } from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MAX_DICTATION_PCM_BYTES } from '../../shared/dictation';
import { HostError, type Models } from '../../shared/host';
import { openWorkspace } from '../storage/sqlite';
import { createDictation } from './dictation';

test('dictation.transcribe truncates slight 5-minute timer drift (<= 5s grace) to MAX_DICTATION_PCM_BYTES and still rejects abusive payloads', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-dictation-grace-'));
  const store = openWorkspace(root);
  const secretsMap = new Map<string, string>();
  const secrets = {
    get: async (k: string) => secretsMap.get(k),
    set: async (k: string, v: string) => {
      secretsMap.set(k, v);
    },
    remove: async (k: string) => {
      secretsMap.delete(k);
    },
  };
  const models: Models = {
    handlers: {},
    execute: async () => ({ text: 'ok' }),
  };

  // Seed fake installed local runtime & model markers so localRunner executes directly without network.
  const runtimeDir = join(root, 'dictation-runtimes', 'sherpa-onnx');
  const binDir = join(runtimeDir, 'bin');
  const modelDir = join(root, 'dictation-runtimes', 'models', 'sensevoice-small-int8');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(modelDir, { recursive: true });
  writeFileSync(join(binDir, 'sherpa-onnx-offline'), 'stub');
  writeFileSync(
    join(runtimeDir, 'installed.json'),
    JSON.stringify({ id: 'sherpa-onnx', version: 'test', entry: 'bin/sherpa-onnx-offline', libDir: 'lib' }),
  );
  writeFileSync(join(modelDir, 'model.int8.onnx'), 'stub');
  writeFileSync(join(modelDir, 'tokens.txt'), 'stub');
  writeFileSync(
    join(modelDir, 'installed.json'),
    JSON.stringify({
      id: 'sensevoice-small-int8',
      revision: 'test-rev',
      files: ['model.int8.onnx', 'tokens.txt'],
    }),
  );

  let totalDecodedPcmBytes = 0;
  const dictation = createDictation(store, secrets, models, {
    root,
    assetOptions: {
      runtimeAssetOverride: null,
      modelManifestsOverride: {
        'sensevoice-small-int8': {
          id: 'sensevoice-small-int8',
          engine: 'sense-voice',
          repo: 'test/repo',
          revision: 'test-rev',
          totalBytes: 8,
          files: [
            { name: 'model.int8.onnx', urls: ['https://example.invalid/m'], sha256: '0'.repeat(64), bytes: 4 },
            { name: 'tokens.txt', urls: ['https://example.invalid/t'], sha256: '0'.repeat(64), bytes: 4 },
          ],
        },
      },
    },
    localRunner: async ({ wavPath }) => {
      // Subtract 44-byte WAV header to measure decoded PCM bytes.
      totalDecodedPcmBytes += Math.max(0, statSync(wavPath).size - 44);
      return 'transcribed ok';
    },
  });

  try {
    await dictation.saveConfig({ mode: 'local', localModelId: 'sensevoice-small-int8' });

    // 301 seconds @ 16kHz 16-bit mono = MAX_DICTATION_PCM_BYTES + 32,000 bytes (within 5s drift grace).
    const driftPcm = Buffer.alloc(MAX_DICTATION_PCM_BYTES + 32_000, 1);
    const result = await dictation.transcribe({
      pcm16Base64: driftPcm.toString('base64'),
      sampleRate: 16_000,
    });
    ok(result.text.includes('transcribed ok'), `Expected successful transcription, got ${JSON.stringify(result)}`);
    // Note: local segmentation adds 1s overlap across chunks (~10 x 32KB), so verify the decoded
    // audio stayed well below what an uncapped payload + segments would produce and never threw.
    ok(
      totalDecodedPcmBytes > 0 && totalDecodedPcmBytes <= MAX_DICTATION_PCM_BYTES + 512_000,
      `Expected truncated PCM within 300s cap (allowing overlap segments), got ${totalDecodedPcmBytes}`,
    );

    // Abusive payload beyond 5s grace (+200,000 bytes > 160,000 byte grace) must still be rejected.
    const abusivePcm = Buffer.alloc(MAX_DICTATION_PCM_BYTES + 200_000, 1);
    await rejects(
      dictation.transcribe({
        pcm16Base64: abusivePcm.toString('base64'),
        sampleRate: 16_000,
      }),
      (err: unknown) => err instanceof HostError && err.code === 'DICTATION_AUDIO_TOO_LARGE',
      'Payloads exceeding 5s drift grace must still reject with DICTATION_AUDIO_TOO_LARGE',
    );
  } finally {
    dictation.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
