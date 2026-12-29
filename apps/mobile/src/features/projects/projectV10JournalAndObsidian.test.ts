import assert from 'node:assert/strict';
import test from 'node:test';
import { MOBILE_REMOTE_CAPABILITIES } from '../../transport/connectHost';
import {
  hasProjectsV10Capability,
  isMobileProjectDailyNoteEnabled,
  openOrCreateRemoteProjectJournal,
  listRemoteProjectTasks,
  toggleRemoteProjectTask,
  getRemoteProjectFileContext,
} from './projectV10Client';
import { resolveQuickCaptureDailyNoteRelPath } from './quick-capture/quickCaptureActions';
import { resolveProjectQuickActionDispatch } from './useProjectQuickActions';

test('Mobile advertises projects-v10 capability and guards older hosts cleanly', async () => {
  assert.equal((MOBILE_REMOTE_CAPABILITIES as readonly string[]).includes('projects-v10'), true);
  assert.equal(hasProjectsV10Capability(new Set(['projects-v1', 'projects-v10'])), true);
  assert.equal(hasProjectsV10Capability(['projects-v1', 'projects-v9']), false);

  const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
  const fakeRpc = {
    invoke: async <T>(action: string, input: Record<string, unknown>): Promise<T> => {
      calls.push({ action, input });
      return { relPath: '01-Daily/2026/2026-12/2026-12-29.md', created: true, date: '2026-12-29' } as T;
    },
  };

  await assert.rejects(
    () => openOrCreateRemoteProjectJournal(fakeRpc as never, new Set(['projects-v9']), { projectId: 'p1' }),
    /HOST_UPGRADE_REQUIRED|projects-v10/,
  );

  const res = await openOrCreateRemoteProjectJournal(fakeRpc as never, new Set(['projects-v10']), {
    projectId: 'p1',
    date: '2026-12-29',
  });
  assert.equal(res.relPath, '01-Daily/2026/2026-12/2026-12-29.md');
  assert.equal(calls[0]?.action, 'projects.journal.openOrCreate');

  await listRemoteProjectTasks(fakeRpc as never, new Set(['projects-v10']), { projectId: 'p1', status: 'open' });
  await toggleRemoteProjectTask(fakeRpc as never, new Set(['projects-v10']), {
    projectId: 'p1',
    relPath: 'Notes.md',
    lineNumber: 3,
    expectedChecked: false,
  });
  await getRemoteProjectFileContext(fakeRpc as never, new Set(['projects-v10']), {
    projectId: 'p1',
    relPath: 'Notes.md',
  });
  assert.deepEqual(
    calls.map((c) => c.action),
    ['projects.journal.openOrCreate', 'projects.tasks.list', 'projects.tasks.toggle', 'projects.files.context'],
  );
});

test('Mobile dailyNote toggle semantics, custom daily path resolution, and quick action template forwarding', () => {
  assert.equal(isMobileProjectDailyNoteEnabled(undefined), false);
  assert.equal(isMobileProjectDailyNoteEnabled({ enabled: false, pathTemplate: 'Daily/{{YYYY-MM-DD}}.md' }), false);
  assert.equal(isMobileProjectDailyNoteEnabled({ enabled: true, pathTemplate: '' }), true);
  assert.equal(isMobileProjectDailyNoteEnabled({ pathTemplate: 'Daily/{{YYYY-MM-DD}}.md' }), true);

  const sampleDate = new Date(2026, 11, 29, 9, 0, 0);
  assert.equal(
    resolveQuickCaptureDailyNoteRelPath(sampleDate, 'Journal/{{YYYY}}/{{YYYY-MM-DD}}'),
    'Journal/2026/2026-12-29.md',
  );
  assert.equal(resolveQuickCaptureDailyNoteRelPath(sampleDate), '01-Daily/2026/2026-12/2026-12-29.md');

  const dispatched = resolveProjectQuickActionDispatch({
    action: {
      id: 'open-today-journal',
      label: "Today's journal",
      kind: 'capture_modal',
      targetDir: '01-Daily',
      templateId: 'daily-journal',
      captureMode: 'append_daily',
      targetPathTemplate: 'Journal/{{YYYY-MM-DD}}.md',
    },
    leadBotId: 'bot1',
    boundGroupChats: [],
    boundFlows: [],
  });
  assert.deepEqual(dispatched, {
    type: 'open_capture',
    title: "Today's journal",
    targetDir: '01-Daily',
    templateId: 'daily-journal',
    captureMode: 'append_daily',
    targetPathTemplate: 'Journal/{{YYYY-MM-DD}}.md',
  });
});
