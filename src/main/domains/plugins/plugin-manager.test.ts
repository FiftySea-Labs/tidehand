import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createFileFormatRegistry } from '../../../shared/file-formats';
import { clearViewerSandboxState } from '../../desktop/viewer-sandbox';
import { classifyProjectFileCapability } from '../../policy/project-scope';
import { openWorkspace } from '../../storage/sqlite';
import { createSidecarExtractorRegistry } from '../projects/sidecar-extractors';
import { createPluginManager } from './manager';

describe('PluginManager lifecycle, SHA-256 receipt verification, and registry integration', () => {
  it('installs 3D viewer on demand, upgrades .stl capability, detects receipt tampering, and cleanly uninstalls', () => {
    clearViewerSandboxState();
    const dataRoot = mkdtempSync(join(tmpdir(), 'th-plugin-data-'));
    const projectRoot = mkdtempSync(join(tmpdir(), 'th-plugin-proj-'));
    const store = openWorkspace(dataRoot);
    const formatRegistry = createFileFormatRegistry();
    const extractorRegistry = createSidecarExtractorRegistry();

    try {
      writeFileSync(join(projectRoot, 'case.stl'), Buffer.from([0x00, 0x01, 0x02, 0x03]));
      const manager = createPluginManager({ store, dataRoot, formatRegistry, extractorRegistry });

      // Before install, .stl is external_only.
      const before = classifyProjectFileCapability({
        rootPath: projectRoot,
        relPath: 'case.stl',
        sizeBytes: 4,
        registry: formatRegistry,
      });
      assert.equal(before.tier, 'external_only');
      assert.equal(manager.findAvailableViewerForExt('.stl')?.id, 'tidehand.viewer.3d-mesh');

      // Install 3D viewer plugin -> .stl upgrades dynamically to view_only with viewerPluginId.
      const installed = manager.install('tidehand.viewer.3d-mesh');
      assert.equal(installed.enabled, true);
      assert.equal(manager.verifyReceiptOnDisk(installed), true);
      assert.equal(existsSync(join(installed.installDir, 'index.html')), true);
      assert.equal(existsSync(join(installed.installDir, 'viewer.js')), true);

      const afterInstall = classifyProjectFileCapability({
        rootPath: projectRoot,
        relPath: 'case.stl',
        sizeBytes: 4,
        registry: formatRegistry,
      });
      assert.equal(afterInstall.tier, 'view_only');
      assert.equal(afterInstall.viewerPluginId, 'tidehand.viewer.3d-mesh');

      // Disabling cleanly restores external_only without deleting files.
      manager.toggle('tidehand.viewer.3d-mesh', false);
      assert.equal(
        classifyProjectFileCapability({
          rootPath: projectRoot,
          relPath: 'case.stl',
          sizeBytes: 4,
          registry: formatRegistry,
        }).tier,
        'external_only',
      );

      // Re-enabling verifies receipt on disk; tampering with bundle fails closed!
      writeFileSync(join(installed.installDir, 'viewer.js'), '/* tampered */');
      assert.equal(manager.verifyReceiptOnDisk(installed), false);
      assert.throws(() => manager.toggle('tidehand.viewer.3d-mesh', true));

      // Uninstall cleanly removes disk files and SQLite record.
      assert.equal(manager.uninstall('tidehand.viewer.3d-mesh'), true);
      assert.equal(existsSync(installed.installDir), false);
      assert.equal(manager.listInstalled().length, 0);

      // Installing CAD/EDA extractor activates SidecarExtractorRegistry cleanly.
      const extractor = manager.install('tidehand.extractor.cad-eda');
      assert.equal(extractor.kind, 'extractor');
      assert.equal(extractorRegistry.findForExt('.stl')?.id, 'tidehand.extractor.cad-eda');
      assert.equal(extractorRegistry.findForExt('.gcode')?.id, 'tidehand.extractor.cad-eda');

      // Installing KiCad/Gerber viewer upgrades .kicad_pcb & .gbr to view_only and restores on uninstall.
      writeFileSync(join(projectRoot, 'board.kicad_pcb'), '(kicad_pcb (version 20240108))');
      manager.install('tidehand.viewer.eda-kicad');
      const pcbWithViewer = classifyProjectFileCapability({
        rootPath: projectRoot,
        relPath: 'board.kicad_pcb',
        sizeBytes: 32,
        registry: formatRegistry,
      });
      assert.equal(pcbWithViewer.tier, 'view_only');
      assert.equal(pcbWithViewer.viewerPluginId, 'tidehand.viewer.eda-kicad');
      manager.uninstall('tidehand.viewer.eda-kicad');
      const pcbRestored = classifyProjectFileCapability({
        rootPath: projectRoot,
        relPath: 'board.kicad_pcb',
        sizeBytes: 32,
        registry: formatRegistry,
      });
      assert.equal(pcbRestored.tier, 'editable');
      assert.equal(pcbRestored.viewerPluginId, undefined);

      // Startup hydration on a fresh manager re-registers enabled plugins after verifying disk receipt.
      const freshFormats = createFileFormatRegistry();
      const freshExtractors = createSidecarExtractorRegistry();
      const hydratedManager = createPluginManager({
        store,
        dataRoot,
        formatRegistry: freshFormats,
        extractorRegistry: freshExtractors,
      });
      hydratedManager.hydrateInstalled();
      assert.equal(freshExtractors.findForExt('.stl')?.id, 'tidehand.extractor.cad-eda');
      hydratedManager.disposeAll();
    } finally {
      clearViewerSandboxState();
      store.close();
      rmSync(dataRoot, { recursive: true, force: true });
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});
