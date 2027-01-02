import { createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { extname } from 'node:path';
import type {
  BaseMessage,
  EventMessage,
  SendMsgBody,
  TemplateCard,
  TemplateCardEventData,
  WeComMediaType,
  WsFrame,
  WsFrameHeaders,
} from '@wecom/aibot-node-sdk';

let weComSdkPromise: Promise<typeof import('@wecom/aibot-node-sdk')> | undefined;
function loadWeComSdk(): Promise<typeof import('@wecom/aibot-node-sdk')> {
  return (weComSdkPromise ??= import('@wecom/aibot-node-sdk').catch((err) => {
    weComSdkPromise = undefined;
    throw err;
  }));
}
import { MAX_ATTACHMENTS_PER_MESSAGE } from '../../shared/attachments';
import { HostError } from '../../shared/host';
import { readJsonBodySafe } from './http-retry';
import { IM_APPROVAL_TRUNCATION_NOTICE, normalizeImApprovalCardSpec } from './im-approval-guard';
import { chunkChannelText } from './text-chunker';
import type {
  ApprovalCardSpec,
  ChannelBotIdentity,
  ChannelDriver,
  ChannelDriverCallbacks,
  DownloadedInboundMediaResult,
  FeishuDomainKind,
  InboundChannelMediaRef,
  InboundChannelQuote,
  OutboundChannelMedia,
  ProgressPostHandle,
} from './types';

export const WECOM_MEDIA_MAX_BYTES = 20 * 1024 * 1024;
export const WECOM_MEDIA_DOWNLOAD_TIMEOUT_MS = 30_000;
export const WECOM_STREAM_SAFE_TIMEOUT_MS = 165_000;
export const WECOM_CARD_UPDATE_WINDOW_MS = 4_500;
const WECOM_STREAM_MAX_UTF8_BYTES = 15_500;
const WECOM_TEXT_MAX_CHARS = 3900;
const WECOM_MAX_CHAT_FRAMES = 500;
const WECOM_MAX_MSG_FRAMES = 200;
const WECOM_MAX_ACTIVE_STREAMS = 200;
const WECOM_MAX_APPROVAL_SPECS = 500;
const WECOM_MAX_PENDING_CARD_EVENTS = 200;
const WECOM_MAX_PENDING_INBOUND = 128;
const WECOM_FRAME_TTL_MS = 10 * 60_000;
const WECOM_ACTIVE_STREAM_TTL_MS = 30 * 60_000;
const WECOM_APPROVAL_SPEC_TTL_MS = 60 * 60_000;
const WECOM_CARD_EVENT_TTL_MS = 60_000;
const WECOM_AIBOT_COS_HOST_RE = /^ww-aibot-[a-z0-9-]+\.cos\.[a-z0-9-]+\.myqcloud\.com$/u;

type FetchFn = typeof fetch;

export interface WeComWsClientLike {
  connect(): unknown;
  disconnect(): void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  replyStream(frame: WsFrameHeaders, streamId: string, content: string, finish?: boolean): Promise<unknown>;
  replyStreamWithCard(
    frame: WsFrameHeaders,
    streamId: string,
    content: string,
    finish?: boolean,
    options?: { templateCard?: TemplateCard },
  ): Promise<unknown>;
  updateTemplateCard(frame: WsFrameHeaders, templateCard: TemplateCard, userids?: string[]): Promise<unknown>;
  sendMessage(chatid: string, body: SendMsgBody): Promise<unknown>;
  uploadMedia(fileBuffer: Buffer, options: { type: WeComMediaType; filename: string }): Promise<{ media_id: string }>;
  sendMediaMessage(chatid: string, mediaType: WeComMediaType, mediaId: string): Promise<unknown>;
  downloadFile(url: string, aesKey?: string): Promise<{ buffer: Buffer; filename?: string }>;
}

export interface WeComDriverOptions {
  fetchImpl?: FetchFn;
  wsClientFactory?: (opts: { botId: string; secret: string }) => WeComWsClientLike;
  streamSafeTimeoutMs?: number;
  mediaDownloadTimeoutMs?: number;
  now?: () => number;
}

interface PassiveInboundFrame {
  frame: WsFrameHeaders;
  receivedAt: number;
  messageId: string;
}

interface ActiveWeComStream {
  streamId: string;
  chatId: string;
  frame: WsFrameHeaders;
  startedAt: number;
  switchedToActive: boolean;
}

interface PendingCardEvent {
  frame: WsFrameHeaders;
  receivedAt: number;
  taskId: string;
}

interface StoredApprovalSpec {
  spec: ApprovalCardSpec;
  createdAt: number;
}

interface PendingInboundFrame {
  chatId: string;
  entry: PassiveInboundFrame;
}

/**
 * Validates that an inbound WeCom AI Bot media URL uses HTTPS on an official
 * WeCom / Tencent Cloud AI Bot media domain (blocking private IPs, HTTP, and
 * arbitrary external SSRF targets).
 */
export function isAllowedWeComMediaUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.port && parsed.port !== '443') return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'qyapi.weixin.qq.com' ||
      host.endsWith('.weixin.qq.com') ||
      host === 'qpic.cn' ||
      host.endsWith('.qpic.cn') ||
      WECOM_AIBOT_COS_HOST_RE.test(host)
    );
  } catch {
    return false;
  }
}

