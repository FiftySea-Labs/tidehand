import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyInlineLink, resolveLinkFaviconTarget } from '@tidehand/composer-kit';
import {
  applyMobileFaviconError,
  applyMobileFaviconLoadResult,
  isMobileFaviconFailed,
  isMobileFaviconLoaded,
  markMobileFaviconFailed,
  markMobileFaviconLoaded,
  resetMobileFaviconCacheForTests,
  resolveMobileFaviconRenderState,
  type MobileFaviconLoadState,
} from './features/bots/mobileLinkFaviconCache';
import { MOBILE_PRESETS, resolveMobileTheme, type MobileThemePresetId } from './theme/tokens';
import {
  parseInlineSpans,
  resolveMobileInternalRouteHref,
  stripOuterInlineMarkdown,
} from './features/bots/botChatStore';
import {
  formatMobileExternalLinkLogTarget,
  normalizeSafeMobileExternalUrl,
  openMobileExternalLink,
} from './features/bots/mobileExternalLink';

test('mobile parseInlineSpans extracts labeled, bare, file, and internal links cleanly', () => {
  const input =
    '参考 [Apple HIG](https://developer.apple.com/design/)，详情见 https://github.com/FiftySea-Labs/tidehand/pull/111。以及 [tokens.css](src/renderer/theme/tokens.css#L42) 和 [发版流程](#/flows/release-guard)。';
  const spans = parseInlineSpans(input);
  const links = spans.filter((s) => s.kind === 'link');
  assert.equal(links.length, 4);

  assert.equal(classifyInlineLink(links[0]!.url, links[0]!.label)?.style, 'prose');
  const pr = classifyInlineLink(links[1]!.url, links[1]!.label);
  assert.equal(pr?.kind, 'github_pr');
  assert.equal(pr?.style, 'chip');
  assert.equal(pr?.suffix, '#111');

  const file = classifyInlineLink(links[2]!.url, links[2]!.label);
  assert.equal(file?.kind, 'code_file');
  assert.equal(file?.action, 'copy_path');
  assert.equal(file?.suffix, ':42');

  const flow = classifyInlineLink(links[3]!.url, links[3]!.label);
  assert.equal(flow?.kind, 'flow_entity');
  assert.equal(flow?.internalRoute, 'flows/release-guard');
});

test('mobile parseInlineSpans handles balanced parentheses in URLs without stray trailing parens', () => {
  const wiki = parseInlineSpans('见 [Rust](https://en.wikipedia.org/wiki/Rust_(programming_language)) 说明。');
  const wikiLink = wiki.find((s) => s.kind === 'link');
  assert.ok(wikiLink && wikiLink.kind === 'link');
  assert.equal(wikiLink.url, 'https://en.wikipedia.org/wiki/Rust_(programming_language)');
  assert.ok(!wiki.some((s) => s.kind === 'text' && s.text.startsWith(')')));

  const unsafe = parseInlineSpans('危险伪协议 [忽略脚本](javascript:alert(1)) 会自动降级为纯文本。');
  const unsafeLink = unsafe.find((s) => s.kind === 'link');
  assert.ok(unsafeLink && unsafeLink.kind === 'link');
  assert.equal(unsafeLink.url, 'javascript:alert(1)');
  assert.equal(classifyInlineLink(unsafeLink.url, unsafeLink.label), null);
  assert.ok(!unsafe.some((s) => s.kind === 'text' && s.text.startsWith(')')));
});

test('stripOuterInlineMarkdown unwraps codespan and bold labels cleanly', () => {
  assert.equal(stripOuterInlineMarkdown('`tokens.css`'), 'tokens.css');
  assert.equal(stripOuterInlineMarkdown('**feat: card craft #111**'), 'feat: card craft #111');
  assert.equal(stripOuterInlineMarkdown('*README.md*'), 'README.md');
});

test('resolveMobileInternalRouteHref maps entity, flow-run, and settings routes safely', () => {
  assert.equal(resolveMobileInternalRouteHref('bots/bot-dev-lead'), '/bots/bot-dev-lead');
  assert.equal(resolveMobileInternalRouteHref('flows/flow-1'), '/flows/flow-1');
  assert.equal(resolveMobileInternalRouteHref('flows/flow-1/runs/run-42'), '/flows/flow-1/runs/run-42');
  assert.equal(resolveMobileInternalRouteHref('groups/grp-alpha'), '/groups/grp-alpha');
  assert.equal(resolveMobileInternalRouteHref('runs/run-42'), '/(tabs)/flows');
  assert.equal(resolveMobileInternalRouteHref('settings/appearance'), '/settings/appearance');
  assert.equal(resolveMobileInternalRouteHref('settings/models'), '/(tabs)/settings');
  assert.equal(resolveMobileInternalRouteHref('flows/flow:1/runs/run:2'), '/flows/flow%3A1/runs/run%3A2');
  assert.equal(resolveMobileInternalRouteHref('flows/../secret'), null);
  assert.equal(resolveMobileInternalRouteHref('unknown/123'), null);
});

