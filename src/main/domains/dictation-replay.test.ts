import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Item, type Models, type Store } from '../../shared/host';
import { DICTATION_SAMPLE_RATE, measurePcm16AudioStats } from '../../shared/dictation';
import type { Secrets } from '../models/types';
import { createDictation } from './dictation';
import { DICTATION_MODEL_MANIFESTS, SHERPA_RUNTIME_VERSION } from './dictation/manifest';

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

function makeStubModels(): Models {
  return {
    handlers: {},
    execute: async () => ({ text: '' }),
  } as unknown as Models;
}

/** Generates a 440 Hz sine wave in 16-bit signed LE mono PCM. */
function makeAudiblePcm16(durationMs: number, sampleRate = DICTATION_SAMPLE_RATE, amplitude = 0.25): Uint8Array {
  const samples = Math.floor((sampleRate * durationMs) / 1000);
  const pcm = new Int16Array(samples);
  for (let i = 0; i < samples; i += 1) {
    pcm[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * amplitude * 0x7fff);
  }
  return new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
}

function seedInstalledSenseVoice(root: string): void {
  const rtDir = join(root, 'dictation-runtimes', 'sherpa-onnx');
  const modelDir = join(root, 'dictation-runtimes', 'models', 'sensevoice-small-int8');
  mkdirSync(join(rtDir, 'bin'), { recursive: true });
  mkdirSync(join(rtDir, 'lib'), { recursive: true });
  mkdirSync(modelDir, { recursive: true });
  writeFileSync(join(rtDir, 'bin', 'sherpa-onnx-offline'), 'stub');
  writeFileSync(join(rtDir, 'lib', 'libonnxruntime.dylib'), 'stub');
  writeFileSync(
    join(rtDir, 'installed.json'),
    JSON.stringify({ id: 'rt', version: SHERPA_RUNTIME_VERSION, entry: 'bin/sherpa-onnx-offline', libDir: 'lib' }),
  );
  const manifest = DICTATION_MODEL_MANIFESTS['sensevoice-small-int8'];
  for (const file of manifest.files) {
    writeFileSync(join(modelDir, file.name), 'stub');
  }
  writeFileSync(
    join(modelDir, 'installed.json'),
    JSON.stringify({ id: 'sensevoice-small-int8', revision: manifest.revision, files: [] }),
  );
}

test('measurePcm16AudioStats rejects silence and sub-120ms clips while accepting audible speech', () => {
  const silent = new Uint8Array(DICTATION_SAMPLE_RATE * 2); // 1 second of zeros
  assert.equal(measurePcm16AudioStats(silent).hasSound, false);

  const tooShort = makeAudiblePcm16(80);
  const shortStats = measurePcm16AudioStats(tooShort);
  assert.equal(shortStats.durationMs, 80);
  assert.equal(shortStats.hasSound, false);

  const audible = makeAudiblePcm16(500);
  const audibleStats = measurePcm16AudioStats(audible);
  assert.equal(audibleStats.durationMs, 500);
  assert.equal(audibleStats.hasSound, true);
});

test('dictation single-source PCM16 failed buffer rejects silence, encodes WAV on demand, evicts on TTL timer, and supports cross-engine retry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-dictation-replay-'));
  try {
    seedInstalledSenseVoice(dir);
    const store = makeMemoryStore();
    const secrets = makeMemorySecrets();
    const models = makeStubModels();

    const dictation = createDictation(store, secrets, models, {
      root: dir,
      failedAudioTtlMs: 30,
      localRunner: async () => 'Rescued by local sherpa-onnx',
    });

    // Configure cloud mode with no endpoint so cloud attempt fails with DICTATION_CLOUD_NOT_CONFIGURED
    await dictation.saveConfig({ mode: 'cloud', cloudSource: 'custom', cloudBaseUrl: '' });

    // 1. Silent recording is NOT retained
    const silentBase64 = Buffer.from(new Uint8Array(DICTATION_SAMPLE_RATE * 2)).toString('base64');
    await assert.rejects(
      dictation.transcribe({ pcm16Base64: silentBase64, sampleRate: DICTATION_SAMPLE_RATE }),
      (err: unknown) => err instanceof HostError && err.code === 'DICTATION_CLOUD_NOT_CONFIGURED',
    );
    assert.equal(dictation.getLastFailedMeta(), null, 'silent failed audio must not be retained');

    // 2. Audible recording IS retained with single-source PCM16, synthesizes valid WAV on demand, and exposes cross-engine Local option
    const audiblePcm = makeAudiblePcm16(400);
    const audibleBase64 = Buffer.from(audiblePcm).toString('base64');
    await assert.rejects(
      dictation.transcribe({ pcm16Base64: audibleBase64, sampleRate: DICTATION_SAMPLE_RATE }),
      (err: unknown) => err instanceof HostError && err.code === 'DICTATION_CLOUD_NOT_CONFIGURED',
    );

    const meta = dictation.getLastFailedMeta();
    assert.ok(meta, 'audible failed recording must be retained');
    assert.equal(meta.available, true);
    assert.equal(meta.mode, 'cloud');
    assert.equal(meta.durationMs, 400);
    assert.equal(meta.canRetryWithLocal, true);
    assert.equal(meta.canRetryWithCloud, false);

    const wavRes = dictation.getLastFailedAudioWav();
    const wavBytes = Buffer.from(wavRes.wavBase64, 'base64');
    assert.equal(wavBytes.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(wavBytes.subarray(8, 12).toString('ascii'), 'WAVE');
    assert.equal(wavBytes.byteLength, 44 + audiblePcm.byteLength);
    assert.deepEqual(new Uint8Array(wavBytes.subarray(44)), audiblePcm);

    // 3. Cross-engine retry using local sherpa-onnx succeeds and immediately clears the failed buffer
    const retried = (await dictation.handlers['dictation.retryLastFailed']!({ mode: 'local' })) as {
      text: string;
      engine: string;
    };
    assert.equal(retried.text, 'Rescued by local sherpa-onnx');
    assert.equal(retried.engine, 'local');
    assert.equal(dictation.getLastFailedMeta(), null, 'successful retry must clear retained failed audio');

    // 4. Active TTL timer evicts buffer automatically without any polling call
    await assert.rejects(
      dictation.transcribe({ pcm16Base64: audibleBase64, sampleRate: DICTATION_SAMPLE_RATE }),
      (err: unknown) => err instanceof HostError,
    );
    assert.ok(dictation.hasRetryableFailure());
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(dictation.hasRetryableFailure(), false, 'active TTL timer must evict expired buffer');
    assert.throws(
      () => dictation.getLastFailedAudioWav(),
      (err: unknown) => err instanceof HostError && err.code === 'DICTATION_NO_FAILED_AUDIO',
    );

    dictation.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
