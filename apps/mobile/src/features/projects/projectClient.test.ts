import assert from 'node:assert/strict';
import test from 'node:test';
import type { EffectiveAclView, KeyValueStorage, RemoteRpcClient } from '@tidehand/remote-protocol';
import { WorkspaceFrameCache } from '@tidehand/remote-protocol';
import { cachePinnedProjectFile, clearPinnedProjectFileCache, readCachedPinnedProjectFile } from './offlineCache';
import {
  approveRemoteProjectAutomation,
  canEditProjectRemotely,
  evaluateLocalProjectCrossTopicNudge,
  evaluateRemoteProjectCrossTopicNudge,
  hostSupportsProjects,
  hostSupportsProjectsV2,
  listRemoteProjects,
  PROJECTS_CAPABILITY,
  PROJECTS_V2_CAPABILITY,
  patchRemoteProjectFrontmatter,
  readRemoteProjectFile,
  searchRemoteProject,
  updateRemoteProjectFrontmatter,
  uploadRemoteProjectFile,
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
  await patchRemoteProjectFrontmatter(fakeRpc, [PROJECTS_CAPABILITY], {
    projectId: 'prj_1',
    relPath: 'thesis.md',
    patch: { status: 'watching' },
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

test('mobile project cross-topic nudge matches host heuristic and falls back locally when offline', async () => {
  const localHit = evaluateLocalProjectCrossTopicNudge({
    sessionReferencedRelPaths: ['02-Targets/NVDA/thesis.md', '02-Targets/NVDA/q3.pdf'],
    turnCount: 5,
    openedFileRelPath: '02-Targets/TSM/notes.md',
  });
  assert.equal(localHit.shouldNudge, true);
  assert.equal(localHit.currentFocusDir, '02-Targets/NVDA');
  assert.equal(localHit.newTargetDir, '02-Targets/TSM');

  const localSameDir = evaluateLocalProjectCrossTopicNudge({
    sessionReferencedRelPaths: ['02-Targets/NVDA/thesis.md'],
    turnCount: 5,
    openedFileRelPath: '02-Targets/NVDA/q4.md',
  });
  assert.equal(localSameDir.shouldNudge, false);

  const offlineFallback = await evaluateRemoteProjectCrossTopicNudge(null, [], {
    sessionReferencedRelPaths: ['02-Targets/NVDA/thesis.md'],
    turnCount: 4,
    openedFileRelPath: '02-Targets/TSM/notes.md',
  });
  assert.equal(offlineFallback.shouldNudge, true);
  assert.equal(offlineFallback.newTargetDir, '02-Targets/TSM');

  const rpcCalls: string[] = [];
  const fakeRpc = {
    invoke: async (action: string) => {
      rpcCalls.push(action);
      return { shouldNudge: true, currentFocusDir: '02-Targets/NVDA', newTargetDir: '02-Targets/AAPL' };
    },
  } as unknown as RemoteRpcClient;
  const remoteRes = await evaluateRemoteProjectCrossTopicNudge(fakeRpc, [PROJECTS_CAPABILITY], {
    sessionReferencedRelPaths: ['02-Targets/NVDA/thesis.md'],
    turnCount: 6,
    openedFileRelPath: '02-Targets/AAPL/thesis.md',
  });
  assert.deepEqual(rpcCalls, ['projects.conversations.evaluateNudge']);
  assert.equal(remoteRes.newTargetDir, '02-Targets/AAPL');
});

test('uploadRemoteProjectFile streams chunked project upload and commits via projects.files.commitUpload', async () => {
  const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
  let sentChunks = 0;

  const fakeRpc = {
    invoke: async (action: string, input: Record<string, unknown>) => {
      calls.push({ action, input });
      if (action === 'remote.transferInit') {
        return { transferId: 'tr-prj-1', chunkSize: 256 * 1024, totalChunks: 1, resumeFromIndex: 0 };
      }
      if (action === 'projects.files.commitUpload') {
        return { relPath: 'report.pdf', size: 11, sha256: 'abc', sessionId: 'sess-1' };
      }
      return {};
    },
    sendBulkChunk: (
      chunk: { transferId: string; index: number },
      onAck: (ack: { kind: 'bulk.ack'; transferId: string; receivedIndex: number; ok: boolean }) => void,
    ) => {
      sentChunks += 1;
      onAck({ kind: 'bulk.ack', transferId: chunk.transferId, receivedIndex: chunk.index, ok: true });
    },
    clearBulkListener: () => {},
  } as unknown as RemoteRpcClient;

  const res = await uploadRemoteProjectFile(fakeRpc, [PROJECTS_CAPABILITY], {
    projectId: 'prj_1',
    name: 'report.pdf',
    mimeType: 'application/pdf',
    bytes: new TextEncoder().encode('hello world'),
    targetRelDir: '',
    autoTriggerLeadBot: true,
    note: 'Summarize key numbers',
  });

  assert.equal(sentChunks, 1);
  assert.equal(res.relPath, 'report.pdf');
  assert.equal(res.sessionId, 'sess-1');
  assert.equal(calls[0]?.action, 'remote.transferInit');
  assert.deepEqual(calls[0]?.input.owner, { kind: 'project', id: 'prj_1' });
  assert.equal(calls[1]?.action, 'projects.files.commitUpload');
  assert.equal(calls[1]?.input.targetRelDir, '');
  assert.equal(calls[1]?.input.autoTriggerLeadBot, true);
  assert.equal(calls[1]?.input.note, 'Summarize key numbers');
});

test('WorkspaceFrameCache persists and hydrates Tier-1 project skeletons including inboxDir', async () => {
  const map = new Map<string, string>();
  const storage: KeyValueStorage = {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
  const cache = new WorkspaceFrameCache(storage);
  await cache.saveSkeleton('host-1', {
    projects: [
      {
        id: 'prj-root',
        version: 1,
        name: 'General',
        folderLabel: 'General',
        leadBotId: 'bot-1',
        memberBotIds: ['bot-1'],
        groupChatIds: [],
        flowIds: [],
        lastActivityAt: 1000,
        remoteGrantMode: 'collaborate',
      },
      {
        id: 'prj-invest',
        version: 2,
        name: 'Investing',
        folderLabel: 'Investing',
        leadBotId: 'bot-1',
        memberBotIds: ['bot-1'],
        groupChatIds: [],
        flowIds: [],
        lastActivityAt: 2000,
        inboxDir: '00-Inbox',
        remoteGrantMode: 'manage',
      },
    ],
  });

  const fast = cache.readSkeletonFastSync('host-1');
  assert.equal(fast?.projects?.length, 2);
  assert.equal(fast?.projects?.[0]?.inboxDir, undefined);
  assert.equal(fast?.projects?.[1]?.inboxDir, '00-Inbox');
});
