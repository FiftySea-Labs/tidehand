import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyInlineLink } from '@tidehand/composer-kit';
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
