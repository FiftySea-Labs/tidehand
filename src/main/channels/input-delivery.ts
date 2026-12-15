import type { Data, Run, Store } from '../../shared/host';
import { isSensitiveWorkspacePath } from '../domains/turn-changes';
import {
  formatPlatformMediaLimitLabel,
  resolveOutboundMediaLimitBytes,
  type ChannelAttachmentRef,
} from './channel-helpers';
import {
  extractInputPromptSpec,
  formatMultiQuestionNotice,
  formatNumericInputPrompt,
  formatSensitiveAttentionNotice,
  isSensitiveAttentionForIm,
  type NumericInteractionRouter,
} from './numeric-interactions';
import { resolveChannelExecutorDisplayName } from './schedule-delivery-helpers';
import type { ChannelDriver, ChannelPlatform, ChannelRecord, OutboundChannelMedia } from './types';

type ThreadAwareSendText = (
  chatId: string,
  text: string,
  replyToMessageId?: string,
  options?: { threadId?: string },
) => Promise<{ messageId?: string }>;

type ThreadAwareSendMedia = (
  chatId: string,
  media: OutboundChannelMedia,
  options?: { replyToMessageId?: string; threadId?: string },
) => Promise<{ messageId?: string }>;

type InputCardCapableDriver = ChannelDriver & {
  sendInputCard?: (
    chatId: string,
    cardSpec: {
      attentionId: string;
      executorName: string;
      question: string;
      options: Extract<ReturnType<typeof extractInputPromptSpec>, { supportedInIm: true }>['options'];
      multiSelect: boolean;
      allowFreeform: boolean;
      expiresAt?: number;
    },
    options?: { threadId?: string },
  ) => Promise<{ messageId?: string }>;
};

export function sendChannelText(
  driver: ChannelDriver,
  chatId: string,
  text: string,
  replyToMessageId?: string,
  threadId?: string,
): Promise<{ messageId?: string }> {
  const cleanThreadId = typeof threadId === 'string' && threadId.trim() ? threadId.trim() : undefined;
  if (cleanThreadId) {
    return (driver.sendText as ThreadAwareSendText)(chatId, text, replyToMessageId, { threadId: cleanThreadId });
  }
  return driver.sendText(chatId, text, replyToMessageId);
}

export function sendChannelMedia(
  driver: ChannelDriver,
  chatId: string,
  media: OutboundChannelMedia,
  replyToMessageId?: string,
  threadId?: string,
): Promise<{ messageId?: string }> {
  if (!driver.sendMedia) {
    return Promise.reject(new Error('CHANNEL_MEDIA_UNSUPPORTED'));
  }
  const cleanThreadId = typeof threadId === 'string' && threadId.trim() ? threadId.trim() : undefined;
  if (cleanThreadId || replyToMessageId) {
    return (driver.sendMedia as ThreadAwareSendMedia)(chatId, media, {
      ...(replyToMessageId ? { replyToMessageId } : {}),
      ...(cleanThreadId ? { threadId: cleanThreadId } : {}),
    });
  }
  return driver.sendMedia(chatId, media);
}

/**
 * Delivers an `ask_user` input prompt across every external IM platform, using a driver's
 * dedicated `sendInputCard` when implemented or falling back to formatted text + numeric
 * reply slots on all platforms.
 */
