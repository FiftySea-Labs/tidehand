import { createSignal, Match, Switch } from 'solid-js';
import { afterEach, describe, expect, it } from 'vitest';
import type { WorkspaceFrameDocument } from '@tidehand/remote-protocol';
import {
  clearAllQueryCache,
  hydrateQueryCacheFromOfflineDocument,
  setQueryCacheHostScope,
} from '../../src/renderer/app/query-cache';
import { BotPage } from '../../src/renderer/features/bots/BotPage';
import type { Bot } from '../../src/renderer/features/bots/live-types';
import type { RemoteHostPublicEntry } from '../../src/renderer/features/remote/remote-clients-types';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

function makeBot(id: string, name: string): Bot {
  return {
    id,
    version: 1,
    name,
    role: 'Assistant',
    archived: false,
  } as unknown as Bot;
}

function makeRemoteHost(hostId: string): RemoteHostPublicEntry {
  return {
    hostId,
    alias: `Remote ${hostId}`,
    hostName: hostId,
    fingerprint: 'abcd1234ef56',
    relayUrl: 'https://relay.tidehand.app',
    pairedAt: 1_760_000_000_000,
    connectionState: { kind: 'online', route: 'relay', connectedAt: 1_760_000_000_000 },
    route: 'relay',
    subscriptionMode: 'full',
    pendingAttentionCount: 0,
    capabilities: ['delta-sync-v1', 'sync-v1', 'compress-v1'],
    effectiveAcl: {
      principalId: 'owner',
      displayName: 'Owner',
      preset: 'owner',
      isOwner: true,
      aclVersion: 1,
      botModes: {},
      flowModes: {},
      capabilities: {
        canApproveTools: 'full',
        workspaceBrowseAndDiff: true,
        workspaceApplyUndo: true,
        artifactDownload: true,
        attachmentUpload: true,
        canSelectBotModel: true,
        canToggleSchedules: true,
      },
    },
  };
}

const dummyPanel = {
  open: false,
  overlay: false,
  toggle: () => {},
  close: () => {},
};

