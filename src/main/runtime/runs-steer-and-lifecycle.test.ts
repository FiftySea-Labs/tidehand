import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Data, Item, Models, Run, SteerDeliveryResult } from '../../shared/host';
import { createDomains } from '../domains/index';
import { createRemoteAclStore } from '../remote/acl';
import { openWorkspace } from '../storage/sqlite';
import { createActiveRunSlot, createRunSlotCoordinator, isEffectivelyParked } from './run-parking';
import { createRuntime } from './runs';

function setupRuntimeHarness(options: {
  execute: Models['execute'];
  steer?: Models['steer'];
  steerCapability?: Models['steerCapability'];
  now?: () => number;
  parallelism?: number;
  onChange?: (notify: boolean, scopes?: readonly string[]) => void;
}) {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-runs-lifecycle-'));
  const store = openWorkspace(root, options.onChange);
  const aclStore = createRemoteAclStore(store);
  const runtime = createRuntime(store, options.now, options.parallelism);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root, aclStore });
  runtime.configure(domains, {
    handlers: {},
    execute: options.execute,
    steer: options.steer,
    steerCapability: options.steerCapability,
  });
  runtime.resume();

  const invoke = async <T = unknown>(action: string, input: Data = {}): Promise<T> => {
    const handler = runtime.handlers[action] ?? domains.handlers[action];
    assert.ok(handler, `missing handler for ${action}`);
    return (await handler(input)) as T;
  };

  const cleanup = async () => {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  };

  return { root, store, aclStore, runtime, domains, invoke, cleanup };
}

test('runs.steerActive preserves caller origin on fallback and blocks cross-principal steer on both steerActive and promoteQueuedToSteer', async () => {
  let releaseOwnerRun!: () => void;
  const ownerStarted = new Promise<void>((resolve) => {
    // Resolved inside execute()
    releaseOwnerRun = resolve;
  });
  let unblockOwner!: () => void;
  const ownerGate = new Promise<void>((resolve) => {
    unblockOwner = resolve;
  });
  const steeredRunIds: string[] = [];

  const { store, runtime, invoke, cleanup } = setupRuntimeHarness({
    async execute(execution) {
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      if (execution.run.request.input?.text === 'OWNER_TURN') {
        releaseOwnerRun();
        await ownerGate;
      }
      return { text: `DONE:${String(execution.run.request.input?.text ?? '')}` };
    },
    async steer(runId) {
      steeredRunIds.push(runId);
      return 'steered';
    },
    steerCapability: () => 'native',
  });

  try {
    const bot = await invoke<{ id: string }>('bots.save', { name: 'SharedBot', role: 'Helper.' });

    // Capability contract returns both `mode` and backward-compatible `supported`.
    const cap = await invoke<{ mode: string; supported: boolean }>('runs.steerCapability', { botId: bot.id });
    assert.deepEqual(cap, { mode: 'native', supported: true });

    // 1. No active turn: non-owner steerActive falls back to queue and MUST preserve member origin.
    const sess = await invoke<{ id: string }>('conversations.create', {
      botId: bot.id,
      visibility: 'shared',
    });
    const fallbackNoActive = await invoke<SteerDeliveryResult>('runs.steerActive', {
      botId: bot.id,
      sessionId: sess.id,
      text: 'MEMBER_FALLBACK',
      requestId: 'member-req-1',
      origin: { kind: 'remote_mobile', principalId: 'member-1' },
    });
    assert.equal(fallbackNoActive.delivery, 'queued');
    if (fallbackNoActive.delivery === 'queued') {
      assert.equal(fallbackNoActive.reason, 'NO_ACTIVE_TURN');
    }
    const fallbackRun = store.get<Run>('runs', fallbackNoActive.runId);
    assert.equal(fallbackRun?.request.origin?.principalId, 'member-1');
    await runtime.runs.wait(fallbackNoActive.runId);

    // 2. Owner active turn in shared session: non-owner steerActive MUST NOT call models.steer(ownerRunId).
    const ownerTurn = await invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: sess.id,
      requestId: 'owner-1',
      text: 'OWNER_TURN',
    });
    await ownerStarted;

    const crossSteer = await invoke<SteerDeliveryResult>('runs.steerActive', {
      botId: bot.id,
      sessionId: sess.id,
      text: 'MEMBER_ATTEMPT_STEER',
      requestId: 'member-req-2',
      origin: { kind: 'remote_mobile', principalId: 'member-1' },
    });
    assert.equal(crossSteer.delivery, 'queued');
    if (crossSteer.delivery === 'queued') {
      assert.equal(crossSteer.reason, 'CROSS_PRINCIPAL_ACTIVE_TURN');
    }
    assert.deepEqual(steeredRunIds, [], 'must never invoke models.steer against another principal active run');
    const queuedMemberRun = store.get<Run>('runs', crossSteer.runId);
    assert.equal(queuedMemberRun?.request.origin?.principalId, 'member-1');

    // 3. Non-owner promoteQueuedToSteer MUST also block injecting into owner active turn.
    const crossPromote = await invoke<SteerDeliveryResult>('runs.promoteQueuedToSteer', {
      runId: crossSteer.runId,
      origin: { kind: 'remote_mobile', principalId: 'member-1' },
    });
    assert.equal(crossPromote.delivery, 'queued');
    if (crossPromote.delivery === 'queued') {
      assert.equal(crossPromote.reason, 'CROSS_PRINCIPAL_ACTIVE_TURN');
    }
    assert.deepEqual(steeredRunIds, [], 'promoteQueuedToSteer must never inject into another principal active run');

    // Verify legacy `lock` field compatibility on runs.lockQueuedEdit.
    const legacyLocked = await invoke<{ runId: string; locked: boolean }>('runs.lockQueuedEdit', {
      runId: crossSteer.runId,
      lock: true,
    });
    assert.deepEqual(legacyLocked, { runId: crossSteer.runId, locked: true });
    await invoke('runs.lockQueuedEdit', { runId: crossSteer.runId, locked: false });

    unblockOwner();
    await Promise.all([runtime.runs.wait(ownerTurn.runId), runtime.runs.wait(crossSteer.runId)]);
  } finally {
    await cleanup();
  }
});

