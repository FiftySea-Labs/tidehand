import assert from 'node:assert/strict';
import test from 'node:test';
import {
  listRemoteProjectMemoryProposals,
  MOBILE_PROJECT_ICONS,
  MOBILE_PROJECT_TONES,
  PROJECT_MEMORY_HARD_CAP_BYTES,
  rebuildRemoteProjectIndex,
  resolveGlobalSearchProjectHref,
  utf8ByteLength,
} from './projectGovernanceClient';

test('projectGovernanceClient exposes 12 icons x 8 tones, accurate UTF-8 byte counts, and global search routing', () => {
  assert.equal(MOBILE_PROJECT_ICONS.length, 12);
  assert.equal(MOBILE_PROJECT_TONES.length, 8);
  assert.equal(PROJECT_MEMORY_HARD_CAP_BYTES, 6144);
  assert.equal(utf8ByteLength('abc'), 3);
  assert.equal(utf8ByteLength('中文'), 6);

  assert.equal(resolveGlobalSearchProjectHref({ kind: 'project', id: 'prj-1' }), '/projects/prj-1');
  assert.equal(
    resolveGlobalSearchProjectHref({
      kind: 'project_file',
      id: 'pf-1',
      projectId: 'prj-1',
      relPath: '02-Targets/NVDA.md',
    }),
    '/projects/prj-1?file=02-Targets%2FNVDA.md',
  );
  assert.equal(
    resolveGlobalSearchProjectHref({
      kind: 'project_file',
      id: 'pf-2',
      path: 'projects/prj-9?file=notes%2Freadme.md',
    }),
    '/projects/prj-9?file=notes%2Freadme.md',
  );
  assert.equal(resolveGlobalSearchProjectHref({ kind: 'bot', id: 'bot-1' }), null);
});

test('projectGovernanceClient matches real backend DTOs for memory proposals and index rebuild', async () => {
  const v2Caps = new Set(['projects-v1', 'projects-v2']);
  const fakeRpc = {
    invoke: async <T>(action: string): Promise<T> => {
      if (action === 'projects.memory.proposals.list') {
        return {
          proposals: [
            {
              id: 'pmp_1',
              projectId: 'prj-1',
              proposerBotId: 'bot-analyst',
              targetFileName: 'MEMORY.md',
              operation: 'append',
              proposedContent: '- Key thesis update',
              rationale: 'Updated Q4 guidance',
              status: 'pending',
              createdAt: 1700000000000,
            },
          ],
        } as unknown as T;
      }
      if (action === 'projects.index.rebuild') {
        return { indexedCount: 42, updatedCount: 5, removedCount: 1 } as unknown as T;
      }
      throw new Error(`Unexpected action ${action}`);
    },
  };

  const propRes = await listRemoteProjectMemoryProposals(fakeRpc as never, v2Caps, 'prj-1', 'pending');
  assert.equal(propRes.proposals[0]?.targetFileName, 'MEMORY.md');
  assert.equal(propRes.proposals[0]?.proposedContent, '- Key thesis update');
  assert.equal(propRes.proposals[0]?.proposerBotId, 'bot-analyst');

  const rebuildRes = await rebuildRemoteProjectIndex(fakeRpc as never, v2Caps, 'prj-1');
  assert.equal(rebuildRes.indexedCount, 42);
});
