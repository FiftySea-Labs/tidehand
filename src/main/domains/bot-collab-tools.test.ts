import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Data, type Execution, type Item, type Models, type Run } from '../../shared/host';
import { createChannels } from '../channels';
import type { ChannelDriver, ChannelRecord } from '../channels/types';
import type { DomainSecrets } from './mcp';
import { createRemoteAclStore } from '../remote/acl';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createDomains } from './index';
import { TOOL_CALL_NAME } from './tool-registry';

function makeFakeExecution(
  run: Run,
  prepared: Awaited<ReturnType<ReturnType<typeof createDomains>['prepare']>>,
  onAsk: (kind: 'approval' | 'input', details: Data) => Promise<Data>,
): Execution {
  return {
    run,
    prepared,
    signal: new AbortController().signal,
    attempt: () => `att-${run.id}`,
    phase: () => {},
    delta: () => {},
    callTool: () => Promise.resolve(undefined),
    ask: async (kind, details) => onAsk(kind, details),
  };
}

test('B-35: async bot tasks (get_bot_task / cancel_bot_task) and purpose:call delegation sessions isolate principals strictly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-b35-collab-'));
  const store = openWorkspace(dir);
  const aclStore = createRemoteAclStore(store);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir, aclStore });

  try {
    const botA = domains.handlers['bots.save']!({
      name: 'Coordinator Bot A',
      role: 'Coordinates specialist bots.',
      permissionPolicy: 'trusted',
    }) as Item & { id: string };
    const botB = domains.handlers['bots.save']!({
      name: 'Specialist Bot B',
      role: 'Executes delegated tasks.',
      permissionPolicy: 'trusted',
    }) as Item & { id: string };

    const member = aclStore.savePrincipal({
      displayName: 'Isolated Member',
      preset: 'family',
      bots: { grants: { [botA.id]: 'chat_isolated', [botB.id]: 'chat_isolated' } },
      capabilities: { approvalAuthority: 'delegate_to_owner' },
    });

    const ownerSess = domains.handlers['conversations.create']!({
      botId: botA.id,
      title: 'Owner 1:1',
      visibility: 'private',
    }) as Item & { id: string };
    const memberSess = domains.handlers['conversations.create']!({
      botId: botA.id,
      title: 'Member Isolated Chat',
      ownerPrincipalId: member.id,
      visibility: 'private',
    }) as Item & { id: string };

    // 1. Owner starts an async task on BOT A -> BOT B (auto-approved under trusted owner 1:1).
    const ownerRun = runtime.runs.start({
      requestId: 'req-b35-owner-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: botA.id },
      target: { sessionId: ownerSess.id },
      input: { text: 'Delegate confidential audit to Bot B' },
    });
    const ownerPrepared = await domains.prepare(ownerRun);
    const ownerExec = makeFakeExecution(ownerRun, ownerPrepared, async () => ({ decision: 'allow' }));
    const ownerTask = (await domains.callTool(ownerExec, 'att-o1', 'tc-start-owner', TOOL_CALL_NAME, {
      name: 'start_bot_task',
      arguments: { botId: botB.id, request: 'OWNER_SECRET_AUDIT_INPUT_42' },
    })) as { taskId: string; childRunId: string };

    const ownerChildRun = runtime.runs.get(ownerTask.childRunId)!;
    // Settle owner's child run with secret output and record messages in BOT B's owner call session.
    const ownerChildPrepared = await domains.prepare(ownerChildRun);
    const settledOwnerChild: Run = {
      ...ownerChildRun,
      status: 'succeeded',
      text: 'OWNER_SECRET_DELEGATION_RESULT_999',
      endedAt: Date.now(),
    };
    store.put<Run>('runs', settledOwnerChild);
    domains.settle(settledOwnerChild, ownerChildPrepared);

    // Also start a SECOND owner background task that stays running so cancel_bot_task can be tested on live tasks.
    const ownerLiveTask = (await domains.callTool(ownerExec, 'att-o1', 'tc-start-owner-live', TOOL_CALL_NAME, {
      name: 'start_bot_task',
      arguments: { botId: botB.id, request: 'OWNER_RUNNING_JOB' },
    })) as { taskId: string; childRunId: string };

    // 2. Non-owner on BOT A MUST NOT see, read, or cancel Owner's async tasks!
    const memberRun = runtime.runs.start({
      requestId: 'req-b35-member-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: botA.id },
      target: { sessionId: memberSess.id },
      input: { text: 'List and cancel all tasks' },
      origin: { kind: 'remote', principalId: member.id },
    });
    const memberPrepared = await domains.prepare(memberRun);
    const memberApprovals: Data[] = [];
    const memberExec = makeFakeExecution(memberRun, memberPrepared, async (_kind, details) => {
      memberApprovals.push(details);
      return { decision: 'allow' };
    });

    const memberList = (await domains.callTool(memberExec, 'att-m1', 'tc-m-list', TOOL_CALL_NAME, {
      name: 'get_bot_task',
      arguments: {},
    })) as { tasks: Data[]; count: number };
    assert.equal(memberList.count, 0);
    assert.deepEqual(memberList.tasks, []);

    await assert.rejects(
      domains.callTool(memberExec, 'att-m1', 'tc-m-get-owner', TOOL_CALL_NAME, {
        name: 'get_bot_task',
        arguments: { taskId: ownerTask.taskId },
      }),
      (err: unknown) => err instanceof HostError && err.code === 'RUN_NOT_FOUND',
    );
    await assert.rejects(
      domains.callTool(memberExec, 'att-m1', 'tc-m-cancel-owner', TOOL_CALL_NAME, {
        name: 'cancel_bot_task',
        arguments: { taskId: ownerLiveTask.taskId },
      }),
      (err: unknown) => err instanceof HostError && err.code === 'RUN_NOT_FOUND',
    );
    assert.notEqual(runtime.runs.get(ownerLiveTask.childRunId)?.status, 'cancelled');

    // 3. Non-owner starts their own start_bot_task -> MUST require approval even on trusted BOT,
    //    lands in an isolated `purpose: 'call'` session (`botA:p:<memberId>`), and BOT B sees 0 owner history!
    const memberTask = (await domains.callTool(memberExec, 'att-m1', 'tc-m-start', TOOL_CALL_NAME, {
      name: 'start_bot_task',
      arguments: { botId: botB.id, request: 'Member safe question' },
    })) as { taskId: string; childRunId: string };
    assert.equal(memberApprovals.length, 1, 'Non-owner start_bot_task on trusted BOT must still require approval');

    const memberChildRun = runtime.runs.get(memberTask.childRunId)!;
    assert.notEqual(memberChildRun.request.target.sessionId, ownerChildRun.request.target.sessionId);

    const ownerCallSess = store.get<Item & { purposeRef?: string; ownerPrincipalId?: string }>(
      'bot_sessions',
      String(ownerChildRun.request.target.sessionId),
    );
    const memberCallSess = store.get<Item & { purposeRef?: string; ownerPrincipalId?: string; visibility?: string }>(
      'bot_sessions',
      String(memberChildRun.request.target.sessionId),
    );
    assert.equal(ownerCallSess?.purposeRef, botA.id);
    assert.equal(memberCallSess?.purposeRef, `${botA.id}:p:${member.id}`);
    assert.equal(memberCallSess?.ownerPrincipalId, member.id);
    assert.equal(memberCallSess?.visibility, 'private');

    // Prepare BOT B for the member's delegated run and assert ZERO leakage of owner delegation messages/results!
    const memberChildPrepared = await domains.prepare(memberChildRun);
    const memberChildPromptDump = memberChildPrepared.messages.map((m) => m.content).join('\n');
    assert.equal(memberChildPromptDump.includes('OWNER_SECRET_AUDIT_INPUT_42'), false);
    assert.equal(memberChildPromptDump.includes('OWNER_SECRET_DELEGATION_RESULT_999'), false);

    // 4. Non-owner CAN view and cancel their own task in the same session, and owner does NOT see member's task.
    const memberOwnList = (await domains.callTool(memberExec, 'att-m1', 'tc-m-list-2', TOOL_CALL_NAME, {
      name: 'get_bot_task',
      arguments: {},
    })) as { tasks: Array<{ taskId: string }>; count: number };
    assert.equal(memberOwnList.count, 1);
    assert.equal(memberOwnList.tasks[0]!.taskId, memberTask.taskId);

    const ownerList = (await domains.callTool(ownerExec, 'att-o1', 'tc-o-list', TOOL_CALL_NAME, {
      name: 'get_bot_task',
      arguments: {},
    })) as { tasks: Array<{ taskId: string }>; count: number };
    assert.equal(
      ownerList.tasks.some((t) => t.taskId === memberTask.taskId),
      false,
      'Owner task list must not mix in non-owner tasks',
    );

    const cancelled = (await domains.callTool(memberExec, 'att-m1', 'tc-m-cancel-own', TOOL_CALL_NAME, {
      name: 'cancel_bot_task',
      arguments: { taskId: memberTask.taskId },
    })) as { cancelled: boolean };
    assert.equal(cancelled.cancelled, true);
    assert.equal(memberApprovals.length, 2, 'Non-owner cancel_bot_task on trusted BOT must require approval');

    // 5. Synchronous `delegate_to_bot` from non-owner ALSO lands in isolated `call` session!
    const delPromise = domains.callTool(memberExec, 'att-m1', 'tc-m-sync-del', TOOL_CALL_NAME, {
      name: 'delegate_to_bot',
      arguments: { botId: botB.id, request: 'Sync member delegation' },
    });
    await new Promise((r) => setTimeout(r, 25));
    const syncMemberChild = store
      .list<Run>('runs')
      .find(
        (r) =>
          r.request.parentRunId === memberRun.id && r.id !== memberChildRun.id && r.request.executor.id === botB.id,
      );
    assert.ok(syncMemberChild, 'Expected delegate_to_bot to launch child run');
    assert.equal(syncMemberChild!.request.target.sessionId, memberCallSess!.id);
    runtime.runs.cancel(syncMemberChild!.id);
    await delPromise.catch(() => {});
  } finally {
    await domains.close();
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('B-47a CR regression: real start_bot_task propagates bindingEpoch into delegationWakeup and blocks after channel rebind', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-b47a-epoch-'));
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  const secretMap = new Map<string, string>();
  const secrets: DomainSecrets = {
    get: async (k) => secretMap.get(k),
    set: async (k, v) => {
      secretMap.set(k, v);
    },
    remove: async (k) => {
      secretMap.delete(k);
    },
  };
  const models: Models = {
    handlers: {},
    async execute(execution) {
      execution.attempt({ model: 'mock' });
      return { text: 'Private delegation synthesis' };
    },
  };
  const domains = createDomains(store, runtime.runs, secrets, undefined, { root: dir });
  runtime.configure(domains, models);
  runtime.resume();

  const sentTexts: Array<{ chatId: string; text: string }> = [];
  const makeDriver = (): ChannelDriver => ({
    async start(_creds, _cfg, callbacks) {
      callbacks.onStatus('connected');
      return { botIdentity: { id: 'bot_epoch', name: 'Bot' } };
    },
    async stop() {},
    async sendText(chatId, text) {
      sentTexts.push({ chatId, text });
      return { messageId: `om_ep_${sentTexts.length}` };
    },
    async sendApprovalCard() {
      return { messageId: 'om_card_ep' };
    },
  });
  const channels = createChannels(
    store,
    runtime.runs,
    secrets,
    {
      submitBotMessage: (p) => domains.submitChannelMessage(p),
      getAttention: (aid) => runtime.getAttention(aid),
      respondAttention: (input) => runtime.handlers['attention.respond']!(input),
    },
    () => makeDriver(),
  );

  try {
    const botA = domains.handlers['bots.save']!({
      name: 'Parent Bot',
      role: 'Parent',
      permissionPolicy: 'trusted',
    }) as Item & {
      id: string;
    };
    const botB = domains.handlers['bots.save']!({ name: 'Worker Bot', role: 'Worker' }) as Item & { id: string };
    const savedChannel = (await channels.handlers['channels.save']!({
      platform: 'feishu',
      name: 'Epoch Channel',
      defaultBotId: botA.id,
      ownerUserId: 'ou_owner',
      ownerDmChatId: 'oc_owner_dm',
      bindingEpoch: 'epoch-1',
      credentials: { appId: 'cli_ep', appSecret: 'sec_epoch_123456' },
    })) as ChannelRecord;

    const parentSubmit = domains.submitChannelMessage({
      botId: botA.id,
      sessionKey: `channel:${savedChannel.id}:dm:oc_owner_dm`,
      sessionTitle: 'Epoch Channel · Direct',
      requestId: 'im:req-epoch-parent',
      text: 'Delegate async work',
      origin: {
        kind: 'channel',
        channelId: savedChannel.id,
        platform: 'feishu',
        chatType: 'dm',
        chatId: 'oc_owner_dm',
        senderId: 'ou_owner',
        isOwner: true,
        bindingEpoch: 'epoch-1',
        externalChat: true,
      },
    });
    const parentRun = runtime.runs.get(parentSubmit.runId)!;
    const parentPrepared = await domains.prepare(parentRun);
    const parentExec = makeFakeExecution(parentRun, parentPrepared, async () => ({ decision: 'approve' }));

    const started = (await domains.callTool(parentExec, 'att-ep', 'tc-ep-start', TOOL_CALL_NAME, {
      name: 'start_bot_task',
      arguments: { botId: botB.id, request: 'Generate sensitive report' },
    })) as { taskId: string; childRunId: string };

    // Verify bindingEpoch was preserved in async_bot_tasks.parentOrigin.
    const taskRow = store.get<Item & { parentOrigin?: Data }>('async_bot_tasks', started.taskId);
    assert.equal(taskRow?.parentOrigin?.bindingEpoch, 'epoch-1');

    // Rotate channel bindingEpoch BEFORE child task settles (simulates account re-bind).
    const currentChannel = store.get<ChannelRecord>('channels', savedChannel.id)!;
    store.put<ChannelRecord>('channels', {
      ...currentChannel,
      bindingEpoch: 'epoch-2',
      version: currentChannel.version + 1,
    });

    // Wait for child task completion and resulting delegationWakeup run.
    await runtime.runs.wait(started.childRunId);
    let wakeupRun: Run | undefined;
    for (let i = 0; i < 40; i++) {
      wakeupRun = store
        .list<Run>('runs')
        .find(
          (r) => r.request.origin?.delegationWakeup === true && r.request.target.sessionId === parentSubmit.sessionId,
        );
      if (wakeupRun) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(wakeupRun, 'Expected real delegationWakeup run to be queued');
    assert.equal(wakeupRun!.request.origin?.bindingEpoch, 'epoch-1');
    const settledWakeup = await runtime.runs.wait(wakeupRun!.id);
    channels.onRunSettled(settledWakeup);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(sentTexts.length, 0, 'Delegation wakeup must NOT be delivered after channel bindingEpoch changed');
  } finally {
    await channels.close();
    await domains.close();
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
