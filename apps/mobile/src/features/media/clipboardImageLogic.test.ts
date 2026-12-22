import assert from 'node:assert/strict';
import test from 'node:test';
import { allocateClipboardPasteTempSlot, selectImageFromClipboardWithDeps } from './clipboardImageLogic';
import { isPastedTempUri, MAX_PASTED_FILE_BYTES } from './composerPasteHelpers';

test('selectImageFromClipboardWithDeps uses native streaming file copy when available and skips expo-clipboard', async () => {
  let legacyCalled = false;
  const asset = await selectImageFromClipboardWithDeps({
    nowMs: () => 1_700_000_000_000,
    readNativeClipboardImage: async ({ maxBytes }) => {
      assert.equal(maxBytes, MAX_PASTED_FILE_BYTES);
      return {
        status: 'ok',
        file: {
          uri: 'file:///tmp/tidehand-paste/uuid-1/photo.heic',
          name: 'photo.heic',
          mimeType: 'image/heic',
          bytes: 2_345_678,
        },
      };
    },
    hasLegacyClipboardImage: async () => {
      legacyCalled = true;
      return true;
    },
    readLegacyClipboardImage: async () => {
      legacyCalled = true;
      return null;
    },
    getCacheDirectory: () => 'file:///cache/',
    makeDirectory: async () => {},
    writeBase64File: async () => {},
  });

  assert.equal(legacyCalled, false);
  assert.equal(asset.uri, 'file:///tmp/tidehand-paste/uuid-1/photo.heic');
  assert.equal(asset.name, 'photo.heic');
  assert.equal(asset.mimeType, 'image/heic');
  assert.equal(asset.isImage, true);
  assert.equal(asset.fileSize, 2_345_678);
  assert.equal(isPastedTempUri(asset.uri), true);
});

test('selectImageFromClipboardWithDeps maps native empty, oversized, and read-failed errors cleanly', async () => {
  await assert.rejects(
    () =>
      selectImageFromClipboardWithDeps({
        readNativeClipboardImage: async () => ({ status: 'empty' }),
        hasLegacyClipboardImage: async () => false,
        readLegacyClipboardImage: async () => null,
        getCacheDirectory: () => 'file:///cache/',
        makeDirectory: async () => {},
        writeBase64File: async () => {},
      }),
    /^Error: CLIPBOARD_NO_IMAGE$/,
  );

  await assert.rejects(
    () =>
      selectImageFromClipboardWithDeps({
        readNativeClipboardImage: async () => ({
          status: 'error',
          error: { code: 'FILE_TOO_LARGE', bytes: MAX_PASTED_FILE_BYTES + 1, maxBytes: MAX_PASTED_FILE_BYTES },
        }),
        hasLegacyClipboardImage: async () => false,
        readLegacyClipboardImage: async () => null,
        getCacheDirectory: () => 'file:///cache/',
        makeDirectory: async () => {},
        writeBase64File: async () => {},
      }),
    /^Error: CLIPBOARD_IMAGE_TOO_LARGE$/,
  );

  await assert.rejects(
    () =>
      selectImageFromClipboardWithDeps({
        readNativeClipboardImage: async () => ({
          status: 'error',
          error: { code: 'READ_FAILED', message: 'provider denied' },
        }),
        hasLegacyClipboardImage: async () => false,
        readLegacyClipboardImage: async () => null,
        getCacheDirectory: () => 'file:///cache/',
        makeDirectory: async () => {},
        writeBase64File: async () => {},
      }),
    /^Error: CLIPBOARD_READ_FAILED$/,
  );

  // If native returns an oversized file in `ok`, JS cap cleans up temp URI and rejects cleanly.
  const cleaned: string[] = [];
  await assert.rejects(
    () =>
      selectImageFromClipboardWithDeps({
        readNativeClipboardImage: async () => ({
          status: 'ok',
          file: {
            uri: 'file:///tmp/tidehand-paste/uuid-huge/huge.png',
            name: 'huge.png',
            mimeType: 'image/png',
            bytes: MAX_PASTED_FILE_BYTES + 128,
          },
        }),
        cleanupTempUri: async (uri) => {
          cleaned.push(uri);
        },
        hasLegacyClipboardImage: async () => false,
        readLegacyClipboardImage: async () => null,
        getCacheDirectory: () => 'file:///cache/',
        makeDirectory: async () => {},
        writeBase64File: async () => {},
      }),
    /^Error: CLIPBOARD_IMAGE_TOO_LARGE$/,
  );
  assert.deepEqual(cleaned, ['file:///tmp/tidehand-paste/uuid-huge/huge.png']);
});

test('selectImageFromClipboardWithDeps falls back to JPEG in tidehand-paste/ on older binaries and guards cacheDirectory', async () => {
  let requestedOptions: { format: 'jpeg'; jpegQuality: number } | null = null;
  let createdDir = '';
  let writtenPath = '';
  let writtenBase64 = '';

  const asset = await selectImageFromClipboardWithDeps({
    nowMs: () => 1_700_000_000_000,
    generateId: () => 'slot-1234',
    readNativeClipboardImage: async () => null,
    hasLegacyClipboardImage: async () => true,
    readLegacyClipboardImage: async (opts) => {
      requestedOptions = opts;
      return {
        data: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
        size: { width: 1170, height: 2532 },
      };
    },
    getCacheDirectory: () => 'file:///var/mobile/Caches/',
    makeDirectory: async (dir) => {
      createdDir = dir;
    },
    writeBase64File: async (path, b64) => {
      writtenPath = path;
      writtenBase64 = b64;
    },
  });

  assert.deepEqual(requestedOptions, { format: 'jpeg', jpegQuality: 0.92 });
  assert.equal(createdDir, 'file:///var/mobile/Caches/tidehand-paste/slot-1234/');
  assert.equal(writtenPath, 'file:///var/mobile/Caches/tidehand-paste/slot-1234/clipboard-1700000000000.jpg');
  assert.equal(writtenBase64, '/9j/4AAQSkZJRg==');
  assert.equal(isPastedTempUri(asset.uri), true);
  assert.equal(asset.mimeType, 'image/jpeg');
  assert.equal(asset.width, 1170);
  assert.equal(asset.height, 2532);

  // Empty cacheDirectory fails cleanly instead of writing to `/tidehand-paste/...`.
  await assert.rejects(
    () =>
      selectImageFromClipboardWithDeps({
        readNativeClipboardImage: async () => null,
        hasLegacyClipboardImage: async () => true,
        readLegacyClipboardImage: async () => ({ data: 'data:image/jpeg;base64,/9j/4AAQ==' }),
        getCacheDirectory: () => null,
        makeDirectory: async () => {},
        writeBase64File: async () => {},
      }),
    /^Error: CLIPBOARD_READ_FAILED$/,
  );

  // Slot allocator normalizes trailing slash and unsafe characters.
  const slot = allocateClipboardPasteTempSlot('file:///cache', '../my shot?.png', 'ab_12/34');
  assert.equal(slot.dir, 'file:///cache/tidehand-paste/ab1234/');
  assert.equal(isPastedTempUri(slot.path), true);
});