test('runs.promoteQueuedToSteer locks queued run during in-flight steer and preserves message when active run settles mid-steer', async () => {
  let markFirstStarted!: () => void;
  const firstStarted = new Promise<void>((resolve) => {
    markFirstStarted = resolve;
  });
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let markSteerEntered!: () => void;
  const steerEntered = new Promise<void>((resolve) => {
    markSteerEntered = resolve;
  });
  let resolveSteer!: (outcome: 'steered' | 'no_active_turn') => void;
  const steerOutcomeGate = new Promise<'steered' | 'no_active_turn'>((resolve) => {
    resolveSteer = resolve;
  });

  const executedTexts: string[] = [];

  const { store, runtime, invoke, cleanup } = setupRuntimeHarness({
    async execute(execution) {
      const text = String(execution.run.request.input?.text ?? '');
      executedTexts.push(text);
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      if (text === 'ACTIVE_1') {
        markFirstStarted();
        await firstGate;
      }
      execution.phase(attemptId, 'terminal');
      return { text: `OK:${text}` };
    },
    async steer() {
      markSteerEntered();
      return await steerOutcomeGate;
    },
    steerCapability: () => 'native',
  });

  try {
    const bot = await invoke<{ id: string }>('bots.save', { name: 'RaceBot', role: 'Test promote lock.' });
    const first = await invoke<{ sessionId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'r-active-1',
      text: 'ACTIVE_1',
    });
    await firstStarted;

    const queued = await invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: first.sessionId,
      requestId: 'r-queued-1',
      text: 'QUEUED_PROMOTE_ME',
    });

    // Start promoting the queued run while `models.steer` stays in flight.
    const promotePromise = invoke<SteerDeliveryResult>('runs.promoteQueuedToSteer', { runId: queued.runId });
    await steerEntered;

    // While promoteQueuedToSteer awaits `models.steer`, concurrent mutations on the queued run MUST be rejected.
    await assert.rejects(
      () => invoke('runs.updateQueued', { runId: queued.runId, text: 'CONCURRENT_OVERWRITE' }),
      (err: { code?: string }) => err.code === 'QUEUED_RUN_EDIT_LOCKED',
    );
    await assert.rejects(
      () => invoke('runs.lockQueuedEdit', { runId: queued.runId, locked: false }),
      (err: { code?: string }) => err.code === 'QUEUED_RUN_EDIT_LOCKED',
    );
    await assert.rejects(
      () => invoke('runs.cancel', { runId: queued.runId }),
      (err: { code?: string }) => err.code === 'QUEUED_RUN_EDIT_LOCKED',
    );
    await assert.rejects(
      () =>
        invoke('runs.reorderQueued', {
          botId: bot.id,
          sessionId: first.sessionId,
          runIds: [queued.runId],
        }),
      (err: { code?: string }) => err.code === 'QUEUED_RUN_EDIT_LOCKED',
    );

    // While `models.steer` is awaiting, the active run settles and calls `pump()`.
    releaseFirst();
    await runtime.runs.wait(first.runId);
    // Give microtasks/timers a brief tick to verify pump() did NOT dequeue the locked queued run.
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(
      executedTexts,
      ['ACTIVE_1'],
      'pump() must NOT dequeue a run while promoteQueuedToSteer holds lock',
    );

    // Now models.steer resolves 'steered', but target active run is ALREADY terminal:
    // queued run must NOT be cancelled/dropped; it must clear editLockedAt and execute immediately.
    resolveSteer('steered');
    const result = await promotePromise;
    assert.equal(result.delivery, 'queued');
    assert.equal(result.runId, queued.runId);
    if (result.delivery === 'queued') {
      assert.equal(result.reason, 'ACTIVE_TURN_SETTLED');
    }

    const finishedQueued = await runtime.runs.wait(queued.runId);
    assert.equal(finishedQueued.status, 'succeeded');
    assert.equal(finishedQueued.text, 'OK:QUEUED_PROMOTE_ME');
    assert.equal(finishedQueued.editLockedAt, undefined);
    assert.deepEqual(executedTexts, ['ACTIVE_1', 'QUEUED_PROMOTE_ME']);
  } finally {
    await cleanup();
  }
});

test('runs.promoteQueuedToSteer emits steer_injected with text/messageId and falls back cleanly to queue head', async () => {
  let markActiveStarted!: () => void;
  const activeStarted = new Promise<void>((resolve) => {
    markActiveStarted = resolve;
  });
  let releaseActive!: () => void;
  const activeGate = new Promise<void>((resolve) => {
    releaseActive = resolve;
  });
  let nextSteerOutcome: 'steered' | 'no_active_turn' = 'steered';
  const steerEvents: Array<Record<string, unknown>> = [];
  const executionOrder: string[] = [];

  const { store, runtime, invoke, cleanup } = setupRuntimeHarness({
    async execute(execution) {
      const text = String(execution.run.request.input?.text ?? '');
      executionOrder.push(text);
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      if (text === 'ACTIVE_LIVE') {
        markActiveStarted();
        await activeGate;
      }
      execution.phase(attemptId, 'terminal');
      return { text: `OK:${text}` };
    },
    async steer() {
      return nextSteerOutcome;
    },
    steerCapability: () => 'native',
  });

  runtime.onEvent((event) => {
    if (event.type === 'steer_injected') steerEvents.push(event.payload);
  });

  try {
    const bot = await invoke<{ id: string }>('bots.save', { name: 'SteerPayloadBot', role: 'Test steer payload.' });
    const first = await invoke<{ sessionId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'sp-active',
      text: 'ACTIVE_LIVE',
    });
    await activeStarted;

    // 1. Steer succeeds while active run is still running -> steer_injected carries text + messageId + promotedRunId.
    const q1 = await invoke<{ runId: string; messageId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: first.sessionId,
      requestId: 'sp-q1',
      text: 'PROMOTE_STEER_TEXT',
    });
    nextSteerOutcome = 'steered';
    const steeredRes = await invoke<SteerDeliveryResult>('runs.promoteQueuedToSteer', { runId: q1.runId });
    assert.equal(steeredRes.delivery, 'steered');
    assert.equal(steerEvents.length, 1);
    assert.equal(steerEvents[0]?.promotedRunId, q1.runId);
    assert.equal(steerEvents[0]?.messageId, q1.messageId);
    assert.equal(steerEvents[0]?.text, 'PROMOTE_STEER_TEXT');

    // 2. Fallback when models.steer returns 'no_active_turn' -> unlocks and promotes q3 ahead of q2.
    const q2 = await invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: first.sessionId,
      requestId: 'sp-q2',
      text: 'QUEUED_SECOND',
    });
    const q3 = await invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: first.sessionId,
      requestId: 'sp-q3',
      text: 'QUEUED_PROMOTED_TO_HEAD',
    });
    nextSteerOutcome = 'no_active_turn';
    const fallbackRes = await invoke<SteerDeliveryResult>('runs.promoteQueuedToSteer', { runId: q3.runId });
    assert.equal(fallbackRes.delivery, 'queued');
    assert.equal(fallbackRes.reason, 'NO_ACTIVE_TURN');
    assert.equal(store.get<Run>('runs', q3.runId)?.editLockedAt, undefined);

    releaseActive();
    await runtime.runs.wait(first.runId);
    await runtime.runs.wait(q3.runId);
    await runtime.runs.wait(q2.runId);
    assert.deepEqual(executionOrder, ['ACTIVE_LIVE', 'QUEUED_PROMOTED_TO_HEAD', 'QUEUED_SECOND']);
  } finally {
    await cleanup();
  }
});

