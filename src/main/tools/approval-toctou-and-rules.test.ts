import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Data, type Execution, type Item, type Run } from '../../shared/host';
import { createApprovalRules, DEFAULT_APPROVAL_RULE_TTL_MS } from '../domains/approval-rules';
import { createDomains } from '../domains/index';
import { TOOL_CALL_NAME } from '../domains/tool-registry';
import { createAttention } from '../runtime/attention';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createApprovalService } from './approval-service';

test('B-37 & B-45: unattended fail-closed precedes approval_rules, unsandboxed shell cannot use rules/session memory, and rules expire or revoke on tightening', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-b37-b45-'));
  const dataRoot = join(root, 'host-data');
  const wsA = join(root, 'ws-a');
  const wsB = join(root, 'ws-b');
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(wsA, { recursive: true });
  mkdirSync(wsB, { recursive: true });

  const store = openWorkspace(dataRoot);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, dataRoot);
  const approvalRules = createApprovalRules(store);

  try {
    const bot = domains.handlers['bots.save']!({
      name: 'Rules Bot',
      role: 'Run commands',
      workspacePath: wsA,
      permissionPolicy: 'workspace_auto',
      allowShell: true,
    }) as Item & { id: string; version: number };

    // Save a persistent rule for `run_shell:npm test`.
    const savedRule = approvalRules.save({
      executor: { kind: 'bot', id: bot.id },
      scopeKey: 'run_shell:npm test',
      scopeLabel: 'Shell: npm test',
      toolName: 'run_shell',
    });
    assert.ok(typeof savedRule.expiresAt === 'number');
    assert.equal(approvalRules.matches({ kind: 'bot', id: bot.id }, 'run_shell:npm test'), true);

    // 1. Expired rule (>30d) must fail to match and be cleaned up.
    assert.equal(
      approvalRules.matches({ kind: 'bot', id: bot.id }, 'run_shell:npm test', {
        now: savedRule.createdAt + DEFAULT_APPROVAL_RULE_TTL_MS + 1000,
      }),
      false,
    );
    assert.equal(approvalRules.listForExecutor({ kind: 'bot', id: bot.id }).length, 0);

    // Re-save rule for unattended & unsandboxed checks.
    approvalRules.save({
      executor: { kind: 'bot', id: bot.id },
      scopeKey: 'run_shell:npm test',
      scopeLabel: 'Shell: npm test',
      toolName: 'run_shell',
    });

    const askedCards: Data[] = [];
    const approvalService = createApprovalService({
      store,
      mcp: { find: () => undefined },
      approvalRules,
      resolveRunPolicy: () => undefined,
      enforceLive: () => {},
    });

    const makeExec = (
      runOverrides: Partial<Run['request']> = {},
      decision: Data = { decision: 'allow', rememberForSession: true, rememberRule: true },
    ): Execution => {
      const run: Run = {
        id: `run-${Math.random().toString(36).slice(2)}`,
        status: 'running',
        lastSeq: 0,
        text: '',
        createdAt: Date.now(),
        request: {
          requestId: 'r1',
          trigger: 'bot_message',
          executor: { kind: 'bot', id: bot.id },
          target: { sessionId: 'sess-1' },
          input: {},
          ...runOverrides,
        },
      };
      return {
        run,
        prepared: { system: '', user: '', metadata: {} },
        signal: new AbortController().signal,
        attempt: () => ({ id: 'a1' }) as never,
        phase: () => {},
        delta: () => {},
        callTool: async () => ({}),
        ask: async (_kind: string, details: Data) => {
          askedCards.push(details);
          return decision;
        },
      } as unknown as Execution;
    };

    // 2. B-45: Unattended scheduled/webhook run MUST throw TOOL_APPROVAL_UNATTENDED_BLOCKED even when a matching approval_rule exists.
    await assert.rejects(
      () =>
        approvalService.approve(
          makeExec({ origin: { kind: 'schedule', scheduleId: 'sched-1', unattended: true } }),
          'run_shell',
          { command: 'npm test' },
          undefined,
          { sessionScopeKey: 'run_shell:npm test', sessionScopeLabel: 'Shell: npm test' },
        ),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_UNATTENDED_BLOCKED',
    );
    assert.equal(askedCards.length, 0);

    // 3. B-37: SHELL_UNSANDBOXED_REVIEW MUST NOT match existing sandbox rule and MUST NOT be rememberable.
    await approvalService.approve(makeExec(), 'run_shell', { command: 'npm test' }, undefined, {
      sensitiveReason: 'SHELL_UNSANDBOXED_REVIEW',
      riskLevel: 'high',
      sessionScopeKey: 'run_shell:npm test',
      sessionScopeLabel: 'Shell: npm test',
    });
    assert.equal(askedCards.length, 1);
    assert.equal(askedCards[0]!.sessionApprovalEligible, undefined);
    assert.equal(askedCards[0]!.ruleApprovalEligible, undefined);
    assert.equal(approvalService.listSessionApprovals('sess-1').scopes.length, 0);

    // 4. B-45: Native group session buckets (`group:<gsid>:<botId>`) can be listed and cleared.
    await approvalService.approve(
      makeExec(
        {
          trigger: 'group_message',
          target: { groupChatId: 'gc-1', groupSessionId: 'gsess-1' },
          origin: { isGroupChat: true, groupChatId: 'gc-1' },
        },
        { decision: 'allow', rememberForSession: true },
      ),
      'write_file',
      { path: 'a.txt' },
      undefined,
      { sessionScopeKey: 'workspace:write', sessionScopeLabel: 'Workspace Write' },
    );
    assert.equal(approvalService.listSessionApprovals(undefined, { groupSessionId: 'gsess-1' }).scopes.length, 1);
    const clearedGroup = approvalService.clearGroupSessionApprovals('gsess-1');
    assert.equal(clearedGroup.cleared, 1);
    assert.equal(approvalService.listSessionApprovals(undefined, { groupSessionId: 'gsess-1' }).scopes.length, 0);

    // 5. B-45: Disabling allowShell revokes shell approval_rules; downgrading policy or changing workspace revokes all rules.
    approvalRules.save({
      executor: { kind: 'bot', id: bot.id },
      scopeKey: 'workspace:edit',
      scopeLabel: 'Workspace Edit',
      toolName: 'edit_file',
    });
    domains.handlers['bots.setAllowShell']!({ botId: bot.id, allowShell: false });
    assert.equal(approvalRules.matches({ kind: 'bot', id: bot.id }, 'run_shell:npm test'), false);
    assert.equal(approvalRules.matches({ kind: 'bot', id: bot.id }, 'workspace:edit'), true);

    const latestBot = store.get<Item & { version: number; name: string; role: string }>('bots', bot.id)!;
    domains.handlers['bots.save']!({
      id: bot.id,
      expectedVersion: latestBot.version,
      name: latestBot.name,
      role: latestBot.role,
      workspacePath: wsB,
      permissionPolicy: 'ask',
    });
    assert.equal(approvalRules.listForExecutor({ kind: 'bot', id: bot.id }).length, 0);

    // 6. B-45 anti-resurrection: BOT session approval remembered under workspace_auto must NOT resurrect
    // after downgrading to ask and upgrading back to workspace_auto.
    const botResurrect = domains.handlers['bots.save']!({
      name: 'No Resurrect Bot',
      role: 'Test session epoch',
      workspacePath: wsA,
      permissionPolicy: 'workspace_auto',
      allowShell: true,
    }) as Item & { id: string; version: number };
    const makeResurrectExec = () =>
      makeExec(
        { executor: { kind: 'bot', id: botResurrect.id }, target: { sessionId: 'sess-resurrect' } },
        { decision: 'allow', rememberForSession: true },
      );
    const cardsBeforeResurrect = askedCards.length;
    await approvalService.approve(makeResurrectExec(), 'edit_file', { path: 'a.txt' }, undefined, {
      sessionScopeKey: 'workspace:edit',
      sessionScopeLabel: 'Workspace Edit',
    });
    assert.equal(askedCards.length, cardsBeforeResurrect + 1);
    // Downgrade to ask, then immediately re-upgrade back to workspace_auto without invoking the tool in between.
    const downBot = domains.handlers['bots.save']!({
      id: botResurrect.id,
      expectedVersion: botResurrect.version,
      name: 'No Resurrect Bot',
      role: 'Test session epoch',
      workspacePath: wsA,
      permissionPolicy: 'ask',
      allowShell: true,
    }) as Item & { version: number };
    domains.handlers['bots.save']!({
      id: botResurrect.id,
      expectedVersion: downBot.version,
      name: 'No Resurrect Bot',
      role: 'Test session epoch',
      workspacePath: wsA,
      permissionPolicy: 'workspace_auto',
      allowShell: true,
    });
    await approvalService.approve(makeResurrectExec(), 'edit_file', { path: 'b.txt' }, undefined, {
      sessionScopeKey: 'workspace:edit',
      sessionScopeLabel: 'Workspace Edit',
    });
    assert.equal(
      askedCards.length,
      cardsBeforeResurrect + 2,
      'Downgrade -> re-upgrade must invalidate prior session approval rather than resurrecting it',
    );

    // 7. B-45 anti-resurrection for Flows: disabling allowShell then re-enabling must invalidate old shell approval_rules.
    const flowShell = domains.handlers['flows.save']!({
      definition: {
        name: 'Shell Flow',
        goal: 'Test rule non-resurrection',
        workspacePath: wsA,
        permissionPolicy: 'workspace_auto',
        allowShell: true,
        steps: [{ id: '1', instruction: 'Run check' }],
        output: 'Out',
      },
    }) as Item & { id: string; version: number };
    approvalRules.save({
      executor: { kind: 'flow', id: flowShell.id },
      scopeKey: 'run_shell:npm test',
      scopeLabel: 'Shell: npm test',
      toolName: 'run_shell',
    });
    assert.equal(approvalRules.matches({ kind: 'flow', id: flowShell.id }, 'run_shell:npm test'), true);
    const disabledShellFlow = domains.handlers['flows.setAllowShell']!({
      flowId: flowShell.id,
      expectedVersion: flowShell.version,
      allowShell: false,
    }) as Item & { version: number };
    domains.handlers['flows.setAllowShell']!({
      flowId: flowShell.id,
      expectedVersion: disabledShellFlow.version,
      allowShell: true,
    });
    assert.equal(
      approvalRules.matches({ kind: 'flow', id: flowShell.id }, 'run_shell:npm test'),
      false,
      'Flow shell rule must not resurrect after allowShell false -> true cycle',
    );
  } finally {
    await domains.close?.();
    await runtime.shutdown();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('B-39: standard approve() rejects post-wait policy tightening, and mid-run validatePrepared catches security drifts while allowing benign edits', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-b39-toctou-'));
  const dataRoot = join(root, 'host-data');
  const wsA = join(root, 'ws-a');
  const wsB = join(root, 'ws-b');
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(wsA, { recursive: true });
  mkdirSync(wsB, { recursive: true });

  const store = openWorkspace(dataRoot);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, dataRoot);

  try {
    const bot = domains.handlers['bots.save']!({
      name: 'TOCTOU Bot',
      role: 'Check mid-run drift',
      workspacePath: wsA,
      permissionPolicy: 'trusted',
      allowShell: true,
    }) as Item & { id: string; version: number };

    const session = domains.handlers['conversations.create']!({ botId: bot.id, title: 'Main' }) as Item & {
      id: string;
      version: number;
    };
    const run = runtime.runs.start({
      requestId: 'req-b39-active',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: bot.id },
      target: { sessionId: session.id },
      input: { text: 'hello' },
    });
    const prepared = await domains.prepare(run);
    // Simulate post-first-packet active run (`startedAt` set).
    const startedRun: Run = { ...run, startedAt: Date.now() };

    // 1. Benign metadata edit (name change) after startedAt must NOT abort the active run.
    domains.handlers['bots.save']!({
      id: bot.id,
      expectedVersion: bot.version,
      name: 'TOCTOU Bot Renamed',
      role: 'Check mid-run drift',
      workspacePath: wsA,
      permissionPolicy: 'trusted',
      allowShell: true,
    });
    assert.doesNotThrow(() => domains.validatePrepared!(startedRun, prepared));

    // 2. Mid-run planMode activation must reject mutating/unknown tools with PLAN_MODE_READ_ONLY
    // while continuing to allow explicit read-only tools like read_file.
    store.put('bot_sessions', { ...session, planMode: true, version: session.version + 1 });
    assert.doesNotThrow(() => domains.validatePrepared!(startedRun, prepared, { toolName: 'read_file' }));
    assert.throws(
      () => domains.validatePrepared!(startedRun, prepared, { toolName: 'write_file' }),
      (err: unknown) => err instanceof HostError && err.code === 'PLAN_MODE_READ_ONLY',
    );
    store.put('bot_sessions', { ...session, planMode: false, version: session.version + 2 });

    // 3. Mid-run workspace change must reject with TOOL_POLICY_TIGHTENED.
    const curBot = store.get<Item & { version: number; name: string; role: string }>('bots', bot.id)!;
    domains.handlers['bots.save']!({
      id: bot.id,
      expectedVersion: curBot.version,
      name: curBot.name,
      role: curBot.role,
      workspacePath: wsB,
      permissionPolicy: 'trusted',
      allowShell: true,
    });
    assert.throws(
      () => domains.validatePrepared!(startedRun, prepared),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_POLICY_TIGHTENED',
    );

    // 4. Mid-run removal from group chat must reject with BOT_NOT_IN_GROUP even when startedAt is set.
    const bot2 = domains.handlers['bots.save']!({
      name: 'Peer Bot',
      role: 'Peer',
      workspacePath: wsA,
    }) as Item & { id: string };
    const group = domains.handlers['groupChats.save']!({
      name: 'Security Room',
      memberBotIds: [bot.id, bot2.id],
    }) as Item & { id: string; version: number };
    const groupSession = domains.handlers['groupChats.sessions.create']!({
      groupChatId: group.id,
      title: 'Thread 1',
    }) as Item & { id: string };
    const groupRun = runtime.runs.start({
      requestId: 'req-b39-group',
      trigger: 'group_message',
      executor: { kind: 'bot', id: bot.id },
      target: { groupChatId: group.id, groupSessionId: groupSession.id, sessionId: groupSession.id },
      input: { text: 'hi' },
      origin: { isGroupChat: true, groupChatId: group.id },
    });
    const groupPrepared = await domains.prepare(groupRun);
    const startedGroupRun: Run = { ...groupRun, startedAt: Date.now() };
    // Remove bot from group mid-run.
    store.put('group_chats', { ...group, memberBotIds: [bot2.id], version: group.version + 1 });
    assert.throws(
      () => domains.validatePrepared!(startedGroupRun, groupPrepared),
      (err: unknown) => err instanceof HostError && err.code === 'BOT_NOT_IN_GROUP',
    );

    // 5. Standard approve() must reject with TOOL_POLICY_TIGHTENED if policy downgrades during ask() wait.
    const approvalRules = createApprovalRules(store);
    const approvalService = createApprovalService({
      store,
      mcp: { find: () => undefined },
      approvalRules,
      resolveRunPolicy: () => undefined,
      enforceLive: () => {},
    });
    const botForWait = domains.handlers['bots.save']!({
      name: 'Wait Bot',
      role: 'Wait test',
      workspacePath: wsA,
      permissionPolicy: 'workspace_auto',
      allowShell: true,
    }) as Item & { id: string; version: number };
    const waitExec = {
      run: {
        id: 'run-wait-1',
        version: 1,
        requestId: 'req-wait-1',
        status: 'running',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        request: {
          requestId: 'req-wait-1',
          trigger: 'bot_message',
          executor: { kind: 'bot', id: botForWait.id },
          target: { sessionId: 'sess-wait' },
          input: {},
        },
      },
      prepared: { system: '', user: '', metadata: {} },
      signal: new AbortController().signal,
      ask: async () => {
        // Downgrade permissionPolicy while approval card is pending.
        domains.handlers['bots.save']!({
          id: botForWait.id,
          expectedVersion: botForWait.version,
          name: 'Wait Bot',
          role: 'Wait test',
          workspacePath: wsA,
          permissionPolicy: 'ask',
          allowShell: true,
        });
        return { decision: 'allow', rememberForSession: true, rememberRule: true };
      },
    } as unknown as Execution;

    await assert.rejects(
      () =>
        approvalService.approve(waitExec, 'write_file', { path: 'x.txt' }, undefined, {
          sessionScopeKey: 'workspace:write',
          sessionScopeLabel: 'Workspace Write',
        }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_POLICY_TIGHTENED',
    );
    assert.equal(approvalRules.listForExecutor({ kind: 'bot', id: botForWait.id }).length, 0);
    assert.equal(approvalService.listSessionApprovals('sess-wait').scopes.length, 0);
  } finally {
    await domains.close?.();
    await runtime.shutdown();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('B-36 & B-38: cross_bot_or_self_role_edit and schedule_delete hit safety floor and survive trusted upgrade settlement', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-b38-floor-'));
  const dataRoot = join(root, 'host-data');
  const ws = join(root, 'ws');
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(ws, { recursive: true });

  const store = openWorkspace(dataRoot);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, dataRoot);

  try {
    const botA = domains.handlers['bots.save']!({
      name: 'Bot A',
      role: 'Original role A',
      workspacePath: ws,
      permissionPolicy: 'trusted',
    }) as Item & { id: string; version: number };
    const botB = domains.handlers['bots.save']!({
      name: 'Bot B',
      role: 'Original role B',
      workspacePath: ws,
      permissionPolicy: 'workspace_auto',
    }) as Item & { id: string; version: number };

    const sessionA = domains.handlers['conversations.create']!({ botId: botA.id, title: 'Main A' }) as Item & {
      id: string;
      version: number;
    };
    const runA = runtime.runs.start({
      requestId: 'req-b38-trusted',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: botA.id },
      target: { sessionId: sessionA.id },
      input: { text: 'edit role' },
    });
    const prepA = await domains.prepare(runA);
    const asked: Data[] = [];
    const execA = {
      run: runA,
      prepared: prepA,
      signal: new AbortController().signal,
      ask: async (_kind: string, details: Data) => {
        asked.push(details);
        return { decision: 'deny' };
      },
    } as unknown as Execution;

    // 1. Trusted BOT editing own `role` or peer `name` (without widening permissions) auto-applies without prompting.
    const selfRoleRes = (await domains.callTool(execA, 'att-1', 'c-self-role', TOOL_CALL_NAME, {
      name: 'update_bot',
      arguments: { role: 'Updated self role' },
    })) as { updated: boolean };
    assert.equal(selfRoleRes.updated, true);

    const crossNameRes = (await domains.callTool(execA, 'att-1', 'c-cross-bot', TOOL_CALL_NAME, {
      name: 'update_bot',
      arguments: { botId: botB.id, name: 'Bot B Renamed' },
    })) as { updated: boolean };
    assert.equal(crossNameRes.updated, true);
    assert.equal(asked.length, 0);

    // 2. Trusted BOT widening another BOT's permissions (workspace_auto -> trusted) MUST still trigger privilege_escalation safety floor.
    await assert.rejects(
      () =>
        domains.callTool(execA, 'att-1', 'c-cross-escalate', TOOL_CALL_NAME, {
          name: 'update_bot',
          arguments: { botId: botB.id, permissionPolicy: 'trusted' },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_DENIED',
    );
    assert.equal(asked.length, 1);
    assert.equal(asked[0]!.safetyFloorCategory, 'privilege_escalation');
    assert.equal(asked[0]!.nonBypassableOnTrustedUpgrade, true);
    assert.equal(asked[0]!.riskLevel, 'high');

    // 3. Pending safety-floor / privilege-escalation / nonBypassableOnTrustedUpgrade cards
    // MUST remain pending when BOT upgrades from workspace_auto -> trusted, while eligible
    // non-escalation BOT update and benign tool approval cards settle mid-turn.
    const sessionB = domains.handlers['conversations.create']!({ botId: botB.id, title: 'Main B' }) as Item & {
      id: string;
      version: number;
    };
    const runB = runtime.runs.start({
      requestId: 'req-b38-upgrade',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: botB.id },
      target: { sessionId: sessionB.id },
      input: { text: 'update self role' },
    });
    const waitingRunB: Run = { ...runB, status: 'waiting_approval' };
    store.put('runs', waitingRunB);

    const standaloneAttention = createAttention(store, (id) => store.get<Run>('runs', id), Date.now);
    const abortCtrl = new AbortController();
    const pendingPrivilegeFloorCard = standaloneAttention.ask(
      waitingRunB,
      'approval',
      {
        type: 'bot_lifecycle',
        reason: 'BOT_PERMISSION_WIDEN_CONFIRMATION',
        riskLevel: 'high',
        safetyFloorCategory: 'privilege_escalation',
        nonBypassableOnTrustedUpgrade: true,
      },
      abortCtrl.signal,
    );
    const pendingWidenReasonOnlyCard = standaloneAttention.ask(
      waitingRunB,
      'approval',
      {
        type: 'bot_lifecycle',
        reason: 'BOT_CREATE_HIGH_PRIVILEGE',
        riskLevel: 'high',
      },
      abortCtrl.signal,
    );
    const pendingNonBypassableCard = standaloneAttention.ask(
      waitingRunB,
      'approval',
      {
        type: 'flow_approval',
        reason: 'FLOW_APPROVAL_STEP',
        riskLevel: 'medium',
        nonBypassableOnTrustedUpgrade: true,
      },
      abortCtrl.signal,
    );
    // Eligible non-escalation bot update + benign tool approval card MUST settle on trusted upgrade.
    const pendingNonEscalationBotCard = standaloneAttention.ask(
      waitingRunB,
      'approval',
      {
        type: 'bot_lifecycle',
        reason: 'BOT_UPDATE_CONFIRMATION',
        riskLevel: 'medium',
      },
      abortCtrl.signal,
    );
    const pendingBenignCard = standaloneAttention.ask(
      waitingRunB,
      'approval',
      {
        type: 'object_action',
        reason: 'TOOL_APPROVAL_REQUIRED',
        riskLevel: 'medium',
      },
      abortCtrl.signal,
    );

    const settledCount = standaloneAttention.settleBotApprovalsOnTrustedUpgrade(botB.id);
    assert.equal(settledCount, 2, 'Only eligible non-floor approvals may settle on trusted upgrade');

    const pendingRecords = store
      .list<Item & { status: string; runId: string }>('attention_requests')
      .filter((r) => r.runId === runB.id && r.status === 'pending');
    assert.equal(pendingRecords.length, 3, 'None of the safety-floor or nonBypassable cards may auto-settle');

    abortCtrl.abort();
    await Promise.allSettled([
      pendingPrivilegeFloorCard,
      pendingWidenReasonOnlyCard,
      pendingNonBypassableCard,
      pendingNonEscalationBotCard,
      pendingBenignCard,
    ]);
  } finally {
    await domains.close?.();
    await runtime.shutdown();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
