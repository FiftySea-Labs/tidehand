import assert from 'node:assert/strict';
import test from 'node:test';
import type { MobileAttentionItem } from '../attention/attentionStore';
import {
  hasMobilePendingAskUser,
  isMobileDirectAskUserContextEligible,
  isMobileDirectAskUserReplyReady,
  resolveMobileComposerPrimaryMode,
  resolveMobileSendDispatchTarget,
  shouldShowMobileSteerButton,
} from './botComposerSendMode';

function makeAttention(overrides: Partial<MobileAttentionItem> = {}): MobileAttentionItem {
  return {
    id: 'att-1',
    version: 1,
    runId: 'run-1',
    kind: 'input',
    status: 'pending',
    details: { type: 'ask_user' },
    createdAt: 1_700_000_000_000,
    ...overrides,
  };
}

test('hasMobilePendingAskUser requires owner access, eligible ask_user card, and no blocking peer attention', () => {
  const askUser = makeAttention();
  assert.equal(hasMobilePendingAskUser([askUser], true), true);
  assert.equal(hasMobilePendingAskUser([askUser], false), false);
  assert.equal(hasMobilePendingAskUser([], true), false);

  // Security / privacy / non-blocking / owner-only cards must never qualify as plain direct reply.
  assert.equal(
    hasMobilePendingAskUser([makeAttention({ details: { type: 'ask_user', secretHandoff: true } })], true),
    false,
  );
  assert.equal(
    hasMobilePendingAskUser([makeAttention({ details: { type: 'ask_user', ephemeralPrivacy: true } })], true),
    false,
  );
  assert.equal(
    hasMobilePendingAskUser([makeAttention({ details: { type: 'ask_user', hasSecretQuestion: true } })], true),
    false,
  );
  assert.equal(
    hasMobilePendingAskUser([makeAttention({ details: { type: 'ask_user', nonBlocking: true } })], true),
    false,
  );
  assert.equal(
    hasMobilePendingAskUser([makeAttention({ details: { type: 'ask_user', approvalRoute: 'owner_dm_only' } })], true),
    false,
  );

  // Pending approval on the same run blocks direct ask_user reply.
  const peerApproval = makeAttention({ id: 'att-2', kind: 'approval', details: {} });
  assert.equal(hasMobilePendingAskUser([askUser, peerApproval], true), false);

  // Settled ask_user cards do not qualify.
  assert.equal(hasMobilePendingAskUser([makeAttention({ status: 'approved' })], true), false);
});

