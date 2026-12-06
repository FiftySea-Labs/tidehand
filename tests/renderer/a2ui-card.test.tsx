import type { A2uiUserAction } from '@tidehand/remote-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { A2uiCard } from '../../src/renderer/shared/execution/A2uiCard';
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
    const onAction = vi.fn<(action: A2uiUserAction, summary: string, blockId: string) => Promise<void>>(async () => {});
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
    const [payload, summary, blockId] = onAction.mock.calls[0]!;
    expect(payload.name).toBe('confirm_release');
    expect(payload.context).toEqual({
      branch: 'release/0.2.0',
      env: ['prod'],
      notify: true,
    });
    expect(summary).toContain('confirm_release');
    expect(blockId).toBe('block-a2ui-1');

    // Card transitions into submitted/locked state after resolution.
    expect(view.container.querySelector('.a2ui-submitted-pill')?.textContent).toContain('confirm_release');
    expect(textInput.disabled).toBe(true);
    expect(submitBtn.disabled).toBe(true);
  });

  it('renders A2UI v0.9 createSurface, updateComponents, and updateDataModel envelopes', async () => {
    const onAction = vi.fn<(action: A2uiUserAction, summary: string, blockId: string) => Promise<void>>(async () => {});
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
    const [payload, summary, blockId] = onAction.mock.calls[0]!;
    expect(payload.name).toBe('apply_rollout');
    expect(payload.context).toEqual({ tag: 'v0.9.1' });
    expect(summary).toContain('apply_rollout');
    expect(blockId).toBe('block-a2ui-v09');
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
});
