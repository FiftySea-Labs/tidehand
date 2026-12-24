import { deriveTurnNavEntries } from '@tidehand/composer-kit';
import {
  attentionMatchesScopedRuns,
  isReadonlyDelegatedApproval,
  type AttentionLineageScope,
} from '@tidehand/remote-protocol';
import type { ControlActionRecord, Run } from '../../../../shared/host';
import type { AttentionItem } from '../../operations/live-types';
import type { ConversationMessage } from '../live-types';

function isPendingAttention(item: AttentionItem): boolean {
  return item.status === 'pending' || item.status === 'waiting';
}

/**
 * Groups control-action receipts by run ID for inline transcript attribution.
 */
export function groupControlActionsByRunId(
  items: readonly ControlActionRecord[] | undefined,
): Map<string, ControlActionRecord[]> {
  const grouped = new Map<string, ControlActionRecord[]>();
  for (const item of items ?? []) {
    const list = grouped.get(item.runId) ?? [];
    list.push(item);
    grouped.set(item.runId, list);
  }
  return grouped;
}

/**
 * Projects conversation messages into navigation rail turn entries shared by
 * primary and split-pane BOT transcripts.
 */
export function deriveBotTranscriptNavTurns(messages: readonly ConversationMessage[]) {
  return deriveTurnNavEntries(
    messages.map((message) => ({
      id: message.id,
      role: message.role,
      text: message.text,
      kind: message.kind,
      createdAt: message.createdAt,
      steered: message.steered,
      attachmentNames: message.attachments?.map((att) => att.name),
      attachmentCount: message.attachments?.length ?? 0,
    })),
  );
}

/**
 * Returns true when any pending attention belongs directly to `runs` or bubbles
 * up from a descendant Flow/BOT run within `lineageScope`.
 */
export function hasScopedPendingAttention(
  attentions: readonly AttentionItem[] | undefined,
  runs: readonly Run[],
  lineageScope: AttentionLineageScope,
): boolean {
  if (!attentions || attentions.length === 0) return false;
  const ids = new Set(runs.map((run) => run.id));
  return attentions.some(
    (item) =>
      isPendingAttention(item) &&
      !isReadonlyDelegatedApproval(item) &&
      attentionMatchesScopedRuns(item, ids, lineageScope),
  );
}

function isOwnerInteractiveRun(run: Run | undefined): boolean {
  if (!run) return false;
  const req = run.request;
  if (!req) return true;
  if (req.detachFromParent === true || req.origin?.asyncTask === true) return false;
  if (req.trigger === 'group_message') return false;
  const origin = req.origin;
  if (origin?.isGroupChat === true) return false;
  if (origin?.kind === 'channel') {
    if (origin.chatType === 'group' || origin.isOwner !== true) return false;
  }
  const principalId =
    typeof origin?.principalId === 'string' && origin.principalId.trim().length > 0
      ? origin.principalId.trim()
      : undefined;
  return !principalId || principalId === 'owner';
}

/**
 * Returns true when a scoped pending `ask_user` input card can be answered directly
 * from the chat composer (and no approval or security input card is blocking the same run).
 */
export function hasScopedPendingAskUser(
  attentions: readonly AttentionItem[] | undefined,
  runs: readonly Run[],
  lineageScope: AttentionLineageScope,
): boolean {
  if (!attentions || attentions.length === 0) return false;
  const runsById = new Map(runs.map((run) => [run.id, run]));
  const ids = new Set(runsById.keys());
  const scoped = attentions.filter(
    (item) => isPendingAttention(item) && attentionMatchesScopedRuns(item, ids, lineageScope),
  );
  if (scoped.length === 0) return false;
  const askUserCards = scoped.filter((item) => item.kind === 'input' && item.details?.type === 'ask_user');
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
    const directRun = runsById.get(card.runId);
    const rootRunId = typeof d.rootRunId === 'string' && d.rootRunId.trim().length > 0 ? d.rootRunId.trim() : undefined;
    const ownerRun = directRun ?? (rootRunId ? runsById.get(rootRunId) : undefined);
    if (!isOwnerInteractiveRun(ownerRun)) return false;
    return !scoped.some(
      (other) =>
        other.runId === card.runId &&
        other.id !== card.id &&
        (other.kind !== 'input' || other.details?.type !== 'ask_user'),
    );
  });
}

/**
 * Projects an active parent run's display status to `waiting_approval` or
 * `waiting_input` whenever a descendant child/grandchild run has a pending
 * attention item, preventing a false "Running / Thinking" appearance.
 */
export function resolveSessionDisplayActiveRun(
  activeRun: Run | undefined,
  sessionRuns: readonly Run[],
  attentions: readonly AttentionItem[] | undefined,
  lineageScope: AttentionLineageScope,
): Run | undefined {
  if (!activeRun) return undefined;
  if (activeRun.status === 'waiting_approval' || activeRun.status === 'waiting_input') return activeRun;
  if (!attentions || attentions.length === 0) return activeRun;
  const ids = new Set(sessionRuns.map((run) => run.id));
  const pending = attentions.filter(
    (item) =>
      isPendingAttention(item) &&
      !isReadonlyDelegatedApproval(item) &&
      !(item.kind === 'input' && item.details?.nonBlocking === true) &&
      attentionMatchesScopedRuns(item, ids, lineageScope),
  );
  if (pending.length === 0) return activeRun;
  return {
    ...activeRun,
    status: pending.some((item) => item.kind === 'approval') ? 'waiting_approval' : 'waiting_input',
  };
}

/**
 * Returns true when the current composer draft is eligible to answer a pending `ask_user` card
 * directly (plain text / pasted text without staged attachments, tray context refs, or reply quotes).
 */
export function isDirectAskUserReplyReady(
  pendingAskUser: boolean | undefined,
  hasPayload: boolean,
  attachmentCount: number,
  trayRefCount: number,
  noReplyTo: boolean,
): boolean {
  return pendingAskUser === true && hasPayload && attachmentCount === 0 && trayRefCount === 0 && noReplyTo;
}

/**
 * Resolves the desktop composer primary button mode (`stop` | `send` | `queue`),
 * keeping plain-text replies to pending `ask_user` cards in direct `send` mode.
 */
export function resolveBotComposerPrimaryMode(
  inProgress: boolean,
  hasPayload: boolean,
  directAskUserReplyReady: boolean,
): 'stop' | 'send' | 'queue' {
  if (inProgress && !hasPayload) return 'stop';
  if (directAskUserReplyReady) return 'send';
  return inProgress ? 'queue' : 'send';
}
