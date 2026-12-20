import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  MOBILE_PROJECT_ICONS,
  MOBILE_PROJECT_TONES,
  PROJECT_MEMORY_HARD_CAP_BYTES,
  resolveGlobalSearchProjectHref,
  utf8ByteLength,
} from './projectGovernanceClient';

const MOBILE_ROOT = join(process.cwd(), 'apps/mobile');

test('projectGovernanceClient exposes 12 icons x 8 tones, accurate UTF-8 byte counts, and global search routing', () => {
  assert.equal(MOBILE_PROJECT_ICONS.length, 12);
  assert.equal(MOBILE_PROJECT_TONES.length, 8);
  assert.equal(PROJECT_MEMORY_HARD_CAP_BYTES, 6144);
  assert.equal(utf8ByteLength('abc'), 3);
  assert.equal(utf8ByteLength('中文'), 6);

  assert.equal(
    resolveGlobalSearchProjectHref({ kind: 'project', id: 'prj-1' }),
    '/projects/prj-1',
  );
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

test('P2 governance, automations, and global search wiring invariants hold', () => {
  const detailSrc = readFileSync(join(MOBILE_ROOT, 'app/projects/[projectId]/index.tsx'), 'utf8');
  assert.ok(detailSrc.includes('<MobileProjectSettingsSheet'));
  assert.ok(detailSrc.includes('<MobileProjectDirectoryPickerSheet'));
  assert.ok(detailSrc.includes('<FlowRunInputSheet'));
  assert.ok(detailSrc.includes('<ScheduleEditorModal'));
  assert.ok(detailSrc.includes('getProjectPropertiesSummary'));
  assert.ok(detailSrc.includes('initialFileParam'));

  const sheetsSrc = readFileSync(join(MOBILE_ROOT, 'src/features/projects/MobileProjectSheets.tsx'), 'utf8');
  assert.ok(sheetsSrc.includes("['thesis', 'mobile.projects.newThesis'"));
  assert.ok(sheetsSrc.includes("['csv', 'mobile.projects.newCsv'"));
  assert.ok(sheetsSrc.includes('onBrowseMoveDir'));

  const projectsTabSrc = readFileSync(join(MOBILE_ROOT, 'app/(tabs)/projects.tsx'), 'utf8');
  assert.ok(projectsTabSrc.includes('resolveGlobalSearchProjectHref'));
  assert.ok(projectsTabSrc.includes('projects.toggleArchived'));

  const globalSearchSrc = readFileSync(join(MOBILE_ROOT, 'src/components/GlobalSearchModal.tsx'), 'utf8');
  assert.ok(globalSearchSrc.includes("'project'"));
  assert.ok(globalSearchSrc.includes("'project_file'"));
});
