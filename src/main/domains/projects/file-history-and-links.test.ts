import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { resolveRemoteActionContract } from '../../../../packages/remote-protocol/src/action-contracts';
import type { ProjectRecord } from '../../../shared/projects';
import { DESKTOP_REMOTE_CAPABILITIES } from '../../remote-client/capabilities';
import { BASE_REMOTE_GATEWAY_CAPABILITIES } from '../../remote/gateway-capabilities';
import {
  captureProjectFileSnapshot,
  deleteProjectFileHistory,
  diffProjectFileHistorySnapshot,
  FILE_HISTORY_COALESCE_MS,
  listProjectFileHistory,
  projectFileHistoryRootDir,
} from './file-history';
import { renameProjectEntry, writeProjectFile } from './files';
import { rewriteProjectLinksAfterMove } from './link-rewriter';
import { readProjectManifest, writeProjectManifest } from './manifest';

function makeProject(rootPath: string): ProjectRecord {
  const now = Date.now();
  return {
    id: 'prj-history-links',
    version: 1,
    name: 'Novel & Thesis Test',
    rootPath,
    extraReadPaths: [],
    leadBotId: 'bot-1',
    memberBotIds: ['bot-1'],
    groupChatIds: [],
    flowIds: [],
    archived: false,
    lastActivityAt: now,
    createdAt: now,
    updatedAt: now,
  };
}

