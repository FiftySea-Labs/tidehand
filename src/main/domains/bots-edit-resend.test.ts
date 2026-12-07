import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Data, Models } from '../../shared/host';
import { createRemoteAclStore } from '../remote/acl';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createDomains } from './index';

function setupBotHarness(options: { execute: Models['execute'] }) {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-bots-edit-resend-'));
  const store = openWorkspace(root);
  const aclStore = createRemoteAclStore(store);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root, aclStore });
  runtime.configure(domains, { handlers: {}, execute: options.execute });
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

test('conversations.editAndResend enforces transaction-first idempotency before truncating replies or checking active runs', async () => {
  let holdSecondEdit!: () => void;
  let releaseSecondEdit!: () => void;
  const secondEditStarted = new Promise<void>((resolve) => {
    holdSecondEdit = resolve;
  });
  const secondEditGate = new Promise<void>((resolve) => {
    releaseSecondEdit = resolve;
  });

  const { runtime, invoke, cleanup } = setupBotHarness({
    async execute(execution) {
      const text = String(execution.run.request.input?.text ?? '');
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      if (text === 'EDITED_HOLD') {
        holdSecondEdit();
        await secondEditGate;
      }
      execution.phase(attemptId, 'terminal');
      return { text: `REPLY:${text}` };
    },
  });

  try {
    const bot = await invoke<{ id: string }>('bots.save', { name: 'EditBot', role: 'Helpful.' });
    const initial = await invoke<{ sessionId: string; messageId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'init-1',
      text: 'ORIGINAL',
    });
    await runtime.runs.wait(initial.runId);

    // 1. Edit & resend once and let the new reply settle.
    const edited = await invoke<{ sessionId: string; messageId: string; runId: string; truncatedCount: number }>(
      'conversations.editAndResend',
      {
        botId: bot.id,
        sessionId: initial.sessionId,
        messageId: initial.messageId,
        requestId: 'edit-key-1',
        text: 'EDITED_ONCE',
      },
    );
    assert.equal(edited.truncatedCount, 1);
    await runtime.runs.wait(edited.runId);

    const pageBeforeReplay = await invoke<{ items: Array<{ role: string; text: string }> }>('conversations.page', {
      botId: bot.id,
      sessionId: initial.sessionId,
      limit: 20,
    });
    assert.deepEqual(
      pageBeforeReplay.items.map((m) => `${m.role}:${m.text}`),
      ['user:EDITED_ONCE', 'assistant:REPLY:EDITED_ONCE'],
    );

    // 2. Network-retry replay with identical requestId & text: MUST NOT delete the newly generated assistant reply!
    const replayed = await invoke<{ sessionId: string; messageId: string; runId: string; truncatedCount: number }>(
      'conversations.editAndResend',
      {
        botId: bot.id,
        sessionId: initial.sessionId,
        messageId: initial.messageId,
        requestId: 'edit-key-1',
        text: 'EDITED_ONCE',
      },
    );
    assert.deepEqual(replayed, edited);

    const pageAfterReplay = await invoke<{ items: Array<{ role: string; text: string }> }>('conversations.page', {
      botId: bot.id,
      sessionId: initial.sessionId,
      limit: 20,
    });
    assert.deepEqual(
      pageAfterReplay.items.map((m) => `${m.role}:${m.text}`),
      ['user:EDITED_ONCE', 'assistant:REPLY:EDITED_ONCE'],
      'replayed editAndResend must preserve the settled assistant reply',
    );

    // 3. Replaying same requestId with different text throws REQUEST_CONFLICT without deleting any messages.
    await assert.rejects(
      () =>
        invoke('conversations.editAndResend', {
          botId: bot.id,
          sessionId: initial.sessionId,
          messageId: initial.messageId,
          requestId: 'edit-key-1',
          text: 'DIFFERENT_TEXT',
        }),
      (err: { code?: string }) => err.code === 'REQUEST_CONFLICT',
    );
    const pageAfterConflict = await invoke<{ items: Array<{ role: string; text: string }> }>('conversations.page', {
      botId: bot.id,
      sessionId: initial.sessionId,
      limit: 20,
    });
    assert.equal(pageAfterConflict.items.length, 2);

    // 4. Replaying identical requestId while the run is still active returns original runId instead of CONVERSATION_BUSY.
    const activeEdit = await invoke<{ runId: string }>('conversations.editAndResend', {
      botId: bot.id,
      sessionId: initial.sessionId,
      messageId: initial.messageId,
      requestId: 'edit-key-active',
      text: 'EDITED_HOLD',
    });
    await secondEditStarted;
    const activeReplay = await invoke<{ runId: string }>('conversations.editAndResend', {
      botId: bot.id,
      sessionId: initial.sessionId,
      messageId: initial.messageId,
      requestId: 'edit-key-active',
      text: 'EDITED_HOLD',
    });
    assert.equal(activeReplay.runId, activeEdit.runId);
    releaseSecondEdit();
    await runtime.runs.wait(activeEdit.runId);

    // 5. Omitting `attachmentIds` preserves attachments, while explicit `attachmentIds: []` clears them.
    const staged = await invoke<{ id: string }>('attachments.stageFromData', {
      botId: bot.id,
      name: 'spec.txt',
      mimeType: 'text/plain',
      base64: Buffer.from('hello').toString('base64'),
    });
    const withAtt = await invoke<{ sessionId: string; messageId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: initial.sessionId,
      requestId: 'send-with-att',
      text: 'WITH_ATT',
      attachmentIds: [staged.id],
    });
    await runtime.runs.wait(withAtt.runId);

    const preserved = await invoke<{ runId: string }>('conversations.editAndResend', {
      botId: bot.id,
      sessionId: initial.sessionId,
      messageId: withAtt.messageId,
      requestId: 'edit-keep-att',
      text: 'STILL_WITH_ATT',
    });
    await runtime.runs.wait(preserved.runId);
    assert.deepEqual(runtime.runs.get(preserved.runId)?.request.inputRefs, [staged.id]);

    const cleared = await invoke<{ runId: string }>('conversations.editAndResend', {
      botId: bot.id,
      sessionId: initial.sessionId,
      messageId: withAtt.messageId,
      requestId: 'edit-clear-att',
      text: 'WITHOUT_ATT',
      attachmentIds: [],
    });
    await runtime.runs.wait(cleared.runId);
    const updatedPage = await invoke<{ items: Array<{ id: string; attachments?: unknown[] }> }>('conversations.page', {
      botId: bot.id,
      sessionId: initial.sessionId,
      limit: 20,
    });
    const editedMsg = updatedPage.items.find((item) => item.id === withAtt.messageId);
    assert.equal(editedMsg?.attachments, undefined, 'explicit attachmentIds: [] must clear previous attachments');
    const clearedRun = runtime.runs.get(cleared.runId);
    assert.equal(clearedRun?.request.inputRefs, undefined, 'cleared attachments must not remain in run inputRefs');
  } finally {
    await cleanup();
  }
});

