import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { formatMentionToken } from '@tidehand/composer-kit';
import { HostError, type Data, type Models, type Run, type SteerDeliveryResult } from '../../shared/host';
import { createDomains } from './index';
import type { Message } from './bots/types';
import { createRemoteAclStore, resolveOriginPrincipalId } from '../remote/acl';
import { createAttention, type AttentionRecord } from '../runtime/attention';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';

function createHarness(options: {
  execute: Models['execute'];
  steer?: Models['steer'];
  steerCapability?: Models['steerCapability'];
}) {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-ask-user-direct-'));
  const store = openWorkspace(root);
  const aclStore = createRemoteAclStore(store);
  const runtime = createRuntime(store);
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

  const waitAttention = async (
    predicate: (record: AttentionRecord) => boolean,
    timeoutMs = 5_000,
  ): Promise<AttentionRecord> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const list = runtime.handlers['attention.list']!({}) as AttentionRecord[];
      const match = list.find((item) => item.status === 'pending' && predicate(item));
      if (match) return match;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('Timed out waiting for pending attention record');
  };

  const cleanup = async () => {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  };

  return { root, store, aclStore, runtime, domains, invoke, waitAttention, cleanup };
}

test('Owner 1:1 ask_user pending: conversations.send resolves card, persists message, delivers reply with mentions, and creates no queued run', async () => {
  let askResult: Data | undefined;
  let turnCount = 0;

  const h = createHarness({
    async execute(execution) {
      turnCount += 1;
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      if (turnCount === 1) {
        askResult = (await execution.callTool(attemptId, 'call-ask-1', 'tool_call', {
          name: 'ask_user',
          arguments: {
            title: 'Target file',
            questions: [
              {
                id: 'target',
                question: 'Which file should I update?',
                type: 'text',
              },
            ],
          },
        })) as Data;
        execution.phase(attemptId, 'terminal');
        return { text: `Updated based on: ${String(askResult?.replyText ?? '')}` };
      }
      execution.phase(attemptId, 'terminal');
      return { text: `Second turn saw ${execution.prepared.messages.length} messages` };
    },
  });

  try {
    const bot = await h.invoke<{ id: string }>('bots.save', {
      name: 'DirectReplyBot',
      role: 'Asks clarifying questions.',
      permissionPolicy: 'workspace_auto',
    });

    const first = await h.invoke<{ sessionId: string; messageId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'req-turn-1',
      text: 'Update the report',
    });

    const pendingCard = await h.waitAttention((a) => a.runId === first.runId);
    assert.equal(pendingCard.kind, 'input');
    assert.equal(pendingCard.details.type, 'ask_user');
    assert.equal(h.runtime.runs.get(first.runId)?.status, 'waiting_input');

    // User types directly in chat (including an inline @file mention wire token).
    const directWireText = `Please update ${formatMentionToken('file', 'docs/report.md', 'report.md')} directly`;
    const reply = await h.invoke<{
      sessionId: string;
      messageId: string;
      runId: string;
      resolvedAttentionId?: string;
    }>('conversations.send', {
      botId: bot.id,
      sessionId: first.sessionId,
      requestId: 'req-direct-reply-1',
      text: directWireText,
    });

    assert.equal(reply.sessionId, first.sessionId);
    assert.equal(reply.runId, first.runId);
    assert.equal(reply.resolvedAttentionId, pendingCard.id);

    // Idempotent retry with same requestId returns identical result without duplicating message or failing.
    const replay = await h.invoke<{
      sessionId: string;
      messageId: string;
      runId: string;
      resolvedAttentionId?: string;
    }>('conversations.send', {
      botId: bot.id,
      sessionId: first.sessionId,
      requestId: 'req-direct-reply-1',
      text: directWireText,
    });
    assert.deepEqual(replay, reply);

    // Reusing the same requestId with different text must still throw REQUEST_CONFLICT.
    await assert.rejects(
      () =>
        h.invoke('conversations.send', {
          botId: bot.id,
          sessionId: first.sessionId,
          requestId: 'req-direct-reply-1',
          text: 'Different answer text',
        }),
      (err: unknown) => err instanceof HostError && err.code === 'REQUEST_CONFLICT',
    );

    const finished = await h.runtime.runs.wait(first.runId);
    assert.equal(finished.status, 'succeeded');
    assert.equal(turnCount, 1, 'must not spawn a second queued turn');

    // Verify attention record transitioned to approved with direct-reply metadata.
    const settledCard = h.runtime.getAttention(pendingCard.id);
    assert.equal(settledCard?.status, 'approved');
    assert.equal(settledCard?.details.resolvedViaChatMessage, true);
    assert.equal(settledCard?.details.resolvedByMessageId, reply.messageId);

    // Verify structured ask_user tool output.
    assert.equal(askResult?.status, 'answered');
    assert.equal(askResult?.answered, true);
    assert.equal(askResult?.answeredViaChatMessage, true);
    assert.equal(askResult?.replyText, 'Please update @report.md directly');
    assert.equal(askResult?.rawReplyText, directWireText);
    assert.equal(askResult?.messageId, reply.messageId);
    assert.deepEqual(askResult?.answers, { target: 'Please update @report.md directly' });
    assert.ok(
      typeof askResult?.note === 'string' && askResult.note.includes('without reopening the same ask_user card'),
    );

    // Verify transcript contains original user message, direct reply message (once!), and assistant reply.
    const sessionRuns = h.store.list<Run>('runs').filter((r) => r.request.target.sessionId === first.sessionId);
    assert.equal(sessionRuns.length, 1, 'no extra queued run should be created');
    const msgs = h.store
      .list<Message>('messages')
      .filter((m) => m.sessionId === first.sessionId)
      .sort((a, b) => a.seq - b.seq);
    assert.equal(msgs.length, 3);
    assert.equal(msgs[0]?.role, 'user');
    assert.equal(msgs[0]?.text, 'Update the report');
    assert.equal(msgs[1]?.role, 'user');
    assert.equal(msgs[1]?.id, reply.messageId);
    assert.equal(msgs[1]?.text, directWireText);
    assert.equal(msgs[1]?.runId, first.runId);
    assert.equal(msgs[2]?.role, 'assistant');
    assert.ok(msgs[2]?.text.includes('@report.md'));
  } finally {
    await h.cleanup();
  }
});

