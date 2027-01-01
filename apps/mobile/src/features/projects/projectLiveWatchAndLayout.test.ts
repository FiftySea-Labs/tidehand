import assert from 'node:assert/strict';
import test from 'node:test';
import type { EffectiveAclView } from '@tidehand/remote-protocol';
import { handleHostStatusTopicEvent } from '../../context/remote-app/hostTopicHandlers';
import { makeProjectFsEventKey, resetAllRemoteStores, useRosterStore } from '../../stores/remoteStores';
import {
  filterProjectQuickActionsByAcl,
  resolveMobileProjectPermissions,
  resolvePadProjectGeometry,
} from './projectLayoutAndAcl';
import { formatProjectWikiLinksForPreview, stripProjectFrontmatter } from './projectMarkdownHelpers';
import { mountProjectWatchLifecycle, type ProjectWatchHandle } from './useProjectLiveWatch';

test('mountProjectWatchLifecycle releases watchId across 10 cycles and handles unmount-before-resolve race', async () => {
  const activeWatchIds = new Set<string>();
  let nextId = 1;

  const startWatch = async (projectId: string): Promise<ProjectWatchHandle> => {
    assert.ok(activeWatchIds.size < 6, 'Active watcher count must never exceed host MAX_WATCHES_PER_PRINCIPAL=6');
    const watchId = `w_${projectId}_${nextId++}`;
    activeWatchIds.add(watchId);
    return {
      watchId,
      active: true,
      stop: async () => {
        activeWatchIds.delete(watchId);
      },
    };
  };

  for (let i = 0; i < 10; i++) {
    const cleanup = mountProjectWatchLifecycle({ projectId: 'prj-1', startProjectWatch: startWatch });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(activeWatchIds.size, 1);
    cleanup();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(activeWatchIds.size, 0);
  }

  // Unmount BEFORE startProjectWatch resolves must still call stop() immediately upon resolution
  let resolveDeferred!: (handle: ProjectWatchHandle) => void;
  let stoppedLate = false;
  const cleanupEarly = mountProjectWatchLifecycle({
    projectId: 'prj-race',
    startProjectWatch: () =>
      new Promise<ProjectWatchHandle>((resolve) => {
        resolveDeferred = resolve;
      }),
  });
  cleanupEarly();
  resolveDeferred({
    watchId: 'w_late',
    active: true,
    stop: async () => {
      stoppedLate = true;
    },
  });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(stoppedLate, true);
});

test('handleHostStatusTopicEvent records host-scoped project.fs_changed metadata and isolates hosts', () => {
  resetAllRemoteStores();
  const makeCtx = (hostId: string) =>
    ({
      hostId,
    }) as Parameters<typeof handleHostStatusTopicEvent>[0];

  const handledA = handleHostStatusTopicEvent(makeCtx('host-a'), {
    topic: 'project:prj-1:fs',
    type: 'project.fs_changed',
    payload: {
      projectId: 'prj-1',
      manifestChanged: true,
      automationsChanged: false,
      relPaths: ['PROJECT.md', 'notes/new.md'],
    },
  });
  assert.equal(handledA, true);

  handleHostStatusTopicEvent(makeCtx('host-b'), {
    topic: 'project:prj-1:fs',
    type: 'project.fs_changed',
    payload: {
      projectId: 'prj-1',
      manifestChanged: false,
      automationsChanged: true,
      relPaths: ['04-Research/report.pdf'],
    },
  });

  const events = useRosterStore.getState().projectFsEventsByKey;
  const evA = events[makeProjectFsEventKey('host-a', 'prj-1')];
  const evB = events[makeProjectFsEventKey('host-b', 'prj-1')];
  assert.equal(evA?.revision, 1);
  assert.equal(evA?.manifestChanged, true);
  assert.deepEqual(evA?.relPaths, ['PROJECT.md', 'notes/new.md']);
  assert.equal(evB?.revision, 1);
  assert.equal(evB?.automationsChanged, true);
  assert.deepEqual(evB?.relPaths, ['04-Research/report.pdf']);

  resetAllRemoteStores();
  assert.deepEqual(useRosterStore.getState().projectFsEventsByKey, {});
});

test('projectMarkdownHelpers strips frontmatter with BOM and preserves code blocks/spans in wiki-link formatting', () => {
  const md = [
    '\uFEFF--- ',
    'title: Thesis',
    '--- ',
    '',
    'See [[02-Thesis/NVDA|NVDA Core]] and `[[inline-code]]`.',
    '```ts',
    'const arr = [[1, 2], [3, 4]];',
    '```',
  ].join('\n');
  const stripped = stripProjectFrontmatter(md);
  assert.ok(stripped.startsWith('See [[02-Thesis/NVDA|NVDA Core]]'));
  const formatted = formatProjectWikiLinksForPreview(stripped);
  assert.ok(formatted.includes('See [NVDA Core](tidehand-wiki://02-Thesis%2FNVDA) and `[[inline-code]]`.'));
  assert.ok(formatted.includes('const arr = [[1, 2], [3, 4]];'));
});

test('resolvePadProjectGeometry and resolveMobileProjectPermissions handle iPad breakpoints and live view_only downgrade', () => {
  // iPad landscape vs portrait vs compact phone (documents default to full width until user invokes split chat)
  assert.deepEqual(resolvePadProjectGeometry(1366), {
    useWideSplit: true,
    padRailWidth: 264,
    padChatWidth: 356,
    shouldDefaultSplitChat: false,
  });
  assert.deepEqual(resolvePadProjectGeometry(1032), {
    useWideSplit: true,
    padRailWidth: 238,
    padChatWidth: 312,
    shouldDefaultSplitChat: false,
  });
  assert.equal(resolvePadProjectGeometry(402).useWideSplit, false);

  // Live ACL push downgrades project to view_only even while cached detail.remoteGrantMode is still collaborate
  const viewOnlyAcl = {
    isOwner: false,
    projectModes: { 'prj-1': 'view_only' },
  } as unknown as EffectiveAclView;
  const perms = resolveMobileProjectPermissions({
    projectId: 'prj-1',
    isOnline: true,
    effectiveAcl: viewOnlyAcl,
    detailGrantMode: 'collaborate',
  });
  assert.equal(perms.effectiveGrantMode, 'view_only');
  assert.equal(perms.canEdit, false);
  assert.equal(perms.canChat, false);
  assert.equal(perms.showSettings, true);

  const filtered = filterProjectQuickActionsByAcl(
    [
      { id: '1', label: 'Capture', kind: 'capture_modal' },
      { id: '2', label: 'Ask', kind: 'prompt_bot', promptTemplate: 'hi' },
      { id: '3', label: 'Run', kind: 'run_automation' },
    ],
    perms,
  );
  assert.equal(filtered.length, 0);
});
