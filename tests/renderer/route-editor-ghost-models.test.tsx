import { afterEach, describe, expect, it, vi } from 'vitest';
import { BotPage } from '../../src/renderer/features/bots/BotPage';
import type { Bot } from '../../src/renderer/features/bots/live-types';
import type { ModelDirectory, ModelRoute } from '../../src/renderer/features/settings/model-types';
import { RouteEditorView } from '../../src/renderer/features/settings/RouteEditorView';
import { flushUi, renderWithProviders } from './render-helper';

describe('RouteEditorView soft-deleted connection isolation & BotPage startup smoke', () => {
  let unmount: (() => void) | undefined;

  afterEach(() => {
    unmount?.();
    unmount = undefined;
  });

  function makeLegacyCatalog(): ModelDirectory {
    return {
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
  }

  it('excludes models of removed connections from RouteCandidatePicker even when legacy catalog payloads include them', async () => {
    const catalog = makeLegacyCatalog();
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

  it('excludes removed-connection models from providerRoute preview model keys()', async () => {
    const catalog = makeLegacyCatalog();
    const providerRoute: ModelRoute = {
      id: 'route-provider-1',
      version: 1,
      kind: 'providerRoute',
      name: 'DeepSeek Pool',
      strategy: 'order',
      autoFallback: true,
      enabled: true,
      candidates: [
        { connectionId: 'conn-ds-removed', enabled: true },
        { connectionId: 'conn-ds-active', enabled: true },
      ],
    };

    const rendered = renderWithProviders(() => (
      <RouteEditorView route={providerRoute} catalog={catalog} onClose={() => {}} />
    ));
    unmount = rendered.unmount;
    await flushUi();

    // Open the preview model `RouteCandidatePicker` trigger ("First available model").
    const triggers = [...rendered.container.querySelectorAll<HTMLButtonElement>('.route-candidate-trigger')];
    const previewTrigger = triggers.find((btn) => btn.textContent?.includes('First available model'));
    expect(previewTrigger).toBeDefined();
    previewTrigger!.click();
    await flushUi();

    const popover = document.body.querySelector<HTMLElement>('.route-candidate-popover');
    expect(popover).not.toBeNull();
    const text = popover!.textContent ?? '';
    expect(text).toContain('DeepSeek Chat (Active)');
    expect(text).not.toContain('DeepSeek Chat (Ghost)');
  });

  it('mounts BotPage cleanly without a share TDZ ReferenceError', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const bot: Bot = {
        id: 'bot-smoke-1',
        version: 1,
        name: 'Smoke Bot',
        role: 'assistant',
        archived: false,
        updatedAt: 1,
      };
      const rendered = renderWithProviders(
        () => (
          <BotPage
            bot={bot}
            panel={{
              open: false,
              overlay: false,
              width: 340,
              setWidth: () => {},
              toggle: () => {},
            }}
          />
        ),
        {
          handlers: {
            'conversations.list': () => [],
            'conversations.page': () => ({ items: [], hasMore: false }),
            'conversations.context': () => ({}),
            'runs.list': () => [],
            'attention.list': () => [],
            'models.list': () => ({ connections: [], models: [], routes: [], runtimes: [] }),
            'bots.list': () => [bot],
            'flows.list': () => [],
            'skills.list': () => [],
            'tools.list': () => [],
            'grants.list': () => [],
            'schedules.list': () => ({ rules: [] }),
            'memory.list': () => [],
            'turnChanges.list': () => [],
            'controlActions.list': () => [],
            'workspaceFiles.list': () => ({ items: [] }),
            'followUps.list': () => [],
            'settings.get': () => ({}),
          },
        },
      );
      unmount = rendered.unmount;
      await flushUi();

      const tdzErrors = errSpy.mock.calls.filter((args) =>
        args.some((arg) => String(arg).includes('before initialization')),
      );
      expect(tdzErrors).toEqual([]);
    } finally {
      errSpy.mockRestore();
    }
  });
});
