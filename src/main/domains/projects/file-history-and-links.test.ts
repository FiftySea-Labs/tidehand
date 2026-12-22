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
  migrateProjectFileHistoryPath,
  projectFileHistoryRootDir,
} from './file-history';
import { moveProjectEntry } from './file-ops';
import { renameProjectEntry, resolveSafeProjectPath, writeProjectFile } from './files';
import { rewriteProjectLinksAfterMove } from './link-rewriter';
import { readProjectManifest, writeProjectManifest } from './manifest';
import { patchProjectFileFrontmatter } from './search-media-handlers';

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
      let hist = listProjectFileHistory({ dataRoot, project, relPath: rel, resolveSafePath: resolveSafeProjectPath });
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
      hist = listProjectFileHistory({ dataRoot, project, relPath: rel, resolveSafePath: resolveSafeProjectPath });
      assert.equal(hist.entries.length, 2);

      // Diff snapshot against current file content.
      const diffRes = diffProjectFileHistorySnapshot({
        dataRoot,
        project,
        relPath: rel,
        snapshotId: hist.entries[1]!.id,
        resolveSafePath: resolveSafeProjectPath,
      });
      assert.equal(diffRes.diff.path, rel);
      assert.ok(diffRes.diff.hunks.length > 0);
      assert.match(diffRes.diff.unifiedDiff, /Version A/);
      assert.match(diffRes.diff.unifiedDiff, /Version D/);
      assert.equal('snapshotContent' in diffRes, false);
      assert.equal('currentContent' in diffRes, false);

      // Excluded subdirs anti-oracle: list returns empty array identical to missing file, diff throws FILE_NOT_FOUND.
      const excludedHist = listProjectFileHistory({
        dataRoot,
        project,
        relPath: rel,
        resolveSafePath: resolveSafeProjectPath,
        excludedSubdirs: ['04-Chapters'],
      });
      assert.deepEqual(excludedHist.entries, []);
      assert.throws(() =>
        diffProjectFileHistorySnapshot({
          dataRoot,
          project,
          relPath: rel,
          snapshotId: hist.entries[1]!.id,
          resolveSafePath: resolveSafeProjectPath,
          excludedSubdirs: ['04-Chapters'],
        }),
      );

      // Zero files created in project folder for history.
      assert.equal(existsSync(join(rootPath, '.tidehand', 'file-history')), false);

      // writeProjectFile & patchProjectFileFrontmatter capture snapshots automatically.
      writeProjectFile(project, {
        relPath: rel,
        content: '---\ntitle: Ch1\n---\n\nVersion E with large rewrite.\n'.repeat(1),
        dataRoot,
        isOwner: true,
        forceNewSnapshot: true,
      });
      assert.equal(
        listProjectFileHistory({ dataRoot, project, relPath: rel, resolveSafePath: resolveSafeProjectPath }).entries
          .length,
        3,
      );
      patchProjectFileFrontmatter(project, {
        relPath: rel,
        patch: { status: 'draft' },
        dataRoot,
        isOwner: true,
      });
      assert.ok(
        listProjectFileHistory({ dataRoot, project, relPath: rel, resolveSafePath: resolveSafeProjectPath }).entries
          .length >= 3,
      );

      // Path safety: .tidehand is blocked, while legitimate filename with '..' inside segment is allowed.
      assert.throws(() =>
        listProjectFileHistory({
          dataRoot,
          project,
          relPath: '.tidehand/project.json',
          resolveSafePath: resolveSafeProjectPath,
        }),
      );
      const dottedName = listProjectFileHistory({
        dataRoot,
        project,
        relPath: '04-Chapters/draft..v2.md',
        resolveSafePath: resolveSafeProjectPath,
      });
      assert.deepEqual(dottedName.entries, []);

      // Remote diff strictly stays under 500 KiB even on large diffs.
      const bigRel = '04-Chapters/big.md';
      const bigA = Array.from({ length: 1800 }, (_, i) => `Old line ${i}: ${'alpha-beta-gamma-'.repeat(12)}`).join(
        '\n',
      );
      const bigB = Array.from({ length: 1800 }, (_, i) => `New line ${i}: ${'delta-epsilon-zeta-'.repeat(12)}`).join(
        '\n',
      );
      writeFileSync(join(rootPath, bigRel), bigB);
      const bigSnap = captureProjectFileSnapshot({
        dataRoot,
        project,
        relPath: bigRel,
        beforeContent: bigA,
        afterContent: bigB,
        source: 'desktop',
        nowMs: t0,
        forceNewSnapshot: true,
      });
      assert.ok(bigSnap);
      const remoteDiff = diffProjectFileHistorySnapshot({
        dataRoot,
        project,
        relPath: bigRel,
        snapshotId: bigSnap.id,
        resolveSafePath: resolveSafeProjectPath,
        isRemote: true,
      });
      assert.equal(remoteDiff.truncated, true);
      assert.ok(Buffer.byteLength(JSON.stringify(remoteDiff), 'utf8') < 500_000);

      // Current file >2 MiB throws FILE_TOO_LARGE instead of diffing against empty string.
      writeFileSync(join(rootPath, bigRel), 'x'.repeat(2 * 1024 * 1024 + 64));
      assert.throws(
        () =>
          diffProjectFileHistorySnapshot({
            dataRoot,
            project,
            relPath: bigRel,
            snapshotId: bigSnap.id,
            resolveSafePath: resolveSafeProjectPath,
          }),
        /FILE_TOO_LARGE/,
      );

      // History bucket migrates seamlessly on rename.
      migrateProjectFileHistoryPath({
        dataRoot,
        projectId: project.id,
        oldRelPath: rel,
        newRelPath: '04-Chapters/ch01-renamed.md',
      });
      assert.equal(
        listProjectFileHistory({
          dataRoot,
          project,
          relPath: '04-Chapters/ch01-renamed.md',
          resolveSafePath: resolveSafeProjectPath,
        }).entries.length >= 3,
        true,
      );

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
      const hist = listProjectFileHistory({
        dataRoot,
        project,
        relPath: '04-Chapters/ch01.md',
        resolveSafePath: resolveSafeProjectPath,
      });
      assert.equal(hist.entries.length, 1);
      assert.equal(hist.entries[0]!.source, 'link_rewrite');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('guards excludedSubdirs stem anti-oracle, rewrites outgoing links on move, and handles inline fences & parens', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'tidehand-link-cr-'));
    const dataRoot = join(tmp, 'data');
    const rootPath = join(tmp, 'project');
    mkdirSync(join(rootPath, 'Secret'), { recursive: true });
    mkdirSync(join(rootPath, 'Notes'), { recursive: true });
    mkdirSync(join(rootPath, 'Archive'), { recursive: true });
    mkdirSync(join(rootPath, 'Shared'), { recursive: true });
    try {
      const project = makeProject(rootPath);
      // Secret/Hero.md has the same stem as Notes/Hero.md, but is inside excludedSubdirs.
      writeFileSync(join(rootPath, 'Secret', 'Hero.md'), '# Hidden twin\n');
      writeFileSync(join(rootPath, 'Shared', 'ref (final).md'), '# Ref\n');
      writeFileSync(
        join(rootPath, 'Notes', 'Hero.md'),
        [
          'Outgoing link: [ref](../Shared/ref%20(final).md)',
          'Escaped tick: \\`[[Hero]]\\`',
          'Inline triple fence: ```code``` then [[Hero]]',
        ].join('\n'),
      );
      writeFileSync(join(rootPath, 'Notes', 'Index.md'), 'See [[Hero]] and [ref](../Shared/ref%20(final).md)\n');

      const moved = moveProjectEntry(project, {
        relPath: 'Notes/Hero.md',
        targetParentRelDir: 'Archive',
        isOwner: true,
        excludedSubdirs: ['Secret'],
      });
      assert.equal(moved.newRelPath, 'Archive/Hero.md');

      const res = rewriteProjectLinksAfterMove({
        project,
        oldRelPath: moved.oldRelPath,
        newRelPath: moved.newRelPath,
        dataRoot,
        excludedSubdirs: ['Secret'],
      });
      assert.equal(res.skippedAmbiguous, 0);

      // Moving Shared/ref (final).md rewrites parentheses URL cleanly in Archive/Hero.md & Notes/Index.md.
      const renamedRef = renameProjectEntry(project, {
        relPath: 'Shared/ref (final).md',
        newName: 'ref (v2).md',
        isOwner: true,
        excludedSubdirs: ['Secret'],
      });
      const res2 = rewriteProjectLinksAfterMove({
        project,
        oldRelPath: renamedRef.oldRelPath,
        newRelPath: renamedRef.newRelPath,
        dataRoot,
        excludedSubdirs: ['Secret'],
      });
      assert.equal(res2.filesUpdated, 2);

      // Moving Archive/Hero.md deeper rewrites its own outgoing relative link.
      mkdirSync(join(rootPath, 'Archive', 'Deep'), { recursive: true });
      const movedDeeper = moveProjectEntry(project, {
        relPath: 'Archive/Hero.md',
        targetParentRelDir: 'Archive/Deep',
        isOwner: true,
        excludedSubdirs: ['Secret'],
      });
      rewriteProjectLinksAfterMove({
        project,
        oldRelPath: movedDeeper.oldRelPath,
        newRelPath: movedDeeper.newRelPath,
        dataRoot,
        excludedSubdirs: ['Secret'],
      });
      const deepHero = readFileSync(join(rootPath, 'Archive', 'Deep', 'Hero.md'), 'utf8');
      assert.match(deepHero, /\.\.\/\.\.\/Shared\/ref \(v2\)\.md/);

      // Rename Archive/Deep/Hero.md -> Archive/Deep/Protagonist.md while Secret/Hero.md is excluded (must rewrite!).
      const renamedHero = renameProjectEntry(project, {
        relPath: 'Archive/Deep/Hero.md',
        newName: 'Protagonist.md',
        isOwner: true,
        excludedSubdirs: ['Secret'],
      });
      const res3 = rewriteProjectLinksAfterMove({
        project,
        oldRelPath: renamedHero.oldRelPath,
        newRelPath: renamedHero.newRelPath,
        dataRoot,
        excludedSubdirs: ['Secret'],
      });
      assert.equal(res3.skippedAmbiguous, 0);
      const deepProtag = readFileSync(join(rootPath, 'Archive', 'Deep', 'Protagonist.md'), 'utf8');
      assert.match(deepProtag, /\\`\[\[Protagonist\]\]\\`/);
      assert.match(deepProtag, /```code``` then \[\[Protagonist\]\]/);
      const indexDoc = readFileSync(join(rootPath, 'Notes', 'Index.md'), 'utf8');
      assert.match(indexDoc, /\[\[Protagonist\]\]/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
