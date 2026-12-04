/**
 * Wire constants, payload definitions, and error taxonomy for the personal
 * WeChat iLink Bot HTTP/JSON protocol.
 */

export const ILINK_DEFAULT_BASE_URL = 'https://ilinkai.weixin.qq.com';
export const ILINK_APP_ID = 'bot';
export const ILINK_BOT_TYPE = '3';
export const ILINK_CLIENT_VERSION_TEXT = '2.4.6';
export const ILINK_CLIENT_VERSION_INT = (2 << 16) | (4 << 8) | 6;
export const ILINK_SESSION_EXPIRED_ERRCODE = -14;

export const MessageType = {
  NONE: 0,
  USER: 1,
  BOT: 2,
} as const;

export const MessageState = {
  NEW: 0,
  GENERATING: 1,
  FINISH: 2,
} as const;

export const MessageItemType = {
  NONE: 0,
  TEXT: 1,
  IMAGE: 2,
  VOICE: 3,
  FILE: 4,
  VIDEO: 5,
} as const;

export const TypingStatus = {
  TYPING: 1,
  CANCEL: 2,
} as const;

export type WeixinErrorCode =
  | 'WEIXIN_QR_EXPIRED'
  | 'WEIXIN_ALREADY_BOUND'
  | 'WEIXIN_VERIFY_BLOCKED'
  | 'WEIXIN_SESSION_EXPIRED'
  | 'WEIXIN_REPLY_WINDOW_EXPIRED'
  | 'WEIXIN_SEND_REJECTED'
  | 'WEIXIN_NETWORK_OFFLINE'
  | 'WEIXIN_PROTOCOL_ERROR'
  | 'WEIXIN_BAD_RESPONSE'
  | 'WEIXIN_MEDIA_TOO_LARGE'
  | 'WEIXIN_TIMEOUT'
  | 'WEIXIN_ABORTED';

export class WeixinIlinkError extends Error {
  readonly code: WeixinErrorCode;
  readonly retryable: boolean;
  readonly ret?: number;
  readonly status?: number;

  constructor(
    code: WeixinErrorCode,
    message: string,
    retryable: boolean,
    details?: { ret?: number; status?: number; cause?: unknown },
  ) {
    super(message, details?.cause ? { cause: details.cause } : undefined);
    this.name = 'WeixinIlinkError';
    this.code = code;
    this.retryable = retryable;
    this.ret = details?.ret;
    this.status = details?.status;
  }
}

export function asWeixinIlinkError(error: unknown): WeixinIlinkError {
  if (error instanceof WeixinIlinkError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new WeixinIlinkError('WEIXIN_NETWORK_OFFLINE', message || 'WeChat network request failed.', true, {
    cause: error,
  });
}

export interface IlinkCdnMedia {
  encrypt_query_param?: string;
  aes_key?: string;
  encrypt_type?: number;
  full_url?: string;
}

export interface IlinkMessageItem {
  type?: number;
  msg_id?: string;
  ref_msg?: {
    title?: string;
    msg_id?: string;
    referenced_msg_id?: string;
    message_item?: IlinkMessageItem;
  };
  text_item?: { text?: string };
  image_item?: {
    media?: IlinkCdnMedia;
    aeskey?: string;
    mid_size?: number;
  };
  voice_item?: {
    media?: IlinkCdnMedia;
    encode_type?: number;
    text?: string;
    playtime?: number;
  };
  file_item?: {
    media?: IlinkCdnMedia;
    file_name?: string;
    len?: string;
    md5?: string;
  };
  video_item?: {
    media?: IlinkCdnMedia;
    video_size?: number;
    play_length?: number;
  };
}

export interface IlinkMessage {
  seq?: number;
  message_id?: number | string;
  msg_id?: string;
  msgid?: string;
  from_user_id?: string;
  to_user_id?: string;
  client_id?: string;
  create_time_ms?: number;
  message_type?: number;
  message_state?: number;
  item_list?: IlinkMessageItem[];
  context_token?: string;
  run_id?: string;
  referenced_msg_id?: string;
  ref_msg?: {
    title?: string;
    msg_id?: string;
    referenced_msg_id?: string;
    message_item?: IlinkMessageItem;
  };
}

export type IlinkQrRawStatus =
  | 'wait'
  | 'scaned'
  | 'confirmed'
  | 'expired'
  | 'invalid'
  | 'scaned_but_redirect'
  | 'need_verifycode'
  | 'verify_code_blocked'
  | 'binded_redirect';

export interface IlinkQrStatusResponse {
  status?: IlinkQrRawStatus | string;
  bot_token?: string;
  ilink_bot_id?: string;
  ilink_user_id?: string;
  baseurl?: string;
  redirect_host?: string;
  errmsg?: string;
}

export interface WeixinQuoteInfo {
  title?: string;
  text?: string;
  referencedMessageId?: string;
}

export interface WeixinMediaRef {
  kind: 'image' | 'file';
  downloadUrl?: string;
  encryptedQuery?: string;
  aesKeyBase64?: string;
  aesKeyHex?: string;
  fileName?: string;
  byteLength?: number;
  encryptedByteLength?: number;
  md5Hex?: string;
}

export interface WeixinDecodedMessage {
  messageId: string;
  senderId: string;
  recipientId?: string;
  contextToken: string;
  text: string;
  quote?: WeixinQuoteInfo;
  media: WeixinMediaRef[];
  unsupportedMediaKinds: Array<'image' | 'file' | 'video' | 'voice'>;
  createdAt?: number;
}
