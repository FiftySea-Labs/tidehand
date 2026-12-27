import { formatA2uiActionMessage, type A2uiUserAction, type MessageCardActionMeta } from '@tidehand/remote-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { findBotTranscriptMatches } from '../../src/renderer/features/bots/page/bot-page-actions';
import { A2uiCard } from '../../src/renderer/shared/execution/A2uiCard';
import { CardActionUserBubble } from '../../src/renderer/shared/execution/CardActionUserBubble';
import type { A2uiSurfaceBlock } from '../../src/shared/host';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

function makeFormBlock(overrides: Partial<A2uiSurfaceBlock> = {}): A2uiSurfaceBlock {
  return {
    kind: 'a2ui',
    id: 'block-a2ui-1',
    surfaceId: 'deploy-config',
    messages: [
      {
        surfaceUpdate: {
          surfaceId: 'deploy-config',
          title: 'Release Checklist',
          components: [
            {
              id: 'root',
              component: {
                Column: {
                  children: { explicitList: ['title', 'branch', 'env', 'confirm', 'submit'] },
                },
              },
            },
            {
              id: 'title',
              component: {
                Text: { text: { literalString: 'Configure release target' }, usageHint: 'h2' },
              },
            },
            {
              id: 'branch',
              component: {
                TextField: {
                  label: { literalString: 'Release branch' },
                  text: { path: '/fields/branch' },
                  required: true,
                },
              },
            },
            {
              id: 'env',
              component: {
                MultipleChoice: {
                  label: { literalString: 'Environment' },
                  selections: { path: '/fields/env' },
                  options: [
                    { value: 'staging', label: { literalString: 'Staging' } },
                    { value: 'prod', label: { literalString: 'Production' } },
                  ],
                },
              },
            },
            {
              id: 'confirm',
              component: {
                CheckBox: {
                  label: { literalString: 'Notify team channel' },
                  value: { path: '/fields/notify' },
                },
              },
            },
            {
              id: 'submit',
              component: {
                Button: {
                  label: { literalString: 'Confirm release' },
                  primary: true,
                  validates: true,
                  action: {
                    name: 'confirm_release',
                    context: [
                      { key: 'branch', value: { path: '/fields/branch' } },
                      { key: 'env', value: { path: '/fields/env' } },
                      { key: 'notify', value: { path: '/fields/notify' } },
                    ],
                  },
                },
              },
            },
          ],
        },
      },
      {
        beginRendering: {
          surfaceId: 'deploy-config',
          root: 'root',
        },
      },
    ],
    ...overrides,
  };
}