/**
 * Decrypts a WeCom AI Bot media payload using AES-256-CBC with a 32-byte
 * PKCS#7 padding block (IV = first 16 bytes of decoded AES key), matching the
 * official `@wecom/aibot-node-sdk` wire format.
 */
export function decryptWeComMedia(encryptedBuffer: Buffer, aesKeyBase64: string): Buffer {
  if (!encryptedBuffer || encryptedBuffer.byteLength === 0) {
    throw new Error('WECOM_MEDIA_EMPTY');
  }
  const key = Buffer.from(aesKeyBase64.trim(), 'base64');
  if (key.byteLength !== 32) {
    throw new Error('WECOM_MEDIA_INVALID_AES_KEY');
  }
  const iv = key.subarray(0, 16);
  const decipher = createDecipheriv('aes-256-cbc', key, iv);
  decipher.setAutoPadding(false);
  const decrypted = Buffer.concat([decipher.update(encryptedBuffer), decipher.final()]);
  if (decrypted.byteLength === 0) {
    throw new Error('WECOM_MEDIA_EMPTY');
  }
  const padLen = decrypted[decrypted.byteLength - 1]!;
  if (padLen < 1 || padLen > 32 || padLen > decrypted.byteLength) {
    throw new Error('WECOM_MEDIA_INVALID_PADDING');
  }
  for (let i = decrypted.byteLength - padLen; i < decrypted.byteLength; i += 1) {
    if (decrypted[i] !== padLen) {
      throw new Error('WECOM_MEDIA_INVALID_PADDING');
    }
  }
  return decrypted.subarray(0, decrypted.byteLength - padLen);
}

function parseContentDispositionFilename(headerValue: string | null): string | undefined {
  if (!headerValue) return undefined;
  const utf8Match = /filename\*=UTF-8''([^;\s]+)/iu.exec(headerValue);
  if (utf8Match?.[1]) {
    try {
      return decodeURIComponent(utf8Match[1]);
    } catch {
      return utf8Match[1];
    }
  }
  const plainMatch = /filename="?([^";\s]+)"?/iu.exec(headerValue);
  if (plainMatch?.[1]) {
    try {
      return decodeURIComponent(plainMatch[1]);
    } catch {
      return plainMatch[1];
    }
  }
  return undefined;
}

async function readBoundedWeComResponse(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<{ ok: true; bytes: Buffer } | { ok: false; errorCode: string }> {
  if (signal.aborted) return { ok: false, errorCode: 'WECOM_MEDIA_TIMEOUT' };
  const rawLength = response.headers.get('content-length');
  const contentLength = rawLength !== null ? Number(rawLength) : NaN;
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel().catch(() => {
      // Best-effort cancel of oversized WeCom media response.
    });
    return { ok: false, errorCode: 'WECOM_MEDIA_TOO_LARGE' };
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) return { ok: false, errorCode: 'WECOM_MEDIA_TOO_LARGE' };
    if (buf.byteLength === 0) return { ok: false, errorCode: 'WECOM_MEDIA_DOWNLOAD_FAILED' };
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
        return { ok: false, errorCode: 'WECOM_MEDIA_TIMEOUT' };
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {
          // Best-effort cancel when streaming byte cap is exceeded.
        });
        return { ok: false, errorCode: 'WECOM_MEDIA_TOO_LARGE' };
      }
      chunks.push(Buffer.from(value));
    }
  } catch {
    if (signal.aborted) return { ok: false, errorCode: 'WECOM_MEDIA_TIMEOUT' };
    return { ok: false, errorCode: 'WECOM_MEDIA_DOWNLOAD_FAILED' };
  }
  if (total === 0) return { ok: false, errorCode: 'WECOM_MEDIA_DOWNLOAD_FAILED' };
  return { ok: true, bytes: Buffer.concat(chunks, total) };
}

function setBoundedMap<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  maxSize: number,
  isExpired?: (entry: V) => boolean,
): void {
  if (isExpired) {
    for (const [existingKey, existingValue] of map.entries()) {
      if (isExpired(existingValue)) map.delete(existingKey);
    }
  }
  map.delete(key);
  while (map.size >= maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  map.set(key, value);
}

const SILENT_WECOM_LOGGER = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

/**
 * Verifies an Enterprise WeChat (WeCom) SHA-1 callback signature.
 */
export function verifyWeComSignature(params: {
  token: string;
  timestamp: string;
  nonce: string;
  signature: string;
  encrypt?: string;
}): boolean {
  const provided = params.signature.trim().toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(provided)) return false;
  const parts = [params.token, params.timestamp, params.nonce, ...(params.encrypt ? [params.encrypt] : [])].sort();
  const expected = createHash('sha1').update(parts.join(''), 'utf8').digest('hex');
  return timingSafeEqual(Buffer.from(provided, 'hex'), Buffer.from(expected, 'hex'));
}

