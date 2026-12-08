import assert from 'node:assert/strict';
import test from 'node:test';
import type { Run } from '../../../../shared/host';
import {
  hasScopedPendingAskUser,
  isDirectAskUserReplyReady,
  resolveBotComposerPrimaryMode,
} from './session-attention-state';

function makeRun(id: string, overrides: Partial<Run> = {}): Run {
  return {
    id,
    status: 'waiting_input',
    request: {
      requestId: `req-${id}`,
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
    },
    lastSeq: 1,
    createdAt: 1,
    text: '',
    ...overrides,
  };
}

test('hasScopedPendingAskUser matches only owner interactive ask_user cards and rejects approvals, security flags, non-owner, and detached runs', () => {
  const ownerRun = makeRun('run-1');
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
      [ownerRun],
      scope,
    ),
    true,
  );

  // Bubbled child ask_user card with valid owner rootRunId
  assert.equal(
    hasScopedPendingAskUser(
      [
        {
          id: 'a2',
          runId: 'child-run-9',
          kind: 'input',
          status: 'pending',
          version: 1,
          details: { type: 'ask_user', rootRunId: 'run-1', rootBotId: 'bot-1', rootSessionId: 'sess-1' },
          createdAt: 1,
        },
      ],
      [ownerRun],
      scope,
    ),
    true,
  );

  // Bubbled child card missing rootRunId fails closed
  assert.equal(
    hasScopedPendingAskUser(
      [
        {
          id: 'a2-missing-root',
          runId: 'child-run-9',
          kind: 'input',
          status: 'pending',
          version: 1,
          details: { type: 'ask_user', rootBotId: 'bot-1', rootSessionId: 'sess-1' },
          createdAt: 1,
        },
      ],
      [ownerRun],
      scope,
    ),
    false,
  );

  // Rejects approval, secret_handoff, device_location, mcp_setup, and security-flagged ask_user
  for (const blocked of [
    { kind: 'approval' as const, details: { type: 'tool_approval' } },
    { kind: 'input' as const, details: { type: 'secret_handoff', secretHandoff: true } },
    { kind: 'input' as const, details: { type: 'device_location', ephemeralPrivacy: true } },
    { kind: 'input' as const, details: { type: 'mcp_setup', requesterOnly: true } },
    { kind: 'input' as const, details: { type: 'ask_user', ownerDmOnly: true } },
    { kind: 'input' as const, details: { type: 'ask_user', approvalRoute: 'owner_dm_only' } },
    { kind: 'input' as const, details: { type: 'ask_user', nonBypassableOnTrustedUpgrade: true } },
  ]) {
    assert.equal(
      hasScopedPendingAskUser(
        [{ id: 'b1', runId: 'run-1', status: 'pending', version: 1, createdAt: 1, ...blocked }],
        [ownerRun],
        scope,
      ),
      false,
    );
  }

  // Rejects non-owner, non-owner channel, and detached runs
  const nonOwnerRun = makeRun('run-member', {
    request: {
      ...ownerRun.request,
      origin: { kind: 'remote_mobile', principalId: 'member-1' },
    },
  });
  const guestChannelRun = makeRun('run-guest', {
    request: {
      ...ownerRun.request,
      origin: { kind: 'channel', chatType: 'direct', channelId: 'ch-1', senderId: 'u2', isOwner: false },
    },
  });
  const detachedRun = makeRun('run-detached', {
    request: { ...ownerRun.request, detachFromParent: true },
  });
  const asyncTaskRun = makeRun('run-async', {
    request: { ...ownerRun.request, origin: { asyncTask: true } },
  });

  for (const blockedRun of [nonOwnerRun, guestChannelRun, detachedRun, asyncTaskRun]) {
    assert.equal(
      hasScopedPendingAskUser(
        [
          {
            id: `card-${blockedRun.id}`,
            runId: blockedRun.id,
            kind: 'input',
            status: 'pending',
            version: 1,
            details: { type: 'ask_user' },
            createdAt: 1,
          },
        ],
        [blockedRun],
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
      [ownerRun],
      scope,
    ),
    false,
  );
});

test('resolveBotComposerPrimaryMode and isDirectAskUserReplyReady require plain payload without tray refs, attachments, or reply quotes', () => {
  assert.equal(isDirectAskUserReplyReady(true, true, 0, 0, true), true);
  assert.equal(isDirectAskUserReplyReady(true, true, 0, 1, true), false);
  assert.equal(isDirectAskUserReplyReady(true, true, 1, 0, true), false);
  assert.equal(isDirectAskUserReplyReady(true, true, 0, 0, false), false);
  assert.equal(isDirectAskUserReplyReady(false, true, 0, 0, true), false);
  assert.equal(resolveBotComposerPrimaryMode(true, false, false), 'stop');
  assert.equal(resolveBotComposerPrimaryMode(true, true, true), 'send');
  assert.equal(resolveBotComposerPrimaryMode(true, true, false), 'queue');
  assert.equal(resolveBotComposerPrimaryMode(false, true, false), 'send');
});
