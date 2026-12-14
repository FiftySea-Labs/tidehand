import { createSignal } from 'solid-js';
import { afterEach, describe, expect, it } from 'vitest';
import { ProviderDetail } from '../../src/renderer/features/settings/ProviderDetail';
import type { ModelConnection, ModelDirectory } from '../../src/renderer/features/settings/model-types';
import { flushUi, renderWithProviders } from './render-helper';

let unmount: (() => void) | undefined;

afterEach(() => {
  unmount?.();
  unmount = undefined;
});

function makeDirectory(connection: ModelConnection, models: ModelDirectory['models']): ModelDirectory {
  return {
    connections: [connection],
    models,
    routes: [],
    runtimes: [{ kind: 'pi', tools: true }],
  };
}

describe('ProviderDetail honest catalogue status and testConnection feedback', () => {
  it('never renders a green verified catalogue chip when 0 models exist and shows empty-catalog guidance on test', async () => {
    const connection: ModelConnection = {
      id: 'conn-magpie',
      name: 'Magpie',
      kind: 'pi',
      presetId: 'magpie',
      protocol: 'openai-chat',
      baseUrl: 'http://127.0.0.1:3425/v1',
      enabled: true,
      hasCredential: false,
      version: 1,
      identityEpoch: 1,
      configStatus: 'passed',
      // Simulate pre-upgrade stale row with catalogStatus='passed' yet 0 stored models.
      catalogStatus: 'passed',
      authStatus: 'passed',
    };

    const view = renderWithProviders(
      () => (
        <ProviderDetail
          connection={connection}
          catalog={makeDirectory(connection, [])}
          onEdit={() => {}}
          onAddModel={() => {}}
        />
      ),
      {
        language: 'en',
        handlers: {
          'models.testConnection': () => ({ ok: true, latencyMs: 12, modelCount: 0 }),
          'models.runtimesInventory': () => ({ tools: [] }),
        },
      },
    );
    unmount = view.unmount;
    await flushUi();

    const cells = [...view.container.querySelectorAll('.verification-cell')];
    const catalogueCell = cells.find((el) => el.textContent?.includes('Model catalogue'));
    expect(catalogueCell).toBeTruthy();
    const chip = catalogueCell!.querySelector('.status-chip');
    expect(chip?.classList.contains('passed')).toBe(false);
    expect(chip?.textContent).toContain('Not yet verified');

    const testBtn = [...view.container.querySelectorAll('button')].find((btn) => btn.textContent?.trim() === 'Test');
    expect(testBtn).toBeTruthy();
    testBtn!.click();
    await flushUi();

    const status = view.container.querySelector('.connection-test-status');
    expect(status?.textContent).toContain('No models returned');
  });

  it('shows verified catalogue chip and synced model count when models exist and testConnection returns models', async () => {
    const connection: ModelConnection = {
      id: 'conn-magpie-full',
      name: 'Magpie',
      kind: 'pi',
      presetId: 'magpie',
      protocol: 'openai-chat',
      baseUrl: 'http://127.0.0.1:3425/v1',
      enabled: true,
      hasCredential: false,
      version: 1,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };

    const view = renderWithProviders(
      () => (
        <ProviderDetail
          connection={connection}
          catalog={makeDirectory(connection, [
            {
              id: 'one/deepseek-v4',
              name: 'DeepSeek V4',
              modelKey: `${connection.id}/one/deepseek-v4`,
              connectionId: connection.id,
              available: true,
              tools: true,
            },
            {
              id: 'group/daily',
              name: 'Daily',
              modelKey: `${connection.id}/group/daily`,
              connectionId: connection.id,
              available: true,
              tools: true,
            },
          ])}
          onEdit={() => {}}
          onAddModel={() => {}}
        />
      ),
      {
        language: 'en',
        handlers: {
          'models.testConnection': () => ({ ok: true, latencyMs: 18, modelCount: 2 }),
          'models.runtimesInventory': () => ({ tools: [] }),
        },
      },
    );
    unmount = view.unmount;
    await flushUi();

    const cells = [...view.container.querySelectorAll('.verification-cell')];
    const catalogueCell = cells.find((el) => el.textContent?.includes('Model catalogue'));
    const chip = catalogueCell?.querySelector('.status-chip');
    expect(chip?.classList.contains('passed')).toBe(true);
    expect(chip?.textContent).toContain('Verified');

    const testBtn = [...view.container.querySelectorAll('button')].find((btn) => btn.textContent?.trim() === 'Test');
    testBtn!.click();
    await flushUi();

    const status = view.container.querySelector('.connection-test-status');
    expect(status?.textContent).toContain('18 ms');
    expect(status?.textContent).toContain('2 models');
  });

  it('auto-clears the empty-catalog test banner once models are refreshed into the catalogue', async () => {
    const connection: ModelConnection = {
      id: 'conn-magpie-clearing',
      name: 'Magpie',
      kind: 'pi',
      presetId: 'magpie',
      protocol: 'openai-chat',
      baseUrl: 'http://127.0.0.1:3425/v1',
      enabled: true,
      hasCredential: false,
      version: 1,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'unverified',
      authStatus: 'passed',
    };
    const [models, setModels] = createSignal<ModelDirectory['models']>([]);

    const view = renderWithProviders(
      () => (
        <ProviderDetail
          connection={connection}
          catalog={makeDirectory(connection, models())}
          onEdit={() => {}}
          onAddModel={() => {}}
        />
      ),
      {
        language: 'en',
        handlers: {
          'models.testConnection': () => ({ ok: true, latencyMs: 14, modelCount: 0 }),
          'models.runtimesInventory': () => ({ tools: [] }),
        },
      },
    );
    unmount = view.unmount;
    await flushUi();

    const testBtn = [...view.container.querySelectorAll('button')].find((btn) => btn.textContent?.trim() === 'Test');
    testBtn!.click();
    await flushUi();
    expect(view.container.querySelector('.connection-test-status')?.textContent).toContain('No models returned');

    // Once models arrive (e.g. after switching to Model catalogue and clicking Refresh), the stale empty banner disappears.
    setModels([
      {
        id: 'one/deepseek-v4',
        name: 'DeepSeek V4',
        modelKey: `${connection.id}/one/deepseek-v4`,
        connectionId: connection.id,
        available: true,
        tools: true,
      },
    ]);
    await flushUi();
    expect(view.container.querySelector('.connection-test-status')).toBeNull();
  });
});
