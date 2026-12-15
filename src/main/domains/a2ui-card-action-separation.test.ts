import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildA2uiSurface,
  formatA2uiActionMessage,
  resolveA2uiSurfaceSubmission,
  type MessageCardActionMeta,
} from '@tidehand/remote-protocol';
import type { Execution, ExecutionResult, Models, PromptMessage, Run } from '../../shared/host';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createDomains } from './index';
import { compileInteractiveCard } from '../policy/interactive-card';
import type { Message } from './bots';
import { enrichBotsList, enrichGroupChatsList } from './entity-list-enrichment';

function makeHarness(dir: string, executor: (execution: Execution) => Promise<ExecutionResult>) {
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, dir);
  const models: Models = {
    handlers: {},
    execute: executor,
    steerCapability: () => 'queue-only',
  };
  runtime.configure(domains, models);
  runtime.resume();
  return {
    store,
    runtime,
    domains,
    async cleanup() {
      await runtime.shutdown();
      await domains.close();
      store.close();
    },
  };
}

async function waitRunTerminal(runtime: ReturnType<typeof createRuntime>, runId: string): Promise<Run> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const run = runtime.runs.get(runId);
    if (run && ['succeeded', 'failed', 'cancelled', 'interrupted', 'partial'].includes(run.status)) {
      return run;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Run ${runId} did not finish in time`);
}

test('A2UI cardAction separates clean user display from structured LLM context across BOT turns, replay, fork, edit, export, and sidebar preview', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-card-action-sep-'));
  const capturedPrompts: PromptMessage[][] = [];
  const harness = makeHarness(dir, async (execution) => {
    capturedPrompts.push(execution.prepared.messages.map((m) => ({ ...m })));
    return { status: 'succeeded', text: `Ack turn ${capturedPrompts.length}` };
  });

  try {
    const bot = harness.domains.handlers['bots.save']({
      name: 'Planner',
      role: 'Assistant',
    }) as { id: string; updatedAt: number };

    const compiled = compileInteractiveCard({
      title: '续费确认',
      fields: [
        {
          id: 'mode',
          type: 'single_select',
          label: '续费周期',
          defaultValue: 'renew',
          options: [
            { value: 'renew', label: '自动续费' },
            { value: 'manual', label: '手动续费' },
          ],
        },
      ],
      actions: [
        { id: 'confirm', label: '确认续费', style: 'primary' },
        { id: 'skip', label: '跳过', style: 'secondary' },
      ],
    });

    const surface = buildA2uiSurface(compiled.block.messages, compiled.block.surfaceId);
    const confirmBtn = surface.components.get('action-confirm')!;
    const submission = resolveA2uiSurfaceSubmission({
      surface,
      buttonNode: confirmBtn,
      actionSpec: confirmBtn.props.action as Record<string, unknown>,
      sourceComponentId: confirmBtn.id,
      model: { fields: { mode: ['renew'] } },
      options: { locale: 'zh-CN' },
    });

    // 1. Send card action with clean displayText + structured cardAction metadata.
    const sent = harness.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'card-act-1',
      text: submission.displayText,
      cardAction: submission.cardAction,
    }) as { sessionId: string; messageId: string; runId: string };

    const run1 = await waitRunTerminal(harness.runtime, sent.runId);
    assert.equal(run1.status, 'succeeded');

    // Stored message has clean human text (no JSON) and persisted `cardAction`.
    const storedMsg = harness.store.get<Message>('messages', sent.messageId);
    assert.ok(storedMsg);
    assert.equal(storedMsg.text, '确认续费\n续费周期：自动续费');
    assert.ok(!storedMsg.text.includes('[A2UI Action]'));
    assert.ok(!storedMsg.text.includes('```json'));
    assert.equal(storedMsg.cardAction?.actionName, 'confirm');
    assert.equal(storedMsg.cardAction?.actionLabel, '确认续费');
    assert.deepEqual(storedMsg.cardAction?.context, { mode: ['renew'] });

    // Current turn LLM prompt includes both readable text and `<card_action>` structured context.
    const turn1UserMsg = capturedPrompts[0]?.find((m) => m.role === 'user');
    assert.ok(turn1UserMsg);
    assert.ok(turn1UserMsg.content.includes('确认续费\n续费周期：自动续费'));
    assert.ok(turn1UserMsg.content.includes('<card_action '));
    assert.ok(turn1UserMsg.content.includes('name="confirm"'));
    assert.ok(turn1UserMsg.content.includes('{"mode":["renew"]}'));

    // 2. Follow-up turn replays turn 1 user message with identical `<card_action>` prompt content.
    const sent2 = harness.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: sent.sessionId,
      requestId: 'card-act-2',
      text: '好的，继续吧',
      replyToMessageId: sent.messageId,
    }) as { sessionId: string; messageId: string; runId: string };
    const run2 = await waitRunTerminal(harness.runtime, sent2.runId);
    assert.equal(run2.status, 'succeeded');

    const turn2PriorUser = capturedPrompts[1]?.filter((m) => m.role === 'user')[0];
    assert.equal(turn2PriorUser?.content, turn1UserMsg.content);

    // Reply quote preview uses clean single-line summary without JSON.
    const storedReplyMsg = harness.store.get<Message>('messages', sent2.messageId);
    assert.equal(storedReplyMsg?.replyPreview, '续费确认 · 确认续费 (续费周期: 自动续费)');

    // 3. Markdown export contains clean readable text without raw JSON.
    const exported = harness.domains.handlers['conversations.exportMarkdown']({
      botId: bot.id,
      sessionId: sent.sessionId,
    }) as { markdown: string };
    assert.ok(exported.markdown.includes('确认续费\n续费周期：自动续费'));
    assert.ok(!exported.markdown.includes('[A2UI Action]'));

    // 4. Fork preserves `cardAction`.
    const forked = harness.domains.handlers['conversations.fork']({
      botId: bot.id,
      sessionId: sent.sessionId,
      fromMessageId: sent.messageId,
    }) as { id: string };
    const forkedPage = harness.domains.handlers['conversations.page']({
      botId: bot.id,
      sessionId: forked.id,
    }) as { items: Message[] };
    const forkedCardMsg = forkedPage.items.find((m) => m.role === 'user');
    assert.equal(forkedCardMsg?.cardAction?.actionName, 'confirm');

    // 5. Edit & resend clears stale `cardAction` metadata.
    const edited = harness.domains.handlers['conversations.editAndResend']({
      botId: bot.id,
      sessionId: forked.id,
      messageId: forkedCardMsg!.id,
      text: '改成手动续费',
      requestId: 'edit-card-1',
    }) as { runId: string };
    await waitRunTerminal(harness.runtime, edited.runId);
    const afterEdit = harness.store.get<Message>('messages', forkedCardMsg!.id);
    assert.equal(afterEdit?.text, '改成手动续费');
    assert.equal(afterEdit?.cardAction, undefined);

    // 6. Sidebar preview cleans both new `cardAction` messages and legacy `[A2UI Action]` JSON messages.
    const bot2 = harness.domains.handlers['bots.save']({
      name: 'LegacyBot',
      role: 'Assistant',
    }) as { id: string; updatedAt: number };
    const legacyPayload = formatA2uiActionMessage('skip', {
      name: 'skip',
      surfaceId: 'card-legacy1',
      sourceComponentId: 'action-skip',
      timestamp: '2026-12-15T00:00:00.000Z',
      context: {},
    });
    const legacySent = harness.domains.handlers['conversations.send']({
      botId: bot2.id,
      requestId: 'legacy-1',
      text: legacyPayload,
    }) as { sessionId: string; messageId: string; runId: string };
    await waitRunTerminal(harness.runtime, legacySent.runId);

    // Insert a newer user cardAction message on `bot` so it is the latest message for preview check.
    const skipCardAction: MessageCardActionMeta = {
      version: 1,
      kind: 'a2ui',
      surfaceId: compiled.block.surfaceId,
      sourceComponentId: 'action-skip',
      actionName: 'skip',
      actionLabel: '跳过',
      cardTitle: '清理过期会话',
    };
    const skipSent = harness.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: sent.sessionId,
      requestId: 'card-act-3',
      text: '跳过',
      cardAction: skipCardAction,
    }) as { messageId: string; runId: string };
    // Check preview while user message is latest (before assistant settles) or via direct user-latest check.
    const enrichedBeforeAssistant = enrichBotsList(harness.store, [bot, bot2]);
    const botPreview = enrichedBeforeAssistant.find((b) => b.id === bot.id)?.lastMessagePreview;
    assert.equal(botPreview, '清理过期会话 · 跳过');
    await waitRunTerminal(harness.runtime, skipSent.runId);

    // Quote reply to legacy `[A2UI Action]` message also strips JSON cleanly.
    const quoteLegacy = harness.domains.handlers['conversations.send']({
      botId: bot2.id,
      sessionId: legacySent.sessionId,
      requestId: 'quote-legacy-1',
      text: '再确认一下',
      replyToMessageId: legacySent.messageId,
    }) as { messageId: string; runId: string };
    await waitRunTerminal(harness.runtime, quoteLegacy.runId);
    const quoteLegacyMsg = harness.store.get<Message>('messages', quoteLegacy.messageId);
    assert.ok(quoteLegacyMsg?.replyPreview && !quoteLegacyMsg.replyPreview.includes('{'));
    assert.equal(quoteLegacyMsg.replyPreview, 'Skip');

    // 6b. Search endpoints (`conversations.search`, `search.global`) must never false-match
    // legacy `[A2UI Action]` JSON keys (`surfaceId` / `sourceComponentId`) and must sanitize snippets.
    const convSearchFalsePos = harness.domains.handlers['conversations.search']({
      botId: bot2.id,
      query: 'surfaceId',
    }) as Array<{ message?: Message }>;
    assert.equal(
      convSearchFalsePos.some((hit) => hit.message?.id === legacySent.messageId),
      false,
      'conversations.search must not false-match legacy JSON key surfaceId',
    );
    const convSearchValid = harness.domains.handlers['conversations.search']({
      botId: bot2.id,
      query: 'Skip',
    }) as Array<{ message?: Message }>;
    const legacyHit = convSearchValid.find((hit) => hit.message?.id === legacySent.messageId);
    assert.ok(legacyHit?.message);
    assert.equal(legacyHit.message.text, 'Skip');
    assert.ok(!legacyHit.message.text.includes('{'));

    const globalSearchFalsePos = harness.domains.handlers['search.global']({
      query: 'surfaceId',
    }) as { items: Array<{ messageId?: string; snippet: string }> };
    assert.equal(
      globalSearchFalsePos.items.some((hit) => hit.messageId === legacySent.messageId),
      false,
      'search.global must not false-match legacy JSON key surfaceId',
    );
    const globalSearchValid = harness.domains.handlers['search.global']({
      query: 'Skip',
    }) as { items: Array<{ messageId?: string; snippet: string }> };
    const globalLegacyHit = globalSearchValid.items.find((hit) => hit.messageId === legacySent.messageId);
    assert.ok(globalLegacyHit);
    assert.ok(!globalLegacyHit.snippet.includes('{') && !globalLegacyHit.snippet.includes('[A2UI Action]'));

    // 7. Group Chat supports `cardAction` persistence, prompt formatting, and clean list preview.
    const gc = harness.domains.handlers['groupChats.save']({
      name: 'Ops Room',
      memberBotIds: [bot.id, bot2.id],
      leadBotId: bot.id,
    }) as { id: string; updatedAt: number };
    const gcSent = harness.domains.handlers['groupChats.send']({
      groupChatId: gc.id,
      requestId: 'gc-card-1',
      text: '跳过',
      cardAction: skipCardAction,
    }) as { groupSessionId: string; messageId: string; runIds: string[] };
    const enrichedGc = enrichGroupChatsList(harness.store, [gc]);
    assert.equal(enrichedGc[0]?.lastMessagePreview, '清理过期会话 · 跳过');
    for (const rid of gcSent.runIds) {
      await waitRunTerminal(harness.runtime, rid);
    }
    const groupTriggerPrompt = capturedPrompts[capturedPrompts.length - 1] ?? [];
    assert.ok(
      groupTriggerPrompt.some(
        (m) =>
          m.content.includes('Latest request to respond to:\n跳过') &&
          m.content.includes(`<card_action surface="${skipCardAction.surfaceId}" component="action-skip" name="skip"`),
      ),
      `expected <card_action name="skip"> on group trigger turn, got: ${groupTriggerPrompt.map((m) => m.content).join('\n---\n')}`,
    );
    const gcFollowup = harness.domains.handlers['groupChats.send']({
      groupChatId: gc.id,
      groupSessionId: gcSent.groupSessionId,
      requestId: 'gc-card-2',
      text: '确认结果',
    }) as { runIds: string[] };
    for (const rid of gcFollowup.runIds) {
      await waitRunTerminal(harness.runtime, rid);
    }
    const groupReplayPrompt = capturedPrompts[capturedPrompts.length - 1] ?? [];
    assert.ok(
      groupReplayPrompt.some(
        (m) =>
          m.content.includes('<group_transcript>') &&
          m.content.includes('<card_action ') &&
          m.content.includes('name=\\"skip\\"'),
      ),
      `expected escaped <card_action name="skip"> inside group history JSONL replay, got: ${groupReplayPrompt.map((m) => m.content).join('\n---\n')}`,
    );
  } finally {
    await harness.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});