test('runs.steerActive resolves pending ask_user cleanly without calling models.steer, supports idempotent replay, and promoteQueuedToSteer never closes ask_user', async () => {
  const steeredRunIds: string[] = [];
  let askResult: Data | undefined;

  const h = createHarness({
    async execute(execution) {
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      if (execution.run.request.input?.text === 'ASK_TURN') {
        askResult = (await execution.callTool(attemptId, 'call-ask-steer', 'tool_call', {
          name: 'ask_user',
          arguments: {
            questions: [{ id: 'env', question: 'Staging or prod?', type: 'text' }],
          },
        })) as Data;
      }
      execution.phase(attemptId, 'terminal');
      return { text: `OK:${String(askResult?.replyText ?? execution.run.request.input?.text ?? '')}` };
    },
    async steer(runId) {
      steeredRunIds.push(runId);
      return 'steered';
    },
    steerCapability: () => 'native',
  });

  try {
    const bot = await h.invoke<{ id: string }>('bots.save', {
      name: 'SteerAskBot',
      role: 'Helper.',
      permissionPolicy: 'workspace_auto',
    });

    const first = await h.invoke<{ sessionId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'req-steer-ask-1',
      text: 'ASK_TURN',
    });
    const pendingCard = await h.waitAttention((a) => a.runId === first.runId);

    // Queue a separate run using modelOverride so it falls back to queueing behind waiting_input.
    const queuedWithOverride = await h.invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: first.sessionId,
      requestId: 'req-queued-override',
      text: 'QUEUED_LATER',
      modelOverride: { kind: 'direct', connectionId: 'conn-1', modelId: 'alt-model' },
    });
    assert.notEqual(queuedWithOverride.runId, first.runId);
    assert.equal(h.runtime.runs.get(queuedWithOverride.runId)?.status, 'queued');
    assert.equal(h.runtime.getAttention(pendingCard.id)?.status, 'pending');

    // Manual queue promotion (`runs.promoteQueuedToSteer`) MUST NOT close the waiting ask_user card!
    const promoteRes = await h.invoke<SteerDeliveryResult>('runs.promoteQueuedToSteer', {
      runId: queuedWithOverride.runId,
    });
    assert.equal(promoteRes.delivery, 'queued');
    if (promoteRes.delivery === 'queued') {
      assert.equal(promoteRes.reason, 'INPUT_BOUNDARY_BUSY');
    }
    assert.equal(
      h.runtime.getAttention(pendingCard.id)?.status,
      'pending',
      'promoteQueuedToSteer must leave card pending',
    );

    // Direct steerActive MUST resolve the ask_user card without invoking models.steer.
    const steerReply = await h.invoke<SteerDeliveryResult>('runs.steerActive', {
      botId: bot.id,
      sessionId: first.sessionId,
      requestId: 'steer-req-answer-1',
      text: 'Use staging',
    });
    assert.equal(steerReply.delivery, 'answered_input');
    if (steerReply.delivery === 'answered_input') {
      assert.equal(steerReply.runId, first.runId);
      assert.equal(steerReply.resolvedAttentionId, pendingCard.id);
      assert.ok(steerReply.messageId);
    }
    assert.deepEqual(steeredRunIds, [], 'must not invoke models.steer when answering ask_user');

    // Idempotent retry of runs.steerActive after card closed replays answered_input without steering.
    const steerReplay = await h.invoke<SteerDeliveryResult>('runs.steerActive', {
      botId: bot.id,
      sessionId: first.sessionId,
      requestId: 'steer-req-answer-1',
      text: 'Use staging',
    });
    assert.deepEqual(steerReplay, steerReply);
    assert.deepEqual(steeredRunIds, []);

    const doneFirst = await h.runtime.runs.wait(first.runId);
    assert.equal(doneFirst.status, 'succeeded');
    assert.equal(askResult?.replyText, 'Use staging');
    await h.runtime.runs.wait(queuedWithOverride.runId);
  } finally {
    await h.cleanup();
  }
});

test('Security and privacy cards (approval, secret_handoff, device_location, mcp_setup, generic input) are NEVER closed by chat messages', async () => {
  type CardCase = { label: string; kind: 'approval' | 'input'; details: Data };
  const cases: CardCase[] = [
    {
      label: 'approval',
      kind: 'approval',
      details: { type: 'tool_approval', toolName: 'run_shell', riskLevel: 'medium' },
    },
    {
      label: 'secret_handoff',
      kind: 'input',
      details: { type: 'secret_handoff', secretHandoff: true, requesterOnly: true, vaultName: 'OPENAI_API_KEY' },
    },
    {
      label: 'device_location',
      kind: 'input',
      details: { type: 'device_location', ephemeralPrivacy: true, requesterOnly: true },
    },
    {
      label: 'mcp_setup',
      kind: 'input',
      details: { type: 'mcp_setup', requesterOnly: true, mcpName: 'Docs', url: 'https://example.com/mcp' },
    },
    {
      label: 'generic_native_input',
      kind: 'input',
      details: { question: 'Untyped native input prompt' },
    },
  ];

  for (const scenario of cases) {
    let askSettledByCard = false;
    const h = createHarness({
      async execute(execution) {
        const attemptId = execution.attempt({ modelId: 'fake' });
        execution.phase(attemptId, 'send_intent');
        execution.phase(attemptId, 'accepted');
        if (execution.run.request.input?.text === `START_${scenario.label}`) {
          const res = await execution.ask(scenario.kind, scenario.details);
          askSettledByCard = res.decision === 'allow' && res.answeredViaChatMessage !== true;
        }
        execution.phase(attemptId, 'terminal');
        return { text: `DONE_${scenario.label}` };
      },
      steerCapability: () => 'native',
    });

    try {
      const bot = await h.invoke<{ id: string }>('bots.save', {
        name: `SecBot-${scenario.label}`,
        role: 'Security test.',
      });

      const started = await h.invoke<{ sessionId: string; runId: string }>('conversations.send', {
        botId: bot.id,
        requestId: `start-${scenario.label}`,
        text: `START_${scenario.label}`,
      });
      const pending = await h.waitAttention((a) => a.runId === started.runId);

      // 1. conversations.send MUST NOT resolve this security/privacy card; it must queue a separate run.
      const sendAttempt = await h.invoke<{ runId: string; resolvedAttentionId?: string }>('conversations.send', {
        botId: bot.id,
        sessionId: started.sessionId,
        requestId: `chat-send-${scenario.label}`,
        text: 'yes allow proceed',
      });
      assert.equal(
        sendAttempt.resolvedAttentionId,
        undefined,
        `${scenario.label}: conversations.send must not resolve`,
      );
      assert.notEqual(sendAttempt.runId, started.runId, `${scenario.label}: must queue a separate run`);
      assert.equal(h.runtime.getAttention(pending.id)?.status, 'pending', `${scenario.label}: card must stay pending`);

      // 2. runs.steerActive MUST NOT resolve this security/privacy card either.
      const steerAttempt = await h.invoke<SteerDeliveryResult>('runs.steerActive', {
        botId: bot.id,
        sessionId: started.sessionId,
        requestId: `chat-steer-${scenario.label}`,
        text: 'approve via steer',
      });
      assert.equal(steerAttempt.delivery, 'queued', `${scenario.label}: steerActive must fall back to queued`);
      assert.equal(
        h.runtime.getAttention(pending.id)?.status,
        'pending',
        `${scenario.label}: card must still stay pending`,
      );

      // Explicitly settle via attention.respond so the run finishes cleanly.
      await h.invoke('attention.respond', {
        attentionId: pending.id,
        expectedVersion: pending.version,
        requestId: `explicit-respond-${scenario.label}`,
        decision: 'allow',
        ...(scenario.kind === 'input' ? { answer: 'explicit-card-value' } : {}),
      });
      const done = await h.runtime.runs.wait(started.runId);
      assert.equal(done.status, 'succeeded');
      assert.equal(askSettledByCard, true);
      await Promise.all([h.runtime.runs.wait(sendAttempt.runId), h.runtime.runs.wait(steerAttempt.runId)]);
    } finally {
      await h.cleanup();
    }
  }
});

