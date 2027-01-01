import assert from 'node:assert/strict';
import test from 'node:test';
import { MOBILE_REMOTE_CAPABILITIES } from '../../transport/connectHost';
import {
  assertProjectsV3Supported,
  createRemoteHostDir,
  createRemoteProject,
  hostSupportsProjectImportLifecycle,
  hostSupportsProjectsV3,
  inspectRemoteProjectDirectory,
  listRemoteHostDirs,
  listRemoteProjectSharing,
  listRemoteProjectTemplates,
  PROJECT_IMPORT_CAPABILITY,
  PROJECTS_V3_CAPABILITY,
  updateRemoteProjectSharing,
} from './projectV3Client';
import { listRemoteProjects } from './projectClient';

test('projectV3Client gates on projects-v3 capability and invokes v3 RPCs with exact payloads', async () => {
  assert.equal(PROJECTS_V3_CAPABILITY, 'projects-v3');
  assert.equal(hostSupportsProjectsV3(new Set(['projects-v1', 'projects-v2'])), false);
  assert.equal(hostSupportsProjectsV3(new Set(['projects-v1', 'projects-v2', 'projects-v3'])), true);
  assert.equal(hostSupportsProjectsV3(['projects-v1', 'projects-v2', 'projects-v3']), true);

  const calls: Array<{ action: string; params: Record<string, unknown> }> = [];
  const fakeRpc = {
    invoke: async <T>(action: string, params: Record<string, unknown>): Promise<T> => {
      calls.push({ action, params });
      return {
        currentPath: '/Users/me',
        parentPath: null,
        canBindCurrent: false,
        roots: [],
        entries: [],
        entry: { name: 'NewProj', path: '/Users/me/NewProj', hasGit: false, isObsidian: false, canBind: true },
        project: { id: 'prj-new', name: 'NewProj' },
        projectId: 'prj-new',
        members: [],
        member: { principalId: 'p-1', mode: 'collaborate', version: 3 },
      } as unknown as T;
    },
  };

  assert.throws(() => assertProjectsV3Supported(fakeRpc as never, new Set(['projects-v1', 'projects-v2'])));

  const v3Caps = new Set(['projects-v1', 'projects-v2', 'projects-v3']);
  await listRemoteHostDirs(fakeRpc as never, v3Caps, { path: '/Users/me/Documents' });
  await createRemoteHostDir(fakeRpc as never, v3Caps, { parentPath: '/Users/me/Documents', name: 'NewProj' });
  await createRemoteProject(fakeRpc as never, v3Caps, {
    name: 'NewProj',
    rootPath: '/Users/me/Documents/NewProj',
    leadBotId: 'bot-1',
    templateId: 'investing-v1',
  });
  await listRemoteProjectSharing(fakeRpc as never, v3Caps, 'prj-new');
  await updateRemoteProjectSharing(fakeRpc as never, v3Caps, {
    projectId: 'prj-new',
    principalId: 'p-1',
    expectedVersion: 2,
    mode: 'collaborate',
    conversationMode: 'shared',
    excludedSubdirs: ['99-Private'],
    syncBaseExecutors: true,
  });

  assert.deepEqual(
    calls.map((c) => c.action),
    [
      'projects.hostDirs.list',
      'projects.hostDirs.create',
      'projects.create',
      'projects.sharing.list',
      'projects.sharing.update',
    ],
  );
  assert.equal(calls[4]?.params.expectedVersion, 2);
});

test('listRemoteProjectTemplates preserves scenario pack metadata fields', async () => {
  const fakeRpc = {
    invoke: async () => ({
      templates: [
        { id: 'blank', name: 'Blank', nameKey: 'presets.scenarioPack.blank.name', category: 'general' },
        {
          id: 'maker-hardware-v1',
          name: 'Hardware & 3D Printing',
          nameKey: 'presets.scenarioPack.maker.name',
          description: 'Maker workspace',
          descriptionKey: 'presets.scenarioPack.maker.description',
          category: 'maker',
          icon: 'cpu',
          color: 'amber',
          automationsCount: 1,
        },
      ],
    }),
  };
  const list = await listRemoteProjectTemplates(
    fakeRpc as never,
    new Set(['projects-v1', 'projects-v2', 'projects-v3']),
  );
  assert.equal(list.length, 2);
  assert.equal(list[1]?.id, 'maker-hardware-v1');
  assert.equal(list[1]?.nameKey, 'presets.scenarioPack.maker.name');
  assert.equal(list[1]?.descriptionKey, 'presets.scenarioPack.maker.description');
  assert.equal(list[1]?.icon, 'cpu');
  assert.equal(list[1]?.color, 'amber');
  assert.equal(list[1]?.automationsCount, 1);
});

test('project import lifecycle capability gates inspectDirectory, passes import/reclaim payload, and listRemoteProjects includes archived', async () => {
  assert.equal(PROJECT_IMPORT_CAPABILITY, 'project-import-lifecycle-v1');
  assert.equal((MOBILE_REMOTE_CAPABILITIES as readonly string[]).includes(PROJECT_IMPORT_CAPABILITY), true);
  assert.equal(hostSupportsProjectImportLifecycle(new Set(['projects-v3'])), false);
  assert.equal(hostSupportsProjectImportLifecycle(new Set(['projects-v3', PROJECT_IMPORT_CAPABILITY])), true);

  const calls: Array<{ action: string; params: Record<string, unknown> }> = [];
  const fakeRpc = {
    invoke: async <T>(action: string, params: Record<string, unknown>): Promise<T> => {
      calls.push({ action, params });
      if (action === 'projects.inspectDirectory') {
        return {
          kind: 'existing_project',
          rootPath: '/Users/me/Docs/Research',
          folderLabel: 'Research',
          hasManifest: true,
          memoryFileCount: 2,
          automationsCount: 1,
        } as unknown as T;
      }
      if (action === 'projects.list') {
        return { projects: [{ id: 'prj_arch', name: 'Old', archived: true }] } as unknown as T;
      }
      return {
        project: { id: 'prj_imported', name: 'Research' },
        reclaimed: { conversations: 3, pdfAnnotationFiles: 1 },
      } as unknown as T;
    },
  };

  // Legacy host without capability returns null without invoking RPC
  const legacyRes = await inspectRemoteProjectDirectory(
    fakeRpc as never,
    new Set(['projects-v1', 'projects-v3']),
    '/Users/me/Docs/Research',
  );
  assert.equal(legacyRes, null);
  assert.equal(calls.length, 0);

  const caps = new Set(['projects-v1', 'projects-v3', PROJECT_IMPORT_CAPABILITY]);
  const inspected = await inspectRemoteProjectDirectory(fakeRpc as never, caps, '/Users/me/Docs/Research');
  assert.equal(inspected?.kind, 'existing_project');

  const imported = await createRemoteProject(fakeRpc as never, caps, {
    name: 'Research',
    rootPath: '/Users/me/Docs/Research',
    leadBotId: 'bot-1',
    mode: 'import',
    reclaimHistory: true,
    privacyIsolated: true,
  });
  assert.equal(imported.reclaimed?.conversations, 3);

  const projects = await listRemoteProjects(fakeRpc as never, caps);
  assert.equal(projects.length, 1);
  assert.deepEqual(calls[2], { action: 'projects.list', params: { includeArchived: true } });
});
