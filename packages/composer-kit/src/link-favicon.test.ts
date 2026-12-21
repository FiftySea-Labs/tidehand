import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyInlineLink } from './inline-links';
import { createLinkFaviconCache, resolveLinkFaviconTarget } from './link-favicon';

test('resolveLinkFaviconTarget resolves public https web links including built-in brands, GitHub repo roots, and canonicalized trailing dots', () => {
  const cases: Array<[string, string, string]> = [
    ['https://example.com/docs/intro', 'Example Docs', 'https://example.com'],
    ['https://example.com./docs/intro', 'Trailing Dot', 'https://example.com'],
    ['https://example.com:443/docs', 'Explicit 443', 'https://example.com'],
    ['https://www.notion.so/team/Roadmap-123', 'Roadmap', 'https://www.notion.so'],
    ['https://acme.feishu.cn/docx/abc', '项目周报', 'https://acme.feishu.cn'],
    ['https://github.com/FiftySea-Labs/tidehand', 'FiftySea-Labs/tidehand', 'https://github.com'],
    ['https://github.com/explore', 'Explore', 'https://github.com'],
    ['https://xn--fsq.com/page', 'Punycode IDN', 'https://xn--fsq.com'],
  ];

  for (const [href, label, expectedOrigin] of cases) {
    const classified = classifyInlineLink(href, label);
    assert.ok(classified, `expected ${href} to classify`);
    const target = resolveLinkFaviconTarget(classified);
    assert.deepEqual(target, {
      origin: expectedOrigin,
      url: `${expectedOrigin}/favicon.ico`,
    });
  }
});

test('resolveLinkFaviconTarget preserves semantic icons for GitHub subtypes, PDFs, local files, mailto, and internal routes', () => {
  const skipped: Array<[string, string]> = [
    ['https://github.com/org/repo/pull/42', 'PR #42'],
    ['https://github.com/org/repo/issues/17', 'Issue #17'],
    ['https://github.com/org/repo/discussions/9', 'Discussion #9'],
    ['https://github.com/org/repo/commit/a1b2c3d4', 'a1b2c3d'],
    ['https://github.com/org/repo/blob/main/src/index.ts#L10', 'index.ts'],
    ['https://github.com/org/repo/tree/main/packages/ui', 'packages/ui'],
    ['https://github.com/org/repo/releases/tag/v1.2.0', 'v1.2.0'],
    ['https://example.com/files/report.pdf', 'report.pdf'],
    ['src/renderer/theme/tokens.css:42', 'tokens.css:42'],
    ['file:///workspace/README.md', 'README.md'],
    ['mailto:hi@example.com', 'hi@example.com'],
    ['#/flows/daily-brief', 'Daily Brief'],
  ];

  for (const [href, label] of skipped) {
    const classified = classifyInlineLink(href, label);
    assert.ok(classified, `expected ${href} to classify`);
    assert.equal(resolveLinkFaviconTarget(classified), null, `expected no favicon for ${href}`);
  }
});

test('resolveLinkFaviconTarget blocks http, non-443 ports, credentials, localhost, reserved TLDs, partial TLDs, and private IPs', () => {
  const blocked = [
    'http://example.com/plain',
    'https://user:pass@example.com/secret',
    'https://example.com:0/zero',
    'https://example.com:22/ssh',
    'https://example.com:6379/redis',
    'https://docs.python.org:8443/3/library/',
    'https://localhost/app',
    'https://localhost:3000/app',
    'https://app.localhost/home',
    'https://my-mac.local/status',
    'https://api.internal/v1',
    'https://router.lan/admin',
    'https://nas.home.arpa/',
    'https://rev.in-addr.arpa/',
    'https://portal.corp/',
    'https://printer.home/',
    'https://wiki.intranet/',
    'https://vault.private/',
    'https://hidden.onion/',
    'https://staging.test/',
    'https://bad.invalid/',
    'https://demo.example/',
    'https://intranet/wiki',
    'https://gi.c',
    'https://example.com../bad',
    'https://127.0.0.1/health',
    'https://10.0.0.1/dashboard',
    'https://172.16.4.20/metrics',
    'https://192.168.1.10/login',
    'https://192.88.99.1/6to4',
    'https://169.254.169.254/latest/meta-data',
    'https://100.64.0.1/status',
    'https://0.0.0.0/',
    'https://[::1]/app',
    'https://[fe80::1]/app',
    'https://[fc00::1]/app',
    'https://2130706433/loopback-int',
  ];

  for (const href of blocked) {
    const classified = classifyInlineLink(href, href);
    if (!classified) continue;
    assert.equal(resolveLinkFaviconTarget(classified), null, `expected ${href} to be blocked`);
  }
});

test('resolveLinkFaviconTarget fails closed on non-ASCII / full-width hostnames even when global URL lacks UTS#46 IDNA', () => {
  const OriginalURL = globalThis.URL;
  // Simulate Expo's `whatwg-url-without-unicode` where full-width dots/digits pass through unnormalized.
  class NonNormalizingURL {
    protocol = 'https:';
    username = '';
    password = '';
    port = '';
    hostname: string;
    origin: string;
    constructor(input: string) {
      const match = /^https:\/\/([^/]+)/i.exec(input);
      if (!match) throw new TypeError('Invalid URL');
      this.hostname = match[1]!;
      this.origin = `https://${this.hostname}`;
    }
  }

  globalThis.URL = NonNormalizingURL as unknown as typeof URL;
  try {
    const bypassSamples = [
      'https://127.0.0.1。/secret',
      'https://127.0.0.1．/secret',
      'https://１２７.0.0.1/secret',
      'https://169.254.169.254。/latest/meta-data',
      'https://app.localhost。/api',
      'https://app.ｌｏｃａｌｈｏｓｔ/api',
      'https://metadata.google.internal。/',
      'https://0177.0.0.1/octal',
    ];
    for (const href of bypassSamples) {
      const target = resolveLinkFaviconTarget({
        kind: 'web',
        style: 'prose',
        action: 'external',
        href,
        displayText: 'test',
        isBareUrl: false,
      });
      assert.equal(target, null, `expected unnormalized non-ASCII/octal host ${href} to be blocked`);
    }
  } finally {
    globalThis.URL = OriginalURL;
  }
});

test('createLinkFaviconCache enforces LRU bounds and mutual exclusion between loaded and failed origins', () => {
  const cache = createLinkFaviconCache(2);
  assert.equal(cache.markLoaded('https://a.example.com'), true);
  assert.equal(cache.markLoaded('https://b.example.com'), true);
  assert.equal(cache.markLoaded('https://c.example.com'), true);
  assert.equal(cache.isLoaded('https://a.example.com'), false);
  assert.equal(cache.isLoaded('https://b.example.com'), true);
  assert.equal(cache.isLoaded('https://c.example.com'), true);

  assert.equal(cache.markFailed('https://b.example.com'), true);
  assert.equal(cache.isLoaded('https://b.example.com'), false);
  assert.equal(cache.isFailed('https://b.example.com'), true);
  // Duplicate failure returns false
  assert.equal(cache.markFailed('https://b.example.com'), false);

  cache.clear();
  assert.equal(cache.isFailed('https://b.example.com'), false);
  assert.equal(cache.isLoaded('https://c.example.com'), false);
});
