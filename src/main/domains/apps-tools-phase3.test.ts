import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  REMOTE_ACTION_ALLOWLIST,
  REMOTE_DENIED_DESKTOP_ACTIONS,
} from '../../../packages/remote-protocol/src/allowlist';
import { APP_CATALOG } from '../../shared/app-catalog';
import { HostError, type Item, type Runs, type Store } from '../../shared/host';
import { createComputerUse } from '../integrations/computer-use';
import { createCuaSafetyGuard, parseMacSecureInputFromIoreg } from '../integrations/cua-safety';
import { createLocalAgentApi } from '../local-agent/index';
import { createWebSearch } from './web-search';

function createMemoryStore(): Store {
  const records = new Map<string, Map<string, Item>>();
  return {
    get<T extends Item>(scope: string, id: string) {
      return structuredClone(records.get(scope)?.get(id)) as T | undefined;
    },
    list<T extends Item>(scope: string) {
      return structuredClone([...(records.get(scope)?.values() ?? [])]) as T[];
    },
    put<T extends Item>(scope: string, item: T) {
      const rows = records.get(scope) ?? new Map<string, Item>();
      rows.set(item.id, structuredClone(item));
      records.set(scope, rows);
      return item;
    },
    remove(scope, id) {
      records.get(scope)?.delete(id);
    },
    transaction<T>(fn: () => T) {
      return fn();
    },
  };
}

function createMemorySecrets() {
  const map = new Map<string, string>();
  return {
    get: async (id: string) => map.get(id),
    set: async (id: string, value: string) => {
      map.set(id, value);
    },
    remove: async (id: string) => {
      map.delete(id);
    },
  };
}

