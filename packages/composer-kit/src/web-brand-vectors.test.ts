import assert from 'node:assert/strict';
import test from 'node:test';
import { WEB_BRAND_KINDS } from './web-brands';
import { WEB_BRAND_VECTORS } from './web-brand-vectors';

test('WEB_BRAND_VECTORS covers every WebBrandKind exhaustively with valid static primitives', () => {
  assert.deepEqual(Object.keys(WEB_BRAND_VECTORS).sort(), [...WEB_BRAND_KINDS].sort());

  for (const kind of WEB_BRAND_KINDS) {
    const spec = WEB_BRAND_VECTORS[kind];
    assert.equal(spec.viewBox, '0 0 16 16', `${kind} must use 16x16 viewBox`);
    assert.ok(spec.primitives.length > 0, `${kind} must declare at least one primitive`);
    for (const prim of spec.primitives) {
      if (prim.tag === 'path') {
        assert.ok(prim.d.trim().length > 0, `${kind} path d must be non-empty`);
        assert.doesNotMatch(prim.d, /[<>"']/, `${kind} path d must be static SVG path syntax`);
      } else if (prim.tag === 'rect') {
        assert.ok(Number.isFinite(prim.width) && prim.width > 0);
        assert.ok(Number.isFinite(prim.height) && prim.height > 0);
      } else {
        assert.ok(Number.isFinite(prim.r) && prim.r > 0);
      }
    }
  }

  // Verify the unified discord path no longer contains the historical stray desktop move.
  const discordPath = WEB_BRAND_VECTORS.discord.primitives[0];
  assert.equal(discordPath?.tag, 'path');
  if (discordPath?.tag === 'path') {
    assert.equal(discordPath.d.includes('M11.8 4.2'), false);
  }
});
