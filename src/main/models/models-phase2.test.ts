import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { REMOTE_DENIED_DESKTOP_ACTIONS } from '../../../packages/remote-protocol/src/allowlist';
import { HostError, type Item, type Store } from '../../shared/host';
import {
  ALL_TOOL_RUNTIME_IDS,
  compareSemver,
  DEFAULT_RUNTIME_UPDATE_PREFERENCES,
  parseSemverString,
  type ManagedRuntime,
  type RuntimesInventoryResponse,
} from '../../shared/model-runtimes';
import { searchSettingsPlaces } from '../../shared/settings-places';
import { openWorkspace } from '../storage/sqlite';
import { createModels } from './index';
import { darwinArm64Assets, darwinX64Assets, type RuntimeAsset } from './runtimes/assets';
import type { RuntimeManager } from './runtimes/manager';
import { MIN_SUPPORTED_RUNTIME_VERSIONS, parseRuntimeVersionOutput } from './runtimes/probe';
import {
  computeGitHubDynamicExpandedLimit,
  createRuntimeUpdateService,
  GITHUB_DYNAMIC_EXPANSION_MULTIPLIER,
} from './runtimes/update-service';
import type { Secrets } from './types';

function createMemoryStore(): Store {
  const tables = new Map<string, Map<string, Item>>();
  const ensureTable = (name: string) => {
    let table = tables.get(name);
    if (!table) {
      table = new Map();
      tables.set(name, table);
    }
    return table;
  };
  return {
    get<T extends Item = Item>(table: string, id: string): T | undefined {
      return ensureTable(table).get(id) as T | undefined;
    },
    list<T extends Item = Item>(table: string): T[] {
      return [...ensureTable(table).values()] as T[];
    },
    put<T extends Item>(table: string, item: T): T {
      ensureTable(table).set(item.id, item);
      return item;
    },
    remove(table: string, id: string): void {
      ensureTable(table).delete(id);
    },
    transaction<T>(write: () => T): T {
      return write();
    },
  };
}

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

function createFakeManaged(active: Partial<Record<ManagedRuntime, { path: string; version: string }>> = {}) {
  const invalidated: ManagedRuntime[] = [];
  const installedAssets: Array<{ kind: ManagedRuntime; asset: RuntimeAsset }> = [];
  const restored: ManagedRuntime[] = [];
  const manager = {
    status: (kind: ManagedRuntime) => ({ kind, phase: 'idle' as const }),
    ensure: async () => {
      throw new Error('unexpected ensure');
    },
    executable: async () => {
      throw new Error('unexpected executable');
    },
    activeDownloadCount: () => 0,
    invalidate: (kind: ManagedRuntime) => {
      invalidated.push(kind);
    },
    readActiveManaged: async (kind: ManagedRuntime) => active[kind],
    installSpecificAsset: async (kind: ManagedRuntime, asset: RuntimeAsset) => {
      installedAssets.push({ kind, asset });
      active[kind] = { path: `/managed/${kind}/${asset.version}`, version: asset.version };
      return { path: `/managed/${kind}/${asset.version}`, source: 'managed' as const, version: asset.version };
    },
    restorePinned: async (kind: ManagedRuntime) => {
      restored.push(kind);
      return { path: `/managed/${kind}/pinned`, source: 'managed' as const, version: '0.172.0' };
    },
    close: async () => {},
  } as unknown as RuntimeManager;
  return { manager, invalidated, installedAssets, restored };
}