test('Cross-principal isolation in chat_shared: non-owner cannot answer Owner ask_user and Owner cannot hijack member ask_user', async () => {
  const answersByText = new Map<string, Data>();

  const h = createHarness({
    async execute(execution) {
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      const prompt = String(execution.run.request.input?.text ?? '');
      if (prompt === 'OWNER_ASK' || prompt === 'MEMBER_ASK') {
        const res = (await execution.callTool(attemptId, `call-${prompt}`, 'tool_call', {
          name: 'ask_user',
          arguments: {
            questions: [{ id: 'choice', question: `Clarify for ${prompt}`, type: 'text' }],
          },
        })) as Data;
        answersByText.set(prompt, res);
      }
      execution.phase(attemptId, 'terminal');
      return { text: `DONE:${prompt}` };
    },
    steerCapability: () => 'native',
  });

  try {
    const bot = await h.invoke<{ id: string }>('bots.save', {
      name: 'SharedAskBot',
      role: 'Shared session helper.',
      permissionPolicy: 'workspace_auto',
    });
    const session = await h.invoke<{ id: string }>('conversations.create', {
      botId: bot.id,
      visibility: 'shared',
    });

    // Case A: Owner run pauses on ask_user; member-1 MUST NOT resolve it via send or steerActive.
    const ownerRun = await h.invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: session.id,
      requestId: 'owner-ask-1',
      text: 'OWNER_ASK',
    });
    const ownerCard = await h.waitAttention((a) => a.runId === ownerRun.runId);

    const memberSend = await h.invoke<{ runId: string; resolvedAttentionId?: string }>('conversations.send', {
      botId: bot.id,
      sessionId: session.id,
      requestId: 'member-hijack-send',
      text: 'Member trying to answer owner card',
      origin: { kind: 'remote_mobile', principalId: 'member-1' },
    });
    assert.equal(memberSend.resolvedAttentionId, undefined);
    assert.notEqual(memberSend.runId, ownerRun.runId);
    assert.equal(h.runtime.getAttention(ownerCard.id)?.status, 'pending');

    const memberSteer = await h.invoke<SteerDeliveryResult>('runs.steerActive', {
      botId: bot.id,
      sessionId: session.id,
      requestId: 'member-hijack-steer',
      text: 'Member trying steer hijack',
      origin: { kind: 'remote_mobile', principalId: 'member-1' },
    });
    assert.equal(memberSteer.delivery, 'queued');
    assert.equal(h.runtime.getAttention(ownerCard.id)?.status, 'pending');

    // Owner answers their own card cleanly.
    const ownerReply = await h.invoke<{ runId: string; resolvedAttentionId?: string }>('conversations.send', {
      botId: bot.id,
      sessionId: session.id,
      requestId: 'owner-legit-reply',
      text: 'Owner actual answer',
    });
    assert.equal(ownerReply.runId, ownerRun.runId);
    assert.equal(ownerReply.resolvedAttentionId, ownerCard.id);
    await Promise.all([
      h.runtime.runs.wait(ownerRun.runId),
      h.runtime.runs.wait(memberSend.runId),
      h.runtime.runs.wait(memberSteer.runId),
    ]);
    assert.equal(answersByText.get('OWNER_ASK')?.replyText, 'Owner actual answer');

    // Case B: Member-1 run pauses on ask_user; Owner MUST NOT accidentally hijack member-1's card.
    const memberRun = await h.invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: session.id,
      requestId: 'member-ask-1',
      text: 'MEMBER_ASK',
      origin: { kind: 'remote_mobile', principalId: 'member-1' },
    });
    const memberCard = await h.waitAttention((a) => a.runId === memberRun.runId);

    const ownerHijackAttempt = await h.invoke<{ runId: string; resolvedAttentionId?: string }>('conversations.send', {
      botId: bot.id,
      sessionId: session.id,
      requestId: 'owner-hijack-send',
      text: 'Owner message should not hijack member card',
    });
    assert.equal(ownerHijackAttempt.resolvedAttentionId, undefined);
    assert.notEqual(ownerHijackAttempt.runId, memberRun.runId);
    assert.equal(h.runtime.getAttention(memberCard.id)?.status, 'pending');

    // Member-1 resolves their own card cleanly.
    const memberReply = await h.invoke<{ runId: string; resolvedAttentionId?: string }>('conversations.send', {
      botId: bot.id,
      sessionId: session.id,
      requestId: 'member-legit-reply',
      text: 'Member actual answer',
      origin: { kind: 'remote_mobile', principalId: 'member-1' },
    });
    assert.equal(memberReply.runId, memberRun.runId);
    assert.equal(memberReply.resolvedAttentionId, memberCard.id);
    await Promise.all([h.runtime.runs.wait(memberRun.runId), h.runtime.runs.wait(ownerHijackAttempt.runId)]);
    assert.equal(answersByText.get('MEMBER_ASK')?.replyText, 'Member actual answer');
  } finally {
    await h.cleanup();
  }
});

test('Delegated child run ask_user bubbled into parent BOT session resolves cleanly via conversations.send and runs.steerActive', async () => {
  const childAnswers: Data[] = [];
  const steeredIds: string[] = [];

  const h = createHarness({
    async execute(execution) {
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      const prompt = String(execution.run.request.input?.text ?? '');
      if (prompt === 'PARENT_DELEGATE_SEND' || prompt === 'PARENT_DELEGATE_STEER') {
        const workerBotId = String(execution.run.request.origin?.workerBotId);
        const childSessionId = h.domains.ensureSession(workerBotId, 'call', `parent:${execution.run.id}`);
        const childRun = h.runtime.runs.start({
          requestId: `child:${execution.run.id}`,
          trigger: 'bot_message',
          executor: { kind: 'bot', id: workerBotId },
          target: { sessionId: childSessionId },
          input: { text: 'CHILD_ASK' },
          parentRunId: execution.run.id,
          origin: { caller: { kind: 'bot', id: execution.run.request.executor.id } },
        });
        const settledChild = await h.runtime.runs.wait(childRun.id, execution.signal);
        execution.phase(attemptId, 'terminal');
        return { text: `PARENT_GOT:${settledChild.text}` };
      }
      if (prompt === 'CHILD_ASK') {
        const res = (await execution.callTool(attemptId, 'child-ask', 'tool_call', {
          name: 'ask_user',
          arguments: {
            questions: [{ id: 'branch', question: 'Which branch?', type: 'text' }],
          },
        })) as Data;
        childAnswers.push(res);
        execution.phase(attemptId, 'terminal');
        return { text: `CHILD_USED:${String(res.replyText ?? '')}` };
      }
      execution.phase(attemptId, 'terminal');
      return { text: 'OK' };
    },
    async steer(runId) {
      steeredIds.push(runId);
      return 'steered';
    },
    steerCapability: () => 'native',
  });

  try {
    const parentBot = await h.invoke<{ id: string }>('bots.save', { name: 'ParentBot', role: 'Coordinator.' });
    const workerBot = await h.invoke<{ id: string }>('bots.save', { name: 'WorkerBot', role: 'Specialist.' });

    // 1. Resolve bubbled child ask_user via conversations.send in parent session.
    const parent1 = await h.invoke<{ sessionId: string; runId: string }>('conversations.send', {
      botId: parentBot.id,
      requestId: 'parent-del-1',
      text: 'PARENT_DELEGATE_SEND',
      origin: { workerBotId: workerBot.id },
    });
    const childCard1 = await h.waitAttention(
      (a) =>
        a.details.type === 'ask_user' &&
        a.details.rootBotId === parentBot.id &&
        a.details.rootSessionId === parent1.sessionId,
    );
    assert.notEqual(childCard1.runId, parent1.runId);

    const parentReply1 = await h.invoke<{
      sessionId: string;
      messageId: string;
      runId: string;
      resolvedAttentionId?: string;
    }>('conversations.send', {
      botId: parentBot.id,
      sessionId: parent1.sessionId,
      requestId: 'parent-reply-1',
      text: 'release/v2',
    });
    assert.equal(parentReply1.runId, parent1.runId);
    assert.equal(parentReply1.resolvedAttentionId, childCard1.id);
    const done1 = await h.runtime.runs.wait(parent1.runId);
    assert.equal(done1.status, 'succeeded');
    assert.equal(done1.text, 'PARENT_GOT:CHILD_USED:release/v2');

    // 2. Resolve bubbled child ask_user via runs.steerActive in parent session (parent is running/parked, must NOT call models.steer!).
    const parent2 = await h.invoke<{ sessionId: string; runId: string }>('conversations.send', {
      botId: parentBot.id,
      sessionId: parent1.sessionId,
      requestId: 'parent-del-2',
      text: 'PARENT_DELEGATE_STEER',
      origin: { workerBotId: workerBot.id },
    });
    const childCard2 = await h.waitAttention(
      (a) =>
        a.id !== childCard1.id &&
        a.details.type === 'ask_user' &&
        a.details.rootBotId === parentBot.id &&
        a.details.rootSessionId === parent1.sessionId,
    );

    const steerReply2 = await h.invoke<SteerDeliveryResult>('runs.steerActive', {
      botId: parentBot.id,
      sessionId: parent1.sessionId,
      requestId: 'parent-steer-reply-2',
      text: 'main',
    });
    assert.equal(steerReply2.delivery, 'answered_input');
    if (steerReply2.delivery === 'answered_input') {
      assert.equal(steerReply2.runId, parent2.runId);
      assert.equal(steerReply2.resolvedAttentionId, childCard2.id);
    }
    assert.deepEqual(steeredIds, [], 'must not steer parent while resolving child ask_user');

    const done2 = await h.runtime.runs.wait(parent2.runId);
    assert.equal(done2.status, 'succeeded');
    assert.equal(done2.text, 'PARENT_GOT:CHILD_USED:main');
    assert.equal(childAnswers.length, 2);
  } finally {
    await h.cleanup();
  }
});