test('resolveMobileComposerPrimaryMode and shouldShowMobileSteerButton align Mobile streaming with Desktop default-queue + explicit-steer', () => {
  // Idle with or without text -> send, never show steer.
  assert.equal(
    resolveMobileComposerPrimaryMode({
      isStreaming: false,
      canSend: false,
      directAskUserReplyReady: false,
      isEditing: false,
    }),
    'send',
  );
  assert.equal(
    resolveMobileComposerPrimaryMode({
      isStreaming: false,
      canSend: true,
      directAskUserReplyReady: false,
      isEditing: false,
    }),
    'send',
  );
  assert.equal(
    shouldShowMobileSteerButton({
      isStreaming: false,
      canSend: true,
      directAskUserReplyReady: false,
      isEditing: false,
      hasDraftText: true,
      attachmentCount: 0,
      contextRefCount: 0,
      hasLocation: false,
    }),
    false,
  );

  // Streaming with empty draft -> stop, hide steer.
  assert.equal(
    resolveMobileComposerPrimaryMode({
      isStreaming: true,
      canSend: false,
      directAskUserReplyReady: false,
      isEditing: false,
    }),
    'stop',
  );
  assert.equal(
    shouldShowMobileSteerButton({
      isStreaming: true,
      canSend: false,
      directAskUserReplyReady: false,
      isEditing: false,
      hasDraftText: false,
      attachmentCount: 0,
      contextRefCount: 0,
      hasLocation: false,
    }),
    false,
  );

  // Streaming with plain text draft -> primary button defaults to queue, explicit Steer pill is shown.
  assert.equal(
    resolveMobileComposerPrimaryMode({
      isStreaming: true,
      canSend: true,
      directAskUserReplyReady: false,
      isEditing: false,
    }),
    'queue',
  );
  assert.equal(
    shouldShowMobileSteerButton({
      isStreaming: true,
      canSend: true,
      directAskUserReplyReady: false,
      isEditing: false,
      hasDraftText: true,
      attachmentCount: 0,
      contextRefCount: 0,
      hasLocation: false,
    }),
    true,
  );

  // Streaming with attachments, location, or @ context refs -> primary button stays queue, Steer pill hides.
  for (const extra of [
    { attachmentCount: 1, contextRefCount: 0, hasLocation: false },
    { attachmentCount: 0, contextRefCount: 1, hasLocation: false },
    { attachmentCount: 0, contextRefCount: 0, hasLocation: true },
  ]) {
    assert.equal(
      shouldShowMobileSteerButton({
        isStreaming: true,
        canSend: true,
        directAskUserReplyReady: false,
        isEditing: false,
        hasDraftText: true,
        ...extra,
      }),
      false,
    );
  }

  // Pending eligible ask_user card + plain text -> direct send mode, no Steer pill.
  const directReady = isMobileDirectAskUserReplyReady({
    pendingAskUser: true,
    canSend: true,
    hasDraftText: true,
    attachmentCount: 0,
    contextRefCount: 0,
    hasLocation: false,
    hasQuote: false,
    isEditing: false,
  });
  assert.equal(directReady, true);
  assert.equal(
    resolveMobileComposerPrimaryMode({
      isStreaming: true,
      canSend: true,
      directAskUserReplyReady: directReady,
      isEditing: false,
    }),
    'send',
  );
  assert.equal(
    shouldShowMobileSteerButton({
      isStreaming: true,
      canSend: true,
      directAskUserReplyReady: directReady,
      isEditing: false,
      hasDraftText: true,
      attachmentCount: 0,
      contextRefCount: 0,
      hasLocation: false,
    }),
    false,
  );

  // Reply quote disables direct ask_user shortcut (matching Desktop), restoring queue + steer.
  const quotedNotDirect = isMobileDirectAskUserReplyReady({
    pendingAskUser: true,
    canSend: true,
    hasDraftText: true,
    attachmentCount: 0,
    contextRefCount: 0,
    hasLocation: false,
    hasQuote: true,
    isEditing: false,
  });
  assert.equal(quotedNotDirect, false);
  assert.equal(
    resolveMobileComposerPrimaryMode({
      isStreaming: true,
      canSend: true,
      directAskUserReplyReady: false,
      isEditing: false,
    }),
    'queue',
  );

  // Editing an existing message stays in send mode and hides steer.
  assert.equal(
    resolveMobileComposerPrimaryMode({
      isStreaming: true,
      canSend: true,
      directAskUserReplyReady: false,
      isEditing: true,
    }),
    'send',
  );
  assert.equal(
    shouldShowMobileSteerButton({
      isStreaming: true,
      canSend: true,
      directAskUserReplyReady: false,
      isEditing: true,
      hasDraftText: true,
      attachmentCount: 0,
      contextRefCount: 0,
      hasLocation: false,
    }),
    false,
  );
});

