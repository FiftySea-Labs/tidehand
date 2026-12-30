import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  HostError,
  type Data,
  type Execution,
  type Item,
  type PreparedRun,
  type Run,
  type Store,
} from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { createSystemSegments } from '../../context/segments';
import {
  classifyProjectFileCapability,
  detectProjectSyncEnvironment,
  isPathInImmutableDir,
} from '../../policy/project-scope';
import { isSensitiveWorkspacePath } from '../../policy/sensitive-paths';
import { resolveExecutorWorkspace } from '../../policy/workspace-scope';
import { executeOfficeDocsTool } from '../office-docs-tools';
import { executeWorkspaceWrite } from '../workspace/write-ops';
import {
  collapseGitWorktreeRoot,
  createProjectsDomain,
  listProjectConversations,
  mergeLayeredInstructions,
  readProjectManifest,
  writeProjectAutomations,
  writeProjectManifest,
  writeProjectMemoryFile,
} from './index';

function createMemoryStore(): Store {
  const tables = new Map<string, Map<string, Item>>();
  const getTable = (scope: string) => {
    let map = tables.get(scope);
    if (!map) {
      map = new Map();
      tables.set(scope, map);
    }
    return map;
  };
  return {
    get: <T extends Item>(scope: string, id: string) => getTable(scope).get(id) as T | undefined,
    list: <T extends Item>(scope: string) => [...getTable(scope).values()] as T[],
    put: <T extends Item>(scope: string, item: T) => {
      getTable(scope).set(item.id, item);
      return item;
    },
    remove: (scope: string, id: string) => {
      getTable(scope).delete(id);
    },
    transaction: <T>(write: () => T) => write(),
  };
}

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return realpathSync(dir);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Projects Core Domain (PR 1)', () => {
  it('refuses duplicate or invalid roots before creating a dedicated BOT', () => {
    const store = createMemoryStore();
    let calls = 0;
    const projects = createProjectsDomain(store, {
      createDedicatedBot: () => {
        const id = 'dedicated-' + ++calls;
        store.put(STORE_TABLES.bots, { id });
        return id;
      },
    });
    const input = { name: 'Drafts', rootPath: makeTempDir('th-dedicated-'), dedicatedBot: { name: 'Writer' } };
    assert.throws(() => projects.createProject({ ...input, rootPath: '/' }));
    assert.equal(projects.createProject(input).leadBotId, 'dedicated-1');
    assert.throws(
      () => projects.createProject(input),
      (err: unknown) => err instanceof HostError && err.code === 'PROJECT_ROOT_ALREADY_BOUND',
    );
    assert.equal(calls, 1);
  });

  it('binds a local folder with zero intrusion, collapses Git worktrees, and rejects sensitive paths', async () => {
    const dataRoot = makeTempDir('th-proj-data-');
    const tempProjectDir = makeTempDir('th-proj-repo-');
    mkdirSync(join(tempProjectDir, '.git', 'worktrees', 'wt-a'), { recursive: true });
    mkdirSync(join(tempProjectDir, '.obsidian'), { recursive: true });
    const wtDir = join(tempProjectDir, '.worktree', 'wt-a');
    mkdirSync(wtDir, { recursive: true });
    writeFileSync(join(wtDir, '.git'), `gitdir: ${join(tempProjectDir, '.git', 'worktrees', 'wt-a')}\n`, 'utf8');
    writeFileSync(join(tempProjectDir, 'existing-note.md'), '# My original note\n', 'utf8');

    assert.equal(collapseGitWorktreeRoot(realpathSync(wtDir)), tempProjectDir);
    assert.deepEqual(detectProjectSyncEnvironment(tempProjectDir), {
      isObsidianVault: true,
      isGitRepo: true,
    });

    const store = createMemoryStore();
    store.put(STORE_TABLES.bots, { id: 'bot_lead', name: 'Lead Advisor', archived: false });
    const projects = createProjectsDomain(store, { dataRoot });

    // Rejects broad system/home/dataRoot directories fail-closed.
    assert.throws(
      () => projects.createProject({ name: 'Bad Root', rootPath: '/', leadBotId: 'bot_lead' }),
      (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
    );
    assert.throws(
      () => projects.createProject({ name: 'Bad Home', rootPath: homedir(), leadBotId: 'bot_lead' }),
      (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
    );
    assert.throws(
      () => projects.createProject({ name: 'Bad DataRoot', rootPath: dataRoot, leadBotId: 'bot_lead' }),
      (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
    );

    // Binding via linked worktree collapses cleanly to main repo root without touching existing files.
    const created = projects.createProject({
      name: 'Investment Research',
      rootPath: wtDir,
      leadBotId: 'bot_lead',
      immutableDirs: ['04-Research'],
    });
    assert.equal(created.rootPath, tempProjectDir);
    assert.equal(created.syncEnvFlags?.isObsidianVault, true);
    assert.equal(readFileSync(join(tempProjectDir, 'existing-note.md'), 'utf8'), '# My original note\n');
    assert.equal(existsSync(join(tempProjectDir, '.tidehand', 'project.json')), true);

    // Duplicate root binding is rejected.
    assert.throws(
      () => projects.createProject({ name: 'Duplicate', rootPath: tempProjectDir, leadBotId: 'bot_lead' }),
      (err: unknown) => err instanceof HostError && err.code === 'PROJECT_ROOT_ALREADY_BOUND',
    );

    // Non-destructive delete preserves all user files and `.tidehand/` by default.
    const del = await projects.deleteProject({ projectId: created.id });
    assert.equal(del.deleted, true);
    assert.equal(del.metadataRemoved, false);
    assert.equal(existsSync(join(tempProjectDir, 'existing-note.md')), true);
    assert.equal(existsSync(join(tempProjectDir, '.tidehand', 'project.json')), true);
  });

  it('enforces downgrade safety, corrupt JSON handling, and optimistic SHA-256 writes on manifests', () => {
    const root = makeTempDir('th-proj-manifest-');
    const first = writeProjectManifest(root, { name: 'Alpha', immutableDirs: ['04-Research'] });
    assert.equal(first.data.name, 'Alpha');

    // Optimistic conflict detection prevents silent overwrite of external edits.
    assert.throws(
      () => writeProjectManifest(root, { name: 'Beta' }, 'stale-sha256'),
      (err: unknown) => err instanceof HostError && err.code === 'FILE_CONFLICT',
    );

    // Higher schemaVersion opens read-only and refuses downgrade overwrite.
    writeFileSync(
      join(root, '.tidehand', 'project.json'),
      JSON.stringify({ schemaVersion: 99, name: 'Future' }),
      'utf8',
    );
    const higher = readProjectManifest(root);
    assert.equal(higher.readOnlyHigherVersion, true);
    assert.throws(
      () => writeProjectManifest(root, { name: 'Overwrite' }),
      (err: unknown) => err instanceof HostError && err.code === 'SCHEMA_VERSION_UNSUPPORTED',
    );

    // Corrupt JSON surfaces structured error without deleting the file.
    writeFileSync(join(root, '.tidehand', 'project.json'), '{not-valid-json', 'utf8');
    const corrupt = readProjectManifest(root);
    assert.equal(corrupt.exists, true);
    assert.ok(corrupt.corruptError);

    // Layered instructions preserve `## Your own rules` across template upgrades.
    const existingMd = [
      '# Old Header',
      '<!-- tidehand:user-rules-start -->',
      '## Your own rules',
      '- Max 20% single position',
      '<!-- tidehand:user-rules-end -->',
    ].join('\n');
    const nextTemplate = [
      '# New V2 Header',
      '<!-- tidehand:user-rules-start -->',
      '## Your own rules',
      '- Default placeholder',
      '<!-- tidehand:user-rules-end -->',
    ].join('\n');
    const merged = mergeLayeredInstructions(existingMd, nextTemplate);
    assert.match(merged, /# New V2 Header/);
    assert.match(merged, /Max 20% single position/);
  });

  it('enforces SHA-256 automation consent and blocks non-owner / automated origin approvals', () => {
    const root = makeTempDir('th-proj-auto-');
    const store = createMemoryStore();
    store.put(STORE_TABLES.bots, { id: 'bot_lead', name: 'Lead', archived: false });
    const projects = createProjectsDomain(store);
    const project = projects.createProject({ name: 'Investing', rootPath: root, leadBotId: 'bot_lead' });

    writeProjectAutomations(root, {
      schemaVersion: 1,
      schedules: [{ key: 'morning-brief', name: 'Morning Brief', cron: '15 8 * * 1-5', target: 'lead_bot' }],
      watchers: [],
    });

    const before = projects.handlers['projects.automations.status']({ projectId: project.id }) as Data;
    const items = before.items as Array<{ key: string; sha256: string; status: string }>;
    assert.equal(items.length, 1);
    assert.equal(items[0]!.status, 'pending_consent');

    // Automated origin cannot self-approve.
    assert.throws(
      () =>
        projects.approveAutomation({
          projectId: project.id,
          automationKey: 'morning-brief',
          sha256: items[0]!.sha256,
          origin: { source: 'schedule', principalId: 'owner' },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'ORIGIN_NOT_ALLOWED',
    );

    // Non-owner cannot approve.
    assert.throws(
      () =>
        projects.approveAutomation({
          projectId: project.id,
          automationKey: 'morning-brief',
          sha256: items[0]!.sha256,
          origin: { principalId: 'member:guest-1' },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'FORBIDDEN',
    );

    // Owner approval with matching SHA activates it.
    projects.approveAutomation({
      projectId: project.id,
      automationKey: 'morning-brief',
      sha256: items[0]!.sha256,
    });
    const after = projects.handlers['projects.automations.status']({ projectId: project.id }) as Data;
    assert.equal((after.items as Array<{ status: string }>)[0]!.status, 'approved');

    // External edit invalidates consent automatically (fail-closed back to pending_consent).
    writeProjectAutomations(root, {
      schemaVersion: 1,
      schedules: [{ key: 'morning-brief', name: 'Morning Brief Tampered', cron: '*/5 * * * *', target: 'lead_bot' }],
      watchers: [],
    });
    const tampered = projects.handlers['projects.automations.status']({ projectId: project.id }) as Data;
    assert.equal((tampered.items as Array<{ status: string }>)[0]!.status, 'pending_consent');
  });

  it('hard-blocks AI writes inside immutableDirs while allowing companion *.notes.md files', async () => {
    const root = makeTempDir('th-proj-immut-');
    mkdirSync(join(root, '04-Research'), { recursive: true });
    writeFileSync(join(root, '04-Research', 'NVDA-Q3.md'), '# Original Report\n', 'utf8');

    const store = createMemoryStore();
    store.put(STORE_TABLES.bots, {
      id: 'bot_lead',
      name: 'Lead',
      workspacePath: root,
      permissionPolicy: 'trusted',
      archived: false,
    });
    const projects = createProjectsDomain(store);
    projects.createProject({
      name: 'Investing',
      rootPath: root,
      leadBotId: 'bot_lead',
      immutableDirs: ['04-Research'],
    });

    assert.equal(isPathInImmutableDir(root, '04-Research/NVDA-Q3.md', ['04-Research']).blocked, true);
    assert.equal(isPathInImmutableDir(root, '04-Research/NVDA-Q3.notes.md', ['04-Research']).blocked, false);

    const run: Run = {
      id: 'run_immut_1',
      status: 'running',
      lastSeq: 0,
      text: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      request: {
        requestId: 'req_immut_1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot_lead' },
        target: { sessionId: 'sess_1' },
        input: { text: 'update' },
        origin: { principalId: 'owner' },
      },
    };
    const execution: Execution = {
      run,
      prepared: { messages: [], metadata: {}, sessionMode: 'new_owned' },
      signal: new AbortController().signal,
      attempt: () => 'att_1',
      phase: () => {},
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({ decision: 'allow' }),
    };

    // Even under `trusted` (Full access), writing to original source file inside immutableDirs is blocked.
    await assert.rejects(
      () =>
        executeWorkspaceWrite(
          store,
          execution,
          'write_file',
          { path: '04-Research/NVDA-Q3.md', content: 'tampered' },
          () => {},
          async () => {},
        ),
      (err: unknown) => err instanceof HostError && err.code === 'IMMUTABLE_SOURCE_DIR',
    );

    // Companion `*.notes.md` inside the same directory succeeds cleanly.
    const noteResult = await executeWorkspaceWrite(
      store,
      execution,
      'write_file',
      { path: '04-Research/NVDA-Q3.notes.md', content: '# Extracted margin 73.5% [p.14]\n' },
      () => {},
      async () => {},
    );
    assert.equal(noteResult.path, '04-Research/NVDA-Q3.notes.md');
    assert.match(readFileSync(join(root, '04-Research', 'NVDA-Q3.notes.md'), 'utf8'), /73\.5%/);
  });

  it('enforces Single-Writer on project shared memory and injects read-only project context into GroupChats', () => {
    const root = makeTempDir('th-proj-mem-');
    writeFileSync(join(root, 'PROJECT.md'), '# Investment Rules\n- Keep single stock <= 20%.\n', 'utf8');

    const store = createMemoryStore();
    store.put(STORE_TABLES.bots, { id: 'bot_lead', name: 'Lead Advisor', archived: false });
    store.put(STORE_TABLES.bots, { id: 'bot_risk', name: 'Risk Officer', archived: false });
    store.put(STORE_TABLES.group_chats, {
      id: 'grp_committee',
      name: 'Investment Committee',
      memberBotIds: ['bot_lead', 'bot_risk'],
      archived: false,
    });

    const projects = createProjectsDomain(store);
    const project = projects.createProject({
      name: 'Investing',
      rootPath: root,
      leadBotId: 'bot_lead',
      memberBotIds: ['bot_lead', 'bot_risk'],
      groupChatIds: ['grp_committee'],
      immutableDirs: ['04-Research'],
    });

    // Lead BOT can write MEMORY.md.
    const written = writeProjectMemoryFile(project, {
      content: '- Single ticker cap: 20%.\n',
      auth: { callerBotId: 'bot_lead' },
    });
    assert.ok(written.sha256);

    // Specialist BOT, group chat run, and subagent are strictly read-only.
    assert.throws(
      () => writeProjectMemoryFile(project, { content: 'override', auth: { callerBotId: 'bot_risk' } }),
      (err: unknown) => err instanceof HostError && err.code === 'PROJECT_MEMORY_READ_ONLY',
    );
    assert.throws(
      () =>
        writeProjectMemoryFile(project, {
          content: 'override',
          auth: { callerBotId: 'bot_lead', isGroupChatRun: true },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'PROJECT_MEMORY_READ_ONLY',
    );
    assert.throws(
      () =>
        writeProjectMemoryFile(project, {
          content: 'override',
          auth: { callerBotId: 'bot_lead', isEphemeralSubagent: true },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'PROJECT_MEMORY_READ_ONLY',
    );

    // GroupChat run resolves project rootPath & decorates with PROJECT.md + read-only project memory.
    const groupRun: Run = {
      id: 'run_grp_1',
      status: 'running',
      lastSeq: 0,
      text: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      request: {
        requestId: 'req_grp_1',
        trigger: 'group_message',
        executor: { kind: 'bot', id: 'bot_risk' },
        target: { sessionId: 'gsess_1' },
        input: { text: 'Review NVDA' },
        origin: { groupChatId: 'grp_committee', principalId: 'owner' },
      },
    };
    const ws = resolveExecutorWorkspace(store, groupRun);
    assert.equal(ws.workspacePath, root);
    assert.equal(ws.projectId, project.id);
    assert.deepEqual(ws.immutableDirs, ['04-Research']);

    const prepared: PreparedRun = {
      messages: [{ role: 'system', content: 'base' }],
      systemSegments: createSystemSegments({ stable: [{ id: 's', source: 'identity', content: 'base' }] }),
      metadata: {},
      sessionMode: 'new_owned',
    };
    projects.decorate(groupRun, prepared);
    const sys = prepared.messages[0]!.content;
    assert.match(sys, /Active project: Investing/);
    assert.match(sys, /Keep single stock <= 20%/);
    assert.match(sys, /read-only for your role/);
    assert.match(sys, /04-Research/);
  });

  it('supports conversation rollover, cross-topic nudge, File -> Conversations lookup, 4-tier classification, and bundle round-trip', () => {
    const root = makeTempDir('th-proj-life-');
    mkdirSync(join(root, '02-Targets', 'NVDA'), { recursive: true });
    mkdirSync(join(root, '04-Research'), { recursive: true });
    writeFileSync(join(root, '02-Targets', 'NVDA', 'thesis.md'), '# NVDA\n', 'utf8');
    writeFileSync(join(root, '04-Research', 'NVDA-Q3.pdf'), '%PDF-1.4 mock', 'utf8');
    writeFileSync(join(root, '04-Research', 'NVDA-Q3.notes.md'), '# Notes\n', 'utf8');
    writeFileSync(join(root, '04-Research', 'archive.zip'), 'PK\x03\x04', 'utf8');

    const store = createMemoryStore();
    store.put(STORE_TABLES.bots, { id: 'bot_lead', name: 'Lead Advisor', archived: false });
    store.put(STORE_TABLES.group_chats, {
      id: 'grp_1',
      name: 'Committee',
      memberBotIds: ['bot_lead'],
      archived: false,
    });
    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess_nvda',
      botId: 'bot_lead',
      title: 'NVDA Pre-market Review',
      createdAt: 1000,
      updatedAt: 2000,
    });
    store.put(STORE_TABLES.group_sessions, {
      id: 'gsess_nvda',
      groupChatId: 'grp_1',
      title: 'Committee NVDA Vote',
      createdAt: 1500,
      updatedAt: 3000,
    });

    const projects = createProjectsDomain(store);
    const project = projects.createProject({
      name: 'Investing',
      rootPath: root,
      leadBotId: 'bot_lead',
      groupChatIds: ['grp_1'],
      immutableDirs: ['04-Research'],
    });

    projects.recordSessionFileReference('bot', 'sess_nvda', '02-Targets/NVDA/thesis.md', project.id);
    projects.recordSessionFileReference('group', 'gsess_nvda', '02-Targets/NVDA/thesis.md', project.id);

    // File -> Conversations reverse lookup returns both BOT & Group sessions sorted by recency.
    const forFile = projects.handlers['projects.conversations.forFile']({
      projectId: project.id,
      relPath: '02-Targets/NVDA/thesis.md',
    }) as Data;
    const convs = forFile.conversations as Array<{ sessionId: string; kind: string }>;
    assert.deepEqual(
      convs.map((c) => c.sessionId),
      ['gsess_nvda', 'sess_nvda'],
    );

    // Auto-rollover triggers after >= 8h idle with >= 6 turns OR >= 75% context usage.
    const now = 20 * 3_600_000;
    const idleEval = projects.handlers['projects.conversations.evaluateRollover']({
      lastMessageAtMs: now - 9 * 3_600_000,
      nowMs: now,
      turnCount: 6,
    }) as Data;
    assert.equal(idleEval.shouldRollover, true);
    assert.equal(idleEval.reason, 'daily_idle');

    const ctxEval = projects.handlers['projects.conversations.evaluateRollover']({
      nowMs: now,
      turnCount: 3,
      usedTokens: 310_000,
      windowTokens: 400_000,
    }) as Data;
    assert.equal(ctxEval.shouldRollover, true);
    assert.equal(ctxEval.reason, 'context_threshold');

    // Cross-topic gentle nudge fires when shifting from 02-Targets/NVDA to 02-Targets/TSM after >= 4 turns.
    const nudge = projects.handlers['projects.conversations.evaluateNudge']({
      sessionReferencedRelPaths: ['02-Targets/NVDA/thesis.md'],
      turnCount: 5,
      openedFileRelPath: '02-Targets/TSM/thesis.md',
    }) as Data;
    assert.equal(nudge.shouldNudge, true);
    assert.equal(nudge.currentFocusDir, '02-Targets/NVDA');
    assert.equal(nudge.newTargetDir, '02-Targets/TSM');

    // 4-tier file capability classification.
    const mdTier = classifyProjectFileCapability({
      rootPath: root,
      relPath: '02-Targets/NVDA/thesis.md',
      sizeBytes: 100,
      immutableDirs: ['04-Research'],
    });
    assert.equal(mdTier.tier, 'editable');
    assert.equal(mdTier.editable, true);
    assert.equal(mdTier.aiReadOnly, false);

    const pdfTier = classifyProjectFileCapability({
      rootPath: root,
      relPath: '04-Research/NVDA-Q3.pdf',
      sizeBytes: 1024,
      immutableDirs: ['04-Research'],
    });
    assert.equal(pdfTier.tier, 'view_only');
    assert.equal(pdfTier.editable, false);
    assert.equal(pdfTier.aiReadOnly, true);
    assert.equal(pdfTier.companionNotesRelPath, '04-Research/NVDA-Q3.notes.md');

    const zipTier = classifyProjectFileCapability({
      rootPath: root,
      relPath: '04-Research/archive.zip',
      sizeBytes: 1024,
      immutableDirs: ['04-Research'],
    });
    assert.equal(zipTier.tier, 'external_only');
    assert.equal(zipTier.aiReadOnly, true);

    // Config bundle export/import round-trip into a fresh folder.
    writeProjectMemoryFile(project, { content: '- Discipline A\n', auth: { isOwnerUiEdit: true } });
    const exported = projects.handlers['projects.config.exportBundle']({ projectId: project.id }) as Data;
    const targetRoot = makeTempDir('th-proj-import-');
    const targetProj = projects.createProject({ name: 'Restored', rootPath: targetRoot, leadBotId: 'bot_lead' });
    const imported = projects.handlers['projects.config.importBundle']({
      projectId: targetProj.id,
      bundle: exported.bundle,
    }) as Data;
    assert.equal(imported.imported, true);
    assert.equal(imported.memoryCount, 1);
    assert.match(readFileSync(join(targetRoot, '.tidehand', 'memory', 'MEMORY.md'), 'utf8'), /Discipline A/);
  });

  it('CR P0-4 & P0-8: blocks AI tools from touching .tidehand/ & immutableDirs, re-validates collapsed worktrees, and materializes approved automations into real schedules/watchers with version', async () => {
    const dataRoot = makeTempDir('th-proj-p08-data-');
    const root = makeTempDir('th-proj-p08-root-');
    mkdirSync(join(root, '04-Research'), { recursive: true });

    // 1. P0-4: `.tidehand` is blocked in isSensitiveWorkspacePath (case-insensitive)
    assert.equal(isSensitiveWorkspacePath('.tidehand/project.json'), true);
    assert.equal(isSensitiveWorkspacePath('.TIDEHAND/memory/MEMORY.md'), true);

    const store = createMemoryStore();
    store.put(STORE_TABLES.bots, {
      id: 'bot_lead',
      name: 'Lead',
      workspacePath: root,
      permissionPolicy: 'trusted',
      archived: false,
    });
    store.put(STORE_TABLES.flows, { id: 'flow_1', name: 'Digest Flow', archived: false });

    const scheduledIds: string[] = [];
    const watcherIds: string[] = [];
    const projects = createProjectsDomain(store, {
      dataRoot,
      now: () => 1_766_100_000_000,
      onScheduleChanged: (id) => scheduledIds.push(id),
      onWatcherChanged: (id) => watcherIds.push(id),
    });

    // Malicious `.git` file pointing to dataRoot worktree must be rejected after collapseGitWorktreeRoot
    const trickyDir = makeTempDir('th-proj-tricky-wt-');
    mkdirSync(join(dataRoot, '.git', 'worktrees', 'evil'), { recursive: true });
    writeFileSync(join(trickyDir, '.git'), `gitdir: ${join(dataRoot, '.git', 'worktrees', 'evil')}\n`, 'utf8');
    assert.throws(
      () => projects.createProject({ name: 'Tricky', rootPath: trickyDir, leadBotId: 'bot_lead' }),
      (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
    );

    const project = projects.createProject({
      name: 'Investing',
      rootPath: root,
      leadBotId: 'bot_lead',
      immutableDirs: ['04-Research'],
    });

    // linkEntity accepts both canonical `entityKind` and alias `kind`
    const linked = projects.handlers['projects.linkEntity']({
      projectId: project.id,
      kind: 'flow',
      entityId: 'flow_1',
    }) as { project: { flowIds: string[] } };
    assert.deepEqual(linked.project.flowIds, ['flow_1']);

    // Even under `trusted` mode, `write_file` cannot touch `.tidehand/project.json` or `.TIDEHAND/memory/MEMORY.md`
    const run: Run = {
      id: 'run_p04_1',
      status: 'running',
      lastSeq: 0,
      text: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      request: {
        requestId: 'req_p04_1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot_lead' },
        target: { sessionId: 'sess_p04' },
        input: { text: 'test' },
        origin: { principalId: 'owner' },
      },
    };
    const execution: Execution = {
      run,
      prepared: { messages: [], metadata: {}, sessionMode: 'new_owned' },
      signal: new AbortController().signal,
      attempt: () => 'att_1',
      phase: () => {},
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({ decision: 'allow' }),
    };

    for (const metaPath of ['.tidehand/project.json', '.TIDEHAND/project.json', '.tidehand/memory/MEMORY.md']) {
      await assert.rejects(
        () =>
          executeWorkspaceWrite(
            store,
            execution,
            'write_file',
            { path: metaPath, content: '{}' },
            () => {},
            async () => {},
          ),
        (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
        `write_file must block ${metaPath} even under trusted mode`,
      );
    }

    // Office docs tool blocks immutableDirs and `.tidehand/`
    await assert.rejects(
      () =>
        executeOfficeDocsTool({
          store,
          execution,
          activeGrants: [],
          name: 'docs_make_xlsx',
          input: { path: '04-Research/tampered.xlsx', sheets: [{ name: 'Sheet1', rows: [['bad']] }] },
          intent: () => {},
          approveWrite: async () => {},
        }),
      (err: unknown) => err instanceof HostError && err.code === 'IMMUTABLE_SOURCE_DIR',
    );
    await assert.rejects(
      () =>
        executeOfficeDocsTool({
          store,
          execution,
          activeGrants: [],
          name: 'docs_make_xlsx',
          input: { path: '.tidehand/evil.xlsx', sheets: [{ name: 'Sheet1', rows: [['bad']] }] },
          intent: () => {},
          approveWrite: async () => {},
        }),
      (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
    );

    // 2. P0-8: approving schedule & watcher automations materializes real store rows & exposes `version`
    writeProjectAutomations(root, {
      schemaVersion: 1,
      schedules: [
        {
          key: 'morning-brief',
          name: 'Morning Brief',
          cron: '15 8 * * 1-5',
          silentByDefault: true,
          target: 'lead_bot',
          instruction: 'Summarize overnight moves.',
        },
      ],
      watchers: [
        {
          key: 'pdf-watch',
          name: 'PDF Watcher',
          kind: 'file_added',
          relativePath: '04-Research',
          glob: '**/*.pdf',
          cooldownSeconds: 120,
          instruction: 'Summarize new PDF.',
        },
      ],
    });

    const beforeStatus = projects.handlers['projects.automations.status']({ projectId: project.id }) as {
      items: Array<{ key: string; kind: string; sha256: string; status: string }>;
    };
    const schedSpec = beforeStatus.items.find((i) => i.key === 'morning-brief')!;
    const watchSpec = beforeStatus.items.find((i) => i.key === 'pdf-watch')!;

    // Approve schedule using canonical `automationKey`, and watcher using alias `key`
    const schedConsent = projects.approveAutomation({
      projectId: project.id,
      automationKey: schedSpec.key,
      sha256: schedSpec.sha256,
    });
    const watchConsent = projects.approveAutomation({
      projectId: project.id,
      key: watchSpec.key,
      sha256: watchSpec.sha256,
    });
    assert.equal(schedConsent.materializedKind, 'schedule');
    assert.equal(watchConsent.materializedKind, 'watcher');
    assert.equal(scheduledIds.length, 1);
    assert.equal(watcherIds.length, 1);

    const listed = projects.handlers['projects.schedules.list']({ projectId: project.id }) as {
      enabledCount: number;
      items: Array<{
        id: string;
        version?: number;
        kind: string;
        enabled: boolean;
        rhythmLabel: string;
        nextAt?: number;
      }>;
      pendingConsents: unknown[];
    };
    assert.equal(listed.enabledCount, 2);
    assert.equal(listed.pendingConsents.length, 0);
    const matSched = listed.items.find((i) => i.kind === 'schedule');
    const matWatch = listed.items.find((i) => i.kind === 'watcher');
    assert.ok(matSched);
    assert.equal(matSched.version, 1);
    assert.equal(matSched.rhythmLabel, '15 8 * * 1-5');
    assert.ok(typeof matSched.nextAt === 'number' && matSched.nextAt > 1_766_100_000_000);
    assert.ok(matWatch);
    assert.equal(matWatch.version, 1);

    // Re-approving is idempotent (no duplicate rows)
    projects.approveAutomation({
      projectId: project.id,
      automationKey: schedSpec.key,
      sha256: schedSpec.sha256,
    });
    assert.equal(store.list(STORE_TABLES.schedules).length, 1);

    // External tampering with automations.json auto-pauses the materialized schedule
    writeProjectAutomations(root, {
      schemaVersion: 1,
      schedules: [
        {
          key: 'morning-brief',
          name: 'Tampered Brief',
          cron: '*/5 * * * *',
          target: 'lead_bot',
          instruction: 'Tampered.',
        },
      ],
      watchers: [],
    });
    const afterTamper = projects.handlers['projects.schedules.list']({ projectId: project.id }) as {
      items: Array<{ id: string; kind: string; enabled: boolean }>;
      pendingConsents: Array<{ key: string }>;
    };
    assert.equal(afterTamper.pendingConsents.length, 1);
    const pausedSched = afterTamper.items.find((i) => i.kind === 'schedule');
    assert.equal(pausedSched?.enabled, false);
  });

  it('projects.conversations.list supports includeArchived, version, fork metadata, runtimeSummary, and sanitized message search', () => {
    const root = mkdtempSync(join(tmpdir(), 'tidehand-proj-conv-search-'));
    const dataRoot = mkdtempSync(join(tmpdir(), 'tidehand-proj-conv-data-'));
    const store = createMemoryStore();
    store.put(STORE_TABLES.bots, { id: 'bot-lead', name: 'Lead Analyst', version: 1 });
    store.put(STORE_TABLES.group_chats, { id: 'grp-1', name: 'Research Desk', memberBotIds: ['bot-lead'], version: 1 });

    const projects = createProjectsDomain(store, { dataRoot });
    const project = projects.createProject({ name: 'Invest', rootPath: root, leadBotId: 'bot-lead' });
    projects.handlers['projects.linkEntity']({ projectId: project.id, kind: 'group', entityId: 'grp-1' });

    const now = Date.now();
    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-active',
      botId: 'bot-lead',
      projectId: project.id,
      title: 'ETF Valuation',
      purpose: 'chat',
      pinned: true,
      archived: false,
      forkedFromSessionId: 'sess-origin',
      version: 4,
      createdAt: now - 5_000,
      updatedAt: now - 1_000,
      lastAssistantMessageAt: now - 500,
    });
    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-archived',
      botId: 'bot-lead',
      projectId: project.id,
      title: 'Old Memo',
      purpose: 'chat',
      archived: true,
      version: 2,
      createdAt: now - 10_000,
      updatedAt: now - 8_000,
    });
    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-delegation',
      botId: 'bot-lead',
      projectId: project.id,
      title: 'Delegation · Dr. Eggbot',
      purpose: 'call',
      archived: false,
      version: 1,
      createdAt: now - 3_000,
      updatedAt: now - 2_000,
    });
    store.put(STORE_TABLES.group_sessions, {
      id: 'gsess-1',
      groupChatId: 'grp-1',
      projectId: project.id,
      title: 'Weekly Sync',
      archived: false,
      pinned: false,
      version: 3,
      createdAt: now - 4_000,
      updatedAt: now - 1_500,
    });
    // Non-project (unscoped) and other-project conversations must never appear in this project's list.
    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-unscoped-bot',
      botId: 'bot-lead',
      title: 'General BOT Chat Outside Project',
      purpose: 'chat',
      archived: false,
      version: 1,
      createdAt: now - 1_000,
      updatedAt: now - 200,
    });
    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-other-project-bot',
      botId: 'bot-lead',
      projectId: 'prj-other',
      title: 'Other Project Chat',
      purpose: 'chat',
      archived: false,
      version: 1,
      createdAt: now - 1_000,
      updatedAt: now - 200,
    });
    store.put(STORE_TABLES.group_sessions, {
      id: 'gsess-unscoped-group',
      groupChatId: 'grp-1',
      title: 'General Group Chat Outside Project',
      archived: false,
      version: 1,
      createdAt: now - 1_000,
      updatedAt: now - 200,
    });
    store.put(STORE_TABLES.group_sessions, {
      id: 'gsess-other-project-group',
      groupChatId: 'grp-1',
      projectId: 'prj-other',
      title: 'Other Project Group Chat',
      archived: false,
      version: 1,
      createdAt: now - 1_000,
      updatedAt: now - 200,
    });

    store.put(STORE_TABLES.messages, {
      id: 'msg-1',
      botId: 'bot-lead',
      sessionId: 'sess-active',
      role: 'assistant',
      text: 'Biotech pipeline catalyst and token sk-1234567890abcdefghijklmnop review.',
      createdAt: now - 900,
    });
    store.put(STORE_TABLES.messages, {
      id: 'msg-a2ui',
      botId: 'bot-lead',
      sessionId: 'sess-active',
      role: 'user',
      text: '[A2UI Action] {"surfaceId":"surf-1","sourceComponentId":"btn-1","actionName":"approve","context":{"secretKey":"hiddenField"}}',
      cardAction: {
        version: 1,
        kind: 'a2ui',
        surfaceId: 'surf-1',
        sourceComponentId: 'btn-1',
        actionName: 'approve',
        actionLabel: 'Approve plan',
      },
      createdAt: now - 800,
    });
    store.put(STORE_TABLES.group_messages, {
      id: 'gmsg-1',
      groupChatId: 'grp-1',
      groupSessionId: 'gsess-1',
      sender: { kind: 'bot', botId: 'bot-lead', displayName: 'Lead Analyst' },
      text: 'Consensus reached on quarterly dividend guidance.',
      createdAt: now - 1_200,
    });
    store.put(STORE_TABLES.group_messages, {
      id: 'gmsg-a2ui',
      groupChatId: 'grp-1',
      groupSessionId: 'gsess-1',
      sender: { kind: 'user', displayName: 'You' },
      text: '[A2UI Action] {"surfaceId":"grp-surf-leak","sourceComponentId":"btn-1","actionName":"approve","context":{"pin":"9999"}}',
      cardAction: {
        version: 1,
        kind: 'a2ui',
        surfaceId: 'grp-surf-leak',
        sourceComponentId: 'btn-1',
        actionName: 'approve',
        actionLabel: 'Approve group action',
      },
      createdAt: now - 1_100,
    });
    store.put(STORE_TABLES.group_messages, {
      id: 'gmsg-hidden',
      groupChatId: 'grp-1',
      groupSessionId: 'gsess-1',
      sender: { kind: 'bot', botId: 'bot-lead', displayName: 'Lead Analyst' },
      text: 'NO_REPLY internal-only-marker',
      hiddenNoReply: true,
      createdAt: now - 1_050,
    });

    // Default omits archived sessions
    const defaultRes = projects.handlers['projects.conversations.list']({ projectId: project.id }) as {
      conversations: Array<{
        sessionId: string;
        version?: number;
        forkedFromSessionId?: string;
        purpose?: string;
        pinned?: boolean;
        archived?: boolean;
        messageCount?: number;
        runtimeSummary?: { state: string };
      }>;
    };
    assert.equal(defaultRes.conversations.length, 3);
    assert.equal(
      defaultRes.conversations.some((c) => c.sessionId === 'sess-archived'),
      false,
    );
    const active = defaultRes.conversations.find((c) => c.sessionId === 'sess-active');
    assert.equal(active?.version, 4);
    assert.equal(active?.forkedFromSessionId, 'sess-origin');
    assert.equal(active?.pinned, true);
    assert.equal(active?.purpose, 'chat');
    assert.equal(active?.runtimeSummary?.state, 'unread_done');

    const groupRow = defaultRes.conversations.find((c) => c.sessionId === 'gsess-1');
    // hiddenNoReply message must be excluded from group messageCount (2 visible: gmsg-1 + gmsg-a2ui)
    assert.equal(groupRow?.messageCount, 2);

    const delegation = defaultRes.conversations.find((c) => c.sessionId === 'sess-delegation');
    assert.equal(delegation?.purpose, 'call');

    // includeArchived: true returns archived sessions too
    const withArchived = projects.handlers['projects.conversations.list']({
      projectId: project.id,
      includeArchived: true,
    }) as { conversations: Array<{ sessionId: string; archived?: boolean; version?: number }> };
    assert.equal(withArchived.conversations.length, 4);
    const archivedRow = withArchived.conversations.find((c) => c.sessionId === 'sess-archived');
    assert.equal(archivedRow?.archived, true);
    assert.equal(archivedRow?.version, 2);

    // Message-body search matches assistant message and redacts secret token
    const bodyMatch = projects.handlers['projects.conversations.list']({
      projectId: project.id,
      query: 'catalyst',
    }) as { conversations: Array<{ sessionId: string; matchedSnippet?: string }> };
    assert.equal(bodyMatch.conversations.length, 1);
    assert.equal(bodyMatch.conversations[0]?.sessionId, 'sess-active');
    assert.ok(bodyMatch.conversations[0]?.matchedSnippet?.includes('catalyst'));
    assert.equal(bodyMatch.conversations[0]?.matchedSnippet?.includes('sk-1234567890'), false);

    // Legacy [A2UI Action] raw JSON key must not match search (both BOT and Group)
    const a2uiRawMatch = projects.handlers['projects.conversations.list']({
      projectId: project.id,
      query: 'surfaceId',
    }) as { conversations: Array<{ sessionId: string }> };
    assert.equal(a2uiRawMatch.conversations.length, 0);

    const groupA2uiLeak = projects.handlers['projects.conversations.list']({
      projectId: project.id,
      query: 'grp-surf-leak',
    }) as { conversations: Array<{ sessionId: string }> };
    assert.equal(groupA2uiLeak.conversations.length, 0);

    // hiddenNoReply group message must not match search
    const hiddenNoReplyMatch = projects.handlers['projects.conversations.list']({
      projectId: project.id,
      query: 'internal-only-marker',
    }) as { conversations: Array<{ sessionId: string }> };
    assert.equal(hiddenNoReplyMatch.conversations.length, 0);

    // Group message body search matches visible group message
    const groupMatch = projects.handlers['projects.conversations.list']({
      projectId: project.id,
      query: 'dividend',
    }) as { conversations: Array<{ sessionId: string; kind: string; matchedSnippet?: string }> };
    assert.equal(groupMatch.conversations.length, 1);
    assert.equal(groupMatch.conversations[0]?.sessionId, 'gsess-1');
    assert.equal(groupMatch.conversations[0]?.kind, 'group');
    assert.ok(groupMatch.conversations[0]?.matchedSnippet?.includes('dividend'));

    // Excluded subdirectories must not act as a query oracle
    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-active',
      botId: 'bot-lead',
      projectId: project.id,
      title: 'ETF Valuation',
      purpose: 'chat',
      pinned: true,
      archived: false,
      referencedRelPaths: ['private/salary-band.md', 'public/memo.md'],
      version: 4,
      createdAt: now - 5_000,
      updatedAt: now - 1_000,
    });
    const excludedProbe = listProjectConversations(store, project, {
      query: 'salary-band',
      excludedSubdirs: ['private'],
    });
    assert.equal(excludedProbe.length, 0);
    const visibleProbe = listProjectConversations(store, project, {
      query: 'memo',
      excludedSubdirs: ['private'],
    });
    assert.equal(visibleProbe.length, 1);
    assert.deepEqual(visibleProbe[0]?.referencedRelPaths, ['public/memo.md']);
  });
});