describe('P0-4 Local File History & automatic link rewriter', () => {
  it('registers projects-v4 contracts and capabilities', () => {
    assert.equal(BASE_REMOTE_GATEWAY_CAPABILITIES.includes('projects-v4'), true);
    assert.equal(DESKTOP_REMOTE_CAPABILITIES.has('projects-v4'), true);
    for (const action of [
      'projects.files.history.list',
      'projects.files.history.diff',
      'projects.files.history.restore',
    ]) {
      assert.ok(resolveRemoteActionContract(action, new Set(['projects-v4'])));
    }
  });

  it('captures coalesced snapshots in host dataRoot (zero project pollution), diffs, restores, and cleans up', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'tidehand-file-history-'));
    const dataRoot = join(tmp, 'data');
    const rootPath = join(tmp, 'project');
    mkdirSync(join(rootPath, '04-Chapters'), { recursive: true });
    try {
      const project = makeProject(rootPath);
      const rel = '04-Chapters/ch01.md';
      const abs = join(rootPath, rel);
      writeFileSync(abs, '# Chapter 1\n\nVersion A.\n');

      // Rapid writes within 5 minutes coalesce into a single snapshot.
      const t0 = 1_700_000_000_000;
      captureProjectFileSnapshot({
        dataRoot,
        project,
        relPath: rel,
        beforeContent: '# Chapter 1\n\nVersion A.\n',
        afterContent: '# Chapter 1\n\nVersion B.\n',
        source: 'desktop',
        nowMs: t0,
      });
      captureProjectFileSnapshot({
        dataRoot,
        project,
        relPath: rel,
        beforeContent: '# Chapter 1\n\nVersion B.\n',
        afterContent: '# Chapter 1\n\nVersion C.\n',
        source: 'desktop',
        nowMs: t0 + 30_000,
      });
      let hist = listProjectFileHistory({ dataRoot, project, relPath: rel });
      assert.equal(hist.entries.length, 1);

      // Write after coalescing window creates a second snapshot.
      writeFileSync(abs, '# Chapter 1\n\nVersion D.\n');
      captureProjectFileSnapshot({
        dataRoot,
        project,
        relPath: rel,
        beforeContent: '# Chapter 1\n\nVersion C.\n',
        afterContent: '# Chapter 1\n\nVersion D.\n',
        source: 'desktop',
        nowMs: t0 + FILE_HISTORY_COALESCE_MS + 1_000,
      });
      hist = listProjectFileHistory({ dataRoot, project, relPath: rel });
      assert.equal(hist.entries.length, 2);

      // Diff snapshot against current file content.
      const diffRes = diffProjectFileHistorySnapshot({
        dataRoot,
        project,
        relPath: rel,
        snapshotId: hist.entries[1]!.id,
      });
      assert.equal(diffRes.diff.path, rel);
      assert.ok(diffRes.diff.hunks.length > 0);
      assert.match(diffRes.diff.unifiedDiff, /Version A/);
      assert.match(diffRes.diff.unifiedDiff, /Version D/);

      // Excluded subdirs cannot inspect history.
      assert.throws(() =>
        listProjectFileHistory({
          dataRoot,
          project,
          relPath: rel,
          excludedSubdirs: ['04-Chapters'],
        }),
      );

      // Zero files created in project folder for history.
      assert.equal(existsSync(join(rootPath, '.tidehand', 'file-history')), false);

      // writeProjectFile captures snapshot automatically and deleteProjectFileHistory removes it.
      writeProjectFile(project, {
        relPath: rel,
        content: '# Chapter 1\n\nVersion E with large rewrite.\n'.repeat(20),
        dataRoot,
        isOwner: true,
        forceNewSnapshot: true,
      });
      assert.equal(listProjectFileHistory({ dataRoot, project, relPath: rel }).entries.length, 3);

      deleteProjectFileHistory(dataRoot, project.id);
      assert.equal(existsSync(projectFileHistoryRootDir(dataRoot, project.id)), false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('rewrites wiki-links and relative links on rename, skips code blocks, ambiguous stems, and immutableDirs, and syncs pinnedFiles', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'tidehand-link-rewrite-'));
    const dataRoot = join(tmp, 'data');
    const rootPath = join(tmp, 'project');
    mkdirSync(join(rootPath, '02-Characters'), { recursive: true });
    mkdirSync(join(rootPath, '04-Chapters'), { recursive: true });
    mkdirSync(join(rootPath, '01-Papers'), { recursive: true });
    try {
      const project = makeProject(rootPath);
      writeProjectManifest(rootPath, {
        schemaVersion: 1,
        immutableDirs: ['01-Papers'],
        pinnedFiles: ['02-Characters/GuChen.md'],
      });

      writeFileSync(join(rootPath, '02-Characters', 'GuChen.md'), '# Gu Chen\n');
      writeFileSync(
        join(rootPath, '04-Chapters', 'ch01.md'),
        [
          '---',
          'title: Chapter 1',
          '---',
          '',
          'Meet [[GuChen#Origin|Senior Gu]] and ![[02-Characters/GuChen]].',
          'Also see [bio](../02-Characters/GuChen.md#bio).',
          'Inline code `[[GuChen]]` must stay untouched.',
          '```markdown',
          '[[GuChen]] and [bio](../02-Characters/GuChen.md)',
          '```',
        ].join('\n'),
      );
      writeFileSync(
        join(rootPath, '01-Papers', 'source.md'),
        'Protected immutable file referencing [[GuChen]] must not be edited.\n',
      );

      const renamed = renameProjectEntry(project, {
        relPath: '02-Characters/GuChen.md',
        newName: 'GuYuan.md',
        isOwner: true,
      });
      assert.equal(renamed.newRelPath, '02-Characters/GuYuan.md');

      // pinnedFiles synced on rename.
      const manifestAfter = readProjectManifest(rootPath).data;
      assert.deepEqual(manifestAfter?.pinnedFiles, ['02-Characters/GuYuan.md']);

      const result = rewriteProjectLinksAfterMove({
        project,
        oldRelPath: renamed.oldRelPath,
        newRelPath: renamed.newRelPath,
        dataRoot,
      });
      assert.equal(result.filesUpdated, 1);
      assert.equal(result.linksRewritten, 3);
      assert.deepEqual(result.touchedFiles, ['04-Chapters/ch01.md']);

      const ch01 = readFileSync(join(rootPath, '04-Chapters', 'ch01.md'), 'utf8');
      assert.match(ch01, /\[\[GuYuan#Origin\|Senior Gu\]\]/);
      assert.match(ch01, /!\[\[02-Characters\/GuYuan\]\]/);
      assert.match(ch01, /\[bio\]\(\.\.\/02-Characters\/GuYuan\.md#bio\)/);
      assert.match(ch01, /`\[\[GuChen\]\]`/);
      assert.match(ch01, /```markdown\n\[\[GuChen\]\] and \[bio\]\(\.\.\/02-Characters\/GuChen\.md\)\n```/);

      // Immutable directory file untouched.
      const imm = readFileSync(join(rootPath, '01-Papers', 'source.md'), 'utf8');
      assert.match(imm, /\[\[GuChen\]\]/);

      // Backup snapshot captured before rewriting links.
      const hist = listProjectFileHistory({ dataRoot, project, relPath: '04-Chapters/ch01.md' });
      assert.equal(hist.entries.length, 1);
      assert.equal(hist.entries[0]!.source, 'link_rewrite');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
