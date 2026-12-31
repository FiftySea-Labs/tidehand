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

  it('appends selected Markdown to the requested calendar day via the real file handlers and never overwrites an extraction', () => {
    const env = createFixtureEnv();
    try {
      const project = env.projects.createProject({
        name: 'Daily notes',
        rootPath: env.projectDir,
        leadBotId: 'bot_lead',
        templateId: 'personal-ops-v1',
        focusMode: 'journal',
      });
      const create = env.projects.handlers['projects.files.createEntry'];
      const input = {
        projectId: project.id,
        kind: 'md',
        name: 'Week.md',
        parentRelDir: 'Meetings',
        initialContent: 'First line\nSecond line\n',
      };
      create(input);
      assert.throws(() => create({ ...input, initialContent: 'Must not overwrite' }), { code: 'FILE_ALREADY_EXISTS' });
      assert.equal(readFileSync(join(env.projectDir, 'Meetings/Week.md'), 'utf8'), input.initialContent);
      const append = env.projects.handlers['projects.files.append'];
      const target = {
        projectId: project.id,
        journalDate: '2026-12-30',
        relPath: '01-Daily/2026/2026-12/2026-12-30.md',
        sectionHeading: '## Highlights',
        clientMutationId: 'extract-one',
        content: '> 本周纪要\n> 第二行',
      };
      assert.throws(() => append({ ...target, journalDate: '2026-12-29' }), { code: 'INVALID_FIELD' });
      assert.equal(existsSync(join(env.projectDir, target.relPath)), false);
      append(target);
      assert.equal((append(target) as { deduplicated?: boolean }).deduplicated, true);
      append({ ...target, clientMutationId: 'extract-two', content: '> 另外一行' });
      const opened = env.projects.handlers['projects.journal.openOrCreate']({
        projectId: project.id,
        date: target.journalDate,
      }) as ProjectJournalOpenResult;
      assert.equal(opened.created, false);
      assert.equal(opened.relPath, target.relPath);
      const text = readFileSync(join(env.projectDir, target.relPath), 'utf8');
      assert.match(text, /# 2026-12-30\n\n## Highlights\n\n> 本周纪要\n> 第二行\n\n> 另外一行\n\n## Thoughts/);
      assert.equal(text.match(/## Highlights/g)?.length, 1);
      assert.equal(text.match(/本周纪要/g)?.length, 1);
    } finally {
      env.cleanup();
    }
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
      assert.ok(firstTask.sourceSha256);
      const toggled = env.projects.handlers['projects.tasks.toggle']({
        projectId: created.id,
        relPath: firstTask.relPath,
        lineNumber: firstTask.lineNumber,
        expectedSha256: firstTask.sourceSha256,
        expectedChecked: false,
      }) as { checked: boolean };
      assert.equal(toggled.checked, true);
      assert.ok(readFileSync(join(env.projectDir, firstTask.relPath), 'utf8').includes('- [x] Carry me over'));

      const file = join(env.projectDir, firstTask.relPath);
      const replaced = readFileSync(file, 'utf8').replace('- [x] Carry me over', '- [ ] Replacement task');
      writeFileSync(file, replaced);
      assert.throws(
        () =>
          env.projects.handlers['projects.tasks.toggle']({
            projectId: created.id,
            relPath: firstTask.relPath,
            lineNumber: firstTask.lineNumber,
            expectedChecked: false,
            expectedSha256: firstTask.sourceSha256,
          }),
        { code: 'FILE_CONFLICT' },
      );
      assert.equal(readFileSync(file, 'utf8'), replaced);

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

  it('CR regressions: enforces non-owner collaborate/immutableDirs/excludedSubdirs, blocks .obsidian writes, validates calendar dates, supports segmented templates, and honors rolloverUnfinishedTasks=false', () => {
    const env = createFixtureEnv();
    try {
      mkdirSync(join(env.projectDir, '.obsidian'), { recursive: true });
      mkdirSync(join(env.projectDir, 'Private'), { recursive: true });
      mkdirSync(join(env.projectDir, 'Locked'), { recursive: true });
      mkdirSync(join(env.projectDir, 'Journal', '2026', '12'), { recursive: true });
      writeFileSync(
        join(env.projectDir, '.obsidian', 'daily-notes.json'),
        JSON.stringify({ folder: 'Journal', format: 'YYYY/MM/DD', template: 'Private/secret-tpl' }),
        'utf8',
      );
      writeFileSync(join(env.projectDir, 'Private', 'secret-tpl.md'), '# SECRET TEMPLATE DO NOT LEAK\n', 'utf8');
      writeFileSync(
        join(env.projectDir, 'Private', 'secret.md'),
        '# Secret\n\n- [ ] Hidden secret task\nMentions PublicNote.\n',
        'utf8',
      );
      writeFileSync(
        join(env.projectDir, 'Locked', 'frozen.md'),
        '# Frozen\n\n- [ ] Frozen task\nMentions PublicNote.\n',
        'utf8',
      );
      writeFileSync(
        join(env.projectDir, 'Journal', '2026', '12', '28.md'),
        '---\ndate: 2026-12-28\n---\n\n# 2026-12-28\n\n- [ ] Unfinished segmented task\n',
        'utf8',
      );
      writeFileSync(join(env.projectDir, 'PublicNote.md'), '# PublicNote\n\n- [ ] Public open task\n', 'utf8');
      writeFileSync(
        join(env.projectDir, 'Draft.md'),
        '---\ntitle: Draft\n---\n\n```\nPublicNote inside code fence\n```\n\nPlain PublicNote mention.\n',
        'utf8',
      );

      const created = env.projects.createProject({
        name: 'ACL Hardening',
        rootPath: env.projectDir,
        leadBotId: 'bot_lead',
        immutableDirs: ['Locked'],
      });

      // 1. Block .obsidian in dailyNote.pathTemplate
      assert.throws(
        () =>
          env.projects.updateProject({
            projectId: created.id,
            dailyNote: { enabled: true, pathTemplate: '.obsidian/injected-{{YYYY-MM-DD}}.md' },
          }),
        /INVALID_FIELD/,
      );

      // 2. Set segmented pathTemplate with rolloverUnfinishedTasks: false
      env.projects.updateProject({
        projectId: created.id,
        dailyNote: {
          enabled: true,
          pathTemplate: 'Journal/{{YYYY}}/{{MM}}/{{DD}}.md',
          rolloverUnfinishedTasks: false,
        },
      });

      // 3. Reject impossible calendar date 2026-02-31
      assert.throws(
        () => env.projects.handlers['projects.journal.openOrCreate']({ projectId: created.id, date: '2026-02-31' }),
        /INVALID_FIELD/,
      );

      // 4. Configure non-owner remote collaborator with Private excluded
      env.aclStore.savePrincipal({
        id: 'peer_collab',
        displayName: 'Collab',
        preset: 'collaborator',
        projects: {
          grants: { [created.id]: 'collaborate' },
          scopes: { [created.id]: { excludedSubdirs: ['Private'] } },
        },
      });
      const collabOrigin = { principalId: 'peer_collab', remote: true };

      // 5. Non-owner succeeds on normal paths (previously failed 100% due to missing `.blocked`)
      const opened = env.projects.handlers['projects.journal.openOrCreate']({
        projectId: created.id,
        date: '2026-12-29',
        origin: collabOrigin,
      }) as ProjectJournalOpenResult;
      assert.equal(opened.created, true);
      assert.equal(opened.relPath, 'Journal/2026/12/29.md');
      assert.equal(opened.prevDate, '2026-12-28');
      assert.equal(opened.prevRelPath, 'Journal/2026/12/28.md');
      assert.equal(opened.unfinishedFromPrev, undefined, 'rolloverUnfinishedTasks:false must suppress carryover');
      assert.equal(
        readFileSync(join(env.projectDir, opened.relPath), 'utf8').includes('SECRET TEMPLATE'),
        false,
        'excludedSubdirs must prevent leaking .obsidian external template',
      );

      // Rollover succeeds for non-owner on normal file
      const rolled = env.projects.handlers['projects.journal.rolloverTasks']({
        projectId: created.id,
        targetRelPath: opened.relPath,
        tasks: ['Carry task'],
        origin: collabOrigin,
      }) as { addedCount: number };
      assert.equal(rolled.addedCount, 1);

      // Toggle succeeds for non-owner on PublicNote.md, fails FILE_READ_ONLY on Locked/frozen.md, fails FILE_NOT_FOUND on Private/secret.md
      const toggledPublic = env.projects.handlers['projects.tasks.toggle']({
        projectId: created.id,
        relPath: 'PublicNote.md',
        lineNumber: 3,
        expectedChecked: false,
        origin: collabOrigin,
      }) as { checked: boolean };
      assert.equal(toggledPublic.checked, true);
      assert.throws(
        () =>
          env.projects.handlers['projects.tasks.toggle']({
            projectId: created.id,
            relPath: 'Locked/frozen.md',
            lineNumber: 3,
            origin: collabOrigin,
          }),
        /FILE_READ_ONLY/,
      );
      assert.throws(
        () =>
          env.projects.handlers['projects.tasks.toggle']({
            projectId: created.id,
            relPath: 'Private/secret.md',
            lineNumber: 3,
            origin: collabOrigin,
          }),
        /FILE_NOT_FOUND/,
      );

      // Tasks list & context exclude Private/ completely for non-owner
      const collabTasks = env.projects.handlers['projects.tasks.list']({
        projectId: created.id,
        status: 'all',
        origin: collabOrigin,
      }) as ProjectTasksListResult;
      assert.equal(
        collabTasks.items.some((t) => t.relPath.startsWith('Private/')),
        false,
      );

      const collabCtx = env.projects.handlers['projects.files.context']({
        projectId: created.id,
        relPath: 'PublicNote.md',
        origin: collabOrigin,
      }) as ProjectFileContextResult;
      assert.equal(
        collabCtx.unlinkedMentions.some((m) => m.relPath.startsWith('Private/')),
        false,
      );
      const draftMention = collabCtx.unlinkedMentions.find((m) => m.relPath === 'Draft.md');
      assert.ok(draftMention);

      // linkMention rejects unsafe targetLink with brackets/newlines and succeeds for non-owner on prose line
      assert.throws(
        () =>
          env.projects.handlers['projects.files.linkMention']({
            projectId: created.id,
            sourceRelPath: 'Draft.md',
            lineNumber: draftMention.lineNumber,
            matchedTerm: 'PublicNote',
            targetLink: 'Bad]]\nInject',
            origin: collabOrigin,
          }),
        /INVALID_FIELD/,
      );
      env.projects.handlers['projects.files.linkMention']({
        projectId: created.id,
        sourceRelPath: 'Draft.md',
        lineNumber: draftMention.lineNumber,
        matchedTerm: 'PublicNote',
        targetLink: 'PublicNote',
        origin: collabOrigin,
      });
      const draftAfter = readFileSync(join(env.projectDir, 'Draft.md'), 'utf8');
      assert.ok(draftAfter.includes('```\nPublicNote inside code fence\n```'), 'must never rewrite inside code fence');
      assert.ok(draftAfter.includes('Plain [[PublicNote]] mention.'));
      // 7. Independent test: when manifest.dailyNote is unset, .obsidian/daily-notes.json external template in excludedSubdirs MUST NOT leak
      const obsDir = mkdtempSync(join(tmpdir(), 'tidehand-v10-obs-'));
      try {
        mkdirSync(join(obsDir, '.obsidian'), { recursive: true });
        mkdirSync(join(obsDir, 'Private'), { recursive: true });
        writeFileSync(
          join(obsDir, '.obsidian', 'daily-notes.json'),
          JSON.stringify({ folder: 'Daily', format: 'YYYY-MM-DD', template: 'Private/secret-tpl' }),
          'utf8',
        );
        writeFileSync(
          join(obsDir, 'Private', 'secret-tpl.md'),
          '# SECRET OBSIDIAN TEMPLATE\nTop secret body.\n',
          'utf8',
        );
        const obsProject = env.projects.createProject({
          name: 'Obsidian Isolated',
          rootPath: obsDir,
          leadBotId: 'bot_lead',
        });
        env.aclStore.savePrincipal({
          id: 'peer_obs_collab',
          displayName: 'Obs Collab',
          preset: 'collaborator',
          projects: {
            grants: { [obsProject.id]: 'collaborate' },
            scopes: { [obsProject.id]: { excludedSubdirs: ['Private'] } },
          },
        });
        const obsOpened = env.projects.handlers['projects.journal.openOrCreate']({
          projectId: obsProject.id,
          date: '2026-12-29',
          origin: { principalId: 'peer_obs_collab', remote: true },
        }) as ProjectJournalOpenResult;
        assert.equal(obsOpened.relPath, 'Daily/2026-12-29.md');
        assert.equal(
          readFileSync(join(obsDir, obsOpened.relPath), 'utf8').includes('SECRET OBSIDIAN TEMPLATE'),
          false,
          'excludedSubdirs must block .obsidian/daily-notes.json external template when manifest.dailyNote is unset',
        );
      } finally {
        rmSync(obsDir, { recursive: true, force: true });
      }
    } finally {
      env.cleanup();
    }
  });
});
