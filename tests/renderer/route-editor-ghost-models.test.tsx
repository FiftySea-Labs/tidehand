import { afterEach, describe, expect, it } from 'vitest';
import type { ModelDirectory, ModelRoute } from '../../src/renderer/features/settings/model-types';
import { RouteEditorView } from '../../src/renderer/features/settings/RouteEditorView';
import { flushUi, renderWithProviders } from './render-helper';

describe('RouteEditorView soft-deleted connection isolation', () => {
  let unmount: (() => void) | undefined;

  afterEach(() => {
    unmount?.();
    unmount = undefined;
  });

  it('excludes models of removed connections from RouteCandidatePicker even when legacy catalog payloads include them', async () => {
    const catalog: ModelDirectory = {
      connections: [
        {
          id: 'conn-ds-removed',
          version: 2,
          name: 'DeepSeek',
          kind: 'pi',
          enabled: false,
          removed: true,
          identityEpoch: 1,
          hasCredential: false,
          configStatus: 'passed',
          catalogStatus: 'passed',
          authStatus: 'failed',
        },
        {
          id: 'conn-ds-active',
          version: 1,
          name: 'DeepSeek',
          kind: 'pi',
          enabled: true,
          removed: false,
          identityEpoch: 1,
          hasCredential: true,
          configStatus: 'passed',
          catalogStatus: 'passed',
          authStatus: 'passed',
        },
      ],
      // Simulate a legacy host payload that still includes the removed connection's model.
      models: [
        {
          id: 'deepseek-chat',
          connectionId: 'conn-ds-removed',
          name: 'DeepSeek Chat (Ghost)',
          modelKey: 'conn-ds-removed/deepseek-chat',
          available: true,
          tools: true,
        },
        {
          id: 'deepseek-chat',
          connectionId: 'conn-ds-active',
          name: 'DeepSeek Chat (Active)',
          modelKey: 'conn-ds-active/deepseek-chat',
          available: true,
          tools: true,
        },
      ],
      routes: [],
      runtimes: [],
    };

    const route: ModelRoute = {
      id: 'route-1',
      version: 1,
      kind: 'modelRoute',
      name: 'Smart DeepSeek',
      strategy: 'order',
      autoFallback: true,
      enabled: true,
      candidates: [{ connectionId: 'conn-ds-removed', modelId: 'deepseek-chat', enabled: true }],
    };

    const rendered = renderWithProviders(() => <RouteEditorView route={route} catalog={catalog} onClose={() => {}} />);
    unmount = rendered.unmount;
    await flushUi();

    // Open the candidate picker popover/combobox.
    const pickerButton = rendered.container.querySelector<HTMLButtonElement>('.route-candidate-trigger');
    expect(pickerButton).not.toBeNull();
    pickerButton!.click();
    await flushUi();

    const popover = document.body.querySelector<HTMLElement>('.route-candidate-popover');
    expect(popover).not.toBeNull();
    const popoverText = popover!.textContent ?? '';
    expect(popoverText).toContain('DeepSeek Chat (Active)');
    expect(popoverText).not.toContain('DeepSeek Chat (Ghost)');
  });
});
