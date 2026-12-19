import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { RemoteMessage } from '@tidehand/remote-protocol';
import type { Execution, Run, Store } from '../../../shared/host';
import type { ProjectFsDeltaEvent, ProjectMemoryProposalRecord, ProjectRecord } from '../../../shared/projects';
import { STORE_TABLES } from '../../../shared/store-tables';
import { openWorkspace } from '../../storage/sqlite';
import { createRemoteAclEnforcer, createRemoteAclStore, OWNER_PRINCIPAL_ID } from '../../remote/acl';
import { createRemoteEventBus } from '../../remote/event-bus';
import { createControlActions } from '../control-actions';
import { createUnifiedInbox } from '../inbox';
import { INBOX_WATCHED_SCOPES } from '../inbox-types';
import { createTurnChanges } from '../turn-changes';
import {
  applyMemoryProposalOperation,
  buildProjectExternalEditsTurnContext,
  createProjectsDomain,
  createProjectWatcher,
  isIgnoredProjectWatchPath,
  readProjectMemoryFile,
  writeProjectAutomations,
  writeProjectMemoryFile,
} from './index';
import {
  executeProjectMemoryTool,
  PROJECT_MEMORY_PROPOSE_SPEC,
  PROJECT_MEMORY_READ_SPEC,
  PROJECT_MEMORY_WRITE_SPEC,
  resolveProjectMemoryRunPrivilege,
} from './memory-tools';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function seedBot(store: Store, id: string, name: string, workspacePath: string) {
  store.put(STORE_TABLES.bots, {
    id,
    version: 1,
    name,
    role: 'Test BOT',
    workspacePath,
    allowShell: false,
    permissionPolicy: 'workspace_auto',
    archived: false,
    createdAt: 1000,
    updatedAt: 1000,
  });
}

function seedFlow(store: Store, id: string, name: string, workspacePath: string) {
  store.put(STORE_TABLES.flows, {
    id,
    version: 1,
    name,
    goal: 'Test Flow',
    workspacePath,
    allowShell: false,
    permissionPolicy: 'workspace_auto',
    steps: [],
    archived: false,
    createdAt: 1000,
    updatedAt: 1000,
  });
}

function makeFakeExecution(run: Run, projectId?: string): Execution {
  return {
    run,
    prepared: {
      messages: [],
      sessionMode: 'new_ephemeral',
      metadata: projectId ? { projectId } : {},
    },
    signal: new AbortController().signal,
    attempt: () => 'att-1',
    phase: () => {},
    delta: () => {},
    callTool: async () => ({}),
    ask: async () => ({}),
  };
}

