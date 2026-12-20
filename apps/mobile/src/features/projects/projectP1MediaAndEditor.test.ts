import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSandboxedArtifactHtml, isArtifactNavigationAllowed } from '../attention/attentionStore';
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
  previewRemoteProjectFile,
  runRemoteProjectAiInlineEdit,
  setCachedProjectThumb,
} from './projectMediaClient';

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

test('standalone HTML export and HTML artifact sandbox enforce zero-egress CSP against comment injection', () => {
  const exported = buildStandaloneProjectExportHtml('Q4 <Report>', 'Hello <script>alert(1)</script>');
  assert.ok(exported.includes("default-src 'none'"));
  assert.ok(exported.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.equal(exported.includes('<script>'), false);

  // P0-4 regression: HTML comment containing fake `<head>` must not trap the CSP meta tag inside a comment.
  const commentAttack = '<!-- <head> --><html><head><img src="https://evil.example/leak"></head><body>Hi</body></html>';
  const sandboxed = buildSandboxedArtifactHtml(commentAttack);
  const cspIdx = sandboxed.indexOf('Content-Security-Policy');
  const commentIdx = sandboxed.indexOf('<!-- <head> -->');
  assert.ok(cspIdx > 0, 'CSP meta must be present');
  assert.ok(commentIdx === -1 || cspIdx < commentIdx, 'CSP must precede any attacker HTML comment');
  assert.equal(isArtifactNavigationAllowed('https://evil.example/phish'), false);
  assert.equal(isArtifactNavigationAllowed('about:blank'), true);
});

test('projectMediaClient aligns with real backend DTOs for aiInlineEdit, XLSX sheet, and PPTX slides', async () => {
  const v2Caps = new Set(['projects-v1', 'projects-v2']);
  const fakeRpc = {
    invoke: async <T>(action: string): Promise<T> => {
      if (action === 'projects.files.aiInlineEdit') {
        return {
          requestId: 'req-1',
          relPath: 'notes.md',
          rewrittenText: 'Polished sentence.',
        } as unknown as T;
      }
      if (action === 'projects.files.preview') {
        return {
          relPath: 'deck.pptx',
          name: 'deck.pptx',
          ext: '.pptx',
          mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
          bytes: 4096,
          previewKind: 'pptx',
          pptx: {
            slides: [{ index: 1, title: 'Q4 Summary', lines: ['Revenue +20%', 'Margin 42%'] }],
          },
          sheet: {
            sheets: ['Summary', 'Detail'],
            activeSheet: 'Summary',
            rows: [
              ['Metric', 'Value'],
              ['ARR', '$10M'],
            ],
            totalRows: 2,
          },
        } as unknown as T;
      }
      throw new Error(`Unexpected action ${action}`);
    },
  };

  const edited = await runRemoteProjectAiInlineEdit(fakeRpc as never, v2Caps, {
    projectId: 'prj-1',
    relPath: 'notes.md',
    selectionText: 'Raw sentence.',
    instruction: 'Polish',
  });
  assert.equal(edited.rewrittenText, 'Polished sentence.');

  const preview = await previewRemoteProjectFile(fakeRpc as never, v2Caps, {
    projectId: 'prj-1',
    relPath: 'deck.pptx',
  });
  assert.deepEqual(preview.pptx?.slides[0]?.lines, ['Revenue +20%', 'Margin 42%']);
  assert.deepEqual(preview.sheet?.sheets, ['Summary', 'Detail']);
  assert.deepEqual(preview.sheet?.rows[0], ['Metric', 'Value']);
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
