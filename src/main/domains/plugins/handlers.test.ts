import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createFileFormatRegistry } from '../../../shared/file-formats';
import { HostError, type Data } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { clearViewerSandboxState } from '../../desktop/viewer-sandbox';
import { openWorkspace } from '../../storage/sqlite';
import { createMcp, type DomainSecrets } from '../mcp';
import { createProjectsDomain } from '../projects';
import { createSidecarExtractorRegistry } from '../projects/sidecar-extractors';
import { createPluginAndLanHandlers } from './handlers';
import { createPluginManager } from './manager';
import { installToolPackMcp, listToolPacksCatalog, uninstallToolPackMcp } from './tool-packs';

function createMemorySecrets(): DomainSecrets {
  const map = new Map<string, string>();
  return {
    async get(id) {
      return map.get(id);
    },
    async set(id, val) {
      map.set(id, val);
    },
    async remove(id) {
      map.delete(id);
    },
  };
}

describe('Plugin/LAN handlers ACL, path-traversal guards, and real createMcp integration (CR P0-1/P0-3)', () => {
  it('blocks non-owner/webhook origins, blocks wrong-extension viewer opens, and prevents packId path traversal', async () => {
    clearViewerSandboxState();
    const dataRoot = mkdtempSync(join(tmpdir(), 'th-handlers-data-'));
    const projRoot = mkdtempSync(join(tmpdir(), 'th-handlers-proj-'));
    const store = openWorkspace(dataRoot);
    const secrets = createMemorySecrets();
    const mcp = createMcp(store, secrets);
    const formatRegistry = createFileFormatRegistry();
    const extractorRegistry = createSidecarExtractorRegistry();
    const pluginManager = createPluginManager({ store, dataRoot, formatRegistry, extractorRegistry });
    const projects = createProjectsDomain(store, { dataRoot });

    try {
      store.put(STORE_TABLES.bots, { id: 'bot_1', version: 1, name: 'Maker', archived: false });
      writeFileSync(join(projRoot, 'secret.md'), 'CONFIDENTIAL');
      writeFileSync(join(projRoot, 'box.stl'), Buffer.from('solid a\nendsolid a\n'));
      const project = projects.createProject({ name: 'Maker', rootPath: projRoot, leadBotId: 'bot_1' });

      const handlers = createPluginAndLanHandlers({
        store,
        dataRoot,
        pluginManager,
        projects,
        saveMcpServer: (p) => Promise.resolve(mcp.handlers['tools.save']!(p) as Data),
        deleteMcpServer: (p) => Promise.resolve(mcp.handlers['tools.delete']!(p) as Data),
        setTrustReadOnlyHint: (p) => Promise.resolve(mcp.handlers['tools.setTrustReadOnlyHint']!(p) as Data),
        testMcpConnection: (p) => Promise.resolve(mcp.handlers['tools.testConnection']!(p) as Data),
      });

      // 1. Non-owner and webhook origins MUST be rejected across handlers.
      assert.throws(
        () =>
          handlers['trustedLan.save']!({
            __callerPrincipalId: 'guest_1',
            label: 'Evil',
            scheme: 'http',
            host: '192.168.1.50',
            port: 7125,
          }),
        (err: unknown) => err instanceof HostError && err.code === 'ACL_FORBIDDEN',
      );
      assert.throws(
        () =>
          handlers['plugins.install']!({
            __callerOrigin: { kind: 'webhook' },
            pluginId: 'tidehand.viewer.3d-mesh',
          }),
        (err: unknown) => err instanceof HostError && err.code === 'ACL_FORBIDDEN',
      );

      // 2. viewerSandbox.openProjectFile MUST reject files whose extension is not declared by the plugin.
      handlers['plugins.install']!({ pluginId: 'tidehand.viewer.3d-mesh' });
      assert.throws(
        () =>
          handlers['viewerSandbox.openProjectFile']!({
            projectId: project.id,
            relPath: 'secret.md',
            pluginId: 'tidehand.viewer.3d-mesh',
          }),
        (err: unknown) => err instanceof HostError && err.code === 'INVALID_FIELD',
      );
      const okOpen = handlers['viewerSandbox.openProjectFile']!({
        projectId: project.id,
        relPath: 'box.stl',
        pluginId: 'tidehand.viewer.3d-mesh',
      }) as { entryUrl: string; fileUrl: string };
      assert.ok(okOpen.entryUrl.includes('tidehand.viewer.3d-mesh'));

      // 3. uninstallToolPackMcp MUST reject path traversal packId and leave dataRoot intact.
      await assert.rejects(
        () =>
          uninstallToolPackMcp({
            store,
            dataRoot,
            packId: '../../..',
            deleteMcpServer: (p) => Promise.resolve(mcp.handlers['tools.delete']!(p) as Data),
          }),
        (err: unknown) => err instanceof HostError && err.code === 'INVALID_FIELD',
      );
      assert.equal(existsSync(dataRoot), true);

      // 4. Real createMcp integration: secretEnv saved, trustReadOnlyHint applied, tools discovered, expectedVersion delete works, soft-delete hides from catalog!
      const installed = await installToolPackMcp({
        store,
        dataRoot,
        packId: 'tidehand.mcp.3d-printer',
        env: { PRINTER_BASE_URL: 'http://127.0.0.1:1', PRINTER_FLAVOR: 'moonraker' },
        secrets: { PRINTER_API_KEY: 'top-secret-key' },
        saveMcpServer: (p) => Promise.resolve(mcp.handlers['tools.save']!(p) as Data),
        setTrustReadOnlyHint: (p) => Promise.resolve(mcp.handlers['tools.setTrustReadOnlyHint']!(p) as Data),
        testMcpConnection: (p) => Promise.resolve(mcp.handlers['tools.testConnection']!(p) as Data),
      });
      const srv = installed.server as { secretNames?: string[]; trustReadOnlyHint?: boolean; tools?: unknown[] };
      assert.deepEqual(srv.secretNames, ['PRINTER_API_KEY']);
      assert.equal(srv.trustReadOnlyHint, true);
      assert.ok((srv.tools?.length ?? 0) >= 4);
      assert.equal(listToolPacksCatalog(store).find((i) => i.id === 'tidehand.mcp.3d-printer')?.installed, true);

      const uninstalled = await uninstallToolPackMcp({
        store,
        dataRoot,
        packId: 'tidehand.mcp.3d-printer',
        deleteMcpServer: (p) => Promise.resolve(mcp.handlers['tools.delete']!(p) as Data),
      });
      assert.equal(uninstalled.uninstalled, true);
      assert.equal(listToolPacksCatalog(store).find((i) => i.id === 'tidehand.mcp.3d-printer')?.installed, false);
    } finally {
      clearViewerSandboxState();
      projects.closeWatchers();
      store.close();
      rmSync(dataRoot, { recursive: true, force: true });
      rmSync(projRoot, { recursive: true, force: true });
    }
  });
});
