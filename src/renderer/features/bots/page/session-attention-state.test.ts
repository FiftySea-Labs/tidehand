import assert from 'node:assert/strict';
import test from 'node:test';
import type { Run } from '../../../../shared/host';
import { hasScopedPendingAskUser } from './session-attention-state';

test('hasScopedPendingAskUser matches only eligible ask_user cards and rejects approvals and security inputs', () => {
  const run = { id: 'run-1', status: 'waiting_input' } as Run;
  const scope = { botId: 'bot-1', sessionId: 'sess-1' };

  assert.equal(
    hasScopedPendingAskUser(
      [
        {
          id: 'a1',
          runId: 'run-1',
          kind: 'input',
          status: 'pending',
          version: 1,
          details: { type: 'ask_user' },
          createdAt: 1,
        },
      ],
      [run],
      scope,
    ),
    true,
  );

  // Bubbled child ask_user card
  assert.equal(
    hasScopedPendingAskUser(
      [
        {
          id: 'a2',
          runId: 'child-run-9',
          kind: 'input',
          status: 'pending',
          version: 1,
          details: { type: 'ask_user', rootBotId: 'bot-1', rootSessionId: 'sess-1' },
          createdAt: 1,
        },
      ],
      [run],
      scope,
    ),
    true,
  );

  // Rejects approval, secret_handoff, device_location, mcp_setup
  for (const blocked of [
    { kind: 'approval' as const, details: { type: 'tool_approval' } },
    { kind: 'input' as const, details: { type: 'secret_handoff', secretHandoff: true } },
    { kind: 'input' as const, details: { type: 'device_location', ephemeralPrivacy: true } },
    { kind: 'input' as const, details: { type: 'mcp_setup', requesterOnly: true } },
  ]) {
    assert.equal(
      hasScopedPendingAskUser(
        [{ id: 'b1', runId: 'run-1', status: 'pending', version: 1, createdAt: 1, ...blocked }],
        [run],
        scope,
      ),
      false,
    );
  }

  // Rejects ask_user when a sibling approval is pending on the same run
  assert.equal(
    hasScopedPendingAskUser(
      [
        {
          id: 'a1',
          runId: 'run-1',
          kind: 'input',
          status: 'pending',
          version: 1,
          details: { type: 'ask_user' },
          createdAt: 1,
        },
        {
          id: 'ap1',
          runId: 'run-1',
          kind: 'approval',
          status: 'pending',
          version: 1,
          details: { type: 'tool_approval' },
          createdAt: 2,
        },
      ],
      [run],
      scope,
    ),
    false,
  );
});
