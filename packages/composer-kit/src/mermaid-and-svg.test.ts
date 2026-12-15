import assert from 'node:assert/strict';
import test from 'node:test';
import * as composerKit from './index';

test('P1-20c: repairMermaidSource strips leading comments, normalizes Unicode arrows, and fixes multiline quoted labels', () => {
  const repair = (
    composerKit as unknown as {
      repairMermaidSource?: (source: string) => { repaired: string; changed: boolean };
    }
  ).repairMermaidSource;
  assert.equal(typeof repair, 'function', 'repairMermaidSource must be exported from @tidehand/composer-kit');

  const broken = [
    '// leading slash comment',
    '# leading hash comment',
    'flowchart LR',
    '  A["Line one',
    'Line two"] → B["Next"]',
    '  B ⇒ C["Done"]',
  ].join('\n');

  const out = repair!(broken);
  assert.equal(out.changed, true);
  assert.ok(!out.repaired.includes('// leading slash comment'), 'must strip leading // comments');
  assert.ok(!out.repaired.includes('# leading hash comment'), 'must strip leading # comments');
  assert.ok(out.repaired.includes('-->'), 'must normalize → to -->');
  assert.ok(out.repaired.includes('==>'), 'must normalize ⇒ to ==>');
  assert.ok(out.repaired.includes('A["Line one<br/>Line two"]'), 'must collapse multiline quoted labels using <br/>');

  const clean = 'flowchart TD\n  A --> B';
  assert.equal(repair!(clean).changed, false);
});

test('P1-20d: isThemeAwareSvgMarkup distinguishes theme-aware SVGs from static light-background SVGs', () => {
  const isThemeAware = (
    composerKit as unknown as {
      isThemeAwareSvgMarkup?: (svg: string) => boolean;
    }
  ).isThemeAwareSvgMarkup;
  assert.equal(typeof isThemeAware, 'function', 'isThemeAwareSvgMarkup must be exported from @tidehand/composer-kit');

  assert.equal(
    isThemeAware!('<svg viewBox="0 0 24 24"><path stroke="currentColor" d="M0 0h24"/></svg>'),
    true,
    'SVG using currentColor must be detected as theme-aware',
  );
  assert.equal(
    isThemeAware!('<svg><style>@media (prefers-color-scheme: dark) { path { fill: #fff; } }</style><path/></svg>'),
    true,
    'SVG using prefers-color-scheme must be detected as theme-aware',
  );
  assert.equal(
    isThemeAware!('<svg viewBox="0 0 100 100"><rect width="100" height="100" fill="none" stroke="#111"/></svg>'),
    false,
    'static SVG with fixed dark stroke must be detected as non-theme-aware',
  );
});
