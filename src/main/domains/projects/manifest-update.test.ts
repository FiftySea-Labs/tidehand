import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { STORE_TABLES } from '../../../shared/store-tables';
import { createRemoteAclStore } from '../../remote/acl';
import { openWorkspace } from '../../storage/sqlite';
import { createProjectsDomain, readProjectManifest } from './index';

test('projects.update validates and persists instructionsFile, assetsDir, dailyNote, documentTemplates, and resets to null', () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'tidehand-manifest-update-'));
  const dbDir = join(baseDir, 'db');
  const projectDir = join(baseDir, 'space');
  mkdirSync(dbDir, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  let store: ReturnType<typeof openWorkspace> | undefined;
  try {
    store = openWorkspace(dbDir);
    store.put(STORE_TABLES.bots, {
      id: 'bot-1',
      version: 1,
      name: 'Lead',
      archived: false,
    });
    const aclStore = createRemoteAclStore(store);
    const domain = createProjectsDomain(store, { aclStore });
    const created = domain.createProject({
      name: 'Alpha',
      rootPath: projectDir,
      leadBotId: 'bot-1',
    });

    const updated1 = domain.updateProject({
      projectId: created.id,
      expectedVersion: created.version,
      instructionsFile: 'AGENTS.md',
      assetsDir: 'media/img',
      dailyNote: { pathTemplate: '01-Daily/{{YYYY}}/{{YYYY-MM-DD}}.md', titleTemplate: '{{YYYY-MM-DD}}' },
      documentTemplates: [
        {
          id: 'meeting',
          label: 'Meeting Note',
          defaultDir: '02-Meetings',
          fileNameTemplate: '{{YYYY-MM-DD}}-meeting.md',
          bodyTemplate: '# Meeting\n',
        },
      ],
    });
    const m1 = readProjectManifest(projectDir).data;
    assert.equal(m1?.instructionsFile, 'AGENTS.md');
    assert.equal(m1?.assetsDir, 'media/img');
    assert.equal(m1?.dailyNote?.pathTemplate, '01-Daily/{{YYYY}}/{{YYYY-MM-DD}}.md');
    assert.equal(m1?.dailyNote?.titleTemplate, '{{YYYY-MM-DD}}');
    assert.equal(m1?.documentTemplates?.length, 1);
    assert.equal(m1?.documentTemplates?.[0]?.id, 'meeting');

    // Resetting fields with null clears them cleanly from manifest.
    domain.updateProject({
      projectId: created.id,
      expectedVersion: updated1.version,
      instructionsFile: null,
      assetsDir: null,
      dailyNote: null,
      documentTemplates: [],
    });
    const m2 = readProjectManifest(projectDir).data;
    assert.equal(m2?.instructionsFile, undefined);
    assert.equal(m2?.assetsDir, undefined);
    assert.equal(m2?.dailyNote, undefined);
    assert.equal(m2?.documentTemplates, undefined);

    // Explicit undefined keys (e.g., from structured clone) are treated as no-ops rather than throwing.
    const unchanged = domain.updateProject({
      projectId: created.id,
      instructionsFile: undefined,
      assetsDir: undefined,
      dailyNote: undefined,
      documentTemplates: undefined,
    });
    assert.ok(unchanged.version > updated1.version);

    // Rejects unsafe values and invalid document template entries explicitly instead of dropping them silently.
    assert.throws(() => domain.updateProject({ projectId: created.id, instructionsFile: 'README.md' }), {
      code: 'INVALID_FIELD',
    });
    assert.throws(() => domain.updateProject({ projectId: created.id, assetsDir: '../escape' }), {
      code: 'INVALID_FIELD',
    });
    assert.throws(() => domain.updateProject({ projectId: created.id, dailyNote: { pathTemplate: '/etc/passwd' } }), {
      code: 'INVALID_FIELD',
    });
    assert.throws(
      () =>
        domain.updateProject({
          projectId: created.id,
          documentTemplates: [{ id: 'bad', label: 'Bad', fileNameTemplate: '../escape.md', bodyTemplate: '' }],
        }),
      { code: 'INVALID_FIELD' },
    );

    // projects.get returns resolvedInstructionsFile matching existing rules files.
    const detail = domain.handlers['projects.get']!({ projectId: created.id }) as {
      resolvedInstructionsFile?: string;
    };
    assert.equal(detail.resolvedInstructionsFile, 'PROJECT.md');
  } finally {
    store?.close?.();
    rmSync(baseDir, { recursive: true, force: true });
  }
});
