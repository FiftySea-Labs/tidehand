import type { MobileAttentionItem } from '../attention/attentionStore';

export type MobileComposerPrimaryMode = 'stop' | 'queue' | 'send';
export type MobileSendDispatchIntent = 'default' | 'steer';
export type MobileSendDispatchTarget = 'cancel_active' | 'edit_and_resend' | 'steer_active' | 'send_or_queue' | 'noop';

/**
 * Resolves the authoritative dispatch route for a Mobile 1:1 BOT composer submission.
 * Default submission while streaming with payload always routes to `send_or_queue`
 * (`conversations.send`), whereas explicit `steer` intent routes eligible plain-text
 * drafts to `steer_active` (`runs.steerActive`).
 */
export function resolveMobileSendDispatchTarget(params: {
  intent: MobileSendDispatchIntent;
  isStreaming: boolean;
  canSend: boolean;
  hasActiveRunId: boolean;
  isEditing: boolean;
  hasAttachments: boolean;
  hasLocation: boolean;
  hasContextRefs: boolean;
  hasTrimmedText: boolean;
}): MobileSendDispatchTarget {
  if (params.intent === 'default' && params.isStreaming && !params.canSend) {
    return params.hasActiveRunId ? 'cancel_active' : 'noop';
  }
  if (params.intent === 'steer') {
    if (!params.isStreaming || !params.canSend || params.isEditing) return 'noop';
    if (!params.hasAttachments && !params.hasLocation && !params.hasContextRefs && params.hasTrimmedText) {
      return 'steer_active';
    }
    return 'send_or_queue';
  }
  if (params.isEditing) return 'edit_and_resend';
  return 'send_or_queue';
}

/**
 * Returns true when an eligible pending `ask_user` input card is open in the current
 * 1:1 owner session and no approval or security card is blocking the same run.
 * Mirrors Desktop's `hasScopedPendingAskUser` semantics.
 */
export function hasMobilePendingAskUser(
  inlineAttentions: readonly MobileAttentionItem[],
  ownerAccess: boolean,
): boolean {
  if (!ownerAccess || inlineAttentions.length === 0) return false;
  const pending = inlineAttentions.filter((item) => item.status === 'pending' || item.status === 'waiting');
  if (pending.length === 0) return false;
  const askUserCards = pending.filter((item) => item.kind === 'input' && item.details?.type === 'ask_user');
  if (askUserCards.length === 0) return false;
  return askUserCards.some((card) => {
    const d = card.details ?? {};
    if (
      d.secretHandoff === true ||
      d.ephemeralPrivacy === true ||
      d.hasSecretQuestion === true ||
      d.nonBlocking === true ||
      d.requesterOnly === true ||
      d.ownerDmOnly === true ||
      d.approvalRoute === 'owner_dm_only' ||
      d.nonBypassableOnTrustedUpgrade === true
    ) {
      return false;
    }
    return !pending.some(
      (other) =>
        other.runId === card.runId &&
        other.id !== card.id &&
        (other.kind !== 'input' || other.details?.type !== 'ask_user'),
    );
  });
}

/**
 * Returns true when the current composer session state (excluding draft emptiness)
 * is eligible to answer a pending `ask_user` card directly. Used for empty-draft
 * placeholder selection as well as non-empty direct-reply detection.
 */
export function isMobileDirectAskUserContextEligible(params: {
  pendingAskUser: boolean;
  attachmentCount: number;
  contextRefCount: number;
  hasLocation: boolean;
  hasQuote: boolean;
  isEditing: boolean;
}): boolean {
  return (
    params.pendingAskUser &&
    params.attachmentCount === 0 &&
    params.contextRefCount === 0 &&
    !params.hasLocation &&
    !params.hasQuote &&
    !params.isEditing
  );
}

/**
 * Returns true when the current Mobile composer draft can directly answer a pending
 * `ask_user` card (plain text without attachments, location, `@` context refs, reply quote, or edit mode).
 */
export function isMobileDirectAskUserReplyReady(params: {
  pendingAskUser: boolean;
  canSend: boolean;
  hasDraftText: boolean;
  attachmentCount: number;
  contextRefCount: number;
  hasLocation: boolean;
  hasQuote: boolean;
  isEditing: boolean;
}): boolean {
  return params.canSend && params.hasDraftText && isMobileDirectAskUserContextEligible(params);
}

/**
 * Resolves the Mobile 1:1 BOT composer primary button mode (`stop` | `queue` | `send`),
 * matching Desktop's default-queue semantics while streaming and keeping direct `ask_user`
 * replies, executable slash commands, and message edits in `send` mode.
 */
export function resolveMobileComposerPrimaryMode(params: {
  isStreaming: boolean;
  canSend: boolean;
  directAskUserReplyReady: boolean;
  isEditing: boolean;
  isSlashCommandDraft?: boolean;
}): MobileComposerPrimaryMode {
  if (params.isEditing) return 'send';
  if (params.isStreaming && !params.canSend) return 'stop';
  if (params.directAskUserReplyReady || params.isSlashCommandDraft) return 'send';
  return params.isStreaming ? 'queue' : 'send';
}

/**
 * Returns true when the explicit secondary Steer pill button should appear next to
 * the primary Queue button during an active 1:1 BOT turn.
 */
export function shouldShowMobileSteerButton(params: {
  isStreaming: boolean;
  canSend: boolean;
  directAskUserReplyReady: boolean;
  isEditing: boolean;
  hasDraftText: boolean;
  attachmentCount: number;
  contextRefCount: number;
  hasLocation: boolean;
  isSlashCommandDraft?: boolean;
}): boolean {
  return (
    params.isStreaming &&
    params.canSend &&
    !params.directAskUserReplyReady &&
    !params.isEditing &&
    !params.isSlashCommandDraft &&
    params.hasDraftText &&
    params.attachmentCount === 0 &&
    params.contextRefCount === 0 &&
    !params.hasLocation
  );
}