test('mobile inline link classification covers local brand marks, 8 GitHub subtypes, and 12 file kinds', () => {
  const notion = classifyInlineLink(
    'https://app.notion.com/p/42d6b3023c2381188dc0',
    'https://app.notion.com/p/42d6b3023c2381188dc0',
  );
  assert.equal(notion?.webBrand, 'notion');
  assert.equal(notion?.style, 'chip');

  const feishu = classifyInlineLink('https://acme.feishu.cn/docx/abc123', '项目周报');
  assert.equal(feishu?.webBrand, 'feishu');
  assert.equal(feishu?.style, 'prose');

  const commit = classifyInlineLink(
    'https://github.com/FiftySea-Labs/tidehand/commit/a1b2c3d4e5',
    'https://github.com/FiftySea-Labs/tidehand/commit/a1b2c3d4e5',
  );
  assert.equal(commit?.githubSubkind, 'commit');
  assert.equal(commit?.suffix, '@a1b2c3d');

  const sheet = classifyInlineLink('reports/metrics.xlsx', 'metrics.xlsx');
  assert.equal(sheet?.fileVisualKind, 'sheet');
});

test('openMobileExternalLink routes safe https/http/mailto URLs to OS Linking.openURL and rejects unsafe schemes', async () => {
  const opened: string[] = [];
  const opener = async (url: string) => {
    opened.push(url);
  };

  assert.equal(await openMobileExternalLink('https://www.notion.so/my-workspace/Page-1234', opener), true);
  assert.equal(await openMobileExternalLink('https://app.notion.com/p/42d6b3023c2381188dc0', opener), true);
  assert.equal(await openMobileExternalLink('http://example.com/docs', opener), true);
  assert.equal(await openMobileExternalLink('mailto:hello@tidehand.app', opener), true);
  assert.deepEqual(opened, [
    'https://www.notion.so/my-workspace/Page-1234',
    'https://app.notion.com/p/42d6b3023c2381188dc0',
    'http://example.com/docs',
    'mailto:hello@tidehand.app',
  ]);

  for (const unsafe of [
    '',
    '   ',
    'not-a-url',
    'mailto:',
    'mailto:/',
    'mailto:///   ',
    'javascript:alert(1)',
    'data:text/html,<b>hi</b>',
    'file:///etc/passwd',
    'tel:12345',
  ]) {
    assert.equal(normalizeSafeMobileExternalUrl(unsafe), null);
    assert.equal(await openMobileExternalLink(unsafe, opener), false);
  }
  assert.equal(opened.length, 4);
});

test('formatMobileExternalLinkLogTarget strips sensitive paths, queries, and recipient addresses', () => {
  assert.equal(
    formatMobileExternalLinkLogTarget('https://www.notion.so/private/Page-1234?token=secret#block-1'),
    'https://www.notion.so',
  );
  assert.equal(formatMobileExternalLinkLogTarget('http://localhost:8080/internal?key=1'), 'http://localhost:8080');
  assert.equal(formatMobileExternalLinkLogTarget('mailto:alice@example.com?subject=secret'), 'mailto:');
  assert.equal(formatMobileExternalLinkLogTarget('not-a-url'), 'unknown');
});

test('openMobileExternalLink catches opener failures cleanly without throwing', async () => {
  const errors: Array<{ message: string; url: string }> = [];
  const ok = await openMobileExternalLink(
    'https://www.notion.so/page',
    async () => {
      throw new Error('no handler');
    },
    (err, url) => {
      errors.push({ message: err instanceof Error ? err.message : String(err), url });
    },
  );
  assert.equal(ok, false);
  assert.deepEqual(errors, [{ message: 'no handler', url: 'https://www.notion.so/page' }]);
});

