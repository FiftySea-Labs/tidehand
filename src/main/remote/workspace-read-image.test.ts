import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Store } from '../../shared/host';
import { readSafeWorkspaceImage } from './workspace-read';

const VALID_1X1_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';

function makeStore(workspacePath: string): Store {
  return {
    get: (_table: string, id: string) => (id === 'bot-1' ? ({ id: 'bot-1', workspacePath } as never) : undefined),
  } as unknown as Store;
}

test('readSafeWorkspaceImage reads valid PNG/SVG and rejects traversal, non-images, and corrupt PNG', () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-ws-img-'));
  try {
    const pngPath = join(dir, 'ok.png');
    writeFileSync(pngPath, Buffer.from(VALID_1X1_PNG_BASE64, 'base64'));
    const svgPath = join(dir, 'icon.svg');
    writeFileSync(
      svgPath,
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>',
    );
    const badPngPath = join(dir, 'bad.png');
    writeFileSync(badPngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]));
    const envPath = join(dir, '.env.png');
    writeFileSync(envPath, Buffer.from(VALID_1X1_PNG_BASE64, 'base64'));

    const store = makeStore(dir);

    const png = readSafeWorkspaceImage(store, 'bot-1', 'ok.png');
    assert.equal(png.mimeType, 'image/png');
    assert.equal(png.name, 'ok.png');
    assert.equal(png.base64, VALID_1X1_PNG_BASE64);

    const svg = readSafeWorkspaceImage(store, 'bot-1', './icon.svg');
    assert.equal(svg.mimeType, 'image/svg+xml');

    assert.throws(() => readSafeWorkspaceImage(store, 'bot-1', '../outside.png'), /WORKSPACE_PATH_BLOCKED/);
    assert.throws(() => readSafeWorkspaceImage(store, 'bot-1', '.env.png'), /WORKSPACE_PATH_BLOCKED/);
    assert.throws(() => readSafeWorkspaceImage(store, 'bot-1', 'bad.png'), /CORRUPT_IMAGE_DATA/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
