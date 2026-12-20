import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { detectOpenWikiQuery, findMatchesInMarkdown } from './projectMarkdownHelpers';
import {
  buildStandaloneProjectExportHtml,
  clearProjectThumbMemoryCache,
  codeLanguageFromExt,
  extractAudioTimestampChips,
  formatProjectFileBytes,
  getCachedProjectThumb,
  isProjectAudioExt,
  isProjectCodeExt,
  isProjectImageExt,
  isProjectOfficeOrHtmlExt,
  isProjectVideoExt,
  MAX_MOBILE_MEDIA_STREAM_BYTES,
  setCachedProjectThumb,
} from './projectMediaClient';

const MOBILE_ROOT = join(process.cwd(), 'apps/mobile');

test('projectMediaClient classifies extensions, formats bytes, and extracts audio [mm:ss] timestamps', () => {
  assert.equal(isProjectAudioExt('.m4a'), true);
  assert.equal(isProjectAudioExt('.mp3'), true);
  assert.equal(isProjectAudioExt('.pdf'), false);
  assert.equal(isProjectVideoExt('.mp4'), true);
  assert.equal(isProjectImageExt('.webp'), true);
  assert.equal(isProjectOfficeOrHtmlExt('.xlsx'), true);
  assert.equal(isProjectOfficeOrHtmlExt('.docx'), true);
  assert.equal(isProjectOfficeOrHtmlExt('.pptx'), true);
  assert.equal(isProjectOfficeOrHtmlExt('.html'), true);
  assert.equal(isProjectCodeExt('.tsx'), true);
  assert.equal(codeLanguageFromExt('.py'), 'python');
  assert.equal(formatProjectFileBytes(2048), '2.0 KB');
  assert.equal(MAX_MOBILE_MEDIA_STREAM_BYTES, 30 * 1024 * 1024);

  const chips = extractAudioTimestampChips('Intro [00:05] then [02:30] repeat [00:05] and long [1:05:10].');
  assert.deepEqual(chips, [
    { label: '00:05', seconds: 5 },
    { label: '02:30', seconds: 150 },
    { label: '1:05:10', seconds: 3910 },
  ]);
});

test('thumbnail memory cache isolates hosts/fences and clears strictly per host', () => {
  clearProjectThumbMemoryCache();
  setCachedProjectThumb('host-a:owner:v1', 'prj-1', 'img/a.png', 'data:image/jpeg;base64,AAA');
  setCachedProjectThumb('host-b:owner:v1', 'prj-1', 'img/a.png', 'data:image/jpeg;base64,BBB');
  assert.equal(getCachedProjectThumb('host-a:owner:v1', 'prj-1', 'img/a.png'), 'data:image/jpeg;base64,AAA');
  assert.equal(getCachedProjectThumb('host-a:owner:v2', 'prj-1', 'img/a.png'), undefined);

  clearProjectThumbMemoryCache('host-a');
  assert.equal(getCachedProjectThumb('host-a:owner:v1', 'prj-1', 'img/a.png'), undefined);
  assert.equal(getCachedProjectThumb('host-b:owner:v1', 'prj-1', 'img/a.png'), 'data:image/jpeg;base64,BBB');
  clearProjectThumbMemoryCache();
});

test('standalone HTML export enforces zero-egress CSP and escapes HTML entities', () => {
  const html = buildStandaloneProjectExportHtml('Q4 <Report>', 'Hello <script>alert(1)</script>');
  assert.ok(html.includes("default-src 'none'"));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.equal(html.includes('<script>'), false);
});

test('detectOpenWikiQuery and findMatchesInMarkdown handle edge cases accurately', () => {
  assert.deepEqual(detectOpenWikiQuery('See [[nvda', 10), { start: 4, query: 'nvda' });
  assert.equal(detectOpenWikiQuery('See [[nvda]] done', 17), null);
  assert.equal(detectOpenWikiQuery('See [[a\nb', 9), null);

  const matches = findMatchesInMarkdown('# Alpha\nBeta line\nalpha second', 'ALPHA');
  assert.equal(matches.length, 2);
  assert.equal(matches[0]?.lineNumber, 1);
  assert.equal(matches[1]?.lineNumber, 3);
});

test('P1 ACL fence cleanup and zero-new-native-dep invariants hold', () => {
  const citations = readFileSync(join(MOBILE_ROOT, 'src/features/projects/useProjectPdfCitations.ts'), 'utf8');
  assert.ok(citations.includes('clearProjectMediaDiskCache(hostId)'));

  const lifecycle = readFileSync(join(MOBILE_ROOT, 'src/context/remote-app/useHostLifecycleActions.ts'), 'utf8');
  assert.ok(lifecycle.includes('clearProjectMediaDiskCache()'));

  const pkg = JSON.parse(readFileSync(join(MOBILE_ROOT, 'package.json'), 'utf8')) as {
    dependencies: Record<string, string>;
  };
  assert.equal(pkg.dependencies['expo-av'], undefined, 'Must reuse expo-video without adding expo-av');
  assert.equal(pkg.dependencies['expo-audio'], undefined, 'Must reuse expo-video without adding expo-audio');
});
