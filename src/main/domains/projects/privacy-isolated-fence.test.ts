import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { HostError, type Execution, type PreparedRun, type Run, type Runs } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { findAllProjectsForExecutor } from '../../policy/project-scope';
import { isSessionInPrivacyIsolatedProject } from '../../policy/project-privacy';
import { resolveExecutorWorkspace } from '../../policy/workspace-scope';
import { createRemoteAclStore } from '../../remote/acl';
import { openWorkspace } from '../../storage/sqlite';
import { createBots } from '../bots';
import { readBotSessionHistory, searchBotConversations, searchBotSessionHistory } from '../bots/session-history';
import { createComposerMentions } from '../composer-mentions';
import { createGlobalSearch } from '../global-search';
import { createMemory } from '../memory';
import { createReviews } from '../memory-reviews';
import { createProactiveDomain, PROACTIVE_LOOP_CAPTURE_STATE_TABLE, type LoopCaptureStateRecord } from '../proactive';
import { executeSessionLifecycleTool, SESSION_MANAGE_SPEC, SESSION_START_NEW_SPEC } from '../session-tools';
import { executeAppSettingsUpdate } from '../settings-tools/mutations';
import { executeMemoryOrHistoryTool, FORGET_MEMORY_SPEC, PROPOSE_MEMORY_SPEC } from '../tools/memory-tools';
import { decorateProjectRun } from './decorate';
import { createProjectsDomain } from './index';
import { readProjectManifest } from './manifest';
import { resolveProjectMemoryRunPrivilege } from './memory-tools';
import { resolveProjectSearchRunAccess } from './search-tool';

function makeStubRuns(): Runs {
  return {
    start: () => {
      throw new Error('stub');
    },
    cancel: () => {
      throw new Error('stub');
    },
    get: () => {
      throw new Error('stub');
    },
    events: () => [],
    wait: async () => {
      throw new Error('stub');
    },
  };
}

function makeBotRun(params: { runId: string; botId: string; sessionId: string; projectId?: string }): Run {
  const now = Date.now();
  return {
    id: params.runId,
    version: 1,
    status: 'running',
    lastSeq: 0,
    text: '',
    createdAt: now,
    updatedAt: now,
    request: {
      requestId: `req-${params.runId}`,
      executor: { kind: 'bot', id: params.botId },
      trigger: 'bot_message',
      target: { sessionId: params.sessionId },
      ...(params.projectId ? { origin: { kind: 'user', projectId: params.projectId } } : { origin: { kind: 'user' } }),
    },
  };
}