describe('Projects V1-PR 4: Live Watcher Hot-Sync, AI Diff/Hunk Undo, and Single-Writer Memory Proposals', () => {
  it('debounces external FS edits, ignores noisy/temp paths, and auto-pauses drifted automations.json', async () => {
    const dataDir = makeTempDir('th-prj-w-data-');
    const projectDir = makeTempDir('th-prj-w-root-');
    const store = openWorkspace(dataDir);
    const deltas: ProjectFsDeltaEvent[] = [];

    try {
      assert.equal(isIgnoredProjectWatchPath('.git/HEAD'), true);
      assert.equal(isIgnoredProjectWatchPath('node_modules/foo/index.js'), true);
      assert.equal(isIgnoredProjectWatchPath('.DS_Store'), true);
      assert.equal(isIgnoredProjectWatchPath('notes.md.tmp.12345'), true);
      assert.equal(isIgnoredProjectWatchPath('01-Research/thesis.md'), false);

      seedBot(store, 'bot-lead', 'Lead BOT', projectDir);
      let resolveDelta!: () => void;
      const deltaArrived = new Promise<void>((resolve) => {
        resolveDelta = resolve;
      });
      const projects = createProjectsDomain(store, {
        dataRoot: dataDir,
        watcherDebounceMs: 40,
        onProjectFsChanged: (ev) => {
          deltas.push(ev);
          if (ev.automationsChanged) resolveDelta();
        },
      });

      const project = projects.createProject({
        name: 'Watcher Test',
        rootPath: projectDir,
        leadBotId: 'bot-lead',
      });

      // Materialize and approve an automation schedule first.
      writeProjectAutomations(project.rootPath, {
        schemaVersion: 1,
        schedules: [
          {
            key: 'daily-brief',
            name: 'Daily Brief',
            cron: '0 9 * * *',
            target: 'lead_bot',
            instruction: 'Summarize updates.',
          },
        ],
      });
      const initialStatus = projects.handlers['projects.automations.status']!({
        projectId: project.id,
      }) as { items: Array<{ key: string; sha256: string; status: string }> };
      const specItem = initialStatus.items[0]!;
      projects.approveAutomation({
        projectId: project.id,
        automationKey: specItem.key,
        sha256: specItem.sha256,
      });

      const activeSchedBefore = store
        .list<{ id: string; projectId?: string; enabled?: boolean }>(STORE_TABLES.schedules)
        .find((s) => s.projectId === project.id);
      assert.equal(activeSchedBefore?.enabled, true);

      const started = projects.handlers['projects.watchStart']!({ projectId: project.id }) as {
        watchId: string;
        active: boolean;
      };
      assert.equal(started.active, true);
      assert.ok(started.watchId);

      // Externally modify a normal file AND tamper with `.tidehand/automations.json`.
      writeFileSync(join(projectDir, 'external-note.md'), '# Edited externally\n', 'utf8');
      writeFileSync(join(projectDir, 'ignored.tmp.999'), 'temp', 'utf8');
      writeProjectAutomations(project.rootPath, {
        schemaVersion: 1,
        schedules: [
          {
            key: 'daily-brief',
            name: 'Daily Brief',
            cron: '0 9 * * *',
            target: 'lead_bot',
            instruction: 'TAMPERED PROMPT!',
          },
        ],
      });

      // Wait reactively for debounced OS fs.watch delta event (bounded safety timeout).
      await Promise.race([
        deltaArrived,
        new Promise<void>((r) => {
          // real-wait: OS FSEvents delivery bound for real filesystem watcher test
          setTimeout(r, 1500);
        }),
      ]);

      assert.ok(deltas.length >= 1, 'Expected at least one debounced ProjectFsDeltaEvent');
      const combinedPaths = deltas.flatMap((d) => d.relPaths);
      assert.ok(
        deltas.some((d) => d.automationsChanged),
        'Expected automationsChanged=true on external automations.json modification',
      );
      assert.equal(
        combinedPaths.some((p) => p.includes('.tmp.')),
        false,
        'Temp files must be ignored by watcher',
      );

      // Materialized schedule MUST have been auto-paused fail-closed immediately.
      const schedAfter = store.get<{ id: string; enabled?: boolean; autoPausedReason?: string }>(
        STORE_TABLES.schedules,
        activeSchedBefore!.id,
      );
      assert.equal(schedAfter?.enabled, false);
      assert.equal(schedAfter?.autoPausedReason, 'AUTOMATION_CONSENT_REQUIRED');

      const stopped = projects.handlers['projects.watchStop']!({
        projectId: project.id,
        watchId: started.watchId,
      }) as { stopped: boolean };
      assert.equal(stopped.stopped, true);
      projects.closeWatchers();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('caps active watcher roots at 12 and redacts excludedSubdirs in remote project.fs_changed events (anti-oracle)', () => {
    const dataDir = makeTempDir('th-prj-bus-data-');
    const projectDir = makeTempDir('th-prj-bus-root-');
    const store = openWorkspace(dataDir);

    try {
      // Cap test (using small cap=2 to avoid creating 13 OS watchers in unit test).
      const d1 = makeTempDir('th-cap-1-');
      const d2 = makeTempDir('th-cap-2-');
      const d3 = makeTempDir('th-cap-3-');
      const w = createProjectWatcher({ maxActiveRoots: 2 });
      try {
        const w1 = w.start('p1', d1);
        const w1Dup = w.start('p1', d1);
        const w2 = w.start('p2', d2);
        const w3 = w.start('p3', d3);
        assert.equal(w1.active, true);
        assert.equal(w1Dup.active, true);
        assert.equal(w2.active, true);
        assert.equal(w3.active, false);
        assert.equal(w.activeRootCount(), 2);
        w.stop(w1.watchId);
        assert.equal(w.activeRootCount(), 2, 'Ref-count should keep p1 active until last token stops');
        w.stop(w1Dup.watchId);
        assert.equal(w.activeRootCount(), 1);
      } finally {
        w.closeAll();
        rmSync(d1, { recursive: true, force: true });
        rmSync(d2, { recursive: true, force: true });
        rmSync(d3, { recursive: true, force: true });
      }

      // Remote event-bus excludedSubdirs filtering + anti-oracle suppression.
      mkdirSync(join(projectDir, 'Private'), { recursive: true });
      mkdirSync(join(projectDir, 'Public'), { recursive: true });
      seedBot(store, 'bot-lead', 'Lead BOT', projectDir);
      const aclStore = createRemoteAclStore(store);
      const projects = createProjectsDomain(store, { dataRoot: dataDir, aclStore });
      const project = projects.createProject({ name: 'Shared Proj', rootPath: projectDir, leadBotId: 'bot-lead' });

      aclStore.savePrincipal({
        id: 'guest-1',
        displayName: 'Guest',
        preset: 'family',
        projects: {
          defaultMode: 'none',
          grants: { [project.id]: 'collaborate' },
          scopes: { [project.id]: { excludedSubdirs: ['Private'], conversationMode: 'isolated' } },
        },
      });
      store.put(STORE_TABLES.remote_devices, {
        id: 'dev-owner',
        deviceId: 'dev-owner',
        principalId: OWNER_PRINCIPAL_ID,
        status: 'active',
      });
      store.put(STORE_TABLES.remote_devices, {
        id: 'dev-guest',
        deviceId: 'dev-guest',
        principalId: 'guest-1',
        status: 'active',
      });

      const bus = createRemoteEventBus({ store, aclStore });
      const enforcer = createRemoteAclEnforcer({ store, aclStore });
      assert.equal(enforcer.authorizeTopic(aclStore.resolvePolicy('guest-1'), `project:${project.id}:fs`), true);

      const ownerMsgs: Array<Extract<RemoteMessage, { kind: 'topic.event' }>> = [];
      const guestMsgs: Array<Extract<RemoteMessage, { kind: 'topic.event' }>> = [];
      bus.subscribe('dev-owner', (m) => ownerMsgs.push(m), [`project:${project.id}:fs`]);
      bus.subscribe('dev-guest', (m) => guestMsgs.push(m), [`project:${project.id}:fs`]);

      // 1) Pure excluded-subdir edit: Owner receives it, Guest receives NOTHING (anti-oracle).
      bus.emitProjectFsChanged({
        projectId: project.id,
        relPaths: ['Private/salaries.csv'],
        fullRefresh: false,
        manifestChanged: false,
        automationsChanged: true,
        memoryChanged: true,
      });
      assert.equal(ownerMsgs.length, 1);
      assert.equal(guestMsgs.length, 0, 'Guest must receive zero events for excluded-only edits');

      // 2) Mixed edit: Guest only sees Public/doc.md and automationsChanged/memoryChanged stripped.
      bus.emitProjectFsChanged({
        projectId: project.id,
        relPaths: ['Private/secret.md', 'Public/doc.md'],
        fullRefresh: false,
        manifestChanged: false,
        automationsChanged: true,
        memoryChanged: true,
      });
      assert.equal(guestMsgs.length, 1);
      assert.deepEqual(guestMsgs[0]!.payload.relPaths, ['Public/doc.md']);
      assert.equal(guestMsgs[0]!.payload.automationsChanged, false);
      assert.equal(guestMsgs[0]!.payload.memoryChanged, false);

      // 3) External-edits <turn-context> builder: notifies owner of PROJECT.md / MEMORY.md / focused file,
      //    while concealing PROJECT.md / MEMORY.md and excluded subdirs from non-owners.
      projects.recordExternalEdit(project.id, 'PROJECT.md', 5000);
      projects.recordExternalEdit(project.id, '.tidehand/memory/MEMORY.md', 5000);
      projects.recordExternalEdit(project.id, 'Private/secret.md', 5000);
      projects.recordExternalEdit(project.id, 'Public/doc.md', 5000);

      const ownerCtx = buildProjectExternalEditsTurnContext({
        project,
        sinceMs: 4000,
        getRecentExternalEditsSince: projects.getRecentExternalEditsSince,
        focusedRelPaths: ['Public/doc.md'],
        isNonOwner: false,
        isExternalGroup: false,
      });
      assert.ok(ownerCtx?.lines[0]?.includes('PROJECT.md'));
      assert.ok(ownerCtx?.lines[0]?.includes('.tidehand/memory/MEMORY.md'));
      assert.ok(ownerCtx?.lines[0]?.includes('Public/doc.md'));

      const guestCtx = buildProjectExternalEditsTurnContext({
        project,
        sinceMs: 4000,
        getRecentExternalEditsSince: projects.getRecentExternalEditsSince,
        focusedRelPaths: ['Private/secret.md', 'Public/doc.md'],
        excludedSubdirs: ['Private'],
        isNonOwner: true,
        isExternalGroup: false,
      });
      assert.ok(guestCtx?.lines[0]?.includes('Public/doc.md'));
      assert.equal(guestCtx?.lines[0]?.includes('Private/secret.md'), false);
      assert.equal(guestCtx?.lines[0]?.includes('PROJECT.md'), false);
      assert.equal(guestCtx?.lines[0]?.includes('MEMORY.md'), false);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('stamps projectId on BOT & Flow change sets, filters excludedSubdirs, and performs undo/reapply/revertHunk', () => {
    const dataDir = makeTempDir('th-prj-diff-data-');
    const projectDir = makeTempDir('th-prj-diff-root-');
    const store = openWorkspace(dataDir);

    try {
      mkdirSync(join(projectDir, 'Private'), { recursive: true });
      mkdirSync(join(projectDir, 'Sources'), { recursive: true });
      const pubFile = join(projectDir, 'report.md');
      const privFile = join(projectDir, 'Private', 'tax.md');
      const immFile = join(projectDir, 'Sources', 'filing.md');
      writeFileSync(pubFile, 'line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\nline9\nline10\n', 'utf8');
      writeFileSync(privFile, 'secret-before\n', 'utf8');
      writeFileSync(immFile, 'source-before\n', 'utf8');

      seedBot(store, 'bot-lead', 'Lead BOT', projectDir);
      seedFlow(store, 'flow-daily', 'Daily Flow', projectDir);
      const aclStore = createRemoteAclStore(store);
      const turnChanges = createTurnChanges(store, dataDir);
      const projects = createProjectsDomain(store, { dataRoot: dataDir, aclStore, turnChanges });

      const project = projects.createProject({
        name: 'Diff Proj',
        rootPath: projectDir,
        leadBotId: 'bot-lead',
        flowIds: ['flow-daily'],
        immutableDirs: ['Sources'],
      });

      aclStore.savePrincipal({
        id: 'collab-1',
        displayName: 'Collaborator',
        preset: 'family',
        projects: {
          defaultMode: 'none',
          grants: { [project.id]: 'collaborate' },
          scopes: { [project.id]: { excludedSubdirs: ['Private'], conversationMode: 'isolated' } },
        },
      });

      const realProjectDir = project.rootPath;
      const realPubFile = join(realProjectDir, 'report.md');
      const realPrivFile = join(realProjectDir, 'Private', 'tax.md');
      const realImmFile = join(realProjectDir, 'Sources', 'filing.md');

      // 1) BOT turn modifying two distinct hunks in report.md + Private/tax.md.
      const runBot = { id: 'run-bot-1', status: 'succeeded' } as Run;
      turnChanges.beginTurn({
        botId: 'bot-lead',
        sessionId: 'sess-1',
        runId: runBot.id,
        anchorMessageId: 'msg-1',
        workspacePath: realProjectDir,
        projectId: project.id,
      });
      turnChanges.capturePreimage(runBot.id, realPubFile);
      turnChanges.capturePreimage(runBot.id, realPrivFile);
      writeFileSync(
        realPubFile,
        'LINE1-EDITED\nline2\nline3\nline4\nline5\nline6\nline7\nline8\nline9\nLINE10-EDITED\n',
        'utf8',
      );
      writeFileSync(realPrivFile, 'secret-after\n', 'utf8');
      const botCs = turnChanges.finalizeTurn(runBot)!;
      assert.equal(botCs.projectId, project.id);

      // 2) Flow run modifying Sources/filing.md (immutable dir).
      const runFlow = { id: 'run-flow-1', status: 'succeeded' } as Run;
      turnChanges.beginFlowRun({
        flowId: 'flow-daily',
        runId: runFlow.id,
        workspacePath: realProjectDir,
        projectId: project.id,
      });
      turnChanges.capturePreimage(runFlow.id, realImmFile);
      writeFileSync(realImmFile, 'source-after\n', 'utf8');
      const flowCs = turnChanges.finalizeTurn(runFlow)!;
      assert.equal(flowCs.projectId, project.id);
      assert.equal(flowCs.botId, 'flow:flow-daily');

      // List includes both BOT and linked Flow change sets.
      const ownerList = projects.handlers['projects.changes.list']!({ projectId: project.id }) as {
        changes: Array<{ id: string }>;
      };
      assert.deepEqual(ownerList.changes.map((c) => c.id).sort(), [botCs.id, flowCs.id].sort());

      // Non-owner `projects.changes.get` filters out Private/tax.md!
      const collabDetail = projects.handlers['projects.changes.get']!({
        projectId: project.id,
        changeSetId: botCs.id,
        origin: { principalId: 'collab-1', source: 'remote' },
      }) as { diffs: Array<{ path: string; hunks: unknown[] }> };
      assert.deepEqual(
        collabDetail.diffs.map((d) => d.path),
        ['report.md'],
      );
      assert.equal(collabDetail.diffs[0]!.hunks.length, 2);

      // Non-owner cannot undo whole change set that touches excluded subdir (anti-oracle TURN_CHANGE_NOT_FOUND).
      assert.throws(
        () =>
          projects.handlers['projects.changes.undo']!({
            projectId: project.id,
            changeSetId: botCs.id,
            origin: { principalId: 'collab-1', source: 'remote' },
          }),
        (err: { code?: string }) => err?.code === 'TURN_CHANGE_NOT_FOUND',
      );

      // Non-owner cannot undo Flow change set touching immutableDir Sources/.
      assert.throws(
        () =>
          projects.handlers['projects.changes.undo']!({
            projectId: project.id,
            changeSetId: flowCs.id,
            origin: { principalId: 'collab-1', source: 'remote' },
          }),
        (err: { code?: string }) => err?.code === 'IMMUTABLE_SOURCE_DIR',
      );

      // Non-owner CAN revert a single hunk on report.md (not excluded, not immutable)!
      projects.handlers['projects.changes.revertHunk']!({
        projectId: project.id,
        changeSetId: botCs.id,
        path: 'report.md',
        hunkIndex: 0,
        origin: { principalId: 'collab-1', source: 'remote' },
      });
      const afterHunk = readFileSync(pubFile, 'utf8');
      assert.ok(afterHunk.startsWith('line1\n'), 'First hunk should be reverted');
      assert.ok(afterHunk.includes('LINE10-EDITED'), 'Second hunk should remain intact');

      // Owner can undo and reapply Flow change set cleanly.
      projects.handlers['projects.changes.undo']!({ projectId: project.id, changeSetId: flowCs.id });
      assert.equal(readFileSync(immFile, 'utf8'), 'source-before\n');
      projects.handlers['projects.changes.reapply']!({ projectId: project.id, changeSetId: flowCs.id });
      assert.equal(readFileSync(immFile, 'utf8'), 'source-after\n');
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('enforces Single-Writer project memory tools, routes specialist proposals to Unified Inbox, checks baseSha256 conflicts, and supports 5-min reject undo', async () => {
    const dataDir = makeTempDir('th-prj-mem-data-');
    const projectDir = makeTempDir('th-prj-mem-root-');
    const store = openWorkspace(dataDir);

    try {
      assert.equal(INBOX_WATCHED_SCOPES.has(STORE_TABLES.project_memory_proposals), true);
      seedBot(store, 'bot-lead', 'Lead BOT', projectDir);
      seedBot(store, 'bot-spec', 'Specialist BOT', projectDir);

      const controlActions = createControlActions(store);
      let inboxRef: ReturnType<typeof createUnifiedInbox>;
      const projects = createProjectsDomain(store, {
        dataRoot: dataDir,
        registerProjectProposalRejectUndo: (proposalId, principalId) =>
          inboxRef.registerProjectProposalRejectUndo!(proposalId, principalId),
      });
      inboxRef = createUnifiedInbox({
        store,
        adapters: {
          invokeAction: (action, input) => {
            const handler = projects.handlers[action];
            if (!handler) throw new Error(`Missing handler ${action}`);
            return handler(input);
          },
        },
      });

      const project: ProjectRecord = projects.createProject({
        name: 'Research Hub',
        rootPath: projectDir,
        leadBotId: 'bot-lead',
        memberBotIds: ['bot-lead', 'bot-spec'],
      });

      const baseCtx = {
        nonOwnerRun: false,
        isGroupChannel: false,
        isNativeGroupChat: false,
        isReadOnlyHeartbeat: false,
        allowHostMcpAndCua: true,
        directApplyAllowed: true,
        trustedAutoApprove: true,
      } as unknown as Parameters<typeof executeProjectMemoryTool>[0]['ctx'];

      // 1) Lead BOT Owner 1:1 run has direct write; Specialist BOT gets propose only; External IM group gets none.
      const leadRun = {
        id: 'run-lead',
        request: { executor: { kind: 'bot', id: 'bot-lead' }, trigger: 'bot_message', target: { sessionId: 's1' } },
      } as Run;
      const specRun = {
        id: 'run-spec',
        request: { executor: { kind: 'bot', id: 'bot-spec' }, trigger: 'bot_message', target: { sessionId: 's2' } },
      } as Run;
      const extGroupRun = {
        id: 'run-ext-group',
        request: {
          executor: { kind: 'bot', id: 'bot-lead' },
          trigger: 'bot_message',
          target: { sessionId: 's3' },
          origin: { kind: 'channel', chatType: 'group' },
        },
      } as unknown as Run;

      assert.equal(resolveProjectMemoryRunPrivilege(store, leadRun, project.id)?.canDirectWrite, true);
      assert.equal(resolveProjectMemoryRunPrivilege(store, specRun, project.id)?.canDirectWrite, false);
      assert.equal(resolveProjectMemoryRunPrivilege(store, specRun, project.id)?.canPropose, true);
      assert.equal(resolveProjectMemoryRunPrivilege(store, extGroupRun, project.id), undefined);

      // Lead BOT writes MEMORY.md directly + records L1 control action receipt.
      const writeRes = executeProjectMemoryTool({
        store,
        execution: makeFakeExecution(leadRun, project.id),
        ctx: baseCtx,
        name: PROJECT_MEMORY_WRITE_SPEC.name,
        input: { content: '## Rules\n\nAlways cite page numbers.\n' },
        intent: () => {},
        controlActions,
      }) as { written: boolean; controlActionId: string; sha256: string };
      assert.equal(writeRes.written, true);
      assert.ok(writeRes.controlActionId);
      assert.equal(controlActions.list({ runId: leadRun.id })[0]?.kind, 'project_memory_write');

      // Specialist BOT attempting direct write fails closed with PROJECT_MEMORY_READ_ONLY.
      assert.throws(
        () =>
          executeProjectMemoryTool({
            store,
            execution: makeFakeExecution(specRun, project.id),
            ctx: baseCtx,
            name: PROJECT_MEMORY_WRITE_SPEC.name,
            input: { content: 'Unauthorized overwrite' },
            intent: () => {},
          }),
        (err: { code?: string }) => err?.code === 'PROJECT_MEMORY_READ_ONLY',
      );

      // Specialist BOT reads & proposes instead!
      const readRes = executeProjectMemoryTool({
        store,
        execution: makeFakeExecution(specRun, project.id),
        ctx: baseCtx,
        name: PROJECT_MEMORY_READ_SPEC.name,
        input: {},
        intent: () => {},
      }) as { content: string; writable: boolean };
      assert.equal(readRes.writable, false);
      assert.ok(readRes.content.includes('Always cite page numbers.'));

      const propRes = executeProjectMemoryTool({
        store,
        execution: makeFakeExecution(specRun, project.id),
        ctx: baseCtx,
        name: PROJECT_MEMORY_PROPOSE_SPEC.name,
        input: {
          targetFileName: 'MEMORY.md',
          operation: 'replace_section',
          sectionHeading: 'Rules',
          proposedContent: 'Always cite page numbers and filing dates.',
          rationale: 'Owner requested filing dates on every thesis citation.',
        },
        intent: () => {},
        controlActions,
      }) as { proposed: boolean; proposalId: string };
      assert.equal(propRes.proposed, true);
      assert.equal(controlActions.list({ runId: specRun.id })[0]?.kind, 'project_memory_propose');

      // Verify proposal appears in Unified Inbox under group 'suggest'.
      const snap = inboxRef.collectSnapshot();
      const inboxItem = snap.items.find((i) => i.kind === 'project_memory_proposal' && i.ref === propRes.proposalId);
      assert.ok(inboxItem, 'Pending project memory proposal must appear in Unified Inbox');
      assert.equal(inboxItem.group, 'suggest');

      // Reject via Unified Inbox batchAction & undo within 5 minutes!
      const rejectRes = (await inboxRef.handlers['inbox.batchAction']!({
        action: 'reject_memory',
        targets: [{ itemId: inboxItem.id, expectedVersion: inboxItem.version }],
      })) as { appliedCount: number; undoToken?: string };
      assert.equal(rejectRes.appliedCount, 1);
      assert.ok(rejectRes.undoToken);
      assert.equal(
        store.get<ProjectMemoryProposalRecord>(STORE_TABLES.project_memory_proposals, propRes.proposalId)?.status,
        'rejected',
      );

      const undoRes = (await inboxRef.handlers['inbox.undo']!({ undoToken: rejectRes.undoToken })) as {
        restoredCount: number;
      };
      assert.equal(undoRes.restoredCount, 1);
      assert.equal(
        store.get<ProjectMemoryProposalRecord>(STORE_TABLES.project_memory_proposals, propRes.proposalId)?.status,
        'pending',
      );

      // Modify MEMORY.md externally -> apply without forceOverwrite must fail with FILE_CONFLICT!
      writeProjectMemoryFile(project, {
        fileName: 'MEMORY.md',
        content: '## Rules\n\nOwner manual edit.\n\n## Notes\n\nKeep me.\n',
        auth: { isOwnerUiEdit: true },
      });
      assert.throws(
        () =>
          projects.handlers['projects.memory.proposals.apply']!({
            projectId: project.id,
            proposalId: propRes.proposalId,
          }),
        (err: { code?: string }) => err?.code === 'FILE_CONFLICT',
      );

      // Apply with forceOverwrite merges cleanly (preserving unrelated sections).
      projects.handlers['projects.memory.proposals.apply']!({
        projectId: project.id,
        proposalId: propRes.proposalId,
        forceOverwrite: true,
      });
      const finalMem = readProjectMemoryFile(project.rootPath, 'MEMORY.md');
      assert.ok(finalMem.content.includes('Always cite page numbers and filing dates.'));
      assert.ok(finalMem.content.includes('Keep me.'));
      assert.equal(
        store.get<ProjectMemoryProposalRecord>(STORE_TABLES.project_memory_proposals, propRes.proposalId)?.status,
        'applied',
      );

      // Pure helper check for append & upsert_file.
      assert.equal(
        applyMemoryProposalOperation('# Title', { operation: 'append', proposedContent: '- item' }),
        '# Title\n\n- item\n',
      );
      assert.equal(
        applyMemoryProposalOperation('# Old', { operation: 'upsert_file', proposedContent: '# New' }),
        '# New\n',
      );
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(projectDir, { recursive: true, force: true });
    }
  });
});
