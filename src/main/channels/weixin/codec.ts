import { createHash } from 'node:crypto';
import {
  type IlinkMessage,
  type IlinkMessageItem,
  MessageItemType,
  MessageType,
  type WeixinDecodedMessage,
  type WeixinQuoteInfo,
} from './protocol';

function decodeQuoteFromRef(
  ref: IlinkMessageItem['ref_msg'] | IlinkMessage['ref_msg'],
  fallbackRefId?: string,
): WeixinQuoteInfo | undefined {
  if (!ref && !fallbackRefId) return undefined;
  const title = typeof ref?.title === 'string' && ref.title.trim() ? ref.title.trim() : undefined;
  const quotedItem = ref?.message_item;
  let quotedText: string | undefined;
  if (quotedItem?.type === MessageItemType.TEXT && typeof quotedItem.text_item?.text === 'string') {
    quotedText = quotedItem.text_item.text.trim() || undefined;
  } else if (quotedItem?.type === MessageItemType.VOICE && typeof quotedItem.voice_item?.text === 'string') {
    quotedText = quotedItem.voice_item.text.trim() || undefined;
  } else if (quotedItem?.type === MessageItemType.FILE && typeof quotedItem.file_item?.file_name === 'string') {
    quotedText = `[File: ${quotedItem.file_item.file_name}]`;
  }
  const refId =
    [ref?.referenced_msg_id, ref?.msg_id, quotedItem?.msg_id, fallbackRefId]
      .find((value) => typeof value === 'string' && value.trim().length > 0)
      ?.trim() || undefined;
  if (!title && !quotedText && !refId) return undefined;
  return {
    ...(title ? { title } : {}),
    ...(quotedText ? { text: quotedText } : {}),
    ...(refId ? { referencedMessageId: refId } : {}),
  };
}

function stableInboundMessageId(message: IlinkMessage, pollCursor: string, msgIndex: number): string {
  const explicit = [message.client_id, message.message_id, message.msg_id, message.msgid, message.seq].find(
    (value) =>
      (typeof value === 'string' && value.trim().length > 0) ||
      (typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value)),
  );
  if (explicit !== undefined) {
    return `wx:${String(explicit).trim()}`;
  }
  const signature = JSON.stringify([
    message.from_user_id ?? '',
    pollCursor,
    msgIndex,
    message.create_time_ms ?? '',
    (message.item_list ?? []).map((item) => [
      item?.type ?? 0,
      item?.text_item?.text ?? item?.voice_item?.text ?? '',
      item?.file_item?.file_name ?? '',
    ]),
  ]);
  return `wx:hash:${createHash('sha256').update(signature).digest('hex').slice(0, 24)}`;
}

function mergeQuote(base: WeixinQuoteInfo | undefined, next: WeixinQuoteInfo | undefined): WeixinQuoteInfo | undefined {
  if (!base) return next;
  if (!next) return base;
  return {
    ...((base.title ?? next.title) ? { title: base.title ?? next.title } : {}),
    ...((base.text ?? next.text) ? { text: base.text ?? next.text } : {}),
    ...((base.referencedMessageId ?? next.referencedMessageId)
      ? { referencedMessageId: base.referencedMessageId ?? next.referencedMessageId }
      : {}),
  };
}

/**
 * Decodes an inbound iLink message into normalized text, quote context, and
 * unsupported media indicators (Phase 1 handles text and built-in voice transcripts).
 */
export function decodeInboundWeixinMessage(
  message: IlinkMessage,
  pollCursor = '',
  msgIndex = 0,
): WeixinDecodedMessage | null {
  if (!message || typeof message !== 'object') return null;
  if (message.message_type != null && message.message_type !== MessageType.USER) return null;

  const senderId = typeof message.from_user_id === 'string' ? message.from_user_id.trim() : '';
  const recipientId = typeof message.to_user_id === 'string' ? message.to_user_id.trim() : undefined;
  const contextToken = typeof message.context_token === 'string' ? message.context_token.trim() : '';
  if (!senderId || !contextToken) return null;

  const textParts: string[] = [];
  const unsupportedMediaKinds: Array<'image' | 'file' | 'video' | 'voice'> = [];
  let quote: WeixinQuoteInfo | undefined = decodeQuoteFromRef(message.ref_msg, message.referenced_msg_id);

  const items = Array.isArray(message.item_list) ? message.item_list : [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    quote = mergeQuote(quote, decodeQuoteFromRef(item.ref_msg, message.referenced_msg_id));
    switch (item.type) {
      case MessageItemType.TEXT: {
        const text = typeof item.text_item?.text === 'string' ? item.text_item.text.trim() : '';
        if (text) textParts.push(text);
        break;
      }
      case MessageItemType.VOICE: {
        const transcript = typeof item.voice_item?.text === 'string' ? item.voice_item.text.trim() : '';
        if (transcript) {
          textParts.push(transcript);
        } else {
          unsupportedMediaKinds.push('voice');
        }
        break;
      }
      case MessageItemType.IMAGE:
        unsupportedMediaKinds.push('image');
        break;
      case MessageItemType.FILE:
        unsupportedMediaKinds.push('file');
        break;
      case MessageItemType.VIDEO:
        unsupportedMediaKinds.push('video');
        break;
      default:
        break;
    }
  }

  return {
    messageId: stableInboundMessageId(message, pollCursor, msgIndex),
    senderId,
    ...(recipientId ? { recipientId } : {}),
    contextToken,
    text: textParts.join('\n').trim(),
    ...(quote ? { quote } : {}),
    unsupportedMediaKinds,
    ...(typeof message.create_time_ms === 'number' ? { createdAt: message.create_time_ms } : {}),
  };
}
