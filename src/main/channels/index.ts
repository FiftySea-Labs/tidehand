import { HostError, type Data, type Handlers, type Run, type Runs, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { bool, digest, id, object, optionalText, text, version } from '../domains/common';
import type { DomainSecrets } from '../domains/mcp';
import type { ChannelBridge, ChannelOutboundTarget } from '../domains/channel-outbound-tools';
import { isSensitiveWorkspacePath } from '../domains/turn-changes';
import {
  buildDefaultChannelDriver,
  cleanupStagedInboundAttachments,
  formatPlatformMediaLimitLabel,
  formatQuotedChannelPrompt,
  parseChannelGroupOverrides,
  parseChannelStringList,
  resolveOutboundMediaLimitBytes,
  SUPPORTED_CHANNEL_PLATFORMS,
  type ApprovalCardBinding,
  type ChannelAttachmentRef,
  type ChannelDriverFactory,
  type ChannelDriverFactoryOptions,
  type ChannelRuntimeHooks,
} from './channel-helpers';
import {
  createInboundDeliveryTracker,
  getReplyDeliveryRecord,
  hasNonImSessionIntervention,
  isDeliveryMarkedSent,
  isInboundMessageAlreadyDelivered,
  markInboundKeySent,
  pruneChannelOutboundDeliveries,
} from './delivery-ledger';
import { FeishuQrRegistrationManager } from './feishu-registration';
import { deliverImInputAttention, sendChannelMedia, sendChannelText } from './input-delivery';
import { isSensitiveAttentionForIm, NumericInteractionRouter } from './numeric-interactions';
import { formatImFailureNotice } from './offline-error-helpers';
import { redactOutboundText } from './redact';
import { SameOriginOutboundGuard } from './same-origin-guard';
import {
  fanOutScheduledChannelPushes,
  hasScheduledRunAncestor,
  resolveChannelExecutorDisplayName,
} from './schedule-delivery-helpers';
import {
  isChannelScheduleBroadcastEnabled,
  resolveChannelSchedulePushConfig,
  toPublicChannelRecord,
  type ChannelDriver,
  type ChannelGroupPolicy,
  type ChannelPlatform,
  type ChannelRecord,
  type ChannelStatus,
  type FeishuDomainKind,
  type InboundChannelAction,
  type InboundChannelMessage,
} from './types';
import {
  asWeixinIlinkError,
  validateTencentIlinkBaseUrl,
  WeixinMediaCache,
  WeixinQrRegistrationManager,
  WeixinRuntimeStore,
} from './weixin';

export type { ChannelAttachmentRef, ChannelDriverFactory, ChannelRuntimeHooks };

const MAX_DEDUP_MESSAGES = 500;

export type CreateChannelsOptions = ChannelDriverFactoryOptions;

const EXPLICIT_STOP_COMMAND = '/stop';
const ACTIVE_STOP_COMMANDS = new Set(['/stop', 'stop', '\u505c\u6b62']);
const TYPING_KEEPALIVE_MS = 25_000;
const MEDIA_CACHE_SWEEP_INTERVAL_MS = 60 * 60_000;
const MAX_OUTBOUND_ATTACHMENTS_PER_TURN = 6;

/**
 * Pure-local IM channel orchestrator (Feishu WS, Telegram Long Polling,
 * Personal WeChat iLink Long Polling, Slack/Discord/DingTalk/WeCom).
 * Enforces DM owner binding, strict group @-mention & anti-injection routing,
 * numeric reply interactions for buttonless platforms, same-origin outbound
 * isolation, atomic F10 approval sync, and redacted outbound pushes.
 */
export function createChannels(
  store: Store,
  runs: Runs,
  secrets: DomainSecrets | undefined,
  hooks: ChannelRuntimeHooks,
  driverFactory?: ChannelDriverFactory,
  options?: CreateChannelsOptions,
) {
  const table = STORE_TABLES.channels;
  const cardsTable = STORE_TABLES.channel_approval_cards;
  const deliveriesTable = STORE_TABLES.channel_outbound_deliveries;
  const liveDrivers = new Map<string, ChannelDriver>();
  const seenInbound = new Set<string>();
  const secretCache = new Map<string, string[]>();
  const activeRunsByChat = new Map<string, Set<string>>();
  const stopHandledRuns = new Set<string>();
  const numericInteractions = new NumericInteractionRouter();
  const pendingInputThreads = new Map<string, { channelId: string; threadId: string }>();
  const sameOriginGuard = new SameOriginOutboundGuard();
  const deliveryTracker = createInboundDeliveryTracker(store);
  const weixinRuntimeStore = new WeixinRuntimeStore(store);
  const weixinMediaCache = new WeixinMediaCache(options?.mediaCacheRoot);
  let mediaSweepTimer: ReturnType<typeof setInterval> | undefined;

  const updateWeixinDeliveryError = (channelId: string, errorCode?: string) => {
    const current = store.get<ChannelRecord>(table, channelId);
    if (!current || current.lastDeliveryError === errorCode) return;
    store.put<ChannelRecord>(table, {
      ...current,
      lastDeliveryError: errorCode,
      updatedAt: Date.now(),
    });
  };

  const resolveDriver: ChannelDriverFactory =
    driverFactory ??
    ((channel) =>
      buildDefaultChannelDriver(channel, weixinRuntimeStore, weixinMediaCache, options, updateWeixinDeliveryError));

  function get(channelId: string): ChannelRecord {
    const row = store.get<ChannelRecord>(table, channelId);
    if (!row || (row.status === 'idle' && row.name === '__removed__')) throw new HostError('CHANNEL_NOT_FOUND');
    return row;
  }

  const publicView = toPublicChannelRecord;

  function updateStatus(
    channelId: string,
    status: ChannelStatus,
    errorCode?: string,
    extra: Partial<ChannelRecord> = {},
  ) {
    const current = store.get<ChannelRecord>(table, channelId);
    if (!current) return;
    if (current.status === status && current.errorCode === errorCode && !Object.keys(extra).length) return;
    store.put<ChannelRecord>(table, {
      ...current,
      ...extra,
      status,
      errorCode,
      updatedAt: Date.now(),
    });
  }

  function trackDedup(key: string): boolean {
    if (seenInbound.has(key)) return false;
    seenInbound.add(key);
    if (seenInbound.size > MAX_DEDUP_MESSAGES) {
      const oldest = seenInbound.values().next().value;
      if (oldest) seenInbound.delete(oldest);
    }
    return true;
  }

  function redactForChannel(channelId: string, content: string): string {
    return redactOutboundText(content, secretCache.get(channelId) ?? []);
  }

  function clearChannelInteractions(channelId: string): void {
    const clearedAttentionIds = numericInteractions.clearChannel(channelId);
    for (const attentionId of clearedAttentionIds) {
      pendingInputThreads.delete(attentionId);
    }
    for (const [attentionId, entry] of pendingInputThreads.entries()) {
      if (entry.channelId === channelId) {
        pendingInputThreads.delete(attentionId);
      }
    }
  }

  async function stopDriver(channelId: string): Promise<void> {
    const driver = liveDrivers.get(channelId);
    liveDrivers.delete(channelId);
    clearChannelInteractions(channelId);
    if (driver) await driver.stop().catch(() => {});
  }

  async function startDriver(channelId: string): Promise<ChannelRecord> {
    const channel = get(channelId);
    await stopDriver(channel.id);
    if (!channel.enabled) {
      updateStatus(channel.id, 'offline', undefined);
      return get(channel.id);
    }
    if (!channel.secretRef || !secrets) {
      updateStatus(channel.id, 'error', 'CHANNEL_CREDENTIAL_REQUIRED');
      throw new HostError('CHANNEL_CREDENTIAL_REQUIRED');
    }
    const rawSecret = await secrets.get(channel.secretRef);
    if (!rawSecret) {
      updateStatus(channel.id, 'error', 'CHANNEL_CREDENTIAL_REQUIRED');
      throw new HostError('CHANNEL_CREDENTIAL_REQUIRED');
    }
    const credentials = JSON.parse(rawSecret) as Record<string, string>;
    secretCache.set(
      channel.id,
      Object.values(credentials).filter((v) => typeof v === 'string' && v.length >= 8),
    );

    const driver = resolveDriver(channel);
    liveDrivers.set(channel.id, driver);
    try {
      const started = await driver.start(
        credentials,
        {
          feishuDomain: channel.feishuDomain,
          weixinBaseUrl: channel.weixinBaseUrl,
          weixinQuoteCacheEnabled: channel.weixinQuoteCacheEnabled,
          bindingEpoch: channel.bindingEpoch,
          botIdentityId: channel.botIdentity?.id,
        },
        {
          onStatus: (status, errorCode) => {
            if (liveDrivers.get(channel.id) !== driver) return;
            updateStatus(channel.id, status, errorCode);
          },
          onMessage: (message) => handleInboundMessage(message),
          onAction: (action) => handleInboundAction(action),
        },
      );
      updateStatus(channel.id, 'connected', undefined, {
        ...(started.botIdentity ? { botIdentity: started.botIdentity } : {}),
      });
      return get(channel.id);
    } catch (error) {
      liveDrivers.delete(channel.id);
      const code = error instanceof HostError ? error.code : 'CHANNEL_CONNECT_FAILED';
      const nextStatus: ChannelStatus = code === 'CHANNEL_CONFLICT' ? 'conflict' : 'error';
      updateStatus(channel.id, nextStatus, code);
      throw error instanceof HostError ? error : new HostError(code);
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
    driver.onAuthorizedInbound?.(message.chatId, message.weixinContextToken);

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
        ).catch(() => {});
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
        for (const runId of runningIds) {
          stopHandledRuns.add(runId);
          runs.cancel(runId);
        }
        await sendChannelText(driver, message.chatId, 'Stopped active task.', groupReplyId, message.threadId).catch(
          () => {},
        );
      } else {
        await sendChannelText(driver, message.chatId, 'No active task to stop.', groupReplyId, message.threadId).catch(
          () => {},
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
      ).catch(() => {});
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
        const isTooLarge =
          failedMediaCodes.includes('WEIXIN_MEDIA_TOO_LARGE') || failedMediaCodes.includes('FEISHU_MEDIA_TOO_LARGE');
        const failureNotice = isTooLarge
          ? failedMediaCodes.includes('WEIXIN_MEDIA_TOO_LARGE')
            ? 'That image or file exceeds the 5 MB limit and could not be received.'
            : 'That image or file exceeds the size limit and could not be received.'
          : failedMediaCodes.length > 0
            ? 'Could not receive that image or file safely (verification failed). Please try sending it again.'
            : 'This message type is not supported yet. Please send text, voice, image, or file messages.';
        await sendChannelText(driver, message.chatId, failureNotice, groupReplyId, message.threadId).catch(() => {});
        return;
      }

      if (failedMediaCodes.length > 0) {
        const isTooLarge =
          failedMediaCodes.includes('WEIXIN_MEDIA_TOO_LARGE') || failedMediaCodes.includes('FEISHU_MEDIA_TOO_LARGE');
        const partialNotice = isTooLarge
          ? failedMediaCodes.includes('WEIXIN_MEDIA_TOO_LARGE')
            ? 'Note: one or more attached files exceeded the 5 MB limit and were skipped.'
            : 'Note: one or more attached files exceeded the size limit and were skipped.'
          : 'Note: one or more attached files failed verification and were skipped.';
        await sendChannelText(driver, message.chatId, partialNotice, groupReplyId, message.threadId).catch(() => {});
      }

      const isOwner = message.senderId === latest.ownerUserId;
      const sessionKey = `channel:${channel.id}:${message.chatType}:${message.chatId}${message.threadId ? `:${message.threadId}` : ''}`;
      const sessionTitle = `${latest.name} · ${message.chatType === 'group' ? 'Group' : 'Direct'}`;
      const origin: Data = {
        kind: 'channel',
        channelId: channel.id,
        platform: channel.platform,
        chatType: message.chatType,
        chatId: message.chatId,
        senderId: message.senderId,
        isOwner,
        replyToMessageId: message.messageId,
        ...(message.threadId ? { threadId: message.threadId } : {}),
        ...(latest.bindingEpoch ? { bindingEpoch: latest.bindingEpoch } : {}),
        externalChat: true,
      };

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
        ).catch(() => {});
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

    let typingTimer: ReturnType<typeof setInterval> | undefined;
    if (driver.sendTyping) {
      void driver.sendTyping(message.chatId, true).catch(() => {});
      typingTimer = setInterval(() => {
        const active = liveDrivers.get(channel.id);
        if (active === driver) {
          void driver.sendTyping?.(message.chatId, true).catch(() => {});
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
        const handledByStop = stopHandledRuns.delete(submitted.runId);
        const runsSet = activeRunsByChat.get(chatKey);
        runsSet?.delete(submitted.runId);
        if (runsSet && runsSet.size === 0) activeRunsByChat.delete(chatKey);

        const activeDriver = liveDrivers.get(channel.id);
        if (!activeDriver) {
          seenInbound.delete(dedupKey);
          return;
        }
        if (activeDriver.sendTyping) {
          void activeDriver.sendTyping(message.chatId, false).catch(() => {});
        }
        // Same-Origin Outbound Isolation invariant: never leak replies back to external IM if non-IM input intervened.
        if (
          !canDeliver ||
          (submitted.sessionId &&
            hasNonImSessionIntervention(store, submitted.sessionId, settledRun.id, settledRun.createdAt))
        ) {
          return;
        }
        // Avoid duplicate confirmation when /stop already acknowledged cancellation.
        if (settledRun.status === 'cancelled' && handledByStop) return;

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
        if (!deliveryTracker.claim(deliveryMeta)) return;
        deliveryClaimed = true;

        let textDelivered = !textToSend;
        if (textToSend) {
          try {
            await sendChannelText(
              activeDriver,
              message.chatId,
              redactForChannel(channel.id, textToSend),
              message.chatType === 'group' ? message.messageId : undefined,
              message.threadId,
            );
            textDelivered = true;
          } catch {
            textDelivered = false;
          }
        }

        let mediaDelivered = 0;
        if (textDelivered && deliverables.length > 0 && activeDriver.sendMedia && hooks.readAttachmentBytes) {
          const maxOutboundBytes = resolveOutboundMediaLimitBytes(channel.platform, activeDriver);
          const oversizedNames: string[] = [];
          const blockedSensitiveNames: string[] = [];
          const failedMediaNames: string[] = [];
          for (const att of deliverables) {
            if (isSensitiveWorkspacePath(att.name)) {
              blockedSensitiveNames.push(att.name);
              continue;
            }
            if (maxOutboundBytes !== undefined && att.bytes > maxOutboundBytes) {
              oversizedNames.push(att.name);
              continue;
            }
            let outboundName = att.name;
            try {
              const payload = hooks.readAttachmentBytes(att.id, settledRun.request.executor.id);
              outboundName = payload.name || att.name;
              if (isSensitiveWorkspacePath(outboundName)) {
                blockedSensitiveNames.push(outboundName);
                continue;
              }
              if (maxOutboundBytes !== undefined && payload.bytes.byteLength > maxOutboundBytes) {
                oversizedNames.push(outboundName);
                continue;
              }
              await sendChannelMedia(
                activeDriver,
                message.chatId,
                {
                  bytes: payload.bytes,
                  fileName: outboundName,
                  mimeType: payload.mimeType || att.mimeType,
                  kind: att.kind === 'image' ? 'image' : 'file',
                },
                groupReplyId,
                message.threadId,
              );
              mediaDelivered += 1;
            } catch {
              // Best-effort per-attachment delivery; continue sending remaining deliverables and report concisely.
              failedMediaNames.push(outboundName);
            }
          }
          if (blockedSensitiveNames.length > 0) {
            const label = blockedSensitiveNames.map((n) => `"${n}"`).join(', ');
            await sendChannelText(
              activeDriver,
              message.chatId,
              `[Security Notice] Blocked outbound file ${label} because it matches a sensitive credential or key filename. Open TideHand Desktop to view it locally.`,
              groupReplyId,
              message.threadId,
            ).catch(() => {});
          }
          if (oversizedNames.length > 0) {
            const label = oversizedNames.map((n) => `"${n}"`).join(', ');
            const limitLabel = formatPlatformMediaLimitLabel(channel.platform, maxOutboundBytes);
            await sendChannelText(
              activeDriver,
              message.chatId,
              `${label} exceeded ${limitLabel}. Open TideHand Desktop or Mobile to view it.`,
              groupReplyId,
              message.threadId,
            ).catch(() => {});
          }
          if (failedMediaNames.length > 0) {
            const label = failedMediaNames.map((n) => `"${n}"`).join(', ');
            await sendChannelText(
              activeDriver,
              message.chatId,
              `Note: failed to send attachment ${label}. Open TideHand Desktop or Mobile to view it.`,
              groupReplyId,
              message.threadId,
            ).catch(() => {});
          }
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

    if (run.request.origin?.kind !== 'channel') {
      if (!hasScheduledRunAncestor(runs, run, record.details)) return;
      const executorName = resolveChannelExecutorDisplayName(store, run.request.executor);
      for (const channel of store.list<ChannelRecord>(table)) {
        if (!channel.enabled || channel.pushScheduleApprovals !== true || !channel.ownerDmChatId) continue;
        const driver = liveDrivers.get(channel.id);
        if (!driver) continue;
        void driver
          .sendApprovalCard(channel.ownerDmChatId, {
            attentionId: record.id,
            title: toolLabel,
            executorName,
            sourceLabel: `${channel.name} (Scheduled)`,
            summary: redactForChannel(channel.id, rawSummary),
            expiresAt: record.expiresAt,
          })
          .then((sent) => {
            const live = hooks.getAttention(record.id);
            if (!live || live.status !== 'pending') {
              if (sent.messageId && driver.updateApprovalResult) {
                const resolved =
                  live?.status === 'approved' ? 'approved' : live?.status === 'denied' ? 'denied' : 'expired';
                void driver.updateApprovalResult(channel.ownerDmChatId!, sent.messageId, resolved).catch(() => {});
              }
              return;
            }
            store.put<ApprovalCardBinding>(cardsTable, {
              id: `${record.id}:${channel.id}`,
              attentionId: record.id,
              channelId: channel.id,
              chatId: channel.ownerDmChatId!,
              messageId: sent.messageId,
              runId: run.id,
              groupOrigin: true, // Restrict approval strictly to channel owner.
              ownerOnly: true,
            });
            if (driver.supportsInteractiveCards === false) {
              numericInteractions.register({
                kind: 'approval',
                attentionId: record.id,
                channelId: channel.id,
                chatId: channel.ownerDmChatId!,
                title: toolLabel,
                sessionApprovalEligible: false,
                groupOrigin: true,
                expiresAt: record.expiresAt,
              });
            }
          })
          .catch(() => {});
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

    void driver
      .sendApprovalCard(targetChatId, {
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
      })
      .then((sent) => {
        const live = hooks.getAttention(record.id);
        if (!live || live.status !== 'pending') {
          if (sent.messageId && driver.updateApprovalResult) {
            const resolved =
              live?.status === 'approved' ? 'approved' : live?.status === 'denied' ? 'denied' : 'expired';
            void driver.updateApprovalResult(targetChatId, sent.messageId, resolved).catch(() => {});
          }
          return;
        }
        store.put<ApprovalCardBinding>(cardsTable, {
          id: record.id,
          attentionId: record.id,
          channelId: channel.id,
          chatId: targetChatId,
          messageId: sent.messageId,
          runId: run.id,
          groupOrigin: isGroup || !isOwnerDm,
          ownerOnly: true,
        });
        if (driver.supportsInteractiveCards === false) {
          numericInteractions.register({
            kind: 'approval',
            attentionId: record.id,
            channelId: channel.id,
            chatId: targetChatId,
            title: toolLabel,
            sessionApprovalEligible: canRememberForSession,
            groupOrigin: isGroup || !isOwnerDm,
            expiresAt: record.expiresAt,
          });
        }
      })
      .catch(() => {});
  }

  /**
   * Called when F10 settles an approval or input from either desktop or IM so
   * the IM card and numeric reply slots immediately update to their final state.
   */
  function onAttentionSettled(record: { id: string; status: string }) {
    const removedNumeric = numericInteractions.removeByAttention(record.id);
    const inputThreadId = pendingInputThreads.get(record.id)?.threadId ?? removedNumeric?.threadId;
    pendingInputThreads.delete(record.id);
    const bindings = store.list<ApprovalCardBinding>(cardsTable).filter((row) => row.attentionId === record.id);
    const resolved = record.status === 'approved' ? 'approved' : record.status === 'denied' ? 'denied' : 'expired';
    if (bindings.length > 0) {
      for (const binding of bindings) {
        const driver = liveDrivers.get(binding.channelId);
        if (binding.messageId && driver?.updateApprovalResult) {
          void driver.updateApprovalResult(binding.chatId, binding.messageId, resolved).catch(() => {});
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
        void sendChannelText(driver, removedNumeric.chatId, label, undefined, inputThreadId).catch(() => {});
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
      if (!channel || !channel.enabled) return;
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

  const requested = (input: Data) => {
    const row = get(text(input.id ?? input.channelId, 'channelId', 200));
    version(row, input.expectedVersion);
    return row;
  };

  const handlers: Handlers = {
    'channels.list': () =>
      store
        .list<ChannelRecord>(table)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map(publicView),

    'channels.save': async (input) => {
      const existingId = optionalText(input.id ?? input.channelId, 'channelId', 200);
      const previous = existingId ? requested(input) : undefined;
      const platform = (input.platform ?? previous?.platform) as ChannelPlatform;
      if (!SUPPORTED_CHANNEL_PLATFORMS.has(platform)) throw new HostError('INVALID_FIELD', { field: 'platform' });
      const name = text(input.name, 'name', 120);
      const enabled = input.enabled === undefined ? (previous?.enabled ?? true) : bool(input.enabled, 'enabled');
      const defaultBotId =
        input.defaultBotId === ''
          ? undefined
          : (optionalText(input.defaultBotId, 'defaultBotId', 200) ?? previous?.defaultBotId);
      if (defaultBotId) {
        const bot = store.get('bots', defaultBotId);
        if (!bot || bot.archived === true) throw new HostError('BOT_NOT_FOUND');
      }
      const groupPolicy: ChannelGroupPolicy =
        platform === 'weixin'
          ? 'disabled'
          : ((input.groupPolicy ?? previous?.groupPolicy ?? 'mention_only') as ChannelGroupPolicy);
      if (groupPolicy !== 'mention_only' && groupPolicy !== 'disabled') {
        throw new HostError('INVALID_FIELD', { field: 'groupPolicy' });
      }
      const feishuDomain =
        platform === 'feishu'
          ? ((input.feishuDomain ?? previous?.feishuDomain ?? 'feishu') as FeishuDomainKind)
          : undefined;
      if (feishuDomain && feishuDomain !== 'feishu' && feishuDomain !== 'lark') {
        throw new HostError('INVALID_FIELD', { field: 'feishuDomain' });
      }
      const rawWeixinBaseUrl =
        platform === 'weixin'
          ? (optionalText(input.weixinBaseUrl, 'weixinBaseUrl', 400) ?? previous?.weixinBaseUrl)
          : undefined;
      let weixinBaseUrl: string | undefined;
      if (platform === 'weixin' && rawWeixinBaseUrl) {
        try {
          weixinBaseUrl = validateTencentIlinkBaseUrl(rawWeixinBaseUrl).origin;
        } catch (error) {
          throw new HostError(asWeixinIlinkError(error).code);
        }
      }
      const weixinQuoteCacheEnabled =
        platform === 'weixin'
          ? input.weixinQuoteCacheEnabled === undefined
            ? (previous?.weixinQuoteCacheEnabled ?? true)
            : bool(input.weixinQuoteCacheEnabled, 'weixinQuoteCacheEnabled')
          : undefined;
      const bindingEpoch = optionalText(input.bindingEpoch, 'bindingEpoch', 120) ?? previous?.bindingEpoch;
      const ownerUserId =
        input.ownerUserId === ''
          ? undefined
          : (optionalText(input.ownerUserId, 'ownerUserId', 200) ?? previous?.ownerUserId);
      const ownerDmChatId =
        input.ownerDmChatId === ''
          ? undefined
          : (optionalText(input.ownerDmChatId, 'ownerDmChatId', 200) ?? previous?.ownerDmChatId);
      const allowedUsers =
        input.allowedUsers === undefined
          ? (previous?.allowedUsers ?? [])
          : parseChannelStringList(input.allowedUsers, 'allowedUsers');
      const groupBotOverrides =
        input.groupBotOverrides === undefined
          ? (previous?.groupBotOverrides ?? {})
          : parseChannelGroupOverrides(input.groupBotOverrides);
      const { pushSchedules, pushSchedulesScope } = resolveChannelSchedulePushConfig(
        previous,
        input.pushSchedules === undefined ? undefined : bool(input.pushSchedules, 'pushSchedules'),
      );
      const pushScheduleApprovals =
        input.pushScheduleApprovals === undefined
          ? (previous?.pushScheduleApprovals ?? false)
          : bool(input.pushScheduleApprovals, 'pushScheduleApprovals');
      const pushFollowUps =
        input.pushFollowUps === undefined
          ? (previous?.pushFollowUps ?? false)
          : bool(input.pushFollowUps, 'pushFollowUps');

      const replacingCredentials = Object.hasOwn(input, 'credentials') && input.credentials !== undefined;
      let secretRef = previous?.secretRef;
      let secretNames = previous?.secretNames ?? [];
      if (replacingCredentials) {
        const creds = object(input.credentials, 'credentials');
        const cleaned: Record<string, string> = {};
        if (platform === 'feishu') {
          cleaned.appId = text(creds.appId, 'appId', 200).trim();
          cleaned.appSecret = text(creds.appSecret, 'appSecret', 400).trim();
        } else if (platform === 'dingtalk') {
          cleaned.webhookUrl = text(creds.webhookUrl, 'webhookUrl', 1000).trim();
          const secretVal = optionalText(creds.secret, 'secret', 400);
          if (secretVal) cleaned.secret = secretVal.trim();
        } else if (platform === 'wecom') {
          cleaned.webhookUrl = text(creds.webhookUrl, 'webhookUrl', 1000).trim();
        } else if (platform === 'weixin') {
          cleaned.botToken = text(creds.botToken, 'botToken', 600).trim();
          const ilinkBotId = optionalText(creds.ilinkBotId, 'ilinkBotId', 200);
          if (ilinkBotId) cleaned.ilinkBotId = ilinkBotId.trim();
        } else {
          cleaned.botToken = text(creds.botToken, 'botToken', 400).trim();
          const signingSecret = optionalText(creds.signingSecret, 'signingSecret', 400);
          if (signingSecret) cleaned.signingSecret = signingSecret.trim();
        }
        if (!secrets) throw new HostError('CHANNEL_SECRET_UNAVAILABLE');
        secretRef = `channel-secret:${id()}`;
        secretNames = Object.keys(cleaned);
        await secrets.set(secretRef, JSON.stringify(cleaned));
      } else if (!previous?.secretRef) {
        throw new HostError('CHANNEL_CREDENTIAL_REQUIRED');
      }

      const saved = store.transaction(() => {
        if (previous) version(get(previous.id), previous.version);
        return store.put<ChannelRecord>(table, {
          id: previous?.id ?? id(),
          version: (previous?.version ?? 0) + 1,
          platform,
          name,
          enabled,
          status: enabled ? 'connecting' : 'offline',
          errorCode: undefined,
          defaultBotId,
          groupBotOverrides,
          ownerUserId,
          ownerDmChatId,
          allowedUsers,
          groupPolicy,
          pushSchedules,
          pushSchedulesScope,
          pushScheduleApprovals,
          pushFollowUps,
          feishuDomain,
          ...(weixinBaseUrl ? { weixinBaseUrl } : {}),
          ...(weixinQuoteCacheEnabled !== undefined ? { weixinQuoteCacheEnabled } : {}),
          ...(bindingEpoch ? { bindingEpoch } : {}),
          ...(previous?.lastDeliveryError && !replacingCredentials
            ? { lastDeliveryError: previous.lastDeliveryError }
            : {}),
          botIdentity: previous?.botIdentity,
          secretRef,
          secretNames,
          updatedAt: Date.now(),
        });
      });

      if (platform === 'weixin') {
        if (weixinQuoteCacheEnabled === false) {
          weixinRuntimeStore.clearSentCache(saved.id);
        }
        if (bindingEpoch && bindingEpoch !== previous?.bindingEpoch) {
          const ownerChanged = Boolean(previous?.ownerUserId && ownerUserId && previous.ownerUserId !== ownerUserId);
          weixinRuntimeStore.ensureEpoch(saved.id, bindingEpoch, ownerChanged);
          if (ownerChanged) {
            weixinMediaCache.purgeChannel(saved.id);
          }
        }
      }

      if (previous?.secretRef && previous.secretRef !== secretRef) {
        await secrets?.remove(previous.secretRef).catch(() => {});
      }

      if (enabled) {
        try {
          return publicView(await startDriver(saved.id));
        } catch {
          return publicView(get(saved.id));
        }
      }
      await stopDriver(saved.id);
      return publicView(get(saved.id));
    },

    'channels.setEnabled': async (input) => {
      const channel = requested(input);
      const enabled = bool(input.enabled, 'enabled');
      store.put<ChannelRecord>(table, {
        ...channel,
        enabled,
        status: enabled ? 'connecting' : 'offline',
        errorCode: undefined,
        version: channel.version + 1,
        updatedAt: Date.now(),
      });
      if (!enabled) {
        await stopDriver(channel.id);
        return publicView(get(channel.id));
      }
      try {
        return publicView(await startDriver(channel.id));
      } catch {
        return publicView(get(channel.id));
      }
    },

    'channels.reconnect': async (input) => {
      const channel = requested(input);
      if (!channel.enabled) throw new HostError('CHANNEL_DISABLED');
      return publicView(await startDriver(channel.id));
    },

    'channels.clearOwner': (input) => {
      const channel = requested(input);
      clearChannelInteractions(channel.id);
      if (channel.platform === 'weixin') {
        weixinRuntimeStore.deleteChannelState(channel.id);
        weixinMediaCache.purgeChannel(channel.id);
      }
      return publicView(
        store.put<ChannelRecord>(table, {
          ...channel,
          ownerUserId: undefined,
          ownerDmChatId: undefined,
          version: channel.version + 1,
          updatedAt: Date.now(),
        }),
      );
    },

    'channels.delete': async (input) => {
      const channel = requested(input);
      await stopDriver(channel.id);
      numericInteractions.clearChannel(channel.id);
      if (channel.platform === 'weixin') {
        weixinRuntimeStore.deleteChannelState(channel.id);
        weixinMediaCache.purgeChannel(channel.id);
      }
      store.remove(table, channel.id);
      secretCache.delete(channel.id);
      if (channel.secretRef) await secrets?.remove(channel.secretRef).catch(() => {});
      return { id: channel.id };
    },

    'channels.testSend': async (input) => {
      const channel = requested(input);
      const driver = liveDrivers.get(channel.id);
      if (!driver || channel.status !== 'connected') throw new HostError('CHANNEL_NOT_CONNECTED');
      if (!channel.ownerDmChatId) throw new HostError('CHANNEL_OWNER_REQUIRED');
      const message = optionalText(input.text, 'text', 500) ?? `TideHand test message (${channel.name})`;
      return driver.sendText(channel.ownerDmChatId, redactForChannel(channel.id, message));
    },

    'channels.feishu.qrBegin': async (input) => {
      const name = optionalText(input.name, 'name', 120) ?? 'Feishu Bot';
      const channelId = optionalText(input.channelId, 'channelId', 200);
      const defaultBotId = optionalText(input.defaultBotId, 'defaultBotId', 200);
      const groupPolicy = input.groupPolicy === 'disabled' ? 'disabled' : 'mention_only';
      const domain = input.feishuDomain === 'lark' ? 'lark' : 'feishu';
      return feishuQr.begin({
        channelId,
        name,
        defaultBotId,
        groupPolicy,
        pushSchedules: input.pushSchedules === undefined ? false : bool(input.pushSchedules, 'pushSchedules'),
        pushScheduleApprovals:
          input.pushScheduleApprovals === undefined
            ? false
            : bool(input.pushScheduleApprovals, 'pushScheduleApprovals'),
        pushFollowUps: input.pushFollowUps === undefined ? false : bool(input.pushFollowUps, 'pushFollowUps'),
        domain,
      });
    },

    'channels.feishu.qrStatus': (input) => {
      const runId = typeof input.runId === 'number' && Number.isFinite(input.runId) ? input.runId : undefined;
      return feishuQr.getStatus(runId);
    },

    'channels.feishu.qrCancel': (input) => {
      const runId = typeof input.runId === 'number' && Number.isFinite(input.runId) ? input.runId : undefined;
      return feishuQr.cancel(runId);
    },

    'channels.weixin.qrBegin': async (input) => {
      const name = optionalText(input.name, 'name', 120) ?? 'WeChat';
      const channelId = optionalText(input.channelId, 'channelId', 200);
      const defaultBotId = optionalText(input.defaultBotId, 'defaultBotId', 200);
      return weixinQr.begin({
        channelId,
        name,
        defaultBotId,
        pushSchedules: input.pushSchedules === undefined ? false : bool(input.pushSchedules, 'pushSchedules'),
        pushScheduleApprovals:
          input.pushScheduleApprovals === undefined
            ? false
            : bool(input.pushScheduleApprovals, 'pushScheduleApprovals'),
        pushFollowUps: input.pushFollowUps === undefined ? false : bool(input.pushFollowUps, 'pushFollowUps'),
        weixinQuoteCacheEnabled:
          input.weixinQuoteCacheEnabled === undefined
            ? true
            : bool(input.weixinQuoteCacheEnabled, 'weixinQuoteCacheEnabled'),
      });
    },

    'channels.weixin.qrStatus': (input) => {
      const runId = typeof input.runId === 'number' && Number.isFinite(input.runId) ? input.runId : undefined;
      return weixinQr.getStatus(runId);
    },

    'channels.weixin.qrSubmitCode': (input) => {
      const runId = typeof input.runId === 'number' && Number.isFinite(input.runId) ? input.runId : undefined;
      const code = text(input.code, 'code', 32);
      return weixinQr.submitCode(runId, code);
    },

    'channels.weixin.qrUpdateOptions': (input) => {
      const runId = typeof input.runId === 'number' && Number.isFinite(input.runId) ? input.runId : undefined;
      const name = optionalText(input.name, 'name', 120);
      const defaultBotId = input.defaultBotId === '' ? '' : optionalText(input.defaultBotId, 'defaultBotId', 200);
      return weixinQr.updateOptions(runId, {
        ...(name !== undefined ? { name } : {}),
        ...(defaultBotId !== undefined ? { defaultBotId } : {}),
        ...(input.pushSchedules !== undefined ? { pushSchedules: bool(input.pushSchedules, 'pushSchedules') } : {}),
        ...(input.pushScheduleApprovals !== undefined
          ? { pushScheduleApprovals: bool(input.pushScheduleApprovals, 'pushScheduleApprovals') }
          : {}),
        ...(input.pushFollowUps !== undefined ? { pushFollowUps: bool(input.pushFollowUps, 'pushFollowUps') } : {}),
        ...(input.weixinQuoteCacheEnabled !== undefined
          ? { weixinQuoteCacheEnabled: bool(input.weixinQuoteCacheEnabled, 'weixinQuoteCacheEnabled') }
          : {}),
      });
    },

    'channels.weixin.qrCancel': (input) => {
      const runId = typeof input.runId === 'number' && Number.isFinite(input.runId) ? input.runId : undefined;
      return weixinQr.cancel(runId);
    },
  };

  const weixinQr = new WeixinQrRegistrationManager({
    fetchImpl: options?.weixinFetchImpl,
    qrPollTimeoutMs: options?.weixinQrPollTimeoutMs,
    renderQrDataUrl: options?.weixinRenderQrDataUrl,
    getLocalTokens: async () => {
      if (!secrets) return [];
      const tokens: string[] = [];
      for (const ch of store.list<ChannelRecord>(table)) {
        if (ch.platform !== 'weixin' || !ch.secretRef) continue;
        const raw = await secrets.get(ch.secretRef).catch(() => undefined);
        if (!raw) continue;
        try {
          const parsed = JSON.parse(raw) as { botToken?: string };
          if (typeof parsed.botToken === 'string' && parsed.botToken.trim()) {
            tokens.push(parsed.botToken.trim());
          }
        } catch {
          // Ignore malformed legacy entries.
        }
      }
      return tokens.slice(-10);
    },
    commitCredentials: async (commit) => {
      const existing = commit.channelId ? store.get<ChannelRecord>(table, commit.channelId) : undefined;
      const saved = (await handlers['channels.save']({
        ...(existing ? { id: existing.id, expectedVersion: existing.version } : {}),
        platform: 'weixin',
        name: commit.name,
        enabled: true,
        defaultBotId: commit.defaultBotId ?? existing?.defaultBotId ?? '',
        groupPolicy: 'disabled',
        pushSchedules: commit.pushSchedules,
        pushScheduleApprovals: commit.pushScheduleApprovals,
        pushFollowUps: commit.pushFollowUps,
        weixinBaseUrl: commit.baseUrl,
        weixinQuoteCacheEnabled: commit.weixinQuoteCacheEnabled,
        bindingEpoch: commit.bindingEpoch,
        ownerUserId: commit.ilinkUserId,
        ownerDmChatId: commit.ilinkUserId,
        credentials: {
          botToken: commit.botToken,
          ilinkBotId: commit.ilinkBotId,
        },
      })) as { id: string };
      return { id: saved.id };
    },
    rollbackChannel: async (channelId) => {
      const row = store.get<ChannelRecord>(table, channelId);
      if (!row) return;
      await handlers['channels.delete']({ id: row.id, expectedVersion: row.version });
    },
  });

  const feishuQr = new FeishuQrRegistrationManager({
    commitCredentials: async (commit) => {
      const existing = commit.channelId ? store.get<ChannelRecord>(table, commit.channelId) : undefined;
      const saved = (await handlers['channels.save']({
        ...(existing ? { id: existing.id, expectedVersion: existing.version } : {}),
        platform: 'feishu',
        name: commit.name,
        enabled: true,
        defaultBotId: commit.defaultBotId ?? existing?.defaultBotId ?? '',
        groupPolicy: commit.groupPolicy,
        pushSchedules: commit.pushSchedules,
        pushScheduleApprovals: commit.pushScheduleApprovals,
        pushFollowUps: commit.pushFollowUps,
        feishuDomain: commit.domain,
        ...(commit.ownerOpenId ? { ownerUserId: commit.ownerOpenId } : {}),
        credentials: {
          appId: commit.clientId,
          appSecret: commit.clientSecret,
        },
      })) as { id: string };
      return { id: saved.id };
    },
    rollbackChannel: async (channelId) => {
      const row = store.get<ChannelRecord>(table, channelId);
      if (!row) return;
      await handlers['channels.delete']({ id: row.id, expectedVersion: row.version });
    },
  });

  async function startAll(): Promise<void> {
    weixinMediaCache.sweepExpired();
    pruneChannelOutboundDeliveries(store);
    if (!mediaSweepTimer) {
      mediaSweepTimer = setInterval(() => {
        if (options?.mediaCacheRoot) weixinMediaCache.sweepExpired();
        pruneChannelOutboundDeliveries(store);
      }, MEDIA_CACHE_SWEEP_INTERVAL_MS);
      mediaSweepTimer.unref?.();
    }
    const enabledChannels = store.list<ChannelRecord>(table).filter((row) => row.enabled);
    await Promise.allSettled(enabledChannels.map((row) => startDriver(row.id)));
  }

  async function close(): Promise<void> {
    if (mediaSweepTimer) {
      clearInterval(mediaSweepTimer);
      mediaSweepTimer = undefined;
    }
    feishuQr.close();
    weixinQr.close();
    pendingInputThreads.clear();
    await Promise.allSettled([...liveDrivers.keys()].map((idKey) => stopDriver(idKey)));
  }

  function sweepMediaCache(now?: number, ttlMs?: number): number {
    return weixinMediaCache.sweepExpired(now, ttlMs);
  }

  function onSystemResume(): void {
    for (const driver of liveDrivers.values()) {
      driver.triggerReconnect?.();
    }
  }

  function notifyNonImSessionActivity(sessionId: string): string[] {
    return sameOriginGuard.revokeSession(sessionId);
  }

  function trackWakeupRun(sessionId: string, runId: string): void {
    sameOriginGuard.trackRun(sessionId, runId);
  }

  const outboundBridge: ChannelBridge = {
    listTargets(): ChannelOutboundTarget[] {
      const out: ChannelOutboundTarget[] = [];
      for (const ch of store.list<ChannelRecord>(table)) {
        if (!ch.enabled) continue;
        if (ch.status !== 'connected' && !liveDrivers.has(ch.id)) continue;
        if (ch.ownerDmChatId) {
          out.push({
            channelId: ch.id,
            channelName: ch.name,
            platform: ch.platform,
            status: ch.status,
            chatId: ch.ownerDmChatId,
            chatType: 'owner_dm',
            label: `${ch.name} · Owner DM`,
            pushSchedules: isChannelScheduleBroadcastEnabled(ch),
          });
        }
        if (ch.groupBotOverrides && typeof ch.groupBotOverrides === 'object') {
          for (const chatId of Object.keys(ch.groupBotOverrides)) {
            if (!chatId.trim()) continue;
            out.push({
              channelId: ch.id,
              channelName: ch.name,
              platform: ch.platform,
              status: ch.status,
              chatId,
              chatType: 'group',
              label: `${ch.name} · Group (${chatId.slice(0, 24)})`,
              pushSchedules: false,
            });
          }
        }
      }
      return out;
    },
    async sendText(params) {
      const ch = get(params.channelId);
      if (!ch.enabled) throw new HostError('CHANNEL_DISABLED');
      const driver = liveDrivers.get(ch.id);
      if (!driver || ch.status !== 'connected') throw new HostError('CHANNEL_NOT_CONNECTED');
      const safeText = redactForChannel(ch.id, params.text);
      const sent = await driver.sendText(params.chatId, safeText);
      const messageId =
        sent && typeof sent === 'object' && 'messageId' in sent && typeof sent.messageId === 'string'
          ? sent.messageId
          : undefined;
      store.put(deliveriesTable, {
        id: id(),
        channelId: ch.id,
        chatId: params.chatId,
        runId: params.runId,
        messageId,
        deliveredAt: Date.now(),
      });
      return {
        delivered: true,
        channelId: ch.id,
        chatId: params.chatId,
        ...(messageId ? { messageId } : {}),
      };
    },
  };

  return {
    handlers,
    startAll,
    close,
    outboundBridge,
    onAttentionCreated,
    onAttentionSettled,
    onRunSettled,
    onSystemResume,
    notifyNonImSessionActivity,
    trackWakeupRun,
    sweepMediaCache,
  };
}