test('non-owner memory protection, visibility clamping, and context ACL isolation hold at the domain layer', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'tidehand-bot-acl-ws-'));
  writeFileSync(join(wsDir, 'AGENTS.md'), 'SECRET WORKSPACE GUIDE WITH MANY DETAILS', 'utf8');

  const { store, aclStore, runtime, invoke, cleanup } = setupBotHarness({
    async execute(execution) {
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      execution.phase(attemptId, 'terminal');
      return { text: 'ACK' };
    },
  });

  try {
    const bot = await invoke<{ id: string }>('bots.save', {
      name: 'AclBot',
      role: 'Shared BOT.',
      workspacePath: wsDir,
    });

    const isolatedMember = aclStore.savePrincipal({
      displayName: 'Isolated Member',
      preset: 'custom',
      bots: { defaultMode: 'none', grants: { [bot.id]: 'chat_isolated' }, canCreateDedicatedBot: false },
      capabilities: { memoryAccess: 'none', workspaceBrowseAndDiff: false, allowHostMcpAndCua: false },
    });
    const sharedMember = aclStore.savePrincipal({
      displayName: 'Shared Member',
      preset: 'custom',
      bots: { defaultMode: 'none', grants: { [bot.id]: 'chat_shared' }, canCreateDedicatedBot: false },
      capabilities: { memoryAccess: 'none', workspaceBrowseAndDiff: false, allowHostMcpAndCua: false },
    });

    // 1. chat_isolated member requesting visibility: 'shared' is clamped to 'private'.
    const createdIsolated = await invoke<{ id: string; visibility: string }>('conversations.create', {
      botId: bot.id,
      visibility: 'shared',
      origin: { kind: 'remote_mobile', principalId: isolatedMember.id },
    });
    assert.equal(createdIsolated.visibility, 'private');

    // 2. Owner creates a shared conversation & memory derived from its message; non-owner deleting/editing message
    // MUST NOT destroy owner memory.
    const sharedSess = await invoke<{ id: string }>('conversations.create', {
      botId: bot.id,
      visibility: 'shared',
    });
    const sent = await invoke<{ messageId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: sharedSess.id,
      requestId: 'owner-shared-1',
      text: 'Owner secret preference',
    });
    await runtime.runs.wait(sent.runId);
    store.put('memories', {
      id: 'mem-owner-1',
      botId: bot.id,
      status: 'active',
      tier: 'essential',
      text: 'Owner prefers concise release notes and dark stone UI.',
      sourceRefs: [sent.messageId],
      createdAt: Date.now(),
    });

    // Non-owner calls conversations.context -> must not leak owner memory tokens or workspace docs.
    const ownerCtx = await invoke<{ categories: { memory: number; system: number } }>('conversations.context', {
      botId: bot.id,
      sessionId: sharedSess.id,
    });
    const memberCtx = await invoke<{ categories: { memory: number; system: number } }>('conversations.context', {
      botId: bot.id,
      sessionId: sharedSess.id,
      origin: { kind: 'remote_mobile', principalId: sharedMember.id },
    });
    assert.ok(ownerCtx.categories.memory > 0, 'owner context should reflect essential memories');
    assert.equal(memberCtx.categories.memory, 0, 'non-owner without memoryAccess must see zero memory tokens');
    assert.ok(
      memberCtx.categories.system < ownerCtx.categories.system,
      'non-owner without workspaceBrowseAndDiff must not include owner workspace instructions',
    );

    // Non-owner calls editAndResend in shared session -> owner memory must remain intact!
    const memberEdit = await invoke<{ runId: string }>('conversations.editAndResend', {
      botId: bot.id,
      sessionId: sharedSess.id,
      messageId: sent.messageId,
      requestId: 'member-edit-shared',
      text: 'Member edits message',
      origin: { kind: 'remote_mobile', principalId: sharedMember.id },
    });
    await runtime.runs.wait(memberEdit.runId);
    assert.ok(
      store.get('memories', 'mem-owner-1'),
      'non-owner without memory write privilege must never invalidate owner long-term memories',
    );
  } finally {
    await cleanup();
    rmSync(wsDir, { recursive: true, force: true });
  }
});