export function deliverImInputAttention(params: {
  store: Store;
  channel: ChannelRecord;
  driver: ChannelDriver;
  run: Run;
  record: { id: string; details: Data; expiresAt?: number };
  redactForChannel: (channelId: string, text: string) => string;
  getAttention: (attentionId: string) => { status: string } | undefined;
  numericInteractions: NumericInteractionRouter;
  onRegisterThread?: (attentionId: string, threadId: string) => void;
}): void {
  const { store, channel, driver, run, record, redactForChannel, getAttention, numericInteractions, onRegisterThread } =
    params;
  const isGroup = run.request.origin?.chatType === 'group';
  const targetChatId = isGroup
    ? channel.ownerDmChatId
    : typeof run.request.origin?.chatId === 'string'
      ? run.request.origin.chatId
      : channel.ownerDmChatId;
  if (!targetChatId) return;

  const targetThreadId =
    !isGroup && typeof run.request.origin?.threadId === 'string' && run.request.origin.threadId.trim()
      ? run.request.origin.threadId.trim()
      : undefined;
  const executorName = resolveChannelExecutorDisplayName(store, run.request.executor);

  // Hard security boundary: never collect secrets or ephemeral privacy values over IM.
  if (isSensitiveAttentionForIm(record.details ?? {})) {
    void sendChannelText(
      driver,
      targetChatId,
      formatSensitiveAttentionNotice(executorName),
      undefined,
      targetThreadId,
    ).catch(() => {});
    return;
  }

  const spec = extractInputPromptSpec(record.details ?? {});
  if (!spec.supportedInIm) {
    void sendChannelText(
      driver,
      targetChatId,
      formatMultiQuestionNotice(executorName, spec.questionCount),
      undefined,
      targetThreadId,
    ).catch(() => {});
    return;
  }

  const redactedQuestion = redactForChannel(channel.id, spec.question);
  const redactedOptions = spec.options.map((opt) => ({
    ...opt,
    label: redactForChannel(channel.id, opt.label),
    ...(opt.description ? { description: redactForChannel(channel.id, opt.description) } : {}),
  }));
  const registerNumericSlot = () => {
    const live = getAttention(record.id);
    if (live?.status !== 'pending') return;
    numericInteractions.register({
      kind: 'input',
      attentionId: record.id,
      channelId: channel.id,
      chatId: targetChatId,
      ...(targetThreadId ? { threadId: targetThreadId } : {}),
      title: spec.question.slice(0, 60),
      ...(spec.questionId ? { questionId: spec.questionId } : {}),
      options: spec.options,
      multiSelect: spec.multiSelect,
      allowFreeform: spec.allowFreeform,
      expiresAt: record.expiresAt,
    });
    if (targetThreadId) {
      onRegisterThread?.(record.id, targetThreadId);
    }
  };

  const inputCardDriver = driver as InputCardCapableDriver;
  if (typeof inputCardDriver.sendInputCard === 'function') {
    void inputCardDriver
      .sendInputCard(
        targetChatId,
        {
          attentionId: record.id,
          executorName,
          question: redactedQuestion,
          options: redactedOptions,
          multiSelect: spec.multiSelect,
          allowFreeform: spec.allowFreeform,
          expiresAt: record.expiresAt,
        },
        targetThreadId ? { threadId: targetThreadId } : undefined,
      )
      .then(registerNumericSlot)
      .catch(() => {});
    return;
  }

  const rawPromptText = formatNumericInputPrompt({
    executorName,
    question: redactedQuestion,
    options: redactedOptions,
    multiSelect: spec.multiSelect,
    allowFreeform: spec.allowFreeform,
  });
  const promptText = redactForChannel(channel.id, rawPromptText);
  void sendChannelText(driver, targetChatId, promptText, undefined, targetThreadId)
    .then(registerNumericSlot)
    .catch(() => {
      // Best-effort numeric input prompt delivery.
    });
}

/**
 * Delivers outbound run attachments back to the originating external IM chat,
 * enforcing sensitive-filename blocking and platform byte limits.
 */
export async function deliverRunMediaAttachments(params: {
  driver: ChannelDriver;
  platform: ChannelPlatform;
  chatId: string;
  replyToMessageId?: string;
  threadId?: string;
  executorId: string;
  deliverables: readonly ChannelAttachmentRef[];
  readAttachmentBytes: (attachmentId: string, botId: string) => { name: string; mimeType: string; bytes: Buffer };
}): Promise<number> {
  const { driver, platform, chatId, replyToMessageId, threadId, executorId, deliverables, readAttachmentBytes } =
    params;
  if (!driver.sendMedia || deliverables.length === 0) return 0;

  const maxOutboundBytes = resolveOutboundMediaLimitBytes(platform, driver);
  const oversizedNames: string[] = [];
  const blockedSensitiveNames: string[] = [];
  const failedMediaNames: string[] = [];
  let mediaDelivered = 0;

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
      const payload = readAttachmentBytes(att.id, executorId);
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
        driver,
        chatId,
        {
          bytes: payload.bytes,
          fileName: outboundName,
          mimeType: payload.mimeType || att.mimeType,
          kind: att.kind === 'image' ? 'image' : 'file',
        },
        replyToMessageId,
        threadId,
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
      driver,
      chatId,
      `[Security Notice] Blocked outbound file ${label} because it matches a sensitive credential or key filename. Open TideHand Desktop to view it locally.`,
      replyToMessageId,
      threadId,
    ).catch(() => {
      // Best-effort security notice delivery.
    });
  }
  if (oversizedNames.length > 0) {
    const label = oversizedNames.map((n) => `"${n}"`).join(', ');
    const limitLabel = formatPlatformMediaLimitLabel(platform, maxOutboundBytes);
    await sendChannelText(
      driver,
      chatId,
      `${label} exceeded ${limitLabel}. Open TideHand Desktop or Mobile to view it.`,
      replyToMessageId,
      threadId,
    ).catch(() => {
      // Best-effort oversized file notice delivery.
    });
  }
  if (failedMediaNames.length > 0) {
    const label = failedMediaNames.map((n) => `"${n}"`).join(', ');
    await sendChannelText(
      driver,
      chatId,
      `Note: failed to send attachment ${label}. Open TideHand Desktop or Mobile to view it.`,
      replyToMessageId,
      threadId,
    ).catch(() => {
      // Best-effort attachment failure notice delivery.
    });
  }

  return mediaDelivered;
}