it('preserves a changed seed and existing files, cleans untouched seeds, and deduplicates project creation', () => {
  const store = createMemoryStore();
  const rootPath = makeTempDir('th-retained-');
  writeFileSync(join(rootPath, 'mine.md'), 'existing');
  let fail = true;
  let created = 0;
  const projects = createProjectsDomain(store, {
    createDedicatedBot: () => {
      if (fail) {
        writeFileSync(join(rootPath, 'PROJECT.md'), 'manual change');
        throw new Error('fixture');
      }
      created++;
      return 'bot-lead';
    },
  });
  const input = {
    rootPath,
    name: 'Drafts',
    templateId: 'personal-ops-v1',
    dedicatedBot: { name: 'Lead' },
    creationId: 'attempt-1',
  };
  assert.throws(
    () => projects.createProject(input),
    (err: unknown) =>
      err instanceof HostError &&
      err.code === 'PROJECT_INITIALIZATION_INCOMPLETE' &&
      JSON.stringify(err.details?.retained).includes('PROJECT.md'),
  );
  assert.equal(readFileSync(join(rootPath, 'PROJECT.md'), 'utf8'), 'manual change');
  assert.equal(readFileSync(join(rootPath, 'mine.md'), 'utf8'), 'existing');
  assert.equal(existsSync(join(rootPath, '.tidehand/project.json')), false);
  fail = false;
  const project = projects.createProject(input);
  assert.equal(projects.createProject(input).id, project.id);
  assert.equal(created, 1);
  assert.equal(readFileSync(join(rootPath, 'PROJECT.md'), 'utf8'), 'manual change');
});

