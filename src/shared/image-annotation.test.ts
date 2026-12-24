import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ANNOTATION_COLORS,
  ANNOTATION_WEIGHTS,
  computeAdaptiveStrokeWidth,
  computeAutoCropRegion,
  computeCropPixelRect,
  formatAnnotationPromptHint,
  isSubImageCrop,
  nextBadgeNumber,
  sanitizeAnnotationItems,
  sanitizeAnnotationSummary,
  sanitizeCropRegion,
  snapLineEndpoint,
  summarizeAnnotationRegions,
  type ImageAnnotationItem,
} from './image-annotation';
import {
  getAnnotationItemBounds,
  hitTestAnnotationItem,
  resizeAnnotationItem,
  resizeCropRegion,
  translateAnnotationItem,
  translateCropRegion,
} from './image-annotation-geometry';

test('image-annotation preserves backward compatibility with original 3 colors and 4 mark kinds', () => {
  assert.equal(ANNOTATION_COLORS.length, 6);
  assert.deepEqual(ANNOTATION_COLORS.slice(0, 3), ['red', 'amber', 'cobalt']);
  assert.deepEqual(ANNOTATION_WEIGHTS, ['thin', 'medium', 'bold']);

  const legacyItems = sanitizeAnnotationItems([
    {
      id: '1',
      kind: 'freehand',
      color: 'red',
      points: [
        { x: 0.1, y: 0.1 },
        { x: 0.2, y: 0.2 },
      ],
    },
    { id: '2', kind: 'rect', color: 'amber', x0: 0.3, y0: 0.3, x1: 0.5, y1: 0.5 },
    { id: '3', kind: 'arrow', color: 'cobalt', x0: 0.6, y0: 0.6, x1: 0.7, y1: 0.7 },
    { id: '4', kind: 'text', color: 'red', x: 0.8, y: 0.8, text: 'Fix CTA' },
  ]);
  assert.equal(legacyItems.length, 4);

  const summary = summarizeAnnotationRegions(legacyItems);
  const hint = formatAnnotationPromptHint('checkout-annotated.png', summary);
  assert.match(hint, /^\[Annotated image "checkout-annotated\.png": \d+ user-marked regions \(normalized 0\.\.1\) — /);
  assert.ok(!hint.includes('cropped from'));
});

test('image-annotation supports new ellipse, line, badge marks, 6 colors, and 3 stroke weights', () => {
  const sanitized = sanitizeAnnotationItems([
    { id: 'e1', kind: 'ellipse', color: 'emerald', weight: 'bold', x0: 0.1, y0: 0.2, x1: 0.4, y1: 0.5 },
    { id: 'l1', kind: 'line', color: 'violet', weight: 'thin', x0: 0.2, y0: 0.3, x1: 0.8, y1: 0.3 },
    { id: 'b1', kind: 'badge', color: 'ink', x: 0.5, y: 0.5, number: 1 },
    { id: 'b2', kind: 'badge', color: 'red', x: 0.6, y: 0.6, number: 999 },
    { id: 'bad', kind: 'ellipse', color: 'unknown', x0: Number.NaN, y0: 0, x1: 1, y1: 1 },
  ]);

  assert.equal(sanitized.length, 4);
  assert.equal(sanitized[0]?.kind, 'ellipse');
  assert.equal(sanitized[0]?.color, 'emerald');
  assert.equal(sanitized[0]?.weight, 'bold');
  assert.equal(sanitized[1]?.kind, 'line');
  assert.equal(sanitized[1]?.color, 'violet');
  assert.equal(sanitized[1]?.weight, 'thin');
  assert.equal(sanitized[2]?.kind, 'badge');
  assert.equal(sanitized[2]?.color, 'ink');
  assert.equal((sanitized[3] as Extract<ImageAnnotationItem, { kind: 'badge' }>).number, 99);

  const thin = computeAdaptiveStrokeWidth(1600, 900, 'thin');
  const med = computeAdaptiveStrokeWidth(1600, 900, 'medium');
  const bold = computeAdaptiveStrokeWidth(1600, 900, 'bold');
  assert.ok(thin.primaryWidth < med.primaryWidth);
  assert.ok(med.primaryWidth < bold.primaryWidth);
});

test('nextBadgeNumber increments monotonically and clamps at 99', () => {
  assert.equal(nextBadgeNumber([]), 1);
  assert.equal(
    nextBadgeNumber([
      { id: 'b1', kind: 'badge', color: 'red', x: 0.2, y: 0.2, number: 1 },
      { id: 'b2', kind: 'badge', color: 'red', x: 0.3, y: 0.3, number: 4 },
    ]),
    5,
  );
  assert.equal(nextBadgeNumber([{ id: 'b99', kind: 'badge', color: 'red', x: 0.2, y: 0.2, number: 99 }]), 99);
});

test('snapLineEndpoint locks angles to 0/45/90 degrees in pixel space across aspect ratios', () => {
  // Nearly horizontal line snaps to exact horizontal (same y0).
  const horiz = snapLineEndpoint(0.2, 0.5, 0.8, 0.52, 1000, 1000);
  assert.equal(horiz.y, 0.5);
  assert.ok(horiz.x > 0.7);

  // Nearly vertical line snaps to exact vertical (same x0).
  const vert = snapLineEndpoint(0.5, 0.2, 0.51, 0.8, 1000, 1000);
  assert.equal(vert.x, 0.5);
  assert.ok(vert.y > 0.7);

  // 45° snap on 2:1 wide image yields equal pixel dx and pixel dy.
  const diag = snapLineEndpoint(0.2, 0.2, 0.42, 0.6, 2000, 1000);
  const dxPx = Math.abs((diag.x - 0.2) * 2000);
  const dyPx = Math.abs((diag.y - 0.2) * 1000);
  assert.ok(Math.abs(dxPx - dyPx) < 2, `expected 45deg in pixels, got dx=${dxPx}, dy=${dyPx}`);
});

test('computeAutoCropRegion applies 12% padding, clamps to [0..1], and enforces pixel crop bounds', () => {
  assert.equal(computeAutoCropRegion([]), undefined);

  const items: ImageAnnotationItem[] = [{ id: 'r1', kind: 'rect', color: 'red', x0: 0.2, y0: 0.3, x1: 0.6, y1: 0.5 }];
  const auto = computeAutoCropRegion(items, 0.12);
  assert.ok(auto);
  // SpanX = 0.4 -> 12% pad = 0.048 -> [0.152, 0.648]
  assert.equal(auto.x0, 0.152);
  assert.equal(auto.x1, 0.648);
  // SpanY = 0.2 -> 12% pad = 0.024 -> floor margin 0.03 -> [0.27, 0.53]
  assert.equal(auto.y0, 0.27);
  assert.equal(auto.y1, 0.53);
  assert.equal(isSubImageCrop(auto), true);

  // Edge mark clamps cleanly without exceeding [0, 1].
  const edgeCrop = computeAutoCropRegion([{ id: 'b1', kind: 'badge', color: 'cobalt', x: 0.01, y: 0.99, number: 1 }]);
  assert.ok(edgeCrop);
  assert.equal(edgeCrop.x0, 0);
  assert.equal(edgeCrop.y1, 1);
  assert.ok(edgeCrop.x1 - edgeCrop.x0 >= 0.04);
  assert.ok(edgeCrop.y1 - edgeCrop.y0 >= 0.04);

  const px = computeCropPixelRect(1920, 1080, { x0: 0.1, y0: 0.2, x1: 0.6, y1: 0.7 });
  assert.deepEqual(px, { sx: 192, sy: 216, sw: 960, sh: 540 });

  assert.equal(sanitizeCropRegion({ x0: 0.5, y0: 0.5, x1: 0.5, y1: 0.5 }), undefined);
  assert.equal(isSubImageCrop({ x0: 0, y0: 0, x1: 1, y1: 1 }), false);
});

test('summarizeAnnotationRegions, sanitizeAnnotationSummary, and formatAnnotationPromptHint include crop coordinates', () => {
  const items: ImageAnnotationItem[] = [
    { id: 'r1', kind: 'rect', color: 'red', x0: 0.2, y0: 0.25, x1: 0.5, y1: 0.45 },
    { id: 'b1', kind: 'badge', color: 'cobalt', x: 0.25, y: 0.3, number: 1 },
  ];
  const cropRegion = { x0: 0.14, y0: 0.19, x1: 0.56, y1: 0.51 };
  const summary = summarizeAnnotationRegions(items, {
    cropRegion,
    originalDimensions: { width: 1920, height: 1080 },
    croppedDimensions: { width: 806, height: 346 },
  });

  const roundTrip = sanitizeAnnotationSummary(summary);
  assert.deepEqual(roundTrip, summary);

  const hint = formatAnnotationPromptHint('screen-ask-annotated.png', summary);
  assert.ok(hint.includes('cropped from original 1920x1080 at x 0.14-0.56, y 0.19-0.51 -> 806x346px'));
  assert.ok(hint.includes('normalized 0..1 on original'));
  assert.ok(hint.includes('#1'));
});

test('annotation geometry helpers support hit-testing, translation clamping, mark resize, and crop resize', () => {
  const rect: ImageAnnotationItem = { id: 'r1', kind: 'rect', color: 'red', x0: 0.2, y0: 0.2, x1: 0.5, y1: 0.5 };
  const badge: ImageAnnotationItem = { id: 'b1', kind: 'badge', color: 'emerald', x: 0.5, y: 0.5, number: 1 };
  const line: ImageAnnotationItem = { id: 'l1', kind: 'line', color: 'cobalt', x0: 0.1, y0: 0.8, x1: 0.4, y1: 0.8 };

  // Badge sits on top of rect corner -> topmost hit returns badge.
  assert.equal(hitTestAnnotationItem([rect, badge, line], { x: 0.5, y: 0.5 })?.id, 'b1');
  assert.equal(hitTestAnnotationItem([rect, badge, line], { x: 0.2, y: 0.35 })?.id, 'r1');
  assert.equal(hitTestAnnotationItem([rect, badge, line], { x: 0.25, y: 0.8 })?.id, 'l1');
  assert.equal(hitTestAnnotationItem([rect, badge, line], { x: 0.9, y: 0.1 }), undefined);

  // Translation clamps inside [0..1] without shrinking shape.
  const moved = translateAnnotationItem(rect, 0.9, -0.5);
  const movedBounds = getAnnotationItemBounds(moved);
  assert.equal(movedBounds.x0, 0.7);
  assert.equal(movedBounds.x1, 1);
  assert.equal(movedBounds.y0, 0);
  assert.equal(movedBounds.y1, 0.3);

  // Resize rect corner & Shift-snapped line endpoint.
  const resizedRect = resizeAnnotationItem(rect, 'se', { x: 0.75, y: 0.65 });
  assert.deepEqual(getAnnotationItemBounds(resizedRect), { x0: 0.2, y0: 0.2, x1: 0.75, y1: 0.65 });

  const resizedLine = resizeAnnotationItem(
    line,
    'end',
    { x: 0.7, y: 0.82 },
    { shiftKey: true, naturalWidth: 1000, naturalHeight: 1000 },
  );
  assert.equal((resizedLine as Extract<ImageAnnotationItem, { kind: 'line' }>).y1, 0.8);

  // Crop translation & resize enforce minimum span and [0..1] boundaries.
  const crop = { x0: 0.2, y0: 0.2, x1: 0.6, y1: 0.6 };
  assert.deepEqual(translateCropRegion(crop, 0.8, 0.8), { x0: 0.6, y0: 0.6, x1: 1, y1: 1 });
  const shrunk = resizeCropRegion(crop, 'e', { x: 0.1, y: 0.5 });
  assert.equal(shrunk.x0, 0.2);
  assert.equal(shrunk.x1, 0.24);
});

test('computeAutoCropRegion accounts for CJK 2x text width and badgeRadius on small images without clipping', () => {
  // Small 480x320 screenshot with a 12-character Chinese text mark starting at x=0.2
  const cjkText: ImageAnnotationItem = {
    id: 't-cjk',
    kind: 'text',
    color: 'red',
    x: 0.2,
    y: 0.5,
    text: '请检查这里的对齐和按钮状态',
  };
  const metrics = computeAdaptiveStrokeWidth(480, 320, 'medium');
  const expectedMinRenderedWidthPx = 12 * metrics.fontSize + Math.round(metrics.fontSize * 0.55) * 2;
  const cjkCrop = computeAutoCropRegion([cjkText], { naturalWidth: 480, naturalHeight: 320 });
  assert.ok(cjkCrop);
  const cjkPx = computeCropPixelRect(480, 320, cjkCrop);
  assert.ok(
    cjkPx.sx + cjkPx.sw >= Math.round(0.2 * 480) + expectedMinRenderedWidthPx,
    `expected CJK text box to stay unclipped, got crop [${cjkPx.sx}..${cjkPx.sx + cjkPx.sw}] vs needed ${Math.round(0.2 * 480) + expectedMinRenderedWidthPx}`,
  );
  // Without explicit dimensions, CJK text still expands well beyond the legacy 0.18 cap.
  const cjkFallbackCrop = computeAutoCropRegion([
    { ...cjkText, text: '这是一段很长的中文标注说明文字用来验证不会被截断' },
  ]);
  assert.ok(cjkFallbackCrop);
  assert.ok(cjkFallbackCrop.x1 - cjkFallbackCrop.x0 > 0.35);

  // Small 320x240 screenshot with a bold numbered badge at center: outer halo radius must stay inside crop.
  const boldBadge: ImageAnnotationItem = {
    id: 'b-small',
    kind: 'badge',
    color: 'cobalt',
    weight: 'bold',
    x: 0.5,
    y: 0.5,
    number: 1,
  };
  const badgeMetrics = computeAdaptiveStrokeWidth(320, 240, 'bold');
  const outerR = badgeMetrics.badgeRadius + Math.max(2, badgeMetrics.primaryWidth * 0.4);
  const badgeCrop = computeAutoCropRegion([boldBadge], { paddingRatio: 0, naturalWidth: 320, naturalHeight: 240 });
  assert.ok(badgeCrop);
  const badgePx = computeCropPixelRect(320, 240, badgeCrop);
  assert.ok(badgePx.sx <= 160 - outerR, `left badge edge clipped: sx=${badgePx.sx}, needed <= ${160 - outerR}`);
  assert.ok(badgePx.sx + badgePx.sw >= 160 + outerR, 'right badge edge clipped');
  assert.ok(badgePx.sy <= 120 - outerR, `top badge edge clipped: sy=${badgePx.sy}, needed <= ${120 - outerR}`);
  assert.ok(badgePx.sy + badgePx.sh >= 120 + outerR, 'bottom badge edge clipped');
});
