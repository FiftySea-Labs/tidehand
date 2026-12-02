import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import {
  REMOTE_CAPABILITY_ACTIONS,
  REMOTE_DENIED_DESKTOP_ACTIONS,
} from '../../../packages/remote-protocol/src/allowlist';
import { createRemoteAclStore } from '../remote/acl';
import { createArtifacts } from '../storage/artifacts';
import { openWorkspace } from '../storage/sqlite';
import { createAttachments } from './attachments';
import { ensureDefaultBotWorkspace } from './bot-workspace';
import { collectFallbackFlowRunOutputs } from './flow-run-sandbox';
import { createLibrary } from './library';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeMinimalDocx(paragraphs: string[]): Buffer {
  const body = paragraphs.map((p) => `<w:p><w:r><w:t xml:space="preserve">${p}</w:t></w:r></w:p>`).join('');
  return Buffer.from(
    zipSync({
      'word/document.xml': strToU8(
        `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`,
      ),
    }),
  );
}

function makeMinimalPptx(title: string, bullet: string): Buffer {
  return Buffer.from(
    zipSync({
      'ppt/slides/slide1.xml': strToU8(
        `<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${title}</a:t></a:r></a:p><a:p><a:r><a:t>${bullet}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
      ),
    }),
  );
}

test('Library aggregates L1 attachments/artifacts and L2 isolated BOT docs while excluding external workspaces', () => {
  const root = makeTempDir('tidehand-library-');
  const externalRepo = makeTempDir('tidehand-ext-repo-');
  const store = openWorkspace(root);
  try {
    const aclStore = createRemoteAclStore(store);
    const artifacts = createArtifacts(root, store);
    const attachments = createAttachments(store, root);
    const library = createLibrary({ store, attachments, artifacts, dataRoot: root, aclStore });

    // Seed two BOTs: bot-iso uses default isolated workspace; bot-ext binds an external code repo.
    const isoDir = ensureDefaultBotWorkspace(root, 'bot-iso').path;
    store.put('bots', { id: 'bot-iso', name: 'Research BOT', version: 1, workspacePath: isoDir });
    store.put('bots', { id: 'bot-ext', name: 'Coding BOT', version: 1, workspacePath: externalRepo });
    store.put('flows', { id: 'flow-weekly', name: 'Weekly Report Flow', version: 1 });
    store.put('bot_sessions', { id: 'sess-1', botId: 'bot-iso', title: 'Q4 Research', updatedAt: Date.now() });
    store.put('runs', {
      id: 'run-flow-1',
      status: 'succeeded',
      createdAt: Date.now() - 1000,
      endedAt: Date.now(),
      text: 'Weekly report complete',
      request: {
        executor: { kind: 'flow', id: 'flow-weekly' },
        trigger: 'flow_manual',
        target: {},
      },
    });

    // External repo contains thousands-style code & markdown files — MUST NOT enter default Library.
    writeFileSync(join(externalRepo, 'README.md'), '# External Codebase\n');
    writeFileSync(join(externalRepo, 'index.ts'), 'export const x = 1;\n');

    // Isolated BOT workspace contains allowlisted docs, ignored code/tmp/secret files, and a duplicate of L1.
    writeFileSync(join(isoDir, 'notes.md'), '# Research Notes\nKey insights here.\n');
    writeFileSync(join(isoDir, 'script.ts'), 'console.log("ignore code");\n');
    writeFileSync(join(isoDir, '.env'), 'SECRET_KEY=top-secret\n');
    mkdirSync(join(isoDir, 'node_modules'), { recursive: true });
    writeFileSync(join(isoDir, 'node_modules', 'pkg.md'), '# Ignored dependency doc\n');
    const dupBytes = Buffer.from('colA,colB\n1,2\n3,4\n', 'utf8');
    writeFileSync(join(isoDir, 'duplicate.csv'), dupBytes);

    // L1: BOT upload (same SHA-256 as duplicate.csv to verify L2 dedup), Flow deliverable, and Run artifact.
    const upload = attachments.stageBytes({ kind: 'bot', id: 'bot-iso' }, 'duplicate.csv', dupBytes, 'text/csv', {
      sessionId: 'sess-1',
      messageId: 'msg-1',
      origin: 'upload',
    });
    const flowDocx = attachments.stageBytes(
      { kind: 'flow', id: 'flow-weekly' },
      'weekly-brief.docx',
      makeMinimalDocx(['Executive Summary', 'Revenue grew 19%.']),
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      { runId: 'run-flow-1', origin: 'deliverable', caption: 'Auto-generated weekly brief' },
    );
    const runArt = artifacts.publish('run-flow-1', 'result.txt', Buffer.from('Weekly summary text', 'utf8'));

    const res = library.handlers['library.list']({}) as {
      items: Array<{ id: string; name: string; origin: string; category: string; provenance: { sourceId: string } }>;
      facets: { total: number; byCategory: Record<string, number> };
    };

    const names = res.items.map((i) => i.name);
    assert.ok(names.includes('duplicate.csv'), 'L1 upload should be included');
    assert.ok(names.includes('weekly-brief.docx'), 'L1 flow deliverable should be included');
    assert.ok(names.includes('result.txt'), 'L1 run artifact should be included');
    assert.ok(names.includes('notes.md'), 'L2 isolated workspace allowlisted doc should be included');

    // Noise & security exclusions:
    assert.equal(names.filter((n) => n === 'duplicate.csv').length, 1, 'L2 duplicate SHA-256 must be deduplicated');
    assert.ok(!names.includes('README.md'), 'External bound workspace files must never enter default library');
    assert.ok(!names.includes('index.ts'), 'External repo source must never enter library');
    assert.ok(!names.includes('script.ts'), 'Non-allowlisted source files in isolated workspace must be excluded');
    assert.ok(!names.includes('.env'), 'Sensitive credential files must be excluded');
    assert.ok(!names.includes('pkg.md'), 'Ignored directories (node_modules) must be excluded');

    // Verify SQLite Migration 10 materialized table was populated for L1 entries.
    const dbCount = store.db!.prepare('SELECT COUNT(*) AS c FROM library_items').get() as { c: number };
    assert.equal(dbCount.c, 3);

    // Verify zero-dependency previews: CSV sheet, DOCX paragraphs, and Markdown.
    const sheetPreview = library.handlers['library.preview']({ itemId: `att:${upload.id}` }) as {
      previewKind: string;
      sheet?: { rows: string[][] };
    };
    assert.equal(sheetPreview.previewKind, 'sheet');
    assert.deepEqual(sheetPreview.sheet?.rows[0], ['colA', 'colB']);

    const docxPreview = library.handlers['library.preview']({ itemId: `att:${flowDocx.id}` }) as {
      previewKind: string;
      docx?: { paragraphs: string[] };
    };
    assert.equal(docxPreview.previewKind, 'docx');
    assert.deepEqual(docxPreview.docx?.paragraphs, ['Executive Summary', 'Revenue grew 19%.']);

    const notesItem = res.items.find((i) => i.name === 'notes.md')!;
    const mdPreview = library.handlers['library.preview']({ itemId: notesItem.id }) as {
      previewKind: string;
      text?: string;
    };
    assert.equal(mdPreview.previewKind, 'markdown');
    assert.ok(mdPreview.text?.includes('Key insights here.'));

    // Verify PPTX preview as well.
    const pptxAtt = attachments.stageBytes(
      { kind: 'bot', id: 'bot-iso' },
      'roadmap.pptx',
      makeMinimalPptx('Q1 Priorities', 'Ship Workspace Library'),
      undefined,
      { sessionId: 'sess-1', origin: 'deliverable' },
    );
    const pptxPreview = library.handlers['library.preview']({ itemId: `att:${pptxAtt.id}` }) as {
      previewKind: string;
      pptx?: { slides: Array<{ title: string; lines: string[] }> };
    };
    assert.equal(pptxPreview.previewKind, 'pptx');
    assert.equal(pptxPreview.pptx?.slides[0]?.title, 'Q1 Priorities');

    // Verify artifact preview + pagination.
    const artPreview = library.handlers['library.preview']({ itemId: `art:${runArt.id}` }) as {
      previewKind: string;
      text?: string;
    };
    assert.equal(artPreview.previewKind, 'text');
    assert.equal(artPreview.text, 'Weekly summary text');

    const page1 = library.handlers['library.list']({ limit: 2 }) as {
      items: unknown[];
      nextCursor?: string;
    };
    assert.equal(page1.items.length, 2);
    assert.ok(page1.nextCursor);

    // Verify safe cross-bot reuse (`library.stageToTarget`).
    const staged = library.handlers['library.stageToTarget']({
      itemId: `att:${flowDocx.id}`,
      targetKind: 'bot',
      targetId: 'bot-ext',
    }) as { targetId: string; attachment: { id: string; name: string; botId: string } };
    assert.equal(staged.targetId, 'bot-ext');
    assert.equal(staged.attachment.botId, 'bot-ext');
    assert.equal(staged.attachment.name, 'weekly-brief.docx');
    assert.notEqual(staged.attachment.id, flowDocx.id);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(externalRepo, { recursive: true, force: true });
  }
});

test('Library enforces strict M18 Default-Deny ACL across list, preview, and stageToTarget', () => {
  const root = makeTempDir('tidehand-library-acl-');
  const store = openWorkspace(root);
  try {
    const aclStore = createRemoteAclStore(store);
    const attachments = createAttachments(store, root);
    const library = createLibrary({ store, attachments, dataRoot: root, aclStore });

    const isoDir = ensureDefaultBotWorkspace(root, 'bot-a').path;
    writeFileSync(join(isoDir, 'owner-doc.md'), '# Confidential');

    store.put('bots', { id: 'bot-a', name: 'Shared BOT', version: 1, workspacePath: isoDir });
    store.put('bots', { id: 'bot-secret', name: 'Owner Only BOT', version: 1 });
    store.put('bot_sessions', {
      id: 'sess-owner',
      botId: 'bot-a',
      title: 'Owner Private Session',
      ownerPrincipalId: 'owner',
      visibility: 'private',
      updatedAt: Date.now(),
    });
    store.put('bot_sessions', {
      id: 'sess-family',
      botId: 'bot-a',
      title: 'Family Session',
      ownerPrincipalId: 'member-1',
      visibility: 'private',
      updatedAt: Date.now(),
    });

    const ownerAtt = attachments.stageBytes(
      { kind: 'bot', id: 'bot-a' },
      'owner-tax.pdf',
      Buffer.from('%PDF-1.4'),
      'application/pdf',
      {
        sessionId: 'sess-owner',
        origin: 'upload',
      },
    );
    const familyAtt = attachments.stageBytes(
      { kind: 'bot', id: 'bot-a' },
      'family-plan.md',
      Buffer.from('# Trip'),
      'text/markdown',
      {
        sessionId: 'sess-family',
        origin: 'upload',
      },
    );
    const secretBotAtt = attachments.stageBytes(
      { kind: 'bot', id: 'bot-secret' },
      'secret.md',
      Buffer.from('# Secret'),
      'text/markdown',
      {
        origin: 'upload',
      },
    );

    // Save a conservative family principal: chat_isolated on bot-a, no access to bot-secret, no workspaceBrowseAndDiff.
    aclStore.savePrincipal({
      id: 'member-1',
      displayName: 'Family Member',
      preset: 'family',
      bots: { defaultMode: 'none', grants: { 'bot-a': 'chat_isolated' }, canCreateDedicatedBot: false },
      flows: { defaultMode: 'none', grants: {}, canToggleSchedules: false },
      capabilities: {
        workspaceBrowseAndDiff: false,
        artifactDownload: true,
        attachmentUpload: true,
      },
    });

    const familyList = library.handlers['library.list']({ principalId: 'member-1' }) as {
      items: Array<{ id: string; name: string }>;
    };
    const familyNames = familyList.items.map((i) => i.name);
    assert.deepEqual(familyNames, ['family-plan.md']);

    // Direct bypass attempts MUST be blocked.
    assert.throws(
      () => library.handlers['library.preview']({ itemId: `att:${ownerAtt.id}`, principalId: 'member-1' }),
      /LIBRARY_ITEM_NOT_FOUND/,
    );
    assert.throws(
      () => library.handlers['library.preview']({ itemId: `att:${secretBotAtt.id}`, principalId: 'member-1' }),
      /LIBRARY_ITEM_NOT_FOUND/,
    );
    assert.throws(
      () =>
        library.handlers['library.stageToTarget']({
          itemId: `att:${familyAtt.id}`,
          targetKind: 'bot',
          targetId: 'bot-secret',
          principalId: 'member-1',
        }),
      /ACL_FORBIDDEN/,
    );

    // Allowed preview succeeds.
    const okPreview = library.handlers['library.preview']({
      itemId: `att:${familyAtt.id}`,
      principalId: 'member-1',
    }) as { previewKind: string; text?: string };
    assert.equal(okPreview.previewKind, 'markdown');
    assert.equal(okPreview.text, '# Trip');

    // Remote protocol allowlist & desktop-only denylist checks.
    assert.equal(REMOTE_CAPABILITY_ACTIONS['library.list']?.capability, 'library-v1');
    assert.equal(REMOTE_CAPABILITY_ACTIONS['library.preview']?.capability, 'library-v1');
    assert.equal(REMOTE_CAPABILITY_ACTIONS['library.stageToTarget']?.capability, 'library-v1');
    assert.ok((REMOTE_DENIED_DESKTOP_ACTIONS as readonly string[]).includes('library.revealOrOpen'));
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('collectFallbackFlowRunOutputs archives valid sandbox outputs while filtering temp, hidden, sensitive, and duplicate files', () => {
  const dir = makeTempDir('tidehand-flow-fallback-');
  try {
    writeFileSync(join(dir, 'summary.md'), '# Weekly Digest');
    writeFileSync(join(dir, 'temp.tmp'), 'scratch');
    writeFileSync(join(dir, 'debug.log'), 'logs');
    writeFileSync(join(dir, '.env'), 'API_KEY=secret');
    writeFileSync(join(dir, '.hidden.md'), 'hidden');
    writeFileSync(join(dir, 'empty.txt'), '');

    const first = collectFallbackFlowRunOutputs(dir, new Set());
    assert.equal(first.length, 1);
    assert.equal(first[0]?.name, 'summary.md');

    const deduped = collectFallbackFlowRunOutputs(dir, new Set([first[0]!.sha256]));
    assert.equal(deduped.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
