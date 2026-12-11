import { afterEach, describe, expect, it } from 'vitest';
import { ModelRuntimes } from '../../src/renderer/features/settings/ModelRuntimes';
import { HostFailure } from '../../src/renderer/app/host';
import type { RuntimesInventoryResponse } from '../../src/shared/model-runtimes';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

function makeInventory(antigravityPhase: 'idle' | 'failed' | 'ready' = 'idle'): RuntimesInventoryResponse {
  return {
    preferences: { autoCheck: true, autoUpdateManaged: false },
    updatesAvailableCount: 0,
    tools: [
      {
        id: 'codex',
        group: 'harness',
        displayName: 'Codex CLI',
        source: 'missing',
        latestVersion: '0.175.0',
        pinnedVersion: '0.172.0',
        updateAvailable: false,
        checkStatus: 'checked',
        phase: 'idle',
        releaseUrl: 'https://github.com/openai/codex/releases',
        canManage: true,
        canSwitchSource: true,
        canRestorePinned: true,
      },
      {
        id: 'antigravity',
        group: 'harness',
        displayName: 'Antigravity CLI',
        source: antigravityPhase === 'ready' ? 'managed' : 'missing',
        ...(antigravityPhase === 'ready' ? { installedVersion: '1.5.28' } : {}),
        latestVersion: '1.5.28',
        pinnedVersion: '1.5.18',
        updateAvailable: false,
        checkStatus: 'checked',
        phase: antigravityPhase,
        releaseUrl: 'https://github.com/google-antigravity/antigravity-cli/releases',
        canManage: true,
        canSwitchSource: true,
        canRestorePinned: true,
      },
    ],
  };
}

describe('ModelRuntimes error attribution and retry', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
  });

  it('attributes verification failures to the failing runtime, marks its row, and retries the failed install', async () => {
    let attempts = 0;
    let currentPhase: 'idle' | 'failed' | 'ready' = 'idle';

    view = renderWithProviders(() => <ModelRuntimes />, {
      handlers: {
        'models.runtimesInventory': () => makeInventory(currentPhase),
        'models.updateRuntime': (input) => {
          attempts += 1;
          if (attempts === 1) {
            currentPhase = 'failed';
            throw new HostFailure('MODEL_RUNTIME_VERIFICATION_FAILED', {
              runtime: input?.id,
              stage: 'unpack',
              reason: 'expanded_limit_exceeded',
            });
          }
          currentPhase = 'ready';
          return makeInventory('ready').tools[1];
        },
      },
    });
    await flushUi();
    await flushUi();

    const agyRow = view.container.querySelector('[data-runtime-id="antigravity"]') as HTMLElement;
    expect(agyRow).toBeTruthy();
    const installBtn = agyRow.querySelector('.runtime-tool-actions button') as HTMLButtonElement;
    installBtn.click();
    await flushUi();
    await flushUi();

    const alert = view.container.querySelector('.inline-feedback[role="alert"]') as HTMLElement;
    expect(alert).toBeTruthy();
    expect(alert.textContent).toContain('Antigravity CLI:');
    expect(alert.textContent).toContain('MODEL_RUNTIME_VERIFICATION_FAILED');

    // Emit failed live status and verify row highlights the failure instead of staying neutral.
    view.bridge.emit({
      runtime: { kind: 'antigravity', phase: 'failed', error: 'MODEL_RUNTIME_VERIFICATION_FAILED' },
    });
    await flushUi();
    expect(agyRow.textContent).toContain('Install failed');

    // Clicking Retry on the error banner actually re-invokes models.updateRuntime for antigravity.
    const retryBtn = alert.querySelector('button') as HTMLButtonElement;
    expect(retryBtn).toBeTruthy();
    retryBtn.click();
    await flushUi();
    await flushUi();

    const updateCalls = view.bridge.calls.filter((c) => c.action === 'models.updateRuntime');
    expect(updateCalls).toEqual([
      { action: 'models.updateRuntime', input: { id: 'antigravity', mode: 'latest' } },
      { action: 'models.updateRuntime', input: { id: 'antigravity', mode: 'latest' } },
    ]);
    expect(view.container.querySelector('.inline-feedback[role="alert"]')).toBeNull();
  });
});
