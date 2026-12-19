import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { resolveRemoteActionContract } from '@tidehand/remote-protocol';
import { createGlobalSearch } from '../global-search';
import { createRemoteAclEnforcer, createRemoteAclStore } from '../../remote/acl';
import { openWorkspace } from '../../storage/sqlite';
import { createProjectsDomain } from './index';

function setupEnhancementHarness() {
  const dataDir = mkdtempSync(join(tmpdir(), 'tidehand-proj-enh-data-'));
  const projDir = mkdtempSync(join(tmpdir(), 'tidehand-proj-enh-root-'));
  const extDir = mkdtempSync(join(tmpdir(), 'tidehand-proj-enh-ext-'));
  const store = openWorkspace(dataDir);
  const aclStore = createRemoteAclStore(store);

  store.put('bots', { id: 'bot-lead', name: 'Lead Analyst', archived: false, version: 1 });
  store.put('bots', { id: 'bot-alt', name: 'Macro Researcher', archived: false, version: 1 });

  const projects = createProjectsDomain(store, { dataRoot: dataDir, aclStore });
  const created = projects.handlers['projects.create']({
    name: 'AI Investing',
    rootPath: projDir,
    leadBotId: 'bot-lead',
    templateId: 'investing-v1',
  }) as { project: { id: string; version: number; rootPath: string } };

  return {
    dataDir,
    projDir,
    extDir,
    store,
    aclStore,
    projects,
    project: created.project,
    cleanup: () => {
      projects.closeWatchers();
      store.close();
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(projDir, { recursive: true, force: true });
      rmSync(extDir, { recursive: true, force: true });
    },
  };
}

test('YAML frontmatter AST updates preserve comments, multiline arrays, and body bytes under optimistic lock', () => {
  const h = setupEnhancementHarness();
  try {
    const thesisPath = join(h.projDir, '02-Targets', 'NVDA.md');
    const original = [
      '---',
      '# Core semiconductor thesis',
      'title: NVIDIA Thesis',
      'status: tracking',
      'tags:',
      '  - AI',
      '  - GPU',
      'rating: high',
      '---',
      '',
      '# NVIDIA Thesis',
      '',
      'See [[TSM]] and [Journal](../05-Journal/trades.csv).',
      '',
    ].join('\n');
    writeFileSync(thesisPath, original, 'utf8');

    const read1 = h.projects.handlers['projects.files.read']({
      projectId: h.project.id,
      relPath: '02-Targets/NVDA.md',
    }) as { sha256: string; frontmatter?: Record<string, unknown> };

    assert.deepEqual(read1.frontmatter?.tags, ['AI', 'GPU']);
    assert.equal(read1.frontmatter?.status, 'tracking');

    const updated = h.projects.handlers['projects.files.updateFrontmatter']({
      projectId: h.project.id,
      relPath: '02-Targets/NVDA.md',
      expectedSha256: read1.sha256,
      patch: { status: 'holding', tags: ['AI', 'GPU', 'DataCenter'], rating: null },
    }) as { sha256: string; content: string; frontmatter?: Record<string, unknown> };

    assert.equal(updated.frontmatter?.status, 'holding');
    assert.deepEqual(updated.frontmatter?.tags, ['AI', 'GPU', 'DataCenter']);
    assert.equal(updated.frontmatter?.rating, undefined);
    assert.ok(updated.content.includes('# Core semiconductor thesis'), 'YAML comment must be preserved');
    assert.ok(
      updated.content.includes('See [[TSM]] and [Journal](../05-Journal/trades.csv).'),
      'Markdown body must remain untouched',
    );

    // Stale sha256 must fail with FILE_CONFLICT
    assert.throws(
      () =>
        h.projects.handlers['projects.files.updateFrontmatter']({
          projectId: h.project.id,
          relPath: '02-Targets/NVDA.md',
          expectedSha256: read1.sha256,
          patch: { status: 'closed' },
        }),
      /FILE_CONFLICT/,
    );
  } finally {
    h.cleanup();
  }
});

