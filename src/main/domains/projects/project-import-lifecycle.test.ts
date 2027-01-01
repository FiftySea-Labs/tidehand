import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { PROJECT_IMPORT_LIFECYCLE_CAPABILITY } from '@tidehand/remote-protocol';
import { HostError, type Data, type Item, type Store } from '../../../shared/host';
import type { ProjectDirectoryInspectionResult, ProjectRecord } from '../../../shared/projects';
import { STORE_TABLES } from '../../../shared/store-tables';
import { createGlobalSearch } from '../global-search';
import { listBotConversations } from '../bots/list-sessions';
import { BASE_REMOTE_GATEWAY_CAPABILITIES } from '../../remote/gateway-capabilities';
import { createRemoteAclEnforcer, createRemoteAclStore } from '../../remote/acl';
import { projectRemoteResult } from '../../remote/projector';
import { createProjectsDomain } from './index';
import { listProjectPdfAnnotations, upsertProjectPdfAnnotation } from './pdf-annotations';
import { readProjectManifest } from './manifest';

const cleanupDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanupDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore best-effort cleanup errors.
    }
  }
});

function createMemoryStore(): Store {
  const tables = new Map<string, Map<string, Item>>();
  const ensure = (table: string) => {
    let m = tables.get(table);
    if (!m) {
      m = new Map();
      tables.set(table, m);
    }
    return m;
  };
  return {
    get<T extends Item>(table: string, id: string): T | undefined {
      return ensure(table).get(id) as T | undefined;
    },
    list<T extends Item>(table: string): T[] {
      return [...ensure(table).values()] as T[];
    },
    put<T extends Item>(table: string, item: T): T {
      ensure(table).set(item.id, structuredClone(item));
      return item;
    },
    remove(table: string, id: string): void {
      ensure(table).delete(id);
    },
    transaction<T>(fn: () => T): T {
      return fn();
    },
    searchGlobal(query: string, limit = 40) {
      const lower = query.toLowerCase();
      const hits: Array<{ scope: string; id: string; body: Item }> = [];
      for (const [scope, map] of tables.entries()) {
        for (const [id, body] of map.entries()) {
          if (JSON.stringify(body).toLowerCase().includes(lower)) {
            hits.push({ scope, id, body });
            if (hits.length >= limit) return hits;
          }
        }
      }
      return hits;
    },
  };
}

