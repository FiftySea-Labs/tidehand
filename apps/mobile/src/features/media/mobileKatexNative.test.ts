import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import { parseInlineSpans } from '../bots/inlineMarkdownSpans';
import { inflateKatexRuntimeBytes } from './katexRuntimeAsset';
import {
  buildKatexHeightCacheKey,
  buildKatexWebViewHtml,
  clearKatexHeightCacheForTest,
  computeKatexFitScale,
  getCachedKatexHeight,
  isKatexWebViewNavigationAllowed,
  KATEX_BASE_EM,
  KATEX_MIN_FIT_SCALE,
  KATEX_WEBVIEW_CSP,
  parseKatexWebViewMessage,
  setCachedKatexHeight,
} from './katexWebViewHtml';
import {
  clearKatexNativeCacheForTest,
  decodeHtmlEntities,
  getKatexNativeCacheSizeForTest,
  KATEX_NATIVE_CACHE_LIMIT,
  mathText,
  parseKatexNative,
  sanitizeKatexMathColor,
  type MathNode,
} from './mobileKatexNative';

function collectTags(node: MathNode, out: Set<string> = new Set()): Set<string> {
  if (typeof node === 'string') return out;
  out.add(node.tag);
  for (const child of node.children) {
    collectTags(child, out);
  }
  return out;
}

