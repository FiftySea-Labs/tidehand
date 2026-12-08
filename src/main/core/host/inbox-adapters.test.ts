import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { UnifiedInboxItem } from '@tidehand/remote-protocol';
import { buildFailClosedPolicy, OWNER_PRINCIPAL_ID, type PrincipalAclPolicy } from '../../remote/acl/types';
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
  });
});
