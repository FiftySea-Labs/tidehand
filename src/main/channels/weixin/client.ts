import {
  asWeixinIlinkError,
  ILINK_APP_ID,
  ILINK_BOT_TYPE,
  ILINK_CLIENT_VERSION_INT,
  ILINK_CLIENT_VERSION_TEXT,
  ILINK_DEFAULT_BASE_URL,
  type IlinkMessage,
  type IlinkMessageItem,
  type IlinkQrStatusResponse,
  MessageItemType,
  MessageState,
  MessageType,
  TypingStatus,
  WeixinIlinkError,
} from './protocol';
import { randomWechatUin, sanitizeBotAgent, validateTencentIlinkBaseUrl } from './security';

export type IlinkFetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface IlinkApiClientOptions {
  baseUrl?: string;
  token?: string;
  botAgent?: string;
  channelVersion?: string;
  fetchImpl?: IlinkFetchLike;
  apiTimeoutMs?: number;
  longPollTimeoutMs?: number;
  maxResponseBytes?: number;
  maxPollMessages?: number;
  maxItemsPerMessage?: number;
}

const DEFAULT_API_TIMEOUT_MS = 15_000;
const DEFAULT_LONG_POLL_TIMEOUT_MS = 35_000;
const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_POLL_MESSAGES = 100;
const DEFAULT_MAX_ITEMS_PER_MESSAGE = 20;
const MAX_SINGLE_TEXT_CODEPOINTS = 3500;

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new WeixinIlinkError('WEIXIN_BAD_RESPONSE', 'iLink response exceeded the size limit.', true);
  }
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new WeixinIlinkError('WEIXIN_BAD_RESPONSE', 'iLink response exceeded the size limit.', true);
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new WeixinIlinkError('WEIXIN_BAD_RESPONSE', 'iLink response exceeded the size limit.', true);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8');
}

function parseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Handled by uniform error below.
  }
  throw new WeixinIlinkError('WEIXIN_BAD_RESPONSE', 'iLink returned invalid JSON.', true);
}

function combineAbortSignal(
  outer: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; timedOut: () => boolean; cleanup: () => void } {
  const controller = new AbortController();
  let timedOut = false;
  const onOuterAbort = () => controller.abort(outer?.reason);
  if (outer?.aborted) {
    controller.abort(outer.reason);
  } else {
    outer?.addEventListener('abort', onOuterAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  timer.unref?.();
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      outer?.removeEventListener('abort', onOuterAbort);
    },
  };
}

/**
 * Stateless HTTPS/JSON client for the Tencent iLink Bot API.
 * Credentials, cursors, and retry scheduling remain strictly host-owned.
 */
export class IlinkApiClient {
  private readonly baseUrl: URL;
  private readonly fetchImpl: IlinkFetchLike;
  private readonly botAgent: string;
  private readonly channelVersion: string;
  private readonly apiTimeoutMs: number;
  private readonly longPollTimeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly maxPollMessages: number;
  private readonly maxItemsPerMessage: number;
  private readonly token?: string;

