import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  createFileFormatRegistry,
  DEFAULT_FILE_FORMAT_REGISTRY,
  DEFAULT_LARGE_TEXT_READONLY_BYTES,
  isBinaryProbeBuffer,
  normalizeFileExt,
} from './file-formats';
import { classifyProjectFileCapability } from '../main/policy/project-scope';
import { buildUnifiedFilePreview } from '../main/domains/file-preview';

describe('FileFormatRegistry and Project/Preview integration', () => {
  it('normalizes extensions and resolves hardware, CAD, EDA, and scientific formats', () => {
    assert.equal(normalizeFileExt('cad/enclosure.SCAD'), '.scad');
    assert.equal(normalizeFileExt('.ino'), '.ino');
    assert.equal(normalizeFileExt('README'), '');

    for (const ext of ['.ino', '.scad', '.kicad_sch', '.kicad_pcb', '.gbr', '.gcode', '.step', '.tex', '.cpp']) {
      const desc = DEFAULT_FILE_FORMAT_REGISTRY.resolve(ext);
      assert.ok(desc, `expected built-in descriptor for ${ext}`);
      assert.equal(desc.editable, true);
      assert.equal(desc.indexableText, true);
    }

    assert.equal(DEFAULT_FILE_FORMAT_REGISTRY.getHighlightLanguage('main.cpp'), 'c');
    assert.equal(DEFAULT_FILE_FORMAT_REGISTRY.getHighlightLanguage('sketch.ino'), 'c');
    assert.equal(DEFAULT_FILE_FORMAT_REGISTRY.getHighlightLanguage('case.scad'), 'c');
    assert.equal(DEFAULT_FILE_FORMAT_REGISTRY.getHighlightLanguage('board.kicad_pro'), 'json');
  });

  it('supports dynamic plugin viewer registration and clean disposal back to previous descriptor', () => {
    const registry = createFileFormatRegistry();
    assert.equal(registry.resolve('.stl'), undefined);

    const disposeStl = registry.register({
      ext: '.stl',
      strategy: 'plugin_viewer',
      editable: false,
      indexableText: false,
      viewerPluginId: 'tidehand.viewer.3d-mesh',
    });
    assert.equal(registry.resolve('model.stl')?.viewerPluginId, 'tidehand.viewer.3d-mesh');
    assert.equal(registry.isViewOnlyExt('model.stl'), true);

    disposeStl();
    assert.equal(registry.resolve('.stl'), undefined);

    // Overriding an existing extension restores the original built-in descriptor on dispose.
    const disposePcb = registry.register({
      ext: '.kicad_pcb',
      strategy: 'plugin_viewer',
      editable: false,
      indexableText: true,
      viewerPluginId: 'tidehand.viewer.eda-kicad',
    });
    assert.equal(registry.resolve('main.kicad_pcb')?.viewerPluginId, 'tidehand.viewer.eda-kicad');
    disposePcb();
    assert.equal(registry.resolve('main.kicad_pcb')?.editable, true);
    assert.equal(registry.resolve('main.kicad_pcb')?.viewerPluginId, undefined);

    // Out-of-order disposal (dispose first override, then second) must NOT resurrect the first override.
    const d1 = registry.register({
      ext: '.stl',
      strategy: 'plugin_viewer',
      editable: false,
      indexableText: false,
      viewerPluginId: 'viewer-a',
    });
    const d2 = registry.register({
      ext: '.stl',
      strategy: 'plugin_viewer',
      editable: false,
      indexableText: false,
      viewerPluginId: 'viewer-b',
    });
    d1();
    assert.equal(registry.resolve('x.stl')?.viewerPluginId, 'viewer-b');
    d2();
    assert.equal(registry.resolve('x.stl'), undefined);
  });

  it('classifies maker text formats, large read-only engineering files, UTF-8 fallback, and binary blocks accurately', () => {
    const root = mkdtempSync(join(tmpdir(), 'th-file-formats-'));
    try {
      writeFileSync(join(root, 'enclosure.scad'), 'cube([60, 40, 22]);\n');
      writeFileSync(join(root, 'sketch.ino'), 'void setup() {}\nvoid loop() {}\n');
      writeFileSync(join(root, 'custom.dsl'), 'rule alpha = 42;\n');
      writeFileSync(join(root, 'model.stl'), Buffer.from([0x00, 0x01, 0x02, 0x00, 0xff]));
      writeFileSync(join(root, 'big.gcode'), '; gcode\n');

      const scad = classifyProjectFileCapability({ rootPath: root, relPath: 'enclosure.scad', sizeBytes: 19 });
      assert.equal(scad.tier, 'editable');
      assert.equal(scad.editable, true);

      const ino = classifyProjectFileCapability({ rootPath: root, relPath: 'sketch.ino', sizeBytes: 31 });
      assert.equal(ino.tier, 'editable');
      assert.equal(ino.editable, true);

      // Large .gcode above 512 KiB opens read-only inside editable tier without freezing editor.
      const largeGcode = classifyProjectFileCapability({
        rootPath: root,
        relPath: 'big.gcode',
        sizeBytes: DEFAULT_LARGE_TEXT_READONLY_BYTES + 1024,
      });
      assert.equal(largeGcode.tier, 'editable');
      assert.equal(largeGcode.editable, false);
      assert.match(largeGcode.reason ?? '', /512 KiB/);

      // Unregistered UTF-8 text file is promoted cleanly via bounded text fallback probe.
      const dsl = classifyProjectFileCapability({ rootPath: root, relPath: 'custom.dsl', sizeBytes: 17 });
      assert.equal(dsl.tier, 'editable');
      assert.equal(dsl.editable, true);
      assert.equal(dsl.detectedByTextFallback, true);

      // Binary .stl stays external_only until a Viewer Plugin is registered.
      const stl = classifyProjectFileCapability({ rootPath: root, relPath: 'model.stl', sizeBytes: 5 });
      assert.equal(stl.tier, 'external_only');
      assert.equal(stl.editable, false);

      // With a registered Viewer Plugin, .stl automatically upgrades to view_only with viewerPluginId.
      const customReg = createFileFormatRegistry();
      customReg.register({
        ext: '.stl',
        strategy: 'plugin_viewer',
        editable: false,
        indexableText: false,
        viewerPluginId: 'tidehand.viewer.3d-mesh',
      });
      const stlWithPlugin = classifyProjectFileCapability({
        rootPath: root,
        relPath: 'model.stl',
        sizeBytes: 5,
        registry: customReg,
      });
      assert.equal(stlWithPlugin.tier, 'view_only');
      assert.equal(stlWithPlugin.viewerPluginId, 'tidehand.viewer.3d-mesh');

      // Unified file preview picks up the shared highlight language for .cpp/.ino/.scad.
      const preview = buildUnifiedFilePreview(
        { name: 'sketch.ino', mimeType: 'application/octet-stream' },
        Buffer.from('void setup() {}\n'),
      );
      assert.equal(preview.previewKind, 'text');
      assert.equal(preview.language, 'c');
      assert.equal(isBinaryProbeBuffer(Buffer.from([0x00, 0x01])), true);
      assert.equal(isBinaryProbeBuffer(Buffer.from('hello world')), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
