import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { resolveRemoteActionContract } from '../../../../packages/remote-protocol/src/action-contracts';
import {
  isProjectDailyNoteEnabled,
  type ProjectFileContextResult,
  type ProjectJournalOpenResult,
  type ProjectTasksListResult,
} from '../../../shared/projects';
import { STORE_TABLES } from '../../../shared/store-tables';
import { openWorkspace } from '../../storage/sqlite';
import { BASE_REMOTE_GATEWAY_CAPABILITIES } from '../../remote/gateway-capabilities';
import { DESKTOP_REMOTE_CAPABILITIES } from '../../remote-client/capabilities';
import { createRemoteAclStore } from '../../remote/acl';
import { createProjectsDomain } from './index';
import { extractFrontmatterAliases, extractInlineMarkdownTags, extractMarkdownTasks } from './markdown-extractors';
import { convertObsidianDateFormatToTemplate, readObsidianVaultConfig } from './obsidian-compat';

function createFixtureEnv() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'tidehand-v10-data-'));
  const projectDir = mkdtempSync(join(tmpdir(), 'tidehand-v10-proj-'));
  const store = openWorkspace(dataRoot);
  const aclStore = createRemoteAclStore(store);
  store.put(STORE_TABLES.bots, {
    id: 'bot_lead',
    name: 'Lead',
    role: 'assistant',
    createdAt: 1,
    updatedAt: 1,
  });
  const projects = createProjectsDomain(store, {
    dataRoot,
    aclStore,
    now: () => Date.UTC(2026, 11, 29, 9, 0, 0),
  });
  return {
    dataRoot,
    projectDir,
    store,
    aclStore,
    projects,
    cleanup: () => {
      projects.closeWatchers();
      store.close();
      rmSync(dataRoot, { recursive: true, force: true });
      rmSync(projectDir, { recursive: true, force: true });
    },
  };
}

