import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import pkg from '../../../package.json';
import { providerPreset } from '../../shared/provider-presets';
import { openWorkspace } from '../storage/sqlite';
import { runWithExecutionHarnessBridge } from './bridges/harness-router';
import { createColdStartProbe } from './cold-start-probe';
import { createModels } from './index';
import { discoverLocalModelServers } from './local-servers';
import {
  deriveMagpieSupplierLabel,
  discoverLocalMagpie,
  MAGPIE_APP_KEY,
  MAGPIE_DEFAULT_PORT,
  MAGPIE_PRESET_ID,
  MAGPIE_USER_AGENT,
  parseMagpieCatalogItems,
  probeMagpieHello,
  resolveMagpieLocalPort,
  resolveMagpieProtocolBaseUrl,
} from './magpie';
import { resolveProviderCompat } from './model-compat';
import { endpoint, normalizeBase } from './network';
import { forwardPiCompactUpstream } from './pi-compact-proxy';
import { modelSupportsTools, resolve } from './routes';
import { defaultSelection } from './settings';
import type { Connection, Kind, Model, Runtime, Secrets } from './types';

function memorySecrets(): Secrets {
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
  };
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

describe('Magpie model provider integration', () => {
  it('registers Magpie as a local editable preset with guidance', () => {
    const preset = providerPreset(MAGPIE_PRESET_ID);
    assert.ok(preset);
    assert.equal(preset.name, 'Magpie');
    assert.equal(preset.local, true);
    assert.equal(preset.editable, true);
    assert.equal(preset.protocol, 'openai-chat');
    assert.equal(preset.baseUrl, `http://127.0.0.1:${MAGPIE_DEFAULT_PORT}/v1`);
    assert.equal(preset.guidance?.kind, 'local-service');
    assert.deepEqual(preset.models, []);
  });

  it('reads custom Magpie port read-only from XDG_CONFIG_HOME or ~/.config/magpie/settings.json', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tidehand-magpie-port-'));
    try {
      const home = join(root, 'home');
      const xdg = join(root, 'xdg');
      await mkdir(join(home, '.config', 'magpie'), { recursive: true });
      await mkdir(join(xdg, 'magpie'), { recursive: true });

      assert.equal(await resolveMagpieLocalPort({ homeDir: join(root, 'missing'), env: {} }), MAGPIE_DEFAULT_PORT);

      await writeFile(join(home, '.config', 'magpie', 'settings.json'), JSON.stringify({ port: 13425 }), 'utf8');
      assert.equal(await resolveMagpieLocalPort({ homeDir: home, env: {} }), 13425);

      await writeFile(join(xdg, 'magpie', 'settings.json'), JSON.stringify({ port: 23425 }), 'utf8');
      assert.equal(await resolveMagpieLocalPort({ homeDir: home, env: { XDG_CONFIG_HOME: xdg } }), 23425);

      await writeFile(join(xdg, 'magpie', 'settings.json'), '{not-valid-json', 'utf8');
      assert.equal(await resolveMagpieLocalPort({ homeDir: home, env: { XDG_CONFIG_HOME: xdg } }), 13425);

      await writeFile(join(home, '.config', 'magpie', 'settings.json'), JSON.stringify({ port: 99999 }), 'utf8');
      assert.equal(await resolveMagpieLocalPort({ homeDir: home, env: {} }), MAGPIE_DEFAULT_PORT);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('verifies Magpie identity via unauthenticated GET /api/hello and rejects non-Magpie responses', async () => {
    const seenAuthHeaders: Array<string | null> = [];
    const fetchOk: typeof fetch = async (_url, init) => {
      const h = new Headers(init?.headers);
      seenAuthHeaders.push(h.get('authorization'), h.get('x-api-key'));
      assert.equal(init?.redirect, 'error');
      return new Response(JSON.stringify({ name: 'magpie', version: '1.4.2' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const identity = await probeMagpieHello('http://127.0.0.1:3425', { fetchImpl: fetchOk });
    assert.deepEqual(identity, { name: 'magpie', version: '1.4.2' });
    assert.deepEqual(seenAuthHeaders, [null, null]);

    const fetchOther: typeof fetch = async () =>
      new Response(JSON.stringify({ name: 'other-service', version: '1.0.0' }), { status: 200 });
    assert.equal(await probeMagpieHello('http://127.0.0.1:3425', { fetchImpl: fetchOther }), null);

    const fetchErr: typeof fetch = async () =>
      new Response(JSON.stringify({ name: 'magpie', error: 'unavailable' }), { status: 200 });
    assert.equal(await probeMagpieHello('http://127.0.0.1:3425', { fetchImpl: fetchErr }), null);

    // Subpath preservation & non-loopback HTTP defense-in-depth (CR P1-2)
    const seenUrls: string[] = [];
    const fetchSubpath: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      seenUrls.push(url);
      return new Response(JSON.stringify({ name: 'magpie', version: '2.2.0' }), { status: 200 });
    };
    const subIdentity = await probeMagpieHello('http://127.0.0.1:3425/magpie/v1', { fetchImpl: fetchSubpath });
    assert.deepEqual(subIdentity, { name: 'magpie', version: '2.2.0' });
    assert.deepEqual(seenUrls, ['http://127.0.0.1:3425/magpie/api/hello']);

    seenUrls.length = 0;
    assert.equal(await probeMagpieHello('http://gateway.example.com/v1', { fetchImpl: fetchSubpath }), null);
    assert.deepEqual(seenUrls, []);
    assert.equal(MAGPIE_USER_AGENT, `TideHand/${pkg.version}`);
  });

  it('parses rich Magpie /v1/models metadata, pricing, supplier labels, and opaque routes while filtering non-chat kinds', () => {
    const { models, isMagpiePayload } = parseMagpieCatalogItems(
      [
        {
          id: 'supplier-a/deepseek-v4',
          display_name: 'DeepSeek V4',
          owned_by: 'supplier-a',
          magpie_label: 'DeepSeek V4 · Supplier A',
          context_window: 131072,
          max_output_tokens: 16384,
          supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }],
          modalities: { input: ['text', 'image'], output: ['text'] },
          supported_parameters: ['tools', 'tool_choice'],
          tool_call: true,
          pricing: {
            prompt: '0.0000015',
            completion: '0.000006',
            input_cache_read: '0.0000002',
            input_cache_write: '0.0000018',
          },
        },
        {
          id: 'supplier-b/deepseek-v4',
          display_name: 'DeepSeek V4',
          owned_by: 'supplier-b',
          magpie_label: 'DeepSeek V4 · Supplier B',
          reasoning: false,
          tool_call: false,
          modalities: { input: ['text'], output: ['text'] },
        },
        {
          id: 'group/daily-coding',
          display_name: 'Daily Coding',
          owned_by: 'magpie',
          reasoning_levels: ['medium', 'high'],
        },
        {
          id: 'openai/gpt-image-1',
          display_name: 'GPT Image 1',
          owned_by: 'openai',
          kind: 'image',
        },
        {
          id: 'openai/text-embedding-3-large',
          display_name: 'Embedding 3 Large',
          owned_by: 'openai',
          kind: 'embedding',
        },
      ],
      { assumeMagpie: true },
    );

    assert.equal(isMagpiePayload, true);
    assert.equal(models.length, 3);

    const first = models[0]!;
    assert.equal(first.modelId, 'supplier-a/deepseek-v4');
    assert.equal(first.name, 'DeepSeek V4');
    assert.equal(first.supplierLabel, 'Supplier A');
    assert.equal(first.opaqueRoute, true);
    assert.equal(first.contextWindow, 131072);
    assert.equal(first.maxOutput, 16384);
    assert.deepEqual(first.efforts, ['low', 'medium', 'high']);
    assert.equal(first.images, true);
    assert.equal(first.tools, true);
    assert.deepEqual(first.price, {
      input: 1.5,
      output: 6,
      cacheRead: 0.2,
      cacheWrite: 1.8,
      currency: 'USD',
    });

    const second = models[1]!;
    assert.equal(second.modelId, 'supplier-b/deepseek-v4');
    assert.equal(second.supplierLabel, 'Supplier B');
    assert.deepEqual(second.efforts, []);
    assert.equal(second.images, false);
    assert.equal(second.tools, false);

    const group = models[2]!;
    assert.equal(group.modelId, 'group/daily-coding');
    assert.equal(group.supplierLabel, 'Routing Group');
    assert.deepEqual(group.efforts, ['medium', 'high']);
    assert.equal(group.tools, true);

    assert.equal(
      deriveMagpieSupplierLabel({
        id: 'anthropic/claude-sonnet-5',
        displayName: 'Claude Sonnet 5',
        ownedBy: 'anthropic',
        magpieLabel: 'Claude Sonnet 5 · Anthropic',
      }),
      'Anthropic',
    );

    // Opaque Magpie route IDs prefixed with `models/` must never be stripped (CR P1-1)
    const opaqueModels = parseMagpieCatalogItems(
      [{ id: 'models/deepseek-v4', display_name: 'DeepSeek V4', owned_by: 'models' }],
      { assumeMagpie: true },
    );
    assert.equal(opaqueModels.models[0]?.modelId, 'models/deepseek-v4');

    // Non-Magpie Gemini catalogs still strip `models/`
    const geminiModels = parseMagpieCatalogItems([{ id: 'models/gemini-2.5-pro', display_name: 'Gemini 2.5 Pro' }], {
      assumeMagpie: false,
    });
    assert.equal(geminiModels.models[0]?.modelId, 'gemini-2.5-pro');
  });

  it('discovers local Magpie and surfaces it as a Tier A cold-start candidate', async () => {
    const requests: Array<{ url: string; auth: string | null; ua: string | null }> = [];
    const fetchMock: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const headers = new Headers(init?.headers);
      requests.push({ url, auth: headers.get('authorization'), ua: headers.get('user-agent') });
      if (url === 'http://127.0.0.1:43425/api/hello') {
        return new Response(JSON.stringify({ name: 'magpie', version: '2.1.0' }), { status: 200 });
      }
      if (url === 'http://127.0.0.1:43425/v1/models') {
        return new Response(
          JSON.stringify({
            object: 'list',
            data: [
              {
                id: 'anthropic/claude-sonnet-5',
                display_name: 'Claude Sonnet 5',
                owned_by: 'anthropic',
                magpie_label: 'Claude Sonnet 5 · Anthropic',
                context_window: 1000000,
                tool_call: true,
              },
            ],
          }),
          { status: 200 },
        );
      }
      throw new Error('ECONNREFUSED');
    };

    const discovered = await discoverLocalMagpie({ fetchImpl: fetchMock, portOverride: 43425 });
    assert.equal(discovered.reachable, true);
    assert.equal(discovered.version, '2.1.0');
    assert.equal(discovered.models.length, 1);
    assert.equal(requests[0]?.auth, null);
    assert.equal(requests[1]?.auth, `Bearer ${MAGPIE_APP_KEY}`);
    assert.ok(requests[1]?.ua?.startsWith('TideHand/'));

    const servers = await discoverLocalModelServers({ fetchImpl: fetchMock, magpiePort: 43425 });
    const magpieServer = servers.find((s) => s.id === 'magpie')!;
    assert.equal(magpieServer.reachable, true);
    assert.equal(magpieServer.version, '2.1.0');
    assert.equal(magpieServer.models[0]?.supplierLabel, 'Anthropic');

    // includeModels: false skips /v1/models (CR P1-3)
    const helloOnlyUrls: string[] = [];
    const helloOnly = await discoverLocalMagpie({
      fetchImpl: async (input, init) => {
        helloOnlyUrls.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        return fetchMock(input, init);
      },
      portOverride: 43425,
      includeModels: false,
    });
    assert.equal(helloOnly.reachable, true);
    assert.equal(helloOnly.models.length, 0);
    assert.deepEqual(helloOnlyUrls, ['http://127.0.0.1:43425/api/hello']);

    // Remote HTTPS or disconnected Magpie connections must not mark local Magpie as alreadyConnected (CR P1-4)
    const serversWithRemote = await discoverLocalModelServers({
      fetchImpl: fetchMock,
      magpiePort: 43425,
      existingConnections: [
        {
          id: 'conn-remote-magpie',
          version: 1,
          name: 'Remote Magpie',
          kind: 'pi',
          presetId: MAGPIE_PRESET_ID,
          baseUrl: 'https://magpie.example.com/v1',
          enabled: true,
          identityEpoch: 1,
          configStatus: 'passed',
          catalogStatus: 'passed',
          authStatus: 'passed',
        },
        {
          id: 'conn-disconnected-magpie',
          version: 1,
          name: 'Old Local Magpie',
          kind: 'pi',
          presetId: MAGPIE_PRESET_ID,
          baseUrl: 'http://127.0.0.1:43425/v1',
          enabled: false,
          disconnected: true,
          identityEpoch: 1,
          configStatus: 'passed',
          catalogStatus: 'passed',
          authStatus: 'unverified',
        },
      ],
    });
    assert.equal(serversWithRemote.find((s) => s.id === 'magpie')?.alreadyConnected, false);

    const root = await mkdtemp(join(tmpdir(), 'tidehand-magpie-probe-'));
    const store = openWorkspace(join(root, 'probe.db'));
    try {
      await mkdir(join(root, '.config', 'magpie'), { recursive: true });
      await writeFile(join(root, '.config', 'magpie', 'settings.json'), JSON.stringify({ port: 43425 }), 'utf8');

      const probe = createColdStartProbe({
        store,
        runtimes: {},
        fetchImpl: fetchMock,
        homeDir: root,
        env: {},
      });
      const result = await probe.run({ language: 'en', refresh: true });
      const candidate = result.candidates.find((c) => c.id === 'local-server:magpie');
      assert.ok(candidate);
      assert.equal(candidate.tier, 'ready_local');
      assert.equal(candidate.presetId, 'magpie');
      assert.equal(candidate.actionType, 'one_click_connect');
    } finally {
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('applies Magpie compat profile, tool eligibility, attribution headers, and single Anthropic auth header', async () => {
    const compat = resolveProviderCompat({
      presetId: MAGPIE_PRESET_ID,
      baseUrl: 'http://127.0.0.1:3425/v1',
      modelId: 'openai/gpt-5.5',
      protocol: 'openai-chat',
    });
    assert.equal(compat.maxTokensField, 'max_completion_tokens');
    assert.equal(compat.supportsReasoningEffort, true);

    assert.throws(() => normalizeBase('http://192.168.1.50:3425/v1'), /INVALID_MODEL_DESTINATION/);
    assert.equal(normalizeBase('http://127.0.0.1:3425/v1'), 'http://127.0.0.1:3425/v1');

    const magpieConn: Connection = {
      id: 'conn-magpie',
      version: 1,
      name: 'Magpie',
      kind: 'pi',
      presetId: MAGPIE_PRESET_ID,
      baseUrl: 'http://127.0.0.1:3425/v1',
      protocol: 'openai-chat',
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };
    const supportedModel: Model = {
      id: 'm1',
      connectionId: magpieConn.id,
      identityEpoch: 1,
      modelId: 'anthropic/claude-sonnet-5',
      modelKey: 'conn-magpie/anthropic/claude-sonnet-5',
      name: 'Claude Sonnet 5',
      source: 'catalog',
      available: true,
      verified: false,
      tools: true,
      efforts: [],
      opaqueRoute: true,
    };
    const unsupportedModel: Model = { ...supportedModel, id: 'm2', modelId: 'local/no-tools', tools: false };
    const manualModel: Model = {
      ...supportedModel,
      id: 'm3',
      modelId: 'custom/manual',
      source: 'manual',
      tools: false,
      opaqueRoute: undefined,
    };

    assert.equal(modelSupportsTools(magpieConn, supportedModel), true);
    assert.equal(modelSupportsTools(magpieConn, unsupportedModel), false);
    assert.equal(modelSupportsTools(magpieConn, manualModel), true);

    const captured: Array<{ path: string; auth?: string; xApiKey?: string; ua?: string }> = [];
    const server = createServer((req, res) => {
      captured.push({
        path: req.url ?? '',
        auth: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
        xApiKey: typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : undefined,
        ua: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [] }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as { port: number }).port;
    try {
      await endpoint(
        `http://127.0.0.1:${port}/v1`,
        'models',
        {},
        { presetId: MAGPIE_PRESET_ID, protocol: 'openai-chat' },
      );
      await endpoint(
        `http://127.0.0.1:${port}`,
        'v1/messages',
        {},
        { presetId: MAGPIE_PRESET_ID, protocol: 'anthropic-messages', body: '{}' },
      );
      await endpoint(
        `http://127.0.0.1:${port}/v1`,
        'models',
        { apiKey: 'gw-secret-key' },
        { presetId: MAGPIE_PRESET_ID, protocol: 'openai-chat' },
      );

      assert.equal(captured[0]?.auth, `Bearer ${MAGPIE_APP_KEY}`);
      assert.ok(captured[0]?.ua?.startsWith('TideHand/'));

      assert.equal(captured[1]?.xApiKey, MAGPIE_APP_KEY);
      assert.equal(captured[1]?.auth, undefined);

      assert.equal(captured[2]?.auth, 'Bearer gw-secret-key');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('refreshes Magpie catalog dynamically, retires removed catalog models, and validates empty gateway via /api/hello', async () => {
    let phase: 'initial' | 'reduced' | 'empty-magpie' | 'empty-other' = 'initial';
    const server = createServer((req, res) => {
      if (req.url === '/api/hello') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify(phase === 'empty-other' ? { name: 'not-magpie' } : { name: 'magpie', version: '1.5.0' }),
        );
        return;
      }
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (phase === 'initial') {
          res.end(
            JSON.stringify({
              object: 'list',
              data: [
                {
                  id: 'one/deepseek-v4',
                  display_name: 'DeepSeek V4',
                  owned_by: 'one',
                  magpie_label: 'DeepSeek V4 · One',
                  context_window: 131072,
                  tool_call: true,
                },
                {
                  id: 'two/deepseek-v4',
                  display_name: 'DeepSeek V4',
                  owned_by: 'two',
                  magpie_label: 'DeepSeek V4 · Two',
                  context_window: 131072,
                  tool_call: true,
                },
              ],
            }),
          );
          return;
        }
        if (phase === 'reduced') {
          res.end(
            JSON.stringify({
              object: 'list',
              data: [
                {
                  id: 'one/deepseek-v4',
                  display_name: 'DeepSeek V4',
                  owned_by: 'one',
                  magpie_label: 'DeepSeek V4 · One',
                  context_window: 131072,
                  tool_call: true,
                },
              ],
            }),
          );
          return;
        }
        res.end(JSON.stringify({ object: 'list', data: [] }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as { port: number }).port;

    const root = await mkdtemp(join(tmpdir(), 'tidehand-magpie-catalog-'));
    const store = openWorkspace(join(root, 'models.db'));
    const models = createModels(store, memorySecrets(), {
      runtimeRoot: join(root, 'rt'),
      startRuntimeUpdateScheduler: false,
    });
    try {
      const saved = (await models.handlers['models.saveConnection']({
        name: 'Magpie',
        kind: 'pi',
        presetId: MAGPIE_PRESET_ID,
        baseUrl: `http://127.0.0.1:${port}/v1`,
        protocol: 'openai-chat',
      })) as { id: string };

      const first = (await models.handlers['models.refreshCatalog']({ connectionId: saved.id })) as Array<{
        id: string;
        supplierLabel?: string;
        opaqueRoute?: boolean;
      }>;
      assert.equal(first.length, 2);
      assert.equal(first.find((m) => m.id === 'one/deepseek-v4')?.supplierLabel, 'One');
      assert.equal(first.find((m) => m.id === 'two/deepseek-v4')?.supplierLabel, 'Two');

      // Empty-saved Magpie connection -> refreshed catalog models must be eligible & auto-selectable (CR P0-1)
      const resolved = resolve(store, { kind: 'direct', connectionId: saved.id, modelId: 'one/deepseek-v4' });
      assert.equal(resolved.candidates[0]?.status, 'eligible');
      assert.deepEqual(defaultSelection(store), {
        kind: 'direct',
        connectionId: saved.id,
        modelId: 'one/deepseek-v4',
      });

      // Add a manual model that must survive subsequent catalog refreshes.
      await models.handlers['models.saveManualModel']({
        connectionId: saved.id,
        modelId: 'group/custom-pinned',
        name: 'Custom Pinned',
      });

      phase = 'reduced';
      const second = (await models.handlers['models.refreshCatalog']({ connectionId: saved.id })) as Array<{
        id: string;
      }>;
      assert.deepEqual(second.map((m) => m.id).sort(), ['group/custom-pinned', 'one/deepseek-v4']);

      // Empty catalog confirmed by /api/hello succeeds.
      phase = 'empty-magpie';
      const previewEmpty = (await models.handlers['models.catalogPreview']({
        baseUrl: `http://127.0.0.1:${port}/v1`,
        protocol: 'openai-chat',
        presetId: MAGPIE_PRESET_ID,
      })) as unknown[];
      assert.deepEqual(previewEmpty, []);

      // Empty catalog from a non-Magpie host rejects with MODEL_PROTOCOL_ERROR.
      phase = 'empty-other';
      await assert.rejects(async () => {
        await models.handlers['models.catalogPreview']({
          baseUrl: `http://127.0.0.1:${port}/v1`,
          protocol: 'openai-chat',
          presetId: MAGPIE_PRESET_ID,
        });
      }, /MODEL_PROTOCOL_ERROR/);
    } finally {
      await models.close?.();
      store.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  });

  it('direct-routes Magpie cross-harness execution bridges to native /v1/messages and /v1/responses', async () => {
    assert.equal(
      resolveMagpieProtocolBaseUrl('http://127.0.0.1:3425/v1', 'anthropic-messages'),
      'http://127.0.0.1:3425',
    );
    assert.equal(resolveMagpieProtocolBaseUrl('http://127.0.0.1:3425', 'openai-responses'), 'http://127.0.0.1:3425/v1');

    const upstreamHits: Array<{ path: string; xApiKey?: string; auth?: string; body: string }> = [];
    const mockMagpie = createServer((req, res) => {
      void (async () => {
        const body = await readBody(req);
        upstreamHits.push({
          path: req.url ?? '',
          xApiKey: typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : undefined,
          auth: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
          body,
        });
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end('data: {"ok":true}\n\n');
      })();
    });
    await new Promise<void>((resolve) => mockMagpie.listen(0, '127.0.0.1', () => resolve()));
    const port = (mockMagpie.address() as { port: number }).port;

    const baseConnection: Connection = {
      id: 'conn-magpie-bridge',
      version: 1,
      name: 'Magpie',
      kind: 'pi',
      presetId: MAGPIE_PRESET_ID,
      baseUrl: `http://127.0.0.1:${port}/v1`,
      protocol: 'openai-chat',
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };

    const runtimes = {
      claude: {
        tools: true,
        async run(input) {
          assert.ok(input.loopbackBridge);
          assert.equal(input.credentials.apiKey, input.loopbackBridge.token);
          const res = await fetch(`${input.loopbackBridge.baseUrl}/v1/messages`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-api-key': input.loopbackBridge.token,
            },
            body: JSON.stringify({ model: 'ignored', messages: [{ role: 'user', content: 'hi' }], max_tokens: 32 }),
          });
          assert.equal(res.status, 200);
          return { text: 'claude-ok' };
        },
      },
      codex: {
        tools: true,
        async run(input) {
          assert.ok(input.loopbackBridge);
          const res = await fetch(`${input.loopbackBridge.baseUrl}/responses`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${input.loopbackBridge.token}`,
            },
            body: JSON.stringify({ model: 'ignored', input: 'hi' }),
          });
          assert.equal(res.status, 200);
          return { text: 'codex-ok' };
        },
      },
    } as Record<Kind, Runtime>;

    const baseInput = {
      modelId: 'anthropic/claude-sonnet-5',
      credentials: { apiKey: 'magpie-gw-secret' },
      messages: [],
      tools: [],
      sessionMode: 'new_ephemeral' as const,
      signal: new AbortController().signal,
      sent() {},
      accepted() {},
      delta() {},
      async callTool() {
        return {};
      },
      async ask() {
        return {};
      },
    };

    try {
      const claudeOut = await runWithExecutionHarnessBridge(runtimes, {
        ...baseInput,
        connection: { ...baseConnection, executionHarness: 'claude' },
      });
      assert.equal(claudeOut.text, 'claude-ok');

      const codexOut = await runWithExecutionHarnessBridge(runtimes, {
        ...baseInput,
        connection: { ...baseConnection, executionHarness: 'codex' },
      });
      assert.equal(codexOut.text, 'codex-ok');

      assert.equal(upstreamHits[0]?.path, '/v1/messages');
      assert.equal(upstreamHits[0]?.xApiKey, 'magpie-gw-secret');
      assert.equal(upstreamHits[0]?.auth, undefined);
      assert.equal(JSON.parse(upstreamHits[0]!.body).model, 'anthropic/claude-sonnet-5');

      assert.equal(upstreamHits[1]?.path, '/v1/responses');
      assert.equal(upstreamHits[1]?.auth, 'Bearer magpie-gw-secret');
      assert.equal(JSON.parse(upstreamHits[1]!.body).model, 'anthropic/claude-sonnet-5');
    } finally {
      await new Promise<void>((resolve) => mockMagpie.close(() => resolve()));
    }
  });

  it('forwards presetId and authMode in forwardPiCompactUpstream for Magpie attribution and single Anthropic header (CR P0-2)', async () => {
    const captured: Array<{ path: string; auth?: string; xApiKey?: string; ua?: string }> = [];
    const server = createServer((req, res) => {
      void (async () => {
        await readBody(req);
        captured.push({
          path: req.url ?? '',
          auth: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
          xApiKey: typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : undefined,
          ua: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined,
        });
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end('data: {"ok":true}\n\n');
      })();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as { port: number }).port;

    const baseConn: Connection = {
      id: 'conn-magpie-compact',
      version: 1,
      name: 'Magpie',
      kind: 'pi',
      presetId: MAGPIE_PRESET_ID,
      baseUrl: `http://127.0.0.1:${port}/v1`,
      protocol: 'openai-chat',
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };

    const mockRes = () => {
      const chunks: string[] = [];
      return {
        writableEnded: false,
        headersSent: false,
        writeHead() {
          this.headersSent = true;
          return this;
        },
        write(chunk: string | Buffer) {
          chunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
          return true;
        },
        end(chunk?: string | Buffer) {
          if (chunk) chunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
          this.writableEnded = true;
          return this;
        },
        chunks,
      };
    };

    try {
      // Case A: Loopback Magpie without Gateway Key -> injects magpie-tidehand & real TideHand UA
      const outA = mockRes();
      const resA = await forwardPiCompactUpstream({
        connection: baseConn,
        modelId: 'openai/gpt-5.5',
        destination: `http://127.0.0.1:${port}/v1`,
        protocol: 'openai-chat',
        actionPath: 'chat/completions',
        isChatGptSiwc: false,
        activeCredentials: {},
        content: { model: 'openai/gpt-5.5', messages: [{ role: 'user', content: 'summarize' }] },
        incomingHeaders: {},
        upstreamSignal: new AbortController().signal,
        response: outA as unknown as ServerResponse,
        isClosed: () => false,
      });
      assert.equal(resA.error, undefined);

      // Case B: Magpie Anthropic protocol with Gateway Key -> sends ONLY x-api-key, never dual Authorization
      const outB = mockRes();
      const resB = await forwardPiCompactUpstream({
        connection: { ...baseConn, baseUrl: `http://127.0.0.1:${port}`, protocol: 'anthropic-messages' },
        modelId: 'anthropic/claude-sonnet-5',
        destination: `http://127.0.0.1:${port}`,
        protocol: 'anthropic-messages',
        actionPath: 'v1/messages',
        isChatGptSiwc: false,
        activeCredentials: { apiKey: 'gw-secret' },
        content: { model: 'anthropic/claude-sonnet-5', messages: [{ role: 'user', content: 'summarize' }] },
        incomingHeaders: {},
        upstreamSignal: new AbortController().signal,
        response: outB as unknown as ServerResponse,
        isClosed: () => false,
      });
      assert.equal(resB.error, undefined);

      assert.equal(captured[0]?.path, '/v1/chat/completions');
      assert.equal(captured[0]?.auth, `Bearer ${MAGPIE_APP_KEY}`);
      assert.equal(captured[0]?.ua, MAGPIE_USER_AGENT);

      assert.equal(captured[1]?.path, '/v1/messages');
      assert.equal(captured[1]?.xApiKey, 'gw-secret');
      assert.equal(captured[1]?.auth, undefined);
      assert.equal(captured[1]?.ua, MAGPIE_USER_AGENT);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
