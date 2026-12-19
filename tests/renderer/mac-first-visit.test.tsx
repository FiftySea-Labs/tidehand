import { createSignal, Show } from 'solid-js';
import { afterEach, describe, expect, it } from 'vitest';
import { HostFailure } from '../../src/renderer/app/host';
import { ChatGptConnect } from '../../src/renderer/features/onboarding/ChatGptConnect';
import { FirstVisit } from '../../src/renderer/features/onboarding/FirstVisit';
import {
  rememberWindowDraft,
  saveDraft,
  savedDraft,
  setFirstReply,
} from '../../src/renderer/features/onboarding/first-visit';
import { OAuthConnect } from '../../src/renderer/features/settings/OAuthConnect';
import { providerOAuthDescriptor } from '../../src/shared/provider-oauth';
import { providerPresets } from '../../src/shared/provider-presets';
import { flushUi, renderWithProviders } from './render-helper';

let unmount: (() => void) | undefined;
afterEach(() => {
  unmount?.();
  unmount = undefined;
  rememberWindowDraft(undefined);
  saveDraft('');
  localStorage.removeItem('tidehand.local.firstVisit.seen.v1');
  setFirstReply(undefined);
  location.hash = '';
});

const model = {
  connectionId: 'connected',
  modelId: 'demo',
  label: 'Test model',
  identityEpoch: 3,
  isDefault: true,
  unverified: true,
};
async function setup(handlers: NonNullable<Parameters<typeof renderWithProviders>[1]>['handlers'] = {}) {
  let ready = false;
  const view = renderWithProviders(() => <FirstVisit onNew={() => {}} />, {
    language: 'en',
    handlers: {
      'onboarding.probe': () => ({ candidates: [] }),
      'models.runtimeStatus': () => ({ phase: 'idle' }),
      'models.prepareRuntime': () => ({ phase: 'ready' }),
      'models.connectFreeOpenCode': () => {
        ready = true;
        return { id: model.connectionId };
      },
      'onboarding.taskModels': () => (ready ? [model] : []),
      'onboarding.startTask': () => ({ botId: 'bot1', sessionId: 'session1', runId: 'run1' }),
      ...handlers,
    },
  });
  unmount = view.unmount;
  await flushUi();
  const button = (selector: string) => view.container.querySelector<HTMLButtonElement>(selector)!;
  const input = () => view.container.querySelector<HTMLTextAreaElement>('.first-dock textarea')!;
  const calls = (key: string) => view.bridge.calls.filter((c) => c.action === key);
  function type(text: string) {
    input().value = text;
    input().dispatchEvent(new Event('input', { bubbles: true }));
  }
  return { button, input, calls, type, container: view.container };
}

