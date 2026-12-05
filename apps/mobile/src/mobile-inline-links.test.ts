import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyInlineLink } from '@tidehand/composer-kit';
import { parseInlineSpans } from './features/bots/botChatStore';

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