describe('A2uiCard', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
  });

  it('validates required fields before submission and locks inputs after successful action', async () => {
    const onAction = vi.fn<
      (action: A2uiUserAction, summary: string, blockId: string, cardAction?: MessageCardActionMeta) => Promise<void>
    >(async () => {});
    view = renderWithProviders(() => <A2uiCard block={makeFormBlock()} onAction={onAction} />);
    await flushUi();

    const submitBtn = view.container.querySelector('button.a2ui-btn.is-primary') as HTMLButtonElement;
    expect(submitBtn).not.toBeNull();

    // Clicking submit with empty required field shows validation alert and blocks onAction.
    submitBtn.click();
    await flushUi();

    expect(onAction).not.toHaveBeenCalled();
    const errorBanner = view.container.querySelector('p.a2ui-error[role="alert"]');
    expect(errorBanner?.textContent).toContain('Release branch');

    // Fill TextField, select Choice chip, toggle CheckBox, then submit.
    const textInput = view.container.querySelector('input[type="text"]') as HTMLInputElement;
    textInput.value = 'release/0.2.0';
    textInput.dispatchEvent(new Event('input', { bubbles: true }));

    const prodChip = Array.from(view.container.querySelectorAll('button.a2ui-choice-chip')).find((btn) =>
      btn.textContent?.includes('Production'),
    ) as HTMLButtonElement;
    prodChip.click();

    const checkbox = view.container.querySelector('input[type="checkbox"]') as HTMLInputElement;
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event('change', { bubbles: true }));
    await flushUi();

    submitBtn.click();
    await flushUi();

    expect(onAction).toHaveBeenCalledTimes(1);
    const [payload, summary, blockId, cardAction] = onAction.mock.calls[0]!;
    expect(payload.name).toBe('confirm_release');
    expect(payload.context).toEqual({
      branch: 'release/0.2.0',
      env: ['prod'],
      notify: true,
    });
    expect(summary).toBe(
      'Confirm release (Release branch: release/0.2.0, Environment: Production, Notify team channel: On)',
    );
    expect(blockId).toBe('block-a2ui-1');
    expect(cardAction?.cardTitle).toBe('Release Checklist');
    expect(cardAction?.actionLabel).toBe('Confirm release');
    expect(cardAction?.fields).toEqual([
      { id: 'branch', label: 'Release branch', valueText: 'release/0.2.0' },
      { id: 'env', label: 'Environment', valueText: 'Production' },
      { id: 'notify', label: 'Notify team channel', valueText: 'On' },
    ]);

    // Card transitions into calm collapsed L2 submitted state with readable button label.
    const cardEl = view.container.querySelector('.a2ui-card');
    expect(cardEl?.classList.contains('is-submitted')).toBe(true);
    expect(cardEl?.classList.contains('is-submitted-collapsed')).toBe(true);
    expect(view.container.querySelector('.a2ui-submitted-pill')?.textContent).toContain('Confirm release');
    expect(view.container.querySelector('.a2ui-card-body')).toBeNull();

    // Expanding details reveals the locked form values without allowing re-submission.
    const detailsToggle = view.container.querySelector('button.a2ui-details-toggle') as HTMLButtonElement;
    expect(detailsToggle).not.toBeNull();
    detailsToggle.click();
    await flushUi();

    expect(cardEl?.classList.contains('is-submitted-collapsed')).toBe(false);
    const expandedInput = view.container.querySelector('input[type="text"]') as HTMLInputElement;
    const expandedSubmit = view.container.querySelector('button.a2ui-btn.is-primary') as HTMLButtonElement;
    expect(expandedInput.disabled).toBe(true);
    expect(expandedSubmit.disabled).toBe(true);
  });

  it('renders A2UI v0.9 createSurface, updateComponents, and updateDataModel envelopes', async () => {
    const onAction = vi.fn<
      (action: A2uiUserAction, summary: string, blockId: string, cardAction?: MessageCardActionMeta) => Promise<void>
    >(async () => {});
    const v09Block: A2uiSurfaceBlock = {
      kind: 'a2ui',
      id: 'block-a2ui-v09',
      surfaceId: 'v09-surface',
      messages: [
        {
          createSurface: {
            surfaceId: 'v09-surface',
            title: 'Rollout Plan',
            root: 'root',
          },
        },
        {
          updateComponents: {
            surfaceId: 'v09-surface',
            components: [
              { id: 'root', component: 'Column', children: ['summary', 'tag', 'apply'] },
              { id: 'summary', component: 'Text', text: 'Verify rollout tag', usageHint: 'h2' },
              { id: 'tag', component: 'TextField', label: 'Tag', text: { path: '/release/tag' }, required: true },
              {
                id: 'apply',
                component: 'Button',
                label: 'Apply rollout',
                primary: true,
                validates: true,
                action: {
                  name: 'apply_rollout',
                  context: { tag: { path: '/release/tag' } },
                },
              },
            ],
          },
        },
        {
          updateDataModel: {
            surfaceId: 'v09-surface',
            path: '/release/tag',
            value: 'v0.9.1',
          },
        },
      ],
    };

    view = renderWithProviders(() => <A2uiCard block={v09Block} onAction={onAction} />);
    await flushUi();

    expect(view.container.textContent).toContain('Rollout Plan');
    const tagInput = view.container.querySelector('input[type="text"]') as HTMLInputElement;
    expect(tagInput.value).toBe('v0.9.1');

    const applyBtn = view.container.querySelector('button.a2ui-btn.is-primary') as HTMLButtonElement;
    applyBtn.click();
    await flushUi();

    expect(onAction).toHaveBeenCalledTimes(1);
    const [payload, summary, blockId, cardAction] = onAction.mock.calls[0]!;
    expect(payload.name).toBe('apply_rollout');
    expect(payload.context).toEqual({ tag: 'v0.9.1' });
    expect(summary).toBe('Apply rollout (Tag: v0.9.1)');
    expect(blockId).toBe('block-a2ui-v09');
    expect(cardAction?.cardTitle).toBe('Rollout Plan');
    expect(cardAction?.actionLabel).toBe('Apply rollout');
  });

  it('fails closed on unknown untrusted components and surfaces submit failures cleanly', async () => {
    const onAction = vi.fn<(action: A2uiUserAction, summary: string, blockId: string) => Promise<void>>(async () => {
      throw new Error('ACTION_REJECTED');
    });
    const block = makeFormBlock({
      messages: [
        {
          surfaceUpdate: {
            surfaceId: 'deploy-config',
            components: [
              {
                id: 'root',
                component: {
                  Column: { children: { explicitList: ['rogue', 'go'] } },
                },
              },
              {
                id: 'rogue',
                component: {
                  RawScriptTag: { html: '<script>window.__xss=1</script>' },
                },
              },
              {
                id: 'go',
                component: {
                  Button: { label: { literalString: 'Run' }, primary: true, action: { name: 'run_now' } },
                },
              },
            ],
          },
        },
        { beginRendering: { surfaceId: 'deploy-config', root: 'root' } },
      ],
    });

    view = renderWithProviders(() => <A2uiCard block={block} onAction={onAction} />);
    await flushUi();

    expect(view.container.querySelector('script')).toBeNull();
    const runBtn = view.container.querySelector('button.a2ui-btn.is-primary') as HTMLButtonElement;
    runBtn.click();
    await flushUi();

    expect(onAction).toHaveBeenCalledTimes(1);
    expect(view.container.querySelector('p.a2ui-error[role="alert"]')).not.toBeNull();
    expect(view.container.querySelector('.a2ui-submitted-pill')).toBeNull();
    expect(runBtn.disabled).toBe(false);
  });

  it('renders CardActionUserBubble with quiet eyebrow, action headline, and collapsible >4-field left rail', async () => {
    const meta: MessageCardActionMeta = {
      version: 1,
      kind: 'a2ui',
      surfaceId: 'deploy-config',
      sourceComponentId: 'submit',
      actionName: 'confirm_release',
      actionLabel: 'Confirm release',
      cardTitle: 'Release Checklist',
      fields: [
        { id: 'branch', label: 'Branch', valueText: 'release/0.2.0' },
        { id: 'env', label: 'Environment', valueText: 'Production' },
        { id: 'notify', label: 'Notify', valueText: 'On' },
        { id: 'window', label: 'Window', valueText: 'Tonight 22:00' },
        { id: 'owner', label: 'Owner', valueText: 'Ops' },
      ],
    };

    view = renderWithProviders(() => <CardActionUserBubble meta={meta} />);
    await flushUi();

    expect(view.container.querySelector('.card-action-reply-eyebrow')?.textContent).toContain('Release Checklist');
    expect(view.container.querySelector('.card-action-reply-headline')?.textContent).toBe('Confirm release');
    expect(view.container.querySelectorAll('.card-action-reply-field').length).toBe(4);
    expect(view.container.textContent).not.toContain('surfaceId');
    expect(view.container.textContent).not.toContain('Owner');

    const expandBtn = view.container.querySelector('.card-action-reply-fold-btn') as HTMLButtonElement;
    expect(expandBtn).not.toBeNull();
    expandBtn.click();
    await flushUi();

    expect(view.container.querySelectorAll('.card-action-reply-field').length).toBe(5);
    expect(view.container.textContent).toContain('Owner');
  });

  it('renders bare-button check pill, forceExpanded, single-long-field expandMore, and localized zh-CN transcript search', async () => {
    const bareMeta: MessageCardActionMeta = {
      version: 1,
      kind: 'a2ui',
      surfaceId: 'bare-1',
      sourceComponentId: 'btn-continue',
      actionName: 'continue',
      actionLabel: 'Continue',
    };
    view = renderWithProviders(() => <CardActionUserBubble meta={bareMeta} />);
    await flushUi();
    expect(view.container.querySelector('.card-action-reply-eyebrow')).toBeNull();
    expect(view.container.querySelector('.card-action-reply-check')).not.toBeNull();
    view.unmount();

    const longSingleFieldMeta: MessageCardActionMeta = {
      version: 1,
      kind: 'a2ui',
      surfaceId: 'long-1',
      sourceComponentId: 'btn-save',
      actionName: 'save',
      actionLabel: 'Save note',
      fields: [{ id: 'note', label: 'Note', valueText: 'A'.repeat(160) }],
    };
    view = renderWithProviders(() => <CardActionUserBubble meta={longSingleFieldMeta} />);
    await flushUi();
    const foldBtn = view.container.querySelector('.card-action-reply-fold-btn');
    expect(foldBtn?.textContent).toContain('Show more');
    expect(foldBtn?.textContent).not.toContain('(1)');
    view.unmount();

    view = renderWithProviders(() => <CardActionUserBubble meta={longSingleFieldMeta} forceExpanded />);
    await flushUi();
    expect(view.container.querySelector('.card-action-reply-fold-btn')).toBeNull();

    const legacySkip = formatA2uiActionMessage('skip', {
      name: 'skip',
      surfaceId: 'card-missing',
      sourceComponentId: 'btn-skip',
      timestamp: '2026-12-15T05:00:00.000Z',
      context: {},
    });
    expect(findBotTranscriptMatches([{ id: 'm-legacy', role: 'user', text: legacySkip }], '跳过', 'zh-CN')).toEqual([
      'm-legacy',
    ]);
  });

  it('retains non-secret typed answers across unmount when closed unsent and clears them on explicit Dismiss/X', async () => {
    const target = { botId: 'bot-1', sessionId: 'sess-draft-1', messageId: 'msg-draft-1', runId: 'run-draft-1' };
    view = renderWithProviders(() => (
      <A2uiCard block={makeFormBlock()} scopeKey="msg-draft-1" persistenceTarget={target} />
    ));
    await flushUi();

    const textInput = view.container.querySelector('input[type="text"]') as HTMLInputElement;
    textInput.value = 'release/draft-preserved';
    textInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    // Unmount (simulate switching chats) and remount in disabled/closed-unsent state (simulate Stop/disconnect).
    view.unmount();
    view = renderWithProviders(() => (
      <A2uiCard block={makeFormBlock()} scopeKey="msg-draft-1" persistenceTarget={target} disabled={true} />
    ));
    await flushUi();

    const draftPanel = view.container.querySelector('[data-testid="unsent-form-draft-panel"]');
    expect(draftPanel).not.toBeNull();
    expect(draftPanel?.textContent).toContain('release/draft-preserved');

    // Remount open and explicitly click Dismiss/X -> draft is cleared and not retained when later disabled.
    view.unmount();
    view = renderWithProviders(() => (
      <A2uiCard block={makeFormBlock()} scopeKey="msg-draft-1" persistenceTarget={target} />
    ));
    await flushUi();
    const closeBtn = view.container.querySelector<HTMLButtonElement>('button.a2ui-close-btn');
    expect(closeBtn).not.toBeNull();
    closeBtn!.click();
    await flushUi();

    view.unmount();
    view = renderWithProviders(() => (
      <A2uiCard block={makeFormBlock()} scopeKey="msg-draft-1" persistenceTarget={target} disabled={true} />
    ));
    await flushUi();
    expect(view.container.querySelector('[data-testid="unsent-form-draft-panel"]')).toBeNull();
  });
});
