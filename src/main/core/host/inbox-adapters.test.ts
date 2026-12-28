import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { UnifiedInboxItem } from '@tidehand/remote-protocol';
import { buildFailClosedPolicy, OWNER_PRINCIPAL_ID, type PrincipalAclPolicy } from '../../remote/acl/types';
import { createRemoteAclEnforcer } from '../../remote/acl/enforcer';
import { createHostInboxAdapters } from './inbox-adapters';

function makeItem(overrides: Partial<UnifiedInboxItem> = {}): UnifiedInboxItem {
  return {
    id: 'item-1',
    kind: 'failed_bot_turn',
    severity: 'warning',
    availability: 'everywhere',
    title: 'Failed turn',
    entity: { kind: 'bot', id: 'bot-1', sessionId: 'sess-1', runId: 'run-1' },
    payload: { runId: 'run-1' },
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  } as UnifiedInboxItem;
}

describe('createHostInboxAdapters M18 authorization matrix', () => {
  it('supports destructured canActOnItem without implicit this and enforces M18 boundaries', () => {
    const memberPolicy: PrincipalAclPolicy = {
      ...buildFailClosedPolicy('member:alice'),
      bots: {
        defaultMode: 'none',
        grants: { 'bot-1': 'chat_isolated', 'bot-ro': 'read_only' },
        canCreateDedicatedBot: false,
      },
      flows: {
        defaultMode: 'none',
        grants: { 'flow-run': 'run', 'flow-ro': 'view_results' },
        canToggleSchedules: false,
      },
      groups: {
        defaultMode: 'none',
        grants: { 'grp-1': 'chat_shared' },
      },
    };

    const records = new Map<string, Record<string, unknown>>([
      [
        'bot_sessions:sess-1',
        { id: 'sess-1', botId: 'bot-1', ownerPrincipalId: 'member:alice', visibility: 'private' },
      ],
      [
        'bot_sessions:sess-owner',
        { id: 'sess-owner', botId: 'bot-1', ownerPrincipalId: OWNER_PRINCIPAL_ID, visibility: 'private' },
      ],
      [
        'runs:run-1',
        {
          id: 'run-1',
          status: 'failed',
          request: {
            executor: { kind: 'bot', id: 'bot-1' },
            target: { sessionId: 'sess-1' },
            origin: { kind: 'remote_mobile', principalId: 'member:alice' },
          },
        },
      ],
      [
        'runs:run-owner',
        {
          id: 'run-owner',
          status: 'failed',
          request: {
            executor: { kind: 'bot', id: 'bot-1' },
            target: { sessionId: 'sess-1' },
            origin: { kind: 'desktop', principalId: OWNER_PRINCIPAL_ID },
          },
        },
      ],
    ]);

    const adapters = createHostInboxAdapters({
      store: {
        get: (table: string, id: string) => records.get(`${table}:${id}`),
        list: () => [],
      } as never,
      domains: { handlers: {} } as never,
      remoteAcl: {
        resolvePolicy: () => memberPolicy,
      } as never,
      getRemoteService: () => undefined,
      invokeAction: async () => ({ ok: true, value: {} }),
      warn: () => {},
    });

    // Must not throw when getRemoteService() returns undefined.
    assert.deepEqual(adapters.getPendingPairings?.(), []);

    // Destructure authorize methods to verify zero reliance on `this`.
    assert.ok(adapters.authorize);
    const { canReadItem, canActOnItem, canAccessUnreadSession } = adapters.authorize;

    // Owner always permitted
    assert.equal(canReadItem(OWNER_PRINCIPAL_ID, makeItem({ availability: 'host_local_only' })), true);
    assert.equal(canActOnItem(OWNER_PRINCIPAL_ID, 'apply_memory', makeItem()), true);

    // Non-owner blocked on host_local_only, memory_candidate, flow_optimization, system
    assert.equal(canReadItem('member:alice', makeItem({ availability: 'host_local_only' })), false);
    assert.equal(canReadItem('member:alice', makeItem({ kind: 'memory_candidate' })), false);
    assert.equal(canReadItem('member:alice', makeItem({ kind: 'flow_optimization' })), false);
    assert.equal(canReadItem('member:alice', makeItem({ kind: 'skill_learning_suggestion' })), false);
    assert.equal(
      canReadItem('member:alice', makeItem({ entity: { kind: 'system', id: 'sys', name: 'System' } })),
      false,
    );

    // Session ownership isolation
    assert.equal(
      canReadItem('member:alice', makeItem({ entity: { kind: 'bot', id: 'bot-1', name: 'Bot', sessionId: 'sess-1' } })),
      true,
    );
    assert.equal(
      canReadItem(
        'member:alice',
        makeItem({ entity: { kind: 'bot', id: 'bot-1', name: 'Bot', sessionId: 'sess-owner' } }),
      ),
      false,
    );

    // Actions via destructured canActOnItem
    assert.equal(canActOnItem('member:alice', 'retry_run', makeItem()), true);
    assert.equal(
      canActOnItem(
        'member:alice',
        'retry_run',
        makeItem({
          entity: { kind: 'bot', id: 'bot-1', name: 'Bot', sessionId: 'sess-1', runId: 'run-owner' },
          payload: { runId: 'run-owner' },
        }),
      ),
      false,
    );
    assert.equal(canActOnItem('member:alice', 'apply_memory', makeItem()), false);
    assert.equal(
      canActOnItem(
        'member:alice',
        'retry_run',
        makeItem({ kind: 'failed_flow_run', entity: { kind: 'flow', id: 'flow-run', name: 'Flow Run' } }),
      ),
      true,
    );
    assert.equal(
      canActOnItem(
        'member:alice',
        'retry_run',
        makeItem({ kind: 'failed_flow_run', entity: { kind: 'flow', id: 'flow-ro', name: 'Flow View' } }),
      ),
      false,
    );

    // Unread session visibility
    assert.equal(canAccessUnreadSession('member:alice', 'bot', 'bot-1', 'sess-1'), true);
    assert.equal(canAccessUnreadSession('member:alice', 'bot', 'bot-1', 'sess-owner'), false);

    // Group failed_bot_turn & switch_offer lane isolation for non-owner guests
    records.set('group_chats:grp-1', {
      id: 'grp-1',
      version: 1,
      name: 'Shared Group',
      memberBotIds: ['bot-1', 'bot-secret'],
    });
    records.set('group_sessions:gsess-shared', {
      id: 'gsess-shared',
      version: 1,
      groupChatId: 'grp-1',
      ownerPrincipalId: OWNER_PRINCIPAL_ID,
      visibility: 'shared',
    });
    records.set('runs:run-grp-owner', {
      id: 'run-grp-owner',
      status: 'failed',
      request: {
        trigger: 'group_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'gsess-shared' },
        origin: { kind: 'desktop', principalId: OWNER_PRINCIPAL_ID },
      },
    });
    records.set('runs:run-grp-alice-secret-bot', {
      id: 'run-grp-alice-secret-bot',
      status: 'failed',
      request: {
        trigger: 'group_message',
        executor: { kind: 'bot', id: 'bot-secret' },
        target: { sessionId: 'gsess-shared' },
        origin: { kind: 'remote_mobile', principalId: 'member:alice' },
      },
    });
    records.set('runs:run-grp-alice-ok', {
      id: 'run-grp-alice-ok',
      status: 'failed',
      request: {
        trigger: 'group_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'gsess-shared' },
        origin: { kind: 'remote_mobile', principalId: 'member:alice' },
      },
    });
    const grpItem = (runId: string, botId: string) =>
      makeItem({
        kind: 'failed_bot_turn',
        group: 'fix',
        entity: { kind: 'group', id: 'grp-1', name: 'Shared Group', sessionId: 'gsess-shared', runId },
        payload: { runId, botId },
      });
    // Alice cannot read Owner's failed group run or an unauthorized member BOT's failed run,
    // but can read her own failed run on an authorized member BOT.
    assert.equal(canReadItem('member:alice', grpItem('run-grp-owner', 'bot-1')), false);
    assert.equal(canReadItem('member:alice', grpItem('run-grp-alice-secret-bot', 'bot-secret')), false);
    assert.equal(canReadItem('member:alice', grpItem('run-grp-alice-ok', 'bot-1')), true);

    // Remote `inbox.snapshot` result filter must enforce the exact same group-lane & member-BOT ACL
    // across `items`, `resolved`, and `counts`.
    const enforcer = createRemoteAclEnforcer({
      store: {
        get: (table: string, id: string) => records.get(`${table}:${id}`),
        list: () => [],
      } as never,
      aclStore: {
        resolvePolicy: () => memberPolicy,
      } as never,
    });
    const rawSnapshot = {
      items: [
        grpItem('run-grp-owner', 'bot-1'),
        grpItem('run-grp-alice-secret-bot', 'bot-secret'),
        grpItem('run-grp-alice-ok', 'bot-1'),
      ],
      unreadConversations: [],
      resolved: [
        {
          id: 'res-owner',
          kind: 'failed_bot_turn',
          ref: 'group:gsess-shared:bot-1',
          entity: {
            kind: 'group',
            id: 'grp-1',
            name: 'Shared Group',
            sessionId: 'gsess-shared',
            runId: 'run-grp-owner',
          },
          resolvedAt: 2000,
        },
        {
          id: 'res-alice-ok',
          kind: 'failed_bot_turn',
          ref: 'group:gsess-shared:bot-1',
          entity: {
            kind: 'group',
            id: 'grp-1',
            name: 'Shared Group',
            sessionId: 'gsess-shared',
            runId: 'run-grp-alice-ok',
          },
          resolvedAt: 2000,
        },
      ],
      counts: { actionable: 3, decide: 0, fix: 3, review: 0, unread: 0, total: 3 },
    };
    const filtered = enforcer.filterRpcResult(memberPolicy, 'inbox.snapshot', {}, rawSnapshot) as {
      items: Array<{ entity: { runId?: string } }>;
      resolved: Array<{ id: string }>;
      counts: { fix: number; total: number };
    };
    assert.deepEqual(
      filtered.items.map((entry) => entry.entity.runId),
      ['run-grp-alice-ok'],
    );
    assert.deepEqual(
      filtered.resolved.map((entry) => entry.id),
      ['res-alice-ok'],
    );
    assert.equal(filtered.counts.fix, 1);
  });
});
