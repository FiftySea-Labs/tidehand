import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { REMOTE_DENIED_DESKTOP_ACTIONS } from '../../../packages/remote-protocol/src/allowlist';
import { HostError } from '../../shared/host';
import { openWorkspace } from '../storage/sqlite';
import {
  applyConnectionEnvVarPatch,
  BLOCKED_CUSTOM_ENV_KEYS,
  isValidCustomEnvKey,
  parseEnvVarPatch,
  readConnectionEnvVars,
} from './env-vars';
import { createModels } from './index';
import { discoverLocalModelServers } from './local-servers';
import { parseOllamaShowResponse, probeOllamaCapabilities, resolveOllamaRoot } from './ollama-capabilities';
import { credentialsFor } from './settings';
import type { Connection, Runtime, Secrets } from './types';

function memorySecrets(): Secrets & { dump(): Record<string, string> } {
  const map = new Map<string, string>();
  return {
    async get(id) {
      return map.get(id);
    },
    async set(id, value) {
      map.set(id, value);
    },
    async remove(id) {
      map.delete(id);
    },
    dump() {
      return Object.fromEntries(map.entries());
    },
  };
}

describe('Models Phase 3 — Connectivity Test, Encrypted Env Vars, Bulk Visibility & Ollama Capabilities', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('validates custom env var keys, blocks dangerous loader keys, and preserves untouched secrets on patch', async () => {
    assert.equal(isValidCustomEnvKey('OPENAI_ORG_ID'), true);
    assert.equal(isValidCustomEnvKey('AWS_PROFILE'), true);
    assert.equal(isValidCustomEnvKey('bad-key'), false);
    assert.equal(isValidCustomEnvKey('DYLD_INSERT_LIBRARIES'), false);
    assert.equal(isValidCustomEnvKey('LD_PRELOAD'), false);
    assert.equal(isValidCustomEnvKey('NODE_OPTIONS'), false);
    assert.equal(isValidCustomEnvKey('PATH'), false);
    assert.equal(isValidCustomEnvKey('CODEX_HOME'), false);
    assert.equal(isValidCustomEnvKey('GEMINI_HOME'), false);
    assert.equal(isValidCustomEnvKey('OPENCODE_CONFIG'), false);
    assert.equal(isValidCustomEnvKey('BASH_ENV'), false);
    assert.equal(isValidCustomEnvKey('PYTHONPATH'), false);
    assert.ok(BLOCKED_CUSTOM_ENV_KEYS.has('ELECTRON_RUN_AS_NODE'));

    assert.throws(() => parseEnvVarPatch([{ key: 'DYLD_CUSTOM', value: '1' }]), HostError);

    const secrets = memorySecrets();
    const keys1 = await applyConnectionEnvVarPatch(secrets, 'conn-1', [
      { key: 'ORG_ID', value: 'org-secret-123' },
      { key: 'CUSTOM_PROXY', value: 'http://127.0.0.1:8080' },
    ]);
    assert.deepEqual(keys1, ['CUSTOM_PROXY', 'ORG_ID']);

    // Keep ORG_ID untouched while removing CUSTOM_PROXY and adding REGION.
    const keys2 = await applyConnectionEnvVarPatch(secrets, 'conn-1', [
      { key: 'ORG_ID' },
      { key: 'CUSTOM_PROXY', remove: true },
      { key: 'REGION', value: 'us-east-1' },
    ]);
    assert.deepEqual(keys2, ['ORG_ID', 'REGION']);
    const stored = await readConnectionEnvVars(secrets, 'conn-1');
    assert.deepEqual({ ...stored }, { ORG_ID: 'org-secret-123', REGION: 'us-east-1' });
  });

  it('stores custom env vars encrypted in Secrets, exposes only keys to renderer, injects via credentialsFor, and deletes on remove', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tidehand-phase3-'));
    tempDirs.push(dir);
    const store = openWorkspace(dir);
    const secrets = memorySecrets();

    const fakePi: Runtime = {
      tools: true,
      async catalog(_conn, creds) {
        if (creds.envVars?.EXPECTED_TOKEN === 'ok') {
          return [
            { modelId: 'qwen3:8b', name: 'Qwen 3 8B', efforts: ['medium', 'high'], images: false, tools: true },
            { modelId: 'llava:13b', name: 'LLaVA 13B', images: true, tools: false },
          ];
        }
        throw new HostError('MODEL_AUTH_FAILED');
      },
      async run() {
        return { text: 'OK' };
      },
    };

    const models = createModels(store, secrets, {
      runtimeRoot: join(dir, 'model-runtimes'),
      dataRoot: dir,
      runtimes: { pi: fakePi },
      startRuntimeUpdateScheduler: false,
    });

    try {
      const saved = (await models.handlers['models.saveConnection']({
        kind: 'pi',
        name: 'Custom Local',
        baseUrl: 'http://127.0.0.1:11434/v1',
        protocol: 'openai-chat',
        configuredModels: true,
        models: [
          { modelId: 'qwen3:8b', name: 'Qwen 3 8B', thinking: true, tools: true },
          { modelId: 'llava:13b', name: 'LLaVA 13B', vision: true },
        ],
        envVars: [{ key: 'EXPECTED_TOKEN', value: 'ok' }],
      })) as { id: string; version: number; customEnvKeys?: string[] };

      assert.deepEqual(saved.customEnvKeys, ['EXPECTED_TOKEN']);
      // Secret value never leaks into public connection snapshot.
      assert.equal(JSON.stringify(saved).includes('"ok"'), false);

      const rawConn = store.get<Connection>('model_connections', saved.id)!;
      const creds = await credentialsFor(secrets, rawConn);
      assert.deepEqual({ ...creds.envVars }, { EXPECTED_TOKEN: 'ok' });

      // Connection-level test passes using injected custom env var and returns latency + modelCount.
      const passRes = (await models.handlers['models.testConnection']({ connectionId: saved.id })) as {
        ok: boolean;
        latencyMs: number;
        modelCount?: number;
      };
      assert.equal(passRes.ok, true);
      assert.ok(passRes.latencyMs >= 1);
      assert.equal(passRes.modelCount, 2);

      // Bulk hide both models, then bulk show one model.
      const hideRes = (await models.handlers['models.setModelsVisibility']({
        connectionId: saved.id,
        visible: false,
      })) as { updated: number; visible: boolean };
      assert.equal(hideRes.updated, 2);

      const showOneRes = (await models.handlers['models.setModelsVisibility']({
        connectionId: saved.id,
        modelIds: ['qwen3:8b'],
        visible: true,
      })) as { updated: number; visible: boolean };
      assert.equal(showOneRes.updated, 1);

      // Update env var to trigger auth failure in models.testConnection -> returns { ok: false, error }.
      const updatedConn = (await models.handlers['models.saveConnection']({
        id: saved.id,
        expectedVersion: saved.version,
        kind: 'pi',
        name: 'Custom Local',
        baseUrl: 'http://127.0.0.1:11434/v1',
        protocol: 'openai-chat',
        envVars: [{ key: 'EXPECTED_TOKEN', value: 'wrong' }],
      })) as { version: number };

      const failRes = (await models.handlers['models.testConnection']({ connectionId: saved.id })) as {
        ok: boolean;
        error?: string;
      };
      assert.equal(failRes.ok, false);
      assert.equal(failRes.error, 'MODEL_AUTH_FAILED');

      // Removing connection cleans up encrypted env var secret.
      await models.handlers['models.disconnect']({
        connectionId: saved.id,
        expectedVersion: updatedConn.version,
        remove: true,
      });
      assert.equal(await readConnectionEnvVars(secrets, saved.id), undefined);
    } finally {
      await models.close?.();
      store.close();
    }
  });

  it('rolls back Secrets envVars on saveConnection conflict, forwards envVars to CLI inspectAccount, and handles concurrent probe conflict', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tidehand-phase3-cr-'));
    tempDirs.push(dir);
    const store = openWorkspace(dir);
    const secrets = memorySecrets();

    let observedEnvInInspect: Record<string, string> | undefined;
    const fakeCodex: Runtime = {
      tools: true,
      async inspectAccount(conn, creds) {
        observedEnvInInspect = creds?.envVars;
        // Simulate concurrent edit bumping connection version mid-probe.
        const current = store.get<Connection>('model_connections', conn.id);
        if (current) {
          store.put('model_connections', { ...current, version: current.version + 1 });
        }
        return {
          fingerprint: 'fp-test',
          models: [{ modelId: 'gpt-6.2-sol', name: 'GPT 6.2' }],
        };
      },
      async run() {
        return { text: 'OK' };
      },
    };

    const models = createModels(store, secrets, {
      runtimeRoot: join(dir, 'model-runtimes'),
      dataRoot: dir,
      runtimes: { codex: fakeCodex },
      startRuntimeUpdateScheduler: false,
    });

    try {
      const saved = (await models.handlers['models.saveConnection']({
        kind: 'codex',
        name: 'Codex Work',
        envVars: [{ key: 'CORP_PROXY_TAG', value: 'initial-val' }],
      })) as { id: string; version: number };

      // Attempt update with stale expectedVersion -> MUST reject and preserve original Secrets value!
      await assert.rejects(
        async () =>
          await models.handlers['models.saveConnection']({
            id: saved.id,
            expectedVersion: saved.version + 99,
            kind: 'codex',
            name: 'Codex Work',
            envVars: [{ key: 'CORP_PROXY_TAG', value: 'corrupted-val' }],
          }),
        HostError,
      );
      assert.deepEqual({ ...(await readConnectionEnvVars(secrets, saved.id)) }, { CORP_PROXY_TAG: 'initial-val' });

      // models.testConnection forwards envVars into CLI inspectAccount and tolerates concurrent version bump.
      const testRes = (await models.handlers['models.testConnection']({ connectionId: saved.id })) as {
        ok: boolean;
        modelCount?: number;
      };
      assert.equal(testRes.ok, true);
      assert.equal(testRes.modelCount, 1);
      assert.deepEqual({ ...observedEnvInInspect }, { CORP_PROXY_TAG: 'initial-val' });
    } finally {
      await models.close?.();
      store.close();
    }
  });

  it('probes Ollama /api/show capabilities (thinking, vision, tools, contextWindow) with graceful fallback', async () => {
    assert.equal(resolveOllamaRoot('http://127.0.0.1:11434/v1'), 'http://127.0.0.1:11434');
    assert.equal(resolveOllamaRoot('http://[::1]:11434/v1'), 'http://[::1]:11434');
    assert.equal(resolveOllamaRoot('http://localhost:8000/v1', 'ollama'), 'http://localhost:8000');
    assert.equal(resolveOllamaRoot('https://api.openai.com/v1'), undefined);

    const parsed = parseOllamaShowResponse('qwen3:14b', {
      capabilities: ['completion', 'thinking', 'tools'],
      model_info: { 'qwen3.context_length': 40960 },
    });
    assert.deepEqual(parsed, { thinking: true, vision: false, tools: true, contextWindow: 40960 });

    // Newer Ollama returning explicit capabilities=['completion'] for gemma3:1b must NOT be overridden by name regex.
    const gemmaTextOnly = parseOllamaShowResponse('gemma3:1b', { capabilities: ['completion'] });
    assert.equal(gemmaTextOnly.vision, false);
    assert.equal(gemmaTextOnly.thinking, false);

    // Older Ollama without capabilities array still falls back cleanly to model name / template heuristics.
    const legacyFallback = parseOllamaShowResponse('deepseek-r1:8b', { template: '<think>' });
    assert.equal(legacyFallback.thinking, true);

    const fetchMock = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/tags')) {
        return Response.json({ models: [{ name: 'qwen3:8b' }, { name: 'llava:7b' }] });
      }
      if (url.endsWith('/api/show')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { name?: string };
        if (body.name === 'qwen3:8b') {
          return Response.json({
            capabilities: ['completion', 'thinking', 'tools'],
            model_info: { 'qwen3.context_length': 32768 },
          });
        }
        return Response.json({ capabilities: ['completion', 'vision'] });
      }
      return new Response('Not found', { status: 404 });
    };

    const caps = await probeOllamaCapabilities('http://127.0.0.1:11434', ['qwen3:8b', 'llava:7b'], {
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    assert.equal(caps.get('qwen3:8b')?.thinking, true);
    assert.equal(caps.get('qwen3:8b')?.tools, true);
    assert.equal(caps.get('llava:7b')?.vision, true);

    const servers = await discoverLocalModelServers({ fetchImpl: fetchMock as unknown as typeof fetch });
    const ollama = servers.find((s) => s.id === 'ollama')!;
    assert.equal(ollama.reachable, true);
    assert.equal(ollama.models.find((m) => m.modelId === 'qwen3:8b')?.thinking, true);
    assert.equal(ollama.models.find((m) => m.modelId === 'llava:7b')?.vision, true);
  });

  it('registers mutating Phase 3 actions in remote desktop-only deny-list', () => {
    assert.ok(REMOTE_DENIED_DESKTOP_ACTIONS.includes('models.testConnection'));
    assert.ok(REMOTE_DENIED_DESKTOP_ACTIONS.includes('models.setModelsVisibility'));
  });
});
