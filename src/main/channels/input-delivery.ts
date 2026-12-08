import type { Data, Run, Store } from '../../shared/host';
import {
  extractInputPromptSpec,
  formatMultiQuestionNotice,
  formatNumericInputPrompt,
  formatSensitiveAttentionNotice,
  isSensitiveAttentionForIm,
  type NumericInteractionRouter,
} from './numeric-interactions';
import { resolveChannelExecutorDisplayName } from './schedule-delivery-helpers';
import type { ChannelDriver, ChannelRecord, OutboundChannelMedia } from './types';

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
    .catch(() => {});
}
