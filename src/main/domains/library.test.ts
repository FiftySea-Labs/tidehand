import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import {
  REMOTE_CAPABILITY_ACTIONS,
  REMOTE_DENIED_DESKTOP_ACTIONS,
} from '../../../packages/remote-protocol/src/allowlist';
import { createRemoteAclStore } from '../remote/acl';
import { projectRemoteResult } from '../remote/projector';
import { createArtifacts } from '../storage/artifacts';
import { openWorkspace } from '../storage/sqlite';
import { createAttachments } from './attachments';
import { ensureDefaultBotWorkspace } from './bot-workspace';
import { collectFallbackFlowRunOutputs } from './flow-run-sandbox';
import { createLibrary } from './library';
import { previewSpreadsheetBuffer } from './office-docs-tools';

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

test('Library enforces M18 fail-closed on missing group sessions, isolates unbound drafts, and blocks L2 hidden/symlink bypasses', () => {
  const root = makeTempDir('tidehand-library-hardening-');
  const store = openWorkspace(root);
  try {
    const aclStore = createRemoteAclStore(store);
    const attachments = createAttachments(store, root);
    const library = createLibrary({ store, attachments, dataRoot: root, aclStore });

    const isoDir = ensureDefaultBotWorkspace(root, 'bot-shared').path;
    mkdirSync(join(isoDir, '.hidden'), { recursive: true });
    writeFileSync(join(isoDir, '.hidden', 'secret.md'), '# Hidden secret');
    mkdirSync(join(isoDir, 'node_modules'), { recursive: true });
    writeFileSync(join(isoDir, 'node_modules', 'dep.md'), '# Dep doc');
    writeFileSync(join(isoDir, 'raw.bin'), Buffer.from([0, 1, 2, 3, 4]));
    symlinkSync(join(isoDir, 'raw.bin'), join(isoDir, 'fake-doc.md'));

    store.put('bots', { id: 'bot-shared', name: 'Shared BOT', version: 1, workspacePath: isoDir });
    store.put('group_chats', { id: 'grp-1', name: 'Family Group', version: 1, memberBotIds: ['bot-shared'] });

    // Owner unbound draft attachment on bot-shared (no sessionId, no runId, no uploadedByPrincipalId).
    const ownerDraft = attachments.stageBytes(
      { kind: 'bot', id: 'bot-shared' },
      'owner-draft.md',
      Buffer.from('# Owner Unsent Draft'),
      'text/markdown',
      { origin: 'upload' },
    );

    // Group attachment referencing a deleted group session -> must fail closed for non-owner!
    const orphanGroupAtt = attachments.stageBytes(
      { kind: 'bot', id: 'bot-shared' },
      'deleted-group-session.md',
      Buffer.from('# Deleted Group Session'),
      'text/markdown',
      { groupChatId: 'grp-1', sessionId: 'deleted-gs-1', origin: 'deliverable' },
    );

    // Family member's own session + attachment.
    store.put('bot_sessions', {
      id: 'sess-m1',
      botId: 'bot-shared',
      title: 'M1 Session',
      ownerPrincipalId: 'member-1',
      visibility: 'private',
      updatedAt: Date.now(),
    });
    const m1Att = attachments.stageBytes(
      { kind: 'bot', id: 'bot-shared' },
      'm1-note.md',
      Buffer.from('# Member 1 Note'),
      'text/markdown',
      { sessionId: 'sess-m1', origin: 'upload' },
    );

    aclStore.savePrincipal({
      id: 'member-1',
      displayName: 'Member 1',
      preset: 'family',
      bots: { defaultMode: 'none', grants: { 'bot-shared': 'chat_isolated' }, canCreateDedicatedBot: false },
      groups: { defaultMode: 'none', grants: { 'grp-1': 'chat_isolated' } },
      flows: { defaultMode: 'none', grants: {}, canToggleSchedules: false },
      capabilities: {
        workspaceBrowseAndDiff: true,
        artifactDownload: true,
        attachmentUpload: true,
      },
    });
    aclStore.savePrincipal({
      id: 'member-2',
      displayName: 'Member 2',
      preset: 'family',
      bots: { defaultMode: 'none', grants: { 'bot-shared': 'chat_isolated' }, canCreateDedicatedBot: false },
      groups: { defaultMode: 'none', grants: { 'grp-1': 'chat_isolated' } },
      flows: { defaultMode: 'none', grants: {}, canToggleSchedules: false },
      capabilities: {
        workspaceBrowseAndDiff: false,
        artifactDownload: true,
        attachmentUpload: true,
      },
    });

    // Member 1 must NOT see Owner's unbound draft or deleted group session attachment.
    const m1List = library.handlers['library.list']({ principalId: 'member-1' }) as {
      items: Array<{ id: string; name: string }>;
    };
    const m1Ids = m1List.items.map((i) => i.id);
    assert.ok(m1Ids.includes(`att:${m1Att.id}`));
    assert.ok(!m1Ids.includes(`att:${ownerDraft.id}`), 'Owner unbound draft must be isolated from non-owners');
    assert.ok(!m1Ids.includes(`att:${orphanGroupAtt.id}`), 'Deleted group session attachment must fail closed');
    assert.throws(
      () => library.handlers['library.preview']({ itemId: `att:${ownerDraft.id}`, principalId: 'member-1' }),
      /LIBRARY_ITEM_NOT_FOUND/,
    );
    assert.throws(
      () => library.handlers['library.preview']({ itemId: `att:${orphanGroupAtt.id}`, principalId: 'member-1' }),
      /LIBRARY_ITEM_NOT_FOUND/,
    );

    // Member 1 stages to target -> tagged with uploadedByPrincipalId='member-1', invisible to Member 2!
    const m1Staged = library.handlers['library.stageToTarget']({
      itemId: `att:${m1Att.id}`,
      targetKind: 'bot',
      targetId: 'bot-shared',
      principalId: 'member-1',
    }) as { attachment: { id: string; uploadedByPrincipalId?: string } };
    assert.equal(m1Staged.attachment.uploadedByPrincipalId, 'member-1');
    assert.throws(
      () =>
        library.handlers['library.preview']({
          itemId: `att:${m1Staged.attachment.id}`,
          principalId: 'member-2',
        }),
      /LIBRARY_ITEM_NOT_FOUND/,
    );

    // Direct L2 hidden directory, ignored directory, and symlink-to-non-allowlisted target MUST be blocked!
    const hiddenId = `ws:bot-shared:${Buffer.from('.hidden/secret.md', 'utf8').toString('base64url')}`;
    const ignoredId = `ws:bot-shared:${Buffer.from('node_modules/dep.md', 'utf8').toString('base64url')}`;
    const symlinkId = `ws:bot-shared:${Buffer.from('fake-doc.md', 'utf8').toString('base64url')}`;
    assert.throws(() => library.handlers['library.preview']({ itemId: hiddenId }), /SENSITIVE_PATH_BLOCKED/);
    assert.throws(() => library.handlers['library.preview']({ itemId: ignoredId }), /SENSITIVE_PATH_BLOCKED/);
    assert.throws(() => library.handlers['library.preview']({ itemId: symlinkId }), /SENSITIVE_PATH_BLOCKED/);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Library remote preview respects 700 KiB relay ceiling, projector preserves base64 dataUrl, and TSV preserves commas', () => {
  const root = makeTempDir('tidehand-library-remote-');
  const store = openWorkspace(root);
  try {
    const aclStore = createRemoteAclStore(store);
    const attachments = createAttachments(store, root);
    const library = createLibrary({ store, attachments, dataRoot: root, aclStore });

    store.put('bots', { id: 'bot-1', name: 'Visual BOT', version: 1 });
    store.put('bot_sessions', { id: 'sess-1', botId: 'bot-1', title: 'Design', updatedAt: Date.now() });

    // Large PNG (> 450 KiB, < 15 MiB) -> inline on local, TRANSFER_REQUIRED on remote.
    const bigPng = Buffer.alloc(520 * 1024, 0x42);
    const bigAtt = attachments.stageBytes({ kind: 'bot', id: 'bot-1' }, 'poster.png', bigPng, 'image/png', {
      sessionId: 'sess-1',
      origin: 'deliverable',
    });

    const localPreview = library.handlers['library.preview']({ itemId: `att:${bigAtt.id}` }) as {
      previewKind: string;
      dataUrl?: string;
    };
    assert.equal(localPreview.previewKind, 'image');
    assert.ok(localPreview.dataUrl?.startsWith('data:image/png;base64,'));

    const remotePreview = library.handlers['library.preview']({
      itemId: `att:${bigAtt.id}`,
      remote: true,
    }) as { previewKind: string; dataUrl?: string; reason?: string };
    assert.equal(remotePreview.previewKind, 'image');
    assert.equal(remotePreview.dataUrl, undefined);
    assert.equal(remotePreview.reason, 'TRANSFER_REQUIRED');

    // Projector must preserve binary dataUrl verbatim while still redacting paths in metadata.
    const rawDataUrl = 'data:image/png;base64,AAAA/var/secret/token1234567890abcdef==';
    const projected = projectRemoteResult('library.preview', {
      item: { id: 'att:1', name: 'img.png', caption: 'from /Users/alice/secret.png' },
      previewKind: 'image',
      dataUrl: rawDataUrl,
    }) as { dataUrl?: string; item?: { caption?: string } };
    assert.equal(projected.dataUrl, rawDataUrl);
    assert.ok(!projected.item?.caption?.includes('/Users/alice/'));

    // TSV cells containing commas must NOT be split across columns.
    const tsv = Buffer.from('Name\tAmount\n"Smith, Jane"\t1,234.50\n', 'utf8');
    const parsedTsv = previewSpreadsheetBuffer(new Uint8Array(tsv), '.tsv');
    assert.deepEqual(parsedTsv.rows[0], ['Name', 'Amount']);
    assert.deepEqual(parsedTsv.rows[1], ['Smith, Jane', '1,234.50']);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('library.list and library.get match for group attachments carrying runId + sessionId without groupChatId', () => {
  const root = makeTempDir('tidehand-library-group-run-');
  const store = openWorkspace(root);
  try {
    const aclStore = createRemoteAclStore(store);
    const attachments = createAttachments(store, root);
    const library = createLibrary({ store, attachments, dataRoot: root, aclStore });
    const now = Date.now();

    store.put('bots', { id: 'bot-g', name: 'GroupBot', version: 1 });
    store.put('group_chats', { id: 'gc-9', name: 'Launch Room', version: 1, memberBotIds: ['bot-g'] });
    store.put('group_sessions', {
      id: 'gs-9',
      groupChatId: 'gc-9',
      title: 'Release Checklist',
      visibility: 'shared',
      ownerPrincipalId: 'owner',
      updatedAt: now,
    });
    store.put('runs', {
      id: 'run-gc-9',
      status: 'succeeded',
      lastSeq: 1,
      createdAt: now - 1000,
      endedAt: now - 500,
      text: 'Delivered checklist',
      request: {
        requestId: 'req-gc-9',
        trigger: 'group_message',
        executor: { kind: 'bot', id: 'bot-g' },
        target: { groupChatId: 'gc-9', groupSessionId: 'gs-9' },
        input: { text: 'Prepare checklist' },
      },
    });

    // Stage an attachment with `runId` + `sessionId` (the group session ID) and NO `groupChatId` field.
    const att = attachments.stageBytes(
      { kind: 'bot', id: 'bot-g' },
      'launch-plan.md',
      Buffer.from('# Plan'),
      'text/markdown',
      {
        runId: 'run-gc-9',
        sessionId: 'gs-9',
        origin: 'deliverable',
      },
    );

    // Grant non-owner member read access to the group chat and shared session.
    aclStore.savePrincipal({
      id: 'member-group',
      displayName: 'Group Member',
      preset: 'family',
      bots: { defaultMode: 'none', grants: { 'bot-g': 'chat_shared' }, canCreateDedicatedBot: false },
      flows: { defaultMode: 'none', grants: {}, canToggleSchedules: false },
      groups: { defaultMode: 'none', grants: { 'gc-9': 'chat_shared' } },
      capabilities: {
        workspaceBrowseAndDiff: false,
        artifactDownload: true,
        attachmentUpload: true,
      },
    });

    const ownerListed = (
      library.handlers['library.list']({}) as { items: Array<{ id: string; provenance: Record<string, unknown> }> }
    ).items.find((i) => i.id === `att:${att.id}`);
    const ownerGot = library.handlers['library.get']({ itemId: `att:${att.id}` }) as {
      id: string;
      provenance: Record<string, unknown>;
    };
    assert.ok(ownerListed, 'Owner library.list must include the group deliverable');
    assert.deepEqual(ownerListed, ownerGot, 'Owner library.list and library.get must return identical provenance');
    assert.equal(ownerListed.provenance.sourceKind, 'group');
    assert.equal(ownerListed.provenance.sourceId, 'gc-9');
    assert.equal(ownerListed.provenance.sessionTitle, 'Release Checklist');

    const memberListed = (
      library.handlers['library.list']({ principalId: 'member-group' }) as {
        items: Array<{ id: string; provenance: Record<string, unknown> }>;
      }
    ).items.find((i) => i.id === `att:${att.id}`);
    const memberGot = library.handlers['library.get']({
      itemId: `att:${att.id}`,
      principalId: 'member-group',
    }) as { id: string; provenance: Record<string, unknown> };
    assert.ok(memberListed, 'Non-owner with group access must see attachment in library.list');
    assert.deepEqual(memberListed, memberGot, 'Non-owner library.list and library.get must match identically');
    assert.equal(memberListed.provenance.sessionTitle, 'Release Checklist');
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