describe('Apps & Tools Phase 3: Web Search live test, CUA safety & cancel, Local API health, catalog version', () => {
  it('webSearch.test verifies active provider, returns latency/count, and respects missing BYO key', async () => {
    const store = createMemoryStore();
    const secrets = createMemorySecrets();
    const search = createWebSearch(store, secrets, {
      fetchImpl: async (url) => {
        if (String(url).includes('api.tavily.com/search')) {
          return new Response(
            JSON.stringify({
              results: [
                { title: 'TideHand Docs', url: 'https://tidehand.app/docs', content: 'Minimalist AI desktop.' },
                { title: 'TideHand GitHub', url: 'https://github.com/FiftySea-Labs/tidehand', content: 'Open source.' },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response('Not found', { status: 404 });
      },
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
    });

    await search.handlers['webSearch.saveSettings']!({ provider: 'tavily' });
    await assert.rejects(
      () => Promise.resolve(search.handlers['webSearch.test']!({})),
      (err: unknown) => err instanceof HostError && err.code === 'WEB_SEARCH_NOT_CONFIGURED',
    );

    await search.handlers['webSearch.saveSettings']!({ provider: 'tavily', apiKey: 'tvly-test-key' });
    const res = (await search.handlers['webSearch.test']!({ query: 'TideHand' })) as {
      ok: boolean;
      provider: string;
      resultCount: number;
      latencyMs: number;
      sampleTitle?: string;
    };
    assert.equal(res.ok, true);
    assert.equal(res.provider, 'tavily');
    assert.equal(res.resultCount, 2);
    assert.equal(res.sampleTitle, 'TideHand Docs');
    assert.ok(res.latencyMs >= 1);
  });

  it('CuaSafetyGuard fails closed on locked screen and macOS Secure Input for both read-only and mutating actions', async () => {
    let locked = true;
    let secureInput = false;
    const guard = createCuaSafetyGuard({
      isScreenLocked: () => locked,
      isSecureInputEnabled: () => secureInput,
    });

    await assert.rejects(
      () => guard.runGuarded(false, async () => 'should-block-readonly'),
      (err: unknown) => err instanceof HostError && err.code === 'CUA_SCREEN_LOCKED',
    );

    await assert.rejects(
      () => guard.runGuarded(true, async () => 'should-block'),
      (err: unknown) => err instanceof HostError && err.code === 'CUA_SCREEN_LOCKED',
    );

    locked = false;
    secureInput = true;
    await assert.rejects(
      () => guard.runGuarded(false, async () => 'should-block-readonly'),
      (err: unknown) => err instanceof HostError && err.code === 'CUA_SECURE_INPUT_ACTIVE',
    );
    await assert.rejects(
      () => guard.runGuarded(true, async () => 'should-block'),
      (err: unknown) => err instanceof HostError && err.code === 'CUA_SECURE_INPUT_ACTIVE',
    );

    secureInput = false;
    assert.equal(await guard.runGuarded(false, async () => 'ok-readonly'), 'ok-readonly');
    assert.equal(await guard.runGuarded(true, async () => 'ok-mutating'), 'ok-mutating');
  });

  it('parseMacSecureInputFromIoreg parses root IOConsoleUsers output accurately', () => {
    const normalRoot = `
+-o Root  <class IORegistryEntry, id 0x100000100>
  {
    "IOConsoleUsers" = ({"kCGSSessionOnConsoleKey"=Yes,"kCGSessionLoginDoneKey"=Yes,"kCGSSessionUserIDKey"=501})
  }
`;
    const zeroPid = `
+-o Root  <class IORegistryEntry, id 0x100000100>
  {
    "IOConsoleUsers" = ({"kCGSSessionOnConsoleKey"=Yes,"kCGSSessionSecureInputPID"=0})
  }
`;
    const activeSecureInput = `
+-o Root  <class IORegistryEntry, id 0x100000100>
  {
    "IOConsoleUsers" = ({"kCGSSessionOnConsoleKey"=Yes,"kCGSSessionSecureInputPID"=612,"kCGSessionLoginDoneKey"=Yes})
  }
`;
    assert.equal(parseMacSecureInputFromIoreg(''), false);
    assert.equal(parseMacSecureInputFromIoreg(normalRoot), false);
    assert.equal(parseMacSecureInputFromIoreg(zeroPid), false);
    assert.equal(parseMacSecureInputFromIoreg(activeSecureInput), true);
  });

  it('computer.cancelInstall aborts cleanly and allows immediate retry without reusing the cancelled promise', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tidehand-p3-cua-cancel-'));
    try {
      const store = createMemoryStore();
      let fetchCalls = 0;
      let releaseFirst!: () => void;
      const firstStarted = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let releaseSecond!: () => void;
      const secondStarted = new Promise<void>((resolve) => {
        releaseSecond = resolve;
      });

      const computer = createComputerUse(store, dir, {
        assetOverride: {
          repository: 'https://github.com/trycua/cua',
          license: 'MIT',
          version: '0.52.9',
          tag: 'cua-driver-rs-v0.52.9',
          asset: 'cua-driver-rs-0.52.9-darwin-universal-binary.tar.gz',
          url: 'https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.52.9/cua-driver-rs-0.52.9-darwin-universal-binary.tar.gz',
          downloadBytes: 1024,
          expandedLimit: 4096,
          assetSha256: '0'.repeat(64),
          binarySha256: '0'.repeat(64),
          executable: 'cua-driver',
        },
        fetchAsset: (_url, init) => {
          fetchCalls += 1;
          const callNum = fetchCalls;
          return new Promise((_resolve, reject) => {
            if (callNum === 1) releaseFirst();
            if (callNum === 2) releaseSecond();
            init?.signal?.addEventListener('abort', () => {
              reject(new DOMException('Aborted', 'AbortError'));
            });
          });
        },
      });

      const firstInstall = Promise.resolve(computer.handlers['computer.installDriver']!({}));
      await firstStarted;

      const afterCancel = (await computer.handlers['computer.cancelInstall']!({})) as {
        driver: { status: string; lastError?: string };
      };
      assert.equal(afterCancel.driver.status, 'not_installed');
      assert.equal(afterCancel.driver.lastError, undefined);

      // Immediately retry before awaiting the cancelled first promise — must start a fresh fetch.
      const secondInstall = Promise.resolve(computer.handlers['computer.installDriver']!({}));
      await secondStarted;
      assert.equal(fetchCalls, 2);

      await firstInstall;
      const midView = (await computer.handlers['computer.settings']!({})) as {
        driver: { status: string; lastError?: string };
      };
      assert.equal(midView.driver.status, 'downloading');

      await computer.handlers['computer.cancelInstall']!({});
      const settledSecond = (await secondInstall) as { driver: { status: string; lastError?: string } };
      assert.equal(settledSecond.driver.status, 'not_installed');
      assert.equal(settledSecond.driver.lastError, undefined);
      await computer.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('localApi.health reports running loopback health and latency, and returns running=false when stopped', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tidehand-p3-local-api-'));
    try {
      const store = createMemoryStore();
      const stubRuns = {
        get: () => undefined,
        list: () => [],
        start: () => {
          throw new HostError('UNSUPPORTED');
        },
        cancel: () => {
          throw new HostError('UNSUPPORTED');
        },
        events: () => [],
      } as unknown as Runs;
      const api = createLocalAgentApi(store, stubRuns, dir, {
        submitBotMessage: () => {
          throw new HostError('UNSUPPORTED');
        },
        startFlow: () => {
          throw new HostError('UNSUPPORTED');
        },
      });

      const stopped = (await api.handlers['localApi.health']!({})) as { ok: boolean; running: boolean };
      assert.equal(stopped.ok, false);
      assert.equal(stopped.running, false);

      await api.handlers['localApi.setEnabled']!({ enabled: true });
      const healthy = (await api.handlers['localApi.health']!({})) as {
        ok: boolean;
        running: boolean;
        statusCode?: number;
        latencyMs?: number;
      };
      assert.equal(healthy.ok, true);
      assert.equal(healthy.running, true);
      assert.equal(healthy.statusCode, 200);
      assert.ok((healthy.latencyMs ?? 0) >= 1);

      await api.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('updates curated Apple Apps MCP to mcp-icloud@2.2.2 and keeps new handlers local-only', () => {
    const apple = APP_CATALOG.find((item) => item.id === 'apple-apps');
    assert.ok(apple);
    assert.deepEqual(apple.args, ['-y', 'mcp-icloud@2.2.2']);

    for (const action of ['webSearch.test', 'computer.cancelInstall', 'localApi.health'] as const) {
      assert.ok(
        (REMOTE_DENIED_DESKTOP_ACTIONS as readonly string[]).includes(action),
        `${action} should be local-only`,
      );
      assert.equal(REMOTE_ACTION_ALLOWLIST.has(action), false, `${action} must never be remote-callable`);
    }
  });
});
