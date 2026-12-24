import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { stripLegacyKatexFontsPlugin } from '../scripts/vite-renderer-plugins.mjs';

type TransformPlugin = {
  name: string;
  enforce: string;
  transform: (code: string, id: string) => { code: string; map: null } | null;
};

describe('stripLegacyKatexFontsPlugin', () => {
  const plugin = stripLegacyKatexFontsPlugin() as unknown as TransformPlugin;

  it('strips legacy .woff and .ttf fallbacks from minified katex.min.css while keeping .woff2', () => {
    const minified =
      '@font-face{font-family:KaTeX_AMS;font-style:normal;font-weight:400;' +
      'src:url(fonts/KaTeX_AMS-Regular.woff2) format("woff2"),url(fonts/KaTeX_AMS-Regular.woff) format("woff"),url(fonts/KaTeX_AMS-Regular.ttf) format("truetype")}';

    const result = plugin.transform(minified, '/workspace/node_modules/katex/dist/katex.min.css');
    assert.ok(result, 'expected minified katex.min.css to be transformed');
    assert.equal(result.map, null);
    assert.match(result.code, /url\(fonts\/KaTeX_AMS-Regular\.woff2\) format\("woff2"\)/);
    assert.doesNotMatch(result.code, /\.woff\)/);
    assert.doesNotMatch(result.code, /\.ttf\)/);
  });

  it('strips legacy .woff and .ttf fallbacks from unminified katex.css with spaces and newlines after commas', () => {
    const unminified = [
      '@font-face {',
      "  font-family: 'KaTeX_Main';",
      '  src: url(fonts/KaTeX_Main-Regular.woff2) format("woff2"),',
      "    url('fonts/KaTeX_Main-Regular.woff') format('woff'), url(\"fonts/KaTeX_Main-Regular.ttf\") format('truetype');",
      '  font-weight: normal;',
      '  font-style: normal;',
      '}',
    ].join('\n');

    const result = plugin.transform(unminified, '/workspace/node_modules/katex/dist/katex.css');
    assert.ok(result, 'expected unminified katex.css to be transformed');
    assert.match(result.code, /url\(fonts\/KaTeX_Main-Regular\.woff2\) format\("woff2"\)/);
    assert.doesNotMatch(result.code, /KaTeX_Main-Regular\.woff['"]?\)/);
    assert.doesNotMatch(result.code, /KaTeX_Main-Regular\.ttf['"]?\)/);
    assert.match(result.code, /format\("woff2"\);\n/);
  });

  it('matches katex CSS module IDs carrying Vite query strings and Windows separators', () => {
    const css =
      '@font-face{src:url(fonts/KaTeX_Math-Italic.woff2) format("woff2"), url(fonts/KaTeX_Math-Italic.woff) format("woff")}';

    const withQuery = plugin.transform(css, '/repo/node_modules/katex/dist/katex.min.css?used');
    assert.ok(withQuery);
    assert.doesNotMatch(withQuery.code, /\.woff\)/);

    const winPath = plugin.transform(css, 'C:\\repo\\node_modules\\katex\\dist\\katex.css');
    assert.ok(winPath);
    assert.doesNotMatch(winPath.code, /\.woff\)/);
  });

  it('ignores non-KaTeX CSS files and returns null when no legacy font fallbacks exist', () => {
    const nonKatex = '@font-face{src:url(fonts/Custom.woff2) format("woff2"), url(fonts/Custom.woff) format("woff")}';
    assert.equal(plugin.transform(nonKatex, '/repo/src/renderer/ui/base.css'), null);

    const woff2Only = '@font-face{src:url(fonts/KaTeX_AMS-Regular.woff2) format("woff2")}';
    assert.equal(plugin.transform(woff2Only, '/repo/node_modules/katex/dist/katex.min.css'), null);
  });
});
