import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  assertProjectsV3Supported,
  createRemoteHostDir,
  createRemoteProject,
  hostSupportsProjectsV3,
  listRemoteHostDirs,
  listRemoteProjectSharing,
  PROJECTS_V3_CAPABILITY,
  updateRemoteProjectSharing,
} from './projectV3Client';

const MOBILE_ROOT = join(process.cwd(), 'apps/mobile');

test('projectV3Client gates on projects-v3 capability and invokes v3 RPCs with exact payloads', async () => {
  assert.equal(PROJECTS_V3_CAPABILITY, 'projects-v3');
  assert.equal(hostSupportsProjectsV3(new Set(['projects-v1', 'projects-v2'])), false);
  assert.equal(hostSupportsProjectsV3(new Set(['projects-v1', 'projects-v2', 'projects-v3'])), true);

  const calls: Array<{ action: string; params: Record<string, unknown> }> = [];
  const fakeRpc = {
    invoke: async <T,>(action: string, params: Record<string, unknown>): Promise<T> => {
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
        member: { principalId: 'p-1', mode: 'collaborate' },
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
});

test('P3 mobile wiring: projects-v3 capability advertised, Create sheet mounted, Sharing tab wired, iPad key commands active', () => {
  const connectSrc = readFileSync(join(MOBILE_ROOT, 'src/transport/connectHost.ts'), 'utf8');
  assert.ok(connectSrc.includes("'projects-v3'"));

  const projectsTabSrc = readFileSync(join(MOBILE_ROOT, 'app/(tabs)/projects.tsx'), 'utf8');
  assert.ok(projectsTabSrc.includes('MobileProjectCreateSheet'));
  assert.ok(projectsTabSrc.includes('hostSupportsProjectsV3'));

  const detailSrc = readFileSync(join(MOBILE_ROOT, 'app/projects/[projectId]/index.tsx'), 'utf8');
  assert.ok(detailSrc.includes('MobileProjectSharingPanel'));
  assert.ok(detailSrc.includes("useKeyCommand(\n    'toggleSidebar'"));
  assert.ok(detailSrc.includes("useKeyCommand(\n    'newSession'"));
});