test('Multi-question ask_user direct reply formatting preserves structure while card submission preserves legacy shape', async () => {
  const results: Data[] = [];

  const h = createHarness({
    async execute(execution) {
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      const res = (await execution.callTool(attemptId, `call-${results.length}`, 'tool_call', {
        name: 'ask_user',
        arguments: {
          title: 'Report Preferences',
          questions: [
            {
              id: 'fmt',
              header: 'Format',
              question: 'Which deliverable format?',
              type: 'single_select',
              options: [
                { value: 'xlsx', label: 'Excel' },
                { value: 'docx', label: 'Word' },
              ],
            },
            {
              id: 'audience',
              question: 'Who is the audience?',
              type: 'text',
            },
          ],
        },
      })) as Data;
      results.push(res);
      execution.phase(attemptId, 'terminal');
      return { text: 'Done' };
    },
  });

  try {
    const bot = await h.invoke<{ id: string }>('bots.save', { name: 'MultiQBot', role: 'Helper.' });

    // 1. Direct chat reply on multi-question ask_user.
    const turn1 = await h.invoke<{ sessionId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'mq-1',
      text: 'Build Q4 deck',
    });
    const card1 = await h.waitAttention((a) => a.runId === turn1.runId);
    const reply1 = await h.invoke<{ resolvedAttentionId?: string; messageId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: turn1.sessionId,
      requestId: 'mq-1-reply',
      text: 'Excel format for the leadership team',
    });
    assert.equal(reply1.resolvedAttentionId, card1.id);
    await h.runtime.runs.wait(turn1.runId);

    const directResult = results[0];
    assert.equal(directResult?.status, 'answered');
    assert.equal(directResult?.answered, true);
    assert.equal(directResult?.answeredViaChatMessage, true);
    assert.equal(directResult?.replyText, 'Excel format for the leadership team');
    assert.deepEqual(directResult?.answers, {
      directReply: 'Excel format for the leadership team',
      questionIds: ['fmt', 'audience'],
    });
    assert.deepEqual(directResult?.questions, [
      { id: 'fmt', header: 'Format', question: 'Which deliverable format?' },
      { id: 'audience', question: 'Who is the audience?' },
    ]);
    assert.ok(typeof directResult?.note === 'string' && directResult.note.length > 0);

    // 2. Standard card submission preserves 100% existing shape.
    const turn2 = await h.invoke<{ sessionId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: turn1.sessionId,
      requestId: 'mq-2',
      text: 'Build Q1 deck',
    });
    const card2 = await h.waitAttention((a) => a.runId === turn2.runId);
    await h.invoke('attention.respond', {
      attentionId: card2.id,
      expectedVersion: card2.version,
      requestId: 'mq-2-card-submit',
      decision: 'allow',
      answer: JSON.stringify({ answers: { fmt: 'docx', audience: 'Board' } }),
    });
    await h.runtime.runs.wait(turn2.runId);

    const cardResult = results[1];
    assert.deepEqual(cardResult, {
      status: 'answered',
      answers: { fmt: 'docx', audience: 'Board' },
    });
  } finally {
    await h.cleanup();
  }
});

test('Payload fallback guards: binary attachmentIds and replyToMessageId fall back to normal queueing without closing ask_user', async () => {
  let finalReplyText = '';

  const h = createHarness({
    async execute(execution) {
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      if (execution.run.request.input?.text === 'ASK_WITH_GUARDS') {
        const res = (await execution.callTool(attemptId, 'guard-ask', 'tool_call', {
          name: 'ask_user',
          arguments: { questions: [{ id: 'q1', question: 'Continue?', type: 'text' }] },
        })) as Data;
        finalReplyText = String(res.replyText ?? '');
      }
      execution.phase(attemptId, 'terminal');
      return { text: 'OK' };
    },
  });

  try {
    const bot = await h.invoke<{ id: string }>('bots.save', { name: 'GuardBot', role: 'Helper.' });
    const first = await h.invoke<{ sessionId: string; messageId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'guard-start',
      text: 'ASK_WITH_GUARDS',
    });
    const card = await h.waitAttention((a) => a.runId === first.runId);

    // 1. Message with replyToMessageId falls back to queueing.
    const quotedSend = await h.invoke<{ runId: string; resolvedAttentionId?: string }>('conversations.send', {
      botId: bot.id,
      sessionId: first.sessionId,
      requestId: 'guard-quote',
      text: 'Quoting earlier message',
      replyToMessageId: first.messageId,
    });
    assert.equal(quotedSend.resolvedAttentionId, undefined);
    assert.notEqual(quotedSend.runId, first.runId);
    assert.equal(h.runtime.getAttention(card.id)?.status, 'pending');

    // 2. Message with binary attachment falls back to queueing.
    const staged = h.domains.stageAttachmentBuffer({
      owner: { kind: 'bot', id: bot.id },
      name: 'notes.txt',
      mimeType: 'text/plain',
      bytes: Buffer.from('hello'),
    });
    const attachSend = await h.invoke<{ runId: string; resolvedAttentionId?: string }>('conversations.send', {
      botId: bot.id,
      sessionId: first.sessionId,
      requestId: 'guard-attach',
      text: 'See attached file',
      attachmentIds: [staged.id],
    });
    assert.equal(attachSend.resolvedAttentionId, undefined);
    assert.notEqual(attachSend.runId, first.runId);
    assert.equal(h.runtime.getAttention(card.id)?.status, 'pending');

    // 3. Plain text resolves the pending card cleanly.
    const plainReply = await h.invoke<{ runId: string; resolvedAttentionId?: string }>('conversations.send', {
      botId: bot.id,
      sessionId: first.sessionId,
      requestId: 'guard-plain',
      text: 'Yes, continue',
    });
    assert.equal(plainReply.runId, first.runId);
    assert.equal(plainReply.resolvedAttentionId, card.id);

    await Promise.all([
      h.runtime.runs.wait(first.runId),
      h.runtime.runs.wait(quotedSend.runId),
      h.runtime.runs.wait(attachSend.runId),
    ]);
    assert.equal(finalReplyText, 'Yes, continue');
  } finally {
    await h.cleanup();
  }
});

