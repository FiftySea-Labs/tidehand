import { createSignal, For } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CACHE_PURGE_ERROR_CODES,
  createHostQuery,
  HostFailure,
  reconcileHostQueryError,
} from '../../src/renderer/app/host';
import {
  clearAllQueryCache,
  getQueryCacheEntry,
  isSwrCacheableAction,
  stableQueryKey,
  SWR_CACHEABLE_ACTIONS,
} from '../../src/renderer/app/query-cache';
import { BotPage } from '../../src/renderer/features/bots/BotPage';
import type { Bot } from '../../src/renderer/features/bots/live-types';
import {
  INBOX_REFRESH_SCOPES,
  resolveInboxBatchRefreshScopes,
} from '../../src/renderer/features/operations/inbox/inbox-helpers';
import { InboxPage } from '../../src/renderer/features/operations/inbox/InboxPage';
import { ProjectFileStage } from '../../src/renderer/features/projects/ProjectFileStage';
import type { ProjectRecord } from '../../src/shared/projects';
import { createStreamingReveal } from '../../src/renderer/shared/execution/createStreamingReveal';
import { MarkdownContent } from '../../src/renderer/shared/execution/MarkdownContent';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const sampleBot: Bot = {
  id: 'bot-perf-1',
  version: 1,
  name: 'Harbor',
  role: 'Assistant',
  archived: false,
  updatedAt: 1_000,
};

const sampleProject: ProjectRecord = {
  id: 'prj-parallel-1',
  version: 1,
  name: 'Docs',
  rootPath: '/tmp/docs',
  extraReadPaths: [],
  immutableDirs: [],
  leadBotId: 'bot-perf-1',
  memberBotIds: [],
  groupChatIds: [],
  flowIds: [],
  scheduleIds: [],
  archived: false,
  lastActivityAt: 1_000,
  createdAt: 1_000,
  updatedAt: 1_000,
};

