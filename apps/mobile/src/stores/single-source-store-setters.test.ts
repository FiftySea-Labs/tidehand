import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { shallow } from 'zustand/shallow';
import type { MobileAttentionItem } from '../features/attention/attentionStore';
import type { MobileBotSummary, MobileChatMessage } from '../features/bots/botChatStore';
import type { MobileFlowSummary } from '../features/flows/flowStore';
import { currentMobileLanguage } from '../i18n';
import {
  resetAllRemoteStores,
  useAttentionStore,
  useChatStore,
  useFlowStore,
  useHostSessionStore,
  useRosterStore,
} from './remoteStores';
import { createRemoteStoreRefs, createRemoteStoreSetters, syncHostSessionBootDefaults } from './remoteStoreSetters';

describe('single-source Zustand store setters and refs', () => {
  beforeEach(() => {
    resetAllRemoteStores();
  });

  it('supports direct value and functional updater writes with single store commits and zero dual-state lag', () => {
    const setters = createRemoteStoreSetters();
    let rosterCommits = 0;
    let chatCommits = 0;
    let flowCommits = 0;
    const unsubRoster = useRosterStore.subscribe(() => {
      rosterCommits += 1;
    });
    const unsubChat = useChatStore.subscribe(() => {
      chatCommits += 1;
    });
    const unsubFlow = useFlowStore.subscribe(() => {
      flowCommits += 1;
    });

    try {
      const botA = { id: 'bot-a', name: 'Alpha' } as MobileBotSummary;
      const botB = { id: 'bot-b', name: 'Beta' } as MobileBotSummary;

      setters.setBots([botA]);
      assert.equal(rosterCommits, 1);
      assert.deepEqual(useRosterStore.getState().bots, [botA]);

      setters.setBots((prev) => [...prev, botB]);
      assert.equal(rosterCommits, 2);
      assert.deepEqual(useRosterStore.getState().bots, [botA, botB]);

      // Returning the exact previous reference skips notifying subscribers.
      setters.setBots((prev) => prev);
      assert.equal(rosterCommits, 2);

      const msg1: MobileChatMessage = { id: 'm-1', role: 'user', text: 'hello', createdAt: 100 };
      setters.setMessagesBySession((prev) => ({ ...prev, 'sess-1': [msg1] }));
      assert.equal(chatCommits, 1);
      assert.equal(useChatStore.getState().messagesBySession['sess-1']?.[0]?.text, 'hello');

      const flow1 = { id: 'flow-1', name: 'Daily Digest' } as MobileFlowSummary;
      setters.setFlows([flow1]);
      assert.equal(flowCommits, 1);
      assert.equal(useFlowStore.getState().flows[0]?.id, 'flow-1');
    } finally {
      unsubRoster();
      unsubChat();
      unsubFlow();
    }
  });

  it('derives hostOnlineEpoch, pendingAttentionCount, and active language atomically', () => {
    const setters = createRemoteStoreSetters();
    let hostCommits = 0;
    let attentionCommits = 0;
    const unsubHost = useHostSessionStore.subscribe(() => {
      hostCommits += 1;
    });
    const unsubAttention = useAttentionStore.subscribe(() => {
      attentionCommits += 1;
    });

    try {
      const initialEpoch = useHostSessionStore.getState().hostOnlineEpoch;
      setters.setConnectionState({ kind: 'online', route: 'lan', connectedAt: 1000 });
      assert.equal(hostCommits, 1);
      assert.equal(useHostSessionStore.getState().hostOnlineEpoch, initialEpoch + 1);

      setters.setLanguageState('zh-CN');
      assert.equal(hostCommits, 2);
      assert.equal(useHostSessionStore.getState().language, 'zh-CN');
      assert.equal(currentMobileLanguage(), 'zh-CN');

      // Writing identical primitive value is a zero-commit no-op.
      setters.setLanguageState('zh-CN');
      assert.equal(hostCommits, 2);

      const pendingItem: MobileAttentionItem = {
        id: 'att-1',
        version: 1,
        runId: 'run-1',
        kind: 'approval',
        status: 'pending',
        details: { summary: 'Run tests' },
        createdAt: 100,
      };
      setters.setAttentions([pendingItem]);
      assert.equal(attentionCommits, 1);
      assert.equal(useAttentionStore.getState().pendingAttentionCount, 1);

      setters.setAllPendingAttentions([{ ...pendingItem, hostId: 'host-1', hostAlias: 'MacBook' }]);
      assert.equal(attentionCommits, 2);
      assert.equal(useAttentionStore.getState().pendingAttentionCount, 1);
    } finally {
      unsubHost();
      unsubAttention();
    }
  });

  it('keeps store-backed refs synchronously consistent and preserves shallow selector stability for untouched slices', () => {
    const setters = createRemoteStoreSetters();
    const refs = createRemoteStoreRefs(setters);

    let hostCommits = 0;
    const unsubHost = useHostSessionStore.subscribe(() => {
      hostCommits += 1;
    });

    try {
      refs.hydrationStateRef.current = 'cached';
      assert.equal(hostCommits, 1);
      assert.equal(useHostSessionStore.getState().hydrationState, 'cached');
      assert.equal(refs.hydrationStateRef.current, 'cached');

      // Calling the matching setter with the same value immediately afterward is a no-op.
      setters.setHydrationState('cached');
      assert.equal(hostCommits, 1);

      const selectNavSlice = (s: ReturnType<typeof useHostSessionStore.getState>) => ({
        language: s.language,
        demoMode: s.demoMode,
        bootReady: s.bootReady,
      });
      const before = selectNavSlice(useHostSessionStore.getState());

      // Mutating unrelated host session fields must keep shallow equality true for unrelated slices.
      setters.setQuietStartUntil(999_999);
      setters.setSecurityEvents([{ at: 123, hostId: 'host-1', route: 'lan', event: 'verified' }]);
      const afterUnrelated = selectNavSlice(useHostSessionStore.getState());
      assert.equal(shallow(before, afterUnrelated), true);

      // Mutating a subscribed field breaks shallow equality as expected.
      setters.setBootReady(true);
      const afterSubscribed = selectNavSlice(useHostSessionStore.getState());
      assert.equal(shallow(before, afterSubscribed), false);
    } finally {
      unsubHost();
    }
  });

  it('restores language, testEntryEnabled, and gmsAvailable cleanly after Strict Mode unmount/remount resetAllRemoteStores()', () => {
    let hostCommits = 0;
    const unsubHost = useHostSessionStore.subscribe(() => {
      hostCommits += 1;
    });

    try {
      // Initial synchronous render initialization.
      syncHostSessionBootDefaults({
        initialLanguage: 'zh-CN',
        testEntryEnabled: true,
        gmsAvailable: false,
      });
      assert.equal(hostCommits, 1);
      assert.equal(useHostSessionStore.getState().language, 'zh-CN');
      assert.equal(useHostSessionStore.getState().testEntryEnabled, true);
      assert.equal(useHostSessionStore.getState().gmsAvailable, false);
      assert.equal(currentMobileLanguage(), 'zh-CN');

      // Initial mount effect running immediately afterward is a zero-commit no-op.
      syncHostSessionBootDefaults({
        initialLanguage: 'zh-CN',
        testEntryEnabled: true,
        gmsAvailable: false,
      });
      assert.equal(hostCommits, 1);

      // Simulate React Strict Mode unmount cleanup wiping all Zustand remote stores.
      resetAllRemoteStores();
      assert.equal(useHostSessionStore.getState().language, 'en');
      assert.equal(useHostSessionStore.getState().testEntryEnabled, false);
      assert.equal(useHostSessionStore.getState().gmsAvailable, true);

      // Simulate Strict Mode remount running the mount effect (even though render-time initializedRef stayed true).
      syncHostSessionBootDefaults({
        initialLanguage: 'zh-CN',
        testEntryEnabled: true,
        gmsAvailable: false,
      });
      assert.equal(useHostSessionStore.getState().language, 'zh-CN');
      assert.equal(useHostSessionStore.getState().testEntryEnabled, true);
      assert.equal(useHostSessionStore.getState().gmsAvailable, false);
      assert.equal(currentMobileLanguage(), 'zh-CN');
    } finally {
      unsubHost();
    }
  });
});
