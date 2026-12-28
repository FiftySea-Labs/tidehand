import assert from 'node:assert/strict';
import test from 'node:test';
import { WORKSPACE_PREVIEW_CAPABILITY } from '@tidehand/remote-protocol';
import { MOBILE_REMOTE_CAPABILITIES } from '../../transport/connectHost';
import { classifyArtifactPreviewKind, isAudioMedia } from '../media/binaryUtils';
import { openProjectLocalLink } from '../projects/projectLocalLinkOpener';

test('MOBILE_REMOTE_CAPABILITIES advertises workspace-preview-v1 and binaryUtils classifies audio/office/epub', () => {
  assert.equal((MOBILE_REMOTE_CAPABILITIES as readonly string[]).includes(WORKSPACE_PREVIEW_CAPABILITY), true);
  assert.equal(isAudioMedia('briefing.mp3'), true);
  assert.equal(isAudioMedia('memo.m4a'), true);
  assert.equal(classifyArtifactPreviewKind('briefing.mp3'), 'audio');
  assert.equal(classifyArtifactPreviewKind('report.docx'), 'docx');
  assert.equal(classifyArtifactPreviewKind('deck.pptx'), 'pptx');
  assert.equal(classifyArtifactPreviewKind('metrics.xlsx'), 'sheet');
  assert.equal(classifyArtifactPreviewKind('book.epub'), 'epub');
});

test('openProjectLocalLink resolves subdirectory bare filenames via projects.files.resolve and surfaces ambiguity', async () => {
  const openedFiles: Array<{ relPath: string; lineStart?: number; lineEnd?: number }> = [];
  const opened = await openProjectLocalLink({
    rawPath: '2026-12-28.md:12-24',
    projectId: 'prj-1',
    sessionId: 'sess-1',
    isOnline: true,
    supportsV2: true,
    supportsWorkspacePreviewV1: true,
    resolveProjectFile: async () => ({
      found: true,
      relPath: '03-Reports/2026-12-28.md',
      entryKind: 'file',
      lineStart: 12,
      lineEnd: 24,
    }),
    readProjectFile: async (_pid, relPath) =>
      ({
        relPath,
        name: '2026-12-28.md',
        ext: '.md',
        size: 120,
        mtimeMs: 1000,
        sha256: 'abc',
        content: '# Daily Report',
        capability: { tier: 'editable', canWrite: true },
      }) as never,
    listProjectDir: async () => ({ relDir: '', entries: [] }) as never,
    listProjectConversations: async () => [],
    listProjectBacklinks: async () => [],
    onOpenedFile: ({ file, lineStart, lineEnd }) => {
      openedFiles.push({ relPath: file.relPath, lineStart, lineEnd });
    },
    onOpenedDir: () => {},
  });

  assert.equal(opened, true);
  assert.deepEqual(openedFiles, [{ relPath: '03-Reports/2026-12-28.md', lineStart: 12, lineEnd: 24 }]);

  let ambiguousCount = 0;
  const ambigOpened = await openProjectLocalLink({
    rawPath: 'notes.md',
    projectId: 'prj-1',
    isOnline: true,
    supportsV2: true,
    supportsWorkspacePreviewV1: true,
    resolveProjectFile: async () => ({
      found: false,
      ambiguous: true,
      candidates: [
        { displayPath: 'a/notes.md', relativePath: 'a/notes.md' },
        { displayPath: 'b/notes.md', relativePath: 'b/notes.md' },
      ],
    }),
    readProjectFile: async () => {
      throw new Error('should not read ambiguous');
    },
    listProjectDir: async () => ({ relDir: '', entries: [] }) as never,
    listProjectConversations: async () => [],
    listProjectBacklinks: async () => [],
    onOpenedFile: () => {},
    onOpenedDir: () => {},
    onAmbiguousCandidates: ({ candidates }) => {
      ambiguousCount = candidates.length;
    },
  });
  assert.equal(ambigOpened, true);
  assert.equal(ambiguousCount, 2);

  // Outside-project target returns false so caller can fall back to workspace modal preview
  const outside = await openProjectLocalLink({
    rawPath: '/tmp/outside.md',
    projectId: 'prj-1',
    isOnline: true,
    supportsV2: true,
    supportsWorkspacePreviewV1: true,
    resolveProjectFile: async () => ({ found: false }),
    readProjectFile: async () => {
      throw new Error('should not read outside');
    },
    listProjectDir: async () => ({ relDir: '', entries: [] }) as never,
    listProjectConversations: async () => [],
    listProjectBacklinks: async () => [],
    onOpenedFile: () => {},
    onOpenedDir: () => {},
  });
  assert.equal(outside, false);
});
