import type { Runs, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { digest } from '../domains/common';
import {
  buildInboundChannelOrigin,
  cleanupStagedInboundAttachments,
  filterAuthorizedTextStopRuns,
  formatInboundMediaFailureNotice,
  formatQuotedChannelPrompt,
  type ApprovalCardBinding,
  type ChannelRuntimeHooks,
} from './channel-helpers';
import {
  getReplyDeliveryRecord,
  hasNonImSessionIntervention,
  isDeliveryMarkedSent,
  isInboundMessageAlreadyDelivered,
  markInboundKeySent,
  type createInboundDeliveryTracker,
} from './delivery-ledger';
import { deliverRunMediaAttachments, sendChannelText } from './input-delivery';
import { isSensitiveAttentionForIm, type NumericInteractionRouter } from './numeric-interactions';
import { formatImFailureNotice } from './offline-error-helpers';
import type { ChannelProgressStream } from './progress-stream';
import type { SameOriginOutboundGuard } from './same-origin-guard';
import type { ChannelDriver, ChannelRecord, InboundChannelAction, InboundChannelMessage } from './types';
import type { WeixinMediaCache } from './weixin';

const MAX_DEDUP_MESSAGES = 500;
const EXPLICIT_STOP_COMMAND = '/stop';
const ACTIVE_STOP_COMMANDS = new Set(['/stop', 'stop', '\u505c\u6b62']);
const TYPING_KEEPALIVE_MS = 25_000;
const MAX_OUTBOUND_ATTACHMENTS_PER_TURN = 6;

export interface ChannelInboundDeps {
  store: Store;
  runs: Runs;
  hooks: ChannelRuntimeHooks;
  liveDrivers: Map<string, ChannelDriver>;
  stopHandledRuns: Set<string>;
  numericInteractions: NumericInteractionRouter;
  sameOriginGuard: SameOriginOutboundGuard;
  deliveryTracker: ReturnType<typeof createInboundDeliveryTracker>;
  weixinMediaCache: WeixinMediaCache;
  progressStream: ChannelProgressStream;
  redactForChannel: (channelId: string, content: string) => string;
}

/**
 * Processes inbound IM messages and approval card actions:
 * enforces DM owner TOFU/allowlist and group @-mention gates, handles `/stop` and
 * buttonless numeric replies, stages inbound media attachments, submits runs, and
 * delivers redacted replies/media back to the originating chat under same-origin isolation.
 */
export function createChannelInboundHandler(deps: ChannelInboundDeps) {
  const {
    store,
    runs,
    hooks,
    liveDrivers,
    stopHandledRuns,
    numericInteractions,
    sameOriginGuard,
    deliveryTracker,
    weixinMediaCache,
    progressStream,
    redactForChannel,
  } = deps;
  const table = STORE_TABLES.channels;
  const cardsTable = STORE_TABLES.channel_approval_cards;
  const seenInbound = new Set<string>();
  const activeRunsByChat = new Map<string, Set<string>>();
  const runRequesters = new Map<string, string>();

  function trackDedup(key: string): boolean {
    if (seenInbound.has(key)) return false;
    seenInbound.add(key);
    if (seenInbound.size > MAX_DEDUP_MESSAGES) {
      const oldest = seenInbound.values().next().value;
      if (oldest) seenInbound.delete(oldest);
    }
    return true;
  }

  async function handleInboundAction(action: InboundChannelAction): Promise<void> {
    const channel = store.get<ChannelRecord>(table, action.channelId);
    if (!channel || !channel.enabled) return;

    const binding = store.list<ApprovalCardBinding>(cardsTable).find((row) => row.attentionId === action.attentionId);
    if (!binding || binding.channelId !== channel.id) return;

    // Security invariant: external IM tool approval cards may ONLY be decided by the bound channel owner.
    const isOwner = Boolean(channel.ownerUserId) && action.operatorUserId === channel.ownerUserId;
    if (!isOwner) return;

    const record = hooks.getAttention(action.attentionId);
    if (!record || record.status !== 'pending') return;

    try {
      const allowRememberForSession =
        !binding.groupOrigin && isOwner && action.decision === 'allow' && action.rememberForSession === true;
      hooks.respondAttention({
        attentionId: record.id,
        expectedVersion: record.version,
        requestId: `channel-approval:${channel.id}:${record.id}:${action.operatorUserId}:${action.decision}`,
        decision: action.decision,
        ...(allowRememberForSession ? { rememberForSession: true } : {}),
      });
    } catch {
      // Already settled on desktop or stale version; card update happens via onAttentionSettled.
    }
  }

  async function handleInboundMessage(message: InboundChannelMessage): Promise<void> {
    const dedupKey = `${message.channelId}:${message.messageId}`;
    if (seenInbound.has(dedupKey)) return;
    if (isInboundMessageAlreadyDelivered(store, message.channelId, message.messageId)) {
      trackDedup(dedupKey);
      return;
    }
    if (!trackDedup(dedupKey)) return;

    const channel = store.get<ChannelRecord>(table, message.channelId);
    if (!channel || !channel.enabled) return;
    const driver = liveDrivers.get(channel.id);
    if (!driver) return;

    // 1. Private DM owner TOFU claim and allowlist gate.
    if (message.chatType === 'dm') {
      if (!channel.ownerUserId) {
        store.put<ChannelRecord>(table, {
          ...channel,
          ownerUserId: message.senderId,
          ownerDmChatId: message.chatId,
          version: channel.version + 1,
          updatedAt: Date.now(),
        });
      } else {
        const isOwner = message.senderId === channel.ownerUserId;
        const isAllowed = isOwner || channel.allowedUsers.includes(message.senderId);
        if (!isAllowed) return;
        if (isOwner && channel.ownerDmChatId !== message.chatId) {
          store.put<ChannelRecord>(table, {
            ...channel,
            ownerDmChatId: message.chatId,
            updatedAt: Date.now(),
          });
        }
      }
    } else {
      // 2. Group chat strict anti-injection gate:
      // NEVER TOFU-claim owner in a group; require bound owner and explicit @-mention.
      if (!channel.ownerUserId) return;
      if (channel.groupPolicy === 'disabled') return;
      if (!message.mentionedBot && !message.replyToBot) return;
    }

    const latest = store.get<ChannelRecord>(table, channel.id)!;
    const chatKey = `${channel.id}\0${message.chatId}`;

    // Notify driver ONLY after owner/allowlist authorization succeeds so unauthorized
    // senders can never persist context tokens, clear delivery errors, or trigger replies.
    driver.onAuthorizedInbound?.(message.chatId, message.weixinContextToken, message.messageId);

    const hasInboundMedia = Boolean(message.mediaRefs?.length);
    const groupReplyId = message.chatType === 'group' ? message.messageId : undefined;
    if (!message.text.trim() && !hasInboundMedia) {
      if (message.unsupportedMediaKinds?.length) {
        await sendChannelText(
          driver,
          message.chatId,
          'This message type is not supported yet. Please send text, voice, image, or file messages.',
          groupReplyId,
          message.threadId,
        ).catch(() => {
          // Best-effort unsupported media notice.
        });
      }
      return;
    }

    // 3. Built-in /stop command (immune to quote context).
    // When idle, only intercept explicit `/stop` so natural chat like "stop" passes through.
    const normalizedText = message.text.trim().toLowerCase();
    const runningIds = [...(activeRunsByChat.get(chatKey) ?? [])];
    if (
      !hasInboundMedia &&
      (normalizedText === EXPLICIT_STOP_COMMAND || (runningIds.length > 0 && ACTIVE_STOP_COMMANDS.has(normalizedText)))
    ) {
      if (runningIds.length > 0) {
        const authorizedIds = filterAuthorizedTextStopRuns({
          runningIds,
          senderId: message.senderId,
          ownerUserId: latest.ownerUserId,
          runRequesters,
          getRunOriginSenderId: (rid) => {
            const s = runs.get(rid)?.request.origin?.senderId;
            return typeof s === 'string' ? s : undefined;
          },
        });
        if (authorizedIds.length === 0) {
          await sendChannelText(
            driver,
            message.chatId,
            'Only the requester or channel owner can stop this task.',
            groupReplyId,
            message.threadId,
          ).catch(() => {
            /* Best-effort unauthorized stop reply. */
          });
          return;
        }
        for (const runId of authorizedIds) {
          stopHandledRuns.add(runId);
          runs.cancel(runId);
        }
        await sendChannelText(driver, message.chatId, 'Stopped active task.', groupReplyId, message.threadId).catch(
          () => {
            /* Best-effort stop acknowledgement. */
          },
        );
      } else {
        await sendChannelText(driver, message.chatId, 'No active task to stop.', groupReplyId, message.threadId).catch(
          () => {
            /* Best-effort idle stop notice. */
          },
        );
      }
      return;
    }

    // 4. Buttonless numeric interaction reply routing (immune to quote context).
    const parsedInteraction = hasInboundMedia
      ? ({ matched: false } as const)
      : numericInteractions.tryParseReply(channel.id, message.chatId, message.text, undefined, message.threadId);
    if (parsedInteraction.matched) {
      const liveAttention = hooks.getAttention(parsedInteraction.attentionId);
      if (!liveAttention || liveAttention.status !== 'pending') {
        // Attention was already settled on Desktop/Mobile; clear stale slot and continue as normal chat.
        numericInteractions.removeByAttention(parsedInteraction.attentionId);
      } else if (parsedInteraction.kind === 'approval') {
        await handleInboundAction({
          channelId: channel.id,
          platform: channel.platform,
          attentionId: parsedInteraction.attentionId,
          decision: parsedInteraction.decision,
          ...(parsedInteraction.rememberForSession ? { rememberForSession: true } : {}),
          operatorUserId: message.senderId,
          chatId: message.chatId,
          messageId: message.messageId,
        });
        return;
      } else if (!isSensitiveAttentionForIm(liveAttention.details ?? {})) {
        const isOwnerOperator = Boolean(latest.ownerUserId) && message.senderId === latest.ownerUserId;
        const liveRun = runs.get(liveAttention.runId);
        const matchesGuestOrigin =
          liveRun?.request.origin?.chatId === message.chatId && liveRun?.request.origin?.senderId === message.senderId;
        if (isOwnerOperator || (latest.allowedUsers.includes(message.senderId) && matchesGuestOrigin)) {
          try {
            hooks.respondAttention({
              attentionId: liveAttention.id,
              expectedVersion: liveAttention.version,
              requestId: `channel-input:${channel.id}:${liveAttention.id}:${message.senderId}:${message.messageId}`,
              decision: parsedInteraction.decision,
              ...(parsedInteraction.answer !== undefined ? { answer: parsedInteraction.answer } : {}),
            });
          } catch {
            // Already settled on desktop/mobile; remove stale slot.
            numericInteractions.removeByAttention(parsedInteraction.attentionId);
          }
          return;
        }
      }
    }

    const botId =
      (message.chatType === 'group' ? latest.groupBotOverrides?.[message.chatId] : undefined) ?? latest.defaultBotId;
    if (!botId) {
      await sendChannelText(
        driver,
        message.chatId,
        'No BOT is bound to this channel yet. Choose a default BOT in TideHand Settings -> Channels.',
        groupReplyId,
        message.threadId,
      ).catch(() => {
        // Best-effort missing BOT notice.
      });
      return;
    }

    const requestId = `im:${digest([channel.id, message.messageId])}`;
    const existingReq = deliveryTracker.findExistingRequest(botId, requestId);
    const stagedAttachmentIds: string[] = [];
    let submitted: { runId: string; sessionId: string; messageId: string; deduped?: boolean };
    if (existingReq) {
      // Redelivery after a crash/transient send failure: reuse the already-recorded run
      // directly so inbound media is not re-downloaded or re-staged with mismatched IDs.
      submitted = { ...existingReq, deduped: true };
    } else {
      // 5. Authorized inbound media download, decrypt, and attachment staging.
      const failedMediaCodes: string[] = [];
      if (hasInboundMedia && message.mediaRefs?.length && driver.downloadInboundMedia && hooks.stageAttachmentBuffer) {
        const downloaded = await driver.downloadInboundMedia(message.mediaRefs);
        for (const item of downloaded) {
          if (!item.ok) {
            failedMediaCodes.push(item.errorCode);
            continue;
          }
          try {
            const staged = hooks.stageAttachmentBuffer({
              botId,
              name: item.fileName,
              bytes: item.bytes,
              mimeType: item.mimeType,
            });
            stagedAttachmentIds.push(staged.id);
            // Remove redundant plaintext temp file immediately once safely staged into attachments/.
            weixinMediaCache.deleteFile(item.cachePath);
          } catch {
            failedMediaCodes.push('ATTACHMENT_STAGE_FAILED');
          }
        }
      }

      if (!message.text.trim() && stagedAttachmentIds.length === 0) {
        const failureNotice = formatInboundMediaFailureNotice(failedMediaCodes, false);
        await sendChannelText(driver, message.chatId, failureNotice, groupReplyId, message.threadId).catch(() => {
          // Best-effort failure notice delivery.
        });
        return;
      }

      if (failedMediaCodes.length > 0) {
        const partialNotice = formatInboundMediaFailureNotice(failedMediaCodes, true);
        await sendChannelText(driver, message.chatId, partialNotice, groupReplyId, message.threadId).catch(() => {
          // Best-effort partial-skip notice delivery.
        });
      }

      const sessionKey = `channel:${channel.id}:${message.chatType}:${message.chatId}${message.threadId ? `:${message.threadId}` : ''}`;
      const sessionTitle = `${latest.name} · ${message.chatType === 'group' ? 'Group' : 'Direct'}`;
      const origin = buildInboundChannelOrigin(latest, message);

      const promptText = message.text.trim()
        ? formatQuotedChannelPrompt(message)
        : 'Please inspect the attached files.';
      try {
        submitted = hooks.submitBotMessage({
          botId,
          sessionKey,
          sessionTitle,
          requestId,
          text: promptText,
          ...(stagedAttachmentIds.length > 0 ? { attachmentIds: stagedAttachmentIds } : {}),
          origin,
        });
      } catch (startErr) {
        cleanupStagedInboundAttachments(store, hooks, botId, stagedAttachmentIds);
        await sendChannelText(
          driver,
          message.chatId,
          formatImFailureNotice({ error: startErr, store, phase: 'start' }),
          groupReplyId,
          message.threadId,
        ).catch(() => {
          // Best-effort start failure notice.
        });
        return;
      }
    }

    if (submitted.deduped === true) {
      if (stagedAttachmentIds.length > 0) {
        // Duplicate/concurrent redelivery staged fresh blobs before idempotency matched an existing run;
        // purge the unbound copies immediately so retries never leave orphaned attachments behind.
        cleanupStagedInboundAttachments(store, hooks, botId, stagedAttachmentIds);
      }
      const existingDelivery = getReplyDeliveryRecord(store, submitted.runId, channel.id);
      if (isDeliveryMarkedSent(existingDelivery)) {
        markInboundKeySent(store, {
          channelId: channel.id,
          chatId: message.chatId,
          runId: submitted.runId,
          inboundMessageId: message.messageId,
        });
        return;
      }
      if (
        activeRunsByChat.get(chatKey)?.has(submitted.runId) ||
        deliveryTracker.isInFlight(submitted.runId, channel.id)
      ) {
        return;
      }
    }

    sameOriginGuard.trackRun(submitted.sessionId, submitted.runId);
    let chatRuns = activeRunsByChat.get(chatKey);
    if (!chatRuns) {
      chatRuns = new Set();
      activeRunsByChat.set(chatKey, chatRuns);
    }
    chatRuns.add(submitted.runId);
    runRequesters.set(submitted.runId, message.senderId);

    const liveSubmittedRun = typeof runs.get === 'function' ? runs.get(submitted.runId) : undefined;
    progressStream.registerRun({
      runId: submitted.runId,
      channelId: channel.id,
      platform: channel.platform,
      chatId: message.chatId,
      inboundMessageId: message.messageId,
      replyToMessageId: groupReplyId,
      threadId: message.threadId,
      requesterId: message.senderId,
      ownerUserId: latest.ownerUserId,
      sessionId: submitted.sessionId,
      alreadyStarted: Boolean(
        liveSubmittedRun &&
          (liveSubmittedRun.status === 'running' ||
            liveSubmittedRun.status === 'dispatching' ||
            liveSubmittedRun.status === 'preparing'),
      ),
    });

    let typingTimer: ReturnType<typeof setInterval> | undefined;
    if (driver.sendTyping) {
      void driver.sendTyping(message.chatId, true).catch(() => {
        // Best-effort typing indicator start.
      });
      typingTimer = setInterval(() => {
        const active = liveDrivers.get(channel.id);
        if (active === driver) {
          void driver.sendTyping?.(message.chatId, true).catch(() => {
            // Best-effort typing indicator keepalive.
          });
        }
      }, TYPING_KEEPALIVE_MS);
      typingTimer.unref?.();
    }

    // Await run completion asynchronously without blocking inbound polling.
    let deliveryClaimed = false;
    void runs
      .wait(submitted.runId)
      .then(async (settledRun) => {
        if (typingTimer) clearInterval(typingTimer);
        const canDeliver = sameOriginGuard.canDeliver(submitted.runId);
        sameOriginGuard.releaseRun(submitted.runId);
        runRequesters.delete(submitted.runId);
        const handledByStop = stopHandledRuns.delete(submitted.runId);
        const runsSet = activeRunsByChat.get(chatKey);
        runsSet?.delete(submitted.runId);
        if (runsSet && runsSet.size === 0) activeRunsByChat.delete(chatKey);

        const activeDriver = liveDrivers.get(channel.id);
        if (!activeDriver) {
          progressStream.releaseRun(submitted.runId, { keepPersistedPost: true });
          seenInbound.delete(dedupKey);
          return;
        }
        if (activeDriver.sendTyping) {
          void activeDriver.sendTyping(message.chatId, false).catch(() => {
            // Best-effort typing indicator clear.
          });
        }
        // Same-Origin Outbound Isolation invariant: never leak replies back to external IM if non-IM input intervened.
        const blockedBySameOrigin =
          !canDeliver ||
          Boolean(
            submitted.sessionId &&
              hasNonImSessionIntervention(store, submitted.sessionId, settledRun.id, settledRun.createdAt),
          );
        if (blockedBySameOrigin) {
          await progressStream.finalizeRun({
            runId: settledRun.id,
            driver: activeDriver,
            finalText: '',
            outcome: 'stopped',
            canDeliver: false,
            sendOverflowText: async () => {},
          });
          return;
        }
        // Avoid duplicate confirmation when /stop or Stop button already acknowledged cancellation.
        if (settledRun.status === 'cancelled' && handledByStop) {
          await progressStream.finalizeRun({
            runId: settledRun.id,
            driver: activeDriver,
            finalText: 'Stopped.',
            outcome: 'stopped',
            canDeliver: true,
            sendOverflowText: async () => {},
          });
          return;
        }

        const isSuccess = settledRun.status === 'succeeded' || settledRun.status === 'partial';
        const deliverables =
          isSuccess && activeDriver.sendMedia && hooks.listRunAttachments && hooks.readAttachmentBytes
            ? hooks.listRunAttachments(settledRun.id).slice(0, MAX_OUTBOUND_ATTACHMENTS_PER_TURN)
            : [];
        const rawReplyText = isSuccess
          ? settledRun.text.trim()
          : settledRun.status === 'cancelled'
            ? 'Stopped.'
            : formatImFailureNotice({
                error: settledRun.error ?? settledRun.status,
                errorDetail: settledRun.errorDetail,
                store,
                phase: 'finish',
              });

        const textToSend = rawReplyText || (deliverables.length === 0 ? 'Done.' : '');
        const deliveryMeta = {
          channelId: channel.id,
          chatId: message.chatId,
          runId: settledRun.id,
          inboundMessageId: message.messageId,
        };
        if (!deliveryTracker.claim(deliveryMeta)) {
          progressStream.releaseRun(settledRun.id);
          return;
        }
        deliveryClaimed = true;

        const redactedFinalText = textToSend ? redactForChannel(channel.id, textToSend) : '';
        const terminalOutcome = isSuccess ? 'done' : settledRun.status === 'cancelled' ? 'stopped' : 'failed';
        let textDelivered = !textToSend;
        try {
          const progressResult = await progressStream.finalizeRun({
            runId: settledRun.id,
            driver: activeDriver,
            finalText: redactedFinalText,
            outcome: terminalOutcome,
            canDeliver: true,
            sendOverflowText: async (chunk) => {
              await sendChannelText(activeDriver, message.chatId, chunk, undefined, message.threadId);
            },
          });
          if (progressResult.deliveredText) {
            textDelivered = true;
          } else if (textToSend) {
            await sendChannelText(
              activeDriver,
              message.chatId,
              redactedFinalText,
              message.chatType === 'group' ? message.messageId : undefined,
              message.threadId,
            );
            textDelivered = true;
          }
        } catch {
          textDelivered = false;
        }

        let mediaDelivered = 0;
        if (textDelivered && deliverables.length > 0 && activeDriver.sendMedia && hooks.readAttachmentBytes) {
          mediaDelivered = await deliverRunMediaAttachments({
            driver: activeDriver,
            platform: channel.platform,
            chatId: message.chatId,
            replyToMessageId: groupReplyId,
            threadId: message.threadId,
            executorId: settledRun.request.executor.id,
            deliverables,
            readAttachmentBytes: hooks.readAttachmentBytes,
          });
        }

        const deliveredSuccessfully = textToSend ? textDelivered : mediaDelivered > 0;
        if (!deliveredSuccessfully) {
          deliveryTracker.rollback(settledRun.id, channel.id);
          seenInbound.delete(dedupKey);
        } else {
          deliveryTracker.markDelivered(deliveryMeta);
        }
        deliveryClaimed = false;
      })
      .catch(() => {
        if (typingTimer) clearInterval(typingTimer);
        sameOriginGuard.releaseRun(submitted.runId);
        runRequesters.delete(submitted.runId);
        progressStream.releaseRun(submitted.runId);
        stopHandledRuns.delete(submitted.runId);
        const runsSet = activeRunsByChat.get(chatKey);
        runsSet?.delete(submitted.runId);
        if (runsSet && runsSet.size === 0) activeRunsByChat.delete(chatKey);
        if (deliveryClaimed) {
          deliveryTracker.rollback(submitted.runId, channel.id);
          deliveryClaimed = false;
        }
        if (!isInboundMessageAlreadyDelivered(store, channel.id, message.messageId)) {
          seenInbound.delete(dedupKey);
        }
      });
  }

  return {
    handleInboundMessage,
    handleInboundAction,
  };
}