test('auto-continuation preserves prepared tool index across turns for meta-tools and Plan Mode read-only checks', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'tidehand-autocont-ws-'));
  writeFileSync(join(wsDir, 'hello.txt'), 'world', 'utf8');

  let turnNumber = 0;
  let turn2ReadSucceeded = false;
  let turn2WriteBlockedCode: string | undefined;
  let turn2DescribeCount = 0;

  const { runtime, invoke, cleanup } = setupRuntimeHarness({
    async execute(execution) {
      turnNumber += 1;
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');

      if (turnNumber === 1) {
        // Turn 1 uses a read tool and outputs an incomplete plan to trigger continuation.
        await execution.callTool(attemptId, 'c1', 'read_file', { path: 'hello.txt' });
        execution.phase(attemptId, 'terminal');
        return { text: 'Step 1 done. Next I will verify remaining files.' };
      }

      // Turn 2 (after continuation): verify both Plan Mode read/write checks and meta-tool index still work,
      // even if a caller shallow-clones `execution.prepared`.
      const readRes = await execution.callTool(attemptId, 'c2', 'read_file', { path: 'hello.txt' });
      turn2ReadSucceeded = Boolean(readRes);

      try {
        await execution.callTool(attemptId, 'c3', 'write_file', { path: 'blocked.txt', content: 'nope' });
      } catch (err) {
        turn2WriteBlockedCode = (err as { code?: string }).code;
      }

      // Also verify fallback runId index lookup when `execution.prepared` is cloned.
      const savedPrepared = execution.prepared;
      execution.prepared = { ...savedPrepared };
      const described = (await execution.callTool(attemptId, 'c4', 'tool_describe', {
        names: ['read_file'],
      })) as { tools?: unknown[] };
      turn2DescribeCount = Array.isArray(described?.tools) ? described.tools.length : 0;
      execution.prepared = savedPrepared;

      execution.phase(attemptId, 'terminal');
      return { text: 'All steps completed.' };
    },
  });

  try {
    const bot = await invoke<{ id: string }>('bots.save', {
      name: 'Planner',
      role: 'Plan and inspect.',
      workspacePath: wsDir,
    });
    const sess = await invoke<{ id: string }>('conversations.create', { botId: bot.id });
    await invoke('conversations.setPlanMode', { botId: bot.id, sessionId: sess.id, enabled: true });

    const sent = await invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: sess.id,
      requestId: 'cont-1',
      text: 'Inspect hello.txt and complete the checklist',
      origin: { kind: 'desktop', continueUntilDone: true },
    });
    const settled = await runtime.runs.wait(sent.runId);
    assert.equal(settled.status, 'succeeded');
    assert.ok(turnNumber >= 2, `expected auto-continuation to run turn 2, got ${turnNumber}`);
    assert.equal(turn2ReadSucceeded, true, 'Plan Mode read_file must still succeed on continuation turn 2');
    assert.equal(turn2WriteBlockedCode, 'PLAN_MODE_READ_ONLY', 'Plan Mode must block write_file on turn 2');
    assert.equal(turn2DescribeCount, 1, 'tool_describe must still resolve prepared tool index even on cloned prepared');
  } finally {
    await cleanup();
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('finish() defers settled event broadcast until after SQLite commit and preserves buffered reasoning on rollback', async () => {
  const observedEvents: Array<{ seq: number; type: string; status?: unknown; error?: unknown; runStatus?: unknown }> =
    [];
  let failSettle = true;

  const root = mkdtempSync(join(tmpdir(), 'tidehand-finish-tx-'));
  const store = openWorkspace(root);
  const runtime = createRuntime(store);
  const baseDomains = createDomains(store, runtime.runs, undefined, undefined, root);
  const wrappedDomains = {
    ...baseDomains,
    settle(run: Run, prepared: Parameters<typeof baseDomains.settle>[1]) {
      if (failSettle) {
        throw new Error('SIMULATED_SETTLE_FAILURE');
      }
      return baseDomains.settle(run, prepared);
    },
  };

  runtime.onEvent((event) => {
    observedEvents.push({
      seq: event.seq,
      type: event.type,
      status: event.payload.status,
      error: event.payload.error,
      runStatus: event.payload.runStatus,
    });
  });

  runtime.configure(wrappedDomains, {
    handlers: {},
    async execute(execution) {
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      execution.reasoningDelta?.('Buffered chain of thought before settle');
      execution.delta?.('Hello after commit');
      execution.phase(attemptId, 'terminal');
      return { text: 'Hello after commit' };
    },
  });
  runtime.resume();

  try {
    const bot = (await baseDomains.handlers['bots.save']({ name: 'TxBot', role: 'Test tx.' })) as { id: string };
    const sent = (await baseDomains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'tx-fail-1',
      text: 'Trigger settle failure',
    })) as { runId: string };

    const settled = await runtime.runs.wait(sent.runId);
    assert.equal(settled.status, 'interrupted');
    assert.equal(settled.error, 'RESULT_PERSIST_FAILED');
    assert.equal(
      settled.reasoning,
      'Buffered chain of thought before settle',
      'pre-flush before finish() transaction must preserve buffered reasoning across settle rollback',
    );

    // Lifecycle check (B-16): `preparing`, `attempt_phase(dispatching)`, `started(running)` all emitted.
    assert.ok(observedEvents.some((e) => e.type === 'preparing' && e.runStatus === 'preparing'));
    assert.ok(observedEvents.some((e) => e.type === 'attempt_phase' && e.runStatus === 'dispatching'));
    assert.ok(observedEvents.some((e) => e.type === 'started' && e.runStatus === 'running'));

    // Transaction boundary check (B-23): NO bogus `succeeded` settled event was ever emitted before rollback,
    // and event sequence numbers stay strictly monotonic across rollback recovery!
    const settledEvents = observedEvents.filter((e) => e.type === 'settled');
    assert.equal(settledEvents.length, 1, 'only the committed rollback recovery settled event may be broadcast');
    assert.equal(settledEvents[0]?.status, 'interrupted');
    assert.equal(settledEvents[0]?.error, 'RESULT_PERSIST_FAILED');
    const maxPreSettledSeq = Math.max(...observedEvents.filter((e) => e.type !== 'settled').map((e) => e.seq));
    assert.ok(
      (settledEvents[0]?.seq ?? 0) > maxPreSettledSeq,
      `settled seq (${settledEvents[0]?.seq}) must exceed last live delta seq (${maxPreSettledSeq})`,
    );

    // Verify runs.list groupChatId / groupSessionId filtering (B-25).
    failSettle = false;
    store.put<Run>('runs', {
      id: 'run-group-a',
      status: 'running',
      lastSeq: 1,
      createdAt: 1000,
      text: '',
      request: {
        requestId: 'grp-a',
        trigger: 'group_message',
        executor: { kind: 'bot', id: bot.id },
        target: { groupChatId: 'gc-1', groupSessionId: 'gs-1' },
      },
    });
    store.put<Run>('runs', {
      id: 'run-group-b',
      status: 'running',
      lastSeq: 1,
      createdAt: 2000,
      text: '',
      request: {
        requestId: 'grp-b',
        trigger: 'group_message',
        executor: { kind: 'bot', id: bot.id },
        target: { groupChatId: 'gc-2', groupSessionId: 'gs-2' },
      },
    });
    const filteredGroup = (await runtime.handlers['runs.list']({
      groupChatId: 'gc-1',
      groupSessionId: 'gs-1',
    })) as Run[];
    assert.deepEqual(
      filteredGroup.map((r) => r.id),
      ['run-group-a'],
    );
  } finally {
    await runtime.shutdown();
    await baseDomains.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('runs.updateQueued, runs.lockQueuedEdit, runs.promoteQueuedToSteer, and runs.reorderQueued block cross-principal queued run mutations at runtime layer', async () => {
  let markActiveStarted!: () => void;
  const activeStarted = new Promise<void>((resolve) => {
    markActiveStarted = resolve;
  });
  let releaseActive!: () => void;
  const activeGate = new Promise<void>((resolve) => {
    releaseActive = resolve;
  });

  const { store, runtime, invoke, cleanup } = setupRuntimeHarness({
    async execute(execution) {
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      if (execution.run.request.input?.text === 'BLOCK_ACTIVE') {
        markActiveStarted();
        await activeGate;
      }
      return { text: `OK:${String(execution.run.request.input?.text ?? '')}` };
    },
    async steer() {
      return 'steered';
    },
    steerCapability: () => 'native',
  });

  try {
    const bot = await invoke<{ id: string }>('bots.save', { name: 'QueueOwnershipBot', role: 'Helper.' });
    const sess = await invoke<{ id: string }>('conversations.create', { botId: bot.id, visibility: 'shared' });

    const activeRun = await invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: sess.id,
      requestId: 'active-owner',
      text: 'BLOCK_ACTIVE',
    });
    await activeStarted;

    const ownerQueued = await invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: sess.id,
      requestId: 'queued-owner',
      text: 'ORIGINAL_OWNER_PROMPT',
    });

    const memberOrigin = { kind: 'remote_mobile', principalId: 'member-attacker' };

    await assert.rejects(
      () =>
        invoke('runs.updateQueued', {
          runId: ownerQueued.runId,
          text: 'MALICIOUS_OVERWRITE',
          origin: memberOrigin,
        }),
      (err: { code?: string; details?: { reason?: string } }) =>
        err.code === 'ACL_FORBIDDEN' && err.details?.reason === 'CROSS_PRINCIPAL_QUEUED_RUN',
    );
    await assert.rejects(
      () =>
        invoke('runs.lockQueuedEdit', {
          runId: ownerQueued.runId,
          locked: true,
          origin: memberOrigin,
        }),
      (err: { code?: string; details?: { reason?: string } }) =>
        err.code === 'ACL_FORBIDDEN' && err.details?.reason === 'CROSS_PRINCIPAL_QUEUED_RUN',
    );
    await assert.rejects(
      () =>
        invoke('runs.promoteQueuedToSteer', {
          runId: ownerQueued.runId,
          origin: memberOrigin,
        }),
      (err: { code?: string; details?: { reason?: string } }) =>
        err.code === 'ACL_FORBIDDEN' && err.details?.reason === 'CROSS_PRINCIPAL_QUEUED_RUN',
    );

    const memberQueued1 = await invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: sess.id,
      requestId: 'queued-member-1',
      text: 'MEMBER_QUEUED_1',
      origin: memberOrigin,
    });
    const memberQueued2 = await invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: sess.id,
      requestId: 'queued-member-2',
      text: 'MEMBER_QUEUED_2',
      origin: memberOrigin,
    });

    // Non-owner cannot include another principal's queued runId in runs.reorderQueued.
    await assert.rejects(
      () =>
        invoke('runs.reorderQueued', {
          botId: bot.id,
          sessionId: sess.id,
          runIds: [ownerQueued.runId, memberQueued1.runId],
          origin: memberOrigin,
        }),
      (err: { code?: string; details?: { reason?: string } }) =>
        err.code === 'ACL_FORBIDDEN' && err.details?.reason === 'CROSS_PRINCIPAL_QUEUED_RUN',
    );

    // Non-owner cannot reorder their own queued runs in a way that jumps ahead of an earlier owner queued run.
    await assert.rejects(
      () =>
        invoke('runs.reorderQueued', {
          botId: bot.id,
          sessionId: sess.id,
          runIds: [memberQueued2.runId, memberQueued1.runId],
          origin: memberOrigin,
        }),
      (err: { code?: string; details?: { reason?: string } }) =>
        err.code === 'ACL_FORBIDDEN' && err.details?.reason === 'CROSS_PRINCIPAL_QUEUED_RUN',
    );

    // Owner prompt, editLockedAt, and queue position remain untouched.
    const unchanged = store.get<Run>('runs', ownerQueued.runId);
    assert.equal(unchanged?.request.input?.text, 'ORIGINAL_OWNER_PROMPT');
    assert.equal(unchanged?.editLockedAt, undefined);

    // Owner can reorder across principals (moving member runs ahead of owner's queued run).
    const ownerReordered = await invoke<{ runIds: string[] }>('runs.reorderQueued', {
      botId: bot.id,
      sessionId: sess.id,
      runIds: [memberQueued1.runId, memberQueued2.runId, ownerQueued.runId],
    });
    assert.deepEqual(ownerReordered.runIds, [memberQueued1.runId, memberQueued2.runId, ownerQueued.runId]);

    // Once member's queued runs are ahead of owner's run, member can reorder their own prefix without displacing owner.
    const memberSafeReorder = await invoke<{ runIds: string[] }>('runs.reorderQueued', {
      botId: bot.id,
      sessionId: sess.id,
      runIds: [memberQueued2.runId, memberQueued1.runId],
      origin: memberOrigin,
    });
    assert.deepEqual(memberSafeReorder.runIds, [memberQueued2.runId, memberQueued1.runId, ownerQueued.runId]);

    // Owner can still update and lock their own queued run.
    const ownerUpdated = await invoke<Run>('runs.updateQueued', {
      runId: ownerQueued.runId,
      text: 'OWNER_REVISED_PROMPT',
    });
    assert.equal(ownerUpdated.request.input?.text, 'OWNER_REVISED_PROMPT');

    releaseActive();
    await Promise.all([
      runtime.runs.wait(activeRun.runId),
      runtime.runs.wait(ownerQueued.runId),
      runtime.runs.wait(memberQueued1.runId),
      runtime.runs.wait(memberQueued2.runId),
    ]);
  } finally {
    await cleanup();
  }
});

