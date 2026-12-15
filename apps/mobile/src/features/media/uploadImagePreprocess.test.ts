import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getUploadFullQualityEnabled,
  resetUploadFullQualityForTests,
  setUploadFullQualityEnabled,
} from './uploadImagePreferences';
import {
  MOBILE_PREPROCESS_MAX_SOURCE_BYTES,
  MOBILE_UPLOAD_HEIC_JPEG_QUALITY,
  MOBILE_UPLOAD_JPEG_QUALITY,
  planMobileImageUploadPreprocess,
  preprocessMobileImageForUpload,
} from './uploadImagePreprocess';
import { planUploadImageResize, UPLOAD_IMAGE_MAX_LONG_EDGE, UPLOAD_IMAGE_MIN_SHORT_EDGE } from './uploadImageResize';

test('planUploadImageResize caps standard photos at 2048px and protects tall scrolling screenshots', () => {
  // Already within limits -> null
  assert.equal(planUploadImageResize(2048, 1536), null);
  assert.equal(planUploadImageResize(1200, 900), null);

  // Standard 12MP iPhone photo (4032x3024) -> 2048x1536
  const photo = planUploadImageResize(4032, 3024);
  assert.deepEqual(photo, { width: UPLOAD_IMAGE_MAX_LONG_EDGE, height: 1536, longEdge: UPLOAD_IMAGE_MAX_LONG_EDGE });

  // Tall scrolling screenshot (1170x8000) keeps short edge >= 800px so text remains legible
  const longShot = planUploadImageResize(1170, 8000);
  assert.ok(longShot);
  assert.ok(longShot.width >= UPLOAD_IMAGE_MIN_SHORT_EDGE, `expected width >= 800, got ${longShot.width}`);
  assert.ok(longShot.width * longShot.height <= 12_000_000);

  // Ultra-wide panorama respects 16,384px hard ceiling
  const pano = planUploadImageResize(40_000, 1000);
  assert.ok(pano);
  assert.ok(pano.width <= 16_384);
});

test('planMobileImageUploadPreprocess applies format-aware rules and respects fullQuality & skip flags', () => {
  // Skip GIF, SVG, AVIF
  assert.equal(
    planMobileImageUploadPreprocess({
      name: 'a.gif',
      mimeType: 'image/gif',
      size: 2_000_000,
      width: 3000,
      height: 3000,
    }),
    null,
  );
  assert.equal(
    planMobileImageUploadPreprocess({
      name: 'a.svg',
      mimeType: 'image/svg+xml',
      size: 600_000,
      width: 3000,
      height: 3000,
    }),
    null,
  );
  assert.equal(
    planMobileImageUploadPreprocess({
      name: 'a.avif',
      mimeType: 'image/avif',
      size: 2_000_000,
      width: 3000,
      height: 3000,
    }),
    null,
  );

  // Fail-closed above 30 MiB
  assert.equal(
    planMobileImageUploadPreprocess({
      name: 'huge.jpg',
      mimeType: 'image/jpeg',
      size: MOBILE_PREPROCESS_MAX_SOURCE_BYTES + 1,
      width: 4000,
      height: 3000,
    }),
    null,
  );

  // Document picker bypasses preprocessing
  assert.equal(
    planMobileImageUploadPreprocess({
      name: 'photo.jpg',
      mimeType: 'image/jpeg',
      size: 3_000_000,
      width: 4032,
      height: 3024,
      skipUploadPreprocess: true,
    }),
    null,
  );

  // fullQuality bypasses preprocessing
  assert.equal(
    planMobileImageUploadPreprocess(
      { name: 'photo.jpg', mimeType: 'image/jpeg', size: 3_000_000, width: 4032, height: 3024 },
      { fullQuality: true },
    ),
    null,
  );

  // Small JPEG <= 400 KiB within 2048px -> skip
  assert.equal(
    planMobileImageUploadPreprocess({
      name: 'small.jpg',
      mimeType: 'image/jpeg',
      size: 250 * 1024,
      width: 1200,
      height: 900,
    }),
    null,
  );

  // Large JPEG -> JPEG 0.8 + resize
  assert.deepEqual(
    planMobileImageUploadPreprocess({
      name: 'photo.jpg',
      mimeType: 'image/jpeg',
      size: 3_000_000,
      width: 4032,
      height: 3024,
    }),
    { resize: { width: 2048 }, format: 'jpeg', compress: MOBILE_UPLOAD_JPEG_QUALITY },
  );

  // PNG within 2048px -> skip (never force lossy JPEG on sharp screenshots)
  assert.equal(
    planMobileImageUploadPreprocess({
      name: 'shot.png',
      mimeType: 'image/png',
      size: 1_500_000,
      width: 1170,
      height: 1800,
    }),
    null,
  );

  // Oversized PNG -> lossless PNG resize
  assert.deepEqual(
    planMobileImageUploadPreprocess({
      name: 'retina.png',
      mimeType: 'image/png',
      size: 4_000_000,
      width: 3200,
      height: 2400,
    }),
    { resize: { width: 2048 }, format: 'png', compress: 1 },
  );

  // HEIC -> mandatory JPEG transcode (0.85)
  assert.deepEqual(
    planMobileImageUploadPreprocess({
      name: 'IMG_001.HEIC',
      mimeType: 'image/heic',
      size: 300 * 1024,
      width: 1600,
      height: 1200,
    }),
    { resize: null, format: 'jpeg', compress: MOBILE_UPLOAD_HEIC_JPEG_QUALITY, mandatoryTranscode: true },
  );
});

