import assert from 'node:assert/strict';
import test from 'node:test';
import { getFileVisualKind } from './file-presentation';
import { classifyInlineLink } from './inline-links';
import { matchWebBrand, WEB_BRAND_KINDS } from './web-brands';
import {
  collectUniqueContextRefs,
  formatMentionToken,
  parseMentionTokens,
  renderMentionDisplayText,
  splitMentionSegments,
} from './wire';
import {
  hydrateWireToDraft,
  insertTrackedMention,
  pruneTrackedAttachmentMentions,
  serializeDraftToWire,
} from './draft-state';
import { rankMentionCandidates, type MentionCandidate } from './search';

test('getFileVisualKind covers all 12 file kinds and prioritizes filename/extension over broad MIME hints', () => {
  assert.equal(getFileVisualKind({ name: 'src/app.tsx', mimeType: 'text/plain' }), 'code');
  assert.equal(getFileVisualKind({ name: 'Dockerfile' }), 'code');
  assert.equal(getFileVisualKind({ name: '.env.production' }), 'code');
  assert.equal(getFileVisualKind({ name: 'README' }), 'text');
  assert.equal(getFileVisualKind({ name: 'notes.md' }), 'text');
  assert.equal(getFileVisualKind({ name: 'q4-report.pdf' }), 'pdf');
  assert.equal(getFileVisualKind({ name: 'spec.docx' }), 'document');
  assert.equal(getFileVisualKind({ name: 'metrics.xlsx' }), 'sheet');
  assert.equal(getFileVisualKind({ name: 'export.csv' }), 'sheet');
  assert.equal(getFileVisualKind({ name: 'deck.pptx' }), 'slide');
  assert.equal(getFileVisualKind({ name: 'mock.webp' }), 'image');
  assert.equal(getFileVisualKind({ name: 'voice.m4a' }), 'audio');
  assert.equal(getFileVisualKind({ name: 'demo.mp4' }), 'video');
  assert.equal(getFileVisualKind({ name: 'bundle.tar.gz' }), 'archive');
  assert.equal(getFileVisualKind({ name: 'workspace.sqlite' }), 'database');
  assert.equal(getFileVisualKind({ name: 'unknown.bin' }), 'file');
  // MIME fallback when name has no known extension
  assert.equal(getFileVisualKind({ name: 'blob', mimeType: 'application/pdf' }), 'pdf');
  assert.equal(getFileVisualKind({ name: 'blob', mimeType: 'image/png' }), 'image');
  assert.equal(getFileVisualKind({ name: 'blob', mimeType: 'text/csv; charset=utf-8' }), 'sheet');
});