test('editLockedAt schedules automatic TTL wakeup timer in pump() and recover() clears orphaned edit locks', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let fakeNow = 1_700_000_000_000;
  let markFirstStarted!: () => void;
  const firstStarted = new Promise<void>((resolve) => {
    markFirstStarted = resolve;
  });
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const executed: string[] = [];

  const { store, runtime, invoke, cleanup } = setupRuntimeHarness({
    now: () => fakeNow,
    async execute(execution) {
      const text = String(execution.run.request.input?.text ?? '');
      executed.push(text);
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      if (text === 'TURN_1') {
        markFirstStarted();
        await firstGate;
      }
      execution.phase(attemptId, 'terminal');
      return { text: `DONE:${text}` };
    },
  });

  try {
    const bot = await invoke<{ id: string }>('bots.save', { name: 'LockWakeBot', role: 'Helper' });
    const first = await invoke<{ sessionId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'lock-wake-1',
      text: 'TURN_1',
    });
    await firstStarted;

    const second = await invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: first.sessionId,
      requestId: 'lock-wake-2',
      text: 'TURN_2_LOCKED',
    });

    // Lock queued run and settle first turn; pump() must hold TURN_2_LOCKED and arm the wake timer.
    await invoke('runs.lockQueuedEdit', { runId: second.runId, locked: true });
    releaseFirst();
    await runtime.runs.wait(first.runId);
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(executed, ['TURN_1'], 'locked queued run must not start before TTL expires');

    // Advance fake clock + timer by 60s with NO external events: editLockWakeTimer must wake pump().
    fakeNow += 60_000;
    t.mock.timers.tick(60_000);
    const doneSecond = await runtime.runs.wait(second.runId);
    assert.equal(doneSecond.status, 'succeeded');
    assert.deepEqual(executed, ['TURN_1', 'TURN_2_LOCKED']);

    // Verify recover() atomically clears orphaned editLockedAt on queued runs after restart.
    runtime.pause();
    const third = await invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: first.sessionId,
      requestId: 'lock-orphan-3',
      text: 'TURN_3_ORPHAN_LOCK',
    });
    const orphanQueued = store.get<Run>('runs', third.runId)!;
    store.put<Run>('runs', { ...orphanQueued, editLockedAt: fakeNow });

    runtime.recover();
    assert.equal(store.get<Run>('runs', third.runId)?.editLockedAt, undefined);

    runtime.resume();
    const doneThird = await runtime.runs.wait(third.runId);
    assert.equal(doneThird.status, 'succeeded');
    assert.deepEqual(executed, ['TURN_1', 'TURN_2_LOCKED', 'TURN_3_ORPHAN_LOCK']);
  } finally {
    await cleanup();
  }
});

