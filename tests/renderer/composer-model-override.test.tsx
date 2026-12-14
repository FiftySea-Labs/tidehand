import { afterEach, describe, expect, it } from 'vitest';
import type { ModelSelection, Run } from '../../src/shared/host';
import { ComposerModelControl } from '../../src/renderer/features/bots/composer/ComposerModelControl';
import type { Bot, Conversation } from '../../src/renderer/features/bots/live-types';
import type { ModelDirectory } from '../../src/renderer/features/settings/model-types';
import { ChatTurnErrorCard } from '../../src/renderer/shared/execution/ChatTurnErrorCard';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

const MODELS: ModelDirectory = {
  selection: { kind: 'direct', connectionId: 'conn-default', modelId: 'default-1' },
  connections: [
    {
      id: 'conn-default',
      version: 1,
      name: 'Default Conn',
      kind: 'pi',
      enabled: true,
      identityEpoch: 1,
      hasCredential: true,
    },
    {
      id: 'conn-temp',
      version: 1,
      name: 'Temp Conn',
      kind: 'pi',
      enabled: true,
      identityEpoch: 1,
      hasCredential: true,
    },
  ],
  models: [
    {
      id: 'default-1',
      connectionId: 'conn-default',
      name: 'Default Model',
      modelKey: 'default-1',
      available: true,
      efforts: ['low', 'medium', 'high'],
      fast: true,
    },
    { id: 'temp-1', connectionId: 'conn-temp', name: 'Temp Opus', modelKey: 'temp-1', available: true },
  ],
  routes: [],
};

const BOT: Bot = {
  id: 'bot-1',
  version: 3,
  name: 'Analyst',
  role: 'Analyze data',
  archived: false,
  updatedAt: Date.now(),
  selection: { kind: 'direct', connectionId: 'conn-default', modelId: 'default-1' },
};

describe('ComposerModelControl & ChatTurnErrorCard session model override UX', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
  });

  it('renders highlighted override pill with inline reset invoking conversations.setModelOverride', async () => {
    const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
    const session: Conversation = {
      id: 'sess-1',
      version: 2,
      botId: 'bot-1',
      title: 'Deep Dive',
      purpose: 'chat',
      archived: false,
      updatedAt: Date.now(),
      modelOverride: { kind: 'direct', connectionId: 'conn-temp', modelId: 'temp-1' },
    };

    view = renderWithProviders(
      () => (
        <ComposerModelControl
          bot={BOT}
          session={session}
          models={MODELS}
          draftOverride={undefined}
          onDraftOverrideChange={() => undefined}
          open={false}
          onOpenChange={() => undefined}
        />
      ),
      {
        handlers: {
          'conversations.setModelOverride': (input) => {
            calls.push({ action: 'conversations.setModelOverride', input: (input ?? {}) as Record<string, unknown> });
            return { ...session, modelOverride: undefined };
          },
          'bots.save': (input) => {
            calls.push({ action: 'bots.save', input: (input ?? {}) as Record<string, unknown> });
            return BOT;
          },
        },
      },
    );
    await flushUi();

    const overrideGroup = view.container.querySelector('.composer-model-override');
    expect(overrideGroup).not.toBeNull();
    expect(overrideGroup?.textContent).toContain('Temp Opus');

    const resetBtn = view.container.querySelector<HTMLButtonElement>('.composer-model-reset-btn');
    expect(resetBtn).not.toBeNull();
    resetBtn!.click();
    await flushUi();

    const setCall = calls.find((c) => c.action === 'conversations.setModelOverride');
    expect(setCall).toBeDefined();
    expect(setCall?.input).toEqual({ botId: 'bot-1', sessionId: 'sess-1', selection: null });
    expect(calls.some((c) => c.action === 'bots.save')).toBe(false);
  });

  it('marks unavailable temporary override pill with is-unavailable class', async () => {
    const missingSel: ModelSelection = { kind: 'direct', connectionId: 'conn-removed', modelId: 'gone-1' };
    const session: Conversation = {
      id: 'sess-2',
      version: 1,
      botId: 'bot-1',
      title: 'Stale Override',
      purpose: 'chat',
      archived: false,
      updatedAt: Date.now(),
      modelOverride: missingSel,
    };

    view = renderWithProviders(() => (
      <ComposerModelControl
        bot={BOT}
        session={session}
        models={MODELS}
        draftOverride={undefined}
        onDraftOverrideChange={() => undefined}
        open={false}
        onOpenChange={() => undefined}
      />
    ));
    await flushUi();

    const overrideGroup = view.container.querySelector('.composer-model-override.is-unavailable');
    expect(overrideGroup).not.toBeNull();
  });

  it('surfaces Reset to default & retry CTA on ChatTurnErrorCard when session model override fails with model error', async () => {
    let resetClicked = 0;
    const failedRun: Run = {
      id: 'run-fail-1',
      status: 'failed',
      lastSeq: 1,
      createdAt: Date.now() - 2000,
      text: '',
      error: 'MODEL_NOT_FOUND',
      request: {
        requestId: 'req-fail-1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-2' },
        input: { text: 'Hello' },
      },
    };

    view = renderWithProviders(() => (
      <ChatTurnErrorCard
        run={failedRun}
        hasSessionModelOverride
        onResetModelAndRetry={() => {
          resetClicked += 1;
        }}
        onRetry={() => undefined}
      />
    ));
    await flushUi();

    const primaryBtn = view.container.querySelector<HTMLButtonElement>('.chat-error-btn.is-primary');
    expect(primaryBtn).not.toBeNull();
    expect(primaryBtn?.textContent).toContain('Reset to default & retry');
    primaryBtn!.click();
    expect(resetClicked).toBe(1);
  });

  it('exposes Reasoning Effort and Fast controls for the active default model when opening composer modal without override', async () => {
    const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
    const session: Conversation = {
      id: 'sess-default',
      version: 1,
      botId: 'bot-1',
      title: 'Default Session',
      purpose: 'chat',
      archived: false,
      updatedAt: Date.now(),
    };

    view = renderWithProviders(
      () => (
        <ComposerModelControl
          bot={BOT}
          session={session}
          models={MODELS}
          draftOverride={undefined}
          onDraftOverrideChange={() => undefined}
          open
          onOpenChange={() => undefined}
        />
      ),
      {
        handlers: {
          'models.list': () => MODELS,
          'conversations.setModelOverride': (input) => {
            calls.push({ action: 'conversations.setModelOverride', input: (input ?? {}) as Record<string, unknown> });
            return { ...session, modelOverride: (input as { selection?: ModelSelection })?.selection };
          },
          'bots.save': (input) => {
            calls.push({ action: 'bots.save', input: (input ?? {}) as Record<string, unknown> });
            return BOT;
          },
        },
      },
    );
    await flushUi();
    await flushUi();

    // Footer reset button should stay hidden when no session override is active yet.
    expect(document.body.querySelector('.model-picker-footer')).toBeNull();

    // Effort buttons for the active default model must be rendered and clickable.
    const highBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === 'high',
    );
    expect(highBtn).toBeDefined();
    highBtn!.click();
    await flushUi();

    const setCall = calls.find((c) => c.action === 'conversations.setModelOverride');
    expect(setCall?.input).toEqual({
      botId: 'bot-1',
      sessionId: 'sess-default',
      selection: { kind: 'direct', connectionId: 'conn-default', modelId: 'default-1', effort: 'high' },
    });
    expect(calls.some((c) => c.action === 'bots.save')).toBe(false);
  });
});