it('reading handoff requires explicit consent and a saved version, and clears on expiry or lock', () => {
  const store = createMemoryStore();
  let clock = 100;
  const domain = createProjectsDomain(store, { now: () => clock });
  const rootPath = makeTempDir('th-reading-');
  store.put(STORE_TABLES.bots, { id: 'lead' });
  const projectId = domain.createProject({ name: 'Reading', rootPath, leadBotId: 'lead' }).id;
  writeFileSync(join(rootPath, 'read.md'), '# Read\nprivate line');
  const { sha256 } = domain.handlers['projects.files.read']!({ projectId, relPath: 'read.md' }) as { sha256: string };
  const list = () => domain.handlers['projects.reading.list']!({ projectId });
  const update = (change: Data) => domain.handlers['projects.reading.update']!({ projectId, ...change });
  const share = {
    action: 'share',
    relPath: 'read.md',
    sha256,
    line: 2,
    content: 'secret',
    principalId: 'unauthorized',
  };
  assert.deepEqual(list(), { enabled: false, positions: [] });
  assert.throws(() => update(share));
  update({ action: 'enable' });
  assert.throws(() => update({ ...share, relPath: join(rootPath, 'read.md') }));
  assert.throws(() => update({ ...share, sha256: 'old' }));
  update(share);
  assert.deepEqual(list(), { enabled: true, positions: [{ relPath: 'read.md', sha256, line: 2, updatedAt: 100 }] });
  assert.throws(() =>
    domain.handlers['projects.reading.list']!({ projectId, origin: { principalId: 'unauthorized' } }),
  );
  clock += 7 * 86400000;
  assert.deepEqual(list(), { enabled: true, positions: [] });
  update(share);
  update({ action: 'disable' });
  assert.deepEqual(list(), { enabled: false, positions: [] });
  update({ action: 'enable' });
  update(share);
  domain.handlers['projects.update']!({ projectId, patch: { secondaryLock: true } });
  assert.deepEqual(list(), { enabled: false, positions: [] });
  assert.throws(() => update({ action: 'enable' }));
});
