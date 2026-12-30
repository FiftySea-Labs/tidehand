import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { ProjectRecord } from '../../../shared/projects';
import { createProjectEntry } from './files';
import { STORE_TABLES } from '../../../shared/store-tables';
import { openWorkspace } from '../../storage/sqlite';
import { createProjectsDomain } from './index';
import { readProjectAutomations, readProjectManifest, writeProjectManifest } from './manifest';
import {
  BUILTIN_SCENARIO_PACKS,
  DEFAULT_SCENARIO_PACK_REGISTRY,
  exportSanitizedScenarioPack,
  scaffoldScenarioPack,
  validateScenarioPackImportBundle,
} from './scenario-packs';

function makeProject(rootPath: string): ProjectRecord {
  const now = Date.now();
  return {
    id: 'prj-p05-test',
    version: 1,
    name: 'P0-5/6 Test Project',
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

describe('P0-5 & P0-6: manifest preservation, document templates, and in-place Scenario Pack focusModes', () => {
  it('keeps built-in Scenario Pack roster at 7 while exposing focusModes on academic, content, and personal packs', () => {
    assert.equal(BUILTIN_SCENARIO_PACKS.length, 7);
    const list = DEFAULT_SCENARIO_PACK_REGISTRY.list();
    assert.equal(list.length, 7);

    const academic = list.find((p) => p.id === 'academic-research-v1');
    const content = list.find((p) => p.id === 'content-studio-v1');
    const personal = list.find((p) => p.id === 'personal-ops-v1');
    assert.deepEqual(
      academic?.focusModes?.map((m) => m.id),
      ['research', 'semester'],
    );
    assert.deepEqual(
      content?.focusModes?.map((m) => m.id),
      ['editorial', 'novel'],
    );
    assert.deepEqual(
      personal?.focusModes?.map((m) => m.id),
      ['ops', 'journal'],
    );
  });

  it('preserves assetsDir, propertySchemas, dailyNote, and documentTemplates across writeProjectManifest', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'tidehand-manifest-preserve-'));
    try {
      writeProjectManifest(tmp, {
        name: 'Journal Test',
        assetsDir: 'media-assets',
        focusMode: 'journal',
        dailyNote: { pathTemplate: '01-Daily/{{YYYY}}/{{YYYY-MM}}/{{YYYY-MM-DD}}.md' },
        propertySchemas: {
          '01-Daily': {
            fields: [{ key: 'mood', type: 'select', options: ['calm', 'happy'], defaultValue: 'calm' }],
          },
        },
        documentTemplates: [
          {
            id: 'daily-journal',
            label: "Today's journal",
            defaultDir: '01-Daily',
            fileNameTemplate: '{{YYYY}}/{{YYYY-MM}}/{{YYYY-MM-DD}}.md',
            onExists: 'open_or_append',
            bodyTemplate: '# {{date}}\n',
          },
        ],
      });
      const readBack = readProjectManifest(tmp);
      assert.equal(readBack.data?.assetsDir, 'media-assets');
      assert.equal(readBack.data?.focusMode, 'journal');
      assert.equal(readBack.data?.dailyNote?.pathTemplate, '01-Daily/{{YYYY}}/{{YYYY-MM}}/{{YYYY-MM-DD}}.md');
      assert.equal(readBack.data?.propertySchemas?.['01-Daily']?.fields[0]?.key, 'mood');
      assert.equal(readBack.data?.documentTemplates?.[0]?.id, 'daily-journal');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('scaffolds personal-ops-v1 journal mode with idempotent open_or_append daily journal creation', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'tidehand-journal-mode-'));
    try {
      const pack = DEFAULT_SCENARIO_PACK_REGISTRY.get('personal-ops-v1')!;
      const res = scaffoldScenarioPack({
        rootPath: tmp,
        pack,
        focusMode: 'journal',
        projectName: 'My Diary',
      });
      assert.equal(res.focusMode, 'journal');
      assert.equal(existsSync(join(tmp, '01-Daily')), true);
      const manifest = readProjectManifest(tmp).data;
      assert.ok(manifest?.dailyNote?.pathTemplate.includes('01-Daily/'));
      assert.ok(manifest?.propertySchemas?.['01-Daily']);

      const project = makeProject(tmp);
      const first = createProjectEntry(project, {
        kind: 'md',
        name: '',
        templateId: 'daily-journal',
        isOwner: true,
      });
      assert.equal(first.existed, undefined);
      assert.match(first.relPath, /^01-Daily\/\d{4}\/\d{4}-\d{2}\/\d{4}-\d{2}-\d{2}\.md$/);

      // Re-invoking with open_or_append returns existing path cleanly instead of throwing FILE_ALREADY_EXISTS.
      const second = createProjectEntry(project, {
        kind: 'md',
        name: '',
        templateId: 'daily-journal',
        isOwner: true,
      });
      assert.equal(second.existed, true);
      assert.equal(second.relPath, first.relPath);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('scaffolds content-studio-v1 novel mode with continuity memory seed and auto-incrementing {{seq}} chapters', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'tidehand-novel-mode-'));
    try {
      const pack = DEFAULT_SCENARIO_PACK_REGISTRY.get('content-studio-v1')!;
      scaffoldScenarioPack({
        rootPath: tmp,
        pack,
        focusMode: 'novel',
        projectName: 'Chronicle',
      });
      assert.equal(existsSync(join(tmp, '01-Bible')), true);
      assert.equal(existsSync(join(tmp, '02-Characters')), true);
      assert.equal(existsSync(join(tmp, '03-Outline', 'foreshadowing.csv')), true);
      assert.equal(existsSync(join(tmp, '.tidehand', 'memory', 'MEMORY.md')), true);

      const project = makeProject(tmp);
      const ch1 = createProjectEntry(project, {
        kind: 'md',
        name: 'The Awakening',
        templateId: 'novel-chapter',
        isOwner: true,
      });
      assert.equal(ch1.relPath, '04-Chapters/Ch001-The-Awakening.md');

      const ch2 = createProjectEntry(project, {
        kind: 'md',
        name: 'Broken Blade',
        templateBody: 'A witness at midnight.',
        templateId: 'novel-chapter',
        isOwner: true,
      });
      assert.equal(ch2.relPath, '04-Chapters/Ch002-Broken-Blade.md');
      const ch2Text = readFileSync(join(tmp, ch2.relPath), 'utf8');
      assert.match(ch2Text, /# Chapter 002 — Broken Blade/);
      assert.match(ch2Text, /word_target: 3000/);
      assert.equal(ch2Text.split('A witness at midnight.').length, 2);
      assert.ok(ch2Text.trimEnd().endsWith('A witness at midnight.'));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('non-destructively overlays academic-research-v1 semester mode onto an existing research project', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'tidehand-semester-overlay-'));
    try {
      const pack = DEFAULT_SCENARIO_PACK_REGISTRY.get('academic-research-v1')!;
      scaffoldScenarioPack({ rootPath: tmp, pack, focusMode: 'research', projectName: 'Lab' });
      assert.equal(existsSync(join(tmp, '01-Papers')), true);
      assert.equal(existsSync(join(tmp, '03-Experiments', 'experiments.csv')), true);
      assert.equal(existsSync(join(tmp, '02-Assignments')), false);

      // Apply semester mode non-destructively later.
      const overlay = scaffoldScenarioPack({ rootPath: tmp, pack, focusMode: 'semester', projectName: 'Lab' });
      assert.equal(overlay.mergedManifest, true);
      assert.equal(existsSync(join(tmp, '02-Assignments')), true);
      assert.equal(existsSync(join(tmp, '03-Mistakes')), true);
      const manifest = readProjectManifest(tmp).data;
      assert.ok(manifest?.propertySchemas?.['02-Assignments']);
      assert.ok(manifest?.propertySchemas?.['02-Notes']);
      // Overlay automations merged non-destructively into existing automations.json.
      const autos = readProjectAutomations(tmp).data;
      assert.ok(autos?.schedules?.some((s) => s.key === 'semester-ddl-morning-check'));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('guards template security, unknown templateId, ISO date seq collision, and round-trips export/import bundle', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'tidehand-p05-cr-'));
    try {
      const pack = DEFAULT_SCENARIO_PACK_REGISTRY.get('personal-ops-v1')!;
      scaffoldScenarioPack({ rootPath: tmp, pack, focusMode: 'journal', projectName: 'My Diary' });
      const project = makeProject(tmp);

      // 1. Export -> validateScenarioPackImportBundle preserves dailyNote, documentTemplates, captureMode, fields.
      const exported = exportSanitizedScenarioPack({ ...project, name: 'Custom Journal' });
      const validated = validateScenarioPackImportBundle(exported);
      assert.equal(validated.scaffold.dailyNote?.pathTemplate, '01-Daily/{{YYYY}}/{{YYYY-MM}}/{{YYYY-MM-DD}}.md');
      assert.ok(validated.scaffold.documentTemplates?.some((t) => t.id === 'daily-journal'));
      const quickMood = validated.scaffold.actions.find((a) => a.id === 'journal-mood-checkin');
      assert.equal(quickMood?.captureMode, 'append_daily');
      assert.equal(quickMood?.targetPathTemplate, '01-Daily/{{YYYY}}/{{YYYY-MM}}/{{YYYY-MM-DD}}.md');
      assert.ok((quickMood?.fields?.length ?? 0) >= 2);

      // 2. Unknown templateId throws explicitly instead of silently falling back.
      assert.throws(
        () =>
          createProjectEntry(project, {
            kind: 'md',
            name: 'Note',
            templateId: 'does-not-exist',
            isOwner: true,
          }),
        /INVALID_FIELD/,
      );

      // 3. {{seq}} ignores ISO date filenames like 2026-12-22.md and starts at 001.
      const chaptersDir = join(tmp, '04-Chapters');
      mkdirSync(chaptersDir, { recursive: true });
      writeFileSync(join(chaptersDir, '2026-12-22.md'), '# date file\n');
      writeProjectManifest(tmp, {
        ...readProjectManifest(tmp).data,
        documentTemplates: [
          ...(readProjectManifest(tmp).data?.documentTemplates ?? []),
          {
            id: 'seq-test',
            label: 'Seq',
            defaultDir: '04-Chapters',
            fileNameTemplate: 'Ch{{seq}}-{{title}}.md',
            bodyTemplate: '# {{seq}} {{title}}\n',
          },
        ],
      });
      const seqFile = createProjectEntry(project, {
        kind: 'md',
        name: 'First',
        templateId: 'seq-test',
        templateVars: { seq: '999', YYYY: '1999', extra: '../../escape' },
        isOwner: true,
      });
      assert.equal(seqFile.relPath, '04-Chapters/Ch001-First.md');

      // 4. Reject parentRelDir traversal BEFORE scanning.
      assert.throws(() =>
        createProjectEntry(project, {
          kind: 'md',
          parentRelDir: '../outside',
          name: 'Bad',
          templateId: 'seq-test',
          isOwner: true,
        }),
      );

      // 5. Manifest rejects unsafe .env or absolute paths in documentTemplates/assetsDir.
      writeProjectManifest(tmp, {
        name: 'Safe',
        assetsDir: '/etc/passwd',
        documentTemplates: [
          {
            id: 'bad',
            label: 'Bad',
            fileNameTemplate: '.env.local',
            bodyTemplate: 'secret',
          },
        ],
      });
      const sanitized = readProjectManifest(tmp).data;
      assert.equal(sanitized?.assetsDir, undefined);
      assert.equal(sanitized?.documentTemplates, undefined);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

it('rejects a second template body without modifying the original and permits an explicit open', () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-capture-'));
  try {
    writeProjectManifest(root, {
      name: 'Writing',
      documentTemplates: [
        {
          id: 'note',
          label: 'Note',
          fileNameTemplate: '{{title}}.md',
          defaultDir: 'Notes',
          bodyTemplate: '# {{title}}\n',
          onExists: 'open_or_append',
        },
      ],
    });
    const project = makeProject(root);
    const input = { kind: 'md', name: 'Draft', templateId: 'note', isOwner: true } as const;
    const first = createProjectEntry(project, { ...input, templateBody: 'First' });
    assert.equal(first.relPath, 'Notes/Draft.md');
    for (const content of [{ templateBody: 'Second' }, { initialContent: 'Second' }]) {
      assert.throws(() => createProjectEntry(project, { ...input, ...content }), /FILE_ALREADY_EXISTS/);
    }
    assert.equal(readFileSync(join(root, first.relPath), 'utf8'), '# Draft\n\nFirst\n');
    assert.equal(createProjectEntry(project, input).existed, true);
    const renamed = createProjectEntry(project, { ...input, name: 'Next', templateBody: 'Second' });
    assert.equal(readFileSync(join(root, renamed.relPath), 'utf8'), '# Next\n\nSecond\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('honors an explicit project root over ordinary and chapter template defaults through createEntry', async () => {
  const base = mkdtempSync(join(tmpdir(), 'tidehand-template-root-'));
  const rootPath = join(base, 'docs');
  const dataRoot = join(base, 'data');
  mkdirSync(rootPath);
  mkdirSync(dataRoot);
  const store = openWorkspace(dataRoot);
  const domain = createProjectsDomain(store, { dataRoot });
  try {
    store.put(STORE_TABLES.bots, { id: 'writer', name: 'Writer', archived: false });
    const { project } = (await domain.handlers['projects.create']({
      name: 'Writing',
      rootPath,
      leadBotId: 'writer',
    })) as { project: { id: string } };
    writeProjectManifest(rootPath, {
      name: 'Writing',
      documentTemplates: ['note', 'chapter'].map((id) => ({
        id,
        label: id,
        defaultDir: 'Notes',
        bodyTemplate: '# {{title}}\n',
        fileNameTemplate: id === 'note' ? '{{title}}.md' : 'Ch{{seq}}-{{title}}.md',
      })),
    });
    const create = async (templateId: string, parentRelDir?: string) => {
      const result = (await domain.handlers['projects.files.createEntry']({
        projectId: project.id,
        kind: 'md',
        name: 'Title',
        templateId,
        parentRelDir,
      })) as { relPath: string };
      assert.equal(readFileSync(join(rootPath, result.relPath), 'utf8'), '# Title\n');
      return result.relPath;
    };
    assert.equal(await create('note', ''), 'Title.md');
    assert.equal(await create('note'), 'Notes/Title.md');
    writeFileSync(join(rootPath, 'Ch008-Intro.md'), 'Intro');
    assert.equal(await create('chapter', ''), 'Ch009-Title.md');
    assert.equal(await create('chapter'), 'Notes/Ch001-Title.md');
  } finally {
    domain.closeWatchers();
    store.close();
    rmSync(base, { recursive: true, force: true });
  }
});