describe('Desktop streaming reveal singleton observer, Project SWR & parallel file stage, and scoped refreshes', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
    delete document.documentElement.dataset.appHidden;
    vi.restoreAllMocks();
    vi.useRealTimers();
    clearAllQueryCache();
  });

  it('creates 0 MutationObservers for 50 settled MarkdownContent rows and shares 1 singleton observer across active streams', async () => {
    vi.useFakeTimers();
    const OriginalMO = globalThis.MutationObserver;
    let observeCalls = 0;
    let disconnectCalls = 0;
    const activeInstances = new Set<MutationObserver>();

    class TrackingMutationObserver extends OriginalMO {
      override observe(target: Node, options?: MutationObserverInit) {
        if (target === document.documentElement) {
          observeCalls += 1;
          activeInstances.add(this);
        }
        return super.observe(target, options);
      }
      override disconnect() {
        if (activeInstances.delete(this)) {
          disconnectCalls += 1;
        }
        return super.disconnect();
      }
    }
    vi.stubGlobal('MutationObserver', TrackingMutationObserver);

    const rows = Array.from({ length: 50 }, (_, i) => `Historical message #${i} with **markdown** text.`);
    view = renderWithProviders(
      () => (
        <div>
          <For each={rows}>{(text) => <MarkdownContent text={text} streaming={false} />}</For>
        </div>
      ),
      { language: 'en' },
    );

    await vi.advanceTimersByTimeAsync(0);
    expect(observeCalls).toBe(0);
    expect(activeInstances.size).toBe(0);
    view.unmount();
    view = undefined;

    // Now mount 5 active streaming instances and push pending deltas to all 5: they must share 1 MutationObserver.
    const signals = Array.from({ length: 5 }, (_, i) => createSignal(`Start ${i}`));
    view = renderWithProviders(
      () => (
        <div>
          <For each={signals}>{(pair) => <MarkdownContent text={pair[0]()} streaming />}</For>
        </div>
      ),
      { language: 'en' },
    );

    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < signals.length; i += 1) {
      signals[i]![1](`Start ${i} with a long multi-word streaming payload that queues into the reveal buffer.`);
    }
    await vi.advanceTimersByTimeAsync(0);

    expect(observeCalls).toBe(1);
    expect(activeInstances.size).toBe(1);

    // Unmounting all streaming instances cleanly disconnects the shared observer.
    view.unmount();
    view = undefined;
    expect(disconnectCalls).toBe(1);
    expect(activeInstances.size).toBe(0);
  });

  it('skips trail allocations and prune timers on the default createStreamingReveal path', async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const [text, setText] = createSignal('Hello');
    const [streaming, setStreaming] = createSignal(true);
    let trailAccessor: (() => unknown[]) | undefined;

    view = renderWithProviders(
      () => {
        const reveal = createStreamingReveal({ text, streaming });
        trailAccessor = reveal.trail;
        return <div>{reveal.text()}</div>;
      },
      { language: 'en' },
    );

    await vi.advanceTimersByTimeAsync(0);
    const baselineTimeouts = setTimeoutSpy.mock.calls.length;
    setText('Hello world with more streaming content arriving over frames.');
    await vi.advanceTimersByTimeAsync(80);
    setStreaming(false);
    await vi.advanceTimersByTimeAsync(200);

    expect(trailAccessor?.()).toEqual([]);
    expect(setTimeoutSpy.mock.calls.length).toBe(baselineTimeouts);
  });

  it('includes Project, Inbox, Settings, and Executor Skills actions in SWR_CACHEABLE_ACTIONS while excluding projects.files.read', () => {
    const required = [
      'projects.list',
      'projects.get',
      'projects.files.listDir',
      'projects.conversations.list',
      'inbox.snapshot',
      'settings.get',
      'skills.listForExecutor',
    ];
    for (const action of required) {
      expect(SWR_CACHEABLE_ACTIONS.has(action)).toBe(true);
      expect(isSwrCacheableAction(action, {})).toBe(true);
    }
    expect(SWR_CACHEABLE_ACTIONS.has('projects.files.read')).toBe(false);
    expect(isSwrCacheableAction('projects.files.read', {})).toBe(false);
  });

  it('purges cached SWR entries and state on FILE_NOT_FOUND, PROJECT_NOT_FOUND, and FORBIDDEN', async () => {
    const scopedKey = 'local\u0000{"projectId":"prj-1"}';
    const prev = { key: scopedKey, data: { id: 'prj-1', name: 'Docs' }, loading: false };

    for (const code of ['FILE_NOT_FOUND', 'PROJECT_NOT_FOUND', 'FORBIDDEN'] as const) {
      expect(CACHE_PURGE_ERROR_CODES.has(code)).toBe(true);
      const next = reconcileHostQueryError({
        scopedKey,
        error: new HostFailure(code),
        prev,
      });
      expect(next.data).toBeUndefined();
      expect(next.error).toBeInstanceOf(HostFailure);
      expect(next.loading).toBe(false);
    }

    // Transient failures must retain previously loaded state.
    const transient = reconcileHostQueryError({
      scopedKey,
      error: new HostFailure('RPC_TIMEOUT'),
      prev,
    });
    expect(transient.data).toEqual(prev.data);

    // End-to-end SWR cache eviction via createHostQuery on deleted/forbidden project directory.
    for (const code of ['FILE_NOT_FOUND', 'PROJECT_NOT_FOUND', 'FORBIDDEN'] as const) {
      clearAllQueryCache();
      let failNext = false;
      const params = { projectId: 'prj-1', relPath: 'secret' };
      let queryHandle: ReturnType<typeof createHostQuery<{ entries: string[] }>> | undefined;

      view = renderWithProviders(
        () => {
          queryHandle = createHostQuery<{ entries: string[] }>('projects.files.listDir', () => params, false);
          return <div>{queryHandle.data()?.entries.length ?? 0}</div>;
        },
        {
          language: 'en',
          handlers: {
            'projects.files.listDir': () => {
              if (failNext) {
                throw new HostFailure(code);
              }
              return { entries: ['readme.md'] };
            },
          },
        },
      );

      await flushUi(4);
      expect(queryHandle?.data()).toEqual({ entries: ['readme.md'] });
      expect(getQueryCacheEntry('projects.files.listDir', stableQueryKey(params), 'local')).toBeDefined();

      failNext = true;
      queryHandle?.refresh();
      await flushUi(4);

      expect(queryHandle?.data()).toBeUndefined();
      expect(getQueryCacheEntry('projects.files.listDir', stableQueryKey(params), 'local')).toBeUndefined();

      view.unmount();
      view = undefined;
    }
  });

  it('includes all required domain refresh scopes in inbox-helpers', () => {
    expect(INBOX_REFRESH_SCOPES.triage).toEqual(expect.arrayContaining(['inbox_triage', 'runs']));
    expect(INBOX_REFRESH_SCOPES.attention).toEqual(
      expect.arrayContaining([
        'inbox_triage',
        'attention_requests',
        'attention_responses',
        'runs',
        'bot_sessions',
        'messages',
        'group_sessions',
        'group_rounds',
        'group_messages',
      ]),
    );
    expect(resolveInboxBatchRefreshScopes('dismiss')).toEqual(
      expect.arrayContaining([
        'inbox_triage',
        'runs',
        'follow_ups',
        'pending_briefings',
        'proactive_configs',
        'flow_optimization_suggestions',
        'flow_retrospective_state',
        'skill_learning_suggestions',
      ]),
    );
    expect(INBOX_REFRESH_SCOPES.undoInbox).toEqual(
      expect.arrayContaining([
        'inbox_triage',
        'runs',
        'bot_sessions',
        'group_sessions',
        'follow_ups',
        'memories',
        'memory_candidates',
        'project_memory_proposals',
        'pending_briefings',
        'proactive_configs',
        'flow_optimization_suggestions',
        'flow_retrospective_state',
        'skill_learning_suggestions',
      ]),
    );
  });

  it('ProjectFileStage starts backlinks and preview in parallel with projects.files.read before read resolves', async () => {
    const mdRead = createDeferred<Record<string, unknown>>();
    const startedActions: string[] = [];

    view = renderWithProviders(
      () => (
        <ProjectFileStage
          project={sampleProject}
          selection={{ kind: 'file', relPath: 'notes/spec.md' }}
          canWrite={true}
          isFullWidth={true}
          onSelectEntry={() => {}}
          onOpenConversation={() => {}}
          onFileMutated={() => {}}
        />
      ),
      {
        language: 'en',
        handlers: {
          'projects.files.read': () => {
            startedActions.push('projects.files.read');
            return mdRead.promise;
          },
          'projects.files.backlinks': () => {
            startedActions.push('projects.files.backlinks');
            return { backlinks: [] };
          },
          'projects.files.propertiesSummary': () => ({ properties: [], tags: [], totalIndexedFiles: 1 }),
          'projects.conversations.forFile': () => ({ conversations: [] }),
        },
      },
    );

    await flushUi(4);
    // Both `read` and `backlinks` must already have started while `mdRead` is still pending!
    expect(startedActions).toContain('projects.files.read');
    expect(startedActions).toContain('projects.files.backlinks');

    view.unmount();
    view = undefined;
    clearAllQueryCache();

    // Rich preview file (.pptx) must start `projects.files.preview` in parallel with `projects.files.read`.
    const pptxRead = createDeferred<Record<string, unknown>>();
    const pptxStarted: string[] = [];
    view = renderWithProviders(
      () => (
        <ProjectFileStage
          project={sampleProject}
          selection={{ kind: 'file', relPath: 'slides/deck.pptx' }}
          canWrite={true}
          isFullWidth={true}
          onSelectEntry={() => {}}
          onOpenConversation={() => {}}
          onFileMutated={() => {}}
        />
      ),
      {
        language: 'en',
        handlers: {
          'projects.files.read': () => {
            pptxStarted.push('projects.files.read');
            return pptxRead.promise;
          },
          'projects.files.preview': () => {
            pptxStarted.push('projects.files.preview');
            return { kind: 'pptx', slides: [] };
          },
          'projects.files.propertiesSummary': () => ({ properties: [], tags: [], totalIndexedFiles: 1 }),
          'projects.conversations.forFile': () => ({ conversations: [] }),
        },
      },
    );

    await flushUi(4);
    expect(pptxStarted).toContain('projects.files.read');
    expect(pptxStarted).toContain('projects.files.preview');
  });

  it('BotPage and InboxPage skip duplicate bots.list/botGroups.list when parent passes props and scope refreshes on mutations', async () => {
    const rpcCounts: Record<string, number> = {};
    const countRpc = (name: string) => {
      rpcCounts[name] = (rpcCounts[name] ?? 0) + 1;
    };

    view = renderWithProviders(
      () => {
        createHostQuery('flows.list', () => ({}), false);
        return (
          <BotPage
            bot={sampleBot}
            sessionId="sess-1"
            allBots={[sampleBot]}
            botGroups={[]}
            panel={{ open: false, overlay: false, toggle: () => {}, width: 320, setWidth: () => {} }}
          />
        );
      },
      {
        language: 'en',
        handlers: {
          'flows.list': () => {
            countRpc('flows.list');
            return [];
          },
          'bots.list': () => {
            countRpc('bots.list');
            return [sampleBot];
          },
          'botGroups.list': () => {
            countRpc('botGroups.list');
            return [];
          },
          'conversations.list': () => [
            {
              id: 'sess-1',
              version: 1,
              botId: sampleBot.id,
              title: 'Chat',
              purpose: 'chat',
              archived: false,
              updatedAt: 1_000,
            },
          ],
          'conversations.page': () => ({ items: [], hasMore: false }),
          'runs.list': () => [],
          'botTasks.list': () => [],
          'models.list': () => ({
            connections: [{ id: 'c1', name: 'Demo', provider: 'openai', enabled: true }],
            models: [],
            routes: [],
          }),
          'attention.list': () => [],
          'turnChanges.list': () => [],
          'controlActions.list': () => [],
          'runs.steerCapability': () => ({ mode: 'unsupported' }),
          'skills.listForExecutor': () => ({ items: [] }),
          'dictation.getState': () => ({ config: { enabled: false } }),
          'conversations.context': () => ({ usedTokens: 0, maxTokens: 128000 }),
          'conversations.markRead': () => ({ ok: true }),
          'terminals.listBackground': () => [],
        },
      },
    );

    await flushUi(6);
    expect(rpcCounts['bots.list'] ?? 0).toBe(0);
    expect(rpcCounts['botGroups.list'] ?? 0).toBe(0);

    view.unmount();
    view = undefined;
    clearAllQueryCache();

    // Verify InboxPage skips bots.list when passed from DesktopContent and uses scoped refresh on dismiss.
    let inboxFlowsCount = 0;
    let inboxBotsCount = 0;
    let inboxSnapshotCount = 0;
    view = renderWithProviders(
      () => {
        createHostQuery('flows.list', () => ({}), false);
        return <InboxPage bots={[sampleBot]} />;
      },
      {
        language: 'en',
        handlers: {
          'flows.list': () => {
            inboxFlowsCount += 1;
            return [];
          },
          'bots.list': () => {
            inboxBotsCount += 1;
            return [sampleBot];
          },
          'inbox.snapshot': () => {
            inboxSnapshotCount += 1;
            return {
              schemaVersion: 1,
              revision: inboxSnapshotCount,
              generatedAt: Date.now(),
              items: [
                {
                  id: 'inbox-fix-1',
                  kind: 'model_auth_issue',
                  group: 'fix',
                  ref: 'conn-1',
                  title: 'Key expired',
                  summary: 'Re-auth',
                  createdAt: 1_000,
                  updatedAt: 1_000,
                  fingerprint: 'fp-1',
                  availability: 'all',
                  blocking: false,
                  entity: { kind: 'system', id: 'system', name: 'System' },
                  batchActions: ['dismiss'],
                  payload: { connectionId: 'conn-1', connectionName: 'OpenAI', code: 'MODEL_AUTH_FAILED' },
                },
              ],
              unreadConversations: [],
              resolved: [],
              counts: { decide: 0, fix: 1, suggest: 0, actionable: 1, totalPending: 1, unread: 0 },
            };
          },
          'inbox.dismiss': () => ({ dismissedIds: ['inbox-fix-1'], undoToken: 'undo-1' }),
        },
      },
    );

    await flushUi(6);
    expect(inboxBotsCount).toBe(0);
    expect(inboxFlowsCount).toBe(1);
    const baselineSnapshots = inboxSnapshotCount;

    const dismissBtn = Array.from(view.container.querySelectorAll('button')).find((b) =>
      /dismiss/i.test(b.textContent ?? ''),
    );
    expect(dismissBtn).toBeTruthy();
    dismissBtn!.click();
    await flushUi(6);

    // Scoped refresh re-fetched `inbox.snapshot` without touching unrelated `flows.list`.
    expect(inboxSnapshotCount).toBeGreaterThan(baselineSnapshots);
    expect(inboxFlowsCount).toBe(1);
  });
});