describe('Models Phase 2 — Unified Runtime Version & Update Center', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('parses and compares semver strings accurately across CLI formats', () => {
    assert.equal(parseSemverString('codex-cli 0.175.0'), '0.175.0');
    assert.equal(parseSemverString('rust-v0.172.0'), '0.172.0');
    assert.equal(parseSemverString('Python 3.13.2'), '3.13.2');
    assert.equal(parseSemverString('v22.14.0'), '22.14.0');
    assert.equal(parseRuntimeVersionOutput('codex', 'codex-cli 0.180.1'), '0.180.1');

    assert.equal(compareSemver('0.172.0', '0.175.0'), -1);
    assert.equal(compareSemver('0.175.0', '0.172.0'), 1);
    assert.equal(compareSemver('2.2.5', '2.2.5'), 0);
    assert.equal(compareSemver('2.2.5-beta.1', '2.2.5'), -1);
    assert.equal(compareSemver(MIN_SUPPORTED_RUNTIME_VERSIONS.codex, '0.172.0'), -1);
  });

  it('serves offline-first inventory with zero network requests and detects sherpa-onnx marker', async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'tidehand-phase2-'));
    tempDirs.push(dataRoot);
    const sherpaDir = join(dataRoot, 'dictation-runtimes', 'sherpa-onnx');
    await mkdir(join(sherpaDir, 'bin'), { recursive: true });
    const entryBin = join(sherpaDir, 'bin', 'sherpa-onnx-offline');
    await writeFile(entryBin, '#!/bin/sh\necho ok\n', { mode: 0o755 });
    await chmod(entryBin, 0o755);
    await writeFile(
      join(sherpaDir, 'installed.json'),
      JSON.stringify({ id: 'sherpa-onnx', version: '2.0.3', entry: 'bin/sherpa-onnx-offline' }),
    );

    const store = createMemoryStore();
    const { manager } = createFakeManaged({
      codex: { path: '/managed/codex/bin/codex', version: '0.172.0' },
    });
    let fetchCalls = 0;

    const service = createRuntimeUpdateService({
      store,
      dataRoot,
      managed: manager,
      fetchImpl: (async () => {
        fetchCalls += 1;
        throw new Error('unexpected network call');
      }) as unknown as typeof fetch,
      startScheduler: false,
      platform: 'darwin',
      arch: 'arm64',
      probeLocalTool: async (id) => {
        if (id === 'python') return { path: '/opt/homebrew/bin/python3', version: '3.13.1', source: 'local' };
        if (id === 'sherpa-onnx') {
          return { path: entryBin, version: '2.0.3', source: 'managed' };
        }
        return {};
      },
    });

    try {
      const inv = await service.inventory({ checkUpdates: false });
      assert.equal(fetchCalls, 0);
      assert.deepEqual(
        inv.tools.map((t) => t.id),
        [...ALL_TOOL_RUNTIME_IDS],
      );
      assert.deepEqual(inv.preferences, DEFAULT_RUNTIME_UPDATE_PREFERENCES);
      assert.equal(inv.tools.filter((t) => t.group === 'harness').length, 6);
      assert.equal(inv.tools.filter((t) => t.group === 'toolchain').length, 5);

      const codex = inv.tools.find((t) => t.id === 'codex')!;
      assert.equal(codex.source, 'managed');
      assert.equal(codex.installedVersion, '0.172.0');
      assert.equal(codex.updateAvailable, false);

      const sherpa = inv.tools.find((t) => t.id === 'sherpa-onnx')!;
      assert.equal(sherpa.source, 'managed');
      assert.equal(sherpa.installedVersion, '2.0.3');
    } finally {
      service.close();
    }
  });

  it('coalesces concurrent online checks, retries anonymously on GitHub 401/403, never downgrades, and preserves cache offline', async () => {
    const store = createMemoryStore();
    const { manager } = createFakeManaged({
      codex: { path: '/managed/codex/bin/codex', version: '0.172.0' },
    });

    let codexCalls = 0;
    let offline = false;
    const sha256 = 'a'.repeat(64);
    const fetchMock = async (input: RequestInfo | URL, init?: RequestInit) => {
      if (offline) throw new Error('ENETUNREACH');
      const url = String(input);
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;

      if (url.includes('openai/codex/releases/latest')) {
        codexCalls += 1;
        if (auth) {
          return new Response('Unauthorized', { status: 401 });
        }
        return Response.json({
          tag_name: 'rust-v0.180.0',
          html_url: 'https://github.com/openai/codex/releases/tag/rust-v0.180.0',
          assets: [
            {
              name: 'codex-package-aarch64-apple-darwin.tar.gz',
              browser_download_url:
                'https://github.com/openai/codex/releases/download/rust-v0.180.0/codex-package-aarch64-apple-darwin.tar.gz',
              size: 180_000_000,
              digest: `sha256:${sha256}`,
            },
          ],
        });
      }
      if (url.includes('registry.npmjs.org/@opencode')) {
        return Response.json({ version: '2.2.5' });
      }
      if (url.includes('registry.npmjs.org/@anthropic-ai')) {
        return Response.json({ version: '2.1.10' });
      }
      if (url.includes('endoflife.date/api/python.json')) {
        return Response.json([{ cycle: '3.13', latest: '3.13.3' }]);
      }
      if (url.includes('nodejs.org/dist/index.json')) {
        return Response.json([{ version: 'v22.14.0', lts: 'Jod' }]);
      }
      if (url.includes('trycua/cua/releases')) {
        return Response.json([
          {
            tag_name: 'cua-driver-rs-v0.53.0',
            html_url: 'https://github.com/trycua/cua/releases/tag/cua-driver-rs-v0.53.0',
          },
        ]);
      }
      return Response.json({ tag_name: 'v1.6.5', html_url: 'https://github.com/example/releases/tag/v1.6.5' });
    };

    const service = createRuntimeUpdateService({
      store,
      dataRoot: '/tmp/tidehand-test',
      managed: manager,
      fetchImpl: fetchMock as unknown as typeof fetch,
      ghTokenProvider: async () => 'expired-token',
      startScheduler: false,
      platform: 'darwin',
      arch: 'arm64',
      probeLocalTool: async (id) => {
        if (id === 'opencode') return { path: '/opt/homebrew/bin/opencode', version: '2.3.0', source: 'local' };
        if (id === 'python') return { path: '/opt/homebrew/bin/python3', version: '3.13.1', source: 'local' };
        return {};
      },
    });

    try {
      const [first, second] = await Promise.all([
        service.inventory({ checkUpdates: true, ids: ['codex', 'opencode', 'python'] }),
        service.inventory({ checkUpdates: true, ids: ['codex', 'opencode', 'python'] }),
      ]);
      // One auth attempt (401) + one anonymous retry (200), coalesced across both concurrent calls.
      assert.equal(codexCalls, 2);

      const codex = first.tools.find((t) => t.id === 'codex')!;
      assert.equal(codex.latestVersion, '0.180.0');
      assert.equal(codex.updateAvailable, true);
      assert.equal(codex.checkStatus, 'checked');
      assert.equal(second.tools.find((t) => t.id === 'codex')?.latestVersion, '0.180.0');

      const opencode = first.tools.find((t) => t.id === 'opencode')!;
      assert.equal(opencode.installedVersion, '2.3.0');
      assert.equal(opencode.latestVersion, '2.2.5');
      assert.equal(opencode.updateAvailable, false);

      const python = first.tools.find((t) => t.id === 'python')!;
      assert.equal(python.latestVersion, '3.13.3');
      assert.equal(python.updateAvailable, true);

      // Offline failure preserves cached latestVersion & checkedAt while setting checkStatus='failed'.
      offline = true;
      const offlineInv = await service.inventory({ checkUpdates: true, ids: ['codex'] });
      const offlineCodex = offlineInv.tools[0]!;
      assert.equal(offlineCodex.checkStatus, 'failed');
      assert.equal(offlineCodex.latestVersion, '0.180.0');
      assert.ok((offlineCodex.checkedAt ?? 0) > 0);
    } finally {
      service.close();
    }
  });

  it('persists preferences, switches runtime sources, respects busy guard, and installs verified upstream updates', async () => {
    const store = createMemoryStore();
    const { manager, invalidated, installedAssets, restored } = createFakeManaged({
      codex: { path: '/managed/codex/bin/codex', version: '0.172.0' },
    });
    let busy = true;
    const sha256 = 'b'.repeat(64);
    const fetchMock = async () =>
      Response.json({
        tag_name: 'rust-v0.181.0',
        html_url: 'https://github.com/openai/codex/releases/tag/rust-v0.181.0',
        assets: [
          {
            name: 'codex-package-aarch64-apple-darwin.tar.gz',
            browser_download_url:
              'https://github.com/openai/codex/releases/download/rust-v0.181.0/codex-package-aarch64-apple-darwin.tar.gz',
            size: 180_000_000,
            digest: `sha256:${sha256}`,
          },
        ],
      });

    const service = createRuntimeUpdateService({
      store,
      dataRoot: '/tmp/tidehand-test',
      managed: manager,
      fetchImpl: fetchMock as unknown as typeof fetch,
      isBusy: () => busy,
      startScheduler: false,
      platform: 'darwin',
      arch: 'arm64',
      pinnedAssetsOverride: darwinArm64Assets,
      probeLocalTool: async (id) =>
        id === 'codex' ? { path: '/opt/homebrew/bin/codex', version: '0.176.0', source: 'local' } : {},
    });

    try {
      const updatedPrefs = service.updatePreferences({ autoCheck: false, autoUpdateManaged: true });
      assert.deepEqual(updatedPrefs, { autoCheck: false, autoUpdateManaged: true });

      const localSnap = await service.setSourcePreference('codex', 'local');
      assert.ok(invalidated.includes('codex'));
      assert.equal(localSnap.source, 'local');
      assert.equal(localSnap.installedVersion, '0.176.0');

      await service.setSourcePreference('codex', 'managed');

      const deferred = await service.updateRuntime('codex', 'latest');
      assert.equal(deferred.phase, 'pending_apply');
      assert.equal(installedAssets.length, 0);

      busy = false;
      const upgraded = await service.updateRuntime('codex', 'latest');
      assert.equal(installedAssets.length, 1);
      assert.equal(installedAssets[0]!.asset.version, '0.181.0');
      assert.equal(installedAssets[0]!.asset.sha256, sha256);
      assert.equal(upgraded.installedVersion, '0.181.0');

      await service.updateRuntime('codex', 'pinned');
      assert.deepEqual(restored, ['codex']);
    } finally {
      service.close();
    }

    const reloaded = createRuntimeUpdateService({
      store,
      dataRoot: '/tmp/tidehand-test',
      managed: manager,
      startScheduler: false,
    });
    assert.deepEqual(reloaded.getPreferences(), { autoCheck: false, autoUpdateManaged: true });
    reloaded.close();
  });

  it('wires runtime IPC handlers in createModels and registers remote deny-list & settings search', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tidehand-phase2-host-'));
    tempDirs.push(dir);
    const store = openWorkspace(dir);
    const models = createModels(store, memorySecrets(), {
      runtimeRoot: join(dir, 'model-runtimes'),
      dataRoot: dir,
      startRuntimeUpdateScheduler: false,
    });
    try {
      const inv = (await models.handlers['models.runtimesInventory']({
        checkUpdates: false,
        ids: ['python', 'node'],
      })) as RuntimesInventoryResponse;
      assert.equal(inv.tools.length, 2);
      assert.deepEqual(inv.preferences, DEFAULT_RUNTIME_UPDATE_PREFERENCES);

      const prefs = await models.handlers['models.updateRuntimePreferences']({
        autoCheck: false,
        autoUpdateManaged: true,
      });
      assert.deepEqual(prefs, { autoCheck: false, autoUpdateManaged: true });
    } finally {
      await models.close?.();
      store.close();
    }

    assert.ok(REMOTE_DENIED_DESKTOP_ACTIONS.includes('models.updateRuntimePreferences'));
    assert.ok(REMOTE_DENIED_DESKTOP_ACTIONS.includes('models.setRuntimeSource'));
    assert.ok(REMOTE_DENIED_DESKTOP_ACTIONS.includes('models.updateRuntime'));
    assert.ok(REMOTE_DENIED_DESKTOP_ACTIONS.includes('models.updateAllRuntimes'));

    assert.ok(searchSettingsPlaces('python').some((p) => p.id === 'runtimes'));
    assert.ok(searchSettingsPlaces('opencode').some((p) => p.id === 'runtimes'));
    assert.ok(searchSettingsPlaces('运行环境').some((p) => p.id === 'runtimes'));
  });

  it('matches darwin-x64 upstream GitHub assets and pinned metadata on Intel Macs', async () => {
    const store = createMemoryStore();
    const { manager, installedAssets, restored } = createFakeManaged({
      codex: { path: '/managed/codex/bin/codex', version: '0.172.0' },
      antigravity: { path: '/managed/antigravity/antigravity', version: '1.5.18' },
      pi: { path: '/managed/pi/pi/pi', version: '1.6.1' },
    });

    const codexX64Sha = 'c'.repeat(64);
    const agyX64Sha = 'd'.repeat(64);
    const piX64Sha = 'e'.repeat(64);
    const arm64Sha = 'f'.repeat(64);

    const fetchMock = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('openai/codex/releases/latest')) {
        return Response.json({
          tag_name: 'rust-v0.185.0',
          html_url: 'https://github.com/openai/codex/releases/tag/rust-v0.185.0',
          assets: [
            {
              name: 'codex-package-aarch64-apple-darwin.tar.gz',
              browser_download_url:
                'https://github.com/openai/codex/releases/download/rust-v0.185.0/codex-package-aarch64-apple-darwin.tar.gz',
              size: 180_000_000,
              digest: `sha256:${arm64Sha}`,
            },
            {
              name: 'codex-package-x86_64-apple-darwin.tar.gz',
              browser_download_url:
                'https://github.com/openai/codex/releases/download/rust-v0.185.0/codex-package-x86_64-apple-darwin.tar.gz',
              size: 195_000_000,
              digest: `sha256:${codexX64Sha}`,
            },
          ],
        });
      }
      if (url.includes('google-antigravity/antigravity-cli/releases/latest')) {
        return Response.json({
          tag_name: '1.6.0',
          html_url: 'https://github.com/google-antigravity/antigravity-cli/releases/tag/1.6.0',
          assets: [
            {
              name: 'agy_cli_mac_arm64.tar.gz',
              browser_download_url:
                'https://github.com/google-antigravity/antigravity-cli/releases/download/1.6.0/agy_cli_mac_arm64.tar.gz',
              size: 86_000_000,
              digest: `sha256:${arm64Sha}`,
            },
            {
              name: 'agy_cli_mac_x64.tar.gz',
              browser_download_url:
                'https://github.com/google-antigravity/antigravity-cli/releases/download/1.6.0/agy_cli_mac_x64.tar.gz',
              size: 92_000_000,
              digest: `sha256:${agyX64Sha}`,
            },
          ],
        });
      }
      if (url.includes('earendil-works/pi/releases/latest')) {
        return Response.json({
          tag_name: 'v1.7.0',
          html_url: 'https://github.com/earendil-works/pi/releases/tag/v1.7.0',
          assets: [
            {
              name: 'pi-darwin-arm64.tar.gz',
              browser_download_url:
                'https://github.com/earendil-works/pi/releases/download/v1.7.0/pi-darwin-arm64.tar.gz',
              size: 48_000_000,
              digest: `sha256:${arm64Sha}`,
            },
            {
              name: 'pi-darwin-x64.tar.gz',
              browser_download_url:
                'https://github.com/earendil-works/pi/releases/download/v1.7.0/pi-darwin-x64.tar.gz',
              size: 51_000_000,
              digest: `sha256:${piX64Sha}`,
            },
          ],
        });
      }
      return Response.json({ version: '2.2.5' });
    };

    const service = createRuntimeUpdateService({
      store,
      dataRoot: '/tmp/tidehand-x64-test',
      managed: manager,
      fetchImpl: fetchMock as unknown as typeof fetch,
      platform: 'darwin',
      arch: 'x64',
      startScheduler: false,
      probeLocalTool: async () => ({}),
    });

    try {
      const inv = await service.inventory({
        checkUpdates: false,
        ids: ['codex', 'pi', 'antigravity', 'opencode', 'cua-driver'],
      });
      for (const kind of ['codex', 'pi', 'antigravity', 'opencode'] as const) {
        const snap = inv.tools.find((t) => t.id === kind)!;
        assert.equal(snap.canManage, true);
        assert.equal(snap.pinnedVersion, darwinX64Assets[kind].version);
      }
      assert.equal(inv.tools.find((t) => t.id === 'cua-driver')?.pinnedVersion, '0.52.9');

      await service.updateRuntime('codex', 'latest');
      await service.updateRuntime('antigravity', 'latest');
      await service.updateRuntime('pi', 'latest');

      assert.equal(installedAssets.length, 3);
      assert.equal(installedAssets[0]!.asset.sha256, codexX64Sha);
      assert.match(installedAssets[0]!.asset.url, /codex-package-x86_64-apple-darwin\.tar\.gz$/u);
      assert.equal(installedAssets[1]!.asset.sha256, agyX64Sha);
      assert.match(installedAssets[1]!.asset.url, /agy_cli_mac_x64\.tar\.gz$/u);
      assert.equal(installedAssets[2]!.asset.sha256, piX64Sha);
      assert.match(installedAssets[2]!.asset.url, /pi-darwin-x64\.tar\.gz$/u);
      assert.equal(installedAssets[2]!.asset.adHocResign, true);

      await service.updateRuntime('pi', 'pinned');
      assert.deepEqual(restored, ['pi']);
    } finally {
      service.close();
    }
  });

  it('opencode npm runtime resolves platform package SHA-512 SRI for one-click updates and latest-first initial install', async () => {
    const store = createMemoryStore();
    const installedAssets: Array<{ kind: ManagedRuntime; asset: RuntimeAsset }> = [];
    const manager = {
      status: () => ({ kind: 'opencode', phase: 'ready' as const, source: 'managed' as const, version: '2.4.4' }),
      ensure: async () => ({ path: '/managed/opencode', source: 'managed' as const, version: '2.4.4' }),
      executable: async () => '/managed/opencode',
      activeDownloadCount: () => 0,
      invalidate: () => {},
      readActiveManaged: async () => ({ path: '/managed/opencode', version: '2.4.4' }),
      installSpecificAsset: async (kind: ManagedRuntime, asset: RuntimeAsset) => {
        installedAssets.push({ kind, asset });
        return { path: `/managed/${kind}-${asset.version}`, source: 'managed' as const, version: asset.version };
      },
      restorePinned: async () => ({ path: '/managed/opencode', source: 'managed' as const, version: '2.4.4' }),
      close: async () => {},
    } as unknown as RuntimeManager;

    const sri = 'sha512-' + 'A'.repeat(86) + '==';
    const fetchMock = async (url: string) => {
      if (url === 'https://registry.npmjs.org/@opencode%2Fcli/latest') {
        return Response.json({ version: '2.5.0' });
      }
      if (url === 'https://registry.npmjs.org/@opencode%2Fcli-darwin-arm64/2.5.0') {
        return Response.json({
          version: '2.5.0',
          dist: {
            tarball: 'https://registry.npmjs.org/@opencode/cli-darwin-arm64/-/cli-darwin-arm64-2.5.0.tgz',
            integrity: sri,
            unpackedSize: 240_000_000,
          },
        });
      }
      return new Response('not found', { status: 404 });
    };

    const service = createRuntimeUpdateService({
      store,
      dataRoot: '/tmp/tidehand-opencode-sri-test',
      managed: manager,
      fetchImpl: fetchMock as unknown as typeof fetch,
      platform: 'darwin',
      arch: 'arm64',
      startScheduler: false,
      probeLocalTool: async () => ({}),
    });

    try {
      const latestAsset = await service.resolveLatestManagedAsset('opencode');
      assert.ok(latestAsset, 'Expected npm platform package dynamic asset');
      assert.equal(latestAsset.version, '2.5.0');
      assert.equal(latestAsset.integrity, sri);
      assert.equal(
        latestAsset.url,
        'https://registry.npmjs.org/@opencode/cli-darwin-arm64/-/cli-darwin-arm64-2.5.0.tgz',
      );
      assert.ok((latestAsset.maxDownloadBytes ?? 0) >= 240_000_000);

      await service.updateRuntime('opencode', 'latest');
      assert.equal(installedAssets.length, 1);
      assert.equal(installedAssets[0]!.kind, 'opencode');
      assert.equal(installedAssets[0]!.asset.version, '2.5.0');
      assert.equal(installedAssets[0]!.asset.integrity, sri);
    } finally {
      service.close();
    }
  });

  it('npm dynamic asset resolution clamps extreme unpackedSize and rejects untrusted tarball paths or credentials', async () => {
    const store = createMemoryStore();
    const manager = {
      status: () => ({ kind: 'opencode', phase: 'ready' as const, source: 'managed' as const, version: '2.4.4' }),
      ensure: async () => ({ path: '/managed/opencode', source: 'managed' as const, version: '2.4.4' }),
      executable: async () => '/managed/opencode',
      activeDownloadCount: () => 0,
      invalidate: () => {},
      readActiveManaged: async () => ({ path: '/managed/opencode', version: '2.4.4' }),
      installSpecificAsset: async () => ({ path: '/managed/opencode', source: 'managed' as const, version: '2.5.0' }),
      restorePinned: async () => ({ path: '/managed/opencode', source: 'managed' as const, version: '2.4.4' }),
      close: async () => {},
    } as unknown as RuntimeManager;

    const sri = 'sha512-' + 'B'.repeat(86) + '==';

    // Extreme unpackedSize is clamped to hard safety bounds (512 MiB download / 1 GiB expanded).
    const clampedService = createRuntimeUpdateService({
      store,
      dataRoot: '/tmp/tidehand-opencode-clamp-test',
      managed: manager,
      fetchImpl: (async (url: string) => {
        if (url === 'https://registry.npmjs.org/@opencode%2Fcli/latest') return Response.json({ version: '2.5.0' });
        if (url === 'https://registry.npmjs.org/@opencode%2Fcli-darwin-arm64/2.5.0') {
          return Response.json({
            version: '2.5.0',
            dist: {
              tarball: 'https://registry.npmjs.org/@opencode/cli-darwin-arm64/-/cli-darwin-arm64-2.5.0.tgz',
              integrity: sri,
              unpackedSize: 20 * 1024 * 1024 * 1024,
            },
          });
        }
        return new Response('not found', { status: 404 });
      }) as unknown as typeof fetch,
      platform: 'darwin',
      arch: 'arm64',
      startScheduler: false,
      probeLocalTool: async () => ({}),
    });
    try {
      const clamped = await clampedService.resolveLatestManagedAsset('opencode');
      assert.ok(clamped);
      assert.equal(clamped.maxDownloadBytes, 512 * 1024 * 1024);
      assert.equal(clamped.expandedLimit, 1024 * 1024 * 1024);
    } finally {
      clampedService.close();
    }

    // Untrusted package pathname or embedded URL credentials are rejected.
    for (const badTarball of [
      'https://registry.npmjs.org/evil-pkg/-/evil-pkg-2.5.0.tgz',
      'https://user:pass@registry.npmjs.org/@opencode/cli-darwin-arm64/-/cli-darwin-arm64-2.5.0.tgz',
    ]) {
      const untrustedService = createRuntimeUpdateService({
        store,
        dataRoot: '/tmp/tidehand-opencode-untrusted-test',
        managed: manager,
        fetchImpl: (async (url: string) => {
          if (url === 'https://registry.npmjs.org/@opencode%2Fcli/latest') return Response.json({ version: '2.5.0' });
          if (url === 'https://registry.npmjs.org/@opencode%2Fcli-darwin-arm64/2.5.0') {
            return Response.json({
              version: '2.5.0',
              dist: { tarball: badTarball, integrity: sri, unpackedSize: 100_000_000 },
            });
          }
          return new Response('not found', { status: 404 });
        }) as unknown as typeof fetch,
        platform: 'darwin',
        arch: 'arm64',
        startScheduler: false,
        probeLocalTool: async () => ({}),
      });
      try {
        assert.equal(await untrustedService.resolveLatestManagedAsset('opencode'), undefined);
      } finally {
        untrustedService.close();
      }
    }
  });

  it('scales GitHub dynamic expandedLimit for growing releases, clamps to 1 GiB, and rejects >512 MiB assets', async () => {
    const store = createMemoryStore();
    const { manager } = createFakeManaged({});
    const agySha = 'a'.repeat(64);

    assert.equal(
      computeGitHubDynamicExpandedLimit(93_174_706, 260_000_000),
      Math.ceil(93_174_706 * GITHUB_DYNAMIC_EXPANSION_MULTIPLIER),
    );
    assert.ok(computeGitHubDynamicExpandedLimit(93_174_706, 260_000_000) > 269_566_160);
    assert.equal(
      computeGitHubDynamicExpandedLimit(99_916_397, 280_000_000),
      Math.ceil(99_916_397 * GITHUB_DYNAMIC_EXPANSION_MULTIPLIER),
    );
    assert.equal(computeGitHubDynamicExpandedLimit(400_000_000, 260_000_000), 1024 * 1024 * 1024);

    const service = createRuntimeUpdateService({
      store,
      dataRoot: '/tmp/tidehand-github-expanded-limit-test',
      managed: manager,
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('google-antigravity/antigravity-cli/releases/latest')) {
          return Response.json({
            tag_name: '1.5.28',
            html_url: 'https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.28',
            assets: [
              {
                name: 'agy_cli_mac_arm64.tar.gz',
                browser_download_url:
                  'https://github.com/google-antigravity/antigravity-cli/releases/download/1.5.28/agy_cli_mac_arm64.tar.gz',
                size: 93_174_706,
                digest: `sha256:${agySha}`,
              },
            ],
          });
        }
        if (url.includes('openai/codex/releases/latest')) {
          return Response.json({
            tag_name: 'rust-v0.199.0',
            html_url: 'https://github.com/openai/codex/releases/tag/rust-v0.199.0',
            assets: [
              {
                name: 'codex-package-aarch64-apple-darwin.tar.gz',
                browser_download_url:
                  'https://github.com/openai/codex/releases/download/rust-v0.199.0/codex-package-aarch64-apple-darwin.tar.gz',
                size: 600 * 1024 * 1024, // Exceeds 512 MiB MAX_DYNAMIC_DOWNLOAD_BYTES ceiling.
                digest: `sha256:${agySha}`,
              },
            ],
          });
        }
        if (url.includes('earendil-works/pi/releases/latest')) {
          return Response.json({
            tag_name: 'v1.9.1',
            html_url: 'https://github.com/earendil-works/pi/releases/tag/v1.9.1',
            assets: [
              {
                name: 'pi-darwin-arm64.tar.gz',
                browser_download_url:
                  'https://github.com/earendil-works/pi/releases/download/v1.9.1/pi-darwin-arm64.tar.gz',
                size: 0, // Invalid zero size must fail closed.
                digest: `sha256:${agySha}`,
              },
            ],
          });
        }
        return new Response('not found', { status: 404 });
      }) as unknown as typeof fetch,
      platform: 'darwin',
      arch: 'arm64',
      startScheduler: false,
      probeLocalTool: async () => ({}),
    });

    try {
      const agyLatest = await service.resolveLatestManagedAsset('antigravity');
      assert.ok(agyLatest);
      assert.equal(agyLatest.version, '1.5.28');
      assert.equal(agyLatest.downloadBytes, 93_174_706);
      assert.equal(agyLatest.expandedLimit, Math.ceil(93_174_706 * GITHUB_DYNAMIC_EXPANSION_MULTIPLIER));
      assert.ok(agyLatest.expandedLimit > 269_566_160);

      // Oversized GitHub asset (>512 MiB) and invalid zero/missing/negative size assets are rejected fail-closed.
      const codexLatest = await service.resolveLatestManagedAsset('codex');
      assert.equal(codexLatest, undefined);
      const piLatest = await service.resolveLatestManagedAsset('pi');
      assert.equal(piLatest, undefined);
    } finally {
      service.close();
    }

    // Missing or negative GitHub asset sizes are also rejected fail-closed.
    for (const badSize of [undefined, -100, '93174706' as unknown as number]) {
      const invalidSizeService = createRuntimeUpdateService({
        store: createMemoryStore(),
        dataRoot: '/tmp/tidehand-github-bad-size-test',
        managed: manager,
        fetchImpl: (async () =>
          Response.json({
            tag_name: '1.5.29',
            html_url: 'https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.29',
            assets: [
              {
                name: 'agy_cli_mac_arm64.tar.gz',
                browser_download_url:
                  'https://github.com/google-antigravity/antigravity-cli/releases/download/1.5.29/agy_cli_mac_arm64.tar.gz',
                ...(badSize !== undefined ? { size: badSize } : {}),
                digest: `sha256:${agySha}`,
              },
            ],
          })) as unknown as typeof fetch,
        platform: 'darwin',
        arch: 'arm64',
        startScheduler: false,
        probeLocalTool: async () => ({}),
      });
      try {
        assert.equal(await invalidSizeService.resolveLatestManagedAsset('antigravity'), undefined);
      } finally {
        invalidSizeService.close();
      }
    }
  });

  it('updateRuntime falls back to pinned baseline on first install failure but surfaces errors on upgrades and cancellations', async () => {
    const agySha = '9'.repeat(64);
    const fetchMock = (async () =>
      Response.json({
        tag_name: '1.5.28',
        html_url: 'https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.28',
        assets: [
          {
            name: 'agy_cli_mac_arm64.tar.gz',
            browser_download_url:
              'https://github.com/google-antigravity/antigravity-cli/releases/download/1.5.28/agy_cli_mac_arm64.tar.gz',
            size: 93_174_706,
            digest: `sha256:${agySha}`,
          },
        ],
      })) as unknown as typeof fetch;

    // 1. Missing managed install + dynamic verification failure -> automatic fallback to pinned baseline.
    {
      const store = createMemoryStore();
      const restored: ManagedRuntime[] = [];
      let active: { path: string; version: string } | undefined;
      const manager = {
        status: () => ({ kind: 'antigravity', phase: active ? ('ready' as const) : ('idle' as const) }),
        ensure: async () => ({ path: '/managed/antigravity', source: 'managed' as const, version: '1.5.18' }),
        executable: async () => '/managed/antigravity',
        activeDownloadCount: () => 0,
        invalidate: () => {},
        readActiveManaged: async () => active,
        installSpecificAsset: async () => {
          throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED', {
            stage: 'unpack',
            reason: 'expanded_limit_exceeded',
          });
        },
        restorePinned: async (kind: ManagedRuntime) => {
          restored.push(kind);
          active = { path: '/managed/antigravity/1.5.18/antigravity', version: '1.5.18' };
          return { path: active.path, source: 'managed' as const, version: '1.5.18' };
        },
        close: async () => {},
      } as unknown as RuntimeManager;

      const service = createRuntimeUpdateService({
        store,
        dataRoot: '/tmp/tidehand-fallback-test-1',
        managed: manager,
        fetchImpl: fetchMock,
        platform: 'darwin',
        arch: 'arm64',
        startScheduler: false,
        probeLocalTool: async () => ({}),
      });
      try {
        const snap = await service.updateRuntime('antigravity', 'latest');
        assert.deepEqual(restored, ['antigravity']);
        assert.equal(snap.source, 'managed');
        assert.equal(snap.installedVersion, '1.5.18');
      } finally {
        service.close();
      }
    }

    // 2. Missing managed install + explicit cancellation -> does NOT fall back to pinned.
    {
      const store = createMemoryStore();
      const restored: ManagedRuntime[] = [];
      const manager = {
        status: () => ({ kind: 'antigravity', phase: 'idle' as const }),
        ensure: async () => ({ path: '/managed/antigravity', source: 'managed' as const, version: '1.5.18' }),
        executable: async () => '/managed/antigravity',
        activeDownloadCount: () => 0,
        invalidate: () => {},
        readActiveManaged: async () => undefined,
        installSpecificAsset: async () => {
          throw new HostError('MODEL_RUNTIME_CANCELLED');
        },
        restorePinned: async (kind: ManagedRuntime) => {
          restored.push(kind);
          return { path: '/managed/antigravity', source: 'managed' as const, version: '1.5.18' };
        },
        close: async () => {},
      } as unknown as RuntimeManager;

      const service = createRuntimeUpdateService({
        store,
        dataRoot: '/tmp/tidehand-fallback-test-2',
        managed: manager,
        fetchImpl: fetchMock,
        platform: 'darwin',
        arch: 'arm64',
        startScheduler: false,
        probeLocalTool: async () => ({}),
      });
      try {
        await assert.rejects(service.updateRuntime('antigravity', 'latest'), { code: 'MODEL_RUNTIME_CANCELLED' });
        assert.deepEqual(restored, []);
      } finally {
        service.close();
      }
    }

    // 3. Existing managed install + upgrade verification failure -> surfaces error without silently downgrading.
    {
      const store = createMemoryStore();
      const restored: ManagedRuntime[] = [];
      const manager = {
        status: () => ({ kind: 'antigravity', phase: 'ready' as const, source: 'managed' as const, version: '1.5.20' }),
        ensure: async () => ({ path: '/managed/antigravity', source: 'managed' as const, version: '1.5.20' }),
        executable: async () => '/managed/antigravity',
        activeDownloadCount: () => 0,
        invalidate: () => {},
        readActiveManaged: async () => ({ path: '/managed/antigravity/1.5.20/antigravity', version: '1.5.20' }),
        installSpecificAsset: async () => {
          throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED', {
            stage: 'unpack',
            reason: 'expanded_limit_exceeded',
          });
        },
        restorePinned: async (kind: ManagedRuntime) => {
          restored.push(kind);
          return { path: '/managed/antigravity', source: 'managed' as const, version: '1.5.18' };
        },
        close: async () => {},
      } as unknown as RuntimeManager;

      const service = createRuntimeUpdateService({
        store,
        dataRoot: '/tmp/tidehand-fallback-test-3',
        managed: manager,
        fetchImpl: fetchMock,
        platform: 'darwin',
        arch: 'arm64',
        startScheduler: false,
        probeLocalTool: async () => ({}),
      });
      try {
        await assert.rejects(service.updateRuntime('antigravity', 'latest'), {
          code: 'MODEL_RUNTIME_VERIFICATION_FAILED',
        });
        assert.deepEqual(restored, []);
      } finally {
        service.close();
      }
    }

    // 4. Missing managed install + disk full -> does NOT fall back to pinned.
    {
      const store = createMemoryStore();
      const restored: ManagedRuntime[] = [];
      const manager = {
        status: () => ({ kind: 'antigravity', phase: 'failed' as const, error: 'MODEL_RUNTIME_DISK_FULL' }),
        ensure: async () => ({ path: '/managed/antigravity', source: 'managed' as const, version: '1.5.18' }),
        executable: async () => '/managed/antigravity',
        activeDownloadCount: () => 0,
        invalidate: () => {},
        readActiveManaged: async () => undefined,
        installSpecificAsset: async () => {
          throw new HostError('MODEL_RUNTIME_DISK_FULL');
        },
        restorePinned: async (kind: ManagedRuntime) => {
          restored.push(kind);
          return { path: '/managed/antigravity', source: 'managed' as const, version: '1.5.18' };
        },
        close: async () => {},
      } as unknown as RuntimeManager;

      const service = createRuntimeUpdateService({
        store,
        dataRoot: '/tmp/tidehand-fallback-test-4',
        managed: manager,
        fetchImpl: fetchMock,
        platform: 'darwin',
        arch: 'arm64',
        startScheduler: false,
        probeLocalTool: async () => ({}),
      });
      try {
        await assert.rejects(service.updateRuntime('antigravity', 'latest'), { code: 'MODEL_RUNTIME_DISK_FULL' });
        assert.deepEqual(restored, []);
      } finally {
        service.close();
      }
    }
  });
});