test('Active parkReasons ref-counts concurrent waits and asks, and unpark() takes priority over lower-priority queued runs', async () => {
  const executedOrder: string[] = [];
  let releaseChild1!: () => void;
  const child1Gate = new Promise<void>((resolve) => {
    releaseChild1 = resolve;
  });
  let releaseChild2!: () => void;
  const child2Gate = new Promise<void>((resolve) => {
    releaseChild2 = resolve;
  });
  let markBg1Started!: () => void;
  const bg1Started = new Promise<void>((resolve) => {
    markBg1Started = resolve;
  });
  let releaseBg1!: () => void;
  const bg1Gate = new Promise<void>((resolve) => {
    releaseBg1 = resolve;
  });
  let parentUnparkedBeforeBg2 = false;
  let childSess1Id = '';
  let childSess2Id = '';

  const { runtime, invoke, cleanup } = setupRuntimeHarness({
    parallelism: 1,
    async execute(execution) {
      const text = String(execution.run.request.input?.text ?? '');
      executedOrder.push(text);
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      if (text === 'PARENT') {
        const child1 = runtime.runs.start({
          requestId: 'child-1',
          trigger: 'bot_message',
          parentRunId: execution.run.id,
          executor: execution.run.request.executor,
          target: { sessionId: childSess1Id },
          input: { text: 'CHILD_1' },
        });
        const child2 = runtime.runs.start({
          requestId: 'child-2',
          trigger: 'bot_message',
          parentRunId: execution.run.id,
          executor: execution.run.request.executor,
          target: { sessionId: childSess2Id },
          input: { text: 'CHILD_2' },
        });
        await Promise.all([
          runtime.runs.wait(child1.id, execution.signal),
          runtime.runs.wait(child2.id, execution.signal),
          execution.ask('approval', { toolName: 'check', prompt: 'Approve parent' }),
        ]);
        // Record whether parent reclaimed the slot before BG_2 started.
        parentUnparkedBeforeBg2 = !executedOrder.includes('BG_2');
        execution.phase(attemptId, 'terminal');
        return { text: 'PARENT_OK' };
      }
      if (text === 'CHILD_1') {
        await child1Gate;
        execution.phase(attemptId, 'terminal');
        return { text: 'C1_OK' };
      }
      if (text === 'CHILD_2') {
        await child2Gate;
        execution.phase(attemptId, 'terminal');
        return { text: 'C2_OK' };
      }
      if (text === 'BG_1') {
        markBg1Started();
        await bg1Gate;
        execution.phase(attemptId, 'terminal');
        return { text: 'BG1_OK' };
      }
      execution.phase(attemptId, 'terminal');
      return { text: `DONE:${text}` };
    },
  });

  try {
    const bot = await invoke<{ id: string }>('bots.save', { name: 'ParkBot', role: 'Helper' });
    childSess1Id = (await invoke<{ id: string }>('conversations.create', { botId: bot.id })).id;
    childSess2Id = (await invoke<{ id: string }>('conversations.create', { botId: bot.id })).id;
    const bgSess1 = await invoke<{ id: string }>('conversations.create', { botId: bot.id });
    const bgSess2 = await invoke<{ id: string }>('conversations.create', { botId: bot.id });

    const parent = await invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'parent-run',
      text: 'PARENT',
    });

    // Wait for attention card to be created while parent parks on child1 + child2 + ask.
    let att: { id: string; version: number; runId: string; status: string } | undefined;
    for (let i = 0; i < 100; i += 1) {
      const list = runtime.handlers['attention.list']({}) as Array<{
        id: string;
        version: number;
        runId: string;
        status: string;
      }>;
      att = list.find((a) => a.runId === parent.runId && a.status === 'pending');
      if (att) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(att, 'parent approval card should be created');

    // Finish child1 first: parent must remain parked because child2 and approval are still pending.
    releaseChild1();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(runtime.runs.get(parent.runId)?.status, 'waiting_approval');

    // Finish child2 so only approval remains parked; then enqueue two background runs (priority 2).
    releaseChild2();
    const bg1 = await invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: bgSess1.id,
      requestId: 'bg-1',
      text: 'BG_1',
      origin: { kind: 'webhook' },
    });
    await bg1Started;

    const bg2 = await invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: bgSess2.id,
      requestId: 'bg-2',
      text: 'BG_2',
      origin: { kind: 'webhook' },
    });

    // Approve parent while BG_1 holds the sole concurrency slot -> parent enters unpark() with awaitingUnpark=true.
    await invoke('attention.respond', {
      attentionId: att.id,
      expectedVersion: att.version,
      requestId: 'approve-park-parent',
      decision: 'allow',
    });
    await new Promise((r) => setTimeout(r, 20));

    // Release BG_1: parent (priority 0 awaitingUnpark) must reclaim the slot ahead of queued BG_2 (priority 2).
    releaseBg1();
    const [doneParent, doneBg1, doneBg2] = await Promise.all([
      runtime.runs.wait(parent.runId),
      runtime.runs.wait(bg1.runId),
      runtime.runs.wait(bg2.runId),
    ]);
    assert.equal(doneParent.status, 'succeeded');
    assert.equal(doneBg1.status, 'succeeded');
    assert.equal(doneBg2.status, 'succeeded');
    assert.equal(
      parentUnparkedBeforeBg2,
      true,
      'unparking interactive run must reclaim slot before lower-priority queued background run',
    );
  } finally {
    await cleanup();
  }
});