describe('Desktop remote BOT switching SWR cache & 1-RTT conversations.openBot', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
    clearAllQueryCache();
  });

  it('uses 1-RTT conversations.openBot on first visit and renders cached messages immediately with zero loading indicator on return', async () => {
    const botA = makeBot('bot-a', 'Alpha');
    const botB = makeBot('bot-b', 'Beta');
    const remoteHost = makeRemoteHost('host-relay-1');

    let openBotDeferred: (() => void) | undefined;
    let holdSecondOpenBot = false;
    const [activeBotId, setActiveBotId] = createSignal<'bot-a' | 'bot-b'>('bot-a');

    view = renderWithProviders(
      () => (
        <Switch>
          <Match when={activeBotId()} keyed>
            {(id) => <BotPage bot={id === 'bot-a' ? botA : botB} panel={dummyPanel} />}
          </Match>
        </Switch>
      ),
      {
        language: 'zh-CN',
        remoteHost,
        handlers: {
          'conversations.openBot': async (input) => {
            const bid = String(input?.botId ?? '');
            if (bid === 'bot-a' && holdSecondOpenBot) {
              await new Promise<void>((resolve) => {
                openBotDeferred = resolve;
              });
              return {
                sessions: [
                  {
                    id: 'sess-a',
                    botId: 'bot-a',
                    title: 'Alpha Main',
                    purpose: 'chat',
                    archived: false,
                    updatedAt: 200,
                  },
                ],
                activeSessionId: 'sess-a',
                etag: 'etag-a-2',
                page: {
                  items: [
                    { id: 'ma-1', seq: 1, role: 'user', text: 'First question to Alpha', createdAt: 100 },
                    { id: 'ma-2', seq: 2, role: 'assistant', text: 'Updated reply from Alpha', createdAt: 200 },
                  ],
                  hasMore: false,
                },
                activeRuns: [],
                latestFailedRun: null,
                turnChanges: [],
                controlActions: [],
              };
            }
            if (bid === 'bot-a') {
              return {
                sessions: [
                  {
                    id: 'sess-a',
                    botId: 'bot-a',
                    title: 'Alpha Main',
                    purpose: 'chat',
                    archived: false,
                    updatedAt: 100,
                  },
                ],
                activeSessionId: 'sess-a',
                etag: 'etag-a-1',
                page: {
                  items: [{ id: 'ma-1', seq: 1, role: 'user', text: 'First question to Alpha', createdAt: 100 }],
                  hasMore: false,
                },
                activeRuns: [],
                latestFailedRun: null,
                turnChanges: [],
                controlActions: [],
              };
            }
            return {
              sessions: [
                { id: 'sess-b', botId: 'bot-b', title: 'Beta Main', purpose: 'chat', archived: false, updatedAt: 150 },
              ],
              activeSessionId: 'sess-b',
              etag: 'etag-b-1',
              page: {
                items: [{ id: 'mb-1', seq: 1, role: 'assistant', text: 'Hello from Beta', createdAt: 150 }],
                hasMore: false,
              },
              activeRuns: [],
              latestFailedRun: null,
              turnChanges: [],
              controlActions: [],
            };
          },
          'runs.list': () => [],
          'botTasks.list': () => [],
          'attention.list': () => [],
          'models.list': () => ({ connections: [], models: [], routes: [], pickerPrefs: { pinned: [], recent: [] } }),
          'bots.list': () => [botA, botB],
          'botGroups.list': () => [],
          'remoteClients.setViewedTopics': () => ({ topics: [] }),
        },
      },
    );
    setQueryCacheHostScope('host-relay-1');

    await flushUi(6);

    // 1. First visit hydrated via conversations.openBot without separate conversations.list/page calls.
    expect(view.container.textContent).toContain('First question to Alpha');
    expect(view.container.querySelector('.live-loading')).toBeNull();
    const openCallsAfterFirst = view.bridge.calls.filter((c) => c.action === 'conversations.openBot');
    const separateListCalls = view.bridge.calls.filter((c) => c.action === 'conversations.list');
    const separatePageCalls = view.bridge.calls.filter((c) => c.action === 'conversations.page');
    expect(openCallsAfterFirst.length).toBeGreaterThanOrEqual(1);
    expect(separateListCalls.length).toBe(0);
    expect(separatePageCalls.length).toBe(0);

    // 2. Switch to Bot B (unmounts Bot A via keyed Match).
    setActiveBotId('bot-b');
    await flushUi(6);
    expect(view.container.textContent).toContain('Hello from Beta');

    // 3. Switch back to Bot A while remote composite hydration is held pending (simulating high-RTT relay):
    //    cached transcript must render IMMEDIATELY with ZERO "正在加载…" indicator!
    holdSecondOpenBot = true;
    setActiveBotId('bot-a');
    await flushUi(2);
    expect(view.container.textContent).toContain('First question to Alpha');
    expect(view.container.querySelector('.live-loading')).toBeNull();
    expect(view.container.textContent).not.toContain('正在加载');

    // 4. When background composite hydration resolves, new reply merges seamlessly without flickering.
    openBotDeferred?.();
    await flushUi(6);
    expect(view.container.textContent).toContain('Updated reply from Alpha');
  });

  it('renders cold-start offline disk cache immediately before remote composite hydration returns', async () => {
    const botA = makeBot('bot-cold', 'Cold Bot');
    const remoteHost = makeRemoteHost('host-cold-1');
    let releaseOpenBot: (() => void) | undefined;

    const offlineDoc: WorkspaceFrameDocument = {
      v: 1,
      hostId: 'host-cold-1',
      savedAt: 1_760_000_000_000,
      bots: [{ id: 'bot-cold', name: 'Cold Bot' }],
      botGroups: [],
      flowGroups: [],
      sidebarPrefs: null,
      groupChats: [],
      flows: [],
      schedules: [],
      hostMeta: null,
      inboxSnapshot: null,
      conversationsByBot: {
        'bot-cold': [{ id: 'sess-cold', botId: 'bot-cold', title: 'Cold Chat', updatedAt: 500 }],
      },
      recentSessions: [
        {
          botId: 'bot-cold',
          sessionId: 'sess-cold',
          title: 'Cold Chat',
          lastSeq: 1,
          updatedAt: 500,
          messages: [{ id: 'm-disk-1', role: 'assistant', text: 'Hydrated from disk before relay', createdAt: 500 }],
        },
      ],
      recentGroupSessions: [],
    };

    view = renderWithProviders(() => <BotPage bot={botA} panel={dummyPanel} />, {
      language: 'zh-CN',
      remoteHost,
      handlers: {
        'conversations.openBot': async () => {
          await new Promise<void>((resolve) => {
            releaseOpenBot = resolve;
          });
          return {
            sessions: [
              {
                id: 'sess-cold',
                botId: 'bot-cold',
                title: 'Cold Chat',
                purpose: 'chat',
                archived: false,
                updatedAt: 600,
              },
            ],
            activeSessionId: 'sess-cold',
            etag: 'etag-cold-live',
            page: {
              items: [
                { id: 'm-disk-1', seq: 1, role: 'assistant', text: 'Hydrated from disk before relay', createdAt: 500 },
                { id: 'm-live-2', seq: 2, role: 'assistant', text: 'Live synced message', createdAt: 600 },
              ],
              hasMore: false,
            },
            activeRuns: [],
            latestFailedRun: null,
            turnChanges: [],
            controlActions: [],
          };
        },
        'runs.list': () => [],
        'botTasks.list': () => [],
        'attention.list': () => [],
        'models.list': () => ({ connections: [], models: [], routes: [], pickerPrefs: { pinned: [], recent: [] } }),
        'bots.list': () => [botA],
        'botGroups.list': () => [],
        'remoteClients.setViewedTopics': () => ({ topics: [] }),
      },
    });

    setQueryCacheHostScope('host-cold-1');
    hydrateQueryCacheFromOfflineDocument('host-cold-1', offlineDoc);
    await flushUi(3);

    // Cached message from disk is already visible while relay composite hydration is still pending.
    expect(view.container.textContent).toContain('Hydrated from disk before relay');
    expect(view.container.querySelector('.live-loading')).toBeNull();

    releaseOpenBot?.();
    await flushUi(6);
    expect(view.container.textContent).toContain('Live synced message');
  });
});
