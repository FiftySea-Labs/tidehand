import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  clearViewerSandboxState,
  handleViewerRequest,
  registerViewerFileToken,
  registerViewerPluginRoot,
  unregisterViewerPluginRoot,
  VIEWER_SCHEME,
  VIEWER_STRICT_CSP,
  VIEWER_WASM_CSP,
} from './viewer-sandbox';

describe('tidehand-viewer:// isolated plugin sandbox protocol', () => {
  it('serves registered plugin assets with strict zero-egress CSP and blocks traversal/symlinks', async () => {
    clearViewerSandboxState();
    const pluginDir = mkdtempSync(join(tmpdir(), 'th-viewer-plugin-'));
    const outsideDir = mkdtempSync(join(tmpdir(), 'th-viewer-outside-'));
    try {
      writeFileSync(join(pluginDir, 'index.html'), '<h1>Viewer</h1>');
      writeFileSync(join(pluginDir, 'viewer.js'), 'console.log("ok");');
      writeFileSync(join(outsideDir, 'secret.txt'), 'TOP_SECRET');
      symlinkSync(join(outsideDir, 'secret.txt'), join(pluginDir, 'escape.txt'));

      registerViewerPluginRoot('tidehand.viewer.3d-mesh', pluginDir, 'offline_strict');

      const htmlRes = handleViewerRequest(new Request(`${VIEWER_SCHEME}://tidehand.viewer.3d-mesh/index.html`));
      assert.equal(htmlRes.status, 200);
      assert.equal(htmlRes.headers.get('Content-Security-Policy'), VIEWER_STRICT_CSP);
      assert.equal(htmlRes.headers.get('X-Content-Type-Options'), 'nosniff');
      assert.equal(await htmlRes.text(), '<h1>Viewer</h1>');

      // Symlink escaping installDir and parent traversal are strictly rejected.
      assert.equal(
        handleViewerRequest(new Request(`${VIEWER_SCHEME}://tidehand.viewer.3d-mesh/escape.txt`)).status,
        403,
      );
      assert.equal(
        handleViewerRequest(new Request(`${VIEWER_SCHEME}://tidehand.viewer.3d-mesh/../secret.txt`)).status,
        404,
      );

      // WASM profile adds wasm-unsafe-eval while keeping connect-src 'self' locked.
      registerViewerPluginRoot('tidehand.viewer.step-wasm', pluginDir, 'offline_wasm');
      const wasmRes = handleViewerRequest(new Request(`${VIEWER_SCHEME}://tidehand.viewer.step-wasm/index.html`));
      assert.equal(wasmRes.headers.get('Content-Security-Policy'), VIEWER_WASM_CSP);
      assert.ok(VIEWER_WASM_CSP.includes("connect-src 'self'"));
    } finally {
      clearViewerSandboxState();
      rmSync(pluginDir, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('issues plugin-scoped, TTL-bounded single-file read-only tokens', async () => {
    clearViewerSandboxState();
    const pluginDir = mkdtempSync(join(tmpdir(), 'th-viewer-p2-'));
    const dataDir = mkdtempSync(join(tmpdir(), 'th-viewer-file-'));
    try {
      writeFileSync(join(pluginDir, 'index.html'), '<h1>3D</h1>');
      const meshPath = join(dataDir, 'part.stl');
      writeFileSync(meshPath, Buffer.from('solid demo\nendsolid demo\n'));

      registerViewerPluginRoot('tidehand.viewer.3d-mesh', pluginDir, 'offline_strict');
      registerViewerPluginRoot('tidehand.viewer.other', pluginDir, 'offline_strict');

      const issued = registerViewerFileToken({
        pluginId: 'tidehand.viewer.3d-mesh',
        absPath: meshPath,
        fileName: 'part.stl',
        ttlMs: 5_000,
        nowMs: 1_000,
      });

      // Authorized plugin can read the exact single file before expiry.
      const okRes = handleViewerRequest(new Request(issued.fileUrl), 2_000);
      assert.equal(okRes.status, 200);
      assert.match(await okRes.text(), /solid demo/);

      // A different plugin host cannot hijack the token.
      const wrongHostUrl = issued.fileUrl.replace('tidehand.viewer.3d-mesh', 'tidehand.viewer.other');
      assert.equal(handleViewerRequest(new Request(wrongHostUrl), 2_000).status, 404);

      // Expired token fails closed.
      assert.equal(handleViewerRequest(new Request(issued.fileUrl), 7_000).status, 404);

      // Unregistering plugin clears its tokens.
      const second = registerViewerFileToken({
        pluginId: 'tidehand.viewer.3d-mesh',
        absPath: meshPath,
        fileName: 'part.stl',
        nowMs: 10_000,
      });
      unregisterViewerPluginRoot('tidehand.viewer.3d-mesh');
      assert.equal(handleViewerRequest(new Request(second.fileUrl), 10_100).status, 404);
    } finally {
      clearViewerSandboxState();
      rmSync(pluginDir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