test('steerActive and promoteQueuedToSteer render mention display text for models and register promotingRuns before store commit', async () => {
  let markActiveStarted!: () => void;
  const activeStarted = new Promise<void>((resolve) => {
    markActiveStarted = resolve;
  });
  let releaseActive!: () => void;
  const activeGate = new Promise<void>((resolve) => {
    releaseActive = resolve;
  });
  const steeredContents: string[] = [];
  let targetQueuedId = '';
  let cancelRejectedDuringOnChange = false;

  const { runtime, invoke, cleanup } = setupRuntimeHarness({
    onChange() {
      if (targetQueuedId && !cancelRejectedDuringOnChange) {
        try {
          runtime.runs.cancel(targetQueuedId);
        } catch (err) {
          if ((err as { code?: string })?.code === 'QUEUED_RUN_EDIT_LOCKED') {
            cancelRejectedDuringOnChange = true;
          }
        }
      }
    },
    async execute(execution) {
      const text = String(execution.run.request.input?.text ?? '');
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      if (text === 'BASE_ACTIVE') {
        markActiveStarted();
        await activeGate;
      }
      return { text: `OK:${text}` };
    },
    async steer(_runId, message) {
      steeredContents.push(message.content);
      return 'steered';
    },
    steerCapability: () => 'native',
  });

  try {
    const bot = await invoke<{ id: string }>('bots.save', { name: 'MentionSteerBot', role: 'Helper' });
    const active = await invoke<{ sessionId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'ms-active',
      text: 'BASE_ACTIVE',
    });
    await activeStarted;

    // 1. steerActive converts @[notes.md](file:src/notes.md) to @notes.md for models.steer.
    const directSteer = await invoke<SteerDeliveryResult>('runs.steerActive', {
      botId: bot.id,
      sessionId: active.sessionId,
      text: 'Check @[notes.md](file:src/notes.md) right away',
    });
    assert.equal(directSteer.delivery, 'steered');
    assert.equal(steeredContents[0], 'Check @notes.md right away');

    // 2. promoteQueuedToSteer converts wire mentions AND holds promotingRuns before synchronous onChange fires.
    const queued = await invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: active.sessionId,
      requestId: 'ms-queued',
      text: 'Also inspect @[src/app](dir:src/app)',
    });
    targetQueuedId = queued.runId;
    const promoted = await invoke<SteerDeliveryResult>('runs.promoteQueuedToSteer', { runId: queued.runId });
    assert.equal(promoted.delivery, 'steered');
    assert.equal(steeredContents[1], 'Also inspect @src/app');
    assert.equal(
      cancelRejectedDuringOnChange,
      true,
      'promotingRuns guard must already be active when store.transaction fires synchronous onChange',
    );

    releaseActive();
    await runtime.runs.wait(active.runId);
  } finally {
    await cleanup();
  }
});

