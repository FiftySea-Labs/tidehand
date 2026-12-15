import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { extname } from 'node:path';
import {
  type BaseMessage,
  type EventMessage,
  type SendMsgBody,
  type TemplateCard,
  type TemplateCardEventData,
  WSClient,
  type WeComMediaType,
  type WsFrame,
  type WsFrameHeaders,
} from '@wecom/aibot-node-sdk';
import { MAX_ATTACHMENTS_PER_MESSAGE } from '../../shared/attachments';
import { HostError } from '../../shared/host';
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
export const WECOM_STREAM_SAFE_TIMEOUT_MS = 165_000;
export const WECOM_CARD_UPDATE_WINDOW_MS = 4_500;
const WECOM_STREAM_MAX_UTF8_BYTES = 15_500;
const WECOM_TEXT_MAX_CHARS = 3900;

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
  const parts = [params.token, params.timestamp, params.nonce, ...(params.encrypt ? [params.encrypt] : [])].sort();
  const expected = createHash('sha1').update(parts.join(''), 'utf8').digest('hex');
  const provided = params.signature.trim().toLowerCase();
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(provided, 'utf8'), Buffer.from(expected, 'utf8'));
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
  const statusLabel =
    resolved === 'approved'
      ? 'Approved'
      : resolved === 'denied'
        ? 'Declined'
        : resolved === 'expired'
          ? 'Expired'
          : undefined;
  const taskId = spec.attentionId.replace(/[^A-Za-z0-9_@-]/g, '_').slice(0, 120) || 'approval';
  if (statusLabel) {
    return {
      card_type: 'text_notice',
      main_title: {
        title: `${spec.title} (${statusLabel})`.slice(0, 26),
        desc: spec.executorName.slice(0, 30),
      },
      sub_title_text: spec.summary.slice(0, 112),
      task_id: taskId,
    };
  }
  return {
    card_type: 'button_interaction',
    main_title: {
      title: `Approval: ${spec.title}`.slice(0, 26),
      desc: (spec.sourceLabel ? `${spec.executorName} · ${spec.sourceLabel}` : spec.executorName).slice(0, 30),
    },
    sub_title_text: spec.summary.slice(0, 112),
    task_id: taskId,
    button_list: [
      { text: 'Allow once', style: 1, key: `tidehand:allow:${spec.attentionId}` },
      ...(spec.sessionApprovalEligible
        ? [{ text: 'Allow session', style: 2, key: `tidehand:allow_session:${spec.attentionId}` }]
        : []),
      { text: 'Decline', style: 3, key: `tidehand:deny:${spec.attentionId}` },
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
  private wsClient?: WeComWsClientLike;
  private callbacks?: ChannelDriverCallbacks;
  private readonly fetchImpl: FetchFn;
  private readonly wsClientFactory?: WeComDriverOptions['wsClientFactory'];
  private readonly streamSafeTimeoutMs: number;
  private readonly now: () => number;

  private readonly latestFrameByChat = new Map<string, PassiveInboundFrame>();
  private readonly frameByMessageId = new Map<string, PassiveInboundFrame>();
  private readonly activeStreams = new Map<string, ActiveWeComStream>();
  private readonly approvalSpecs = new Map<string, ApprovalCardSpec>();
  private readonly pendingCardEvents = new Map<string, PendingCardEvent>();

  constructor(
    private readonly channelId: string,
    options: WeComDriverOptions = {},
  ) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.wsClientFactory = options.wsClientFactory;
    this.streamSafeTimeoutMs = options.streamSafeTimeoutMs ?? WECOM_STREAM_SAFE_TIMEOUT_MS;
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

  async start(
    credentials: Record<string, string>,
    _config: { feishuDomain?: FeishuDomainKind },
    callbacks: ChannelDriverCallbacks,
  ): Promise<{ botIdentity?: ChannelBotIdentity }> {
    const botId = (credentials.botId ?? '').trim();
    const secret = (credentials.secret ?? '').trim();
    const rawUrl = (credentials.webhookUrl ?? '').trim();
    await this.stop();
    this.callbacks = callbacks;

    if (botId && secret) {
      this.mode = 'ws';
      this.botId = botId;
      callbacks.onStatus('connecting');

      const client: WeComWsClientLike = this.wsClientFactory
        ? this.wsClientFactory({ botId, secret })
        : (new WSClient({ botId, secret, logger: SILENT_WECOM_LOGGER }) as unknown as WeComWsClientLike);
      this.wsClient = client;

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

  private rememberInboundFrame(chatId: string, messageId: string, frame: WsFrameHeaders): void {
    const entry: PassiveInboundFrame = {
      frame: { headers: { ...frame.headers } },
      receivedAt: this.now(),
      messageId,
    };
    this.latestFrameByChat.set(chatId, entry);
    this.frameByMessageId.set(messageId, entry);
    if (this.frameByMessageId.size > 200) {
      const oldest = this.frameByMessageId.keys().next().value;
      if (oldest) this.frameByMessageId.delete(oldest);
    }
  }

  private async handleInboundFrame(frame: WsFrame<BaseMessage>): Promise<void> {
    const body = frame?.body;
    if (!body?.msgid || !body.from?.userid) return;
    const isGroup = body.chattype === 'group';
    const chatId = isGroup ? body.chatid || body.from.userid : body.from.userid;
    const senderId = body.from.userid;
    this.rememberInboundFrame(chatId, body.msgid, frame);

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
        await this.wsClient
          .updateTemplateCard(frame, buildWeComStopCard(stopToken, ephemeralText), [operatorUserId])
          .catch(() => {
            // Best-effort template card status update within 4.5s window.
          });
      }
      return;
    }

    const approvalMatch = /^tidehand:(allow_session|allow|deny):([A-Za-z0-9_-]+)$/.exec(eventKey);
    if (approvalMatch) {
      const attentionId = approvalMatch[2]!;
      this.pendingCardEvents.set(attentionId, {
        frame: { headers: { ...frame.headers } },
        receivedAt: this.now(),
        taskId: event?.task_id ?? attentionId,
      });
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
    this.latestFrameByChat.clear();
    this.frameByMessageId.clear();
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
      const data = (await res.json()) as { errcode?: number; errmsg?: string };
      if (!res.ok || (data.errcode !== undefined && data.errcode !== 0)) {
        throw new Error(data.errmsg ?? `WeCom send failed (${res.status})`);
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
    options?: { replyToMessageId?: string; threadId?: string; stopToken?: string },
  ): Promise<ProgressPostHandle> {
    if (this.mode !== 'ws' || !this.wsClient) return {};
    const inbound =
      (options?.replyToMessageId ? this.frameByMessageId.get(options.replyToMessageId) : undefined) ??
      this.latestFrameByChat.get(chatId);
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

    this.activeStreams.set(streamId, {
      streamId,
      chatId,
      frame: inbound.frame,
      startedAt: inbound.receivedAt,
      switchedToActive: false,
    });
    return { streamId };
  }

  async updateProgressPost(
    chatId: string,
    handle: ProgressPostHandle,
    text: string,
    options?: { stopToken?: string; final?: boolean },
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
        await this.wsClient
          .replyStream(active.frame, active.streamId, isFinal ? clamped : `${clamped}\n\n_(Continuing…)_`, true)
          .catch(() => {
            // Best-effort passive stream close before switching to active sendMessage.
          });
        if (isFinal) {
          this.activeStreams.delete(active.streamId);
          // Also deliver via active sendMessage in case the passive close was close to expiry.
          await this.sendText(chatId, text);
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
      if (!url) {
        results.push({ ok: false, errorCode: 'WECOM_MEDIA_INVALID_URL', fileName: ref.fileName });
        continue;
      }
      try {
        const downloaded = await this.wsClient.downloadFile(url, ref.aesKeyBase64);
        if (!downloaded?.buffer || downloaded.buffer.byteLength === 0) {
          results.push({ ok: false, errorCode: 'WECOM_MEDIA_DOWNLOAD_FAILED', fileName: ref.fileName });
          continue;
        }
        if (downloaded.buffer.byteLength > WECOM_MEDIA_MAX_BYTES) {
          results.push({ ok: false, errorCode: 'WECOM_MEDIA_TOO_LARGE', fileName: ref.fileName });
          continue;
        }
        const fileName = sanitizeWeComFileName(downloaded.filename ?? ref.fileName, fallbackName);
        const mimeType = inferWeComMimeType(fileName, ref.kind === 'image');
        results.push({
          ok: true,
          bytes: downloaded.buffer,
          fileName,
          mimeType,
          isImage: ref.kind === 'image' || mimeType.startsWith('image/'),
        });
      } catch {
        results.push({ ok: false, errorCode: 'WECOM_MEDIA_DOWNLOAD_FAILED', fileName: ref.fileName });
      }
    }
    return results;
  }

  async sendApprovalCard(chatId: string, spec: ApprovalCardSpec): Promise<{ messageId?: string }> {
    if (this.mode === 'ws' && this.wsClient) {
      this.approvalSpecs.set(spec.attentionId, spec);
      const card = buildWeComApprovalCard(spec);
      await this.wsClient.sendMessage(chatId, {
        msgtype: 'template_card',
        template_card: card,
      });
      return { messageId: spec.attentionId };
    }
    const content = `**${spec.title}**\n> Executor: ${spec.executorName}\n> ${spec.summary}\n\nOpen TideHand to approve or deny.`;
    return this.sendText(chatId, content);
  }

  async updateApprovalResult(
    _chatId: string,
    messageId: string,
    resolved: 'approved' | 'denied' | 'expired',
  ): Promise<void> {
    if (this.mode !== 'ws' || !this.wsClient) return;
    const spec = this.approvalSpecs.get(messageId) ?? {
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
