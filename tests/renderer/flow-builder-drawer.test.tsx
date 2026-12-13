import { createSignal } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FlowBuilderDrawer } from '../../src/renderer/features/flows/builder/FlowBuilderDrawer';
import { FlowCanvas } from '../../src/renderer/features/flows/canvas/FlowCanvas';
import type { Flow } from '../../src/renderer/features/flows/live-types';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

function makeFlow(overrides: Partial<Flow> = {}): Flow {
  return {
    id: 'flow-drawer-1',
    version: 2,
    name: 'Daily Digest',
    goal: 'Fetch news and publish digest.',
    steps: [
      { id: 's1', kind: 'instruction', title: 'Fetch Feeds', instruction: 'Read RSS feeds', required: true },
      {
        id: 's2',
        kind: 'condition',
        title: 'Quality Gate',
        instruction: 'Check relevance score',
        conditionExpr: 'score >= 80',
        required: true,
      },
      { id: 's3', kind: 'tool', title: 'Publish', instruction: 'Post summary', toolName: 'post', required: true },
    ],
    edges: [
      { id: 'e1', from: 's1', to: 's2' },
      { id: 'e2', from: 's2', to: 's3', branch: 'yes' },
    ],
    inputFields: [],
    output: 'Markdown digest',
    completion: 'Summary published',
    archived: false,
    updatedAt: Date.now(),
    ...overrides,
  };
}

