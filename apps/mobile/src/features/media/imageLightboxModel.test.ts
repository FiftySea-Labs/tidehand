import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  clampLightboxTranslation,
  computeFittedLightboxContentSize,
  lightboxBackgroundOpacity,
  lightboxDoubleTapTranslate,
  lightboxPinchTranslation,
  rubberBandLightboxScale,
  shouldDismissLightbox,
} from './imageLightboxModel';

describe('imageLightboxModel', () => {
  it('clamps pan translation to zoomed content bounds and centers smaller axes', () => {
    // Viewport 400x800, landscape fitted image 400x200 at 2x => 800x400 (maxX=200, maxY=0)
    assert.deepEqual(clampLightboxTranslation(500, 120, 2, 400, 800, 400, 200), { x: 200, y: 0 });
    assert.deepEqual(clampLightboxTranslation(-500, -90, 2, 400, 800, 400, 200), { x: -200, y: 0 });
    // At 1x zoom, translation clamps back to origin
    assert.deepEqual(clampLightboxTranslation(50, -30, 1, 400, 800, 400, 800), { x: 0, y: 0 });
  });

  it('anchors pinch zoom around the focal point', () => {
    // Pinching at center keeps translation at 0
    assert.deepEqual(
      lightboxPinchTranslation({
        focalX: 200,
        focalY: 400,
        startTranslateX: 0,
        startTranslateY: 0,
        startScale: 1,
        nextScale: 2,
        viewportW: 400,
        viewportH: 800,
      }),
      { x: 0, y: 0 },
    );

    // Pinching toward top-left quadrant shifts content down-right to keep focal pixel fixed
    const shifted = lightboxPinchTranslation({
      focalX: 100,
      focalY: 200,
      startTranslateX: 0,
      startTranslateY: 0,
      startScale: 1,
      nextScale: 2,
      viewportW: 400,
      viewportH: 800,
    });
    assert.equal(shifted.x, 100);
    assert.equal(shifted.y, 200);
  });

  it('toggles double-tap between 1x and 2.5x centered on tap coordinates', () => {
    const zoomedIn = lightboxDoubleTapTranslate({
      tapX: 300,
      tapY: 400,
      currentScale: 1,
      viewportW: 400,
      viewportH: 800,
      contentW: 400,
      contentH: 600,
    });
    assert.equal(zoomedIn.scale, 2.5);
    assert.equal(zoomedIn.x, -150);
    assert.equal(zoomedIn.y, 0);

    const zoomedOut = lightboxDoubleTapTranslate({
      tapX: 300,
      tapY: 400,
      currentScale: 2.5,
      viewportW: 400,
      viewportH: 800,
      contentW: 400,
      contentH: 600,
    });
    assert.deepEqual(zoomedOut, { scale: 1, x: 0, y: 0 });
  });

  it('rubber-bands scale smoothly outside [1, 4]', () => {
    assert.equal(rubberBandLightboxScale(2.5), 2.5);
    const under = rubberBandLightboxScale(0.5);
    assert.ok(under > 0.5 && under < 1);
    const over = rubberBandLightboxScale(6);
    assert.ok(over > 4 && over < 6);
  });

  it('evaluates vertical swipe-to-dismiss thresholds and backdrop opacity', () => {
    assert.equal(shouldDismissLightbox(120, 0, 1), true);
    assert.equal(shouldDismissLightbox(-20, -750, 1), true);
    assert.equal(shouldDismissLightbox(60, 200, 1), false);
    assert.equal(shouldDismissLightbox(200, 900, 1.5), false);

    assert.equal(lightboxBackgroundOpacity(0), 1);
    assert.ok(lightboxBackgroundOpacity(180) < 0.7);
    assert.equal(lightboxBackgroundOpacity(1000), 0.15);
  });

  it('computes fitted content size from natural aspect ratio', () => {
    assert.deepEqual(computeFittedLightboxContentSize(400, 800, 1600, 800), { width: 400, height: 200 });
    assert.deepEqual(computeFittedLightboxContentSize(400, 800, 400, 1600), { width: 200, height: 800 });
  });
});
