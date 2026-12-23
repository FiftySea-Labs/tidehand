import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AttentionItem } from '../../src/renderer/features/operations/live-types';
import { ReadonlyApprovalWaitingBar } from '../../src/renderer/shared/execution/ReadonlyApprovalWaitingBar';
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
});
