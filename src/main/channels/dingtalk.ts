import { createHmac } from 'node:crypto';
import { extname } from 'node:path';
import type { DWClientDownStream } from 'dingtalk-stream';

const DINGTALK_TOPIC_ROBOT = '/v1.0/im/bot/messages/get';
let dingTalkSdkPromise: Promise<typeof import('dingtalk-stream')> | undefined;
function loadDingTalkSdk(): Promise<typeof import('dingtalk-stream')> {
  return (dingTalkSdkPromise ??= import('dingtalk-stream').catch((err) => {
    dingTalkSdkPromise = undefined;
    throw err;
  }));
}
import { MAX_ATTACHMENTS_PER_MESSAGE } from '../../shared/attachments';
import { HostError } from '../../shared/host';
import { readJsonBodySafe } from './http-retry';
import { normalizeImApprovalCardSpec } from './im-approval-guard';
import { chunkChannelText } from './text-chunker';
import type {
  ApprovalCardSpec,
  ChannelBotIdentity,
  ChannelDriver,
  ChannelDriverCallbacks,
  DownloadedInboundMediaResult,
  FeishuDomainKind,
  InboundChannelMediaRef,
  OutboundChannelMedia,
} from './types';

export const DINGTALK_MEDIA_MAX_BYTES = 20 * 1024 * 1024;
export const DINGTALK_MEDIA_DOWNLOAD_TIMEOUT_MS = 30_000;
const DINGTALK_TEXT_MAX_CHARS = 3800;
const DINGTALK_WEBHOOK_SAFETY_MARGIN_MS = 30_000;
const DINGTALK_TOKEN_SAFETY_MARGIN_MS = 120_000;

type FetchFn = typeof fetch;

export interface DingTalkStreamClientLike {
  registerCallbackListener(eventId: string, callback: (v: DWClientDownStream) => void): unknown;
  connect(): Promise<void>;
  disconnect(): void;
  socketCallBackResponse(messageId: string, result: unknown): void;
}

export interface DingTalkDriverOptions {
  fetchImpl?: FetchFn;
  apiBase?: string;
  oapiBase?: string;
  dwClientFactory?: (opts: { clientId: string; clientSecret: string }) => DingTalkStreamClientLike;
  mediaDownloadTimeoutMs?: number;
}

interface DingTalkRobotInbound {
  msgId?: string;
  conversationId?: string;
  conversationType?: string; // "1" = DM, "2" = group
  senderStaffId?: string;
  senderId?: string;
  senderNick?: string;
  chatbotUserId?: string;
  robotCode?: string;
  sessionWebhook?: string;
  sessionWebhookExpiredTime?: number;
  msgtype?: string;
  text?: { content?: string };
  content?: {
    downloadCode?: string;
    fileName?: string;
    recognition?: string;
    richText?: Array<{ text?: string; downloadCode?: string; type?: string }>;
  };
}

interface CachedSessionWebhook {
  url: string;
  expiredAt: number;
  chatType: 'dm' | 'group';
  conversationId?: string;
}

/**
 * Computes the official DingTalk Robot HMAC-SHA256 + Base64 URL-encoded signature.
 */
export function computeDingTalkSign(timestampMs: number, secret: string): string {
  const stringToSign = `${timestampMs}\n${secret}`;
  const digest = createHmac('sha256', secret).update(stringToSign, 'utf8').digest('base64');
  return encodeURIComponent(digest);
}

/**
 * Strictly validates that a DingTalk `sessionWebhook` URL points to official
 * DingTalk HTTPS hosts (`api.dingtalk.com` or `oapi.dingtalk.com`).
 */
export function isAllowedDingTalkWebhookUrl(
  rawUrl: string | undefined,
  allowedOrigins: readonly string[] = [],
): boolean {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.username || parsed.password) return false;
    if (allowedOrigins.includes(parsed.origin)) return true;
    if (parsed.protocol !== 'https:') return false;
    if (parsed.port && parsed.port !== '443') return false;
    const host = parsed.hostname.toLowerCase();
    return host === 'api.dingtalk.com' || host === 'oapi.dingtalk.com';
  } catch {
    return false;
  }
}

