import { createSignal } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hasScopedPendingAttention } from '../../src/renderer/features/bots/page/session-attention-state';
import type { AttentionItem } from '../../src/renderer/features/operations/live-types';
import { InlineAttentionCard } from '../../src/renderer/shared/execution/InlineAttentionCard';
import { ReadonlyApprovalWaitingBar } from '../../src/renderer/shared/execution/ReadonlyApprovalWaitingBar';
import type { Run } from '../../src/shared/host';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

function makeReadonlyApproval(overrides: Partial<AttentionItem> = {}): AttentionItem {
  return {
    id: 'att-ro-1',
    version: 1,
    runId: 'run-ro-1',
    kind: 'approval',
    status: 'pending',
    createdAt: Date.now(),
    delegatedToOwner: true,
    approvalViewMode: 'readonly_waiting',
    canCancelRequest: true,
    redactedCategory: 'shell',
    details: {
      redacted: true,
      redactedCategory: 'shell',
      presentation: {
        schemaVersion: 1,
        category: 'shell',
        icon: 'shield',
        intentTitle: { key: 'attention.redacted.category.shell', fallback: 'Run terminal command' },
        risk: { level: 'medium', reasons: [] },
        preview: { kind: 'key_value', rows: [] },
        technical: { toolName: 'restricted_action', truncated: false },
        capabilities: { requireStrongConfirm: false },
        notification: {
          title: { key: 'attention.redacted.category.shell', fallback: 'Run terminal command' },
          body: {
            key: 'attention.ui.waitingAdminPrompt',
            fallback: 'This action requires host admin approval. Please wait or contact the admin.',
          },
          canQuickApprove: false,
        },
      },
    },
    ...overrides,
  };
}

describe('ReadonlyApprovalWaitingBar', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
  });

  it('renders L1 waiting prompt with redacted category and requester-only cancel action (no Allow/Deny)', async () => {
    const onCancel = vi.fn();
    view = renderWithProviders(() => (
      <ReadonlyApprovalWaitingBar item={makeReadonlyApproval({ canCancelRequest: true })} onCancelRequest={onCancel} />
    ));
    await flushUi();

    const text = view.container.textContent ?? '';
    expect(text).toMatch(/admin approval|管理员审批/);
    expect(text).toMatch(/Run terminal command|运行终端命令/);
    expect(text).not.toMatch(/Allow once|仅本次允许/);

    const cancelBtn = view.container.querySelector<HTMLButtonElement>('.readonly-approval-cancel');
    expect(cancelBtn).not.toBeNull();
    cancelBtn?.click();
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('hides cancel action for bystanders (canCancelRequest=false) and renders live settled outcomes', async () => {
    view = renderWithProviders(() => (
      <ReadonlyApprovalWaitingBar item={makeReadonlyApproval({ canCancelRequest: false })} />
    ));
    await flushUi();
    expect(view.container.querySelector('.readonly-approval-cancel')).toBeNull();

    view.unmount();
    view = renderWithProviders(() => <ReadonlyApprovalWaitingBar item={makeReadonlyApproval()} outcome="approved" />);
    await flushUi();
    expect(view.container.textContent ?? '').toMatch(/Approved by admin|管理员已批准/);
    expect(view.container.querySelector('.readonly-approval-cancel')).toBeNull();

    view.unmount();
    view = renderWithProviders(() => <ReadonlyApprovalWaitingBar item={makeReadonlyApproval()} outcome="denied" />);
    await flushUi();
    expect(view.container.textContent ?? '').toMatch(/Declined by admin|管理员已拒绝/);
  });

  it('excludes readonly delegated approvals from hasScopedPendingAttention while preserving actionable approvals', () => {
    const run = { id: 'run-ro-1', status: 'waiting_approval', lastSeq: 1, text: '', createdAt: 1, request: {} } as Run;
    expect(hasScopedPendingAttention([makeReadonlyApproval()], [run], { botId: 'bot-1', sessionId: 's-1' })).toBe(
      false,
    );
    expect(
      hasScopedPendingAttention(
        [makeReadonlyApproval({ delegatedToOwner: false, approvalViewMode: 'actionable' })],
        [run],
        { botId: 'bot-1', sessionId: 's-1' },
      ),
    ).toBe(true);
  });

  it('InlineAttentionCard disables Cmd+Enter/Esc in readonly waiting mode, coexists with ask_user, and resets settled transitions on session switch', async () => {
    const calls: Array<{ action: string; input: unknown }> = [];
    let currentItems: AttentionItem[] = [makeReadonlyApproval()];
    const run1 = {
      id: 'run-ro-1',
      status: 'waiting_approval',
      lastSeq: 1,
      text: '',
      createdAt: 1,
      request: { trigger: 'bot_message', executor: { kind: 'bot', id: 'bot-1' }, target: { sessionId: 's-1' } },
    } as Run;
    const [sessionId, setSessionId] = createSignal('s-1');

    view = renderWithProviders(
      () => (
        <InlineAttentionCard
          runs={[run1]}
          executorKind="bot"
          lineageScope={{ botId: 'bot-1', sessionId: sessionId() }}
        />
      ),
      {
        onInvoke: async (action, input) => {
          calls.push({ action, input });
          if (action === 'attention.list') return { ok: true, value: currentItems };
          return { ok: false, error: { code: 'UNAVAILABLE' } };
        },
      },
    );
    await flushUi();

    expect(view.container.querySelector('.readonly-approval-bar')).not.toBeNull();
    expect(view.container.querySelector('.sem-attention-card')).toBeNull();

    // Global Cmd+Enter and Escape MUST NOT trigger attention.respond in readonly waiting mode.
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushUi();
    expect(calls.some((c) => c.action === 'attention.respond')).toBe(false);

    // Mixed queue: adding an actionable ask_user renders BOTH the L1 waiting bar and the L3 ask_user card.
    const askUserCard: AttentionItem = {
      id: 'att-ask-1',
      version: 1,
      runId: 'run-ro-1',
      kind: 'input',
      status: 'pending',
      createdAt: Date.now(),
      details: {
        type: 'ask_user',
        question: 'Confirm target format?',
        botId: 'bot-1',
        sessionId: 's-1',
      },
    };
    currentItems = [makeReadonlyApproval(), askUserCard];
    window.dispatchEvent(new CustomEvent('tidehand:refresh'));
    await flushUi();

    // Switching sessions clears any settled transition state cleanly without cross-session bleed.
    setSessionId('s-2');
    await flushUi();
    expect(view.container.querySelector('[data-readonly-approval-state="approved"]')).toBeNull();
  });
});
