export { IlinkApiClient, type IlinkApiClientOptions, type IlinkFetchLike, isValidUpdatesPayload } from './client';
export { decodeInboundWeixinMessage } from './codec';
export { WeixinChannelDriver, type WeixinDriverOptions } from './driver';
export { chunkWechatText, filterWechatMarkdown, WEIXIN_DEFAULT_CHUNK_LIMIT } from './markdown';
export {
  asWeixinIlinkError,
  ILINK_APP_ID,
  ILINK_BOT_TYPE,
  ILINK_CLIENT_VERSION_INT,
  ILINK_CLIENT_VERSION_TEXT,
  ILINK_DEFAULT_BASE_URL,
  ILINK_SESSION_EXPIRED_ERRCODE,
  type IlinkCdnMedia,
  type IlinkMessage,
  type IlinkMessageItem,
  type IlinkQrRawStatus,
  type IlinkQrStatusResponse,
  MessageItemType,
  MessageState,
  MessageType,
  TypingStatus,
  type WeixinDecodedMessage,
  type WeixinErrorCode,
  WeixinIlinkError,
  type WeixinQuoteInfo,
} from './protocol';
export {
  type WeixinQrCommitInput,
  WeixinQrRegistrationManager,
  type WeixinQrSessionPublicView,
  type WeixinQrSessionStatus,
} from './registration';
export {
  WeixinRuntimeStore,
  type WeixinRuntimeRecord,
  type WeixinSentCacheEntry,
  type WeixinSentCacheRecord,
} from './runtime-store';
export {
  isOfficialWeixinHost,
  randomWechatUin,
  sanitizeBotAgent,
  validateTencentIlinkBaseUrl,
  validateTencentMediaUrl,
  validateTencentQrUrl,
  validateTencentRedirectHost,
} from './security';
