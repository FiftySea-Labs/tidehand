import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { bindSharedMobileDraftStore, makeBotDraftKey } from '../composer/draftStore';
import { canRegenerateMobileBotSessionTitle, canRegenerateMobileGroupSessionTitle } from '../security/aclPermissions';
import { DRAFT_NEW_SESSION_ID } from './botChatStore';
import { buildBotFallbackMentionItems, materializeMobileBotDraftSession } from './botFallbackMentions';
import { createSessionSwitchGuard } from './sessionSwitchGuard';

describe('mobile quick-new lazy draft & mention/title helpers (P0-2, P1-5, P2-4)', () => {
  it('clears __draft_new__ MMKV slot upon session materialization so next quick-new starts empty', async () => {
    const kv = new Map<string, string>();
    const store = bindSharedMobileDraftStore(() => ({
      getItem: async (k: string) => kv.get(k) ?? null,
      getItemSync: (k: string) => kv.get(k) ?? null,
      setItem: (k: string, v: string) => {
        kv.set(k, v);
      },
      removeItem: (k: string) => {
        kv.delete(k);
      },
      listKeys: async () => [...kv.keys()],
      clearAll: async () => {
        kv.clear();
      },
      isNativeMmkvActive: () => false,
      removeByPrefix: async (prefix: string) => {
        for (const k of kv.keys()) {
          if (k.startsWith(prefix)) kv.delete(k);
        }
      },
    }));

    const draftNewKey = makeBotDraftKey('bot-1', DRAFT_NEW_SESSION_ID);
    store.setDraft('host-1', draftNewKey, 'Sent message text');
    assert.equal(store.getDraft('host-1', draftNewKey), 'Sent message text');

    let activeSid: string | undefined;
    const guard = createSessionSwitchGuard();
    const createdId = await materializeMobileBotDraftSession({
      activeHostId: 'host-1',
      botId: 'bot-1',
      resolvedSessionId: undefined,
      draftModelOverride: undefined,
      projectId: undefined,
      guard,
      createBotConversation: async () => ({ id: 'sess-created-1' }),
      clearDraftModelOverride: () => {},
      setSessionId: (sid) => {
        activeSid = sid;
      },
    });

    assert.equal(createdId, 'sess-created-1');
    assert.equal(activeSid, 'sess-created-1');
    // Crucial P0-2 guarantee: __draft_new__ slot is cleared so next quick-new tap is empty!
    assert.equal(store.getDraft('host-1', draftNewKey), '');
  });

  it('localizes default session titles in fallback @session mention candidates (P2-4)', () => {
    const items = buildBotFallbackMentionItems({
      botId: 'bot-1',
      botName: 'Ada',
      defaultSessionTitle: '新对话',
      bots: [],
      flows: [],
      conversations: [
        { id: 's1', botId: 'bot-1', title: 'New conversation', titleSource: 'default', updatedAt: 10 },
        { id: 's2', botId: 'bot-1', title: '架构评审', titleSource: 'auto', updatedAt: 20 },
      ],
    });
    assert.equal(items.find((i) => i.id === 's1')?.label, '新对话');
    assert.equal(items.find((i) => i.id === 's2')?.label, '架构评审');
  });

  it('enforces session-owner ACL and non-empty checks on AI title regeneration (P1-5)', () => {
    const memberAcl = { principalId: 'member-1', isOwner: false } as never;
    const ownerAcl = { principalId: 'owner', isOwner: true } as never;

    // Empty pre-created session hidden even for owner.
    assert.equal(
      canRegenerateMobileBotSessionTitle(ownerAcl, false, { titleSource: 'default', ownerPrincipalId: 'owner' }),
      false,
    );
    // Non-empty session owned by owner: allowed for owner, hidden for non-owner member.
    assert.equal(
      canRegenerateMobileBotSessionTitle(ownerAcl, false, {
        titleSource: 'placeholder',
        lastAssistantMessageAt: 1000,
        ownerPrincipalId: 'owner',
      }),
      true,
    );
    assert.equal(
      canRegenerateMobileBotSessionTitle(memberAcl, false, {
        titleSource: 'placeholder',
        lastAssistantMessageAt: 1000,
        ownerPrincipalId: 'owner',
      }),
      false,
    );
    // Group session: empty hidden, non-owner hidden, own non-empty allowed.
    assert.equal(canRegenerateMobileGroupSessionTitle(ownerAcl, false, { nextSeq: 0, completedSeq: 0 }), false);
    assert.equal(
      canRegenerateMobileGroupSessionTitle(memberAcl, false, {
        ownerPrincipalId: 'owner',
        nextSeq: 2,
        completedSeq: 2,
      }),
      false,
    );
    assert.equal(
      canRegenerateMobileGroupSessionTitle(memberAcl, false, {
        ownerPrincipalId: 'member-1',
        nextSeq: 2,
        completedSeq: 2,
      }),
      true,
    );
  });
});