describe('Project privacyIsolated 7-point anti-leakage fence', () => {
  it('defaults privacyIsolated=true on personal-ops-v1 journal mode and guards mutations as Owner-only', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'tidehand-privacy-create-'));
    const dataRoot = join(tmp, 'data');
    const journalDir = join(tmp, 'journal');
    const opsDir = join(tmp, 'ops');
    mkdirSync(dataRoot, { recursive: true });
    mkdirSync(journalDir, { recursive: true });
    mkdirSync(opsDir, { recursive: true });

    const store = openWorkspace(dataRoot);
    try {
      const aclStore = createRemoteAclStore(store);
      const runs = makeStubRuns();
      const memory = createMemory(store, () => bots);
      const bots = createBots(store, runs, memory.snapshot, () => {});
      const bot = bots.handlers['bots.save']({ name: 'Companion', role: 'Helper' }) as { id: string };
      const projects = createProjectsDomain(store, { dataRoot, aclStore });

      // Personal Ops -> journal focus mode defaults privacyIsolated: true.
      const journalProj = projects.createProject({
        name: 'My Diary',
        rootPath: journalDir,
        leadBotId: bot.id,
        templateId: 'personal-ops-v1',
        focusMode: 'journal',
      });
      assert.equal(journalProj.privacyIsolated, true);
      const journalManifest = readProjectManifest(journalDir);
      assert.equal(journalManifest.data?.privacyIsolated, true);

      // Personal Ops -> ops focus mode defaults to non-isolated.
      const opsProj = projects.createProject({
        name: 'Weekly Ops',
        rootPath: opsDir,
        leadBotId: bot.id,
        templateId: 'personal-ops-v1',
        focusMode: 'ops',
      });
      assert.notEqual(opsProj.privacyIsolated, true);

      // Non-owner manager cannot toggle privacyIsolated (Owner-only).
      const manager = aclStore.savePrincipal({
        displayName: 'Co-Manager',
        preset: 'collaborator',
        capabilities: { entityManagement: { projects: true } },
        projects: { grants: { [opsProj.id]: 'manage' } },
      });
      assert.throws(
        () =>
          projects.updateProject({
            projectId: opsProj.id,
            privacyIsolated: true,
            origin: { kind: 'remote', principalId: manager.id },
          }),
        (err: unknown) => err instanceof HostError && err.code === 'FORBIDDEN',
      );

      // Owner attempting to enable privacyIsolated on already-shared project gets active-shares guard.
      assert.throws(
        () =>
          projects.updateProject({
            projectId: opsProj.id,
            privacyIsolated: true,
          }),
        (err: unknown) => err instanceof HostError && err.code === 'PROJECT_PRIVACY_ISOLATED_HAS_ACTIVE_SHARES',
      );

      // Owner passing revokeExistingShares: true revokes non-owner grants and enables privacyIsolated.
      const isolatedOps = projects.updateProject({
        projectId: opsProj.id,
        privacyIsolated: true,
        revokeExistingShares: true,
      });
      assert.equal(isolatedOps.privacyIsolated, true);
      const updatedManager = aclStore.getPrincipal(manager.id);
      assert.equal(updatedManager?.projects?.grants?.[opsProj.id], undefined);
    } finally {
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('enforces ALL 7 leakage fences across memory reviews, memory tools, user_profile, session history, 1:1 mounts, global search, and dual-path sharing', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'tidehand-privacy-7fences-'));
    const dataRoot = join(tmp, 'data');
    const diaryDir = join(tmp, 'diary');
    const workDir = join(tmp, 'work');
    const botOwnDir = join(tmp, 'bot-own');
    mkdirSync(dataRoot, { recursive: true });
    mkdirSync(diaryDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    mkdirSync(botOwnDir, { recursive: true });

    const diaryFileContent = 'Today I felt deeply reflective about my secret diary milestone zeta-token-9182.';
    const workFileContent = 'Quarterly architecture roadmap for zeta-token-9182 release.';
    writeFileSync(join(diaryDir, '2026-12-22.md'), diaryFileContent, 'utf8');
    writeFileSync(join(workDir, 'roadmap.md'), workFileContent, 'utf8');

    const store = openWorkspace(dataRoot);
    try {
      const aclStore = createRemoteAclStore(store);
      const runs = makeStubRuns();
      let botsRef!: ReturnType<typeof createBots>;
      const memory = createMemory(store, () => botsRef);
      const bots = createBots(store, runs, memory.snapshot, () => {}, undefined, { dataRoot, aclStore });
      botsRef = bots;
      const reviews = createReviews(store, runs, bots, memory);
      const projects = createProjectsDomain(store, { dataRoot, aclStore });
      const globalSearch = createGlobalSearch(store, aclStore);

      const bot = bots.handlers['bots.save']({
        name: 'Journal Companion',
        role: 'Helpful assistant',
        workspacePath: botOwnDir,
      }) as { id: string };

      const diaryProject = projects.createProject({
        name: 'Private Diary',
        rootPath: diaryDir,
        leadBotId: bot.id,
        templateId: 'personal-ops-v1',
        focusMode: 'journal',
      });
      assert.equal(diaryProject.privacyIsolated, true);

      const workProject = projects.createProject({
        name: 'Work Notes',
        rootPath: workDir,
        leadBotId: bot.id,
        privacyIsolated: false,
      });

      // Index both project folders so FTS5 and project_file_index are populated.
      await projects.indexer.indexProjectNow(diaryProject);
      await projects.indexer.indexProjectNow(workProject);

      // Seed sessions & messages in diaryProject (isolated), workProject (normal), and unscoped 1:1.
      const now = Date.now();
      const diarySessionId = 'sess-diary-1';
      const workSessionId = 'sess-work-1';
      const unscopedSessionId = 'sess-unscoped-1';
      store.put(STORE_TABLES.bot_sessions, {
        id: diarySessionId,
        version: 1,
        botId: bot.id,
        projectId: diaryProject.id,
        title: 'Diary Entry zeta-token-9182',
        purpose: 'chat',
        archived: false,
        createdAt: now - 3000,
        updatedAt: now - 3000,
      });
      store.put(STORE_TABLES.bot_sessions, {
        id: workSessionId,
        version: 1,
        botId: bot.id,
        projectId: workProject.id,
        title: 'Work Sync zeta-token-9182',
        purpose: 'chat',
        archived: false,
        createdAt: now - 2000,
        updatedAt: now - 2000,
      });
      store.put(STORE_TABLES.bot_sessions, {
        id: unscopedSessionId,
        version: 1,
        botId: bot.id,
        title: 'General Chat',
        purpose: 'chat',
        archived: false,
        createdAt: now - 1000,
        updatedAt: now - 1000,
      });

      store.put(STORE_TABLES.messages, {
        id: 'msg-diary-u1',
        botId: bot.id,
        sessionId: diarySessionId,
        role: 'user',
        text: 'Private diary confession zeta-token-9182',
        seq: 1,
        createdAt: now - 3000,
      });
      store.put(STORE_TABLES.messages, {
        id: 'msg-diary-a1',
        botId: bot.id,
        sessionId: diarySessionId,
        role: 'assistant',
        userMessageId: 'msg-diary-u1',
        text: 'Heard your private reflection.',
        seq: 2,
        completedSeq: 2,
        createdAt: now - 2900,
      });
      store.put(STORE_TABLES.messages, {
        id: 'msg-work-u1',
        botId: bot.id,
        sessionId: workSessionId,
        role: 'user',
        text: 'Work update zeta-token-9182',
        seq: 1,
        createdAt: now - 2000,
      });
      store.put(STORE_TABLES.messages, {
        id: 'msg-work-a1',
        botId: bot.id,
        sessionId: workSessionId,
        role: 'assistant',
        userMessageId: 'msg-work-u1',
        text: 'Noted work update.',
        seq: 2,
        completedSeq: 2,
        createdAt: now - 1900,
      });

      // --- FENCE 1: Memory Reviews & onTurnSettled ---
      assert.equal(isSessionInPrivacyIsolatedProject(store, { projectId: diaryProject.id }), true);
      assert.equal(isSessionInPrivacyIsolatedProject(store, { projectId: workProject.id }), false);

      reviews.handlers['memory.saveReviewSettings']({
        botId: bot.id,
        enabled: true,
        writeMode: 'auto_searchable',
        autoAllChatSessions: true,
        sessionIds: [diarySessionId],
      });
      // Even when diarySessionId is explicitly configured in sessionIds, evaluateBacklog sees 0 pending turns.
      const backlogExplicit = reviews.handlers['memory.evaluateBacklog']({ botId: bot.id }) as {
        humanMessageDelta: number;
      };
      assert.equal(backlogExplicit.humanMessageDelta, 0);

      // Under autoAllChatSessions, only the non-isolated work session counts (1 turn), never diarySessionId.
      const curReviewSettings = reviews.handlers['memory.reviewSettings']({ botId: bot.id }) as { version: number };
      reviews.handlers['memory.saveReviewSettings']({
        botId: bot.id,
        expectedVersion: curReviewSettings.version,
        enabled: true,
        writeMode: 'auto_searchable',
        autoAllChatSessions: true,
        sessionIds: [],
      });
      const backlogAuto = reviews.handlers['memory.evaluateBacklog']({ botId: bot.id }) as {
        humanMessageDelta: number;
      };
      assert.equal(backlogAuto.humanMessageDelta, 1);

      // --- FENCE 2: propose_memory & forget_memory fail-closed while project_memory stays open ---
      const diaryRun = makeBotRun({
        runId: 'run-diary-1',
        botId: bot.id,
        sessionId: diarySessionId,
        projectId: diaryProject.id,
      });
      const diaryExec: Execution = {
        run: diaryRun,
        prepared: { messages: [], sessionMode: 'resume_owned', metadata: { projectId: diaryProject.id } },
        signal: new AbortController().signal,
        attempt: () => 'attempt-1',
        phase: () => {},
        delta: () => {},
        reasoningDelta: () => {},
        callTool: async () => undefined,
        ask: async () => ({}),
      };
      const savedMem = memory.saveDirect(bot.id, { text: 'Owner prefers concise bullets' }, []);

      await assert.rejects(
        () =>
          executeMemoryOrHistoryTool({
            store,
            execution: diaryExec,
            ctx: { directApplyAllowed: true } as never,
            name: PROPOSE_MEMORY_SPEC.name,
            input: { text: 'Leak diary into global memory' },
            intent: () => {},
            approve: async () => {},
            countConfirmedProposalsInRun: () => 0,
            memory,
            bots: () => bots,
          }),
        (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
      );
      await assert.rejects(
        () =>
          executeMemoryOrHistoryTool({
            store,
            execution: diaryExec,
            ctx: { directApplyAllowed: true } as never,
            name: FORGET_MEMORY_SPEC.name,
            input: { memoryId: savedMem.memory!.id },
            intent: () => {},
            approve: async () => {},
            countConfirmedProposalsInRun: () => 0,
            memory,
            bots: () => bots,
          }),
        (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
      );
      // Local .tidehand/memory/ remains writable inside the isolated project!
      const diaryProjMemPriv = resolveProjectMemoryRunPrivilege(store, diaryRun, diaryProject.id);
      assert.equal(diaryProjMemPriv?.canRead, true);
      assert.equal(diaryProjMemPriv?.canDirectWrite, true);

      // --- FENCE 3: update_settings({ section: 'user_profile' }) fails closed ---
      await assert.rejects(
        () =>
          executeAppSettingsUpdate({
            store,
            execution: diaryExec,
            nonOwnerRun: false,
            directApplyAllowed: true,
            trustedAutoApprove: false,
            name: 'app_settings_update',
            input: { section: 'user_profile', patch: { text: 'Private diary detail' } },
            intent: () => {},
            approve: async () => {},
            countConfirmedSettingsWrites: () => 0,
          }),
        (err: unknown) => err instanceof HostError && err.code === 'PRIVACY_ISOLATED_PROJECT',
      );

      // --- FENCE 4: Cross-session history search & read ---
      const historyDeps = {
        store,
        assertBotExists: (id: string) => bots.get(id),
        sessionMessages: (bId: string, sId: string) => bots.sessionMessages(bId, sId),
      };
      // Unscoped 1:1 search must NOT return diary session.
      const unscopedHistory = searchBotSessionHistory(historyDeps, bot.id, 'zeta-token-9182', {});
      assert.equal(
        unscopedHistory.matches.some((m) => m.sessionId === diarySessionId),
        false,
      );
      assert.equal(
        unscopedHistory.matches.some((m) => m.sessionId === workSessionId),
        true,
      );

      // Other project search must NOT return diary session.
      const otherProjHistory = searchBotSessionHistory(historyDeps, bot.id, 'zeta-token-9182', {
        activeProjectId: workProject.id,
      });
      assert.equal(
        otherProjHistory.matches.some((m) => m.sessionId === diarySessionId),
        false,
      );

      // Direct read of diary session from unscoped or another project throws SESSION_NOT_FOUND.
      assert.throws(
        () => readBotSessionHistory(historyDeps, bot.id, diarySessionId, { activeProjectId: workProject.id }),
        (err: unknown) => err instanceof HostError && err.code === 'SESSION_NOT_FOUND',
      );

      // Same-project search & read succeeds!
      const sameProjHistory = searchBotSessionHistory(historyDeps, bot.id, 'zeta-token-9182', {
        activeProjectId: diaryProject.id,
      });
      assert.equal(
        sameProjHistory.matches.some((m) => m.sessionId === diarySessionId),
        true,
      );
      const sameProjRead = readBotSessionHistory(historyDeps, bot.id, diarySessionId, {
        activeProjectId: diaryProject.id,
      });
      assert.equal(sameProjRead.sessionId, diarySessionId);

      // conversations.search also filters out isolated sessions outside their project.
      const convSearchUnscoped = searchBotConversations(store, bot.id, 'zeta-token-9182', {
        sanitizeMessage: (_s, m) => m,
      });
      assert.equal(
        convSearchUnscoped.some((r) => r.session?.id === diarySessionId),
        false,
      );
      assert.equal(
        convSearchUnscoped.some((r) => r.session?.id === workSessionId),
        true,
      );

      // --- FENCE 5: Unscoped 1:1 BOT secondary project mounts (all 4 sites) ---
      const nonIsolatedBound = findAllProjectsForExecutor(store, 'bot', bot.id, { excludePrivacyIsolated: true });
      assert.deepEqual(
        nonIsolatedBound.map((p) => p.id),
        [workProject.id],
      );

      const unscopedRun = makeBotRun({ runId: 'run-unscoped-1', botId: bot.id, sessionId: unscopedSessionId });
      const wsScope = resolveExecutorWorkspace(store, unscopedRun, undefined, dataRoot);
      assert.equal(
        wsScope.secondaryWorkspaces?.some((entry) => entry.projectId === diaryProject.id),
        false,
      );
      assert.equal(
        wsScope.secondaryWorkspaces?.some((entry) => entry.projectId === workProject.id),
        true,
      );

      const preparedUnscoped: PreparedRun = {
        messages: [{ role: 'system', content: 'Base system prompt' }],
        sessionMode: 'resume_owned',
        systemSegments: { stable: [], context: [], volatile: [] },
      };
      decorateProjectRun(store, unscopedRun, preparedUnscoped, { aclStore });
      const linkedManifestText = preparedUnscoped.systemSegments?.context.map((b) => b.content).join('\n') ?? '';
      assert.equal(linkedManifestText.includes(diaryProject.name), false);
      assert.equal(linkedManifestText.includes(diaryDir), false);
      assert.equal(linkedManifestText.includes(workProject.name), true);

      const unscopedMemPriv = resolveProjectMemoryRunPrivilege(store, unscopedRun, undefined);
      assert.equal(
        unscopedMemPriv?.boundProjects?.some((p) => p.id === diaryProject.id),
        false,
      );
      assert.equal(
        unscopedMemPriv?.boundProjects?.some((p) => p.id === workProject.id),
        true,
      );

      const unscopedSearchAccess = resolveProjectSearchRunAccess(store, unscopedRun, undefined);
      assert.equal(
        unscopedSearchAccess?.boundProjects.some((p) => p.id === diaryProject.id),
        false,
      );
      assert.equal(
        unscopedSearchAccess?.boundProjects.some((p) => p.id === workProject.id),
        true,
      );

      // --- FENCE 6: Global Cmd+K search ---
      const globalRes = globalSearch.handlers['search.global']({ query: 'zeta-token-9182', limit: 50 }) as {
        items: Array<{ kind: string; projectId?: string; sessionId?: string }>;
      };
      const globalHits = globalRes.items;
      assert.equal(
        globalHits.some((h) => h.kind === 'project_file' && h.projectId === diaryProject.id),
        false,
        'Global search must exclude privacyIsolated project files by default',
      );
      assert.equal(
        globalHits.some((h) => h.sessionId === diarySessionId),
        false,
        'Global search must exclude privacyIsolated BOT sessions and messages by default',
      );
      assert.equal(
        globalHits.some((h) => h.kind === 'project_file' && h.projectId === workProject.id),
        true,
        'Global search still returns non-isolated project files',
      );

      // Project title navigation still works in global search.
      const titleRes = globalSearch.handlers['search.global']({ query: 'Private Diary', limit: 20 }) as {
        items: Array<{ kind: string; id: string }>;
      };
      assert.equal(
        titleRes.items.some((h) => h.kind === 'project' && h.id === diaryProject.id),
        true,
      );

      // Explicit activeProjectId reveals diary hits.
      const inProjectRes = globalSearch.handlers['search.global']({
        query: 'zeta-token-9182',
        activeProjectId: diaryProject.id,
        limit: 50,
      }) as { items: Array<{ kind: string; projectId?: string; sessionId?: string }> };
      assert.equal(
        inProjectRes.items.some((h) => h.kind === 'project_file' && h.projectId === diaryProject.id),
        true,
      );

      // --- FENCE 7: Dual-path Remote Family Sharing Fence ---
      const familyMember = aclStore.savePrincipal({
        displayName: 'Family Member',
        preset: 'family',
      });

      // Path A: projects.sharing.update blocks sharing privacyIsolated project without explicit confirmation.
      assert.throws(
        () =>
          projects.handlers['projects.sharing.update']({
            projectId: diaryProject.id,
            principalId: familyMember.id,
            mode: 'view_only',
          }),
        (err: unknown) => err instanceof HostError && err.code === 'PROJECT_PRIVACY_ISOLATED_SHARING_BLOCKED',
      );

      // Path B: remote.savePrincipal (aclStore.savePrincipal) blocks explicit grant AND wildcard defaultMode.
      assert.throws(
        () =>
          aclStore.savePrincipal({
            id: familyMember.id,
            expectedVersion: familyMember.version,
            displayName: familyMember.displayName,
            preset: familyMember.preset,
            projects: { grants: { [diaryProject.id]: 'collaborate' } },
          }),
        (err: unknown) => err instanceof HostError && err.code === 'PROJECT_PRIVACY_ISOLATED_SHARING_BLOCKED',
      );
      assert.throws(
        () =>
          aclStore.savePrincipal({
            id: familyMember.id,
            expectedVersion: familyMember.version,
            displayName: familyMember.displayName,
            preset: familyMember.preset,
            projects: { defaultMode: 'view_only', grants: {} },
          }),
        (err: unknown) => err instanceof HostError && err.code === 'PROJECT_PRIVACY_ISOLATED_SHARING_BLOCKED',
      );

      // Explicit Owner confirmation (`confirmSharePrivacyIsolated: true`) succeeds on BOTH paths.
      const sharedViaPathA = projects.handlers['projects.sharing.update']({
        projectId: diaryProject.id,
        principalId: familyMember.id,
        mode: 'view_only',
        confirmSharePrivacyIsolated: true,
      }) as { member: { mode: string; version: number } };
      assert.equal(sharedViaPathA.member.mode, 'view_only');

      const sharedViaPathB = aclStore.savePrincipal({
        id: familyMember.id,
        expectedVersion: sharedViaPathA.member.version,
        displayName: familyMember.displayName,
        preset: familyMember.preset,
        projects: { grants: { [diaryProject.id]: 'collaborate' } },
        confirmSharePrivacyIsolated: true,
      });
      assert.equal(sharedViaPathB.projects?.grants?.[diaryProject.id], 'collaborate');
    } finally {
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('blocks proactive loop_capture, @session mentions, session tools, conversations.list, global-search schedules/groups, and rolls back updateProject atomically', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'tidehand-privacy-cr-regressions-'));
    const dataRoot = join(tmp, 'data');
    const diaryDir = join(tmp, 'diary');
    const workDir = join(tmp, 'work');
    mkdirSync(dataRoot, { recursive: true });
    mkdirSync(diaryDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });

    const store = openWorkspace(dataRoot);
    try {
      const aclStore = createRemoteAclStore(store);
      let startedLoopCaptureRuns = 0;
      const runs: Runs = {
        ...makeStubRuns(),
        start: (req) => {
          if (req.origin?.kind === 'loop_capture') startedLoopCaptureRuns += 1;
          return {
            id: `run-${startedLoopCaptureRuns}`,
            version: 1,
            status: 'running',
            lastSeq: 0,
            text: '',
            createdAt: Date.now(),
            updatedAt: Date.now(),
            request: req,
          };
        },
      };
      const memory = createMemory(store, () => bots);
      const bots = createBots(store, runs, memory.snapshot, () => {});
      const aclChangedCalls: string[] = [];
      const projects = createProjectsDomain(store, {
        dataRoot,
        aclStore,
        onAclChanged: (pid) => aclChangedCalls.push(pid),
      });
      const globalSearch = createGlobalSearch(store, aclStore);
      let nowMs = 1_700_000_000_000;
      const proactive = createProactiveDomain(store, runs, bots, {
        now: () => nowMs,
        loopCaptureIdleMs: 1_000,
      });
      const composerMentions = createComposerMentions(store, {
        workspaceFiles: {
          listMentionEntries: async () => ({ hasWorkspace: false, truncated: false, items: [] }),
          readMentionTarget: async () => undefined,
        },
        skills: {
          readActiveSkillContent: () => undefined,
        },
        aclStore,
      });

      const bot = bots.handlers['bots.save']({ name: 'Helper', role: 'Assistant' }) as { id: string };
      proactive.handlers['proactive.saveConfig']({
        botId: bot.id,
        enabled: true,
        autoCaptureLoops: true,
      });

      const diaryProject = projects.createProject({
        name: 'Private Diary',
        rootPath: diaryDir,
        leadBotId: bot.id,
        privacyIsolated: true,
      });
      const workProject = projects.createProject({
        name: 'Public Work',
        rootPath: workDir,
        leadBotId: bot.id,
        privacyIsolated: false,
      });

      const diarySess = bots.handlers['conversations.create']({
        botId: bot.id,
        projectId: diaryProject.id,
        title: 'Secret Journal Thread',
      }) as { id: string };
      const workSess = bots.handlers['conversations.create']({
        botId: bot.id,
        projectId: workProject.id,
        title: 'Sprint Planning Thread',
      }) as { id: string };
      const unscopedSess = bots.handlers['conversations.create']({
        botId: bot.id,
        title: 'General Chat',
      }) as { id: string };

      const seedPair = (sessionId: string, token: string) => {
        store.put(STORE_TABLES.messages, {
          id: `m-u-${sessionId}`,
          botId: bot.id,
          sessionId,
          seq: 1,
          role: 'user',
          text: `Follow up on ${token}`,
          createdAt: nowMs - 5_000,
        });
        store.put(STORE_TABLES.messages, {
          id: `m-a-${sessionId}`,
          botId: bot.id,
          sessionId,
          seq: 2,
          role: 'assistant',
          text: `Noted ${token}`,
          createdAt: nowMs - 4_000,
        });
      };
      seedPair(diarySess.id, 'secret-loop-omega-77');
      seedPair(workSess.id, 'public-loop-alpha-11');

      // 1. Proactive loop_capture skips privacy-isolated turns and clears stale rows if later isolated.
      proactive.onInteractiveTurnSettled(bot.id, diarySess.id);
      assert.equal(store.get<LoopCaptureStateRecord>(PROACTIVE_LOOP_CAPTURE_STATE_TABLE, bot.id), undefined);

      // Simulate stale pending row recorded BEFORE a project was flipped to privacyIsolated.
      store.put<LoopCaptureStateRecord>(PROACTIVE_LOOP_CAPTURE_STATE_TABLE, {
        id: bot.id,
        botId: bot.id,
        pendingSessionId: diarySess.id,
        lastTurnAt: nowMs - 5_000,
        lastCapturedAt: 0,
      });
      proactive.tick(nowMs);
      assert.equal(startedLoopCaptureRuns, 0);
      assert.equal(store.get<LoopCaptureStateRecord>(PROACTIVE_LOOP_CAPTURE_STATE_TABLE, bot.id), undefined);

      // Non-isolated session still queues & captures normally.
      proactive.onInteractiveTurnSettled(bot.id, workSess.id);
      assert.equal(
        store.get<LoopCaptureStateRecord>(PROACTIVE_LOOP_CAPTURE_STATE_TABLE, bot.id)?.pendingSessionId,
        workSess.id,
      );
      nowMs += 2_000;
      proactive.tick(nowMs);
      assert.equal(startedLoopCaptureRuns, 1);

      // 2. Fence 4: @session mention catalog + resolveContextMentions isolate privacyIsolated sessions.
      const unscopedCatalog = (await composerMentions.handlers['composer.mentionCatalog']({
        botId: bot.id,
      })) as { items: Array<{ kind: string; id: string }> };
      assert.equal(
        unscopedCatalog.items.some((i) => i.kind === 'session' && i.id === diarySess.id),
        false,
      );
      assert.equal(
        unscopedCatalog.items.some((i) => i.kind === 'session' && i.id === workSess.id),
        true,
      );
      const diaryCatalog = (await composerMentions.handlers['composer.mentionCatalog']({
        botId: bot.id,
        projectId: diaryProject.id,
      })) as { items: Array<{ kind: string; id: string }> };
      assert.equal(
        diaryCatalog.items.some((i) => i.kind === 'session' && i.id === diarySess.id),
        true,
      );

      const resolvedOutside = await composerMentions.resolveContextMentions({
        botId: bot.id,
        rawText: `@[Secret Journal Thread](session:${diarySess.id})`,
      });
      assert.equal(resolvedOutside.includes('secret-loop-omega-77'), false);
      const resolvedInside = await composerMentions.resolveContextMentions({
        botId: bot.id,
        projectId: diaryProject.id,
        rawText: `@[Secret Journal Thread](session:${diarySess.id})`,
      });
      assert.equal(resolvedInside.includes('secret-loop-omega-77'), true);

      // 3. Fence 4: conversations.list hides privacyIsolated sessions unless activeProjectId matches.
      const convUnscoped = bots.handlers['conversations.list']({ botId: bot.id }) as Array<{ id: string }>;
      assert.equal(
        convUnscoped.some((s) => s.id === diarySess.id),
        false,
      );
      const convInDiary = bots.handlers['conversations.list']({
        botId: bot.id,
        activeProjectId: diaryProject.id,
      }) as Array<{ id: string }>;
      assert.equal(
        convInDiary.some((s) => s.id === diarySess.id),
        true,
      );

      // 4. Fence 4: session_manage (list/rename/archive) & session_start_new isolation.
      const unscopedRun = makeBotRun({ runId: 'run-sm-unscoped', botId: bot.id, sessionId: unscopedSess.id });
      const unscopedExec = {
        run: unscopedRun,
        prepared: { messages: [], sessionMode: 'resume_owned' } as PreparedRun,
      } as unknown as Execution;
      const listOut = executeSessionLifecycleTool({
        store,
        bots: () => bots,
        execution: unscopedExec,
        name: SESSION_MANAGE_SPEC.name,
        input: { action: 'list' },
        nonOwnerRun: false,
        intent: () => {},
      }) as { sessions: Array<{ id: string }> };
      assert.equal(
        listOut.sessions.some((s) => s.id === diarySess.id),
        false,
      );
      assert.throws(
        () =>
          executeSessionLifecycleTool({
            store,
            bots: () => bots,
            execution: unscopedExec,
            name: SESSION_MANAGE_SPEC.name,
            input: { action: 'rename', sessionId: diarySess.id, title: 'Leak' },
            nonOwnerRun: false,
            intent: () => {},
          }),
        (err: unknown) => err instanceof HostError && err.code === 'SESSION_NOT_FOUND',
      );
      assert.throws(
        () =>
          executeSessionLifecycleTool({
            store,
            bots: () => bots,
            execution: unscopedExec,
            name: SESSION_MANAGE_SPEC.name,
            input: { action: 'archive', sessionId: diarySess.id },
            nonOwnerRun: false,
            intent: () => {},
          }),
        (err: unknown) => err instanceof HostError && err.code === 'SESSION_NOT_FOUND',
      );

      // session_start_new inside diaryProject propagates projectId and skips onSessionBoundary.
      const diaryRun = makeBotRun({
        runId: 'run-sm-diary',
        botId: bot.id,
        sessionId: diarySess.id,
        projectId: diaryProject.id,
      });
      let boundaryCount = 0;
      const started = executeSessionLifecycleTool({
        store,
        bots: () => bots,
        execution: {
          run: diaryRun,
          prepared: { messages: [], sessionMode: 'resume_owned' } as PreparedRun,
        } as unknown as Execution,
        name: SESSION_START_NEW_SPEC.name,
        input: { title: 'Follow-up Diary Entry' },
        nonOwnerRun: false,
        intent: () => {},
        onSessionBoundary: () => {
          boundaryCount += 1;
        },
      }) as { sessionId: string };
      assert.equal(boundaryCount, 0);
      const createdDiaryChild = store.get<{ id: string; projectId?: string }>(
        STORE_TABLES.bot_sessions,
        started.sessionId,
      );
      assert.equal(createdDiaryChild?.projectId, diaryProject.id);

      // 5. Fence 6: global-search filters schedules and group_chats belonging to privacyIsolated projects.
      store.put(STORE_TABLES.group_chats, {
        id: 'gc-diary-1',
        name: 'Private Journal Council kappa-9901',
        instructions: 'Reflect on kappa-9901',
        memberBotIds: [bot.id],
        leadBotId: bot.id,
        archived: false,
        updatedAt: nowMs,
      });
      store.put(STORE_TABLES.group_chats, {
        id: 'gc-work-1',
        name: 'Public Work Council kappa-9901',
        instructions: 'Plan kappa-9901',
        memberBotIds: [bot.id],
        leadBotId: bot.id,
        archived: false,
        updatedAt: nowMs,
      });
      projects.handlers['projects.linkEntity']({
        projectId: diaryProject.id,
        kind: 'group',
        entityId: 'gc-diary-1',
      });
      projects.handlers['projects.linkEntity']({
        projectId: workProject.id,
        kind: 'group',
        entityId: 'gc-work-1',
      });
      store.put(STORE_TABLES.schedules, {
        id: 'sched-diary-1',
        projectId: diaryProject.id,
        name: 'Diary Reflection kappa-9901',
        prompt: 'Reflect kappa-9901',
        enabled: true,
        updatedAt: nowMs,
      });
      store.put(STORE_TABLES.schedules, {
        id: 'sched-work-1',
        projectId: workProject.id,
        name: 'Work Standup kappa-9901',
        prompt: 'Standup kappa-9901',
        enabled: true,
        updatedAt: nowMs,
      });

      const searchRes = globalSearch.handlers['search.global']({ query: 'kappa-9901', limit: 24 }) as {
        items: Array<{ kind: string; id: string }>;
      };
      assert.equal(
        searchRes.items.some((h) => h.kind === 'schedule' && h.id === 'sched-diary-1'),
        false,
      );
      assert.equal(
        searchRes.items.some((h) => h.kind === 'schedule' && h.id === 'sched-work-1'),
        true,
      );
      assert.equal(
        searchRes.items.some((h) => h.kind === 'group_chat' && h.id === 'gc-diary-1'),
        false,
      );
      assert.equal(
        searchRes.items.some((h) => h.kind === 'group_chat' && h.id === 'gc-work-1'),
        true,
      );

      // 6. Fence 7 Atomicity: failed updateProject validation never mutates ACL grants or emits onAclChanged.
      const fam = aclStore.savePrincipal({
        displayName: 'Sibling',
        preset: 'family',
        projects: { grants: { [workProject.id]: 'view_only' } },
      });
      const freshWork = projects.handlers['projects.get']({ projectId: workProject.id }) as {
        project: { version: number };
      };
      aclChangedCalls.length = 0;
      assert.throws(
        () =>
          projects.handlers['projects.update']({
            projectId: workProject.id,
            expectedVersion: freshWork.project.version,
            privacyIsolated: true,
            revokeExistingShares: true,
            leadBotId: 'nonexistent-bot-id',
          }),
        (err: unknown) => err instanceof HostError && err.code === 'BOT_NOT_FOUND',
      );
      assert.equal(aclChangedCalls.length, 0);
      assert.equal(aclStore.getPrincipal(fam.id)?.projects?.grants?.[workProject.id], 'view_only');

      // Also verify failing on PROJECT_PRIVACY_ISOLATED_HAS_ACTIVE_SHARES leaves manifest untouched.
      assert.throws(
        () =>
          projects.handlers['projects.update']({
            projectId: workProject.id,
            expectedVersion: freshWork.project.version,
            privacyIsolated: true,
          }),
        (err: unknown) => err instanceof HostError && err.code === 'PROJECT_PRIVACY_ISOLATED_HAS_ACTIVE_SHARES',
      );
      assert.notEqual(readProjectManifest(workDir).data?.privacyIsolated, true);
    } finally {
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