test('External IM 1:1 DM submitChannelMessage resolves pending multi-question ask_user for matching sender only', async () => {
  let askResult: Data | undefined;

  const h = createHarness({
    async execute(execution) {
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      if (execution.run.request.input?.text === 'IM_START') {
        askResult = (await execution.callTool(attemptId, 'im-ask', 'tool_call', {
          name: 'ask_user',
          arguments: {
            questions: [
              { id: 'q1', question: 'Format?', type: 'text' },
              { id: 'q2', question: 'Deadline?', type: 'text' },
            ],
          },
        })) as Data;
      }
      execution.phase(attemptId, 'terminal');
      return { text: `IM_DONE:${String(askResult?.replyText ?? '')}` };
    },
  });

  try {
    const bot = await h.invoke<{ id: string }>('bots.save', { name: 'ImAskBot', role: 'IM helper.' });
    const dmOrigin: Data = {
      kind: 'channel',
      channelId: 'ch-1',
      platform: 'feishu',
      chatType: 'direct',
      chatId: 'dm-1',
      senderId: 'user-owner',
      isOwner: true,
    };

    const started = h.domains.submitChannelMessage({
      botId: bot.id,
      sessionKey: 'channel:ch-1:direct:dm-1',
      sessionTitle: 'Feishu · Direct',
      requestId: 'im-req-1',
      text: 'IM_START',
      origin: dmOrigin,
    });
    const card = await h.waitAttention((a) => a.runId === started.runId);

    // Different sender on same channel session MUST NOT resolve the card.
    const otherSender = h.domains.submitChannelMessage({
      botId: bot.id,
      sessionKey: 'channel:ch-1:direct:dm-1',
      sessionTitle: 'Feishu · Direct',
      requestId: 'im-req-other',
      text: 'Wrong sender reply',
      origin: { ...dmOrigin, senderId: 'user-other', isOwner: false },
    });
    assert.notEqual(otherSender.runId, started.runId);
    assert.equal(h.runtime.getAttention(card.id)?.status, 'pending');

    // Same sender resolves the card cleanly and returns deduped=true against the original run.
    const ownerReply = h.domains.submitChannelMessage({
      botId: bot.id,
      sessionKey: 'channel:ch-1:direct:dm-1',
      sessionTitle: 'Feishu · Direct',
      requestId: 'im-req-2',
      text: 'PDF by Friday',
      origin: dmOrigin,
    }) as { runId: string; sessionId: string; messageId: string; resolvedAttentionId?: string; deduped?: boolean };
    assert.equal(ownerReply.runId, started.runId);
    assert.equal(ownerReply.resolvedAttentionId, card.id);
    assert.equal(ownerReply.deduped, true);

    const settled = await h.runtime.runs.wait(started.runId);
    assert.equal(settled.status, 'succeeded');
    assert.equal(settled.text, 'IM_DONE:PDF by Friday');
    await h.runtime.runs.wait(otherSender.runId);
  } finally {
    await h.cleanup();
  }
});

test('External IM non-owner DM guest can answer own ask_user, cannot hijack Desktop Owner ask_user, and missing channelId/senderId fails closed', async () => {
  const askReplies: string[] = [];

  const h = createHarness({
    async execute(execution) {
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      const prompt = String(execution.run.request.input?.text ?? '');
      if (prompt === 'GUEST_ASK' || prompt === 'OWNER_ON_CHANNEL_SESSION' || prompt === 'MISSING_META_ASK') {
        const res = (await execution.callTool(attemptId, `ask-${prompt}`, 'tool_call', {
          name: 'ask_user',
          arguments: { questions: [{ id: 'q1', question: 'Confirm choice?', type: 'text' }] },
        })) as Data;
        const answerMap = res.answers as Data | undefined;
        askReplies.push(`${prompt}:${String(res.replyText ?? answerMap?.q1 ?? '')}`);
      }
      execution.phase(attemptId, 'terminal');
      return { text: `DONE:${prompt}` };
    },
  });

  try {
    const bot = await h.invoke<{ id: string }>('bots.save', { name: 'ImGuestBot', role: 'IM guest test.' });
    const guestOrigin: Data = {
      kind: 'channel',
      channelId: 'ch-dm',
      platform: 'telegram',
      chatType: 'direct',
      chatId: 'dm-guest-1',
      senderId: 'guest-alice',
      isOwner: false,
    };
    assert.equal(resolveOriginPrincipalId(guestOrigin), 'channel_guest:ch-dm:guest-alice');

    // (a) Non-owner DM guest starts a turn, pauses on ask_user, and answers their own card via submitChannelMessage.
    const guestStarted = h.domains.submitChannelMessage({
      botId: bot.id,
      sessionKey: 'channel:ch-dm:direct:dm-guest-1',
      sessionTitle: 'Telegram · Direct',
      requestId: 'guest-start-1',
      text: 'GUEST_ASK',
      origin: guestOrigin,
    });
    const guestCard = await h.waitAttention((a) => a.runId === guestStarted.runId);

    const guestReply = h.domains.submitChannelMessage({
      botId: bot.id,
      sessionKey: 'channel:ch-dm:direct:dm-guest-1',
      sessionTitle: 'Telegram · Direct',
      requestId: 'guest-reply-1',
      text: 'Guest confirms option A',
      origin: guestOrigin,
    }) as { runId: string; resolvedAttentionId?: string; deduped?: boolean };
    assert.equal(guestReply.runId, guestStarted.runId);
    assert.equal(guestReply.resolvedAttentionId, guestCard.id);
    assert.equal(guestReply.deduped, true);
    await h.runtime.runs.wait(guestStarted.runId);

    // (b) Desktop-started Owner turn on the same channel session: non-owner IM guest MUST NOT resolve Owner's card!
    const ownerOnChannel = await h.invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: guestStarted.sessionId,
      requestId: 'owner-desktop-on-channel-1',
      text: 'OWNER_ON_CHANNEL_SESSION',
    });
    const ownerCard = await h.waitAttention((a) => a.runId === ownerOnChannel.runId);

    const guestHijack = h.domains.submitChannelMessage({
      botId: bot.id,
      sessionKey: 'channel:ch-dm:direct:dm-guest-1',
      sessionTitle: 'Telegram · Direct',
      requestId: 'guest-hijack-owner-1',
      text: 'Guest attempting hijack',
      origin: guestOrigin,
    }) as { runId: string; resolvedAttentionId?: string };
    assert.equal(guestHijack.resolvedAttentionId, undefined);
    assert.notEqual(guestHijack.runId, ownerOnChannel.runId);
    assert.equal(h.runtime.getAttention(ownerCard.id)?.status, 'pending');

    // Owner answers cleanly from Desktop.
    const ownerAnswer = await h.invoke<{ resolvedAttentionId?: string }>('conversations.send', {
      botId: bot.id,
      sessionId: guestStarted.sessionId,
      requestId: 'owner-legit-desktop-answer',
      text: 'Owner answers own card',
    });
    assert.equal(ownerAnswer.resolvedAttentionId, ownerCard.id);
    await Promise.all([h.runtime.runs.wait(ownerOnChannel.runId), h.runtime.runs.wait(guestHijack.runId)]);

    // (c) Missing senderId or channelId fails closed even when both origins are channel owner DMs.
    const ownerChannelOrigin: Data = {
      kind: 'channel',
      channelId: 'ch-dm',
      platform: 'telegram',
      chatType: 'direct',
      chatId: 'dm-owner-missing',
      senderId: 'owner-tg-1',
      isOwner: true,
    };
    const missingMetaStart = h.domains.submitChannelMessage({
      botId: bot.id,
      sessionKey: 'channel:ch-dm:direct:dm-owner-missing',
      sessionTitle: 'Telegram · Direct',
      requestId: 'missing-meta-start',
      text: 'MISSING_META_ASK',
      origin: ownerChannelOrigin,
    });
    const missingMetaCard = await h.waitAttention((a) => a.runId === missingMetaStart.runId);

    const noSenderAttempt = h.domains.submitChannelMessage({
      botId: bot.id,
      sessionKey: 'channel:ch-dm:direct:dm-owner-missing',
      sessionTitle: 'Telegram · Direct',
      requestId: 'missing-sender-reply',
      text: 'Reply without senderId',
      origin: { kind: 'channel', channelId: 'ch-dm', chatType: 'direct', isOwner: true },
    }) as { runId: string; resolvedAttentionId?: string };
    assert.equal(noSenderAttempt.resolvedAttentionId, undefined);
    assert.notEqual(noSenderAttempt.runId, missingMetaStart.runId);
    assert.equal(h.runtime.getAttention(missingMetaCard.id)?.status, 'pending');

    const noChannelIdAttempt = h.domains.submitChannelMessage({
      botId: bot.id,
      sessionKey: 'channel:ch-dm:direct:dm-owner-missing',
      sessionTitle: 'Telegram · Direct',
      requestId: 'missing-channelid-reply',
      text: 'Reply without channelId',
      origin: { kind: 'channel', senderId: 'owner-tg-1', chatType: 'direct', isOwner: true },
    }) as { runId: string; resolvedAttentionId?: string };
    assert.equal(noChannelIdAttempt.resolvedAttentionId, undefined);
    assert.notEqual(noChannelIdAttempt.runId, missingMetaStart.runId);
    assert.equal(h.runtime.getAttention(missingMetaCard.id)?.status, 'pending');

    // Valid matching channelId + senderId resolves cleanly.
    const validReply = h.domains.submitChannelMessage({
      botId: bot.id,
      sessionKey: 'channel:ch-dm:direct:dm-owner-missing',
      sessionTitle: 'Telegram · Direct',
      requestId: 'valid-channel-reply',
      text: 'Valid matched reply',
      origin: ownerChannelOrigin,
    }) as { runId: string; resolvedAttentionId?: string };
    assert.equal(validReply.resolvedAttentionId, missingMetaCard.id);

    await Promise.all([
      h.runtime.runs.wait(missingMetaStart.runId),
      h.runtime.runs.wait(noSenderAttempt.runId),
      h.runtime.runs.wait(noChannelIdAttempt.runId),
    ]);
    assert.deepEqual(askReplies, [
      'GUEST_ASK:Guest confirms option A',
      'OWNER_ON_CHANNEL_SESSION:Owner answers own card',
      'MISSING_META_ASK:Valid matched reply',
    ]);
  } finally {
    await h.cleanup();
  }
});

