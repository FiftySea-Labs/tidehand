import assert from 'node:assert/strict';
import test from 'node:test';
import { toggleMarkdownTaskCheckboxAt } from '@tidehand/composer-kit';
import {
  formatProjectWikiLinksForPreview,
  inspectProjectFrontmatter,
  joinProjectFrontmatter,
  matchProjectWikiCandidate,
  normalizeProjectWikiTarget,
  parseProjectWikiLinkUrl,
  splitProjectFrontmatter,
} from './projectMarkdownHelpers';
import { resolveProjectQuickActionDispatch } from './useProjectQuickActions';

test('resolveProjectQuickActionDispatch handles all 6 ProjectQuickAction kinds with zero silent no-ops', () => {
  const groups = [
    { id: 'grp-research', name: 'Research Desk' },
    { id: 'grp-ops', name: 'Ops Team' },
  ];
  const flows = [
    { id: 'flow-brief', name: 'Daily Brief' },
    { id: 'flow-audit', name: 'Portfolio Audit' },
  ];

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

  assert.deepEqual(
    resolveProjectQuickActionDispatch({
      action: { id: 'a2', label: 'Summarize', kind: 'prompt_bot', promptTemplate: 'Summarize latest notes' },
      leadBotId: 'bot-lead',
      boundGroupChats: groups,
      boundFlows: flows,
    }),
    { type: 'prefill_chat', prompt: 'Summarize latest notes' },
  );

  assert.deepEqual(
    resolveProjectQuickActionDispatch({
      action: { id: 'a3', label: 'Schedules', kind: 'run_automation' },
      leadBotId: 'bot-lead',
      boundGroupChats: groups,
      boundFlows: flows,
    }),
    { type: 'open_tasks' },
  );

  assert.deepEqual(
    resolveProjectQuickActionDispatch({
      action: { id: 'a4', label: 'Run Brief', kind: 'run_flow', flowKey: 'Daily Brief' },
      leadBotId: 'bot-lead',
      boundGroupChats: groups,
      boundFlows: flows,
    }),
    { type: 'open_flows', flowId: 'flow-brief' },
  );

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

test('read-mode checkbox toggling strips frontmatter first and supports zero-indent YAML lists and Unicode keys', () => {
  const doc = [
    '---',
    'title: Checklist',
    '标题: 核心清单',
    '# - [ ] comment inside frontmatter must not shift index 0',
    'tags:',
    '- investing',
    '- macro',
    '---',
    '',
    '- [ ] First task',
    '- [ ] Second task',
  ].join('\n');

  const inspected = inspectProjectFrontmatter(doc);
  assert.equal(inspected.hasFrontmatter, true);
  assert.ok(inspected.body.startsWith('- [ ] First task'));

  const { frontmatterBlock, body } = splitProjectFrontmatter(doc);
  const toggledBody = toggleMarkdownTaskCheckboxAt(body, 0);
  assert.ok(toggledBody);
  const recombined = joinProjectFrontmatter(frontmatterBlock, toggledBody);
  assert.ok(recombined.includes('# - [ ] comment inside frontmatter must not shift index 0'));
  assert.ok(recombined.includes('- [x] First task'));
  assert.ok(recombined.includes('- [ ] Second task'));
});