test('Full-project search, backlinks, properties summary, and global Cmd+K search enforce Project ACL', () => {
  const h = setupEnhancementHarness();
  try {
    writeFileSync(
      join(h.projDir, '02-Targets', 'NVDA.md'),
      [
        '---',
        'title: 英伟达核心逻辑',
        'status: holding',
        'tags:',
        '  - 算力',
        '  - AI',
        '---',
        '',
        '# 英伟达核心逻辑',
        'Blackwell 架构出货量超预期，参考 [[TSM]] 晶圆产能。',
        '',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(h.projDir, '02-Targets', 'TSM.md'),
      '---\ntitle: 台积电代工\nstatus: tracking\ntags: [算力, 晶圆]\n---\n\n# 台积电代工\nCoWoS 封装产能扩张。\n',
      'utf8',
    );

    // 1. Body + property query
    const res1 = h.projects.handlers['projects.search']({
      projectId: h.project.id,
      query: 'Blackwell status:holding tag:算力',
    }) as { files: Array<{ relPath: string; lineNumber?: number }> };
    assert.equal(res1.files.length, 1);
    assert.equal(res1.files[0]?.relPath, '02-Targets/NVDA.md');
    assert.ok((res1.files[0]?.lineNumber ?? 0) >= 1);

    // 2. Pinyin matching on Chinese title
    const resPinyin = h.projects.handlers['projects.search']({
      projectId: h.project.id,
      query: 'yingweida',
    }) as { files: Array<{ relPath: string }> };
    assert.ok(resPinyin.files.some((f) => f.relPath === '02-Targets/NVDA.md'));

    // 3. Backlinks resolution for [[TSM]]
    const bl = h.projects.handlers['projects.files.backlinks']({
      projectId: h.project.id,
      relPath: '02-Targets/TSM.md',
    }) as { backlinks: Array<{ relPath: string }> };
    assert.equal(bl.backlinks.length, 1);
    assert.equal(bl.backlinks[0]?.relPath, '02-Targets/NVDA.md');

    // 4. Properties summary
    const props = h.projects.handlers['projects.files.propertiesSummary']({
      projectId: h.project.id,
    }) as { properties: Array<{ key: string }>; tags: Array<{ tag: string; count: number }> };
    assert.ok(props.properties.some((p) => p.key === 'status'));
    assert.equal(props.tags.find((t) => t.tag === '算力')?.count, 2);

    // 5. Global Cmd+K search finds project_file via FTS5 and enforces ACL for non-owners
    const globalSearch = createGlobalSearch(h.store, h.aclStore);
    const ownerHits = globalSearch.handlers['search.global']({ query: 'Blackwell' }) as {
      items: Array<{ kind: string; projectId?: string; relPath?: string }>;
    };
    assert.ok(
      ownerHits.items.some(
        (item) =>
          item.kind === 'project_file' && item.projectId === h.project.id && item.relPath === '02-Targets/NVDA.md',
      ),
    );

    const guestPrincipal = h.aclStore.savePrincipal({ displayName: 'Guest', preset: 'custom' });
    const guestHits = globalSearch.handlers['search.global']({
      query: 'Blackwell',
      principalId: guestPrincipal.id,
    }) as { items: Array<{ kind: string }> };
    assert.equal(
      guestHits.items.some((item) => item.kind === 'project_file' || item.kind === 'project'),
      false,
    );

    // Grant view_only and verify guest can now find project_file without leaking host path
    h.aclStore.savePrincipal({
      id: guestPrincipal.id,
      displayName: 'Guest',
      preset: 'custom',
      projects: { grants: { [h.project.id]: 'view_only' } },
    });
    const grantedHits = globalSearch.handlers['search.global']({
      query: 'Blackwell',
      principalId: guestPrincipal.id,
    }) as { items: Array<{ kind: string; path: string; snippet: string }> };
    const hit = grantedHits.items.find((item) => item.kind === 'project_file');
    assert.ok(hit);
    assert.equal(hit.path.includes(h.projDir), false);
    assert.equal(hit.snippet.includes(h.projDir), false);
  } finally {
    h.cleanup();
  }
});

test('File move, asset saving, local import, preview, watcher, and projects-v2 ACL contracts work safely', () => {
  const h = setupEnhancementHarness();
  try {
    // 1. Move file & verify pinnedFiles stay synced
    const created = h.projects.handlers['projects.files.createEntry']({
      projectId: h.project.id,
      parentRelDir: '00-Inbox',
      name: 'idea.md',
      kind: 'md',
    }) as { relPath: string };
    assert.equal(created.relPath, '00-Inbox/idea.md');

    h.projects.handlers['projects.files.togglePin']({
      projectId: h.project.id,
      relPath: '00-Inbox/idea.md',
    });

    const moved = h.projects.handlers['projects.files.move']({
      projectId: h.project.id,
      relPath: '00-Inbox/idea.md',
      targetParentRelDir: '02-Targets',
    }) as { oldRelPath: string; newRelPath: string };
    assert.equal(moved.newRelPath, '02-Targets/idea.md');
    assert.ok(existsSync(join(h.projDir, '02-Targets', 'idea.md')));

    const listed = h.projects.handlers['projects.files.listDir']({
      projectId: h.project.id,
    }) as { pinnedEntries: Array<{ relPath: string }> };
    assert.ok(listed.pinnedEntries.some((p) => p.relPath === '02-Targets/idea.md'));

    // 2. Non-owner collaborator cannot move into immutableDirs
    const collab = h.aclStore.savePrincipal({
      displayName: 'Collab',
      preset: 'family',
      projects: { grants: { [h.project.id]: 'collaborate' } },
    });
    assert.throws(
      () =>
        h.projects.handlers['projects.files.move']({
          projectId: h.project.id,
          relPath: '02-Targets/idea.md',
          targetParentRelDir: '04-Research',
          origin: { principalId: collab.id, source: 'remote' },
        }),
      /IMMUTABLE_SOURCE_DIR/,
    );

    // 3. Save pasted image asset (avoids immutableDirs cleanly)
    const pngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');
    const savedAsset = h.projects.handlers['projects.files.saveAsset']({
      projectId: h.project.id,
      currentRelPath: '02-Targets/idea.md',
      fileName: 'chart.png',
      dataBase64: pngBase64,
    }) as { relPath: string; markdownRelPath: string };
    assert.ok(savedAsset.relPath.startsWith('assets/'));
    assert.ok(savedAsset.markdownRelPath.startsWith('../assets/'));
    assert.ok(existsSync(join(h.projDir, savedAsset.relPath)));

    // 4. Local import copies external file safely and rejects remote calls
    const extNote = join(h.extDir, 'report.html');
    writeFileSync(extNote, '<html><body><h1>Q4</h1></body></html>', 'utf8');
    const imp = h.projects.handlers['projects.files.importLocal']({
      projectId: h.project.id,
      sourcePaths: [extNote],
      targetParentRelDir: '01-Briefings',
    }) as { imported: Array<{ relPath: string }> };
    assert.equal(imp.imported.length, 1);
    assert.equal(imp.imported[0]?.relPath, '01-Briefings/report.html');
    assert.equal(
      readFileSync(join(h.projDir, '01-Briefings', 'report.html'), 'utf8'),
      '<html><body><h1>Q4</h1></body></html>',
    );

    const prev = h.projects.handlers['projects.files.preview']({
      projectId: h.project.id,
      relPath: '01-Briefings/report.html',
    }) as { previewKind: string; text?: string };
    assert.equal(prev.previewKind, 'html');
    assert.ok(prev.text?.includes('<h1>Q4</h1>'));

    // 5. Watch lifecycle
    const started = h.projects.handlers['projects.watchStart']({ projectId: h.project.id }) as {
      watchId: string;
      active: boolean;
    };
    assert.equal(started.active, true);
    const stopped = h.projects.handlers['projects.watchStop']({ watchId: started.watchId }) as { stopped: boolean };
    assert.equal(stopped.stopped, true);

    // 6. projects-v2 contracts & ACL enforcement
    assert.equal(resolveRemoteActionContract('projects.search', new Set(['projects-v2']))?.kind, 'read');
    assert.equal(
      resolveRemoteActionContract('projects.files.updateFrontmatter', new Set(['projects-v2']))?.kind,
      'write',
    );
    assert.equal(resolveRemoteActionContract('projects.files.importLocal', new Set(['projects-v2'])), undefined);

    const enforcer = createRemoteAclEnforcer({ store: h.store, aclStore: h.aclStore });
    const viewer = h.aclStore.savePrincipal({
      displayName: 'Viewer',
      preset: 'custom',
      projects: { grants: { [h.project.id]: 'view_only' } },
    });
    assert.equal(enforcer.authorizeRpc(viewer, 'projects.search', { projectId: h.project.id }).allowed, true);
    assert.equal(
      enforcer.authorizeRpc(viewer, 'projects.files.updateFrontmatter', { projectId: h.project.id }).allowed,
      false,
    );
    assert.equal(
      enforcer.authorizeRpc(collab, 'projects.files.updateFrontmatter', { projectId: h.project.id }).allowed,
      true,
    );
    assert.equal(enforcer.authorizeRpc(collab, 'projects.index.rebuild', { projectId: h.project.id }).allowed, false);
  } finally {
    h.cleanup();
  }
});