test('resolveMobileSendDispatchTarget defaults to send_or_queue while streaming and steers only on explicit steer intent', () => {
  // Default submit during streaming with plain text MUST queue via conversations.send (not steer).
  assert.equal(
    resolveMobileSendDispatchTarget({
      intent: 'default',
      isStreaming: true,
      canSend: true,
      hasActiveRunId: true,
      isEditing: false,
      hasAttachments: false,
      hasLocation: false,
      hasContextRefs: false,
      hasTrimmedText: true,
    }),
    'send_or_queue',
  );

  // Explicit steer intent during streaming with plain text routes to runs.steerActive.
  assert.equal(
    resolveMobileSendDispatchTarget({
      intent: 'steer',
      isStreaming: true,
      canSend: true,
      hasActiveRunId: true,
      isEditing: false,
      hasAttachments: false,
      hasLocation: false,
      hasContextRefs: false,
      hasTrimmedText: true,
    }),
    'steer_active',
  );

  // Explicit steer intent with attachments, location, or @ context refs falls back to send_or_queue.
  for (const extra of [
    { hasAttachments: true, hasLocation: false, hasContextRefs: false },
    { hasAttachments: false, hasLocation: true, hasContextRefs: false },
    { hasAttachments: false, hasLocation: false, hasContextRefs: true },
  ]) {
    assert.equal(
      resolveMobileSendDispatchTarget({
        intent: 'steer',
        isStreaming: true,
        canSend: true,
        hasActiveRunId: true,
        isEditing: false,
        hasTrimmedText: true,
        ...extra,
      }),
      'send_or_queue',
    );
  }

  // Default submit during streaming with empty input cancels active run; explicit steer is noop.
  assert.equal(
    resolveMobileSendDispatchTarget({
      intent: 'default',
      isStreaming: true,
      canSend: false,
      hasActiveRunId: true,
      isEditing: false,
      hasAttachments: false,
      hasLocation: false,
      hasContextRefs: false,
      hasTrimmedText: false,
    }),
    'cancel_active',
  );
  assert.equal(
    resolveMobileSendDispatchTarget({
      intent: 'steer',
      isStreaming: true,
      canSend: false,
      hasActiveRunId: true,
      isEditing: false,
      hasAttachments: false,
      hasLocation: false,
      hasContextRefs: false,
      hasTrimmedText: false,
    }),
    'noop',
  );

  // Editing routes default submit to edit_and_resend and blocks steer.
  assert.equal(
    resolveMobileSendDispatchTarget({
      intent: 'default',
      isStreaming: true,
      canSend: true,
      hasActiveRunId: true,
      isEditing: true,
      hasAttachments: false,
      hasLocation: false,
      hasContextRefs: false,
      hasTrimmedText: true,
    }),
    'edit_and_resend',
  );
  assert.equal(
    resolveMobileSendDispatchTarget({
      intent: 'steer',
      isStreaming: true,
      canSend: true,
      hasActiveRunId: true,
      isEditing: true,
      hasAttachments: false,
      hasLocation: false,
      hasContextRefs: false,
      hasTrimmedText: true,
    }),
    'noop',
  );
});

test('CR regressions: empty-draft ask_user placeholder eligibility, extraContextRefs consistency, and slash commands while streaming', () => {
  // 1. Empty draft with pending eligible ask_user card stays eligible for direct-reply placeholder (not queue placeholder).
  assert.equal(
    isMobileDirectAskUserContextEligible({
      pendingAskUser: true,
      attachmentCount: 0,
      contextRefCount: 0,
      hasLocation: false,
      hasQuote: false,
      isEditing: false,
    }),
    true,
  );
  // Adding a project focus file (extraContextRefCount=1 -> contextRefCount=1) disables direct ask_user reply & steer consistently.
  assert.equal(
    isMobileDirectAskUserContextEligible({
      pendingAskUser: true,
      attachmentCount: 0,
      contextRefCount: 1,
      hasLocation: false,
      hasQuote: false,
      isEditing: false,
    }),
    false,
  );
  assert.equal(
    shouldShowMobileSteerButton({
      isStreaming: true,
      canSend: true,
      directAskUserReplyReady: false,
      isEditing: false,
      hasDraftText: true,
      attachmentCount: 0,
      contextRefCount: 1,
      hasLocation: false,
    }),
    false,
  );

  // 2. Executable slash commands while streaming keep primary button in send mode and hide Steer.
  assert.equal(
    resolveMobileComposerPrimaryMode({
      isStreaming: true,
      canSend: true,
      directAskUserReplyReady: false,
      isEditing: false,
      isSlashCommandDraft: true,
    }),
    'send',
  );
  assert.equal(
    shouldShowMobileSteerButton({
      isStreaming: true,
      canSend: true,
      directAskUserReplyReady: false,
      isEditing: false,
      hasDraftText: true,
      attachmentCount: 0,
      contextRefCount: 0,
      hasLocation: false,
      isSlashCommandDraft: true,
    }),
    false,
  );
});
