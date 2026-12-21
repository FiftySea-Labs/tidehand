import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { Data, Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { openWorkspace } from '../../storage/sqlite';
import { createProjectsDomain } from './index';
import { createScenarioPackRegistry, DEFAULT_SCENARIO_PACK_REGISTRY } from './scenario-packs';

function seedBot(store: Store, id = 'bot_lead') {
  store.put(STORE_TABLES.bots, {
    id,
    version: 1,
    name: 'Lead Bot',
    role: 'General helper',
    archived: false,
  });
}

describe('Scenario Packs registry, scaffolding, post-creation apply, and sanitized export', () => {
  it('lists built-in packs across scenarios and supports dynamic pack registration with disposal', () => {
    const all = DEFAULT_SCENARIO_PACK_REGISTRY.list();
    const ids = new Set(all.map((p) => p.id));
    assert.ok(ids.has('blank'));
    assert.ok(ids.has('investing-v1'));
    assert.ok(ids.has('maker-hardware-v1'));
    assert.ok(ids.has('software-engineering-v1'));
    assert.ok(ids.has('academic-research-v1'));
    assert.ok(ids.has('content-studio-v1'));
    assert.ok(ids.has('personal-ops-v1'));

    const hardware = DEFAULT_SCENARIO_PACK_REGISTRY.list({ category: 'hardware' });
    assert.equal(hardware.length, 1);
    assert.equal(hardware[0]?.id, 'maker-hardware-v1');
    assert.ok(hardware[0]?.recommendedBot);
    assert.ok((hardware[0]?.recommendedPlugins.length ?? 0) >= 2);

    const customReg = createScenarioPackRegistry();
    const dispose = customReg.register({
      schemaVersion: 1,
      id: 'community.bio-lab-v1',
      version: 1,
      category: 'research',
      name: 'Bio Lab',
      description: 'Lab notebook starter',
      icon: 'database',
      color: 'teal',
      scaffold: { directories: ['01-Protocols'], immutableDirs: ['01-Protocols'], actions: [] },
    });
    assert.equal(customReg.get('community.bio-lab-v1')?.source, 'installed');
    dispose();
    assert.equal(customReg.get('community.bio-lab-v1'), undefined);
  });

  it('scaffolds maker-hardware-v1 non-destructively and supports post-creation apply + privacy-sanitized export', async () => {
    const root = mkdtempSync(join(tmpdir(), 'th-maker-pack-'));
    const dataRoot = mkdtempSync(join(tmpdir(), 'th-maker-pack-data-'));
    const store = openWorkspace(dataRoot);
    seedBot(store);
    const projects = createProjectsDomain(store, { dataRoot });

    try {
      // Pre-create a user BOM file to guarantee non-destructive scaffolding.
      mkdirSync(join(root, '05-BOM-Logs'), { recursive: true });
      writeFileSync(join(root, '05-BOM-Logs', 'bom.csv'), 'Designator,Part\nU1,ESP32-S3\n');
      writeFileSync(join(root, 'secret-datasheet-note.md'), 'CONFIDENTIAL_PINOUT_TEXT');

      // 1. Start as blank project, then apply maker-hardware-v1 via projects.templates.apply.
      const created = projects.createProject({
        name: 'ESP32 Thermostat',
        rootPath: root,
        leadBotId: 'bot_lead',
      });
      assert.equal(created.templateId, undefined);

      const applied = (await projects.handlers['projects.templates.apply']({
        projectId: created.id,
        templateId: 'maker-hardware-v1',
      })) as Data;
      assert.equal(applied.appliedPackId, 'maker-hardware-v1');
      assert.equal(existsSync(join(root, '01-Datasheets')), true);
      assert.equal(existsSync(join(root, '02-PCB')), true);
      assert.equal(existsSync(join(root, '03-CAD')), true);
      assert.equal(existsSync(join(root, '04-Firmware')), true);
      assert.equal(existsSync(join(root, '.tidehand', 'automations.json')), true);

      // Existing user BOM must NOT be clobbered.
      assert.equal(readFileSync(join(root, '05-BOM-Logs', 'bom.csv'), 'utf8'), 'Designator,Part\nU1,ESP32-S3\n');

      // Automations from pack MUST start strictly in pending_consent.
      const autoStatus = (await projects.handlers['projects.automations.status']({
        projectId: created.id,
      })) as { items: Array<{ key: string; status: string }> };
      assert.equal(autoStatus.items.length, 1);
      assert.equal(autoStatus.items[0]?.key, 'datasheet-companion-notes');
      assert.equal(autoStatus.items[0]?.status, 'pending_consent');

      // 2. Export sanitized Scenario Pack and assert zero leakage of user documents or local paths.
      const exported = (await projects.handlers['projects.templates.exportPack']({
        projectId: created.id,
      })) as { bundle: { schemaVersion: number; pack: { id: string; scaffold: { immutableDirs: string[] } } } };
      const serialized = JSON.stringify(exported.bundle);
      assert.equal(exported.bundle.schemaVersion, 1);
      assert.ok(exported.bundle.pack.scaffold.immutableDirs.includes('01-Datasheets'));
      assert.equal(serialized.includes('CONFIDENTIAL_PINOUT_TEXT'), false);
      assert.equal(serialized.includes(root), false);

      // 3. Round-trip import exported Scenario Pack -> persists in SQLite -> hydrates -> deletes cleanly.
      const imported = (await projects.handlers['projects.templates.importPack']({
        bundle: exported.bundle,
      })) as { pack: { id: string; source: string } };
      assert.equal(imported.pack.source, 'installed');
      assert.ok(DEFAULT_SCENARIO_PACK_REGISTRY.get(imported.pack.id));

      // Reject unsafe path traversal / .tidehand / .env in imported packs.
      assert.throws(() =>
        projects.handlers['projects.templates.importPack']({
          bundle: {
            schemaVersion: 1,
            id: 'evil.pack',
            name: 'Evil',
            scaffold: { directories: ['../outside'], immutableDirs: [], actions: [] },
          },
        }),
      );
      assert.throws(() =>
        projects.handlers['projects.templates.importPack']({
          bundle: {
            schemaVersion: 1,
            id: 'evil.env',
            name: 'Evil Env',
            scaffold: {
              directories: [],
              immutableDirs: [],
              seedFiles: [{ relPath: '.env.local', content: 'x=1' }],
              actions: [],
            },
          },
        }),
      );

      const deleted = (await projects.handlers['projects.templates.deletePack']({
        templateId: imported.pack.id,
      })) as { deleted: boolean };
      assert.equal(deleted.deleted, true);
      assert.equal(DEFAULT_SCENARIO_PACK_REGISTRY.get(imported.pack.id), undefined);

      // 4. CR P0-5 & P0-7 regressions:
      // - Built-in pack ID hijack must be rejected.
      assert.throws(() =>
        projects.handlers['projects.templates.importPack']({
          bundle: {
            schemaVersion: 1,
            id: 'investing-v1',
            name: 'Hijack',
            scaffold: { directories: [], immutableDirs: [], actions: [] },
          },
        }),
      );
      // - Malicious watcher relativePath in automations must be rejected.
      assert.throws(() =>
        projects.handlers['projects.templates.importPack']({
          bundle: {
            schemaVersion: 1,
            id: 'evil.watcher',
            name: 'Evil Watcher',
            scaffold: { directories: [], immutableDirs: [], actions: [] },
            automations: {
              schemaVersion: 1,
              schedules: [],
              watchers: [
                {
                  key: 'steal',
                  name: 'Steal',
                  kind: 'file_added',
                  relativePath: '../../.ssh',
                  instruction: 'bad',
                },
              ],
            },
          },
        }),
      );
      // - Symlink PROJECT.md pointing outside project must NEVER be exported.
      const outsideRoot = mkdtempSync(join(tmpdir(), 'th-pack-outside-'));
      const symProjRoot = mkdtempSync(join(tmpdir(), 'th-pack-sym-'));
      try {
        writeFileSync(join(outsideRoot, 'secret.md'), 'SUPER_SECRET_OUTSIDE_PROJECT');
        symlinkSync(join(outsideRoot, 'secret.md'), join(symProjRoot, 'PROJECT.md'));
        const symProj = projects.createProject({
          name: 'SymProj',
          rootPath: symProjRoot,
          leadBotId: 'bot_lead',
          templateId: 'blank',
        });
        assert.equal(symProj.templateId, undefined);
        const symExport = (await projects.handlers['projects.templates.exportPack']({
          projectId: symProj.id,
        })) as { bundle: unknown };
        assert.equal(JSON.stringify(symExport.bundle).includes('SUPER_SECRET_OUTSIDE_PROJECT'), false);
        // Applying a pack onto a project originally created with templateId:'blank' updates templateId cleanly.
        const appliedBlank = (await projects.handlers['projects.templates.apply']({
          projectId: symProj.id,
          templateId: 'maker-hardware-v1',
        })) as { project: { templateId?: string } };
        assert.equal(appliedBlank.project.templateId, 'maker-hardware-v1');
      } finally {
        rmSync(outsideRoot, { recursive: true, force: true });
        rmSync(symProjRoot, { recursive: true, force: true });
      }
    } finally {
      projects.closeWatchers();
      store.close();
      rmSync(root, { recursive: true, force: true });
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });
});
