import assert from 'node:assert/strict';
import test from 'node:test';
import type { EffectiveAclView, RemoteRpcClient } from '@tidehand/remote-protocol';
import { cachePinnedProjectFile, clearPinnedProjectFileCache, readCachedPinnedProjectFile } from './offlineCache';
import {
  approveRemoteProjectAutomation,
  canEditProjectRemotely,
  hostSupportsProjects,
  hostSupportsProjectsV2,
  listRemoteProjects,
  PROJECTS_CAPABILITY,
  PROJECTS_V2_CAPABILITY,
  readRemoteProjectFile,
  searchRemoteProject,
  updateRemoteProjectFrontmatter,
  writeRemoteProjectFile,
} from './projectClient';
import { MOBILE_REMOTE_CAPABILITIES } from '../../transport/connectHost';

test('mobile project client gates on projects-v1 capability, evaluates remote edit ACL, and forwards expectedSha256', async () => {
  assert.equal(hostSupportsProjects([]), false);
  assert.equal(hostSupportsProjects([PROJECTS_CAPABILITY]), true);

  const ownerAcl = { isOwner: true } as EffectiveAclView;
  const memberAcl = { isOwner: false } as EffectiveAclView;
  assert.equal(canEditProjectRemotely(ownerAcl, 'view_only'), true);
  assert.equal(canEditProjectRemotely(memberAcl, 'view_only'), false);
  assert.equal(canEditProjectRemotely(memberAcl, 'collaborate'), true);

  const calls: Array<{ action: string; input: unknown }> = [];
  const fakeRpc = {
    invoke: async (action: string, input: unknown) => {
      calls.push({ action, input });
      if (action === 'projects.list')
        return { projects: [{ id: 'prj_1', name: 'Investing', folderLabel: 'Investing' }] };
      if (action === 'projects.files.read') return { relPath: 'thesis.md', sha256: 'sha-1', content: '# Thesis' };
      if (action === 'projects.files.write') return { relPath: 'thesis.md', sha256: 'sha-2', bytes: 12, mtimeMs: 1 };
      return { ok: true };
    },
  } as unknown as RemoteRpcClient;

  await assert.rejects(() => listRemoteProjects(fakeRpc, new Set()), { code: 'CAPABILITY_UNSUPPORTED' });

  const list = await listRemoteProjects(fakeRpc, new Set([PROJECTS_CAPABILITY]));
  assert.equal(list.length, 1);
  assert.equal(list[0]?.name, 'Investing');

  const read = await readRemoteProjectFile(fakeRpc, [PROJECTS_CAPABILITY], 'prj_1', 'thesis.md');
  assert.equal(read.sha256, 'sha-1');

  const write = await writeRemoteProjectFile(fakeRpc, [PROJECTS_CAPABILITY], {
    projectId: 'prj_1',
    relPath: 'thesis.md',
    content: '# Updated',
    expectedSha256: 'sha-1',
  });
  assert.equal(write.sha256, 'sha-2');

  await approveRemoteProjectAutomation(fakeRpc, [PROJECTS_CAPABILITY], {
    projectId: 'prj_1',
    key: 'premarket',
    sha256: 'abc123',
  });

  assert.deepEqual(
    calls.map((c) => c.action),
    ['projects.list', 'projects.files.read', 'projects.files.write', 'projects.automations.approve'],
  );

  assert.equal(MOBILE_REMOTE_CAPABILITIES.includes(PROJECTS_CAPABILITY), true);
  assert.equal(MOBILE_REMOTE_CAPABILITIES.includes(PROJECTS_V2_CAPABILITY), true);
  assert.equal(hostSupportsProjectsV2(new Set([PROJECTS_CAPABILITY, PROJECTS_V2_CAPABILITY])), true);
  assert.equal(hostSupportsProjectsV2(new Set([PROJECTS_CAPABILITY])), false);
  await assert.rejects(
    () => searchRemoteProject(fakeRpc, new Set([PROJECTS_CAPABILITY]), { projectId: 'prj_1', query: 'tag:AI' }),
    { code: 'CAPABILITY_UNSUPPORTED' },
  );
  await searchRemoteProject(fakeRpc, new Set([PROJECTS_CAPABILITY, PROJECTS_V2_CAPABILITY]), {
    projectId: 'prj_1',
    query: 'tag:AI',
  });
  await updateRemoteProjectFrontmatter(fakeRpc, [PROJECTS_CAPABILITY, PROJECTS_V2_CAPABILITY], {
    projectId: 'prj_1',
    relPath: 'thesis.md',
    patch: { status: 'holding' },
    expectedSha256: 'sha-2',
  });

  cachePinnedProjectFile('host-a', 'prj_1', {
    relPath: '02-Targets/NVDA.md',
    name: 'NVDA.md',
    ext: '.md',
    size: 20,
    mtimeMs: 123,
    content: '# NVDA\nCached offline',
    capability: { relPath: '02-Targets/NVDA.md', tier: 'editable', editable: true, aiReadOnly: false },
  });
  assert.equal(readCachedPinnedProjectFile('host-a', 'prj_1', '02-Targets/NVDA.md')?.content, '# NVDA\nCached offline');
  assert.equal(readCachedPinnedProjectFile('host-b', 'prj_1', '02-Targets/NVDA.md'), null);
  clearPinnedProjectFileCache('host-a');
  assert.equal(readCachedPinnedProjectFile('host-a', 'prj_1', '02-Targets/NVDA.md'), null);
});