test('matchWebBrand identifies common productivity, engineering, and media sites without network access', () => {
  const cases: Array<[string, string]> = [
    ['https://app.notion.com/p/42d6b3023c2381188dc0', 'notion'],
    ['https://www.notion.so/team/Page-123', 'notion'],
    ['https://docs.notion.site/guide', 'notion'],
    ['https://company.feishu.cn/docx/abc', 'feishu'],
    ['https://open.larksuite.com/document/home', 'feishu'],
    ['https://docs.google.com/document/d/123', 'google_docs'],
    ['https://docs.google.com/spreadsheets/d/123', 'google_sheets'],
    ['https://docs.google.com/presentation/d/123', 'google_slides'],
    ['https://drive.google.com/file/d/123', 'google_drive'],
    ['https://calendar.google.com/calendar/u/0/r', 'google_calendar'],
    ['https://mail.google.com/mail/u/0/', 'gmail'],
    ['https://www.yuque.com/org/doc', 'yuque'],
    ['https://alidocs.dingtalk.com/i/nodes/123', 'dingtalk'],
    ['https://acme.atlassian.net/wiki/spaces/ENG', 'confluence'],
    ['https://acme.atlassian.net/browse/ENG-42', 'jira'],
    ['https://github.com/FiftySea-Labs/tidehand', 'github'],
    ['https://gitlab.com/org/repo', 'gitlab'],
    ['https://linear.app/team/issue/ENG-1', 'linear'],
    ['https://www.figma.com/design/abc/UI', 'figma'],
    ['https://vercel.com/dashboard', 'vercel'],
    ['https://dash.cloudflare.com/workers', 'cloudflare'],
    ['https://huggingface.co/models', 'huggingface'],
    ['https://sentry.io/issues/1', 'sentry'],
    ['https://stackoverflow.com/questions/123', 'stackoverflow'],
    ['https://www.npmjs.com/package/solid-js', 'npm'],
    ['https://pypi.org/project/pytest/', 'pypi'],
    ['https://team.slack.com/archives/C123', 'slack'],
    ['https://discord.gg/abc', 'discord'],
    ['https://x.com/example/status/1', 'x'],
    ['https://youtu.be/dQw4w9WgXcQ', 'youtube'],
    ['https://www.bilibili.com/video/BV1xx411c7mD', 'bilibili'],
    ['https://mp.weixin.qq.com/s/abcdef', 'wechat_mp'],
    ['https://zhuanlan.zhihu.com/p/12345', 'zhihu'],
    ['https://www.xiaohongshu.com/explore/123', 'xiaohongshu'],
    ['https://www.reddit.com/r/programming', 'reddit'],
    ['https://arxiv.org/abs/2401.00001', 'arxiv'],
    ['https://en.wikipedia.org/wiki/TypeScript', 'wikipedia'],
  ];
  assert.ok(WEB_BRAND_KINDS.length >= 30);
  for (const [url, expected] of cases) {
    assert.equal(matchWebBrand(new URL(url)), expected, `expected ${url} -> ${expected}`);
  }
  assert.equal(matchWebBrand(new URL('https://example.org/unknown')), undefined);
});

test('classifyInlineLink covers all 8 GitHub link subtypes and enriches webBrand and fileVisualKind', () => {
  const notion = classifyInlineLink(
    'https://app.notion.com/p/42d6b3023c2381188dc0',
    'https://app.notion.com/p/42d6b3023c2381188dc0',
  );
  assert.equal(notion?.kind, 'web');
  assert.equal(notion?.style, 'chip');
  assert.equal(notion?.webBrand, 'notion');

  const discussion = classifyInlineLink(
    'https://github.com/org/repo/discussions/18',
    'https://github.com/org/repo/discussions/18',
  );
  assert.equal(discussion?.githubSubkind, 'discussion');
  assert.equal(discussion?.displayText, 'repo');
  assert.equal(discussion?.suffix, '#18');

  const commit = classifyInlineLink(
    'https://github.com/org/repo/commit/a1b2c3d4e5f6000',
    'https://github.com/org/repo/commit/a1b2c3d4e5f6000',
  );
  assert.equal(commit?.githubSubkind, 'commit');
  assert.equal(commit?.displayText, 'repo');
  assert.equal(commit?.suffix, '@a1b2c3d');

  const blob = classifyInlineLink(
    'https://github.com/org/repo/blob/main/src/index.ts#L10-L24',
    'https://github.com/org/repo/blob/main/src/index.ts#L10-L24',
  );
  assert.equal(blob?.githubSubkind, 'file');
  assert.equal(blob?.fileVisualKind, 'code');
  assert.equal(blob?.displayText, 'repo/index.ts');
  assert.equal(blob?.suffix, ':10-24');

  const tree = classifyInlineLink(
    'https://github.com/org/repo/tree/main/packages/composer-kit',
    'https://github.com/org/repo/tree/main/packages/composer-kit',
  );
  assert.equal(tree?.githubSubkind, 'folder');
  assert.equal(tree?.displayText, 'repo/composer-kit/');

  const release = classifyInlineLink(
    'https://github.com/org/repo/releases/tag/v1.2.3',
    'https://github.com/org/repo/releases/tag/v1.2.3',
  );
  assert.equal(release?.githubSubkind, 'release');
  assert.equal(release?.displayText, 'repo');
  assert.equal(release?.suffix, '@v1.2.3');

  const repoRoot = classifyInlineLink('https://github.com/org/repo', 'https://github.com/org/repo');
  assert.equal(repoRoot?.githubSubkind, 'repo');
  assert.equal(repoRoot?.displayText, 'org/repo');

  const sheetFile = classifyInlineLink('reports/q4.xlsx', 'q4.xlsx');
  assert.equal(sheetFile?.fileVisualKind, 'sheet');
});