function isAllowedDingTalkMediaUrl(rawUrl: string, allowedOrigins: readonly string[]): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) return false;
    if (allowedOrigins.includes(parsed.origin)) return true;
    if (parsed.protocol !== 'https:') return false;
    if (parsed.port && parsed.port !== '443') return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'api.dingtalk.com' ||
      host === 'oapi.dingtalk.com' ||
      host.endsWith('.dingtalk.com') ||
      host.endsWith('.dingtalkapps.com') ||
      host.endsWith('.aliyuncs.com')
    );
  } catch {
    return false;
  }
}

function sanitizeDingTalkFileName(raw: string | undefined, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw
    .replace(/[\u0000-\u001f\u007f]/gu, '')
    .split(/[/\\]+/)
    .pop()
    ?.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..') return fallback;
  return trimmed.slice(0, 180);
}

function inferDingTalkMimeType(headerMime: string | null, fileName: string, isImage: boolean): string {
  if (typeof headerMime === 'string' && headerMime.trim()) {
    const clean = headerMime.split(';')[0]?.trim().toLowerCase();
    if (clean && /^[\w.+-]+\/[\w.+-]+$/u.test(clean) && clean !== 'application/octet-stream') return clean;
  }
  const ext = extname(fileName).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.pdf') return 'application/pdf';
  return isImage ? 'image/png' : 'application/octet-stream';
}

async function readBoundedDingTalkResponse(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<{ ok: true; bytes: Buffer } | { ok: false; errorCode: string }> {
  if (signal.aborted) return { ok: false, errorCode: 'DINGTALK_MEDIA_TIMEOUT' };
  const rawLength = response.headers.get('content-length');
  const contentLength = rawLength !== null ? Number(rawLength) : NaN;
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel().catch(() => {
      // Best-effort cancel of oversized stream.
    });
    return { ok: false, errorCode: 'DINGTALK_MEDIA_TOO_LARGE' };
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) return { ok: false, errorCode: 'DINGTALK_MEDIA_TOO_LARGE' };
    if (buf.byteLength === 0) return { ok: false, errorCode: 'DINGTALK_MEDIA_DOWNLOAD_FAILED' };
    return { ok: true, bytes: buf };
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      if (signal.aborted) {
        await reader.cancel().catch(() => {
          // Best-effort cancel on timeout.
        });
        return { ok: false, errorCode: 'DINGTALK_MEDIA_TIMEOUT' };
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {
          // Best-effort cancel on byte cap exceeded.
        });
        return { ok: false, errorCode: 'DINGTALK_MEDIA_TOO_LARGE' };
      }
      chunks.push(Buffer.from(value));
    }
  } catch {
    if (signal.aborted) return { ok: false, errorCode: 'DINGTALK_MEDIA_TIMEOUT' };
    return { ok: false, errorCode: 'DINGTALK_MEDIA_DOWNLOAD_FAILED' };
  }
  if (total === 0) return { ok: false, errorCode: 'DINGTALK_MEDIA_DOWNLOAD_FAILED' };
  return { ok: true, bytes: Buffer.concat(chunks, total) };
}

/**
 * Dual-mode DingTalk channel driver:
 * - **Stream Mode** (`clientId` + `clientSecret`): full-duplex behind NAT via
 *   official `dingtalk-stream` (`DWClient` + `TOPIC_ROBOT`), with validated
 *   `sessionWebhook` fast path, OpenAPI OAuth2 fallback, bidirectional media,
 *   and numeric approval interactions.
 * - **Legacy Webhook Mode** (`webhookUrl` + optional `secret`): 100% backward
 *   compatible outbound robot webhook with HMAC-SHA256 signing.
 */