test('conversations.retry after failed post-ask_user turn preserves direct-reply message in prepared prompt, fork preserves answeredAttentionId, and editAndResend clears it', async () => {
  const preparedLastUserContents: string[] = [];
  let attemptCount = 0;

  const h = createHarness({
    async execute(execution) {
      attemptCount += 1;
      const lastUser = [...execution.prepared.messages].reverse().find((m) => m.role === 'user');
      preparedLastUserContents.push(lastUser?.content ?? '');
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      if (attemptCount === 1) {
        await execution.callTool(attemptId, 'ask-retry-1', 'tool_call', {
          name: 'ask_user',
          arguments: { questions: [{ id: 'fmt', question: 'Which format?', type: 'text' }] },
        });
        execution.phase(attemptId, 'terminal');
        return { status: 'failed', error: 'PROVIDER_TRANSIENT_FAILURE' };
      }
      execution.phase(attemptId, 'terminal');
      return { text: 'Recovered with direct reply context' };
    },
  });

  try {
    const bot = await h.invoke<{ id: string }>('bots.save', { name: 'RetryContinuityBot', role: 'Helper.' });
    const first = await h.invoke<{ sessionId: string; messageId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'retry-turn-1',
      text: 'Generate quarterly summary',
    });
    const card = await h.waitAttention((a) => a.runId === first.runId);
    const directReply = await h.invoke<{ messageId: string; resolvedAttentionId?: string }>('conversations.send', {
      botId: bot.id,
      sessionId: first.sessionId,
      requestId: 'retry-direct-answer',
      text: 'Use Markdown tables with Q4 metrics',
    });
    assert.equal(directReply.resolvedAttentionId, card.id);
    const persistedReply = h.store.get<Message>('messages', directReply.messageId);
    assert.equal(persistedReply?.answeredAttentionId, card.id);

    const failedRun = await h.runtime.runs.wait(first.runId);
    assert.equal(failedRun.status, 'failed');

    // Retry the failed run -> execution.prepared.messages MUST include the direct-reply answer!
    const retried = await h.invoke<{ runId: string }>('conversations.retry', {
      botId: bot.id,
      runId: first.runId,
      requestId: 'retry-turn-2',
    });
    const succeededRetry = await h.runtime.runs.wait(retried.runId);
    assert.equal(succeededRetry.status, 'succeeded');
    assert.equal(preparedLastUserContents.length, 2);
    assert.ok(
      preparedLastUserContents[1]?.includes('Generate quarterly summary') &&
        preparedLastUserContents[1]?.includes('Use Markdown tables with Q4 metrics'),
      `retried turn prompt must include both original prompt and direct reply, got: ${preparedLastUserContents[1]}`,
    );

    // Forking the session preserves `answeredAttentionId` on cloned messages.
    const forked = await h.invoke<{ id: string }>('conversations.fork', {
      botId: bot.id,
      sessionId: first.sessionId,
      fromMessageId: directReply.messageId,
    });
    const forkedMsgs = h.store.list<Message>('messages').filter((m) => m.sessionId === forked.id);
    assert.ok(
      forkedMsgs.some((m) => m.text === 'Use Markdown tables with Q4 metrics' && m.answeredAttentionId === card.id),
      'forked conversation must preserve answeredAttentionId',
    );

    // editAndResend on the direct-reply message clears `answeredAttentionId`.
    const edited = await h.invoke<{ runId: string }>('conversations.editAndResend', {
      botId: bot.id,
      sessionId: first.sessionId,
      messageId: directReply.messageId,
      text: 'Edited standalone message',
      requestId: 'edit-direct-reply-1',
    });
    await h.runtime.runs.wait(edited.runId);
    const editedMsg = h.store.get<Message>('messages', directReply.messageId);
    assert.equal(editedMsg?.answeredAttentionId, undefined);
  } finally {
    await h.cleanup();
  }
});