test('attachment mention kind supports wire round-trip, ranking, and orphan pruning', () => {
  const token = formatMentionToken('attachment', 'att_123', 'report.pdf');
  assert.equal(token, '@[report.pdf](attachment:att_123)');
  const wire = `Compare ${token} with @[a.ts](file:src/a.ts)`;
  const parsed = parseMentionTokens(wire);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0]?.kind, 'attachment');
  assert.equal(parsed[0]?.id, 'att_123');
  assert.equal(renderMentionDisplayText(wire), 'Compare @report.pdf with @a.ts');

  const segments = splitMentionSegments(wire);
  assert.equal(segments.filter((s) => s.kind === 'mention').length, 2);

  // `attachment` is delivered via attachmentIds, so it is excluded from workspace contextRefs.
  const refs = collectUniqueContextRefs(wire);
  assert.deepEqual(refs, [{ kind: 'file', id: 'src/a.ts', label: 'a.ts' }]);

  // Inline insertion + pruning when an attachment is removed from the top strip.
  const inserted = insertTrackedMention(
    'Check @rep',
    [],
    { start: 6, end: 10 },
    {
      kind: 'attachment',
      id: 'att_123',
      label: 'report.pdf',
    },
  );
  assert.equal(inserted.text, 'Check @report.pdf ');
  const serialized = serializeDraftToWire(inserted.text, inserted.tracked);
  assert.equal(serialized.wireText, 'Check @[report.pdf](attachment:att_123)');

  const pruned = pruneTrackedAttachmentMentions(inserted.text, inserted.tracked, new Set());
  assert.equal(pruned.changed, true);
  assert.equal(pruned.text, 'Check ');
  assert.equal(pruned.tracked.length, 0);

  const candidates: MentionCandidate[] = [
    { kind: 'file', id: 'src/a.ts', label: 'a.ts' },
    { kind: 'attachment', id: 'att_123', label: 'report.pdf', mimeType: 'application/pdf', attachmentKind: 'file' },
  ];
  const ranked = rankMentionCandidates(candidates, '', { category: 'files' });
  assert.equal(ranked[0]?.item.kind, 'attachment');
});

test('hydrateWireToDraft restores editable chips for history recall and safely downgrades stale attachments', () => {
  const wire =
    'Compare @[a.ts](file:src/a.ts) with @[spec.pdf](attachment:att_old) and @[live.png](attachment:att_live) via @[Deploy](flow:fl_1)';

  // When att_old is no longer staged, it downgrades to plain `@spec.pdf` so orphan pruning preserves it.
  const hydrated = hydrateWireToDraft(wire, { validAttachmentIds: new Set(['att_live']) });
  assert.equal(hydrated.text, 'Compare @a.ts with @spec.pdf and @live.png via @Deploy');
  assert.equal(hydrated.tracked.length, 3);
  assert.deepEqual(
    hydrated.tracked.map((m) => [m.kind, m.id, hydrated.text.slice(m.start, m.end)]),
    [
      ['file', 'src/a.ts', '@a.ts'],
      ['attachment', 'att_live', '@live.png'],
      ['flow', 'fl_1', '@Deploy'],
    ],
  );

  // Pruning with current staged IDs does not strip the downgraded historical `@spec.pdf`.
  const afterPrune = pruneTrackedAttachmentMentions(hydrated.text, hydrated.tracked, new Set(['att_live']));
  assert.equal(afterPrune.changed, false);
  assert.equal(afterPrune.text, hydrated.text);

  // Round-trip re-serialization preserves all surviving structured tokens cleanly.
  const reserialized = serializeDraftToWire(hydrated.text, hydrated.tracked);
  assert.equal(
    reserialized.wireText,
    'Compare @[a.ts](file:src/a.ts) with @spec.pdf and @[live.png](attachment:att_live) via @[Deploy](flow:fl_1)',
  );
  assert.deepEqual(reserialized.contextRefs, [
    { kind: 'file', id: 'src/a.ts', label: 'a.ts' },
    { kind: 'flow', id: 'fl_1', label: 'Deploy' },
  ]);
});