test('preprocessMobileImageForUpload enforces strict size-win, temp cleanup, HEIC transcode, and preference toggle', async () => {
  resetUploadFullQualityForTests();
  try {
    // 1. Successful shrink returns temp output with renamed ext.
    const deleted: string[] = [];
    const shrunk = await preprocessMobileImageForUpload(
      {
        uri: 'file:///tmp/IMG_1.JPG',
        name: 'IMG_1.JPG',
        mimeType: 'image/jpeg',
        size: 4_000_000,
        width: 4032,
        height: 3024,
      },
      {
        run: async () => ({ uri: 'file:///cache/out-1.jpg' }),
        statSize: async (uri) => (uri === 'file:///cache/out-1.jpg' ? 420_000 : 4_000_000),
        deleteTemp: async (uri) => {
          deleted.push(uri);
        },
      },
    );
    assert.equal(shrunk.uri, 'file:///cache/out-1.jpg');
    assert.equal(shrunk.name, 'IMG_1.jpg');
    assert.equal(shrunk.mimeType, 'image/jpeg');
    assert.equal(shrunk.isTempOutput, true);
    assert.deepEqual(deleted, []);

    // 2. If output is NOT smaller than original, revert to original and delete temp file.
    const revertedDeleted: string[] = [];
    const reverted = await preprocessMobileImageForUpload(
      {
        uri: 'file:///tmp/already-tight.jpg',
        name: 'already-tight.jpg',
        mimeType: 'image/jpeg',
        size: 500_000,
        width: 1600,
        height: 1200,
      },
      {
        run: async () => ({ uri: 'file:///cache/bigger.jpg' }),
        statSize: async (uri) => (uri === 'file:///cache/bigger.jpg' ? 520_000 : 500_000),
        deleteTemp: async (uri) => {
          revertedDeleted.push(uri);
        },
      },
    );
    assert.equal(reverted.uri, 'file:///tmp/already-tight.jpg');
    assert.equal(reverted.isTempOutput, false);
    assert.deepEqual(revertedDeleted, ['file:///cache/bigger.jpg']);

    // 3. Preference toggle disables preprocessing globally.
    assert.equal(getUploadFullQualityEnabled(), false);
    setUploadFullQualityEnabled(true);
    assert.equal(getUploadFullQualityEnabled(), true);
    let ran = false;
    const bypassed = await preprocessMobileImageForUpload(
      {
        uri: 'file:///tmp/IMG_2.JPG',
        name: 'IMG_2.JPG',
        mimeType: 'image/jpeg',
        size: 4_000_000,
        width: 4032,
        height: 3024,
      },
      {
        run: async () => {
          ran = true;
          return { uri: 'file:///cache/never.jpg' };
        },
      },
    );
    assert.equal(ran, false);
    assert.equal(bypassed.uri, 'file:///tmp/IMG_2.JPG');
    assert.equal(bypassed.isTempOutput, false);
  } finally {
    resetUploadFullQualityForTests();
  }
});