export class DingTalkChannelDriver implements ChannelDriver {
  readonly supportsInteractiveCards = false;
  readonly supportsStreamingEdit = false;
  readonly supportsStopButton = false;
  readonly supportsReactions = false;
  readonly maxOutboundMediaBytes = DINGTALK_MEDIA_MAX_BYTES;

  private mode: 'stream' | 'webhook' = 'webhook';
  private webhookUrl = '';
  private secret = '';
  private clientId = '';
  private clientSecret = '';
  private robotCode = '';
  private accessToken = '';
  private accessTokenExpiresAt = 0;
  private dwClient?: DingTalkStreamClientLike;
  private callbacks?: ChannelDriverCallbacks;
  private readonly sessionWebhooks = new Map<string, CachedSessionWebhook>();
  private readonly pendingInboundMeta = new Map<
    string,
    { chatId: string; robotCode?: string; webhook?: CachedSessionWebhook }
  >();
  private readonly fetchImpl: FetchFn;
  private readonly apiBase: string;
  private readonly oapiBase: string;
  private readonly dwClientFactory?: DingTalkDriverOptions['dwClientFactory'];
  private readonly mediaDownloadTimeoutMs: number;

  constructor(
    private readonly channelId: string,
    options: DingTalkDriverOptions = {},
  ) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.apiBase = (options.apiBase ?? 'https://api.dingtalk.com').replace(/\/+$/, '');
    this.oapiBase = (options.oapiBase ?? 'https://oapi.dingtalk.com').replace(/\/+$/, '');
    this.dwClientFactory = options.dwClientFactory;
    this.mediaDownloadTimeoutMs = options.mediaDownloadTimeoutMs ?? DINGTALK_MEDIA_DOWNLOAD_TIMEOUT_MS;
  }

  get supportsMedia(): boolean {
    return this.mode === 'stream';
  }

  private allowedOrigins(): string[] {
    const origins: string[] = [];
    for (const base of [this.apiBase, this.oapiBase]) {
      try {
        origins.push(new URL(base).origin);
      } catch {
        // Ignore invalid override base.
      }
    }
    return origins;
  }

  private attachStreamListener(client: DingTalkStreamClientLike, topicRobot = DINGTALK_TOPIC_ROBOT): void {
    client.registerCallbackListener(topicRobot, (res: DWClientDownStream) => {
      if (this.dwClient !== client) return;
      // Immediately acknowledge callback to prevent DingTalk 60s retries.
      try {
        client.socketCallBackResponse(res.headers.messageId, { success: true });
      } catch {
        // Best-effort callback ACK.
      }
      void this.handleStreamRobotMessage(res).catch(() => {
        // Best-effort inbound DingTalk robot message dispatch.
      });
    });
  }

  private lifecycleGeneration = 0;
  private dingTalkSdk?: typeof import('dingtalk-stream');

  async start(
    credentials: Record<string, string>,
    _config: { feishuDomain?: FeishuDomainKind },
    callbacks: ChannelDriverCallbacks,
  ): Promise<{ botIdentity?: ChannelBotIdentity }> {
    const clientId = (credentials.clientId ?? '').trim();
    const clientSecret = (credentials.clientSecret ?? '').trim();
    const rawUrl = (credentials.webhookUrl ?? '').trim();
    await this.stop();
    const generation = ++this.lifecycleGeneration;
    this.callbacks = callbacks;

    if (clientId && clientSecret) {
      this.mode = 'stream';
      this.clientId = clientId;
      this.clientSecret = clientSecret;
      this.robotCode = clientId;
      callbacks.onStatus('connecting');

      // Validate credentials via OAuth2 before connecting because DWClient.connect() can swallow auth errors.
      try {
        await this.getAccessToken();
      } catch (err) {
        if (this.lifecycleGeneration !== generation) return {};
        const code = err instanceof HostError ? err.code : 'CHANNEL_AUTH_FAILED';
        callbacks.onStatus('error', code);
        throw err instanceof HostError ? err : new HostError(code);
      }
      if (this.lifecycleGeneration !== generation) return {};

      const sdk = this.dwClientFactory ? undefined : await loadDingTalkSdk();
      if (this.lifecycleGeneration !== generation) return {};
      if (sdk) this.dingTalkSdk = sdk;

      const client: DingTalkStreamClientLike = this.dwClientFactory
        ? this.dwClientFactory({ clientId, clientSecret })
        : new sdk!.DWClient({ clientId, clientSecret, keepAlive: true, debug: false });
      this.dwClient = client;
      this.attachStreamListener(client, sdk?.TOPIC_ROBOT ?? DINGTALK_TOPIC_ROBOT);

      await client.connect();
      if (this.lifecycleGeneration !== generation || this.dwClient !== client) {
        try {
          client.disconnect();
        } catch {
          // Ignore disconnect errors on superseded DingTalk client.
        }
        return {};
      }
      callbacks.onStatus('connected');
      return {
        botIdentity: {
          id: clientId,
          name: 'DingTalk Stream Bot',
        },
      };
    }

    if (!rawUrl || !rawUrl.startsWith('https://')) {
      callbacks.onStatus('error', 'CHANNEL_CREDENTIAL_REQUIRED');
      throw new Error('DingTalk clientId/clientSecret or HTTPS webhookUrl is required');
    }
    this.mode = 'webhook';
    this.webhookUrl = rawUrl;
    this.secret = (credentials.secret ?? '').trim();
    callbacks.onStatus('connected');
    return { botIdentity: { id: 'dingtalk-robot', name: 'DingTalk Robot' } };
  }

  triggerReconnect(): void {
    if (this.mode !== 'stream' || !this.clientId || !this.clientSecret || !this.callbacks) return;
    const generation = this.lifecycleGeneration;
    const prev = this.dwClient;
    if (prev) {
      try {
        prev.disconnect();
      } catch {
        // Ignore disconnect errors on stale DingTalk Stream client.
      }
    }
    this.callbacks.onStatus('connecting');
    const connectWithSdk = (sdk?: typeof import('dingtalk-stream')) => {
      if (this.lifecycleGeneration !== generation || !this.clientId || !this.clientSecret || !this.callbacks) return;
      const client: DingTalkStreamClientLike = this.dwClientFactory
        ? this.dwClientFactory({ clientId: this.clientId, clientSecret: this.clientSecret })
        : new sdk!.DWClient({
            clientId: this.clientId,
            clientSecret: this.clientSecret,
            keepAlive: true,
            debug: false,
          });
      this.dwClient = client;
      this.attachStreamListener(client, sdk?.TOPIC_ROBOT ?? DINGTALK_TOPIC_ROBOT);
      void client
        .connect()
        .then(() => {
          if (this.dwClient !== client || this.lifecycleGeneration !== generation) {
            try {
              client.disconnect();
            } catch {
              // Ignore disconnect on superseded reconnect client.
            }
            return;
          }
          this.callbacks?.onStatus('connected');
        })
        .catch(() => {
          if (this.dwClient !== client || this.lifecycleGeneration !== generation) return;
          this.callbacks?.onStatus('error', 'CHANNEL_NETWORK_ERROR');
        });
    };
    if (this.dwClientFactory || this.dingTalkSdk) {
      connectWithSdk(this.dingTalkSdk);
    } else {
      void loadDingTalkSdk()
        .then((sdk) => {
          this.dingTalkSdk = sdk;
          connectWithSdk(sdk);
        })
        .catch(() => {
          if (this.lifecycleGeneration !== generation) return;
          this.callbacks?.onStatus('error', 'CHANNEL_NETWORK_ERROR');
        });
    }
  }

  /**
   * Commits inbound `robotCode` and `sessionWebhook` metadata ONLY after the
   * orchestrator verifies sender authorization.
   */
  onAuthorizedInbound(chatId: string, _contextToken?: string, messageId?: string): void {
    if (!messageId) return;
    const pending = this.pendingInboundMeta.get(messageId);
    if (!pending) return;
    this.pendingInboundMeta.delete(messageId);
    if (pending.robotCode) {
      this.robotCode = pending.robotCode;
    }
    if (pending.webhook) {
      const targetChatId = chatId || pending.chatId;
      this.sessionWebhooks.delete(targetChatId);
      if (this.sessionWebhooks.size >= 500) {
        const oldest = this.sessionWebhooks.keys().next().value;
        if (oldest) this.sessionWebhooks.delete(oldest);
      }
      this.sessionWebhooks.set(targetChatId, pending.webhook);
    }
  }

  private async handleStreamRobotMessage(res: DWClientDownStream): Promise<void> {
    let data: DingTalkRobotInbound;
    try {
      data = JSON.parse(res.data) as DingTalkRobotInbound;
    } catch {
      return;
    }
    const msgId = data.msgId || res.headers.messageId;
    const senderId = data.senderStaffId || data.senderId || '';
    if (!msgId || !senderId) return;

    const isGroup = data.conversationType === '2';
    const chatId = isGroup ? (data.conversationId ?? '') : senderId;
    if (!chatId) return;

    const stagedWebhook: CachedSessionWebhook | undefined =
      data.sessionWebhook &&
      isAllowedDingTalkWebhookUrl(data.sessionWebhook, this.allowedOrigins()) &&
      typeof data.sessionWebhookExpiredTime === 'number'
        ? {
            url: data.sessionWebhook.trim(),
            expiredAt: data.sessionWebhookExpiredTime,
            chatType: isGroup ? 'group' : 'dm',
            conversationId: data.conversationId,
          }
        : undefined;

    let text = '';
    const mediaRefs: InboundChannelMediaRef[] = [];
    const unsupportedMediaKinds: Array<'image' | 'file' | 'video' | 'voice'> = [];
    const msgType = (data.msgtype ?? 'text').toLowerCase();

    if (msgType === 'text') {
      text = (data.text?.content ?? '').trim();
    } else if (msgType === 'richtext' && Array.isArray(data.content?.richText)) {
      const parts: string[] = [];
      for (const item of data.content.richText) {
        if (typeof item.text === 'string' && item.text.trim()) {
          parts.push(item.text.trim());
        } else if (
          typeof item.downloadCode === 'string' &&
          item.downloadCode.trim() &&
          mediaRefs.length < MAX_ATTACHMENTS_PER_MESSAGE
        ) {
          mediaRefs.push({
            kind: 'image',
            fileKey: item.downloadCode.trim(),
            fileName: `image-${mediaRefs.length + 1}.png`,
          });
        }
      }
      text = parts.join(' ').trim();
    } else if (
      msgType === 'picture' &&
      typeof data.content?.downloadCode === 'string' &&
      data.content.downloadCode.trim()
    ) {
      mediaRefs.push({
        kind: 'image',
        fileKey: data.content.downloadCode.trim(),
        fileName: `picture-${msgId}.png`,
      });
    } else if (
      msgType === 'file' &&
      typeof data.content?.downloadCode === 'string' &&
      data.content.downloadCode.trim()
    ) {
      mediaRefs.push({
        kind: 'file',
        fileKey: data.content.downloadCode.trim(),
        fileName: sanitizeDingTalkFileName(data.content.fileName, `file-${msgId}`),
      });
    } else if (msgType === 'audio') {
      const recognition = (data.content?.recognition ?? '').trim();
      if (recognition) {
        text = recognition;
      } else {
        unsupportedMediaKinds.push('voice');
      }
    } else if (msgType === 'video') {
      unsupportedMediaKinds.push('video');
    }

    if (!text && mediaRefs.length === 0 && unsupportedMediaKinds.length === 0) return;

    if (this.pendingInboundMeta.size >= 128) {
      const oldest = this.pendingInboundMeta.keys().next().value;
      if (oldest) this.pendingInboundMeta.delete(oldest);
    }
    this.pendingInboundMeta.set(msgId, {
      chatId,
      robotCode: data.robotCode,
      webhook: stagedWebhook,
    });
    try {
      await this.callbacks?.onMessage({
        channelId: this.channelId,
        platform: 'dingtalk',
        messageId: msgId,
        chatId,
        chatType: isGroup ? 'group' : 'dm',
        senderId,
        senderName: data.senderNick,
        text,
        mentionedBot: true,
        ...(mediaRefs.length > 0 ? { mediaRefs } : {}),
        ...(unsupportedMediaKinds.length > 0 ? { unsupportedMediaKinds } : {}),
      });
    } finally {
      this.pendingInboundMeta.delete(msgId);
    }
  }

  private async getAccessToken(): Promise<string> {
    if (this.accessToken && Date.now() < this.accessTokenExpiresAt - DINGTALK_TOKEN_SAFETY_MARGIN_MS) {
      return this.accessToken;
    }
    const res = await this.fetchImpl(`${this.apiBase}/v1.0/oauth2/accessToken`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        appKey: this.clientId,
        appSecret: this.clientSecret,
      }),
    });
    const data = await readJsonBodySafe<{ accessToken?: string; expireIn?: number; message?: string }>(res);
    if (!res.ok || !data?.accessToken) {
      const code = res.status === 401 || res.status === 403 ? 'CHANNEL_INVALID_TOKEN' : 'CHANNEL_AUTH_FAILED';
      throw new HostError(code, { detail: data?.message ?? `http_${res.status}` });
    }
    this.accessToken = data.accessToken;
    this.accessTokenExpiresAt = Date.now() + Number(data.expireIn ?? 7200) * 1000;
    return this.accessToken;
  }

  private signedUrl(): string {
    if (!this.secret) return this.webhookUrl;
    const ts = Date.now();
    const sign = computeDingTalkSign(ts, this.secret);
    const sep = this.webhookUrl.includes('?') ? '&' : '?';
    return `${this.webhookUrl}${sep}timestamp=${ts}&sign=${sign}`;
  }

  private async sendViaOpenApi(chatId: string, msgKey: string, msgParam: Record<string, unknown>): Promise<void> {
    const token = await this.getAccessToken();
    const cached = this.sessionWebhooks.get(chatId);
    const isGroup = cached?.chatType === 'group' || chatId.startsWith('cid');
    const url = isGroup
      ? `${this.apiBase}/v1.0/robot/groupMessages/send`
      : `${this.apiBase}/v1.0/robot/oToMessages/batchSend`;
    const body = isGroup
      ? {
          robotCode: this.robotCode || this.clientId,
          openConversationId: cached?.conversationId ?? chatId,
          msgKey,
          msgParam: JSON.stringify(msgParam),
        }
      : {
          robotCode: this.robotCode || this.clientId,
          userIds: [chatId],
          msgKey,
          msgParam: JSON.stringify(msgParam),
        };
    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-acs-dingtalk-access-token': token,
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(`DingTalk OpenAPI send failed (${res.status})`);
    }
  }

  async stop(): Promise<void> {
    this.lifecycleGeneration += 1;
    if (this.dwClient) {
      try {
        this.dwClient.disconnect();
      } catch {
        // Ignore disconnect errors on stop.
      }
      this.dwClient = undefined;
    }
    this.webhookUrl = '';
    this.secret = '';
    this.clientId = '';
    this.clientSecret = '';
    this.robotCode = '';
    this.accessToken = '';
    this.accessTokenExpiresAt = 0;
    this.sessionWebhooks.clear();
    this.pendingInboundMeta.clear();
  }

  async sendText(chatId: string, text: string): Promise<{ messageId?: string }> {
    if (this.mode === 'webhook') {
      const res = await this.fetchImpl(this.signedUrl(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ msgtype: 'markdown', markdown: { title: 'TideHand', text } }),
      });
      const data = await readJsonBodySafe<{ errcode?: number; errmsg?: string }>(res);
      if (!res.ok || (data?.errcode !== undefined && data.errcode !== 0)) {
        throw new Error(data?.errmsg ?? `DingTalk send failed (${res.status})`);
      }
      return {};
    }

    const parts = chunkChannelText(text, { maxChars: DINGTALK_TEXT_MAX_CHARS });
    const chunks = parts.length > 0 ? parts : [text];
    const cached = this.sessionWebhooks.get(chatId);
    const hasValidSessionWebhook =
      cached &&
      cached.expiredAt - DINGTALK_WEBHOOK_SAFETY_MARGIN_MS > Date.now() &&
      isAllowedDingTalkWebhookUrl(cached.url, this.allowedOrigins());

    for (const chunk of chunks) {
      if (hasValidSessionWebhook && cached) {
        try {
          const res = await this.fetchImpl(cached.url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ msgtype: 'markdown', markdown: { title: 'TideHand', text: chunk } }),
            redirect: 'error',
          });
          const data = await readJsonBodySafe<{ errcode?: number; errmsg?: string }>(res);
          if (res.ok && data !== null && (data.errcode === undefined || data.errcode === 0)) {
            continue;
          }
        } catch {
          // Fall through to OpenAPI OAuth2 on network or non-JSON gateway error.
        }
        // Fall through to OpenAPI OAuth2 if sessionWebhook expired or failed.
      }
      await this.sendViaOpenApi(chatId, 'sampleMarkdown', { title: 'TideHand', text: chunk });
    }
    return {};
  }

  async sendMedia(chatId: string, media: OutboundChannelMedia): Promise<{ messageId?: string }> {
    if (this.mode !== 'stream') {
      throw new HostError('CHANNEL_MEDIA_UNSUPPORTED');
    }
    if (!media?.bytes || media.bytes.byteLength === 0) {
      throw new HostError('INVALID_FIELD', { field: 'media' });
    }
    if (media.bytes.byteLength > DINGTALK_MEDIA_MAX_BYTES) {
      throw new HostError('CHANNEL_MEDIA_TOO_LARGE');
    }
    const token = await this.getAccessToken();
    const fileName = sanitizeDingTalkFileName(media.fileName, media.kind === 'image' ? 'image.png' : 'attachment');
    const isImage = media.kind === 'image' || Boolean(media.mimeType?.startsWith('image/'));
    const uploadType = isImage ? 'image' : 'file';
    const form = new FormData();
    form.set(
      'media',
      new Blob([new Uint8Array(media.bytes)], {
        type: media.mimeType || (isImage ? 'image/png' : 'application/octet-stream'),
      }),
      fileName,
    );
    const uploadRes = await this.fetchImpl(
      `${this.oapiBase}/media/upload?access_token=${encodeURIComponent(token)}&type=${uploadType}`,
      {
        method: 'POST',
        body: form,
      },
    );
    const uploadData = await readJsonBodySafe<{ errcode?: number; errmsg?: string; media_id?: string }>(uploadRes);
    if (!uploadRes.ok || !uploadData || (uploadData.errcode && uploadData.errcode !== 0) || !uploadData.media_id) {
      throw new Error(uploadData?.errmsg ?? `DingTalk media upload failed (${uploadRes.status})`);
    }

    if (isImage) {
      await this.sendViaOpenApi(chatId, 'sampleImageMsg', { photoURL: uploadData.media_id });
    } else {
      const fileType = extname(fileName).replace(/^\./, '').toLowerCase() || 'file';
      await this.sendViaOpenApi(chatId, 'sampleFile', {
        mediaId: uploadData.media_id,
        fileName,
        fileType,
      });
    }
    return { messageId: uploadData.media_id };
  }

  async downloadInboundMedia(refs: InboundChannelMediaRef[]): Promise<DownloadedInboundMediaResult[]> {
    const capped = refs.slice(0, MAX_ATTACHMENTS_PER_MESSAGE);
    if (this.mode !== 'stream') {
      return capped.map((ref) => ({ ok: false, errorCode: 'CHANNEL_MEDIA_UNSUPPORTED', fileName: ref.fileName }));
    }
    const results: DownloadedInboundMediaResult[] = [];
    for (const ref of capped) {
      const fileName = sanitizeDingTalkFileName(ref.fileName, ref.kind === 'image' ? 'image.png' : 'file');
      const downloadCode = typeof ref.fileKey === 'string' ? ref.fileKey.trim() : '';
      if (!downloadCode) {
        results.push({ ok: false, errorCode: 'DINGTALK_MEDIA_INVALID_KEY', fileName });
        continue;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.mediaDownloadTimeoutMs);
      timer.unref?.();
      try {
        const token = await this.getAccessToken();
        const metaRes = await this.fetchImpl(`${this.apiBase}/v1.0/robot/messageFiles/download`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-acs-dingtalk-access-token': token,
          },
          body: JSON.stringify({
            downloadCode,
            robotCode: this.robotCode || this.clientId,
          }),
          signal: controller.signal,
        });
        const metaData = await readJsonBodySafe<{ downloadUrl?: string }>(metaRes);
        if (
          !metaRes.ok ||
          !metaData?.downloadUrl ||
          !isAllowedDingTalkMediaUrl(metaData.downloadUrl, this.allowedOrigins())
        ) {
          results.push({ ok: false, errorCode: 'DINGTALK_MEDIA_INVALID_URL', fileName });
          continue;
        }
        const fileRes = await this.fetchImpl(metaData.downloadUrl, {
          method: 'GET',
          redirect: 'error',
          signal: controller.signal,
        });
        if (!fileRes.ok) {
          await fileRes.body?.cancel().catch(() => {
            // Best-effort cancel of failed download response.
          });
          results.push({ ok: false, errorCode: 'DINGTALK_MEDIA_DOWNLOAD_FAILED', fileName });
          continue;
        }
        const payload = await readBoundedDingTalkResponse(fileRes, DINGTALK_MEDIA_MAX_BYTES, controller.signal);
        if (!payload.ok) {
          results.push({ ok: false, errorCode: payload.errorCode, fileName });
          continue;
        }
        const mimeType = inferDingTalkMimeType(fileRes.headers.get('content-type'), fileName, ref.kind === 'image');
        results.push({
          ok: true,
          bytes: payload.bytes,
          fileName,
          mimeType,
          isImage: ref.kind === 'image' || mimeType.startsWith('image/'),
        });
      } catch {
        results.push({
          ok: false,
          errorCode: controller.signal.aborted ? 'DINGTALK_MEDIA_TIMEOUT' : 'DINGTALK_MEDIA_DOWNLOAD_FAILED',
          fileName,
        });
      } finally {
        clearTimeout(timer);
      }
    }
    return results;
  }

  async sendApprovalCard(chatId: string, spec: ApprovalCardSpec): Promise<{ messageId?: string }> {
    const safe = normalizeImApprovalCardSpec('dingtalk', spec);
    if (this.mode === 'stream') {
      const options = safe.allowDisabled
        ? ['2 - Decline']
        : ['1 - Allow once', '2 - Decline', ...(safe.sessionApprovalEligible ? ['3 - Allow for session'] : [])];
      const text = [
        `### [Approval Required] ${safe.title}`,
        `- BOT: ${safe.executorName}`,
        ...(safe.sourceLabel ? [`- Source: ${safe.sourceLabel}`] : []),
        `- Detail: ${safe.summary}`,
        '',
        `Reply with a number:\n${options.join('\n')}`,
      ].join('\n');
      return this.sendText(chatId, text);
    }
    const text = `### ${safe.title}\n\n- Executor: ${safe.executorName}\n- Detail: ${safe.summary}\n\nPlease approve or deny in TideHand desktop/mobile.`;
    return this.sendText(chatId, text);
  }
}
