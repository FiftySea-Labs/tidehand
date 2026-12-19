import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { STORE_TABLES } from '../../../shared/store-tables';
import { openWorkspace } from '../../storage/sqlite';
import { createProjectsDomain, evaluateProjectAutomationsConsent, readProjectManifest } from './index';

test('investing-v1 template scaffolds directories, trades.csv, declarative actions, and pending_consent automations without clobbering existing user files', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tidehand-tpl-data-'));
  const folderDir = mkdtempSync(join(tmpdir(), 'tidehand-tpl-folder-'));
  try {
    // Pre-seed a user file that must NEVER be overwritten by template initialization.
    mkdirSync(join(folderDir, '05-Journal'), { recursive: true });
    writeFileSync(join(folderDir, '05-Journal', 'trades.csv'), 'Date,Ticker\n2026-01-01,AAPL\n', 'utf8');

    const store = openWorkspace(dataDir);
    store.put(STORE_TABLES.bots, { id: 'bot-lead', name: 'Invest Lead', archived: false });
    const projects = createProjectsDomain(store, { dataRoot: dataDir });

    const tplList = (await projects.handlers['projects.templates.list']({})) as {
      templates: Array<{ id: string; actions: unknown[] }>;
    };
    assert.ok(tplList.templates.some((tpl) => tpl.id === 'investing-v1' && tpl.actions.length >= 3));

    const created = (await projects.handlers['projects.create']({
      name: 'Investment Research',
      rootPath: folderDir,
      leadBotId: 'bot-lead',
      templateId: 'investing-v1',
    })) as { project: { id: string; templateId?: string } };

    assert.equal(created.project.templateId, 'investing-v1');
    assert.equal(existsSync(join(folderDir, '00-Inbox')), true);
    assert.equal(existsSync(join(folderDir, '04-Research')), true);
    assert.equal(existsSync(join(folderDir, 'PROJECT.md')), true);
    assert.match(readFileSync(join(folderDir, 'PROJECT.md'), 'utf8'), /tidehand:user-rules-start/);
    // Pre-existing trades.csv remained untouched.
    assert.match(readFileSync(join(folderDir, '05-Journal', 'trades.csv'), 'utf8'), /AAPL/);

    const manifest = readProjectManifest(folderDir);
    assert.deepEqual(manifest.data?.immutableDirs, ['04-Research']);
    assert.equal(manifest.data?.inboxDir, '00-Inbox');
    assert.ok((manifest.data?.actions?.length ?? 0) >= 4);

    // Template-seeded automations start strictly frozen in pending_consent until owner approves.
    const consent = evaluateProjectAutomationsConsent(store, created.project as never);
    assert.equal(consent.items.length, 2);
    assert.ok(consent.items.every((item) => item.status === 'pending_consent'));
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(folderDir, { recursive: true, force: true });
  }
});

test('investing-v1 merges 04-Research into immutableDirs non-destructively when .tidehand/project.json already exists without immutableDirs', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tidehand-tpl-merge-data-'));
  const folderDir = mkdtempSync(join(tmpdir(), 'tidehand-tpl-merge-folder-'));
  try {
    mkdirSync(join(folderDir, '.tidehand'), { recursive: true });
    writeFileSync(
      join(folderDir, '.tidehand', 'project.json'),
      JSON.stringify({ schemaVersion: 1, name: 'Existing Name', pinnedFiles: ['notes.md'] }),
      'utf8',
    );

    const store = openWorkspace(dataDir);
    store.put(STORE_TABLES.bots, { id: 'bot-lead', name: 'Invest Lead', archived: false });
    const projects = createProjectsDomain(store, { dataRoot: dataDir });

    await projects.handlers['projects.create']({
      name: 'Investment Research',
      rootPath: folderDir,
      leadBotId: 'bot-lead',
      templateId: 'investing-v1',
    });

    const manifest = readProjectManifest(folderDir);
    assert.equal(manifest.data?.name, 'Existing Name');
    assert.deepEqual(manifest.data?.pinnedFiles, ['notes.md']);
    assert.deepEqual(manifest.data?.immutableDirs, ['04-Research']);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(folderDir, { recursive: true, force: true });
  }
});
