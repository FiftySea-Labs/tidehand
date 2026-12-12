import { afterEach, describe, expect, it } from 'vitest';
import { MessageItem } from '../../src/renderer/features/bots/MessageItem';
import type { ConversationMessage } from '../../src/renderer/features/bots/live-types';
import { ChatTurnErrorCard } from '../../src/renderer/shared/execution/ChatTurnErrorCard';
import type { Run } from '../../src/shared/host';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

describe('Delegation card & ChatTurnErrorCard wrapped cutoff attribution', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
  });

  it('renders localized root-cause-preserving copy on delegation_result cards instead of bare EXECUTION_UNKNOWN', async () => {
    const msg: ConversationMessage = {
      id: 'msg-del-1',
      seq: 5,
      role: 'system',
      text: '[Minecraft Helper · interrupted] EXECUTION_UNKNOWN',
      createdAt: Date.now(),
      kind: 'delegation_result',
      delegation: {
        taskId: 'task_1',
        childRunId: 'run-child-1',
        targetBotId: 'bot-mc',
        targetBotName: 'Minecraft Helper',
        status: 'interrupted',
        requestSummary: 'Back up world and upload to Notion',
        durationMs: 410_355,
        error: 'EXECUTION_UNKNOWN',
        needsVerification: true,
        errorDetail: {
          errRef: 'runtime/EXECUTION_UNKNOWN',
          reason: 'MODEL_TOOL_LOOP_DETECTED',
          toolLoop: {
            kind: 'contract',
            count: 3,
            toolName: 'mcp_6e842e3215eb1f4ffcbd8767444ff85a',
            toolLabel: 'Notion · notion-create-file-upload',
          },
        },
      },
    };

    view = renderWithProviders(() => (
      <MessageItem
        message={msg}
        bot={{ id: 'bot-adou', name: 'Adou', role: 'Coordinator', archived: false, version: 1, updatedAt: Date.now() }}
        onReply={() => {}}
        onFork={() => {}}
        onRetry={() => {}}
        onEditResend={() => {}}
        onDelete={() => {}}
        onPreviewAttachment={() => {}}
      />
    ));
    await flushUi();

    const body = view.container.querySelector('.delegation-result-body')?.textContent ?? '';
    expect(body).toContain('Notion · notion-create-file-upload');
    expect(body).toContain('3 times');
    expect(body).toMatch(/verify before retrying/i);
    expect(body).not.toBe('EXECUTION_UNKNOWN');
  });

  it('renders wrapped tool-loop root cause and structured diagnostic details on ChatTurnErrorCard', async () => {
    const run: Run = {
      id: 'run-err-1',
      status: 'interrupted',
      lastSeq: 12,
      text: '',
      createdAt: Date.now(),
      request: {
        requestId: 'req-err-1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-mc' },
        target: { sessionId: 'sess-1' },
      },
      error: 'EXECUTION_UNKNOWN',
      needsVerification: true,
      errorDetail: {
        errRef: 'runtime/EXECUTION_UNKNOWN',
        reason: 'MODEL_TOOL_LOOP_DETECTED',
        toolLoop: {
          kind: 'contract',
          count: 3,
          toolName: 'mcp_6e842e3215eb1f4ffcbd8767444ff85a',
          toolLabel: 'Notion · notion-create-file-upload',
        },
      },
    };

    view = renderWithProviders(() => <ChatTurnErrorCard run={run} />);
    await flushUi();

    const primaryText = view.container.textContent ?? '';
    expect(primaryText).toContain('Notion · notion-create-file-upload');
    expect(primaryText).toMatch(/verify before retrying/i);

    const detailsToggle = view.container.querySelector('.chat-error-disclosure-btn') as HTMLButtonElement | null;
    expect(detailsToggle).not.toBeNull();
    detailsToggle?.click();
    await flushUi();

    const detailsText = view.container.querySelector('.chat-error-tech-lines')?.textContent ?? '';
    expect(detailsText).toContain('MODEL_TOOL_LOOP_DETECTED');
    expect(detailsText).toContain('contract ×3 · Notion · notion-create-file-upload');
  });
});
