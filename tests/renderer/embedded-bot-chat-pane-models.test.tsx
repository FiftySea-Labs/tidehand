import { afterEach, describe, expect, it } from 'vitest';
import { EmbeddedBotChatPane } from '../../src/renderer/features/bots/EmbeddedBotChatPane';
import type { Bot } from '../../src/renderer/features/bots/live-types';
import type { ModelDirectory } from '../../src/renderer/features/settings/model-types';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

let rendered: RenderedView | undefined;

afterEach(() => {
  rendered?.unmount();
  rendered = undefined;
});

const sampleBot: Bot = {
  id: 'bot-embedded-1',
  version: 1,
  name: 'Helper',
  role: 'Assistant',
  archived: false,
  updatedAt: 1,
};

const emptyModelDirectory: ModelDirectory = {
  connections: [],
  models: [],
  routes: [],
};

describe('EmbeddedBotChatPane models query', () => {
  it('queries models.list (never models.directory) when props.models is undefined', async () => {
    rendered = renderWithProviders(() => <EmbeddedBotChatPane bot={sampleBot} sessionId="sess-1" />, {
      handlers: {
        'conversations.list': () => [{ id: 'sess-1', botId: sampleBot.id, title: 'Chat', updatedAt: 1 }],
        'conversations.page': () => ({ items: [] }),
        'runs.list': () => [],
        'turnChanges.list': () => [],
        'controlActions.list': () => [],
        'attention.list': () => [],
        'models.list': () => emptyModelDirectory,
      },
    });
    await flushUi();

    const actions = rendered.bridge.calls.map((c) => c.action);
    expect(actions).toContain('models.list');
    expect(actions).not.toContain('models.directory');
  });

  it('skips querying models.list when props.models is provided by the parent', async () => {
    rendered = renderWithProviders(
      () => <EmbeddedBotChatPane bot={sampleBot} sessionId="sess-1" models={emptyModelDirectory} />,
      {
        handlers: {
          'conversations.list': () => [{ id: 'sess-1', botId: sampleBot.id, title: 'Chat', updatedAt: 1 }],
          'conversations.page': () => ({ items: [] }),
          'runs.list': () => [],
          'turnChanges.list': () => [],
          'controlActions.list': () => [],
          'attention.list': () => [],
          'models.list': () => emptyModelDirectory,
        },
      },
    );
    await flushUi();

    const actions = rendered.bridge.calls.map((c) => c.action);
    expect(actions).not.toContain('models.list');
    expect(actions).not.toContain('models.directory');
  });
});