describe('projects-v10: Daily Journal Closure & Obsidian Knowledge Workbench', () => {
  it('registers projects-v10 capability and all 7 remote action contracts', () => {
    assert.equal(BASE_REMOTE_GATEWAY_CAPABILITIES.includes('projects-v10'), true);
    assert.equal(DESKTOP_REMOTE_CAPABILITIES.has('projects-v10'), true);
    const actions = [
      'projects.journal.openOrCreate',
      'projects.journal.neighbors',
      'projects.journal.rolloverTasks',
      'projects.files.context',
      'projects.files.linkMention',
      'projects.tasks.list',
      'projects.tasks.toggle',
    ] as const;
    for (const action of actions) {
      assert.equal(resolveRemoteActionContract(action, new Set(['projects-v9'])), undefined);
      assert.ok(resolveRemoteActionContract(action, new Set(['projects-v10'])), `missing contract for ${action}`);
    }
  });

  it('defaults dailyNote to disabled on blank projects, honors explicit enabled toggle, and preserves backward compatibility', () => {
    assert.equal(isProjectDailyNoteEnabled(undefined), false);
    assert.equal(isProjectDailyNoteEnabled({ enabled: false, pathTemplate: '01-Daily/{{YYYY-MM-DD}}.md' }), false);
    assert.equal(isProjectDailyNoteEnabled({ enabled: true, pathTemplate: '' }), true);
    assert.equal(isProjectDailyNoteEnabled({ pathTemplate: '01-Daily/{{YYYY-MM-DD}}.md' }), true);
  });

  it('reads .obsidian config strictly read-only without mutating .obsidian/', () => {
    const vaultDir = mkdtempSync(join(tmpdir(), 'tidehand-obs-'));
    try {
      mkdirSync(join(vaultDir, '.obsidian'), { recursive: true });
      const dailyRaw = JSON.stringify({
        folder: 'Journal/Daily',
        format: 'YYYY/YYYY-MM-DD',
        template: 'Templates/Daily',
      });
      writeFileSync(join(vaultDir, '.obsidian', 'daily-notes.json'), dailyRaw, 'utf8');
      writeFileSync(join(vaultDir, '.obsidian', 'templates.json'), JSON.stringify({ folder: 'Templates' }), 'utf8');
      writeFileSync(
        join(vaultDir, '.obsidian', 'app.json'),
        JSON.stringify({ attachmentFolderPath: 'Assets/Media', newFileLocation: 'folder', newFileFolderPath: 'Inbox' }),
        'utf8',
      );

      assert.equal(
        convertObsidianDateFormatToTemplate('YYYY/YYYY-MM/YYYY-MM-DD'),
        '{{YYYY}}/{{YYYY-MM}}/{{YYYY-MM-DD}}',
      );
      const cfg = readObsidianVaultConfig(vaultDir);
      assert.equal(cfg.detected, true);
      assert.equal(cfg.dailyNotesPathTemplate, 'Journal/Daily/{{YYYY}}/{{YYYY-MM-DD}}.md');
      assert.equal(cfg.dailyNotesTemplateRelPath, 'Templates/Daily.md');
      assert.equal(cfg.templatesDir, 'Templates');
      assert.equal(cfg.attachmentFolderPath, 'Assets/Media');
      assert.equal(cfg.newFileFolderPath, 'Inbox');
      // Verify strictly untouched
      assert.equal(readFileSync(join(vaultDir, '.obsidian', 'daily-notes.json'), 'utf8'), dailyRaw);
    } finally {
      rmSync(vaultDir, { recursive: true, force: true });
    }
  });

  it('extracts code-fence-safe inline #nested/tags, frontmatter aliases, and tasks with due dates', () => {
    const md = [
      '---',
      'title: Roadmap',
      'aliases:',
      '  - Q1 Plan',
      '  - 路线图',
      '---',
      '# Roadmap Heading',
      'Working on #work/tidehand and #复盘/每日 today. Ignore #ff00aa and `#code-tag` and https://a.com/#frag.',
      '```ts',
      '// #ignored-in-fence',
      '- [ ] ignored task in code block',
      '```',
      '- [ ] Ship daily journal 📅 2026-12-29 #work/launch',
      '- [x] Audit Obsidian parity',
    ].join('\n');

    assert.deepEqual(extractInlineMarkdownTags(md), ['work/tidehand', '复盘/每日', 'work/launch']);
    assert.deepEqual(extractFrontmatterAliases({ aliases: ['Q1 Plan', '路线图'] }), ['Q1 Plan', '路线图']);
    const tasks = extractMarkdownTasks(md);
    assert.equal(tasks.length, 2);
    assert.equal(tasks[0]?.checked, false);
    assert.equal(tasks[0]?.dueDate, '2026-12-29');
    assert.deepEqual(tasks[0]?.tags, ['work/launch']);
    assert.equal(tasks[1]?.checked, true);
  });

  it('supports journal openOrCreate with template, prev/next neighbors, task rollover, unified context, mention linking, and atomic task toggling', async () => {
    const env = createFixtureEnv();
    try {
      mkdirSync(join(env.projectDir, '.obsidian'), { recursive: true });
      writeFileSync(
        join(env.projectDir, '.obsidian', 'daily-notes.json'),
        JSON.stringify({ folder: '01-Daily', format: 'YYYY/YYYY-MM/YYYY-MM-DD' }),
        'utf8',
      );
      mkdirSync(join(env.projectDir, '01-Daily', '2026', '2026-12'), { recursive: true });
      writeFileSync(
        join(env.projectDir, '01-Daily', '2026', '2026-12', '2026-12-28.md'),
        '---\ndate: 2026-12-28\ntags:\n  - journal\n---\n\n# 2026-12-28\n\n- [ ] Carry me over 📅 2026-12-28 #work/daily\n- [x] Done yesterday\n\nMentioned Product Vision without brackets.\n',
        'utf8',
      );
      writeFileSync(
        join(env.projectDir, 'Vision.md'),
        '---\ntitle: Product Vision\naliases:\n  - North Star\ntags:\n  - strategy\n---\n\n# Product Vision\n\nLinked to [[Missing Future Note]] and #work/daily.\n',
        'utf8',
      );
      writeFileSync(
        join(env.projectDir, 'Notes.md'),
        '# Notes\n\nReferencing [[North Star]] directly and #work/daily.\n',
        'utf8',
      );

      const created = env.projects.createProject({
        name: 'Obsidian Workspace',
        rootPath: env.projectDir,
        leadBotId: 'bot_lead',
        templateId: 'personal-ops-v1',
        focusMode: 'journal',
      });

      const detail = env.projects.handlers['projects.get']({ projectId: created.id }) as {
        obsidianConfig?: { detected: boolean };
        manifest?: { dailyNote?: { enabled?: boolean } };
      };
      assert.equal(detail.obsidianConfig?.detected, true);
      assert.equal(detail.manifest?.dailyNote?.enabled, true);

      // 1. Open or create today's journal using template + detect yesterday's unfinished task
      const opened = env.projects.handlers['projects.journal.openOrCreate']({
        projectId: created.id,
        date: '2026-12-29',
      }) as ProjectJournalOpenResult;
      assert.equal(opened.created, true);
      assert.equal(opened.relPath, '01-Daily/2026/2026-12/2026-12-29.md');
      assert.equal(opened.prevDate, '2026-12-28');
      assert.equal(opened.prevRelPath, '01-Daily/2026/2026-12/2026-12-28.md');
      assert.equal(opened.unfinishedFromPrev?.tasks.length, 1);
      assert.ok(opened.unfinishedFromPrev?.tasks[0]?.text.includes('Carry me over'));
      const todayContent = readFileSync(join(env.projectDir, opened.relPath), 'utf8');
      assert.ok(todayContent.includes('## Highlights'), 'should apply personal-ops daily-journal template');

      // 2. Roll over unfinished task into today's journal
      const rolled = env.projects.handlers['projects.journal.rolloverTasks']({
        projectId: created.id,
        targetRelPath: opened.relPath,
        sourceDate: '2026-12-28',
        tasks: ['Carry me over 📅 2026-12-28 #work/daily'],
      }) as { addedCount: number };
      assert.equal(rolled.addedCount, 1);
      assert.ok(readFileSync(join(env.projectDir, opened.relPath), 'utf8').includes('- [ ] Carry me over'));

      // 3. Unified file context: alias backlink + outgoing unresolved link + unlinked mention + related notes
      const ctx = env.projects.handlers['projects.files.context']({
        projectId: created.id,
        relPath: 'Vision.md',
      }) as ProjectFileContextResult;
      assert.ok(
        ctx.backlinks.some((b) => b.relPath === 'Notes.md'),
        'alias [[North Star]] should count as backlink',
      );
      assert.ok(ctx.outgoingLinks.some((o) => o.rawTarget === 'Missing Future Note' && !o.exists));
      const mention = ctx.unlinkedMentions.find((m) => m.relPath === '01-Daily/2026/2026-12/2026-12-28.md');
      assert.ok(mention, 'should detect unlinked mention of Product Vision');
      assert.ok(
        ctx.relatedNotes.some((r) => r.relPath === 'Notes.md'),
        'shared inline tag should surface related note',
      );

      // 4. Convert unlinked mention into [[wiki-link]]
      env.projects.handlers['projects.files.linkMention']({
        projectId: created.id,
        sourceRelPath: mention.relPath,
        lineNumber: mention.lineNumber,
        matchedTerm: mention.matchedTerm,
        targetLink: 'Vision',
      });
      assert.ok(readFileSync(join(env.projectDir, mention.relPath), 'utf8').includes('[[Vision|Product Vision]]'));

      // 5. Cross-file tasks list & atomic toggle
      const tasksBefore = env.projects.handlers['projects.tasks.list']({
        projectId: created.id,
        status: 'open',
      }) as ProjectTasksListResult;
      assert.equal(tasksBefore.totalOpen >= 2, true);
      assert.equal(tasksBefore.overdueCount >= 1, true);

      const firstTask = tasksBefore.items.find((t) => t.relPath === '01-Daily/2026/2026-12/2026-12-28.md')!;
      const toggled = env.projects.handlers['projects.tasks.toggle']({
        projectId: created.id,
        relPath: firstTask.relPath,
        lineNumber: firstTask.lineNumber,
        expectedChecked: false,
      }) as { checked: boolean };
      assert.equal(toggled.checked, true);
      assert.ok(readFileSync(join(env.projectDir, firstTask.relPath), 'utf8').includes('- [x] Carry me over'));

      // 6. Verify inline nested tag search works (`#work` matches `#work/daily`)
      const searchRes = env.projects.handlers['projects.search']({
        projectId: created.id,
        query: '#work',
      }) as { files: Array<{ relPath: string }> };
      assert.ok(searchRes.files.some((f) => f.relPath === 'Vision.md'));
      assert.ok(searchRes.files.some((f) => f.relPath === 'Notes.md'));
      assert.equal(existsSync(join(env.projectDir, '.obsidian', 'daily-notes.json')), true);
    } finally {
      env.cleanup();
    }
  });
});
