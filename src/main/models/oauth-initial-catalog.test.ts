import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { Data } from '../../shared/host';
import { providerOAuthDescriptor } from '../../shared/provider-oauth';
import { openWorkspace } from '../storage/sqlite';
import { createModels } from './index';
import type { OAuthService } from './oauth';
import { TABLE } from './routes';
import { onboardingSettings } from './settings-onboarding';
import type { Connection, Kind, ListedModel, Model, Runtime, Secrets } from './types';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeSecrets(): Secrets {
  const map = new Map<string, string>();
  return {
    async isAvailable() {
      return true;
    },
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

function makeStubRuntime(piCatalog?: Runtime['catalog']): Record<Kind, Runtime> {
  const noopRun: Runtime['run'] = async () => ({ text: '' });
  const base: Runtime = { tools: true, run: noopRun };
  return {
    pi: { tools: true, run: noopRun, ...(piCatalog ? { catalog: piCatalog } : {}) },
    codex: base,
    claude: base,
    antigravity: base,
    opencode: base,
    'acp-plugin': base,
  };
}

function makeFakeOAuth(presetId: string): OAuthService {
  const descriptor = providerOAuthDescriptor(presetId);
  assert.ok(descriptor, `missing OAuth descriptor for ${presetId}`);
  return {
    consumeAuthorized: () => ({
      presetId,
      descriptor,
      blob: {
        access_token: 'oauth-token-123',
        identity: 'user@example.com',
        obtained_at: Date.now(),
      },
    }),
    resolveCredentials: async () => ({
      apiKey: 'oauth-token-123',
      baseUrl: 'https://api.minimaxi.com/anthropic',
    }),
  } as unknown as OAuthService;
}

describe('Q3 initial catalog discovery for OAuth and env API key imports', () => {
  it('runs live catalog discovery on commitOAuthConnection even when preset has bundled models and merges metadata', async () => {
    const dir = makeTempDir('th-q3-oauth-live-');
    try {
      const store = openWorkspace(join(dir, 'workspace.sqlite'));
      const secrets = makeSecrets();
      let catalogCalls = 0;
      const storedModels: ListedModel[] = [];

      const handlers = onboardingSettings({
        store,
        secrets,
        oauth: makeFakeOAuth('minimax-cn'),
        runtime: makeStubRuntime(async () => {
          catalogCalls += 1;
          return [
            { modelId: 'MiniMax-M3', name: 'MiniMax-M3' },
            { modelId: 'MiniMax-M4-Preview', name: 'MiniMax M4 Preview', contextWindow: 512_000 },
          ];
        }),
        connectionOf(id: unknown) {
          const item = store.get<Connection>(TABLE.connection, String(id));
          if (!item) throw new Error('missing connection');
          return item;
        },
        publicConnection(conn: Connection): Data {
          return { ...conn };
        },
        storeCatalog(_conn: Connection, models: ListedModel[]): Data[] {
          storedModels.splice(0, storedModels.length, ...models);
          return models as unknown as Data[];
        },
      });

      const created = (await handlers['models.commitOAuthConnection']({
        sessionId: 'sess-live',
      })) as Connection;

      assert.equal(catalogCalls, 1, 'must invoke runtime.pi.catalog even when preset has bundled models');
      assert.equal(created.catalogStatus, 'passed');
      assert.equal(storedModels.length, 2);

      const m3 = storedModels.find((m) => m.modelId === 'MiniMax-M3');
      assert.ok(m3, 'discovered MiniMax-M3 should be stored');
      assert.equal(m3.name, 'MiniMax M3', 'should inherit curated display name from bundled preset');
      assert.equal(m3.contextWindow, 1_000_000, 'should inherit bundled contextWindow metadata');

      const m4 = storedModels.find((m) => m.modelId === 'MiniMax-M4-Preview');
      assert.ok(m4, 'brand-new discovered model should be preserved');
      assert.equal(m4.contextWindow, 512_000);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('falls back to bundled preset models and marks catalogStatus unverified when live OAuth discovery fails', async () => {
    const dir = makeTempDir('th-q3-oauth-fallback-');
    try {
      const store = openWorkspace(join(dir, 'workspace.sqlite'));
      const secrets = makeSecrets();
      const storedModels: ListedModel[] = [];

      const handlers = onboardingSettings({
        store,
        secrets,
        oauth: makeFakeOAuth('minimax-cn'),
        runtime: makeStubRuntime(async () => {
          throw new Error('network down');
        }),
        connectionOf(id: unknown) {
          const item = store.get<Connection>(TABLE.connection, String(id));
          if (!item) throw new Error('missing connection');
          return item;
        },
        publicConnection(conn: Connection): Data {
          return { ...conn };
        },
        storeCatalog(_conn: Connection, models: ListedModel[]): Data[] {
          storedModels.splice(0, storedModels.length, ...models);
          return models as unknown as Data[];
        },
      });

      const created = (await handlers['models.commitOAuthConnection']({
        sessionId: 'sess-fallback',
      })) as Connection;

      assert.equal(created.catalogStatus, 'unverified');
      assert.ok(storedModels.length >= 2, 'should fall back to bundled minimax-cn preset models');
      assert.ok(
        storedModels.some((m) => m.modelId === 'MiniMax-M3'),
        'updated bundled minimax-cn preset should include MiniMax-M3',
      );
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns the refreshed connection from models.importEnvApiKey after live catalog discovery', async () => {
    const dir = makeTempDir('th-q3-env-import-');
    const prevKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = 'sk-test-env-key-1234567890';
    try {
      const store = openWorkspace(join(dir, 'workspace.sqlite'));
      const secrets = makeSecrets();
      const models = createModels(store, secrets, {
        runtimeRoot: join(dir, 'runtimes'),
        dataRoot: dir,
        startRuntimeUpdateScheduler: false,
        runtimes: makeStubRuntime(async () => [
          { modelId: 'gpt-5.2-live', name: 'GPT-5.2 Live', contextWindow: 400_000 },
        ]),
      });

      const result = (await models.handlers['models.importEnvApiKey']({
        confirm: true,
        envVar: 'OPENAI_API_KEY',
      })) as { connection: Connection };

      assert.equal(result.connection.catalogStatus, 'passed');
      const stored = store.list<Model>(TABLE.model).filter((m) => m.connectionId === result.connection.id);
      assert.ok(
        stored.some((m) => m.modelId === 'gpt-5.2-live'),
        'live refreshed model should be stored on env API key import',
      );
      store.close();
    } finally {
      if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevKey;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
