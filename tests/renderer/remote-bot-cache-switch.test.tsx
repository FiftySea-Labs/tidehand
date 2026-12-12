import { createSignal, Match, Switch } from 'solid-js';
import { DEFAULT_APPEARANCE_PREFERENCE } from '../../src/shared/appearance';
import { afterEach, describe, expect, it } from 'vitest';
import type { WorkspaceFrameDocument } from '@tidehand/remote-protocol';
import { refreshHostViews } from '../../src/renderer/app/host';
import {
  clearAllQueryCache,
  getQueryCacheEntry,
  hydrateQueryCacheFromOfflineDocument,
  setQueryCacheEntry,
  setQueryCacheHostScope,
  stableQueryKey,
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

  it('discards stale in-flight composite hydration after refreshHostViews so newly sent messages are never rolled back', async () => {
    const botA = makeBot('bot-race', 'Race Bot');
    const remoteHost = makeRemoteHost('host-race-1');
    let releaseStaleComposite: (() => void) | undefined;

    view = renderWithProviders(() => <BotPage bot={botA} panel={dummyPanel} />, {
      language: 'zh-CN',
      remoteHost,
      handlers: {
        'conversations.openBot': async () => {
          await new Promise<void>((resolve) => {
            releaseStaleComposite = resolve;
          });
          // Stale snapshot taken before the user sent a new message.
          return {
            sessions: [
              { id: 'sess-race', botId: 'bot-race', title: 'Race', purpose: 'chat', archived: false, updatedAt: 100 },
            ],
            activeSessionId: 'sess-race',
            etag: 'etag-stale',
            page: {
              items: [{ id: 'm1', seq: 1, role: 'user', text: 'Cached initial prompt', createdAt: 100 }],
              hasMore: false,
            },
            activeRuns: [],
            latestFailedRun: null,
            turnChanges: [],
            controlActions: [],
          };
        },
        'conversations.list': () => [
          { id: 'sess-race', botId: 'bot-race', title: 'Race', purpose: 'chat', archived: false, updatedAt: 200 },
        ],
        'conversations.page': () => ({
          items: [
            { id: 'm1', seq: 1, role: 'user', text: 'Cached initial prompt', createdAt: 100 },
            { id: 'm2', seq: 2, role: 'user', text: 'Brand new sent message', createdAt: 200 },
          ],
          hasMore: false,
        }),
        'turnChanges.list': () => [],
        'controlActions.list': () => [],
        'runs.list': () => [],
        'botTasks.list': () => [],
        'attention.list': () => [],
        'models.list': () => ({ connections: [], models: [], routes: [], pickerPrefs: { pinned: [], recent: [] } }),
        'bots.list': () => [botA],
        'botGroups.list': () => [],
        'remoteClients.setViewedTopics': () => ({ topics: [] }),
      },
    });

    // Seed SWR cache as if returning to a previously visited BOT.
    setQueryCacheEntry(
      'conversations.list',
      stableQueryKey({ botId: 'bot-race', includeArchived: true }),
      [{ id: 'sess-race', botId: 'bot-race', title: 'Race', purpose: 'chat', archived: false, updatedAt: 100 }],
      { hostScope: 'host-race-1', notify: true },
    );
    setQueryCacheEntry(
      'conversations.page',
      stableQueryKey({ botId: 'bot-race', sessionId: 'sess-race', limit: 50 }),
      { items: [{ id: 'm1', seq: 1, role: 'user', text: 'Cached initial prompt', createdAt: 100 }], hasMore: false },
      { hostScope: 'host-race-1', notify: true },
    );
    await flushUi(3);
    expect(view.container.textContent).toContain('Cached initial prompt');

    // Simulate user sending a message (triggers refreshHostViews while composite fetch is still pending).
    refreshHostViews();
    await flushUi(5);
    expect(view.container.textContent).toContain('Brand new sent message');

    // Late arrival of the stale composite hydration must NOT overwrite the newer transcript!
    releaseStaleComposite?.();
    await flushUi(5);
    expect(view.container.textContent).toContain('Brand new sent message');
  });

  it('purges cached transcript from view and query-cache when background revalidation fails with ACL_FORBIDDEN', async () => {
    const botA = makeBot('bot-acl', 'ACL Bot');
    const remoteHost = makeRemoteHost('host-acl-1');
    remoteHost.capabilities = ['sync-v1']; // Legacy host path without composite hydration to test createHostQuery directly.
    let rejectWithAcl: (() => void) | undefined;

    view = renderWithProviders(() => <BotPage bot={botA} sessionId="sess-acl" panel={dummyPanel} />, {
      language: 'zh-CN',
      remoteHost,
      onInvoke: async (action) => {
        if (action === 'conversations.list') {
          return {
            ok: true,
            value: [
              {
                id: 'sess-acl',
                botId: 'bot-acl',
                title: 'Secret Chat',
                purpose: 'chat',
                archived: false,
                updatedAt: 100,
              },
            ],
          };
        }
        if (action === 'conversations.page') {
          await new Promise<void>((resolve) => {
            rejectWithAcl = resolve;
          });
          return { ok: false, error: { code: 'ACL_FORBIDDEN' } };
        }
        if (action === 'models.list') {
          return {
            ok: true,
            value: { connections: [], models: [], routes: [], pickerPrefs: { pinned: [], recent: [] } },
          };
        }
        if (action === 'dictation.getState') {
          return {
            ok: true,
            value: {
              config: { enabled: false, mode: 'local', language: 'auto', localModel: 'base' },
              availability: { supported: false, localModelDownloaded: false },
            },
          };
        }
        if (action === 'settings.get') {
          return { ok: true, value: { language: 'zh-CN', behavior: { remoteChatContentEnabled: false } } };
        }
        if (action === 'appearance.get') {
          return {
            ok: true,
            value: {
              preference: { ...DEFAULT_APPEARANCE_PREFERENCE, mode: 'light' },
              themes: [],
              customThemes: [],
              supportsVibrancy: false,
              fonts: { interfaceFonts: ['Geist'], codeFonts: ['Menlo'] },
              system: { dark: false, highContrast: false, reduceMotion: false },
            },
          };
        }
        return { ok: true, value: [] };
      },
    });

    const pageKey = stableQueryKey({ botId: 'bot-acl', sessionId: 'sess-acl', limit: 50 });
    setQueryCacheEntry(
      'conversations.page',
      pageKey,
      {
        items: [{ id: 'secret-1', seq: 1, role: 'assistant', text: 'Revoked secret content', createdAt: 100 }],
        hasMore: false,
      },
      { hostScope: 'host-acl-1', notify: true },
    );
    await flushUi(3);
    expect(view.container.textContent).toContain('Revoked secret content');

    rejectWithAcl?.();
    await flushUi(5);
    expect(view.container.textContent).not.toContain('Revoked secret content');
    expect(getQueryCacheEntry('conversations.page', pageKey, 'host-acl-1')).toBeUndefined();
  });
});