function sanitizeWeComFileName(raw: string | undefined, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw
    .replace(/[\u0000-\u001f\u007f]/gu, '')
    .split(/[/\\]+/)
    .pop()
    ?.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..') return fallback;
  return trimmed.slice(0, 180);
}

function inferWeComMimeType(fileName: string, isImage: boolean): string {
  const ext = extname(fileName).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.pdf') return 'application/pdf';
  return isImage ? 'image/png' : 'application/octet-stream';
}

function clampWeComStreamUtf8(text: string): string {
  const safe = text || 'Working…';
  if (Buffer.byteLength(safe, 'utf8') <= WECOM_STREAM_MAX_UTF8_BYTES) return safe;
  const chunks = chunkChannelText(safe, { maxUtf8Bytes: WECOM_STREAM_MAX_UTF8_BYTES - 4 });
  return `${chunks[0] ?? safe.slice(0, 2000)}…`;
}

function buildWeComApprovalCard(spec: ApprovalCardSpec, resolved?: 'approved' | 'denied' | 'expired'): TemplateCard {
  const safe = normalizeImApprovalCardSpec('wecom', spec);
  const statusLabel =
    resolved === 'approved'
      ? 'Approved'
      : resolved === 'denied'
        ? 'Declined'
        : resolved === 'expired'
          ? 'Expired'
          : undefined;
  const taskId = safe.attentionId.replace(/[^A-Za-z0-9_@-]/g, '_').slice(0, 120) || 'approval';
  if (statusLabel) {
    return {
      card_type: 'text_notice',
      main_title: {
        title: `${safe.title} (${statusLabel})`.slice(0, 26),
        desc: safe.executorName.slice(0, 30),
      },
      sub_title_text: safe.summary.slice(0, 112),
      task_id: taskId,
    };
  }
  const needsQuoteArea = safe.summary.length > 112 || safe.allowDisabled;
  return {
    card_type: 'button_interaction',
    main_title: {
      title: `Approval: ${safe.title}`.slice(0, 26),
      desc: (safe.sourceLabel ? `${safe.executorName} · ${safe.sourceLabel}` : safe.executorName).slice(0, 30),
    },
    sub_title_text: safe.allowDisabled ? IM_APPROVAL_TRUNCATION_NOTICE.slice(0, 112) : safe.summary.slice(0, 112),
    ...(needsQuoteArea
      ? {
          quote_area: {
            type: 0,
            quote_text: safe.summary,
          },
        }
      : {}),
    task_id: taskId,
    button_list: [
      ...(safe.allowDisabled
        ? []
        : [
            { text: 'Allow once', style: 1, key: `tidehand:allow:${safe.attentionId}` },
            ...(safe.sessionApprovalEligible
              ? [{ text: 'Allow session', style: 2, key: `tidehand:allow_session:${safe.attentionId}` }]
              : []),
          ]),
      { text: 'Decline', style: 3, key: `tidehand:deny:${safe.attentionId}` },
    ],
  };
}

function buildWeComStopCard(stopToken: string, stoppedLabel?: string): TemplateCard {
  const taskId = `stop_${stopToken.slice(0, 48)}`;
  if (stoppedLabel) {
    return {
      card_type: 'text_notice',
      main_title: { title: stoppedLabel.slice(0, 26) },
      task_id: taskId,
    };
  }
  return {
    card_type: 'button_interaction',
    main_title: { title: 'Task running' },
    task_id: taskId,
    button_list: [{ text: 'Stop', style: 3, key: `tidehand:stop:${stopToken}` }],
  };
}

function extractWeComQuote(body: BaseMessage): InboundChannelQuote | undefined {
  const quote = body.quote;
  if (!quote) return undefined;
  if (quote.msgtype === 'text' && quote.text?.content) {
    return { text: quote.text.content };
  }
  if (quote.msgtype === 'voice' && quote.voice?.content) {
    return { text: quote.voice.content };
  }
  if (quote.msgtype === 'mixed' && Array.isArray(quote.mixed?.msg_item)) {
    const joined = quote.mixed.msg_item
      .map((item) => item.text?.content ?? '')
      .filter(Boolean)
      .join(' ')
      .trim();
    if (joined) return { text: joined };
  }
  return undefined;
}

/**
 * Dual-mode Enterprise WeChat (WeCom) channel driver:
 * - **AI Bot Long-Connection WS Mode** (`botId` + `secret`): full-duplex behind
 *   NAT via official `@wecom/aibot-node-sdk` (`WSClient`), with native passive
 *   `replyStream` (165s safe timeout switching to active `sendMessage`),
 *   `template_card` interactive approvals & Stop button, and encrypted media.
 * - **Legacy Group Robot Webhook Mode** (`webhookUrl`): 100% backward compatible
 *   outbound markdown webhook.
 */
export class WeComChannelDriver implements ChannelDriver {
  readonly supportsReactions = false;
  readonly maxOutboundMediaBytes = WECOM_MEDIA_MAX_BYTES;

