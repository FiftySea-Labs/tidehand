import { createSignal } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatTurnErrorCard } from '../../src/renderer/shared/execution/ChatTurnErrorCard';
import { EmbeddedBotChatPane } from '../../src/renderer/features/bots/EmbeddedBotChatPane';
import { refreshHostScopes } from '../../src/renderer/app/host';
import { isFailedDisplayRun, isSupersededSteerRun, type Run } from '../../src/shared/host';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

function makeFailedRun(overrides: Partial<Run> = {}): Run {
  return {
    id: 'run-err-1',
    version: 1,
    status: 'failed',
    lastSeq: 1,
    text: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    request: {
      requestId: 'req-err-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
    },
    error: 'MODEL_AUTH_FAILED',
    errorDetail: {
      errRef: 'ERR-401-AUTH',
      protocolMessage: 'Invalid API key provided',
      stderrTail: ['HTTP 401 Unauthorized'],
    },
    actualModel: {
      connectionId: 'conn-1',
      connectionName: 'OpenAI',
      modelId: 'gpt-5',
      harness: 'direct',
    },
    timing: {
      durationMs: 420,
    },
    ...overrides,
  };
}

describe('ChatTurnErrorCard', () => {
  let view: RenderedView | undefined;
  let originalClipboard: PropertyDescriptor | undefined;
  let clipboardPatched = false;

  afterEach(() => {
    view?.unmount();
    view = undefined;
    if (clipboardPatched) {
      if (originalClipboard) {
        Object.defineProperty(navigator, 'clipboard', originalClipboard);
      } else {
        delete (navigator as unknown as { clipboard?: unknown }).clipboard;
      }
      clipboardPatched = false;
      originalClipboard = undefined;
    }
  });

  it('keeps the original unanswered prompt retryable after local dismissal, host refresh and restore', async () => {
    const bot = { id: 'bot-1', name: 'Helper', version: 1, role: 'Helper', archived: false, updatedAt: 1 };
    const initial = makeFailedRun({ error: 'MODEL_PROTOCOL_TIMEOUT' });
    const [run, setRun] = createSignal<Run | undefined>(initial);
    const sessionRuns = vi
      .fn<() => unknown>()
      .mockReturnValueOnce({})
      .mockReturnValue([{ ...initial, errorDismissed: true }]);
    const user = { id: 'msg-1', seq: 1, role: 'user', text: 'Check the design', runId: initial.id, createdAt: 1 };
    const retryRequest = vi
      .fn()
      .mockRejectedValueOnce(new Error('HOST_OFFLINE'))
      .mockResolvedValueOnce({ runId: 'retry-2' });
    view = renderWithProviders(
      () => <EmbeddedBotChatPane bot={bot} sessionId="sess-1" runs={run() ? [run()!] : []} />,
      {
        language: 'zh-CN',
        handlers: {
          'conversations.list': () => [{ id: 'sess-1', botId: bot.id, title: 'Chat', updatedAt: 1 }],
          'conversations.page': () => ({ items: [user] }),
          'conversations.retry': retryRequest,
          'runs.list': sessionRuns,
          'turnChanges.list': () => [],
          'controlActions.list': () => [],
          'attention.list': () => [],
          'models.list': () => ({ connections: [], models: [], routes: [] }),
        },
      },
    );
    await flushUi();
    const { container, bridge } = view;
    const row = () => container.querySelector('.chat-dismissed-reply');
    const retry = () => row()?.querySelector('button');
    expect(row()).toBeNull();
    container.querySelector<HTMLButtonElement>('.chat-error-dismiss')!.click();
    await flushUi();
    expect(container.querySelector('.chat-error-card')).toBeNull();
    expect(row()?.textContent).toBe('回复失败·重试');
    expect(bridge.calls.filter((call) => call.action === 'inbox.dismiss')).toHaveLength(1);
    expect(retryRequest).not.toHaveBeenCalled();
    setRun({ ...initial, errorDismissed: true });
    await flushUi();
    retry()!.click();
    retry()!.click();
    await flushUi();
    expect(retryRequest).toHaveBeenCalledTimes(1);
    expect(retryRequest).toHaveBeenCalledWith(expect.objectContaining({ botId: bot.id, runId: initial.id }));
    expect(retry()?.disabled).toBe(false);
    retry()!.click();
    await flushUi();
    expect(retryRequest).toHaveBeenCalledTimes(2);
    setRun({ ...initial, id: 'retry-2', status: 'succeeded', error: undefined });
    await flushUi();
    expect(row()).toBeNull();
    setRun({ ...initial, errorDismissed: true });
    await flushUi();
    expect(row()).not.toBeNull();
    setRun(initial);
    await flushUi();
    expect(row()).toBeNull();
    expect(container.querySelector('.chat-error-card')).not.toBeNull();
    setRun({ ...initial, errorDismissed: true, status: 'interrupted', error: 'REMOTE_PRIVILEGE_REQUIRED' });
    await flushUi();
    expect(row()?.textContent).toBe('回复已中断');
    expect(retry()).toBeNull();
    setRun({ ...initial, id: 'unrelated', errorDismissed: true });
    await flushUi();
    expect(row()).toBeNull();
    expect(sessionRuns).not.toHaveBeenCalled();
    setRun(undefined);
    await flushUi();
    expect(sessionRuns).toHaveBeenCalledWith(expect.objectContaining({ botId: bot.id, sessionId: 'sess-1' }));
    expect(row()).toBeNull();
    refreshHostScopes(['inbox_triage']);
    await flushUi();
    expect(row()?.textContent).toBe('回复失败·重试');
  });

  it('renders model settings CTA for model config errors and wires retry/edit/dismiss callbacks', async () => {
    const onRetry = vi.fn();
    const onEditAndResend = vi.fn();
    const onDismiss = vi.fn();

    view = renderWithProviders(() => (
      <ChatTurnErrorCard
        run={makeFailedRun()}
        onRetry={onRetry}
        onEditAndResend={onEditAndResend}
        onDismiss={onDismiss}
      />
    ));
    await flushUi();

    const alert = view.container.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();

    const modelSettingsLink = view.container.querySelector('a.chat-error-btn.is-primary') as HTMLAnchorElement | null;
    expect(modelSettingsLink).not.toBeNull();
    expect(modelSettingsLink?.getAttribute('href')).toContain('settings/models');

    const buttons = Array.from(view.container.querySelectorAll('button'));
    const retryBtn = buttons.find((btn) => btn.textContent?.includes('Retry'));
    const editBtn = buttons.find((btn) => btn.textContent?.includes('Edit'));
    const dismissBtn = view.container.querySelector('button.chat-error-dismiss') as HTMLButtonElement | null;

    expect(retryBtn).toBeDefined();
    expect(editBtn).toBeDefined();
    expect(dismissBtn).not.toBeNull();

    retryBtn?.click();
    editBtn?.click();
    dismissBtn?.click();

    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onEditAndResend).toHaveBeenCalledTimes(1);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('toggles technical details disclosure, auto-collapses when run.id changes, and copies diagnostic summary', async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>(async () => {});
    originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    clipboardPatched = true;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const [activeRun, setActiveRun] = createSignal(makeFailedRun({ id: 'run-err-1' }));
    view = renderWithProviders(() => <ChatTurnErrorCard run={activeRun()} />);
    await flushUi();

    const toggleBtn = view.container.querySelector('button.chat-error-disclosure-btn') as HTMLButtonElement;
    const collapse = view.container.querySelector('.chat-error-tech-collapse') as HTMLElement;

    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');
    expect(collapse.classList.contains('is-open')).toBe(false);

    toggleBtn.click();
    await flushUi();

    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');
    expect(collapse.classList.contains('is-open')).toBe(true);
    expect(view.container.textContent).toContain('OpenAI · gpt-5');
    expect(view.container.textContent).toContain('ERR-401-AUTH');
    expect(view.container.textContent).toContain('HTTP 401 Unauthorized');

    const copyBtn = view.container.querySelector('button.chat-error-copy-btn') as HTMLButtonElement;
    copyBtn.click();
    await flushUi();

    expect(writeText).toHaveBeenCalledTimes(1);
    expect(String(writeText.mock.calls[0]?.[0] ?? '')).toContain('MODEL_AUTH_FAILED');

    // Switching to another failed run must auto-collapse technical details.
    setActiveRun(makeFailedRun({ id: 'run-err-2' }));
    await flushUi();
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');
    expect(collapse.classList.contains('is-open')).toBe(false);
  });

  it('hides retry button for remote-restricted errors and supports zh-CN localization', async () => {
    const onRetry = vi.fn();
    view = renderWithProviders(
      () => (
        <ChatTurnErrorCard
          run={makeFailedRun({
            status: 'interrupted',
            error: 'REMOTE_HOST_ACTION_LOCAL_ONLY',
          })}
          onRetry={onRetry}
        />
      ),
      { language: 'zh-CN' },
    );
    await flushUi();

    expect(document.documentElement.lang).toBe('zh-CN');
    expect(document.title).toBe('搭把手');
    const retryButtons = Array.from(view.container.querySelectorAll('button.chat-error-btn')).filter((btn) =>
      btn.textContent?.includes('重试'),
    );
    expect(retryButtons).toHaveLength(0);
  });

  it('hides retry and edit-resend for scheduled failures and links directly to the schedule', async () => {
    const onRetry = vi.fn();
    const onEditAndResend = vi.fn();
    view = renderWithProviders(
      () => (
        <ChatTurnErrorCard
          run={makeFailedRun({
            id: 'run-sched-1',
            status: 'interrupted',
            error: 'EXECUTION_UNKNOWN',
            request: {
              requestId: 'req-sched-1',
              trigger: 'schedule',
              executor: { kind: 'bot', id: 'bot-1' },
              target: { sessionId: 'sess-sched-1' },
              origin: { scheduleId: 'sched-poem', sourceLabel: 'Morning Reading' },
            },
          })}
          onRetry={onRetry}
          onEditAndResend={onEditAndResend}
        />
      ),
      { language: 'zh-CN' },
    );
    await flushUi();

    const actionButtons = Array.from(view.container.querySelectorAll('button.chat-error-btn'));
    expect(actionButtons.some((btn) => btn.textContent?.includes('重试'))).toBe(false);
    expect(actionButtons.some((btn) => btn.textContent?.includes('编辑重发'))).toBe(false);

    const scheduleLink = Array.from(view.container.querySelectorAll('a.chat-error-btn')).find((link) =>
      link.textContent?.includes('查看定时任务'),
    ) as HTMLAnchorElement | undefined;
    expect(scheduleLink).toBeDefined();
    expect(scheduleLink?.getAttribute('href')).toContain('schedules/sched-poem');
  });

  it('renders actionable copy and sanitized detail for structured MODEL_TOOL_DENIED errors', async () => {
    view = renderWithProviders(
      () => (
        <ChatTurnErrorCard
          run={makeFailedRun({
            id: 'run-tool-denied-1',
            error: 'MODEL_TOOL_DENIED',
            errorDetail: {
              errRef: 'runtime/MODEL_TOOL_DENIED',
              reason: 'ACP_PERMISSION_REJECTED',
              protocolMessage: 'ACP_PERMISSION_REJECTED: run_command (data_root_protected)',
              toolDenial: {
                code: 'data_root_protected',
                toolName: 'run_command',
                kind: 'execute',
              },
            },
          })}
          onRetry={vi.fn()}
        />
      ),
      { language: 'zh-CN' },
    );
    await flushUi();

    expect(view.container.textContent).toContain('受保护的内部应用数据');
    const toggleBtn = view.container.querySelector('button.chat-error-disclosure-btn') as HTMLButtonElement;
    toggleBtn.click();
    await flushUi();
    expect(view.container.textContent).toContain('ACP_PERMISSION_REJECTED: run_command (data_root_protected)');
  });

  it('hides retry, edit-resend, and schedule link for proactive failures', async () => {
    view = renderWithProviders(() => (
      <ChatTurnErrorCard
        run={makeFailedRun({
          id: 'run-proactive-1',
          status: 'failed',
          error: 'EXECUTION_UNKNOWN',
          request: {
            requestId: 'req-proactive-1',
            trigger: 'proactive',
            executor: { kind: 'bot', id: 'bot-1' },
            target: { sessionId: 'sess-1' },
          },
        })}
        onRetry={vi.fn()}
        onEditAndResend={vi.fn()}
      />
    ));
    await flushUi();

    expect(view.container.querySelectorAll('button.chat-error-btn')).toHaveLength(0);
    expect(view.container.querySelectorAll('a.chat-error-btn')).toHaveLength(0);
  });

  it('never classifies steered placeholder or cancelled runs as displayable failed turns', () => {
    const legacySteered = makeFailedRun({
      id: 'run-steered-legacy',
      status: 'cancelled',
      error: 'STEERED_INTO_ACTIVE',
    });
    const newSteered = makeFailedRun({
      id: 'run-steered-new',
      status: 'cancelled',
      error: undefined,
      steeredIntoRunId: 'run-active-1',
    });
    const userCancelled = makeFailedRun({
      id: 'run-cancelled-1',
      status: 'cancelled',
      error: 'RUN_CANCELLED',
    });
    const realFailed = makeFailedRun({
      id: 'run-real-fail',
      status: 'failed',
      error: 'MODEL_PROVIDER_FAILED',
    });
    const realInterrupted = makeFailedRun({
      id: 'run-real-int',
      status: 'interrupted',
      error: 'EXECUTION_UNKNOWN',
    });

    expect(isSupersededSteerRun(legacySteered)).toBe(true);
    expect(isSupersededSteerRun(newSteered)).toBe(true);
    expect(isSupersededSteerRun(userCancelled)).toBe(false);
    expect(isSupersededSteerRun(realFailed)).toBe(false);

    expect(isFailedDisplayRun(legacySteered)).toBe(false);
    expect(isFailedDisplayRun(newSteered)).toBe(false);
    expect(isFailedDisplayRun(userCancelled)).toBe(false);
    expect(isFailedDisplayRun(realFailed)).toBe(true);
    expect(isFailedDisplayRun(realInterrupted)).toBe(true);
    expect(isFailedDisplayRun({ ...realFailed, errorDismissed: true })).toBe(false);
  });
});