describe('mobileKatexNative (Tier 1) & katexWebViewHtml (Tier 2)', () => {
  it('parses inline and display formulas (fractions, roots, sums, integrals, matrices, accents, boxed) into native MathML ASTs', () => {
    clearKatexNativeCacheForTest();

    const inlineEmc = parseKatexNative('E = mc^2', false);
    assert.equal(inlineEmc.supported, true);
    assert.equal(inlineEmc.valid, true);
    if (inlineEmc.supported) {
      const tags = collectTags(inlineEmc.tree);
      assert.ok(tags.has('msup'));
      assert.ok(mathText(inlineEmc.tree).includes('mc2'));
    }

    const quadratic = parseKatexNative('\\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}', true);
    assert.equal(quadratic.supported, true);
    if (quadratic.supported) {
      const tags = collectTags(quadratic.tree);
      assert.ok(tags.has('mfrac'));
      assert.ok(tags.has('msqrt'));
      assert.ok(tags.has('msup'));
    }

    const nthRoot = parseKatexNative('\\sqrt[3]{x + 1}', false);
    assert.equal(nthRoot.supported, true);
    if (nthRoot.supported) {
      assert.ok(collectTags(nthRoot.tree).has('mroot'));
    }

    const summation = parseKatexNative('\\sum_{i=1}^{n} i^2 = \\frac{n(n+1)(2n+1)}{6}', true);
    assert.equal(summation.supported, true);
    if (summation.supported) {
      assert.ok(collectTags(summation.tree).has('munderover'));
    }

    const integral = parseKatexNative('\\int_{0}^{\\infty} e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}', true);
    assert.equal(integral.supported, true);
    if (integral.supported) {
      assert.ok(collectTags(integral.tree).has('msubsup'));
    }

    const matrix = parseKatexNative('\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}', true);
    assert.equal(matrix.supported, true);
    if (matrix.supported) {
      const tags = collectTags(matrix.tree);
      assert.ok(tags.has('mtable'));
      assert.ok(tags.has('mtr'));
      assert.ok(tags.has('mtd'));
    }

    const accents = parseKatexNative('\\hat{x} + \\vec{v} + \\overline{AB}', false);
    assert.equal(accents.supported, true);
    if (accents.supported) {
      assert.ok(collectTags(accents.tree).has('mover'));
    }

    const boxed = parseKatexNative('\\boxed{E=mc^2}', true);
    assert.equal(boxed.supported, true);
    if (boxed.supported) {
      assert.ok(collectTags(boxed.tree).has('menclose'));
    }
  });

  it('cleanly escalates complex environments (numbered align, aligned, cancel, ruled array, nested/large matrices) to Tier 2', () => {
    const cases = [
      '\\begin{aligned} a &= b + c \\\\ d &= e + f \\end{aligned}',
      '\\begin{align} a &= b \\tag{1} \\end{align}',
      '\\cancel{x} + y',
      '\\bcancel{2x} = 4',
      '\\begin{array}{c|c} a & b \\\\ \\hline c & d \\end{array}',
      '\\begin{pmatrix} \\begin{pmatrix} 1 & 2 \\\\ 3 & 4 \\end{pmatrix} & 0 \\\\ 0 & 1 \\end{pmatrix}',
      '\\begin{pmatrix} 1 & 2 & 3 & 4 & 5 \\\\ 6 & 7 & 8 & 9 & 10 \\end{pmatrix}',
    ];

    for (const expr of cases) {
      const result = parseKatexNative(expr, true);
      assert.equal(result.valid, true, `Expected valid KaTeX for: ${expr}`);
      assert.equal(result.supported, false, `Expected Tier 2 escalation for: ${expr}`);
    }
  });

  it('falls back cleanly to invalid state on malformed LaTeX and enforces trust:false & maxExpand security bounds', () => {
    const invalidCases = [
      '',
      '   ',
      '\\frac{1}{',
      '\\definitelyNotAKatexCommand{x}',
      '\\href{javascript:alert(1)}{click}',
      '\\def\\x{\\href{javascript:alert(1)}{click}}\\x',
      '\\htmlClass{evil}{x}',
      '\\def\\a{\\a}\\a',
    ];

    for (const expr of invalidCases) {
      const result = parseKatexNative(expr, false);
      assert.equal(result.supported, false, `Should not natively render: ${expr}`);
      assert.equal(result.valid, false, `Should reject invalid/untrusted LaTeX: ${expr}`);
    }
  });

  it('maintains a bounded 300-entry LRU cache', () => {
    clearKatexNativeCacheForTest();
    for (let i = 0; i < KATEX_NATIVE_CACHE_LIMIT + 40; i += 1) {
      const res = parseKatexNative(`x_{${i}} + ${i}`, false);
      assert.equal(res.supported, true);
    }
    assert.equal(getKatexNativeCacheSizeForTest(), KATEX_NATIVE_CACHE_LIMIT);
  });

  it('decodes named and numeric HTML entities cleanly', () => {
    assert.equal(decodeHtmlEntities('a &lt; b &amp; c &minus; d &#x221e; &#65;'), 'a < b & c − d ∞ A');
  });

  it('validates mathcolor against safe CSS hex, named, and rgb(a) formats before passing to React Native', () => {
    assert.equal(sanitizeKatexMathColor('#f0a'), '#f0a');
    assert.equal(sanitizeKatexMathColor('#112233'), '#112233');
    assert.equal(sanitizeKatexMathColor('#112233cc'), '#112233cc');
    assert.equal(sanitizeKatexMathColor('Crimson'), 'crimson');
    assert.equal(sanitizeKatexMathColor('  blue  '), 'blue');
    assert.equal(sanitizeKatexMathColor('rgb(12, 34, 56)'), 'rgb(12, 34, 56)');
    assert.equal(sanitizeKatexMathColor('rgba(12, 34, 56, 0.5)'), 'rgba(12, 34, 56, 0.5)');
    assert.equal(sanitizeKatexMathColor('rgb(100%, 50%, 0%)'), 'rgb(100%, 50%, 0%)');

    // Reject malformed, out-of-range, unrecognized, and injection values.
    assert.equal(sanitizeKatexMathColor(undefined), undefined);
    assert.equal(sanitizeKatexMathColor(''), undefined);
    assert.equal(sanitizeKatexMathColor('notacolor'), undefined);
    assert.equal(sanitizeKatexMathColor('#12'), undefined);
    assert.equal(sanitizeKatexMathColor('#12345'), undefined);
    assert.equal(sanitizeKatexMathColor('#gggggg'), undefined);
    assert.equal(sanitizeKatexMathColor('rgb(256, 0, 0)'), undefined);
    assert.equal(sanitizeKatexMathColor('rgb(10, 20, 30, 0.5)'), undefined);
    assert.equal(sanitizeKatexMathColor('rgba(10, 20, 30)'), undefined);
    assert.equal(sanitizeKatexMathColor('red; background: url(https://evil.example)'), undefined);
    assert.equal(sanitizeKatexMathColor('url(javascript:alert(1))'), undefined);
  });

  it('preserves composer-kit currency and CJK prose guard against false-positive math parsing', () => {
    const prose = '价格确认（$12.08 / $15.98 续费），且满足公式 $E = mc^2$ 与 \\(\\frac{1}{2}\\)。';
    const spans = parseInlineSpans(prose);
    const mathSpans = spans.filter((s) => s.kind === 'math');
    assert.deepEqual(
      mathSpans.map((s) => (s.kind === 'math' ? s.text : '')),
      ['E = mc^2', '\\frac{1}{2}'],
    );
    for (const span of mathSpans) {
      if (span.kind === 'math') {
        assert.equal(parseKatexNative(span.text, false).supported, true);
      }
    }
  });

  it('bundles all 12 core KaTeX TTF fonts and inflates the real katex.cgz runtime with zero external URLs', () => {
    const coreFonts = [
      'KaTeX_Main-Regular.ttf',
      'KaTeX_Main-Bold.ttf',
      'KaTeX_Main-Italic.ttf',
      'KaTeX_Main-BoldItalic.ttf',
      'KaTeX_Math-Italic.ttf',
      'KaTeX_Math-BoldItalic.ttf',
      'KaTeX_AMS-Regular.ttf',
      'KaTeX_Size1-Regular.ttf',
      'KaTeX_Size2-Regular.ttf',
      'KaTeX_Size3-Regular.ttf',
      'KaTeX_Size4-Regular.ttf',
      'KaTeX_Typewriter-Regular.ttf',
    ];
    for (const fontName of coreFonts) {
      const fontPath = path.resolve(process.cwd(), 'assets/fonts/katex', fontName);
      assert.ok(fs.existsSync(fontPath), `Missing core KaTeX font: ${fontName}`);
      assert.ok(fs.statSync(fontPath).size > 5000, `Expected non-trivial font file: ${fontName}`);
    }

    const assetPath = path.resolve(process.cwd(), 'assets/webview-runtimes/katex.cgz');
    const raw = fs.readFileSync(assetPath);
    const runtime = inflateKatexRuntimeBytes(new Uint8Array(raw));
    assert.equal(runtime.version, '0.19.1');
    assert.ok(runtime.js.length > 100_000);
    assert.ok(runtime.css.includes('data:font/woff2;base64,'));
    assert.ok(!runtime.css.includes('url(fonts/'));
    assert.ok(!/https?:\/\//i.test(runtime.css));
    assert.ok(!/<\/script/i.test(runtime.js));

    // Verify the bundled katex.min.js executes cleanly inside a real isolated Node vm sandbox.
    const sandbox: Record<string, unknown> = { window: {} };
    sandbox.self = sandbox.window;
    sandbox.globalThis = sandbox.window;
    vm.runInNewContext(runtime.js, sandbox);
    const katexGlobal = (sandbox.window as { katex?: { renderToString?: (s: string, o?: unknown) => string } }).katex;
    assert.equal(typeof katexGlobal?.renderToString, 'function');
    const renderToString = katexGlobal?.renderToString;
    assert.ok(renderToString);
    const rendered = renderToString('\\begin{aligned} a &= b \\\\ c &= d \\end{aligned}', {
      displayMode: true,
      trust: false,
      throwOnError: true,
    });
    assert.ok(rendered.includes('katex-display'));
  });

  it('builds strict zero-egress Tier 2 HTML, clamps fitFormula scale to [0.76, 1.0], and caches heights', () => {
    const html = buildKatexWebViewHtml({
      runtime: {
        js: 'window.katex={render:function(){}};/* </SCRIPT><!-- evil --> */',
        css: '.katex{font-size:1em;}',
        version: '0.19.1',
      },
      latex: '\\begin{aligned} x &= 1 \\\\ </script><!-- y &= 2 \\end{aligned}',
      themeVars: {
        background: '#F5F3F0',
        text: '#1C1B1A',
        muted: '#7A7874;}</style><script>alert(1)</script>',
      },
      fontSize: 15,
    });

    assert.ok(html.includes(KATEX_WEBVIEW_CSP));
    assert.ok(html.includes('trust: false'));
    assert.ok(!html.includes('alert(1)'));
    assert.ok(!html.includes('<!--'));
    assert.ok(!/https?:\/\//i.test(html));

    // Check fitFormula scaling math.
    assert.equal(computeKatexFitScale(300, 280), null);
    const mid = computeKatexFitScale(300, 350);
    assert.ok(mid);
    assert.ok(mid.ratio > KATEX_MIN_FIT_SCALE && mid.ratio < 1);
    const clamped = computeKatexFitScale(300, 900);
    assert.ok(clamped);
    assert.equal(clamped.ratio, KATEX_MIN_FIT_SCALE);
    assert.equal(clamped.fontSizeEm, `${(KATEX_BASE_EM * KATEX_MIN_FIT_SCALE).toFixed(4)}em`);

    // Check navigation guard & bridge message parsing.
    assert.equal(isKatexWebViewNavigationAllowed('about:blank'), true);
    assert.equal(isKatexWebViewNavigationAllowed('data:text/html;base64,abc'), true);
    assert.equal(isKatexWebViewNavigationAllowed('https://example.com'), false);

    assert.deepEqual(parseKatexWebViewMessage('{"type":"katex-height","stage":"katex","height":92.4}'), {
      type: 'katex-height',
      stage: 'katex',
      height: 93,
    });
    assert.deepEqual(parseKatexWebViewMessage('{"type":"katex-error","message":"bad"}'), {
      type: 'katex-error',
      message: 'bad',
    });
    assert.equal(parseKatexWebViewMessage('{"type":"other"}'), null);

    // Check height cache.
    clearKatexHeightCacheForTest();
    const key = buildKatexHeightCacheKey('\\cancel{x}', 15);
    assert.equal(getCachedKatexHeight(key), undefined);
    setCachedKatexHeight(key, 118);
    assert.equal(getCachedKatexHeight(key), 118);
  });
});
