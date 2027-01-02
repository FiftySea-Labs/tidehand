import type { Data, Run, Runs, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import type { ApprovalCardBinding, ChannelRuntimeHooks } from './channel-helpers';
import { hasNonImSessionIntervention, type createInboundDeliveryTracker } from './delivery-ledger';
import {
  createImApprovalAllowGuard,
  isAttentionRecordPayloadTruncated,
  normalizeImApprovalCardSpec,
  type ImApprovalAllowGuard,
} from './im-approval-guard';
import { deliverImInputAttention, sendChannelText } from './input-delivery';
import type { NumericInteractionRouter } from './numeric-interactions';
import type { SameOriginOutboundGuard } from './same-origin-guard';
import {
  fanOutScheduledChannelPushes,
  hasScheduledRunAncestor,
  resolveChannelExecutorDisplayName,
} from './schedule-delivery-helpers';
import type { ChannelDriver, ChannelRecord } from './types';

export interface ChannelOutboundDeps {
  store: Store;
  runs: Runs;
  hooks: ChannelRuntimeHooks;
  liveDrivers: Map<string, ChannelDriver>;
  numericInteractions: NumericInteractionRouter;
  pendingInputThreads: Map<string, { channelId: string; threadId: string }>;
  sameOriginGuard: SameOriginOutboundGuard;
  deliveryTracker: ReturnType<typeof createInboundDeliveryTracker>;
  redactForChannel: (channelId: string, content: string) => string;
  imApprovalGuard?: ImApprovalAllowGuard;
}

/**
 * Dispatches outbound channel notifications for F10 attention requests/settlements
 * (interactive approval cards, input prompts, numeric reply slots), delegation wakeup
 * replies, and scheduled run / follow-up fan-out pushes.
 */
export function createChannelOutboundNotifier(deps: ChannelOutboundDeps) {
  const {
    store,
    runs,
    hooks,
    liveDrivers,
    numericInteractions,
    pendingInputThreads,
    sameOriginGuard,
    deliveryTracker,
    redactForChannel,
  } = deps;
  const imApprovalGuard = deps.imApprovalGuard ?? createImApprovalAllowGuard();
  const table = STORE_TABLES.channels;
  const cardsTable = STORE_TABLES.channel_approval_cards;

  /**
   * Called when F10 creates a pending approval. For channel-originated runs,
   * delivers an interactive approval card to owner DM (NEVER to group chats).
   * For unattended scheduled runs, optionally forwards to enabled channels with
   * `pushScheduleApprovals === true` so the owner can approve away from desktop.
   */
  function onAttentionCreated(record: { id: string; runId: string; kind: string; details: Data; expiresAt?: number }) {
    if (record.kind !== 'approval' && record.kind !== 'input') return;
    const run = runs.get(record.runId);
    if (!run) return;

    if (record.kind === 'input') {
      if (run.request.origin?.kind !== 'channel') return;
      const channelId = typeof run.request.origin.channelId === 'string' ? run.request.origin.channelId : '';
      const channel = channelId ? store.get<ChannelRecord>(table, channelId) : undefined;
      const driver = channelId ? liveDrivers.get(channelId) : undefined;
      if (!channel || !driver) return;
      deliverImInputAttention({
        store,
        channel,
        driver,
        run,
        record,
        redactForChannel,
        getAttention: hooks.getAttention,
        numericInteractions,
        onRegisterThread: (attentionId, threadId) => {
          if (pendingInputThreads.size >= 500) {
            const oldestKey = pendingInputThreads.keys().next().value;
            if (oldestKey) pendingInputThreads.delete(oldestKey);
          }
          pendingInputThreads.set(attentionId, { channelId: channel.id, threadId });
        },
      });
      return;
    }

    const toolLabel =
      typeof record.details.toolLabel === 'string'
        ? record.details.toolLabel
        : typeof record.details.toolName === 'string'
          ? record.details.toolName
          : 'Tool action';
    const rawSummary =
      typeof record.details.argumentSummary === 'string'
        ? record.details.argumentSummary
        : 'Approval required before execution.';
    const upstreamTruncated = isAttentionRecordPayloadTruncated(record.details);

    if (run.request.origin?.kind !== 'channel') {
      if (!hasScheduledRunAncestor(runs, run, record.details)) return;
      const executorName = resolveChannelExecutorDisplayName(store, run.request.executor);
      for (const channel of store.list<ChannelRecord>(table)) {
        if (!channel.enabled || channel.pushScheduleApprovals !== true || !channel.ownerDmChatId) continue;
        const driver = liveDrivers.get(channel.id);
        if (!driver) continue;
        const scheduledSpec = normalizeImApprovalCardSpec(channel.platform, {
          attentionId: record.id,
          title: toolLabel,
          executorName,
          sourceLabel: `${channel.name} (Scheduled)`,
          summary: redactForChannel(channel.id, rawSummary),
          expiresAt: record.expiresAt,
          truncated: upstreamTruncated,
        });
        if (scheduledSpec.allowDisabled) {
          imApprovalGuard.markAllowDisabled(channel.id, record.id);
        }
        void driver
          .sendApprovalCard(channel.ownerDmChatId, scheduledSpec)
          .then((sent) => {
            const live = hooks.getAttention(record.id);
            if (live?.status !== 'pending') {
              if (sent.messageId && driver.updateApprovalResult) {
                const resolved =
                  live?.status === 'approved' ? 'approved' : live?.status === 'denied' ? 'denied' : 'expired';
                void driver.updateApprovalResult(channel.ownerDmChatId!, sent.messageId, resolved).catch(() => {
                  // Best-effort settled approval card update.
                });
              }
              return;
            }
            store.put<ApprovalCardBinding & { allowDisabled?: boolean }>(cardsTable, {
              id: `${record.id}:${channel.id}`,
              attentionId: record.id,
              channelId: channel.id,
              chatId: channel.ownerDmChatId!,
              messageId: sent.messageId,
              runId: run.id,
              groupOrigin: true, // Restrict approval strictly to channel owner.
              ownerOnly: true,
              ...(scheduledSpec.allowDisabled ? { allowDisabled: true } : {}),
            });
            if (driver.supportsInteractiveCards === false) {
              numericInteractions.register({
                kind: 'approval',
                attentionId: record.id,
                channelId: channel.id,
                chatId: channel.ownerDmChatId!,
                title: scheduledSpec.title,
                sessionApprovalEligible: false,
                groupOrigin: true,
                expiresAt: record.expiresAt,
              });
            }
          })
          .catch(() => {
            // Best-effort scheduled approval card delivery.
          });
      }
      return;
    }

    const channelId = typeof run.request.origin.channelId === 'string' ? run.request.origin.channelId : '';
    const channel = channelId ? store.get<ChannelRecord>(table, channelId) : undefined;
    const driver = channelId ? liveDrivers.get(channelId) : undefined;
    if (!channel || !driver) return;

    const isGroup = run.request.origin.chatType === 'group';
    const isOwnerDm = !isGroup && run.request.origin.isOwner === true;
    // Security invariant: ONLY owner DM turns may deliver approval cards to origin.chatId.
    // Both external IM groups AND non-owner IM DMs MUST route strictly to ownerDmChatId.
    const targetChatId = isOwnerDm
      ? typeof run.request.origin.chatId === 'string'
        ? run.request.origin.chatId
        : channel.ownerDmChatId
      : channel.ownerDmChatId;
    if (!targetChatId) return;

    const executorName = resolveChannelExecutorDisplayName(store, run.request.executor);
    const canRememberForSession = Boolean(
      isOwnerDm && record.details.sessionApprovalEligible === true && record.details.destructive !== true,
    );
    const sourceLabel = isGroup ? `${channel.name} (Group)` : !isOwnerDm ? `${channel.name} (Guest DM)` : channel.name;
    // Protocol guard: only forward origin.threadId when delivering back to the owner's own DM topic.
    // Never pass a group or guest chat's threadId when routing an approval card to ownerDmChatId,
    // because Telegram rejects unknown topic IDs in a private chat with HTTP 400.
    const approvalThreadId =
      isOwnerDm && typeof run.request.origin.threadId === 'string' && run.request.origin.threadId
        ? run.request.origin.threadId
        : undefined;

    const approvalSpec = normalizeImApprovalCardSpec(channel.platform, {
      attentionId: record.id,
      title: toolLabel,
      executorName,
      sourceLabel,
      summary: redactForChannel(channel.id, rawSummary),
      ...(canRememberForSession
        ? {
            sessionApprovalEligible: true,
            sessionScopeLabel:
              typeof record.details.sessionScopeLabel === 'string' ? record.details.sessionScopeLabel : undefined,
          }
        : {}),
      expiresAt: record.expiresAt,
      truncated: upstreamTruncated,
    });
    if (approvalSpec.allowDisabled) {
      imApprovalGuard.markAllowDisabled(channel.id, record.id);
    }

    void driver
      .sendApprovalCard(targetChatId, approvalSpec, approvalThreadId ? { threadId: approvalThreadId } : undefined)
      .then((sent) => {
        const live = hooks.getAttention(record.id);
        if (live?.status !== 'pending') {
          if (sent.messageId && driver.updateApprovalResult) {
            const resolved =
              live?.status === 'approved' ? 'approved' : live?.status === 'denied' ? 'denied' : 'expired';
            void driver
              .updateApprovalResult(
                targetChatId,
                sent.messageId,
                resolved,
                approvalThreadId ? { threadId: approvalThreadId } : undefined,
              )
              .catch(() => {
                /* Best-effort approval card finalization. */
              });
          }
          return;
        }
        store.put<ApprovalCardBinding & { allowDisabled?: boolean }>(cardsTable, {
          id: record.id,
          attentionId: record.id,
          channelId: channel.id,
          chatId: targetChatId,
          ...(approvalThreadId ? { threadId: approvalThreadId } : {}),
          messageId: sent.messageId,
          runId: run.id,
          groupOrigin: isGroup || !isOwnerDm,
          ownerOnly: true,
          ...(approvalSpec.allowDisabled ? { allowDisabled: true } : {}),
        });
        if (driver.supportsInteractiveCards === false) {
          numericInteractions.register({
            kind: 'approval',
            attentionId: record.id,
            channelId: channel.id,
            chatId: targetChatId,
            title: approvalSpec.title,
            sessionApprovalEligible: approvalSpec.allowDisabled ? false : canRememberForSession,
            groupOrigin: isGroup || !isOwnerDm,
            expiresAt: record.expiresAt,
          });
        }
      })
      .catch(() => {
        // Best-effort channel approval card delivery.
      });
  }

  /**
   * Called when F10 settles an approval or input from either desktop or IM so
   * the IM card and numeric reply slots immediately update to their final state.
   */
  function onAttentionSettled(record: { id: string; status: string }) {
    imApprovalGuard.clearAttention(record.id);
    const removedNumeric = numericInteractions.removeByAttention(record.id);
    const inputThreadId = pendingInputThreads.get(record.id)?.threadId ?? removedNumeric?.threadId;
    pendingInputThreads.delete(record.id);
    const bindings = store.list<ApprovalCardBinding>(cardsTable).filter((row) => row.attentionId === record.id);
    const resolved = record.status === 'approved' ? 'approved' : record.status === 'denied' ? 'denied' : 'expired';
    if (bindings.length > 0) {
      for (const binding of bindings) {
        const driver = liveDrivers.get(binding.channelId);
        if (binding.messageId && driver?.updateApprovalResult) {
          void driver
            .updateApprovalResult(
              binding.chatId,
              binding.messageId,
              resolved,
              binding.threadId ? { threadId: binding.threadId } : undefined,
            )
            .catch(() => {
              /* Best-effort settled approval card update. */
            });
        }
        store.remove(cardsTable, binding.id);
      }
      return;
    }
    if (removedNumeric?.kind === 'input') {
      const driver = liveDrivers.get(removedNumeric.channelId);
      const label =
        resolved === 'approved' ? '[Input Submitted]' : resolved === 'denied' ? '[Input Skipped]' : '[Input Expired]';
      if (driver) {
        void sendChannelText(driver, removedNumeric.chatId, label, undefined, inputThreadId).catch(() => {
          // Best-effort settled input label delivery.
        });
      }
    }
  }

  /**
   * Pushes redacted F15 scheduled run and F19 published follow-up summaries to
   * connected channels whose bound BOT matches the run executor.
   */
  function onRunSettled(run: Run) {
    if (run.request.origin?.kind === 'channel') {
      // Forward parent-BOT replies triggered by async delegation wakeups back to the originating IM chat.
      if (run.request.origin.delegationWakeup !== true) return;
      // Respect L0/L1/L2 attention gating: L0_silent and L1_ambient stay inside Desktop/local history without IM push.
      const notificationTier = run.request.origin.notificationTier;
      if (notificationTier === 'L0_silent' || notificationTier === 'L1_ambient') return;
      const sessionId = typeof run.request.target.sessionId === 'string' ? run.request.target.sessionId : '';
      const originStartedAt =
        typeof run.request.origin.parentTaskCreatedAt === 'number'
          ? run.request.origin.parentTaskCreatedAt
          : run.createdAt;
      const canDeliverGuard = sessionId
        ? sameOriginGuard.canDeliverForSession(sessionId, originStartedAt, run.id)
        : sameOriginGuard.canDeliver(run.id);
      sameOriginGuard.releaseRun(run.id);
      if (!canDeliverGuard) return;
      if (run.status !== 'succeeded' && run.status !== 'partial') return;
      const wakeupText = run.text.trim();
      if (!wakeupText) return;
      const channelId = typeof run.request.origin.channelId === 'string' ? run.request.origin.channelId : '';
      const chatId = typeof run.request.origin.chatId === 'string' ? run.request.origin.chatId : '';
      if (!channelId || !chatId) return;
      const channel = store.get<ChannelRecord>(table, channelId);
      if (!channel?.enabled) return;
      if (run.request.origin.bindingEpoch && channel.bindingEpoch !== run.request.origin.bindingEpoch) return;
      if (sessionId && hasNonImSessionIntervention(store, sessionId, run.id, originStartedAt)) return;
      const driver = liveDrivers.get(channelId);
      if (!driver) return;
      const wakeupThreadId = typeof run.request.origin.threadId === 'string' ? run.request.origin.threadId : undefined;
      deliveryTracker.deliverDelegationWakeup({
        channelId,
        chatId,
        runId: run.id,
        payload: redactForChannel(channelId, wakeupText.slice(0, 1800)),
        sendText: (targetChatId, textBody) =>
          sendChannelText(driver, targetChatId, textBody, undefined, wakeupThreadId),
      });
      return;
    }
    const hasDeliverableAttachments = Boolean(hooks.listRunAttachments?.(run.id).length);
    fanOutScheduledChannelPushes({
      store,
      run,
      channels: store.list<ChannelRecord>(table),
      getDriver: (channelId) => liveDrivers.get(channelId),
      redactForChannel,
      tracker: deliveryTracker,
      hasDeliverableAttachments,
      mirrorToChannelSession: hooks.mirrorScheduledPushToChannelSession,
      onDeliverySettled: hooks.onScheduleDeliverySettled,
    });
  }

  return {
    onAttentionCreated,
    onAttentionSettled,
    onRunSettled,
  };
}
