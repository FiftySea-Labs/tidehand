import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { resolveRemoteActionContract } from '../../../../packages/remote-protocol/src/action-contracts';
import type { ProjectRecord } from '../../../shared/projects';
import { DESKTOP_REMOTE_CAPABILITIES } from '../../remote-client/capabilities';
import { BASE_REMOTE_GATEWAY_CAPABILITIES } from '../../remote/gateway-capabilities';
import { appendProjectFile, clearProjectAppendDedupForTest } from './file-append';
import { readProjectFile } from './files';
import { appendToJournalSection } from './journal-section';
import { writeProjectManifest } from './manifest';

function makeProject(rootPath: string): ProjectRecord {
  const now = Date.now();
  return {
    id: 'prj-append-test',
    version: 1,
    name: 'Journal & Study',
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

describe('P0-3 Host atomic daily append & PDF sha256', () => {
  it('registers projects-v5 append contract and capabilities', () => {
    assert.equal(BASE_REMOTE_GATEWAY_CAPABILITIES.includes('projects-v5'), true);
    assert.equal(DESKTOP_REMOTE_CAPABILITIES.has('projects-v5'), true);
    assert.ok(resolveRemoteActionContract('projects.files.append', new Set(['projects-v5'])));
  });

  it('appends idempotently with date placeholders, auto-creates directories, and blocks immutable/excluded dirs', () => {
    clearProjectAppendDedupForTest();
    const tmp = mkdtempSync(join(tmpdir(), 'tidehand-append-'));
    try {
      writeProjectManifest(tmp, { schemaVersion: 1, immutableDirs: ['01-Papers'] });
      const project = makeProject(tmp);
      const fixedDate = new Date(2026, 11, 22, 14, 30, 0);

      // 1. Auto-creates nested YYYY/YYYY-MM daily note with frontmatter.
      const first = appendProjectFile(project, {
        relPath: '01-Daily/{{YYYY}}/{{YYYY-MM}}/{{YYYY-MM-DD}}.md',
        sectionHeading: '### 14:30',
        content: 'Subway idea for chapter 12.',
        initialFrontmatter: { date: '2026-12-22', mood: 'calm' },
        clientMutationId: 'mut-001',
        isOwner: true,
        now: fixedDate,
      });
      assert.equal(first.created, true);
      assert.equal(first.relPath, '01-Daily/2026/2026-12/2026-12-22.md');
      assert.equal(existsSync(join(tmp, first.relPath)), true);

      // 2. Retrying same clientMutationId by the SAME principal is deduplicated without writing twice.
      const replay = appendProjectFile(project, {
        relPath: '01-Daily/{{YYYY}}/{{YYYY-MM}}/{{YYYY-MM-DD}}.md',
        sectionHeading: '### 14:30',
        content: 'Subway idea for chapter 12.',
        clientMutationId: 'mut-001',
        principalId: 'owner',
        isOwner: true,
        now: fixedDate,
      });
      assert.equal(replay.deduplicated, true);

      // 2b. Another principal using the SAME clientMutationId is NOT deduplicated against owner's bucket.
      const otherPrincipal = appendProjectFile(project, {
        relPath: '01-Daily/{{YYYY}}/{{YYYY-MM}}/{{YYYY-MM-DD}}.md',
        content: 'Collaborator note.',
        clientMutationId: 'mut-001',
        principalId: 'member-alice',
        isOwner: false,
        isRemote: true,
        now: fixedDate,
      });
      assert.equal(otherPrincipal.deduplicated, undefined);

      // 3. New mutation appends cleanly to the same daily note.
      const second = appendProjectFile(project, {
        relPath: '01-Daily/{{YYYY}}/{{YYYY-MM}}/{{YYYY-MM-DD}}.md',
        sectionHeading: '### 21:40',
        content: 'Evening reflection.',
        clientMutationId: 'mut-002',
        isOwner: true,
        now: fixedDate,
      });
      assert.equal(second.created, false);
      const text = readFileSync(join(tmp, first.relPath), 'utf8');
      assert.equal(text.match(/Subway idea for chapter 12\./g)?.length, 1);
      assert.match(text, /### 21:40\n\nEvening reflection\./);

      // 4. Non-owner blocked on immutableDirs & excludedSubdirs.
      mkdirSync(join(tmp, '01-Papers'), { recursive: true });
      assert.throws(
        () =>
          appendProjectFile(project, {
            relPath: '01-Papers/note.md',
            content: 'Blocked',
            isOwner: false,
            isRemote: true,
          }),
        /IMMUTABLE_SOURCE_DIR/,
      );
      assert.throws(
        () =>
          appendProjectFile(project, {
            relPath: '01-Daily/2026/2026-12/2026-12-22.md',
            content: 'Hidden',
            isOwner: false,
            isRemote: true,
            excludedSubdirs: ['01-Daily'],
          }),
        /FILE_NOT_FOUND/,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('renders the configured journal template once and merges repeated excerpts ahead of the next section', () => {
    clearProjectAppendDedupForTest();
    const tmp = mkdtempSync(join(tmpdir(), 'tidehand-journal-excerpt-'));
    try {
      const project = makeProject(tmp);
      writeProjectManifest(tmp, {
        schemaVersion: 1,
        dailyNote: { enabled: true, pathTemplate: 'Notes/{{YYYY-MM-DD}}.md', templateId: 'diary' },
        documentTemplates: [
          {
            id: 'diary',
            label: 'Journal',
            fileNameTemplate: '{{date}}.md',
            bodyTemplate: '# {{date}}\n\n## Highlights\n\n## Reflections\n\nPrompt\n',
          },
        ],
      });
      const input = {
        relPath: 'Notes/2026-12-30.md',
        journalDate: '2026-12-30',
        sectionHeading: '## Highlights',
        content: '> first',
        clientMutationId: 'journal-one',
        isOwner: true,
      };
      assert.throws(() => appendProjectFile(project, { ...input, journalDate: '2026-12-31' }), /INVALID_FIELD/);
      assert.equal(existsSync(join(tmp, input.relPath)), false);
      assert.ok(appendProjectFile(project, input).created);
      assert.ok(appendProjectFile(project, input).deduplicated);
      appendProjectFile(project, { ...input, clientMutationId: 'journal-two', content: '> second' });
      const doc = readFileSync(join(tmp, input.relPath), 'utf8');
      assert.equal(doc.match(/## Highlights/g)?.length, 1);
      assert.match(doc, /# 2026-12-30\n\n## Highlights\n\n> first\n\n> second\n\n## Reflections\n\nPrompt/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('preserves frontmatter, quoted or fenced headings and CRLF line endings', () => {
    const doc = ['---', '## Highlights', '---', '> ## Highlights', '', '~~~', '## Highlights', '~~~', ''].join('\r\n');
    assert.equal(
      appendToJournalSection(doc, '## Highlights', '> one\n> two'),
      doc + '\r\n## Highlights\r\n\r\n> one\r\n> two\r\n',
    );
  });

  it('returns sha256 when reading project PDF files so mobile hits disk cache', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'tidehand-pdf-sha-'));
    try {
      const project = makeProject(tmp);
      writeFileSync(join(tmp, 'paper.pdf'), '%PDF-1.4\n%fake-pdf-payload\n');
      const res = readProjectFile(project, 'paper.pdf', { canWrite: true });
      assert.equal(res.binary, true);
      assert.equal(res.mimeType, 'application/pdf');
      assert.match(res.sha256 ?? '', /^[0-9a-f]{64}$/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
