import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { toggleMarkdownTaskCheckboxAt } from '@tidehand/composer-kit';
import {
  formatProjectWikiLinksForPreview,
  joinProjectFrontmatter,
  matchProjectWikiCandidate,
  normalizeProjectWikiTarget,
  parseProjectWikiLinkUrl,
  splitProjectFrontmatter,
} from './projectMarkdownHelpers';
import { resolveProjectQuickActionDispatch } from './useProjectQuickActions';

const MOBILE_ROOT = join(process.cwd(), 'apps/mobile');

function readMobileFile(relPath: string): string {
  return readFileSync(join(MOBILE_ROOT, relPath), 'utf8');
}

test('resolveProjectQuickActionDispatch handles all 6 ProjectQuickAction kinds with zero silent no-ops', () => {
  const groups = [
    { id: 'grp-research', name: 'Research Desk' },
    { id: 'grp-ops', name: 'Ops Team' },
  ];
  const flows = [
    { id: 'flow-brief', name: 'Daily Brief' },
    { id: 'flow-audit', name: 'Portfolio Audit' },
  ];

  // 1. capture_modal
  assert.deepEqual(
    resolveProjectQuickActionDispatch({
      action: { id: 'a1', label: 'Quick note', kind: 'capture_modal' },
      inboxDir: '00-Inbox',
      leadBotId: 'bot-lead',
      boundGroupChats: groups,
      boundFlows: flows,
    }),
    { type: 'open_capture', title: 'Quick note', targetDir: '00-Inbox' },
  );

  // 2. prompt_bot
  assert.deepEqual(
    resolveProjectQuickActionDispatch({
      action: { id: 'a2', label: 'Summarize', kind: 'prompt_bot', promptTemplate: 'Summarize latest notes' },
      leadBotId: 'bot-lead',
      boundGroupChats: groups,
      boundFlows: flows,
    }),
    { type: 'prefill_chat', prompt: 'Summarize latest notes' },
  );

  // 3. run_automation
  assert.deepEqual(
    resolveProjectQuickActionDispatch({
      action: { id: 'a3', label: 'Schedules', kind: 'run_automation' },
      leadBotId: 'bot-lead',
      boundGroupChats: groups,
      boundFlows: flows,
    }),
    { type: 'open_tasks' },
  );

  // 4. run_flow (matched by name/key and unmatched)
  assert.deepEqual(
    resolveProjectQuickActionDispatch({
      action: { id: 'a4', label: 'Run Brief', kind: 'run_flow', flowKey: 'Daily Brief' },
      leadBotId: 'bot-lead',
      boundGroupChats: groups,
      boundFlows: flows,
    }),
    { type: 'open_flows', flowId: 'flow-brief' },
  );

  // 5. dispatch_group (matches target group & falls back to lead BOT when no group bound)
  assert.deepEqual(
    resolveProjectQuickActionDispatch({
      action: {
        id: 'a5',
        label: 'Group review',
        kind: 'dispatch_group',
        groupKey: 'Ops Team',
        promptTemplate: 'Review Q4 numbers',
      },
      leadBotId: 'bot-lead',
      boundGroupChats: groups,
      boundFlows: flows,
    }),
    {
      type: 'prefill_chat',
      prompt: 'Review Q4 numbers',
      targetEntity: { kind: 'group', id: 'grp-ops' },
    },
  );
  assert.deepEqual(
    resolveProjectQuickActionDispatch({
      action: { id: 'a5b', label: 'Group review', kind: 'dispatch_group' },
      leadBotId: 'bot-lead',
      boundGroupChats: [],
      boundFlows: flows,
    }),
    {
      type: 'prefill_chat',
      prompt: 'Group review',
      targetEntity: { kind: 'bot', id: 'bot-lead' },
    },
  );

  // 6. a2ui_form (prefill prompt or open capture when targetDir-only)
  assert.deepEqual(
    resolveProjectQuickActionDispatch({
      action: { id: 'a6', label: 'Log trade', kind: 'a2ui_form', promptTemplate: 'Open trade entry form' },
      leadBotId: 'bot-lead',
      boundGroupChats: groups,
      boundFlows: flows,
    }),
    {
      type: 'prefill_chat',
      prompt: 'Open trade entry form',
      targetEntity: { kind: 'bot', id: 'bot-lead' },
    },
  );
  assert.deepEqual(
    resolveProjectQuickActionDispatch({
      action: { id: 'a6b', label: 'Log note', kind: 'a2ui_form', targetDir: '05-Journal' },
      leadBotId: 'bot-lead',
      boundGroupChats: groups,
      boundFlows: flows,
    }),
    { type: 'open_capture', title: 'Log note', targetDir: '05-Journal' },
  );
});