test('work-branch resume waits for slot and unpause under parallelism=1 without oversubscription or false EXECUTION_CANCELLED', async () => {
  let markRun2Started!: () => void;
  const run2Started = new Promise<void>((resolve) => {
    markRun2Started = resolve;
  });
  let releaseRun2!: () => void;
  const run2Gate = new Promise<void>((resolve) => {
    releaseRun2 = resolve;
  });
  let markBranchBResumed!: () => void;
  const branchBResumedSignal = new Promise<void>((resolve) => {
    markBranchBResumed = resolve;
  });

  let run2Finished = false;
  let runtimePaused = false;
  let branchBResumed = false;
  let branchBSawRun2Finished = false;
  let branchBSawUnpaused = false;

  const { runtime, invoke, cleanup } = setupRuntimeHarness({
    parallelism: 1,
    async execute(execution) {
      const text = String(execution.run.request.input?.text ?? '');
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');

      if (text === 'RUN_2_SLOT_HOLDER') {
        markRun2Started();
        await run2Gate;
        execution.phase(attemptId, 'terminal');
        run2Finished = true;
        return { text: 'RUN_2_OK' };
      }

      if (text === 'PARENT_BRANCHES') {
        assert.ok(execution.trackWorkBranch, 'trackWorkBranch must be provided on execution');
        await Promise.all([
          execution.trackWorkBranch(async () => {
            await execution.ask('approval', { toolName: 'gateA', prompt: 'Approve branch A' });
          }),
          execution.trackWorkBranch(async () => {
            await execution.ask('approval', { toolName: 'gateB', prompt: 'Approve branch B' });
            branchBResumed = true;
            branchBSawRun2Finished = run2Finished;
            branchBSawUnpaused = !runtimePaused;
            markBranchBResumed();
            // Must not throw EXECUTION_CANCELLED from paused check once resume completes.
            const branchAttempt = execution.attempt({ modelId: 'fake-branch-b' });
            execution.phase(branchAttempt, 'send_intent');
            execution.phase(branchAttempt, 'accepted');
            execution.phase(branchAttempt, 'terminal');
          }),
        ]);
        execution.phase(attemptId, 'terminal');
        return { text: 'BOTH_BRANCHES_OK' };
      }

      execution.phase(attemptId, 'terminal');
      return { text: `OK:${text}` };
    },
  });

  try {
    const bot = await invoke<{ id: string }>('bots.save', { name: 'BranchResumeBot', role: 'Helper' });
    const sess1 = await invoke<{ id: string }>('conversations.create', { botId: bot.id });
    const sess2 = await invoke<{ id: string }>('conversations.create', { botId: bot.id });

    const parent = await invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: sess1.id,
      requestId: 'branch-parent-1',
      text: 'PARENT_BRANCHES',
    });

    // Wait until both parallel branch approvals are pending and parent is effectively parked.
    let gateA: { id: string; version: number; details?: Data } | undefined;
    let gateB: { id: string; version: number; details?: Data } | undefined;
    for (let i = 0; i < 100; i += 1) {
      const list = runtime.handlers['attention.list']({}) as Array<{
        id: string;
        version: number;
        runId: string;
        status: string;
        details?: Data;
      }>;
      const pending = list.filter((a) => a.runId === parent.runId && a.status === 'pending');
      gateA = pending.find((a) => a.details?.toolName === 'gateA');
      gateB = pending.find((a) => a.details?.toolName === 'gateB');
      if (gateA && gateB) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(gateA && gateB, 'both branch approval cards must be pending');

    // Run 2 claims the sole concurrency slot while parent is parked on gateA + gateB.
    const run2 = await invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: sess2.id,
      requestId: 'branch-holder-2',
      text: 'RUN_2_SLOT_HOLDER',
    });
    await run2Started;

    // Approve branch B while gateA is still pending and Run 2 still owns the slot.
    await invoke('attention.respond', {
      attentionId: gateB.id,
      expectedVersion: gateB.version,
      requestId: 'approve-gate-b',
      decision: 'allow',
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(branchBResumed, false, 'branch B must wait while Run 2 holds the sole concurrency slot');

    // Pause the runtime before releasing Run 2: branch B must still wait while paused=true.
    runtimePaused = true;
    runtime.pause();
    releaseRun2();
    const doneRun2 = await runtime.runs.wait(run2.runId);
    assert.equal(doneRun2.status, 'succeeded');

    await new Promise((r) => setTimeout(r, 30));
    assert.equal(branchBResumed, false, 'branch B must remain blocked while runtime is paused');

    // Resume runtime: branch B acquires the slot cleanly without oversubscription or EXECUTION_CANCELLED.
    runtimePaused = false;
    runtime.resume();
    await branchBResumedSignal;
    assert.equal(branchBSawRun2Finished, true, 'branch B must resume only after Run 2 released the slot');
    assert.equal(branchBSawUnpaused, true, 'branch B must resume only after runtime.resume()');

    // Approve gate A and verify parent settles cleanly.
    await invoke('attention.respond', {
      attentionId: gateA.id,
      expectedVersion: gateA.version,
      requestId: 'approve-gate-a',
      decision: 'allow',
    });
    const doneParent = await runtime.runs.wait(parent.runId);
    assert.equal(doneParent.status, 'succeeded');
    assert.equal(doneParent.text, 'BOTH_BRANCHES_OK');
  } finally {
    await cleanup();
  }
});

