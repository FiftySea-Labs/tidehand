export { IlinkApiClient, type IlinkApiClientOptions, type IlinkFetchLike, isValidUpdatesPayload } from './client';
export { decodeInboundWeixinMessage } from './codec';
export { WeixinChannelDriver, type WeixinDriverOptions } from './driver';
export { chunkWechatText, filterWechatMarkdown, WEIXIN_DEFAULT_CHUNK_LIMIT } from './markdown';
export {
  aes128EcbPaddedSize,
  decryptWeixinAes128Ecb,
  downloadWeixinMedia,
  encryptWeixinAes128Ecb,
  IlinkUploadMediaType,
  parseWeixinAesKey,
  type PreparedWeixinUpload,
  prepareWeixinUpload,
  sanitizeWeixinFileName,
  type SniffedMediaInfo,
  sniffWeixinMediaType,
  uploadWeixinCiphertext,
  WEIXIN_CDN_FALLBACK_ORIGIN,
  WEIXIN_MEDIA_CACHE_TTL_MS,
  WEIXIN_MEDIA_CIPHERTEXT_MAX_BYTES,
  WEIXIN_MEDIA_MAX_BYTES,
  WEIXIN_MEDIA_TRANSFER_TIMEOUT_MS,
  WeixinMediaCache,
} from './media';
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
  type WeixinMediaRef,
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