  constructor(options: IlinkApiClientOptions = {}) {
    this.baseUrl = validateTencentIlinkBaseUrl(options.baseUrl ?? ILINK_DEFAULT_BASE_URL);
    this.fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as IlinkFetchLike);
    this.botAgent = sanitizeBotAgent(options.botAgent ?? 'TideHand/0.1.0');
    this.channelVersion = options.channelVersion ?? ILINK_CLIENT_VERSION_TEXT;
    this.apiTimeoutMs = options.apiTimeoutMs ?? DEFAULT_API_TIMEOUT_MS;
    this.longPollTimeoutMs = options.longPollTimeoutMs ?? DEFAULT_LONG_POLL_TIMEOUT_MS;
    this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    this.maxPollMessages = options.maxPollMessages ?? DEFAULT_MAX_POLL_MESSAGES;
    this.maxItemsPerMessage = options.maxItemsPerMessage ?? DEFAULT_MAX_ITEMS_PER_MESSAGE;
    this.token = options.token?.trim() || undefined;
  }

  getFetchImpl(): IlinkFetchLike {
    return this.fetchImpl;
  }

  private assertSendResponse(response: Record<string, unknown>, label: string): void {
    const ret = typeof response.ret === 'number' ? response.ret : undefined;
    const errcode = typeof response.errcode === 'number' ? response.errcode : undefined;
    const isExpired = (code: number | undefined) => code === -14 || code === 401 || code === 403;
    if (isExpired(errcode) || isExpired(ret)) {
      const code = isExpired(errcode) ? errcode : ret;
      throw new WeixinIlinkError('WEIXIN_SESSION_EXPIRED', `WeChat session expired (${code}).`, false, {
        ret: code,
      });
    }
    const nonZero = errcode !== undefined && errcode !== 0 ? errcode : ret !== undefined && ret !== 0 ? ret : 0;
    if (nonZero !== 0) {
      throw new WeixinIlinkError('WEIXIN_SEND_REJECTED', `WeChat rejected ${label} (${nonZero}).`, false, {
        ret: nonZero,
      });
    }
  }

  private baseInfo() {
    return {
      channel_version: this.channelVersion,
      bot_agent: this.botAgent,
    };
  }

  private buildHeaders(authenticated: boolean, hasJsonBody: boolean): Record<string, string> {
    const headers: Record<string, string> = {
      'iLink-App-Id': ILINK_APP_ID,
      'iLink-App-ClientVersion': String(ILINK_CLIENT_VERSION_INT),
      'X-WECHAT-UIN': randomWechatUin(),
    };
    if (hasJsonBody) {
      headers['Content-Type'] = 'application/json';
      headers.AuthorizationType = 'ilink_bot_token';
    }
    if (authenticated && this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    return headers;
  }

  private async request(
    endpoint: string,
    init: { method: 'GET' | 'POST'; body?: unknown; authenticated: boolean },
    signal?: AbortSignal,
    timeoutMs = this.apiTimeoutMs,
    baseUrlOverride?: URL,
  ): Promise<Record<string, unknown>> {
    const targetUrl = new URL(endpoint, baseUrlOverride ?? this.baseUrl);
    const combined = combineAbortSignal(signal, timeoutMs);
    try {
      const response = await this.fetchImpl(targetUrl, {
        method: init.method,
        headers: this.buildHeaders(init.authenticated, init.method === 'POST'),
        redirect: 'manual',
        signal: combined.signal,
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      });
      if (response.status >= 300 && response.status < 400) {
        throw new WeixinIlinkError(
          'WEIXIN_PROTOCOL_ERROR',
          `Unexpected HTTP redirect (${response.status}) from iLink.`,
          false,
          { status: response.status },
        );
      }
      const raw = await readBoundedText(response, this.maxResponseBytes);
      if (!response.ok) {
        if (response.status === 401 || response.status === 403) {
          throw new WeixinIlinkError('WEIXIN_SESSION_EXPIRED', `iLink rejected auth (${response.status}).`, false, {
            status: response.status,
          });
        }
        throw new WeixinIlinkError(
          'WEIXIN_NETWORK_OFFLINE',
          `iLink request failed with HTTP ${response.status}.`,
          response.status >= 500 || response.status === 429,
          { status: response.status },
        );
      }
      return parseJsonObject(raw);
    } catch (error) {
      if (error instanceof WeixinIlinkError) throw error;
      if (signal?.aborted) {
        throw new WeixinIlinkError('WEIXIN_ABORTED', 'iLink request cancelled.', false, { cause: error });
      }
      if (combined.timedOut()) {
        throw new WeixinIlinkError('WEIXIN_TIMEOUT', 'iLink request timed out.', true, { cause: error });
      }
      throw asWeixinIlinkError(error);
    } finally {
      combined.cleanup();
    }
  }

  beginQr(localTokens: string[], signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.request(
      `ilink/bot/get_bot_qrcode?bot_type=${ILINK_BOT_TYPE}`,
      {
        method: 'POST',
        authenticated: false,
        body: { local_token_list: localTokens.slice(-10) },
      },
      signal,
      this.apiTimeoutMs,
      validateTencentIlinkBaseUrl(ILINK_DEFAULT_BASE_URL),
    );
  }

  async pollQr(
    qrCode: string,
    verifyCode: string | undefined,
    pollBaseUrl: string | undefined,
    signal?: AbortSignal,
  ): Promise<IlinkQrStatusResponse> {
    const query = new URLSearchParams({ qrcode: qrCode });
    if (verifyCode) query.set('verify_code', verifyCode);
    try {
      return (await this.request(
        `ilink/bot/get_qrcode_status?${query.toString()}`,
        { method: 'GET', authenticated: false },
        signal,
        this.longPollTimeoutMs,
        pollBaseUrl ? validateTencentIlinkBaseUrl(pollBaseUrl) : this.baseUrl,
      )) as IlinkQrStatusResponse;
    } catch (error) {
      if (error instanceof WeixinIlinkError && error.code === 'WEIXIN_TIMEOUT') {
        return { status: 'wait' };
      }
      throw error;
    }
  }

  async getUpdates(cursor: string, signal?: AbortSignal, timeoutMs?: number): Promise<Record<string, unknown>> {
    return this.request(
      'ilink/bot/getupdates',
      {
        method: 'POST',
        authenticated: true,
        body: {
          get_updates_buf: cursor,
          base_info: this.baseInfo(),
        },
      },
      signal,
      timeoutMs ?? this.longPollTimeoutMs + 15_000,
    );
  }

  notifyStart(signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.request(
      'ilink/bot/msg/notifystart',
      { method: 'POST', authenticated: true, body: { base_info: this.baseInfo() } },
      signal,
      5_000,
    );
  }

  notifyStop(signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.request(
      'ilink/bot/msg/notifystop',
      { method: 'POST', authenticated: true, body: { base_info: this.baseInfo() } },
      signal,
      2_000,
    );
  }

  async sendText(
    params: { peerId: string; text: string; contextToken: string; clientId: string; runId?: string },
    signal?: AbortSignal,
  ): Promise<void> {
    if (
      !params.peerId.trim() ||
      !params.contextToken.trim() ||
      !params.clientId.trim() ||
      params.text.length === 0 ||
      Array.from(params.text).length > MAX_SINGLE_TEXT_CODEPOINTS
    ) {
      throw new WeixinIlinkError('WEIXIN_PROTOCOL_ERROR', 'WeChat text message payload is invalid.', false);
    }
    const response = await this.request(
      'ilink/bot/sendmessage',
      {
        method: 'POST',
        authenticated: true,
        body: {
          msg: {
            from_user_id: '',
            to_user_id: params.peerId,
            client_id: params.clientId,
            message_type: MessageType.BOT,
            message_state: MessageState.FINISH,
            item_list: [{ type: MessageItemType.TEXT, text_item: { text: params.text } }],
            context_token: params.contextToken,
            ...(params.runId ? { run_id: params.runId } : {}),
          },
          base_info: this.baseInfo(),
        },
      },
      signal,
      this.apiTimeoutMs,
    );
    this.assertSendResponse(response, 'outbound message');
  }

  async getUploadUrl(
    params: {
      peerId: string;
      fileKey: string;
      mediaType: number;
      rawSize: number;
      rawMd5: string;
      encryptedSize: number;
      aesKeyHex: string;
    },
    signal?: AbortSignal,
  ): Promise<{ uploadParam?: string; uploadFullUrl?: string }> {
    const response = await this.request(
      'ilink/bot/getuploadurl',
      {
        method: 'POST',
        authenticated: true,
        body: {
          filekey: params.fileKey,
          media_type: params.mediaType,
          to_user_id: params.peerId,
          rawsize: params.rawSize,
          rawfilemd5: params.rawMd5,
          filesize: params.encryptedSize,
          no_need_thumb: true,
          aeskey: params.aesKeyHex,
          base_info: this.baseInfo(),
        },
      },
      signal,
      this.apiTimeoutMs,
    );
    const ret = typeof response.ret === 'number' ? response.ret : undefined;
    const errcode = typeof response.errcode === 'number' ? response.errcode : undefined;
    const isExpired = (code: number | undefined) => code === -14 || code === 401 || code === 403;
    if (isExpired(errcode) || isExpired(ret)) {
      const code = isExpired(errcode) ? errcode : ret;
      throw new WeixinIlinkError('WEIXIN_SESSION_EXPIRED', `WeChat session expired (${code}).`, false, { ret: code });
    }
    const nonZero = errcode !== undefined && errcode !== 0 ? errcode : ret !== undefined && ret !== 0 ? ret : 0;
    if (nonZero !== 0) {
      throw new WeixinIlinkError('WEIXIN_PROTOCOL_ERROR', `iLink getuploadurl failed (${nonZero}).`, true, {
        ret: nonZero,
      });
    }
    return {
      uploadParam: typeof response.upload_param === 'string' ? response.upload_param : undefined,
      uploadFullUrl: typeof response.upload_full_url === 'string' ? response.upload_full_url : undefined,
    };
  }

  async sendMedia(
    params: {
      peerId: string;
      contextToken: string;
      clientId: string;
      kind: 'image' | 'file';
      encryptedQuery: string;
      aesKeyBase64: string;
      fileName: string;
      rawSize: number;
      encryptedSize: number;
      runId?: string;
    },
    signal?: AbortSignal,
  ): Promise<void> {
    if (
      !params.peerId.trim() ||
      !params.contextToken.trim() ||
      !params.clientId.trim() ||
      !params.encryptedQuery.trim() ||
      !params.aesKeyBase64.trim()
    ) {
      throw new WeixinIlinkError('WEIXIN_PROTOCOL_ERROR', 'WeChat media message payload is incomplete.', false);
    }
    const media = {
      encrypt_query_param: params.encryptedQuery,
      aes_key: params.aesKeyBase64,
      encrypt_type: 1,
    };
    const item: IlinkMessageItem =
      params.kind === 'image'
        ? {
            type: MessageItemType.IMAGE,
            image_item: {
              media,
              mid_size: params.encryptedSize,
            },
          }
        : {
            type: MessageItemType.FILE,
            file_item: {
              media,
              file_name: params.fileName,
              len: String(params.rawSize),
            },
          };
    const response = await this.request(
      'ilink/bot/sendmessage',
      {
        method: 'POST',
        authenticated: true,
        body: {
          msg: {
            from_user_id: '',
            to_user_id: params.peerId,
            client_id: params.clientId,
            message_type: MessageType.BOT,
            message_state: MessageState.FINISH,
            item_list: [item],
            context_token: params.contextToken,
            ...(params.runId ? { run_id: params.runId } : {}),
          },
          base_info: this.baseInfo(),
        },
      },
      signal,
      this.apiTimeoutMs,
    );
    this.assertSendResponse(response, 'outbound media message');
  }

  async getTypingTicket(peerId: string, contextToken: string, signal?: AbortSignal): Promise<string> {
    if (!peerId.trim() || !contextToken.trim()) {
      throw new WeixinIlinkError('WEIXIN_PROTOCOL_ERROR', 'Missing peer or context token for typing.', false);
    }
    const response = await this.request(
      'ilink/bot/getconfig',
      {
        method: 'POST',
        authenticated: true,
        body: {
          ilink_user_id: peerId,
          context_token: contextToken,
          base_info: this.baseInfo(),
        },
      },
      signal,
      this.apiTimeoutMs,
    );
    if (typeof response.ret === 'number' && response.ret !== 0) {
      throw new WeixinIlinkError('WEIXIN_PROTOCOL_ERROR', `iLink getconfig failed (${response.ret}).`, true, {
        ret: response.ret,
      });
    }
    const ticket = typeof response.typing_ticket === 'string' ? response.typing_ticket.trim() : '';
    if (!ticket) {
      throw new WeixinIlinkError('WEIXIN_BAD_RESPONSE', 'iLink omitted typing_ticket.', true);
    }
    return ticket;
  }

  async sendTyping(peerId: string, ticket: string, active: boolean, signal?: AbortSignal): Promise<void> {
    if (!peerId.trim() || !ticket.trim()) return;
    const response = await this.request(
      'ilink/bot/sendtyping',
      {
        method: 'POST',
        authenticated: true,
        body: {
          ilink_user_id: peerId,
          typing_ticket: ticket,
          status: active ? TypingStatus.TYPING : TypingStatus.CANCEL,
          base_info: this.baseInfo(),
        },
      },
      signal,
      8_000,
    );
    if (typeof response.ret === 'number' && response.ret !== 0) {
      throw new WeixinIlinkError('WEIXIN_PROTOCOL_ERROR', `iLink sendtyping failed (${response.ret}).`, true, {
        ret: response.ret,
      });
    }
  }

  extractMessages(response: Record<string, unknown>): IlinkMessage[] {
    if (response.msgs === undefined) return [];
    if (!Array.isArray(response.msgs)) {
      throw new WeixinIlinkError('WEIXIN_BAD_RESPONSE', 'iLink returned a non-array msgs field.', true);
    }
    if (response.msgs.length > this.maxPollMessages) {
      throw new WeixinIlinkError('WEIXIN_BAD_RESPONSE', 'iLink returned too many messages in one poll.', true);
    }
    const valid: IlinkMessage[] = [];
    for (const raw of response.msgs) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const msg = raw as IlinkMessage;
      if (msg.item_list !== undefined) {
        if (!Array.isArray(msg.item_list) || msg.item_list.length > this.maxItemsPerMessage) {
          throw new WeixinIlinkError('WEIXIN_BAD_RESPONSE', 'iLink returned an invalid item_list.', true);
        }
      }
      valid.push(msg);
    }
    return valid;
  }
}

export function isValidUpdatesPayload(response: Record<string, unknown>): boolean {
  return (
    Array.isArray(response.msgs) ||
    typeof response.get_updates_buf === 'string' ||
    typeof response.sync_buf === 'string' ||
    typeof response.ret === 'number' ||
    typeof response.errcode === 'number'
  );
}
