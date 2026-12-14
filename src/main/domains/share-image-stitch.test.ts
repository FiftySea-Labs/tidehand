import assert from 'node:assert/strict';
import test from 'node:test';
import { isLocalAlwaysHostAction } from '../../shared/local-host-actions';
import {
  hasVisibleBgraVariation,
  planShareCaptureTiles,
  SHARE_OFFLINE_CSP,
  stitchBgraTiles,
} from './share-image-stitch';

test('planShareCaptureTiles splits tall heights into contiguous non-overlapping bands', () => {
  assert.deepEqual(planShareCaptureTiles(800, 1200), [{ y: 0, height: 800 }]);
  assert.deepEqual(planShareCaptureTiles(2500, 1200), [
    { y: 0, height: 1200 },
    { y: 1200, height: 1200 },
    { y: 2400, height: 100 },
  ]);
});

test('stitchBgraTiles vertically composes BGRA slices in exact row order', () => {
  const top = Buffer.from([
    // row 0 (2px)
    10, 20, 30, 255, 40, 50, 60, 255,
    // row 1 (2px)
    70, 80, 90, 255, 100, 110, 120, 255,
  ]);
  const bottom = Buffer.from([
    // row 2 (2px)
    130, 140, 150, 255, 160, 170, 180, 255,
  ]);
  const stitched = stitchBgraTiles([
    { bitmap: top, width: 2, height: 2 },
    { bitmap: bottom, width: 2, height: 1 },
  ]);
  assert.equal(stitched.width, 2);
  assert.equal(stitched.height, 3);
  assert.deepEqual(stitched.bitmap, Buffer.concat([top, bottom]));
});

test('hasVisibleBgraVariation detects blank solid buffers and passes rendered content', () => {
  const solid = Buffer.alloc(40 * 40 * 4);
  for (let i = 0; i < solid.length; i += 4) {
    solid[i] = 255;
    solid[i + 1] = 255;
    solid[i + 2] = 255;
    solid[i + 3] = 255;
  }
  assert.equal(hasVisibleBgraVariation(solid, 40, 40), false);

  // Paint a dark stripe across the middle
  for (let x = 0; x < 40; x += 1) {
    const idx = (20 * 40 + x) * 4;
    solid[idx] = 20;
    solid[idx + 1] = 20;
    solid[idx + 2] = 20;
  }
  assert.equal(hasVisibleBgraVariation(solid, 40, 40), true);
});

test('SHARE_OFFLINE_CSP forbids scripts and external network egress, and shareImage.renderPng routes locally', () => {
  assert.equal(SHARE_OFFLINE_CSP.includes("default-src 'none'"), true);
  assert.equal(SHARE_OFFLINE_CSP.includes('script-src'), false);
  assert.equal(isLocalAlwaysHostAction('shareImage.renderPng'), true);
});