describe('Mac first visit', () => {
  it('accepts input before discovery and ignores composing Enter', async () => {
    const { input, type, calls, container } = await setup({ 'onboarding.probe': () => new Promise(() => {}) });
    type('Draft this');
    input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }));
    await flushUi();
    expect(input().value).toBe('Draft this');
    expect(container.querySelector('.first-model')).toBeNull();
    expect(calls('onboarding.startTask')).toHaveLength(0);
  });
  it('uses the consented source exactly once, without a planner turn', async () => {
    const { type, button, calls } = await setup();
    type('Write my weekly report');
    await flushUi();
    button('.first-dock .first-primary').click();
    await flushUi();
    const action = button('.first-recommended button');
    expect(action.textContent).toContain('Agree & send');
    expect(calls('models.connectFreeOpenCode')).toHaveLength(0);
    action.click();
    action.click();
    await flushUi();
    expect(calls('models.connectFreeOpenCode')).toHaveLength(1);
    expect(calls('onboarding.startTask')).toHaveLength(1);
    expect(calls('onboarding.startTask')[0]?.input).toMatchObject({
      prompt: 'Write my weekly report',
      connectionId: 'connected',
      identityEpoch: 3,
    });
    expect(calls('onboarding.planBlueprint')).toHaveLength(0);
  });
  it('only enables the provider when accessed through the model picker', async () => {
    const { type, input, button, calls } = await setup();
    type('Private notes');
    button('.first-picker').click();
    await flushUi();
    button('.first-recommended button').click();
    await flushUi();
    expect(calls('models.connectFreeOpenCode')).toHaveLength(1);
    expect(calls('onboarding.startTask')).toHaveLength(0);
    expect(input().value).toEqual('Private notes');
    expect(button('.first-picker').textContent).toContain(model.label);
  });
  it('discards late connection results after navigating back', async () => {
    let complete!: (x: { id: string }) => void;
    const { type, input, button, calls } = await setup({
      'models.connectFreeOpenCode': () =>
        new Promise((r) => {
          complete = r;
        }),
    });
    type('Draft this');
    await flushUi();
    button('.first-dock .first-primary').click();
    await flushUi();
    button('.first-recommended button').click();
    await flushUi();
    button('.first-model button').click();
    await flushUi();
    complete({ id: model.connectionId });
    await flushUi();
    expect(calls('onboarding.startTask')).toHaveLength(0);
    expect(calls('onboarding.taskModels')).toHaveLength(1);
    expect(input().value).toBe('Draft this');
  });
  it('does not fall back to another available account if the new catalogue is empty', async () => {
    const { type, button, calls, container } = await setup({
      'onboarding.taskModels': () => [{ ...model, isDefault: false, connectionId: 'different' }],
    });
    type('Draft this');
    await flushUi();
    button('.first-dock .first-primary').click();
    await flushUi();
    button('.first-recommended button').click();
    await flushUi();
    expect(calls('onboarding.startTask')).toHaveLength(0);
    expect(container.querySelector('.first-model')).not.toBeNull();
    expect(container.textContent).toContain('No usable model');
  });
  it('keeps credentials out of the draft and requires confirmation after API setup', async () => {
    let saved = false;
    const { type, input, button, calls, container } = await setup({
      'models.catalogPreview': () => [{ modelId: model.modelId, name: 'Test model' }],
      'models.saveConnection': () => {
        saved = true;
        return { id: model.connectionId };
      },
      'onboarding.taskModels': () => (saved ? [model] : []),
    });
    type('Draft an update');
    await flushUi();
    button('.first-dock .first-primary').click();
    await flushUi();
    const paths = container.querySelectorAll<HTMLButtonElement>('.first-option');
    paths[paths.length - 1]!.click();
    await flushUi();
    const secret = container.querySelector<HTMLInputElement>('.first-key input')!;
    const providerTrigger = container.querySelector<HTMLButtonElement>('.first-key .select-menu-trigger')!;
    secret.value = 'dummy-key';
    providerTrigger.click();
    await flushUi();
    const options = document.querySelectorAll<HTMLButtonElement>('.select-menu-popover [role="option"]');
    options[1]!.click();
    await flushUi();
    expect(secret.value).toBe('');
    secret.value = 'dummy-key-2';
    button('.first-key button[type="submit"]').click();
    await flushUi();
    expect(calls('models.saveConnection')).toHaveLength(1);
    expect(calls('onboarding.startTask')).toHaveLength(0);
    expect(input().value).toBe('Draft an update');
    expect(secret.value).toBe('');
    expect(JSON.stringify(localStorage)).not.toContain('dummy-key');
    expect(calls('models.catalogPreview')[0].input?.apiKey).toBe('dummy-key-2');
  });
  it('keeps the task editable when free setup fails and never switches provider', async () => {
    const { type, button, calls, input } = await setup({
      'models.connectFreeOpenCode': () => {
        throw new Error('MODEL_RUNTIME_MISSING');
      },
    });
    type('Write a short note');
    await flushUi();
    button('.first-dock .first-primary').click();
    await flushUi();
    button('.first-recommended button').click();
    await flushUi();
    expect(calls('onboarding.startTask')).toHaveLength(0);
    expect(calls('models.saveConnection')).toHaveLength(0);
    expect(button('.first-recommended button').disabled).toBe(false);
    button('.first-model button').click();
    await flushUi();
    expect(input().value).toBe('Write a short note');
  });
  it('offers local planning without sending a prompt or opting into execution', async () => {
    const { type, button, calls, container } = await setup();
    type('Every Friday make a report');
    await flushUi();
    button('.first-dock .first-primary').click();
    await flushUi();
    expect(button('.first-recommended button').textContent).toContain('draft a plan');
    button('.first-save').click();
    await flushUi();
    expect(container.querySelector('.onboarding-preview')).not.toBeNull();
    expect(container.querySelector('.onboarding-preview input[type=checkbox]')).toBeNull();
    expect(calls('onboarding.startTask')).toHaveLength(0);
    expect(calls('onboarding.planBlueprint')).toHaveLength(0);
  });

  it('prevents late probe results from swapping the free choice and requires explicit choice for multiple local candidates', async () => {
    let resolveProbe!: (value: unknown) => void;
    const { type, button, calls, container } = await setup({
      'onboarding.probe': () =>
        new Promise((r) => {
          resolveProbe = r;
        }),
    });
    type('Summarize these notes');
    await flushUi();
    button('.first-dock .first-primary').click();
    await flushUi();
    // While probe is pending, no primary recommendation jumps under the cursor.
    expect(container.querySelector('.first-recommended')).toBeNull();
    expect(container.textContent).toContain('Checking this Mac');
    // Explicitly choose OpenCode Zen free trial, locking it against late probe arrival.
    const freeOption = [...container.querySelectorAll<HTMLButtonElement>('.first-option')].find((b) =>
      b.textContent?.includes('Try OpenCode Zen'),
    )!;
    freeOption.click();
    await flushUi();
    resolveProbe({
      candidates: [
        {
          id: 'local-cli:codex',
          tier: 'ready_local',
          kind: 'local_cli_reuse',
          label: 'Codex CLI',
          runtimeKind: 'codex',
          actionType: 'one_click_connect',
        },
      ],
    });
    await flushUi();
    expect(container.querySelector('.first-recommended strong')?.textContent).toContain('OpenCode Zen');
    expect(calls('models.connectLocalCodex')).toHaveLength(0);
  });

  it('does not auto-select when multiple local candidates are detected and displays local server chat model', async () => {
    const { type, button, calls, container } = await setup({
      'onboarding.probe': () => ({
        candidates: [
          {
            id: 'local-cli:codex',
            tier: 'ready_local',
            kind: 'local_cli_reuse',
            label: 'Codex CLI',
            runtimeKind: 'codex',
            actionType: 'one_click_connect',
          },
          {
            id: 'local-server:ollama',
            tier: 'ready_local',
            kind: 'local_server',
            label: 'Ollama',
            serverId: 'ollama',
            actionType: 'one_click_connect',
            detail: {
              baseUrl: 'http://127.0.0.1:11434/v1',
              protocol: 'openai-chat',
              models: [
                { modelId: 'all-minilm', name: 'all-minilm' },
                { modelId: 'llama3.2', name: 'Llama 3.2' },
                { modelId: 'qwen2.5', name: 'Qwen 2.5' },
              ],
            },
          },
        ],
      }),
    });
    type('Summarize notes');
    await flushUi();
    button('.first-dock .first-primary').click();
    await flushUi();
    // Multiple local candidates: no auto-selected primary card.
    expect(container.querySelector('.first-recommended')).toBeNull();
    const ollamaOption = [...container.querySelectorAll<HTMLButtonElement>('.first-option')].find((b) =>
      b.textContent?.includes('Ollama · Llama 3.2'),
    )!;
    expect(ollamaOption).toBeDefined();
    ollamaOption.click();
    await flushUi();
    expect(container.querySelector('.first-recommended strong')?.textContent).toContain('Ollama · Llama 3.2');
    // Multi-model local server connects without auto-sending so user can review model before send.
    expect(button('.first-recommended button').textContent).toBe('Connect');
    expect(calls('onboarding.startTask')).toHaveLength(0);
  });

  it('cancels in-flight ChatGPT and OAuth sessions when their dialogs close', async () => {
    let resolveChatGptStart!: (v: unknown) => void;
    const [chatGptOpen, setChatGptOpen] = createSignal(true);
    const chatGptView = renderWithProviders(
      () => (
        <Show when={chatGptOpen()}>
          <ChatGptConnect autoStart onClose={() => setChatGptOpen(false)} />
        </Show>
      ),
      {
        language: 'en',
        handlers: {
          'models.chatGptSignInStatus': () => ({ state: 'signed-out' }),
          'models.startChatGptSignIn': () =>
            new Promise((r) => {
              resolveChatGptStart = r;
            }),
          'models.cancelChatGptSignIn': () => ({ state: 'signed-out' }),
        },
      },
    );
    await flushUi();
    setChatGptOpen(false);
    await flushUi();
    resolveChatGptStart({ state: 'signing-in', authUrl: 'https://example.test/auth' });
    await flushUi();
    expect(
      chatGptView.bridge.calls.filter((c) => c.action === 'models.cancelChatGptSignIn').length,
    ).toBeGreaterThanOrEqual(1);
    chatGptView.unmount();

    let resolveOAuthStart!: (v: unknown) => void;
    const [oauthOpen, setOAuthOpen] = createSignal(true);
    const preset = providerPresets.find((p) => p.id === 'openrouter')!;
    const descriptor = providerOAuthDescriptor(preset.id)!;
    const oauthView = renderWithProviders(
      () => (
        <Show when={oauthOpen()}>
          <OAuthConnect autoStart preset={preset} descriptor={descriptor} onClose={() => setOAuthOpen(false)} />
        </Show>
      ),
      {
        language: 'en',
        handlers: {
          'models.startOAuth': () =>
            new Promise((r) => {
              resolveOAuthStart = r;
            }),
          'models.cancelOAuth': () => ({ ok: true }),
        },
      },
    );
    await flushUi();
    setOAuthOpen(false);
    await flushUi();
    resolveOAuthStart({
      sessionId: 'oa-late-1',
      phase: 'pending',
      flow: 'pkce',
      authUrl: 'https://example.test/oauth',
    });
    await flushUi();
    expect(oauthView.bridge.calls.filter((c) => c.action === 'models.cancelOAuth')).toEqual([
      { action: 'models.cancelOAuth', input: { sessionId: 'oa-late-1' } },
    ]);
    oauthView.unmount();
  });

  it('does not select unrelated connections or leave subscriptions when ProviderWizard is closed without connecting', async () => {
    let availableModels: Array<typeof model> = [];
    const { type, button, calls, container } = await setup({
      'onboarding.probe': () => ({
        candidates: [
          {
            id: 'direct:anthropic',
            tier: 'direct_signin',
            kind: 'oauth_provider',
            label: 'Claude',
            presetId: 'anthropic-api',
            runtimeKind: 'claude',
            actionType: 'open_wizard',
          },
        ],
      }),
      'onboarding.taskModels': () => availableModels,
      'models.localClaude': () => ({ available: false }),
      'models.cloudGuidance': () => ({ awsCredentialsDetected: false, gcpAdcDetected: false, localServices: {} }),
      'skills.discover': () => [],
      'tools.discoverLocalConfigs': () => ({ sourcesScanned: [], entries: [] }),
    });
    type('Hello');
    await flushUi();
    button('.first-dock .first-primary').click();
    await flushUi();
    // Simulate a background connection appearing before opening wizard.
    availableModels = [{ ...model, connectionId: 'bg-conn' }];
    const subBtn = [...container.querySelectorAll<HTMLButtonElement>('.first-option')].find((b) =>
      b.textContent?.includes('Use a subscription'),
    )!;
    subBtn.click();
    await flushUi();
    const claudeBtn = [...container.querySelectorAll<HTMLButtonElement>('.onboarding-connect-row')].find((b) =>
      b.textContent?.includes('Claude'),
    )!;
    claudeBtn.click();
    await flushUi();
    // Close the ProviderWizard modal via its close button.
    const closeBtn = container.querySelector<HTMLButtonElement>('dialog button[aria-label="Close"]')!;
    closeBtn.click();
    await flushUi();
    // Must remain inside "Use a subscription" and must NOT have selected bg-conn.
    expect(container.querySelector('.first-model h2')?.textContent).toContain('Use a subscription');
    expect(calls('onboarding.startTask')).toHaveLength(0);
  });

  it('preserves unrelated saved draft when submitting sample and offers restore after clearing input', async () => {
    saveDraft('My original important draft');
    const { button, input, container } = await setup({
      'onboarding.taskModels': () => [model],
    });
    expect(input().value).toBe('My original important draft');
    // Clearing input offers Restore saved draft.
    input().value = '';
    input().dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();
    const restoreBtn = [...container.querySelectorAll<HTMLButtonElement>('.first-extras button')].find((b) =>
      b.textContent?.includes('Restore saved draft'),
    )!;
    expect(restoreBtn).toBeDefined();
    restoreBtn.click();
    await flushUi();
    expect(input().value).toBe('My original important draft');

    // Trying sample and submitting sample must NOT wipe the unrelated saved draft.
    const sampleBtn = [...container.querySelectorAll<HTMLButtonElement>('.first-extras button')].find((b) =>
      b.textContent?.includes('Preview a weekly update'),
    )!;
    sampleBtn.click();
    await flushUi();
    button('.first-sample .first-primary').click();
    await flushUi();
    button('.first-dock .first-primary').click();
    await flushUi();
    expect(savedDraft()).toBe('My original important draft');
  });

  it('allows canceling blueprint planning and recovers from stale model selection errors', async () => {
    let resolvePlan!: (v: unknown) => void;
    let taskCall = 0;
    const { type, button, input, container } = await setup({
      'onboarding.taskModels': () => (taskCall === 0 ? [model] : []),
      'onboarding.planBlueprint': () =>
        new Promise((r) => {
          resolvePlan = r;
        }),
      'onboarding.startTask': () => {
        taskCall += 1;
        throw new HostFailure('MODEL_SELECTION_REQUIRED');
      },
    });
    // 1. Cancel planning restores editable input and ignores late result.
    type('Every Friday make a report');
    await flushUi();
    button('.first-dock .first-primary').click();
    await flushUi();
    const cancelBtn = [...container.querySelectorAll<HTMLButtonElement>('.first-dock button')].find(
      (b) => b.textContent === 'Cancel',
    )!;
    expect(cancelBtn).toBeDefined();
    cancelBtn.click();
    await flushUi();
    expect(input().readOnly).toBe(false);
    resolvePlan({ blueprint: {}, durationMs: 100 });
    await flushUi();
    expect(container.querySelector('.onboarding-preview')).toBeNull();

    // 2. Stale model selection clears on MODEL_SELECTION_REQUIRED and prompts reconnect.
    type('Simple summary');
    await flushUi();
    button('.first-dock .first-primary').click();
    await flushUi();
    expect(button('.first-picker').textContent).toContain('Connect a model');
  });
});