test('run-parking coordinator ignores late restoreBranch after exit and guards parked trackWorkBranch entry', async () => {
  const active = new Map<string, ReturnType<typeof createActiveRunSlot>>();
  let paused = false;
  let wakeCount = 0;
  const coordinator = createRunSlotCoordinator({
    active,
    parallelism: 1,
    now: Date.now,
    isPaused: () => paused,
    isEnding: () => false,
    onWakePump: () => {
      wakeCount += 1;
    },
  });

  // 1. Late restoreBranch after trackWorkBranch has exited must be a no-op and never leak activeWorkBranches.
  const slot1 = createActiveRunSlot('flow:late-restore', 0);
  active.set('r1', slot1);
  let lateRestore!: () => Promise<void>;
  await coordinator.trackWorkBranch(
    'r1',
    slot1,
    async () => {
      lateRestore = coordinator.suspendWorkBranch('r1', slot1);
      assert.equal(slot1.activeWorkBranches, 0);
    },
    () => {},
  );
  assert.equal(slot1.activeWorkBranches, 0);
  slot1.parkReasons.add('ask:still-waiting');
  await lateRestore();
  assert.equal(slot1.activeWorkBranches, 0, 'late restoreBranch after exit must not leak activeWorkBranches');
  assert.equal(isEffectivelyParked(slot1), true);

  // 2. Entering trackWorkBranch while effectively parked waits for slot & does not leak if aborted while awaiting.
  const blocker = createActiveRunSlot('bot:blocker:s1', 0);
  active.set('blocker', blocker);
  const abortedBranchPromise = coordinator.trackWorkBranch(
    'r1',
    slot1,
    async () => 'unreachable',
    () => {},
  );
  await Promise.resolve();
  assert.equal(slot1.awaitingUnpark, true);
  assert.equal(slot1.activeWorkBranches, 0);
  slot1.controller.abort();
  await assert.rejects(
    () => abortedBranchPromise,
    (err: { code?: string }) => err.code === 'EXECUTION_CANCELLED',
  );
  assert.equal(slot1.activeWorkBranches, 0, 'aborted parked trackWorkBranch must not leak activeWorkBranches');
  assert.equal(slot1.awaitingUnpark, false);
  active.delete('r1');

  // 3. Entering trackWorkBranch while effectively parked waits until both slot is free and runtime is unpaused.
  const slot2 = createActiveRunSlot('flow:parked-entry', 0);
  slot2.parkReasons.add('ask:1');
  active.set('r2', slot2);
  paused = true;
  let entered = false;
  const parkedEntryPromise = coordinator.trackWorkBranch(
    'r2',
    slot2,
    async () => {
      entered = true;
      return slot2.activeWorkBranches;
    },
    () => {},
  );
  await Promise.resolve();
  assert.equal(entered, false);
  assert.equal(slot2.awaitingUnpark, true);
  assert.equal(slot2.activeWorkBranches, 0);

  active.delete('blocker');
  coordinator.notifyChanged();
  await Promise.resolve();
  assert.equal(entered, false, 'parked trackWorkBranch must remain blocked while paused=true');

  paused = false;
  coordinator.notifyChanged();
  const activeCountInside = await parkedEntryPromise;
  assert.equal(entered, true);
  assert.equal(activeCountInside, 1);
  assert.equal(slot2.activeWorkBranches, 0);
  assert.equal(slot2.awaitingUnpark, false);
  assert.ok(wakeCount > 0);
});

test('runs.steerActive and runs.promoteQueuedToSteer attach <referenced-context> for workspace @file/@dir mentions while preserving raw message text', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'tidehand-steer-ctx-ws-'));
  mkdirSync(join(wsDir, 'src', 'app'), { recursive: true });
  writeFileSync(join(wsDir, 'src', 'notes.md'), 'Release checklist: verify slot parking\n', 'utf8');
  writeFileSync(join(wsDir, 'src', 'app', 'index.ts'), 'export const ready = true;\n', 'utf8');

  let markActiveStarted!: () => void;
  const activeStarted = new Promise<void>((resolve) => {
    markActiveStarted = resolve;
  });
  let releaseActive!: () => void;
  const activeGate = new Promise<void>((resolve) => {
    releaseActive = resolve;
  });
  const steeredContents: string[] = [];

  const { store, runtime, invoke, cleanup } = setupRuntimeHarness({
    async execute(execution) {
      const text = String(execution.run.request.input?.text ?? '');
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      if (text === 'BASE_CTX_ACTIVE') {
        markActiveStarted();
        await activeGate;
      }
      execution.phase(attemptId, 'terminal');
      return { text: `OK:${text}` };
    },
    async steer(_runId, message) {
      steeredContents.push(message.content);
      return 'steered';
    },
    steerCapability: () => 'native',
  });

  try {
    const bot = await invoke<{ id: string }>('bots.save', {
      name: 'SteerContextBot',
      role: 'Helper',
      workspacePath: wsDir,
    });
    const active = await invoke<{ sessionId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'sctx-active',
      text: 'BASE_CTX_ACTIVE',
    });
    await activeStarted;

    // 1. Direct steer with @file mention attaches <referenced-context> to model steer text,
    //    while stored user message and run.steeredInputs preserve the raw user text.
    const rawFileSteer = 'Check @[notes.md](file:src/notes.md) right away';
    const directRes = await invoke<SteerDeliveryResult>('runs.steerActive', {
      botId: bot.id,
      sessionId: active.sessionId,
      text: rawFileSteer,
    });
    assert.equal(directRes.delivery, 'steered');
    assert.ok(steeredContents[0]?.includes('<referenced-context>'));
    assert.ok(steeredContents[0]?.includes('<mentioned-file path="src/notes.md"'));
    assert.ok(steeredContents[0]?.includes('Release checklist: verify slot parking'));
    assert.ok(steeredContents[0]?.endsWith('\n\nCheck @notes.md right away'));

    const storedDirectMsg = directRes.messageId
      ? store.get<Item & { text?: string }>('messages', directRes.messageId)
      : undefined;
    assert.equal(storedDirectMsg?.text, rawFileSteer);
    assert.equal(runtime.runs.get(active.runId)?.steeredInputs?.[0]?.text, rawFileSteer);

    // 2. Promoted queued run with @dir mention also attaches <referenced-context> to models.steer,
    //    while keeping persisted message and steeredInputs unchanged.
    const rawDirSteer = 'Also inspect @[app/](dir:src/app)';
    const queued = await invoke<{ runId: string; messageId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: active.sessionId,
      requestId: 'sctx-queued',
      text: rawDirSteer,
    });
    const promotedRes = await invoke<SteerDeliveryResult>('runs.promoteQueuedToSteer', { runId: queued.runId });
    assert.equal(promotedRes.delivery, 'steered');
    assert.ok(steeredContents[1]?.includes('<referenced-context>'));
    assert.ok(steeredContents[1]?.includes('<mentioned-dir path="src/app"'));
    assert.ok(steeredContents[1]?.includes('index.ts'));
    assert.ok(steeredContents[1]?.endsWith('\n\nAlso inspect @app/'));

    const storedQueuedMsg = store.get<Item & { text?: string }>('messages', queued.messageId);
    assert.equal(storedQueuedMsg?.text, rawDirSteer);
    assert.equal(runtime.runs.get(active.runId)?.steeredInputs?.[1]?.text, rawDirSteer);

    // Promoted queued placeholder run must settle cleanly with `steeredIntoRunId` and `error: undefined`
    // (never polluting `run.error` with `'STEERED_INTO_ACTIVE'`).
    const promotedPlaceholder = runtime.runs.get(queued.runId);
    assert.equal(promotedPlaceholder?.status, 'cancelled');
    assert.equal(promotedPlaceholder?.error, undefined);
    assert.equal(promotedPlaceholder?.steeredIntoRunId, active.runId);

    releaseActive();
    await runtime.runs.wait(active.runId);
  } finally {
    await cleanup();
    rmSync(wsDir, { recursive: true, force: true });
  }
});