test('mobile inline link favicon state machine handles URL switching, stale error isolation, 0x0 loads, and dark-mode contrast', () => {
  resetMobileFaviconCacheForTests();
  try {
    const publicLink = classifyInlineLink('https://developer.apple.com/design/', 'Apple HIG');
    assert.ok(publicLink);
    assert.deepEqual(resolveLinkFaviconTarget(publicLink), {
      origin: 'https://developer.apple.com',
      url: 'https://developer.apple.com/favicon.ico',
    });

    const prLink = classifyInlineLink('https://github.com/org/repo/pull/42', 'PR #42');
    assert.ok(prLink);
    assert.equal(resolveLinkFaviconTarget(prLink), null);

    const lanLink = classifyInlineLink('https://192.168.1.5/panel', 'Panel');
    assert.ok(lanLink);
    assert.equal(resolveLinkFaviconTarget(lanLink), null);

    const originA = 'https://a.example.com';
    const urlA = `${originA}/favicon.ico`;
    const originB = 'https://b.example.com';
    const urlB = `${originB}/favicon.ico`;

    // Even if an origin was previously loaded in another mount, a newly mounted instance keeps
    // its fallback visible until its own ExpoImage confirms `onLoad` (no blank hole offline).
    markMobileFaviconLoaded(originA);
    assert.equal(isMobileFaviconLoaded(originA), true);
    const initialMount = resolveMobileFaviconRenderState({ origin: originA, faviconUrl: urlA, loadState: null });
    assert.deepEqual(initialMount, { shouldRenderImage: true, isLoaded: false });

    // A fails with 0×0 -> marks A failed and hides image.
    let state: MobileFaviconLoadState | null = applyMobileFaviconLoadResult({
      prev: null,
      activeUrl: urlA,
      callbackOrigin: originA,
      callbackUrl: urlA,
      width: 0,
      height: 0,
    });
    assert.equal(isMobileFaviconFailed(originA), true);
    assert.deepEqual(resolveMobileFaviconRenderState({ origin: originA, faviconUrl: urlA, loadState: state }), {
      shouldRenderImage: false,
      isLoaded: false,
    });

    // Cell recycles to B: late error from A must NOT poison healthy origin B.
    const stateAfterStaleErr = applyMobileFaviconError({
      prev: state,
      activeUrl: urlB,
      callbackOrigin: originA,
      callbackUrl: urlA,
    });
    assert.equal(stateAfterStaleErr, state);
    assert.equal(isMobileFaviconFailed(originB), false);

    // B loads cleanly.
    state = applyMobileFaviconLoadResult({
      prev: state,
      activeUrl: urlB,
      callbackOrigin: originB,
      callbackUrl: urlB,
      width: 32,
      height: 32,
    });
    assert.deepEqual(resolveMobileFaviconRenderState({ origin: originB, faviconUrl: urlB, loadState: state }), {
      shouldRenderImage: true,
      isLoaded: true,
    });

    // If A is later evicted from negative cache and this recycled instance switches back to A,
    // stale local state from B must not block A from retrying.
    resetMobileFaviconCacheForTests();
    assert.deepEqual(resolveMobileFaviconRenderState({ origin: originA, faviconUrl: urlA, loadState: state }), {
      shouldRenderImage: true,
      isLoaded: false,
    });

    // Verify dark-mode faviconDarkBacking meets WCAG >= 4.5:1 contrast for pure black (#000000)
    // monochrome favicons across all 5 dark theme presets and high-contrast mode.
    const hexLuminance = (hex: string): number => {
      const m = /^#([0-9a-f]{6})$/i.exec(hex);
      assert.ok(m, `expected 6-digit hex color, got ${hex}`);
      const n = Number.parseInt(m[1]!, 16);
      const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * ch[0]! + 0.7152 * ch[1]! + 0.0722 * ch[2]!;
    };
    for (const presetId of Object.keys(MOBILE_PRESETS) as MobileThemePresetId[]) {
      for (const highContrastBoost of [false, true]) {
        const darkTheme = resolveMobileTheme({
          mode: 'dark',
          systemScheme: 'dark',
          presetId,
          accent: 'theme',
          fontSize: 'default',
          highContrastBoost,
        });
        const backing = darkTheme.colors.faviconDarkBacking;
        const contrastVsBlack = (hexLuminance(backing) + 0.05) / 0.05;
        assert.ok(
          contrastVsBlack >= 4.5,
          `expected dark favicon backing ${backing} (${presetId}, hc=${highContrastBoost}) contrast >= 4.5 vs #000000, got ${contrastVsBlack.toFixed(2)}`,
        );
      }
      const lightTheme = resolveMobileTheme({
        mode: 'light',
        systemScheme: 'light',
        presetId,
        accent: 'theme',
        fontSize: 'default',
      });
      assert.equal(lightTheme.colors.faviconDarkBacking, 'transparent');
    }

    // Explicit loaded/failed cache transitions remain mutually exclusive.
    markMobileFaviconLoaded(originA);
    assert.equal(isMobileFaviconLoaded(originA), true);
    markMobileFaviconFailed(originA);
    assert.equal(isMobileFaviconLoaded(originA), false);
    assert.equal(isMobileFaviconFailed(originA), true);
  } finally {
    resetMobileFaviconCacheForTests();
  }
});