test('Defense-in-depth: detached ancestor child ask_user fails closed and rolled-back close() never notifies onSettled listeners', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-ask-user-did-'));
  const store = openWorkspace(root);
  try {
    const runsById = new Map<string, Run>();
    const attention = createAttention(
      store,
      (id) => runsById.get(id),
      () => 10_000,
    );

    const rootRun: Run = {
      id: 'root-1',
      status: 'running',
      lastSeq: 1,
      createdAt: 1,
      text: '',
      request: {
        requestId: 'r-root',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-a' },
        target: { sessionId: 'sess-a' },
      },
    };
    const detachedMidRun: Run = {
      id: 'mid-detached',
      status: 'running',
      lastSeq: 1,
      createdAt: 2,
      text: '',
      request: {
        requestId: 'r-mid',
        trigger: 'object_call',
        executor: { kind: 'bot', id: 'bot-mid' },
        target: { sessionId: 'sess-mid' },
        parentRunId: 'root-1',
        detachFromParent: true,
      },
    };
    const leafChildRun: Run = {
      id: 'leaf-child',
      status: 'waiting_input',
      lastSeq: 1,
      createdAt: 3,
      text: '',
      request: {
        requestId: 'r-leaf',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-leaf' },
        target: { sessionId: 'sess-leaf' },
        parentRunId: 'mid-detached',
      },
    };
    runsById.set(rootRun.id, rootRun);
    runsById.set(detachedMidRun.id, detachedMidRun);
    runsById.set(leafChildRun.id, leafChildRun);

    const ac = new AbortController();
    const askPromise = attention.ask(leafChildRun, 'input', { type: 'ask_user', question: 'Detached?' }, ac.signal);
    askPromise.catch(() => {});

    // Because `mid-detached` in ancestorRunIds has `detachFromParent: true`, direct reply from root session MUST fail closed!
    const matchDetached = attention.findEligibleAskUser({
      botId: 'bot-a',
      sessionId: 'sess-a',
      callerPrincipalId: 'owner',
    });
    assert.equal(matchDetached, undefined, 'must not match child run with detached ancestor');

    // Transaction rollback safety: onSettled listener MUST NOT fire if outer transaction rolls back.
    const directWaitingRun: Run = {
      ...rootRun,
      id: 'direct-wait-1',
      status: 'waiting_input',
    };
    runsById.set(directWaitingRun.id, directWaitingRun);
    const ac2 = new AbortController();
    let wakeupFired = false;
    const directPromise = attention
      .ask(directWaitingRun, 'input', { type: 'ask_user', question: 'Rollback test?' }, ac2.signal)
      .then(() => {
        wakeupFired = true;
      });
    directPromise.catch(() => {});

    let settledNotifications = 0;
    attention.subscribe({
      onSettled() {
        settledNotifications += 1;
      },
    });

    assert.throws(() => {
      store.transaction(() => {
        const res = attention.resolveAskUserByMessage({
          botId: 'bot-a',
          sessionId: 'sess-a',
          callerPrincipalId: 'owner',
          requestId: 'rollback-req-1',
          messageId: 'rollback-msg-1',
          renderedText: 'Answer before rollback',
          rawText: 'Answer before rollback',
        });
        assert.ok(res);
        throw new Error('SIMULATED_TX_ROLLBACK');
      });
    }, /SIMULATED_TX_ROLLBACK/);

    await new Promise((r) => setTimeout(r, 10));
    assert.equal(settledNotifications, 0, 'onSettled must NOT fire on rolled-back transaction');
    assert.equal(wakeupFired, false, 'ask promise must NOT resolve on rolled-back transaction');
    assert.ok(
      attention.findEligibleAskUser({ botId: 'bot-a', sessionId: 'sess-a', callerPrincipalId: 'owner' }),
      'card must remain pending after rollback',
    );

    ac.abort();
    ac2.abort();
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Mobile attached location persists on private 1:1 messages, supports location-only sends, isolates shared sessions, and forwards location in direct ask_user replies', async () => {
  const seenPrompts: string[] = [];
  const askAnswers: Data[] = [];
  const h = createHarness({
    async execute(execution) {
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      const lastUserMsg = [...execution.prepared.messages].reverse().find((m) => m.role === 'user');
      const userContent = String(lastUserMsg?.content ?? '');
      seenPrompts.push(userContent);
      if (userContent.includes('ASK_WHERE')) {
        const res = (await execution.callTool(attemptId, 'ask-loc-1', 'tool_call', {
          name: 'ask_user',
          arguments: {
            questions: [{ id: 'where', question: 'Where should I search?', type: 'text' }],
          },
        })) as Data;
        askAnswers.push(res);
        execution.phase(attemptId, 'terminal');
        return { text: `DIRECT_ANSWERED:${String(res.replyText ?? '')}` };
      }
      execution.phase(attemptId, 'terminal');
      return { text: 'LOCATION_ACK' };
    },
  });

  try {
    const bot = await h.invoke<{ id: string }>('bots.save', { name: 'GeoBot', role: 'Local guide' });
    const privateSession = await h.invoke<{ id: string }>('conversations.create', {
      botId: bot.id,
      title: 'Private geo',
      visibility: 'private',
    });
    const sharedSession = await h.invoke<{ id: string }>('conversations.create', {
      botId: bot.id,
      title: 'Shared geo',
      visibility: 'shared',
    });

    // 1. Text + precise location in private 1:1 session persists coordinates and injects <turn-context>.
    const preciseSend = await h.invoke<{ runId: string; messageId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: privateSession.id,
      requestId: 'geo-precise-1',
      text: 'Coffee nearby?',
      origin: { kind: 'remote_mobile', principalId: 'owner' },
      clientContext: {
        source: 'mobile',
        platform: 'ios',
        timezone: 'Asia/Shanghai',
        locale: 'zh-CN',
        location: {
          precision: 'precise',
          label: 'Shanghai Xuhui',
          latitude: 31.1882,
          longitude: 121.4368,
          accuracyMeters: 12,
          capturedAt: '2026-12-15T09:00:00.000Z',
        },
      },
    });
    await h.runtime.runs.wait(preciseSend.runId);
    assert.match(seenPrompts[0]!, /latitude=31\.1882/);
    assert.match(seenPrompts[0]!, /Shanghai Xuhui/);

    // 2. Location-only message (empty text + city location) succeeds, stores empty text + stripped city location, and sets non-empty prompt.
    const cityOnlySend = await h.invoke<{ runId: string; messageId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: privateSession.id,
      requestId: 'geo-city-only-1',
      text: '',
      origin: { kind: 'remote_mobile', principalId: 'owner' },
      clientContext: {
        source: 'mobile',
        platform: 'ios',
        timezone: 'Asia/Shanghai',
        locale: 'zh-CN',
        location: {
          precision: 'city',
          label: 'Hangzhou Xihu',
          latitude: 30.259,
          longitude: 120.215,
          capturedAt: '2026-12-15T09:01:00.000Z',
        },
      },
    });
    await h.runtime.runs.wait(cityOnlySend.runId);
    assert.match(seenPrompts[1]!, /I shared my current location\./);
    assert.match(seenPrompts[1]!, /Hangzhou Xihu/);
    assert.equal(seenPrompts[1]!.includes('30.259'), false);

    // 3. Follow-up turn replays location-only message cleanly in history without raw coordinates.
    const followUp = await h.invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: privateSession.id,
      requestId: 'geo-followup-1',
      text: 'Any tea houses there?',
      origin: { kind: 'remote_mobile', principalId: 'owner' },
    });
    await h.runtime.runs.wait(followUp.runId);

    const page = h.domains.handlers['conversations.page']!({
      botId: bot.id,
      sessionId: privateSession.id,
    }) as { items: Array<{ id: string; text: string; location?: Record<string, unknown> }> };
    const persistedPrecise = page.items.find((m) => m.id === preciseSend.messageId);
    assert.ok(persistedPrecise?.location);
    assert.equal(persistedPrecise.location.precision, 'precise');
    assert.equal(persistedPrecise.location.latitude, 31.1882);
    assert.equal(persistedPrecise.location.longitude, 121.4368);

    const persistedCityOnly = page.items.find((m) => m.id === cityOnlySend.messageId);
    assert.equal(persistedCityOnly?.text, '');
    assert.equal(persistedCityOnly?.location?.precision, 'city');
    assert.equal(persistedCityOnly?.location?.label, 'Hangzhou Xihu');
    assert.equal('latitude' in (persistedCityOnly?.location ?? {}), false);

    // 4. Shared session strips location from both persisted message and model prompt.
    const sharedSend = await h.invoke<{ runId: string; messageId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: sharedSession.id,
      requestId: 'geo-shared-1',
      text: 'Shared chat check',
      origin: { kind: 'remote_mobile', principalId: 'owner' },
      clientContext: {
        source: 'mobile',
        platform: 'ios',
        timezone: 'Asia/Shanghai',
        locale: 'zh-CN',
        location: {
          precision: 'precise',
          label: 'Private Home',
          latitude: 31.2,
          longitude: 121.5,
          capturedAt: '2026-12-15T09:02:00.000Z',
        },
      },
    });
    await h.runtime.runs.wait(sharedSend.runId);
    const sharedPrompt = seenPrompts[seenPrompts.length - 1]!;
    assert.equal(sharedPrompt.includes('Private Home'), false);
    assert.equal(sharedPrompt.includes('31.2'), false);
    const sharedPage = h.domains.handlers['conversations.page']!({
      botId: bot.id,
      sessionId: sharedSession.id,
    }) as { items: Array<{ id: string; location?: unknown }> };
    assert.equal(sharedPage.items.find((m) => m.id === sharedSend.messageId)?.location, undefined);

    // 5. Direct reply to pending ask_user card with attached location forwards location and persists it on the user message.
    const askRun = await h.invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: privateSession.id,
      requestId: 'geo-ask-trigger',
      text: 'ASK_WHERE',
      origin: { kind: 'remote_mobile', principalId: 'owner' },
    });
    const pendingCard = await h.waitAttention((a) => a.runId === askRun.runId);
    const directLocReply = await h.invoke<{ runId: string; messageId: string; resolvedAttentionId?: string }>(
      'conversations.send',
      {
        botId: bot.id,
        sessionId: privateSession.id,
        requestId: 'geo-ask-direct-reply',
        text: '',
        origin: { kind: 'remote_mobile', principalId: 'owner' },
        clientContext: {
          source: 'mobile',
          platform: 'ios',
          timezone: 'Asia/Shanghai',
          locale: 'zh-CN',
          location: {
            precision: 'precise',
            label: 'Shanghai JingAn',
            latitude: 31.2288,
            longitude: 121.4472,
            accuracyMeters: 10,
            capturedAt: '2026-12-15T09:05:00.000Z',
          },
        },
      },
    );
    assert.equal(directLocReply.resolvedAttentionId, pendingCard.id);
    assert.equal(directLocReply.runId, askRun.runId);
    await h.runtime.runs.wait(askRun.runId);
    assert.match(String(askAnswers[0]?.replyText ?? ''), /Shanghai JingAn/);
    assert.match(String(askAnswers[0]?.replyText ?? ''), /latitude=31\.2288/);

    const pageAfterDirect = h.domains.handlers['conversations.page']!({
      botId: bot.id,
      sessionId: privateSession.id,
    }) as { items: Array<{ id: string; location?: { label?: string; latitude?: number } }> };
    const directMsg = pageAfterDirect.items.find((m) => m.id === directLocReply.messageId);
    assert.equal(directMsg?.location?.label, 'Shanghai JingAn');
    assert.equal(directMsg?.location?.latitude, 31.2288);

    // 6. Existing shared session rejects location-only send cleanly without persisting an empty message or starting a run.
    const sharedMessagesBefore = h.store.list('messages').filter((m) => m.sessionId === sharedSession.id).length;
    await assert.rejects(
      () =>
        h.invoke('conversations.send', {
          botId: bot.id,
          sessionId: sharedSession.id,
          requestId: 'geo-shared-empty-1',
          text: '',
          origin: { kind: 'remote_mobile', principalId: 'owner' },
          clientContext: {
            source: 'mobile',
            platform: 'ios',
            location: {
              precision: 'city',
              label: 'Private Secret Place',
              capturedAt: '2026-12-15T09:06:00.000Z',
            },
          },
        }),
      (err: { code?: string; details?: { field?: string } }) =>
        err.code === 'INVALID_FIELD' && err.details?.field === 'text',
    );
    const sharedMessagesAfter = h.store.list('messages').filter((m) => m.sessionId === sharedSession.id).length;
    assert.equal(sharedMessagesAfter, sharedMessagesBefore);

    // 7. New shared session rejects location-only send before creating a session and never leaks location label into titles.
    const sessionsBefore = h.store.list('bot_sessions').length;
    await assert.rejects(
      () =>
        h.invoke('conversations.send', {
          botId: bot.id,
          visibility: 'shared',
          requestId: 'geo-new-shared-empty-1',
          text: '',
          origin: { kind: 'remote_mobile', principalId: 'owner' },
          clientContext: {
            source: 'mobile',
            platform: 'ios',
            location: {
              precision: 'precise',
              label: 'Home Address Never Leak',
              latitude: 31.2,
              longitude: 121.5,
              capturedAt: '2026-12-15T09:07:00.000Z',
            },
          },
        }),
      (err: { code?: string; details?: { field?: string } }) =>
        err.code === 'INVALID_FIELD' && err.details?.field === 'text',
    );
    assert.equal(h.store.list('bot_sessions').length, sessionsBefore);

    // 8. conversations.search strips any persisted location on shared-session messages (defense-in-depth).
    const existingSharedMsg = h.store.list('messages').find((m) => m.id === sharedSend.messageId)!;
    h.store.put('messages', {
      ...existingSharedMsg,
      location: {
        precision: 'precise',
        label: 'Leaked Legacy Coord',
        latitude: 31.2,
        longitude: 121.5,
        capturedAt: '2026-12-15T09:07:30.000Z',
      },
    });
    const searchResults = h.domains.handlers['conversations.search']!({
      botId: bot.id,
      query: 'Shared chat check',
    }) as Array<{ message?: { id: string; location?: unknown } }>;
    const searchedShared = searchResults.find((row) => row.message?.id === sharedSend.messageId);
    assert.ok(searchedShared?.message);
    assert.equal(searchedShared.message.location, undefined);
  } finally {
    await h.cleanup();
  }
});