describe('FlowBuilderDrawer', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
  });

  it('starts collapsed by default, expands on click, shows selected-step context chip, and closes on Escape', async () => {
    const flow = makeFlow();
    view = renderWithProviders(() => <FlowBuilderDrawer flow={flow} selectedStepId="s2" onFocusStep={() => {}} />, {
      handlers: {
        'flows.builder.getState': () => ({ flowId: flow.id, messages: [] }),
      },
    });
    await flushUi();

    // Collapsed by default
    const trigger = view.container.querySelector('[data-flow-builder-trigger="true"]') as HTMLButtonElement | null;
    expect(trigger).not.toBeNull();
    expect(view.container.querySelector('[data-flow-builder-drawer="true"]')).toBeNull();

    // Expand on click
    trigger?.click();
    await flushUi();

    expect(view.container.querySelector('[data-flow-builder-drawer="true"]')).not.toBeNull();
    expect(view.bridge.calls.some((c) => c.action === 'flows.builder.getState')).toBe(true);

    // Selected-step context chip shows step number + title
    const contextBar = view.container.querySelector('[data-flow-builder-selected-step="s2"]');
    expect(contextBar?.textContent).toContain('2. Quality Gate');

    // Escape closes drawer
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushUi();
    expect(view.container.querySelector('[data-flow-builder-drawer="true"]')).toBeNull();
    expect(view.container.querySelector('[data-flow-builder-trigger="true"]')).not.toBeNull();
  });

  it('sends flows.builder.send with selectedStepId, renders clickable diff badges calling onFocusStep, and fires onAfterEdit', async () => {
    const initialFlow = makeFlow({ version: 1 });
    const [flow, setFlow] = createSignal(initialFlow);
    const focusedStepIds: string[] = [];
    const onAfterEdit = vi.fn();

    view = renderWithProviders(
      () => (
        <FlowBuilderDrawer
          flow={flow()}
          selectedStepId="s2"
          onFocusStep={(sid) => focusedStepIds.push(sid)}
          onAfterEdit={onAfterEdit}
        />
      ),
      {
        handlers: {
          'flows.builder.getState': () => ({ flowId: initialFlow.id, messages: [] }),
          'flows.builder.send': () => ({
            ok: true,
            flowVersion: 2,
            stepDiff: [
              { stepId: 's2', title: 'Quality Gate', kind: 'condition', change: 'linked' },
              { stepId: 's4', title: 'Retry Fallback', kind: 'instruction', change: 'added' },
            ],
            message: {
              id: 'fbm-reply-1',
              flowId: initialFlow.id,
              role: 'assistant',
              text: 'Added a Retry Fallback branch to Quality Gate.',
              beforeVersion: 1,
              afterVersion: 2,
              stepDiff: [
                { stepId: 's2', title: 'Quality Gate', kind: 'condition', change: 'linked' },
                { stepId: 's4', title: 'Retry Fallback', kind: 'instruction', change: 'added' },
              ],
              createdAt: Date.now(),
            },
          }),
        },
      },
    );
    await flushUi();

    (view.container.querySelector('[data-flow-builder-trigger="true"]') as HTMLButtonElement).click();
    await flushUi();

    const textarea = view.container.querySelector('textarea.flow-builder-input') as HTMLTextAreaElement;
    expect(textarea).not.toBeNull();
    textarea.value = 'Add a retry fallback branch on failure';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    // Shift+Enter does not submit
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true }));
    await flushUi();
    expect(view.bridge.calls.some((c) => c.action === 'flows.builder.send')).toBe(false);

    // Enter submits with selectedStepId
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flushUi();

    const sendCall = view.bridge.calls.find((c) => c.action === 'flows.builder.send');
    expect(sendCall).toBeTruthy();
    expect(sendCall?.input).toMatchObject({
      flowId: 'flow-drawer-1',
      text: 'Add a retry fallback branch on failure',
      selectedStepId: 's2',
    });
    expect(typeof sendCall?.input?.requestId).toBe('string');

    expect(onAfterEdit).toHaveBeenCalledTimes(1);
    expect(onAfterEdit).toHaveBeenCalledWith({
      flowVersion: 2,
      stepDiff: [
        { stepId: 's2', title: 'Quality Gate', kind: 'condition', change: 'linked' },
        { stepId: 's4', title: 'Retry Fallback', kind: 'instruction', change: 'added' },
      ],
    });

    // Clickable diff badges invoke onFocusStep
    const addedBadge = view.container.querySelector('[data-flow-builder-diff-step="s4"]') as HTMLButtonElement | null;
    const linkedBadge = view.container.querySelector('[data-flow-builder-diff-step="s2"]') as HTMLButtonElement | null;
    expect(addedBadge?.dataset.flowBuilderDiffChange).toBe('added');
    expect(linkedBadge?.dataset.flowBuilderDiffChange).toBe('linked');

    addedBadge?.click();
    linkedBadge?.click();
    expect(focusedStepIds).toEqual(['s4', 's2']);

    // Advance reactive flow signal to v2 and verify Undo calls flows.rollbackVersion with expectedVersion: 2
    setFlow(makeFlow({ version: 2 }));
    await flushUi();

    const undoBtn = view.container.querySelector('[data-flow-builder-undo="fbm-reply-1"]') as HTMLButtonElement | null;
    expect(undoBtn).not.toBeNull();
    undoBtn?.click();
    await flushUi();

    const rollbackCall = view.bridge.calls.find((c) => c.action === 'flows.rollbackVersion');
    expect(rollbackCall).toBeTruthy();
    expect(rollbackCall?.input).toEqual({
      flowId: 'flow-drawer-1',
      targetVersion: 1,
      expectedVersion: 2,
    });
  });

  it('blocks Undo with a clear conflict notice when manual edits advanced flow.version past afterVersion', async () => {
    const flow = makeFlow({ version: 4 });
    view = renderWithProviders(() => <FlowBuilderDrawer flow={flow} onFocusStep={() => {}} />, {
      handlers: {
        'flows.builder.getState': () => ({
          flowId: flow.id,
          messages: [
            {
              id: 'fbm-old-1',
              flowId: flow.id,
              role: 'assistant',
              text: 'Updated Publish step.',
              beforeVersion: 1,
              afterVersion: 2,
              stepDiff: [{ stepId: 's3', title: 'Publish', kind: 'tool', change: 'changed' }],
              createdAt: Date.now() - 5000,
            },
          ],
        }),
      },
    });
    await flushUi();

    (view.container.querySelector('[data-flow-builder-trigger="true"]') as HTMLButtonElement).click();
    await flushUi();

    const undoBtn = view.container.querySelector('[data-flow-builder-undo="fbm-old-1"]') as HTMLButtonElement | null;
    expect(undoBtn).not.toBeNull();
    undoBtn?.click();
    await flushUi();

    expect(view.bridge.calls.some((c) => c.action === 'flows.rollbackVersion')).toBe(false);
    const conflictAlert = view.container.querySelector('[data-flow-builder-conflict="true"]');
    expect(conflictAlert).not.toBeNull();
    expect(conflictAlert?.textContent).toContain('v4');
  });

  it('marks highlighted steps on FlowCanvas with data-ai-highlighted="true"', async () => {
    const flow = makeFlow();
    view = renderWithProviders(() => (
      <FlowCanvas
        flow={flow}
        highlightedStepIds={new Set(['s2'])}
        onSelectStep={() => {}}
        onCommitGraph={() => {}}
        onCommitLayout={() => {}}
        onRunFromStep={() => {}}
      />
    ));
    await flushUi();

    const node1 = view.container.querySelector('[data-flow-node-id="s1"]');
    const node2 = view.container.querySelector('[data-flow-node-id="s2"]');
    expect(node1?.getAttribute('data-ai-highlighted')).toBeNull();
    expect(node2?.getAttribute('data-ai-highlighted')).toBe('true');
  });

  it('hydrates busy state from state.activeRunId on load and prevents double-sending', async () => {
    const flow = makeFlow();
    view = renderWithProviders(() => <FlowBuilderDrawer flow={flow} onFocusStep={() => {}} />, {
      handlers: {
        'flows.builder.getState': () => ({
          flowId: flow.id,
          activeRunId: 'fb_running_1',
          messages: [{ id: 'm1', flowId: flow.id, role: 'user', text: 'Optimize steps', createdAt: Date.now() }],
        }),
      },
    });
    await flushUi();

    (view.container.querySelector('[data-flow-builder-trigger="true"]') as HTMLButtonElement).click();
    await flushUi();

    const textarea = view.container.querySelector('textarea.flow-builder-input') as HTMLTextAreaElement;
    const sendBtn = view.container.querySelector('[data-flow-builder-send="true"]') as HTMLButtonElement;
    const thinking = view.container.querySelector('.flow-builder-thinking');
    expect(thinking).not.toBeNull();
    expect(textarea.disabled).toBe(true);
    expect(sendBtn.disabled).toBe(true);
  });

  it('rolls back optimistic user bubble and restores draft text when flows.builder.send fails', async () => {
    const flow = makeFlow();
    view = renderWithProviders(() => <FlowBuilderDrawer flow={flow} onFocusStep={() => {}} />, {
      handlers: {
        'flows.builder.getState': () => ({ flowId: flow.id, messages: [] }),
        'flows.builder.send': () => Promise.reject(new Error('Flow is currently busy')),
      },
    });
    await flushUi();

    (view.container.querySelector('[data-flow-builder-trigger="true"]') as HTMLButtonElement).click();
    await flushUi();

    const textarea = view.container.querySelector('textarea.flow-builder-input') as HTMLTextAreaElement;
    textarea.value = 'Rename step 1 to Fetch Releases';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flushUi();

    // Optimistic user bubble removed and draft text restored
    expect(view.container.querySelectorAll('.flow-builder-user-pill').length).toBe(0);
    expect(textarea.value).toBe('Rename step 1 to Fetch Releases');
    const errorNotice = view.container.querySelector('[data-flow-builder-error="true"]');
    expect(errorNotice).not.toBeNull();
    expect(errorNotice?.textContent?.trim().length).toBeGreaterThan(0);
  });

  it('shows Undo button on metadata-only version bumps even when stepDiff is empty', async () => {
    const flow = makeFlow({ version: 2 });
    view = renderWithProviders(() => <FlowBuilderDrawer flow={flow} onFocusStep={() => {}} />, {
      handlers: {
        'flows.builder.getState': () => ({
          flowId: flow.id,
          messages: [
            {
              id: 'fbm-meta-1',
              flowId: flow.id,
              role: 'assistant',
              text: 'Updated Flow goal and output format.',
              beforeVersion: 1,
              afterVersion: 2,
              stepDiff: [],
              createdAt: Date.now() - 1000,
            },
          ],
        }),
        'flows.rollbackVersion': () => makeFlow({ version: 3 }),
      },
    });
    await flushUi();

    (view.container.querySelector('[data-flow-builder-trigger="true"]') as HTMLButtonElement).click();
    await flushUi();

    const undoBtn = view.container.querySelector('[data-flow-builder-undo="fbm-meta-1"]') as HTMLButtonElement | null;
    expect(undoBtn).not.toBeNull();
    expect(view.container.querySelector('.flow-builder-diff-list')).toBeNull();
    undoBtn?.click();
    await flushUi();

    const rollbackCall = view.bridge.calls.find((c) => c.action === 'flows.rollbackVersion');
    expect(rollbackCall?.input).toEqual({
      flowId: flow.id,
      targetVersion: 1,
      expectedVersion: 2,
    });
  });
});
