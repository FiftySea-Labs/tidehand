import assert from 'node:assert/strict';
import test from 'node:test';
import {
  cleanupPastedTempUri,
  isOversizedPasteError,
  isPastedTempUri,
  MAX_PASTED_FILE_BYTES,
  normalizePastedFileName,
  normalizePastedMimeType,
  normalizePastedNativeFiles,
  PASTED_TEMP_MAX_AGE_MS,
  pruneStalePastedTempFiles,
  resolvePastedTempCleanupTarget,
} from './composerPasteHelpers';

test('normalizePastedMimeType and normalizePastedFileName infer MIME types and sanitize filenames', () => {
  assert.equal(normalizePastedMimeType('IMAGE/PNG; charset=binary', 'clip'), 'image/png');
  assert.equal(normalizePastedMimeType('application/octet-stream', 'screenshot.HEIC'), 'image/heic');
  assert.equal(normalizePastedMimeType('', 'report.pdf'), 'application/pdf');

  assert.equal(normalizePastedFileName('../evil path/my shot.png', 'image/png', 0, 1000), 'my_shot.png');
  assert.equal(normalizePastedFileName('clipboard', 'image/jpeg', 0, 1000), 'clipboard.jpg');
  assert.equal(normalizePastedFileName('', 'image/webp', 1, 1000), 'pasted-1000-2.webp');
});

test('normalizePastedNativeFiles enforces 20 MiB cap and separates oversized & malformed files', () => {
  const result = normalizePastedNativeFiles(
    [
      {
        uri: 'file:///tmp/tidehand-paste/uuid-1/photo.jpg',
        name: 'photo.jpg',
        mimeType: 'image/jpeg',
        bytes: 512_000,
      },
      {
        uri: 'file:///tmp/tidehand-paste/uuid-2/huge.png',
        name: 'huge.png',
        mimeType: 'image/png',
        bytes: MAX_PASTED_FILE_BYTES + 1,
      },
      {
        uri: '   ',
        name: 'bad.png',
        mimeType: 'image/png',
        bytes: 100,
      },
      {
        uri: 'file:///tmp/tidehand-paste/uuid-3/spec.pdf',
        name: 'spec.pdf',
        mimeType: 'application/octet-stream',
        bytes: 1_024_000,
      },
    ],
    { nowMs: 1_700_000_000_000 },
  );

  assert.equal(result.accepted.length, 2);
  assert.deepEqual(result.accepted[0], {
    uri: 'file:///tmp/tidehand-paste/uuid-1/photo.jpg',
    name: 'photo.jpg',
    mimeType: 'image/jpeg',
    isImage: true,
  });
  assert.deepEqual(result.accepted[1], {
    uri: 'file:///tmp/tidehand-paste/uuid-3/spec.pdf',
    name: 'spec.pdf',
    mimeType: 'application/pdf',
    isImage: false,
  });

  assert.equal(result.rejectedOversized.length, 1);
  assert.equal(result.rejectedOversized[0]!.name, 'huge.png');
  assert.equal(result.rejectedInvalid, 1);
});

test('cleanupPastedTempUri deletes isolated tidehand-paste UUID directories and ignores unrelated user URIs', async () => {
  const deleted: string[] = [];
  const deleteFn = async (target: string) => {
    deleted.push(target);
  };

  assert.equal(isPastedTempUri('file:///tmp/tidehand-paste/abc-123/img.png'), true);
  assert.equal(isPastedTempUri('file:///var/mobile/Photos/IMG_001.JPG'), false);
  assert.equal(
    resolvePastedTempCleanupTarget('file:///tmp/tidehand-paste/abc-123/img.png'),
    'file:///tmp/tidehand-paste/abc-123',
  );
  assert.equal(resolvePastedTempCleanupTarget('file:///var/mobile/Photos/IMG_001.JPG'), null);

  assert.equal(await cleanupPastedTempUri('file:///tmp/tidehand-paste/abc-123/img.png', deleteFn), true);
  assert.equal(await cleanupPastedTempUri('file:///var/mobile/Photos/IMG_001.JPG', deleteFn), false);
  assert.deepEqual(deleted, ['file:///tmp/tidehand-paste/abc-123']);

  assert.equal(isOversizedPasteError({ code: 'FILE_TOO_LARGE' }), true);
  assert.equal(isOversizedPasteError({ code: 'READ_FAILED' }), false);
});

test('pruneStalePastedTempFiles deletes tidehand-paste entries older than 24h while keeping recent entries', async () => {
  const nowMs = 1_760_000_000_000;
  const modTimes: Record<string, number> = {
    'file:///cache/tidehand-paste/old-uuid': nowMs - PASTED_TEMP_MAX_AGE_MS - 1_000,
    'file:///cache/tidehand-paste/fresh-uuid': nowMs - 60_000,
  };
  const deleted: string[] = [];

  const removed = await pruneStalePastedTempFiles({
    nowMs,
    fsAdapter: {
      cacheDirectory: 'file:///cache/',
      readDirectory: async () => ['old-uuid', 'fresh-uuid'],
      getModificationTimeMs: async (uri) => modTimes[uri] ?? null,
      deleteEntry: async (uri) => {
        deleted.push(uri);
      },
    },
  });

  assert.equal(removed, 1);
  assert.deepEqual(deleted, ['file:///cache/tidehand-paste/old-uuid']);
});