describe('Project smart import, archive recovery, asset reclaim, and privacy hardening', () => {
  it('inspects new, active_bound, archived_bound, and existing_project directories and enforces owner-only access', async () => {
    const dataRoot = makeTempDir('th-import-data-');
    const projDir = makeTempDir('th-import-proj-');
    writeFileSync(join(projDir, 'notes.md'), '# Original notes\n', 'utf8');

    const store = createMemoryStore();
    store.put(STORE_TABLES.bots, { id: 'bot_lead', name: 'Lead Bot', archived: false });
    const projects = createProjectsDomain(store, { dataRoot });

    assert.equal(BASE_REMOTE_GATEWAY_CAPABILITIES.includes(PROJECT_IMPORT_LIFECYCLE_CAPABILITY), true);

    // 1. Fresh folder
    const fresh = projects.handlers['projects.inspectDirectory']!({
      rootPath: projDir,
    }) as ProjectDirectoryInspectionResult;
    assert.equal(fresh.kind, 'new_folder');
    assert.equal(fresh.hasManifest, false);

    // 2. Non-owner is strictly blocked
    assert.throws(
      () =>
        projects.handlers['projects.inspectDirectory']!({
          rootPath: projDir,
          origin: { principalId: 'member_1', source: 'remote' },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'FORBIDDEN',
    );

    // 3. Create with investing-v1 pack -> inspect returns active_bound
    const created = projects.createProject({
      name: 'Alpha Research',
      rootPath: projDir,
      leadBotId: 'bot_lead',
      icon: 'book',
      color: 'indigo',
      templateId: 'investing-v1',
      privacyIsolated: true,
    });
    const activeInspect = projects.handlers['projects.inspectDirectory']!({
      rootPath: projDir,
    }) as ProjectDirectoryInspectionResult;
    assert.equal(activeInspect.kind, 'active_bound');
    assert.equal(activeInspect.boundProject?.id, created.id);

    // 4. Archive -> inspect returns archived_bound, and projects.create refuses duplicate with PROJECT_ROOT_ARCHIVED
    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-arch-1',
      botId: 'bot_lead',
      projectId: created.id,
      privacyIsolated: true,
      title: 'Archived chat',
      archived: false,
      createdAt: 100,
      updatedAt: 200,
    });
    projects.handlers['projects.archive']!({ projectId: created.id, archived: true });

    const archivedInspect = projects.handlers['projects.inspectDirectory']!({
      rootPath: projDir,
    }) as ProjectDirectoryInspectionResult;
    assert.equal(archivedInspect.kind, 'archived_bound');
    assert.equal(archivedInspect.boundProject?.id, created.id);
    assert.equal(archivedInspect.boundProject?.archived, true);
    assert.equal(archivedInspect.boundProject?.conversationCount, 1);

    assert.throws(
      () => projects.createProject({ name: 'Dup Attempt', rootPath: projDir, leadBotId: 'bot_lead' }),
      (err: unknown) =>
        err instanceof HostError &&
        err.code === 'PROJECT_ROOT_ARCHIVED' &&
        (err.details as Data)?.existingProjectId === created.id,
    );

    // Unarchive restores cleanly
    const restored = projects.handlers['projects.archive']!({
      projectId: created.id,
      archived: false,
    }) as { project: ProjectRecord };
    assert.equal(restored.project.archived, false);
  });

  it('reclaims historical bot/group conversations and PDF annotations on re-import without duplicating Flows or drifting manifest', async () => {
    const dataRoot = makeTempDir('th-reclaim-data-');
    const projDir = makeTempDir('th-reclaim-proj-');
    const pdfPath = join(projDir, 'report.pdf');
    writeFileSync(pdfPath, '%PDF-1.4\n%fake-pdf-content\n', 'utf8');

    const store = createMemoryStore();
    store.put(STORE_TABLES.bots, { id: 'bot_lead', name: 'Research Lead', archived: false });
    store.put(STORE_TABLES.bots, { id: 'bot_peer', name: 'Quant Peer', archived: false });
    store.put(STORE_TABLES.group_chats, {
      id: 'gc_1',
      name: 'Research Desk',
      memberBotIds: ['bot_lead', 'bot_peer'],
      archived: false,
    });

    const projects = createProjectsDomain(store, { dataRoot });
    const created = projects.createProject({
      name: 'Alpha Desk',
      rootPath: projDir,
      leadBotId: 'bot_lead',
      memberBotIds: ['bot_peer'],
      groupChatIds: ['gc_1'],
      icon: 'book',
      color: 'indigo',
      templateId: 'investing-v1',
      privacyIsolated: true,
    });
    const initialFlowCount = store.list(STORE_TABLES.flows).length;

    // Seed 1:1 bot session, group session, and host-local PDF highlight annotation
    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-1',
      botId: 'bot_lead',
      projectId: created.id,
      title: 'Earnings Deep Dive',
      archived: false,
      createdAt: 1000,
      updatedAt: 2000,
    });
    store.put(STORE_TABLES.group_sessions, {
      id: 'gsess-1',
      groupChatId: 'gc_1',
      projectId: created.id,
      title: 'Team Sync',
      archived: false,
      createdAt: 1000,
      updatedAt: 2500,
    });
    upsertProjectPdfAnnotation({
      dataRoot,
      project: created,
      relPath: 'report.pdf',
      annotation: {
        page: 1,
        color: 'amber',
        rects: [{ x: 0.1, y: 0.2, w: 0.3, h: 0.05 }],
        quote: 'Key revenue driver',
        note: 'Check Q4 margin',
      },
      nowMs: 3000,
    });

    // Remove project keeping `.tidehand/` metadata
    const delRes = await projects.deleteProject({ projectId: created.id, removeMetadataDir: false });
    assert.equal(delRes.deleted, true);
    assert.equal(delRes.metadataRemoved, false);
    assert.ok(store.get(STORE_TABLES.project_removal_tombstones, created.id));

    // P0 Privacy check: orphaned sessions from the removed privacyIsolated project MUST NOT leak
    // into unscoped conversations.list or search.global!
    const botConvs = listBotConversations(
      { store, assertBotExists: () => ({ id: 'bot_lead' }) },
      { botId: 'bot_lead', includeArchived: true },
    );
    assert.equal(
      botConvs.some((s) => s.id === 'sess-1'),
      false,
    );

    store.put(STORE_TABLES.messages, {
      id: 'msg-secret-1',
      botId: 'bot_lead',
      sessionId: 'sess-1',
      role: 'user',
      text: 'top-secret-alpha-thesis',
      createdAt: 2100,
    });
    const search = createGlobalSearch(store);
    const searchRes = search.handlers['search.global']!({ query: 'top-secret-alpha-thesis' }) as {
      items: Array<{ id: string }>;
    };
    assert.equal(searchRes.items.length, 0);

    // Inspect directory now detects existing_project + reclaimable counts + previous lead BOT
    const inspected = projects.handlers['projects.inspectDirectory']!({
      rootPath: projDir,
    }) as ProjectDirectoryInspectionResult;
    assert.equal(inspected.kind, 'existing_project');
    assert.equal(inspected.hasManifest, true);
    assert.equal(inspected.manifestPreview?.name, 'Alpha Desk');
    assert.equal(inspected.manifestPreview?.icon, 'book');
    assert.equal(inspected.manifestPreview?.color, 'indigo');
    assert.equal(inspected.manifestPreview?.privacyIsolated, true);
    assert.equal(inspected.reclaimable?.previousLeadBotId, 'bot_lead');
    assert.equal(inspected.reclaimable?.previousLeadBotExists, true);
    assert.equal(inspected.reclaimable?.conversationCount, 2);
    assert.equal(inspected.reclaimable?.pdfAnnotationFilesCount, 1);

    // Re-import with updated name & reclaimHistory: true
    const importedRes = projects.handlers['projects.create']!({
      name: 'Alpha Desk v2',
      rootPath: projDir,
      leadBotId: 'bot_lead',
      icon: 'sparkles',
      color: 'teal',
      privacyIsolated: true,
      mode: 'import',
      reclaimHistory: true,
    }) as { project: ProjectRecord; reclaimed?: { conversations: number; pdfAnnotationFiles: number } };

    assert.notEqual(importedRes.project.id, created.id);
    assert.equal(importedRes.project.name, 'Alpha Desk v2');
    assert.equal(importedRes.project.templateId, 'investing-v1');
    assert.equal(importedRes.project.privacyIsolated, true);
    assert.deepEqual(importedRes.reclaimed, { conversations: 2, pdfAnnotationFiles: 1 });

    // Zero duplicate Flows generated on import
    assert.equal(store.list(STORE_TABLES.flows).length, initialFlowCount);

    // Manifest on disk is atomically synced (zero DB-vs-manifest drift)
    const manifestAfter = readProjectManifest(projDir);
    assert.equal(manifestAfter.data?.name, 'Alpha Desk v2');
    assert.equal(manifestAfter.data?.icon, 'sparkles');
    assert.equal(manifestAfter.data?.color, 'teal');
    assert.equal(manifestAfter.data?.privacyIsolated, true);

    // Tombstone consumed; conversations & PDF annotations rebound to new project
    assert.equal(store.get(STORE_TABLES.project_removal_tombstones, created.id), undefined);
    const convsAfter = projects.handlers['projects.conversations.list']!({
      projectId: importedRes.project.id,
    }) as { conversations: Array<{ sessionId: string }> };
    assert.deepEqual(convsAfter.conversations.map((c) => c.sessionId).sort(), ['gsess-1', 'sess-1']);

    const pdfAfter = listProjectPdfAnnotations({
      dataRoot,
      project: importedRes.project,
      relPath: 'report.pdf',
    });
    assert.equal(pdfAfter.annotations.length, 1);
    assert.equal(pdfAfter.annotations[0]?.quote, 'Key revenue driver');
  });

  it('hides legacy pre-upgrade orphaned project sessions, skips tombstone when removeMetadataDir=true, and enriches hostDirs.list & ACL', async () => {
    const homeDir = makeTempDir('th-hostdirs-home-');
    const dataRoot = makeTempDir('th-hostdirs-data-');
    const activeDir = join(homeDir, 'ActiveProj');
    const archivedDir = join(homeDir, 'ArchivedProj');
    const removedDir = join(homeDir, 'RemovedProj');
    mkdirSync(activeDir, { recursive: true });
    mkdirSync(archivedDir, { recursive: true });
    mkdirSync(removedDir, { recursive: true });

    const store = createMemoryStore();
    store.put(STORE_TABLES.bots, { id: 'bot_1', name: 'Helper', archived: false });
    const projects = createProjectsDomain(store, { dataRoot, homeDirOverride: homeDir });

    const pActive = projects.createProject({ name: 'Active', rootPath: activeDir, leadBotId: 'bot_1' });
    const pArchived = projects.createProject({ name: 'Archived One', rootPath: archivedDir, leadBotId: 'bot_1' });
    const pRemoved = projects.createProject({ name: 'Removed One', rootPath: removedDir, leadBotId: 'bot_1' });

    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-removed',
      botId: 'bot_1',
      projectId: pRemoved.id,
      title: 'Old work',
      archived: false,
      createdAt: 100,
      updatedAt: 200,
    });
    // Legacy orphaned session whose projectId no longer exists and has no privacyIsolated stamp
    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-legacy-orphan',
      botId: 'bot_1',
      projectId: 'prj_deleted_long_ago',
      title: 'Legacy orphan',
      archived: false,
      createdAt: 100,
      updatedAt: 200,
    });

    projects.handlers['projects.archive']!({ projectId: pArchived.id, archived: true });
    await projects.deleteProject({ projectId: pRemoved.id, removeMetadataDir: false });

    // Both removed-project session and legacy orphan session stay hidden from unscoped BOT list
    const visibleBotSessions = listBotConversations(
      { store, assertBotExists: () => ({ id: 'bot_1' }) },
      { botId: 'bot_1', includeArchived: true },
    );
    assert.equal(
      visibleBotSessions.some((s) => s.id === 'sess-removed'),
      false,
    );
    assert.equal(
      visibleBotSessions.some((s) => s.id === 'sess-legacy-orphan'),
      false,
    );

    // hostDirs.list enriches archived + existing manifest + reclaimable count and survives projectRemoteResult
    const rawHostDirs = projects.handlers['projects.hostDirs.list']!({ path: homeDir }) as {
      entries: Array<Record<string, unknown>>;
    };
    const projectedHostDirs = projectRemoteResult('projects.hostDirs.list', rawHostDirs) as {
      entries: Array<Record<string, unknown>>;
    };
    const byName = new Map(projectedHostDirs.entries.map((e) => [String(e.name), e]));
    assert.equal(byName.get('ActiveProj')?.alreadyBoundProjectId, pActive.id);
    assert.equal(byName.get('ActiveProj')?.canBind, false);
    assert.equal(byName.get('ArchivedProj')?.archivedProjectId, pArchived.id);
    assert.equal(byName.get('ArchivedProj')?.archivedProjectName, 'Archived One');
    assert.equal(byName.get('ArchivedProj')?.canBind, false);
    assert.equal(byName.get('RemovedProj')?.hasTidehandManifest, true);
    assert.equal(byName.get('RemovedProj')?.manifestName, 'Removed One');
    assert.equal(byName.get('RemovedProj')?.reclaimableConversationCount, 1);
    assert.equal(byName.get('RemovedProj')?.canBind, true);

    // ACL filter: collaborator cannot see archived projects, manager CAN see archived projects
    const aclStore = createRemoteAclStore(store);
    const enforcer = createRemoteAclEnforcer({ store, aclStore });
    const collab = aclStore.savePrincipal({
      displayName: 'Collab',
      preset: 'custom',
      bots: { grants: { bot_1: 'chat_isolated' } },
      groups: { grants: {} },
      flows: { grants: {}, canToggleSchedules: false },
      projects: { grants: { [pActive.id]: 'collaborate', [pArchived.id]: 'collaborate' } },
      capabilities: {},
      notifications: {},
    });
    const manager = aclStore.savePrincipal({
      displayName: 'Manager',
      preset: 'custom',
      bots: { grants: { bot_1: 'chat_isolated' } },
      groups: { grants: {} },
      flows: { grants: {}, canToggleSchedules: false },
      projects: { grants: { [pActive.id]: 'manage', [pArchived.id]: 'manage' } },
      capabilities: { entityManagement: { projects: true } },
      notifications: {},
    });

    const fullList = projects.handlers['projects.list']!({ includeArchived: true });
    const collabFiltered = enforcer.filterRpcResult(
      aclStore.resolvePolicy(collab.id),
      'projects.list',
      { includeArchived: true },
      fullList,
    ) as { projects: Array<{ id: string }> };
    const managerFiltered = enforcer.filterRpcResult(
      aclStore.resolvePolicy(manager.id),
      'projects.list',
      { includeArchived: true },
      fullList,
    ) as { projects: Array<{ id: string }> };

    assert.deepEqual(
      collabFiltered.projects.map((p) => p.id),
      [pActive.id],
    );
    assert.deepEqual(managerFiltered.projects.map((p) => p.id).sort(), [pActive.id, pArchived.id].sort());

    // Full metadata wipe does not record a reclaimable tombstone
    const wipeDir = makeTempDir('th-wipe-proj-');
    const pWipe = projects.createProject({ name: 'Wipe Me', rootPath: wipeDir, leadBotId: 'bot_1' });
    await projects.deleteProject({ projectId: pWipe.id, removeMetadataDir: true });
    assert.equal(existsSync(join(wipeDir, '.tidehand')), false);
    assert.equal(store.get(STORE_TABLES.project_removal_tombstones, pWipe.id), undefined);
  });
});