test('wiki-link preview formatting, URL parsing, and candidate matching work across aliases and anchors', () => {
  const md = 'Check [[02-Targets/NVDA#Valuation|NVDA Val]] and `[[ignored]]`.';
  const formatted = formatProjectWikiLinksForPreview(md);
  assert.equal(formatted, 'Check [NVDA Val](tidehand-wiki://02-Targets%2FNVDA%23Valuation) and `[[ignored]]`.');

  const decoded = parseProjectWikiLinkUrl('tidehand-wiki://02-Targets%2FNVDA%23Valuation');
  assert.equal(decoded, '02-Targets/NVDA#Valuation');
  assert.equal(parseProjectWikiLinkUrl('https://example.com'), null);

  const normalized = normalizeProjectWikiTarget(decoded!);
  assert.deepEqual(normalized, { pathTarget: '02-Targets/NVDA', anchor: 'Valuation' });

  const candidates = ['README.md', '02-Targets/NVDA.md', '04-Research/summary.md'];
  assert.equal(matchProjectWikiCandidate('02-Targets/NVDA', candidates), '02-Targets/NVDA.md');
  assert.equal(matchProjectWikiCandidate('nvda', candidates), '02-Targets/NVDA.md');
  assert.equal(matchProjectWikiCandidate('missing-doc', candidates), null);
});

test('read-mode checkbox toggling strips frontmatter first so task indices never shift', () => {
  const doc = [
    '---',
    'title: Checklist',
    '# - [ ] comment inside frontmatter must not shift index 0',
    'tags:',
    '  - alpha',
    '---',
    '',
    '- [ ] First task',
    '- [ ] Second task',
  ].join('\n');

  const { frontmatterBlock, body } = splitProjectFrontmatter(doc);
  const toggledBody = toggleMarkdownTaskCheckboxAt(body, 0);
  assert.ok(toggledBody);
  const recombined = joinProjectFrontmatter(frontmatterBlock, toggledBody);
  assert.ok(recombined.includes('# - [ ] comment inside frontmatter must not shift index 0'));
  assert.ok(recombined.includes('- [x] First task'));
  assert.ok(recombined.includes('- [ ] Second task'));
});

test('P0 mobile regression wiring: incoming-share projectId, Phone history sheet, search conversations, delete confirm, i18n table header, and projectId mentions', () => {
  const incomingShare = readMobileFile('app/incoming-share.tsx');
  assert.match(
    incomingShare,
    /createBotConversation\(\s*selectedProject\.leadBotId,\s*undefined,\s*\{\s*projectId:\s*selectedProject\.id/,
    'incoming-share text/URL Ask Lead BOT must bind the new conversation to selectedProject.id',
  );

  const detailScreen = readMobileFile('app/projects/[projectId]/index.tsx');
  assert.ok(detailScreen.includes('MobileProjectConversationsSheet'), 'Phone history sheet must be mounted');
  assert.ok(detailScreen.includes('searchConversations={searchConvs}'), 'Project search must pass conversation hits');
  assert.ok(detailScreen.includes('deleteConfirmTitle'), 'Trash delete must show confirmation Alert');
  assert.ok(
    detailScreen.includes('supportsV2 ? updateProjectFrontmatter : patchProjectFrontmatter'),
    'Folder table frontmatter edit must prefer v2 updateProjectFrontmatter',
  );
  assert.ok(detailScreen.includes('canRun={isOnline && canChatInProject}'), 'Flows/Schedules must gate Run actions');

  const folderTable = readMobileFile('src/features/projects/MobileProjectFolderTable.tsx');
  assert.ok(folderTable.includes("tMobile(language, 'mobile.projects.tableColName')"));
  assert.equal(folderTable.includes('>Name<'), false);

  const views = readMobileFile('src/features/projects/ProjectMobileViews.tsx');
  assert.ok(views.includes('props.onOpenCompanionNotes'), 'File viewer must wire onOpenCompanionNotes');

  const diffModal = readMobileFile('src/features/projects/MobileProjectDiffModal.tsx');
  assert.ok(diffModal.includes('diffShowMoreLines'), 'Diff modal must allow expanding hunks >60 lines');

  const composerKit = readMobileFile('src/features/composer/useMobileComposerKit.ts');
  assert.ok(composerKit.includes('...(projectId ? { projectId } : {})'));
});