  private mode: 'ws' | 'webhook' = 'webhook';
  private webhookUrl = '';
  private botId = '';
  private secret = '';
  private wsClient?: WeComWsClientLike;
  private callbacks?: ChannelDriverCallbacks;
  private readonly fetchImpl: FetchFn;
  private readonly wsClientFactory?: WeComDriverOptions['wsClientFactory'];
  private readonly streamSafeTimeoutMs: number;
  private readonly mediaDownloadTimeoutMs: number;
  private readonly now: () => number;

  private readonly latestFrameByChat = new Map<string, PassiveInboundFrame>();
  private readonly frameByMessageId = new Map<string, PassiveInboundFrame>();
  private readonly pendingInboundFrames = new Map<string, PendingInboundFrame>();
  private readonly activeStreams = new Map<string, ActiveWeComStream>();
  private readonly approvalSpecs = new Map<string, StoredApprovalSpec>();
  private readonly pendingCardEvents = new Map<string, PendingCardEvent>();

  constructor(
    private readonly channelId: string,
    options: WeComDriverOptions = {},
  ) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.wsClientFactory = options.wsClientFactory;
    this.streamSafeTimeoutMs = options.streamSafeTimeoutMs ?? WECOM_STREAM_SAFE_TIMEOUT_MS;
    this.mediaDownloadTimeoutMs = options.mediaDownloadTimeoutMs ?? WECOM_MEDIA_DOWNLOAD_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
  }

  get supportsMedia(): boolean {
    return this.mode === 'ws';
  }

  get supportsStreamingEdit(): boolean {
    return this.mode === 'ws';
  }

  get supportsStopButton(): boolean {
    return this.mode === 'ws';
  }

  get supportsInteractiveCards(): boolean {
    return this.mode === 'ws';
  }

  private attachWsListeners(client: WeComWsClientLike, callbacks: ChannelDriverCallbacks): void {
    client.on('authenticated', () => {
      if (this.wsClient !== client) return;
      callbacks.onStatus('connected');
    });
    client.on('disconnected', () => {
      if (this.wsClient !== client) return;
      callbacks.onStatus('connecting');
    });
    client.on('error', (err: unknown) => {
      if (this.wsClient !== client) return;
      const code =
        err &&
        typeof err === 'object' &&
        'code' in err &&
        (err as { code?: unknown }).code === 'WS_AUTH_FAILURE_EXHAUSTED'
          ? 'CHANNEL_INVALID_TOKEN'
          : 'CHANNEL_NETWORK_ERROR';
      callbacks.onStatus('error', code);
    });
    client.on('event.disconnected_event', () => {
      if (this.wsClient !== client) return;
      callbacks.onStatus('conflict', 'CHANNEL_CONFLICT');
    });
    client.on('message', (rawFrame: unknown) => {
      if (this.wsClient !== client) return;
      void this.handleInboundFrame(rawFrame as WsFrame<BaseMessage>).catch(() => {
        // Best-effort inbound WeCom message dispatch.
      });
    });
    client.on('event.template_card_event', (rawFrame: unknown) => {
      if (this.wsClient !== client) return;
      void this.handleTemplateCardEvent(rawFrame as WsFrame<EventMessage>).catch(() => {
        // Best-effort WeCom template_card_event dispatch.
      });
    });
  }

  private lifecycleGeneration = 0;
  private weComSdk?: typeof import('@wecom/aibot-node-sdk');

  async start(
    credentials: Record<string, string>,
    _config: { feishuDomain?: FeishuDomainKind },
    callbacks: ChannelDriverCallbacks,
  ): Promise<{ botIdentity?: ChannelBotIdentity }> {
    const botId = (credentials.botId ?? '').trim();
    const secret = (credentials.secret ?? '').trim();
    const rawUrl = (credentials.webhookUrl ?? '').trim();
    await this.stop();
    const generation = ++this.lifecycleGeneration;
    this.callbacks = callbacks;

    if (botId && secret) {
      this.mode = 'ws';
      this.botId = botId;
      this.secret = secret;
      callbacks.onStatus('connecting');

      const sdk = this.wsClientFactory ? undefined : await loadWeComSdk();
      if (this.lifecycleGeneration !== generation) return {};
      if (sdk) this.weComSdk = sdk;

      const client: WeComWsClientLike = this.wsClientFactory
        ? this.wsClientFactory({ botId, secret })
        : (new sdk!.WSClient({ botId, secret, logger: SILENT_WECOM_LOGGER }) as unknown as WeComWsClientLike);
      this.wsClient = client;
      this.attachWsListeners(client, callbacks);

      client.connect();
      return {
        botIdentity: {
          id: botId,
          name: 'WeCom AI Bot',
        },
      };
    }

    if (!rawUrl || !rawUrl.startsWith('https://')) {
      callbacks.onStatus('error', 'CHANNEL_CREDENTIAL_REQUIRED');
      throw new Error('WeCom botId/secret or HTTPS webhookUrl is required');
    }
    this.mode = 'webhook';
    this.webhookUrl = rawUrl;
    callbacks.onStatus('connected');
    return { botIdentity: { id: 'wecom-robot', name: 'WeCom Robot' } };
  }

  triggerReconnect(): void {
    if (this.mode !== 'ws' || !this.botId || !this.secret || !this.callbacks) return;
    const generation = this.lifecycleGeneration;
    const prev = this.wsClient;
    if (prev) {
      try {
        prev.disconnect();
      } catch {
        // Ignore disconnect errors on stale WeCom WS client.
      }
    }
    this.callbacks.onStatus('connecting');
    const connectWithSdk = (sdk?: typeof import('@wecom/aibot-node-sdk')) => {
      if (this.lifecycleGeneration !== generation || !this.botId || !this.secret || !this.callbacks) return;
      const client: WeComWsClientLike = this.wsClientFactory
        ? this.wsClientFactory({ botId: this.botId, secret: this.secret })
        : (new sdk!.WSClient({
            botId: this.botId,
            secret: this.secret,
            logger: SILENT_WECOM_LOGGER,
          }) as unknown as WeComWsClientLike);
      this.wsClient = client;
      this.attachWsListeners(client, this.callbacks);
      client.connect();
    };
    if (this.wsClientFactory || this.weComSdk) {
      connectWithSdk(this.weComSdk);
    } else {
      void loadWeComSdk()
        .then((sdk) => {
          this.weComSdk = sdk;
          connectWithSdk(sdk);
        })
        .catch(() => {
          if (this.lifecycleGeneration !== generation) return;
          this.callbacks?.onStatus('error', 'CHANNEL_NETWORK_ERROR');
        });
    }
  }

  private rememberInboundFrame(chatId: string, entry: PassiveInboundFrame): void {
    const nowMs = this.now();
    const expired = (item: PassiveInboundFrame) => nowMs - item.receivedAt > WECOM_FRAME_TTL_MS;
    setBoundedMap(this.latestFrameByChat, chatId, entry, WECOM_MAX_CHAT_FRAMES, expired);
    setBoundedMap(this.frameByMessageId, entry.messageId, entry, WECOM_MAX_MSG_FRAMES, expired);
  }

  /**
   * Commits a pending inbound passive frame ONLY after the channel orchestrator
   * confirms the sender passed owner/allowlist authorization.
   */
  onAuthorizedInbound(chatId: string, _contextToken?: string, messageId?: string): void {
    if (!messageId) return;
    const pending = this.pendingInboundFrames.get(messageId);
    if (!pending) return;
    this.pendingInboundFrames.delete(messageId);
    this.rememberInboundFrame(chatId || pending.chatId, pending.entry);
  }

  private async handleInboundFrame(frame: WsFrame<BaseMessage>): Promise<void> {
    const body = frame?.body;
    if (!body?.msgid || !body.from?.userid) return;
    const isGroup = body.chattype === 'group';
    const chatId = isGroup ? body.chatid || body.from.userid : body.from.userid;
    const senderId = body.from.userid;
    const stagedFrame: PassiveInboundFrame = {
      frame: { headers: { ...frame.headers } },
      receivedAt: this.now(),
      messageId: body.msgid,
    };

    let text = '';
    const mediaRefs: InboundChannelMediaRef[] = [];
    const unsupportedMediaKinds: Array<'image' | 'file' | 'video' | 'voice'> = [];
    const msgType = String(body.msgtype ?? '').toLowerCase();

    if (msgType === 'text') {
      text = String(body.text?.content ?? '').trim();
    } else if (msgType === 'voice') {
      const transcript = String(body.voice?.content ?? '').trim();
      if (transcript) text = transcript;
      else unsupportedMediaKinds.push('voice');
    } else if (msgType === 'image' && typeof body.image?.url === 'string' && body.image.url.trim()) {
      mediaRefs.push({
        kind: 'image',
        downloadUrl: body.image.url.trim(),
        ...(typeof body.image.aeskey === 'string' ? { aesKeyBase64: body.image.aeskey } : {}),
        fileName: `image-${body.msgid}.png`,
      });
    } else if (msgType === 'file' && typeof body.file?.url === 'string' && body.file.url.trim()) {
      mediaRefs.push({
        kind: 'file',
        downloadUrl: body.file.url.trim(),
        ...(typeof body.file.aeskey === 'string' ? { aesKeyBase64: body.file.aeskey } : {}),
        fileName: `file-${body.msgid}`,
      });
    } else if (msgType === 'mixed' && Array.isArray(body.mixed?.msg_item)) {
      const parts: string[] = [];
      for (const item of body.mixed.msg_item) {
        if (item.msgtype === 'text' && typeof item.text?.content === 'string' && item.text.content.trim()) {
          parts.push(item.text.content.trim());
        } else if (
          item.msgtype === 'image' &&
          typeof item.image?.url === 'string' &&
          item.image.url.trim() &&
          mediaRefs.length < MAX_ATTACHMENTS_PER_MESSAGE
        ) {
          mediaRefs.push({
            kind: 'image',
            downloadUrl: item.image.url.trim(),
            ...(typeof item.image.aeskey === 'string' ? { aesKeyBase64: item.image.aeskey } : {}),
            fileName: `image-${mediaRefs.length + 1}.png`,
          });
        }
      }
      text = parts.join(' ').trim();
    } else if (msgType === 'video') {
      unsupportedMediaKinds.push('video');
    }

    if (!text && mediaRefs.length === 0 && unsupportedMediaKinds.length === 0) return;

    const quote = extractWeComQuote(body);
    setBoundedMap(this.pendingInboundFrames, body.msgid, { chatId, entry: stagedFrame }, WECOM_MAX_PENDING_INBOUND);
    try {
      await this.callbacks?.onMessage({
        channelId: this.channelId,
        platform: 'wecom',
        messageId: body.msgid,
        chatId,
        chatType: isGroup ? 'group' : 'dm',
        senderId,
        text,
        mentionedBot: true,
        ...(quote ? { quote } : {}),
        ...(mediaRefs.length > 0 ? { mediaRefs } : {}),
        ...(unsupportedMediaKinds.length > 0 ? { unsupportedMediaKinds } : {}),
      });
    } finally {
      this.pendingInboundFrames.delete(body.msgid);
    }
  }

  private async handleTemplateCardEvent(frame: WsFrame<EventMessage>): Promise<void> {
    const body = frame?.body;
    const event = body?.event as TemplateCardEventData | undefined;
    const eventKey = typeof event?.event_key === 'string' ? event.event_key.trim() : '';
    const operatorUserId = body?.from?.userid ?? '';
    const chatId = body?.chattype === 'group' ? body.chatid || operatorUserId : operatorUserId;
    if (!body || !eventKey || !operatorUserId || !chatId) return;

    const stopMatch = /^tidehand:stop:([A-Za-z0-9_-]{8,128})$/.exec(eventKey);
    if (stopMatch) {
      const stopToken = stopMatch[1]!;
      const receivedAt = this.now();
      let ephemeralText: string | undefined;
      await this.callbacks?.onStopAction?.({
        channelId: this.channelId,
        platform: 'wecom',
        stopToken,
        operatorUserId,
        chatId,
        messageId: body.msgid,
        respondEphemeral: (msg) => {
          ephemeralText = msg;
        },
      });
      if (
        this.wsClient &&
        this.now() - receivedAt <= WECOM_CARD_UPDATE_WINDOW_MS &&
        ephemeralText &&
        !/only the requester/iu.test(ephemeralText)
      ) {
        // Omit userids so authorized Stop updates the card for all members in group chats too.
        await this.wsClient.updateTemplateCard(frame, buildWeComStopCard(stopToken, ephemeralText)).catch(() => {
          // Best-effort template card status update within 4.5s window.
        });
      }
      return;
    }

    const approvalMatch = /^tidehand:(allow_session|allow|deny):([A-Za-z0-9_-]+)$/.exec(eventKey);
    if (approvalMatch) {
      const attentionId = approvalMatch[2]!;
      const nowMs = this.now();
      setBoundedMap(
        this.pendingCardEvents,
        attentionId,
        {
          frame: { headers: { ...frame.headers } },
          receivedAt: nowMs,
          taskId: event?.task_id ?? attentionId,
        },
        WECOM_MAX_PENDING_CARD_EVENTS,
        (item) => nowMs - item.receivedAt > WECOM_CARD_EVENT_TTL_MS,
      );
      await this.callbacks?.onAction({
        channelId: this.channelId,
        platform: 'wecom',
        attentionId,
        decision: approvalMatch[1] === 'deny' ? 'deny' : 'allow',
        ...(approvalMatch[1] === 'allow_session' ? { rememberForSession: true } : {}),
        operatorUserId,
        chatId,
        messageId: body.msgid,
      });
    }
  }

  async stop(): Promise<void> {
    this.lifecycleGeneration += 1;
    if (this.wsClient) {
      try {
        this.wsClient.disconnect();
      } catch {
        // Ignore disconnect errors on stop.
      }
      this.wsClient = undefined;
    }
    this.webhookUrl = '';
    this.botId = '';
    this.secret = '';
    this.latestFrameByChat.clear();
    this.frameByMessageId.clear();
    this.pendingInboundFrames.clear();
    this.activeStreams.clear();
    this.approvalSpecs.clear();
    this.pendingCardEvents.clear();
  }

  async sendText(chatId: string, text: string): Promise<{ messageId?: string }> {
    if (this.mode === 'webhook') {
      const res = await this.fetchImpl(this.webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ msgtype: 'markdown', markdown: { content: text.slice(0, 4096) } }),
      });
      const data = await readJsonBodySafe<{ errcode?: number; errmsg?: string }>(res);
      if (!res.ok || (data?.errcode !== undefined && data.errcode !== 0)) {
        throw new Error(data?.errmsg ?? `WeCom send failed (${res.status})`);
      }
      return {};
    }

    if (!this.wsClient) throw new HostError('CHANNEL_NOT_CONNECTED');
    const parts = chunkChannelText(text, { maxChars: WECOM_TEXT_MAX_CHARS });
    const chunks = parts.length > 0 ? parts : [text];
    for (const chunk of chunks) {
      await this.wsClient.sendMessage(chatId, {
        msgtype: 'markdown',
        markdown: { content: chunk },
      });
    }
    return {};
  }

  async createProgressPost(
    chatId: string,
    text: string,
    options?: { replyToMessageId?: string; inboundMessageId?: string; threadId?: string; stopToken?: string },
  ): Promise<ProgressPostHandle> {
    if (this.mode !== 'ws' || !this.wsClient) return {};
    const messageKey = options?.inboundMessageId || options?.replyToMessageId;
    const inbound =
      (messageKey ? this.frameByMessageId.get(messageKey) : undefined) ?? this.latestFrameByChat.get(chatId);
    if (!inbound || this.now() - inbound.receivedAt >= this.streamSafeTimeoutMs) {
      return {};
    }

    const streamId = randomBytes(8).toString('hex');
    const preview = clampWeComStreamUtf8(text);
    if (options?.stopToken) {
      await this.wsClient.replyStreamWithCard(inbound.frame, streamId, preview, false, {
        templateCard: buildWeComStopCard(options.stopToken),
      });
    } else {
      await this.wsClient.replyStream(inbound.frame, streamId, preview, false);
    }

    const nowMs = this.now();
    setBoundedMap(
      this.activeStreams,
      streamId,
      {
        streamId,
        chatId,
        frame: inbound.frame,
        startedAt: inbound.receivedAt,
        switchedToActive: false,
      },
      WECOM_MAX_ACTIVE_STREAMS,
      (item) => nowMs - item.startedAt > WECOM_ACTIVE_STREAM_TTL_MS,
    );
    return { streamId };
  }

  async updateProgressPost(
    chatId: string,
    handle: ProgressPostHandle,
    text: string,
    options?: { stopToken?: string; final?: boolean; threadId?: string },
  ): Promise<void> {
    if (this.mode !== 'ws' || !this.wsClient) return;
    const streamId = handle.streamId;
    const isFinal = options?.final === true;
    const active = streamId ? this.activeStreams.get(streamId) : undefined;

    if (!active) {
      // Crash-recovery orphan sweep or unknown stream handle: finalize via active markdown message.
      if (isFinal) {
        await this.sendText(chatId, text);
      }
      return;
    }

    const elapsed = this.now() - active.startedAt;
    const clamped = clampWeComStreamUtf8(text);

    if (elapsed >= this.streamSafeTimeoutMs) {
      if (!active.switchedToActive) {
        active.switchedToActive = true;
        // Close the passive stream safely before WeCom's 3-minute hard window expires.
        let passiveClosed = false;
        try {
          await this.wsClient.replyStream(
            active.frame,
            active.streamId,
            isFinal ? clamped : `${clamped}\n\n_(Continuing…)_`,
            true,
          );
          passiveClosed = true;
        } catch {
          // Best-effort passive stream close before switching to active sendMessage.
        }
        if (isFinal) {
          this.activeStreams.delete(active.streamId);
          // Only fall back to active sendMessage if passive replyStream failed or truncated.
          if (!passiveClosed || clamped !== (text || 'Working…')) {
            await this.sendText(chatId, text);
          }
        }
        return;
      }
      if (isFinal) {
        this.activeStreams.delete(active.streamId);
        await this.sendText(chatId, text);
      }
      return;
    }

    await this.wsClient.replyStream(active.frame, active.streamId, clamped, isFinal);
    if (isFinal) {
      this.activeStreams.delete(active.streamId);
    }
  }

  async sendMedia(chatId: string, media: OutboundChannelMedia): Promise<{ messageId?: string }> {
    if (this.mode !== 'ws' || !this.wsClient) {
      throw new HostError('CHANNEL_MEDIA_UNSUPPORTED');
    }
    if (!media?.bytes || media.bytes.byteLength === 0) {
      throw new HostError('INVALID_FIELD', { field: 'media' });
    }
    if (media.bytes.byteLength > WECOM_MEDIA_MAX_BYTES) {
      throw new HostError('CHANNEL_MEDIA_TOO_LARGE');
    }
    const isImage = media.kind === 'image' || Boolean(media.mimeType?.startsWith('image/'));
    const fileName = sanitizeWeComFileName(media.fileName, isImage ? 'image.png' : 'attachment');
    const mediaType: WeComMediaType = isImage ? 'image' : 'file';
    const uploaded = await this.wsClient.uploadMedia(media.bytes, {
      type: mediaType,
      filename: fileName,
    });
    await this.wsClient.sendMediaMessage(chatId, mediaType, uploaded.media_id);
    return { messageId: uploaded.media_id };
  }

  async downloadInboundMedia(refs: InboundChannelMediaRef[]): Promise<DownloadedInboundMediaResult[]> {
    const capped = refs.slice(0, MAX_ATTACHMENTS_PER_MESSAGE);
    if (this.mode !== 'ws' || !this.wsClient) {
      return capped.map((ref) => ({ ok: false, errorCode: 'CHANNEL_MEDIA_UNSUPPORTED', fileName: ref.fileName }));
    }
    const results: DownloadedInboundMediaResult[] = [];
    for (const ref of capped) {
      const fallbackName = ref.kind === 'image' ? 'image.png' : 'file';
      const url = typeof ref.downloadUrl === 'string' ? ref.downloadUrl.trim() : '';
      if (!url || !isAllowedWeComMediaUrl(url)) {
        results.push({ ok: false, errorCode: 'WECOM_MEDIA_INVALID_URL', fileName: ref.fileName });
        continue;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.mediaDownloadTimeoutMs);
      timer.unref?.();
      try {
        const res = await this.fetchImpl(url, {
          method: 'GET',
          redirect: 'error',
          signal: controller.signal,
        });
        if (!res.ok) {
          await res.body?.cancel().catch(() => {
            // Best-effort cancel of failed WeCom media response.
          });
          results.push({ ok: false, errorCode: 'WECOM_MEDIA_DOWNLOAD_FAILED', fileName: ref.fileName });
          continue;
        }
        // Allow up to 32 bytes PKCS#7 ciphertext padding when an AES key is present.
        const streamLimit = ref.aesKeyBase64 ? WECOM_MEDIA_MAX_BYTES + 32 : WECOM_MEDIA_MAX_BYTES;
        const payload = await readBoundedWeComResponse(res, streamLimit, controller.signal);
        if (!payload.ok) {
          results.push({ ok: false, errorCode: payload.errorCode, fileName: ref.fileName });
          continue;
        }
        const bytes = ref.aesKeyBase64 ? decryptWeComMedia(payload.bytes, ref.aesKeyBase64) : payload.bytes;
        if (bytes.byteLength === 0) {
          results.push({ ok: false, errorCode: 'WECOM_MEDIA_DOWNLOAD_FAILED', fileName: ref.fileName });
          continue;
        }
        if (bytes.byteLength > WECOM_MEDIA_MAX_BYTES) {
          results.push({ ok: false, errorCode: 'WECOM_MEDIA_TOO_LARGE', fileName: ref.fileName });
          continue;
        }
        const headerFilename = parseContentDispositionFilename(res.headers.get('content-disposition'));
        const fileName = sanitizeWeComFileName(headerFilename ?? ref.fileName, fallbackName);
        const mimeType = inferWeComMimeType(fileName, ref.kind === 'image');
        results.push({
          ok: true,
          bytes,
          fileName,
          mimeType,
          isImage: ref.kind === 'image' || mimeType.startsWith('image/'),
        });
      } catch {
        results.push({
          ok: false,
          errorCode: controller.signal.aborted ? 'WECOM_MEDIA_TIMEOUT' : 'WECOM_MEDIA_DOWNLOAD_FAILED',
          fileName: ref.fileName,
        });
      } finally {
        clearTimeout(timer);
      }
    }
    return results;
  }

  async sendApprovalCard(chatId: string, spec: ApprovalCardSpec): Promise<{ messageId?: string }> {
    const safe = normalizeImApprovalCardSpec('wecom', spec);
    if (this.mode === 'ws' && this.wsClient) {
      const nowMs = this.now();
      setBoundedMap(
        this.approvalSpecs,
        safe.attentionId,
        { spec: safe, createdAt: nowMs },
        WECOM_MAX_APPROVAL_SPECS,
        (item) => nowMs - item.createdAt > WECOM_APPROVAL_SPEC_TTL_MS,
      );
      const card = buildWeComApprovalCard(safe);
      await this.wsClient.sendMessage(chatId, {
        msgtype: 'template_card',
        template_card: card,
      });
      return { messageId: safe.attentionId };
    }
    const content = `**${safe.title}**\n> Executor: ${safe.executorName}${safe.sourceLabel ? ` · ${safe.sourceLabel}` : ''}\n> ${safe.summary}\n\nOpen TideHand to approve or deny.`;
    return this.sendText(chatId, content);
  }

  async updateApprovalResult(
    _chatId: string,
    messageId: string,
    resolved: 'approved' | 'denied' | 'expired',
  ): Promise<void> {
    if (this.mode !== 'ws' || !this.wsClient) return;
    const spec = this.approvalSpecs.get(messageId)?.spec ?? {
      attentionId: messageId,
      title: 'Approval',
      summary: '',
      executorName: 'BOT',
    };
    const pending = this.pendingCardEvents.get(messageId);
    this.pendingCardEvents.delete(messageId);
    this.approvalSpecs.delete(messageId);
    if (!pending) return;
    if (this.now() - pending.receivedAt > WECOM_CARD_UPDATE_WINDOW_MS) return;
    await this.wsClient.updateTemplateCard(pending.frame, buildWeComApprovalCard(spec, resolved)).catch(() => {
      // Best-effort WeCom template_card resolution update.
    });
  }
}