test('conversations.retry succeeds for failed location-only private messages and re-injects persisted location', async () => {
  const seenPrompts: string[] = [];
  let attemptCount = 0;
  const h = createHarness({
    async execute(execution) {
      attemptCount += 1;
      const lastUserMsg = [...execution.prepared.messages].reverse().find((m) => m.role === 'user');
      seenPrompts.push(String(lastUserMsg?.content ?? ''));
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      if (attemptCount === 1) {
        throw new Error('TRANSIENT_UPSTREAM_ERROR');
      }
      execution.phase(attemptId, 'terminal');
      return { text: 'Retried with location!' };
    },
  });

  try {
    const bot = await h.invoke<{ id: string }>('bots.save', {
      name: 'RetryGeoBot',
      role: 'Location retry helper',
    });
    const privateSession = await h.invoke<{ id: string }>('conversations.create', {
      botId: bot.id,
      title: 'Private Retry',
      visibility: 'private',
    });

    const firstSend = await h.invoke<{ runId: string; messageId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: privateSession.id,
      requestId: 'geo-retry-orig-1',
      text: '',
      origin: { kind: 'remote_mobile', principalId: 'owner' },
      clientContext: {
        source: 'mobile',
        platform: 'ios',
        timezone: 'Asia/Shanghai',
        locale: 'zh-CN',
        location: {
          precision: 'precise',
          label: 'Shanghai Pudong',
          latitude: 31.2304,
          longitude: 121.4737,
          accuracyMeters: 12,
          capturedAt: '2026-12-15T09:10:00.000Z',
        },
      },
    });
    const firstRun = await h.runtime.runs.wait(firstSend.runId);
    assert.equal(firstRun.status, 'interrupted');

    const retried = await h.invoke<{ runId: string; messageId: string }>('conversations.retry', {
      botId: bot.id,
      runId: firstSend.runId,
      requestId: 'geo-retry-req-1',
    });
    assert.equal(retried.messageId, firstSend.messageId);
    const retryRun = await h.runtime.runs.wait(retried.runId);
    assert.equal(retryRun.status, 'succeeded');
    assert.equal(seenPrompts.length, 2);
    assert.match(seenPrompts[1]!, /I shared my current location\./);
    assert.match(seenPrompts[1]!, /Shanghai Pudong/);
    assert.match(seenPrompts[1]!, /latitude=31\.2304/);
  } finally {
    await h.cleanup();
  }
});
