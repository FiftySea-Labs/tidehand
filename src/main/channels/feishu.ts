import * as Lark from '@larksuiteoapi/node-sdk';
import { extname } from 'node:path';
import { HostError, type Data } from '../../shared/host';
import { ConnectionRetry } from './retry';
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

export const FEISHU_MEDIA_MAX_BYTES = 20 * 1024 * 1024;
const FEISHU_IMAGE_UPLOAD_MAX_BYTES = 10 * 1024 * 1024;

export interface FeishuDriverOptions {
  clientFactory?: (opts: { appId: string; appSecret: string; domain: Lark.Domain }) => Lark.Client;
  wsClientFactory?: (opts: {
    appId: string;
    appSecret: string;
    domain: Lark.Domain;
    loggerLevel: Lark.LoggerLevel;
  }) => Lark.WSClient;
}

interface FeishuMention {
  key?: string;
  id?: { open_id?: string };
  name?: string;
}

interface FeishuReceiveEvent {
  sender?: { sender_id?: { open_id?: string }; sender_type?: string };
  message?: {
    message_id?: string;
    chat_id?: string;
    chat_type?: 'p2p' | 'group';
    thread_id?: string;
    root_id?: string;
    message_type?: string;
    content?: string;
    mentions?: FeishuMention[];
  };
}

interface FeishuCardEvent {
  operator?: { open_id?: string };
  context?: { open_message_id?: string; open_chat_id?: string };
  action?: { value?: Data };
}

interface ParsedFeishuMessage {
  text: string;
  mediaRefs: InboundChannelMediaRef[];
  unsupportedMediaKinds: Array<'image' | 'file' | 'video' | 'voice'>;
}

function parseFeishuMessageContent(
  messageType: string | undefined,
  content: string | undefined,
  mentions: FeishuMention[] = [],
  messageId?: string,
): ParsedFeishuMessage {
  const mediaRefs: InboundChannelMediaRef[] = [];
  const unsupportedMediaKinds: Array<'image' | 'file' | 'video' | 'voice'> = [];
  let text = '';

  if (messageType === 'audio') {
    unsupportedMediaKinds.push('voice');
    return { text: '', mediaRefs, unsupportedMediaKinds };
  }
  if (messageType === 'media') {
    unsupportedMediaKinds.push('video');
    return { text: '', mediaRefs, unsupportedMediaKinds };
  }
  if (!content) return { text: '', mediaRefs, unsupportedMediaKinds };

  try {
    const parsed = JSON.parse(content) as Data;
    if (messageType === 'text' && typeof parsed.text === 'string') {
      text = parsed.text;
    } else if (messageType === 'post' && Array.isArray(parsed.content)) {
      const textParts: string[] = [];
      for (const line of parsed.content as unknown[]) {
        if (!Array.isArray(line)) continue;
        for (const node of line) {
          if (!node || typeof node !== 'object') continue;
          const record = node as Data;
          if (typeof record.text === 'string') {
            textParts.push(record.text);
          } else if (record.tag === 'img' && typeof record.image_key === 'string' && record.image_key.trim()) {
            const imageKey = record.image_key.trim();
            mediaRefs.push({
              kind: 'image',
              messageId,
              fileKey: imageKey,
              resourceType: 'image',
              fileName: `${imageKey}.png`,
            });
          }
        }
      }
      text = textParts.join(' ');
    } else if (messageType === 'image' && typeof parsed.image_key === 'string' && parsed.image_key.trim()) {
      const imageKey = parsed.image_key.trim();
      mediaRefs.push({
        kind: 'image',
        messageId,
        fileKey: imageKey,
        resourceType: 'image',
        fileName: `${imageKey}.png`,
      });
    } else if (messageType === 'file' && typeof parsed.file_key === 'string' && parsed.file_key.trim()) {
      const fileKey = parsed.file_key.trim();
      const fileName =
        typeof parsed.file_name === 'string' && parsed.file_name.trim() ? parsed.file_name.trim() : fileKey;
      mediaRefs.push({
        kind: 'file',
        messageId,
        fileKey,
        resourceType: 'file',
        fileName,
      });
    }
    for (const mention of mentions) {
      if (mention.key) text = text.split(mention.key).join('');
    }
    return { text: text.trim(), mediaRefs, unsupportedMediaKinds };
  } catch {
    return { text: '', mediaRefs, unsupportedMediaKinds };
  }
}

function mapFeishuFileType(fileName: string): 'opus' | 'mp4' | 'pdf' | 'doc' | 'xls' | 'ppt' | 'stream' {
  const ext = extname(fileName).toLowerCase();
  if (ext === '.opus') return 'opus';
  if (ext === '.mp4') return 'mp4';
  if (ext === '.pdf') return 'pdf';
  if (ext === '.doc' || ext === '.docx') return 'doc';
  if (ext === '.xls' || ext === '.xlsx') return 'xls';
  if (ext === '.ppt' || ext === '.pptx') return 'ppt';
  return 'stream';
}

function inferFeishuMimeType(rawHeader: unknown, fileName: string, isImage: boolean): string {
  if (typeof rawHeader === 'string' && rawHeader.trim()) {
    const clean = rawHeader.split(';')[0]?.trim().toLowerCase();
    if (clean && /^[\w.+-]+\/[\w.+-]+$/.test(clean)) return clean;
  }
  const ext = extname(fileName).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.pdf') return 'application/pdf';
  if (ext === '.txt') return 'text/plain';
  if (ext === '.json') return 'application/json';
  return isImage ? 'image/png' : 'application/octet-stream';
}

async function readBoundedResourceBytes(
  resource: unknown,
  maxBytes: number,
): Promise<{ ok: true; bytes: Buffer; contentType?: string } | { ok: false; errorCode: string }> {
  if (Buffer.isBuffer(resource)) {
    if (resource.byteLength > maxBytes) return { ok: false, errorCode: 'FEISHU_MEDIA_TOO_LARGE' };
    return { ok: true, bytes: resource };
  }
  if (resource instanceof Uint8Array) {
    if (resource.byteLength > maxBytes) return { ok: false, errorCode: 'FEISHU_MEDIA_TOO_LARGE' };
    return { ok: true, bytes: Buffer.from(resource) };
  }
  if (!resource || typeof resource !== 'object') {
    return { ok: false, errorCode: 'FEISHU_MEDIA_DOWNLOAD_FAILED' };
  }
  const obj = resource as {
    headers?: Record<string, unknown>;
    getReadableStream?: () => NodeJS.ReadableStream & { destroy?: () => void };
  };
  const headers = obj.headers ?? {};
  const rawLength = headers['content-length'] ?? headers['Content-Length'];
  const contentLength = typeof rawLength === 'string' || typeof rawLength === 'number' ? Number(rawLength) : NaN;
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    return { ok: false, errorCode: 'FEISHU_MEDIA_TOO_LARGE' };
  }
  const contentType =
    typeof headers['content-type'] === 'string'
      ? headers['content-type']
      : typeof headers['Content-Type'] === 'string'
        ? headers['Content-Type']
        : undefined;
  if (typeof obj.getReadableStream !== 'function') {
    return { ok: false, errorCode: 'FEISHU_MEDIA_DOWNLOAD_FAILED' };
  }
  const stream = obj.getReadableStream();
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (result: { ok: true; bytes: Buffer; contentType?: string } | { ok: false; errorCode: string }) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    stream.on('data', (chunk: unknown) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      total += buf.byteLength;
      if (total > maxBytes) {
        stream.destroy?.();
        finish({ ok: false, errorCode: 'FEISHU_MEDIA_TOO_LARGE' });
        return;
      }
      chunks.push(buf);
    });
    stream.on('end', () => finish({ ok: true, bytes: Buffer.concat(chunks, total), contentType }));
    stream.on('error', () => finish({ ok: false, errorCode: 'FEISHU_MEDIA_DOWNLOAD_FAILED' }));
  });
}

function buildFeishuApprovalCardJson(spec: ApprovalCardSpec, resolved?: 'approved' | 'denied' | 'expired'): string {
  const statusTag =
    resolved === 'approved'
      ? 'Approved'
      : resolved === 'denied'
        ? 'Declined'
        : resolved === 'expired'
          ? 'Expired'
          : undefined;
  const elements: unknown[] = [
    {
      tag: 'markdown',
      content: [
        `**BOT**: ${spec.executorName}`,
        ...(spec.sourceLabel ? [`**Source**: ${spec.sourceLabel}`] : []),
        spec.summary,
        ...(statusTag ? [`\n**Status**: ${statusTag}`] : []),
      ].join('\n'),
    },
  ];
  if (!resolved) {
    elements.push({
      tag: 'action',
      actions: [
        {
          tag: 'button',
          text: { tag: 'plain_text', content: 'Allow once' },
          type: 'primary',
          value: { kind: 'tidehand_approval', attentionId: spec.attentionId, decision: 'allow' },
        },
        ...(spec.sessionApprovalEligible
          ? [
              {
                tag: 'button',
                text: { tag: 'plain_text', content: 'Allow for session' },
                type: 'default',
                value: {
                  kind: 'tidehand_approval',
                  attentionId: spec.attentionId,
                  decision: 'allow',
                  rememberForSession: true,
                },
              },
            ]
          : []),
        {
          tag: 'button',
          text: { tag: 'plain_text', content: 'Decline' },
          type: 'danger',
          value: { kind: 'tidehand_approval', attentionId: spec.attentionId, decision: 'deny' },
        },
      ],
    });
  }
  return JSON.stringify({
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: statusTag ? `${spec.title} (${statusTag})` : `Approval: ${spec.title}` },
      template: resolved === 'approved' ? 'green' : resolved === 'denied' ? 'red' : 'orange',
    },
    elements,
  });
}

/**
 * Pure-local Feishu / Lark WebSocket long-connection driver backed by the
 * official `@larksuiteoapi/node-sdk` WSClient (no public webhook server needed).
 */
export class FeishuChannelDriver implements ChannelDriver {
  private readonly retry = new ConnectionRetry();
  private readonly cardSpecs = new Map<string, ApprovalCardSpec>();
  private readonly threadRoots = new Map<string, string>();
  private readonly options: FeishuDriverOptions;
  private client?: Lark.Client;
  private wsClient?: Lark.WSClient;
  private bot?: ChannelBotIdentity;
  private startContext?: {
    appId: string;
    appSecret: string;
    domain: Lark.Domain;
    dispatcher: Lark.EventDispatcher;
    callbacks: ChannelDriverCallbacks;
  };
  private reconnecting = false;

  constructor(
    private readonly channelId: string,
    options: FeishuDriverOptions = {},
  ) {
    this.options = options;
  }

  async start(
    credentials: Record<string, string>,
    config: { feishuDomain?: FeishuDomainKind },
    callbacks: ChannelDriverCallbacks,
  ): Promise<{ botIdentity?: ChannelBotIdentity }> {
    const appId = credentials.appId?.trim();
    const appSecret = credentials.appSecret?.trim();
    if (!appId || !appSecret) throw new HostError('CHANNEL_CREDENTIAL_REQUIRED');
    await this.stop();
    this.retry.arm();
    callbacks.onStatus('connecting');

    const domain = config.feishuDomain === 'lark' ? Lark.Domain.Lark : Lark.Domain.Feishu;
    const client = this.options.clientFactory
      ? this.options.clientFactory({ appId, appSecret, domain })
      : new Lark.Client({ appId, appSecret, domain });
    this.client = client;

    // Fetch bot open_id to strictly validate group @-mentions against real identity.
    try {
      const info = (await client.request({ method: 'GET', url: '/open-apis/bot/v3/info' })) as {
        code?: number;
        bot?: { open_id?: string; app_name?: string };
      };
      if (info?.code && info.code !== 0) {
        throw new HostError('CHANNEL_INVALID_TOKEN');
      }
      this.bot = {
        id: info?.bot?.open_id ?? appId,
        name: info?.bot?.app_name,
      };
    } catch (error) {
      if (error instanceof HostError) throw error;
      throw new HostError('CHANNEL_INVALID_TOKEN');
    }

    const dispatcher = new Lark.EventDispatcher({}).register({
      'im.message.receive_v1': async (data: unknown) => {
        await this.handleReceiveEvent(data, callbacks);
      },
      'card.action.trigger': async (data: unknown) => {
        const event = data as FeishuCardEvent;
        const operatorId = event.operator?.open_id;
        const value = event.action?.value;
        if (!operatorId || !value || value.kind !== 'tidehand_approval') return {};
        const attentionId = typeof value.attentionId === 'string' ? value.attentionId : '';
        const decision = value.decision === 'allow' || value.decision === 'deny' ? value.decision : undefined;
        const rememberForSession = decision === 'allow' && value.rememberForSession === true;
        if (!attentionId || !decision) return {};
        setImmediate(() => {
          void callbacks.onAction({
            channelId: this.channelId,
            platform: 'feishu',
            attentionId,
            decision,
            ...(rememberForSession ? { rememberForSession: true } : {}),
            operatorUserId: operatorId,
            chatId: event.context?.open_chat_id ?? '',
            messageId: event.context?.open_message_id,
          });
        });
        return { toast: { type: 'info', content: decision === 'allow' ? 'Approval submitted' : 'Decline submitted' } };
      },
    });

    const wsClient = this.options.wsClientFactory
      ? this.options.wsClientFactory({
          appId,
          appSecret,
          domain,
          loggerLevel: Lark.LoggerLevel.warn,
        })
      : new Lark.WSClient({
          appId,
          appSecret,
          domain,
          loggerLevel: Lark.LoggerLevel.warn,
        });
    this.wsClient = wsClient;
    this.startContext = { appId, appSecret, domain, dispatcher, callbacks };

    await wsClient.start({ eventDispatcher: dispatcher });
    callbacks.onStatus('connected');
    return { botIdentity: this.bot };
  }

  /** @internal */
  async handleReceiveEvent(data: unknown, callbacks: Pick<ChannelDriverCallbacks, 'onMessage'>): Promise<void> {
    const event = data as FeishuReceiveEvent;
    if (event.sender?.sender_type === 'app') return;
    const msg = event.message;
    const senderId = event.sender?.sender_id?.open_id;
    if (!msg?.message_id || !msg.chat_id || !senderId) return;
    const isGroup = msg.chat_type === 'group';
    const mentions = msg.mentions ?? [];
    const mentionedBot = !isGroup || mentions.some((item) => item.id?.open_id && item.id.open_id === this.bot?.id);
    const parsed = parseFeishuMessageContent(msg.message_type, msg.content, mentions, msg.message_id);
    if (!parsed.text && parsed.mediaRefs.length === 0 && parsed.unsupportedMediaKinds.length === 0) return;
    const topicThreadId = msg.thread_id || undefined;
    if (topicThreadId) {
      if (this.threadRoots.size >= 500) {
        const oldestKey = this.threadRoots.keys().next().value;
        if (oldestKey) this.threadRoots.delete(oldestKey);
      }
      this.threadRoots.set(topicThreadId, msg.root_id ?? msg.message_id);
    }
    await callbacks.onMessage({
      channelId: this.channelId,
      platform: 'feishu',
      messageId: msg.message_id,
      chatId: msg.chat_id,
      chatType: isGroup ? 'group' : 'dm',
      threadId: topicThreadId,
      senderId,
      text: parsed.text,
      mentionedBot,
      ...(parsed.mediaRefs.length > 0 ? { mediaRefs: parsed.mediaRefs } : {}),
      ...(parsed.unsupportedMediaKinds.length > 0 ? { unsupportedMediaKinds: parsed.unsupportedMediaKinds } : {}),
    });
  }

  triggerReconnect(): void {
    const ctx = this.startContext;
    if (!ctx || this.reconnecting) return;
    this.reconnecting = true;
    this.retry.reset();
    const previousWs = this.wsClient;
    this.wsClient = undefined;
    if (previousWs) {
      try {
        previousWs.close({ force: true });
      } catch {
        // Ignore close errors on stale socket before reconnect.
      }
    }
    ctx.callbacks.onStatus('connecting');
    const nextWs = this.options.wsClientFactory
      ? this.options.wsClientFactory({
          appId: ctx.appId,
          appSecret: ctx.appSecret,
          domain: ctx.domain,
          loggerLevel: Lark.LoggerLevel.warn,
        })
      : new Lark.WSClient({
          appId: ctx.appId,
          appSecret: ctx.appSecret,
          domain: ctx.domain,
          loggerLevel: Lark.LoggerLevel.warn,
        });
    this.wsClient = nextWs;
    void nextWs
      .start({ eventDispatcher: ctx.dispatcher })
      .then(() => {
        if (this.wsClient === nextWs && this.startContext === ctx) {
          ctx.callbacks.onStatus('connected');
        }
      })
      .catch(() => {
        if (this.wsClient === nextWs && this.startContext === ctx) {
          ctx.callbacks.onStatus('error', 'CHANNEL_NETWORK_ERROR');
        }
      })
      .finally(() => {
        this.reconnecting = false;
      });
  }

  async stop(): Promise<void> {
    this.retry.cancel();
    this.startContext = undefined;
    this.reconnecting = false;
    if (this.wsClient) {
      try {
        this.wsClient.close({ force: true });
      } catch {
        // Ignore close errors on already stopped SDK socket.
      }
      this.wsClient = undefined;
    }
    this.client = undefined;
    this.threadRoots.clear();
  }

  private async sendFeishuMessage(
    chatId: string,
    msgType: string,
    content: string,
    replyToMessageId?: string,
    rawThreadId?: string,
  ): Promise<{ messageId?: string }> {
    if (!this.client) throw new HostError('CHANNEL_NOT_CONNECTED');
    const threadId = typeof rawThreadId === 'string' && rawThreadId.trim() ? rawThreadId.trim() : undefined;
    if (replyToMessageId) {
      if (threadId) {
        try {
          const reply = await this.client.im.v1.message.reply({
            path: { message_id: replyToMessageId },
            data: {
              msg_type: msgType,
              content,
              reply_in_thread: true,
            },
          });
          return { messageId: reply?.data?.message_id };
        } catch {
          // Fall back to standard chat send when threaded reply fails (e.g. withdrawn root message or P2P chat).
        }
      } else {
        const reply = await this.client.im.v1.message.reply({
          path: { message_id: replyToMessageId },
          data: {
            msg_type: msgType,
            content,
          },
        });
        return { messageId: reply?.data?.message_id };
      }
    } else if (threadId) {
      const anchorMessageId = this.threadRoots.get(threadId) ?? (!threadId.startsWith('omt_') ? threadId : undefined);
      if (anchorMessageId) {
        try {
          const reply = await this.client.im.v1.message.reply({
            path: { message_id: anchorMessageId },
            data: {
              msg_type: msgType,
              content,
              reply_in_thread: true,
            },
          });
          return { messageId: reply?.data?.message_id };
        } catch {
          // Fall back to standard chat send when threaded reply fails (e.g. withdrawn root message or P2P chat).
        }
      }
    }
    const sent = await this.client.im.v1.message.create({
      params: { receive_id_type: 'chat_id' },
      data: {
        receive_id: chatId,
        msg_type: msgType,
        content,
      },
    });
    return { messageId: sent?.data?.message_id };
  }

  async sendText(
    chatId: string,
    text: string,
    replyToMessageId?: string,
    options?: { threadId?: string },
  ): Promise<{ messageId?: string }> {
    return this.sendFeishuMessage(chatId, 'text', JSON.stringify({ text }), replyToMessageId, options?.threadId);
  }

  async downloadInboundMedia(refs: InboundChannelMediaRef[]): Promise<DownloadedInboundMediaResult[]> {
    const results: DownloadedInboundMediaResult[] = [];
    for (const ref of refs) {
      if (!this.client) {
        results.push({ ok: false, errorCode: 'CHANNEL_NOT_CONNECTED', fileName: ref.fileName });
        continue;
      }
      if (!ref.messageId || !ref.fileKey) {
        results.push({ ok: false, errorCode: 'FEISHU_MEDIA_INVALID', fileName: ref.fileName });
        continue;
      }
      try {
        const resourceType = ref.resourceType ?? (ref.kind === 'image' ? 'image' : 'file');
        const response = await this.client.im.v1.messageResource.get({
          path: { message_id: ref.messageId, file_key: ref.fileKey },
          params: { type: resourceType },
        });
        const downloaded = await readBoundedResourceBytes(response, FEISHU_MEDIA_MAX_BYTES);
        if (!downloaded.ok) {
          results.push({ ok: false, errorCode: downloaded.errorCode, fileName: ref.fileName });
          continue;
        }
        const isImage = ref.kind === 'image' || resourceType === 'image';
        const fileName = ref.fileName || (isImage ? `${ref.fileKey}.png` : ref.fileKey);
        const mimeType = inferFeishuMimeType(downloaded.contentType, fileName, isImage);
        results.push({
          ok: true,
          bytes: downloaded.bytes,
          fileName,
          mimeType,
          isImage,
        });
      } catch {
        results.push({ ok: false, errorCode: 'FEISHU_MEDIA_DOWNLOAD_FAILED', fileName: ref.fileName });
      }
    }
    return results;
  }

  async sendMedia(
    chatId: string,
    media: OutboundChannelMedia,
    options?: { replyToMessageId?: string; threadId?: string },
  ): Promise<{ messageId?: string }> {
    if (!this.client) throw new HostError('CHANNEL_NOT_CONNECTED');
    if (media.bytes.byteLength <= 0) throw new HostError('ATTACHMENT_EMPTY');
    const isImage =
      (media.kind === 'image' || Boolean(media.mimeType?.startsWith('image/'))) &&
      media.bytes.byteLength <= FEISHU_IMAGE_UPLOAD_MAX_BYTES;
    if (isImage) {
      const uploaded = (await this.client.im.v1.image.create({
        data: {
          image_type: 'message',
          image: media.bytes,
        },
      })) as { image_key?: string; data?: { image_key?: string } } | null;
      const imageKey = uploaded?.image_key ?? uploaded?.data?.image_key;
      if (!imageKey) throw new HostError('CHANNEL_API_ERROR');
      return this.sendFeishuMessage(
        chatId,
        'image',
        JSON.stringify({ image_key: imageKey }),
        options?.replyToMessageId,
        options?.threadId,
      );
    }
    const uploaded = (await this.client.im.v1.file.create({
      data: {
        file_type: mapFeishuFileType(media.fileName),
        file_name: media.fileName,
        file: media.bytes,
      },
    })) as { file_key?: string; data?: { file_key?: string } } | null;
    const fileKey = uploaded?.file_key ?? uploaded?.data?.file_key;
    if (!fileKey) throw new HostError('CHANNEL_API_ERROR');
    return this.sendFeishuMessage(
      chatId,
      'file',
      JSON.stringify({ file_key: fileKey }),
      options?.replyToMessageId,
      options?.threadId,
    );
  }

  async sendApprovalCard(chatId: string, spec: ApprovalCardSpec): Promise<{ messageId?: string }> {
    if (!this.client) throw new HostError('CHANNEL_NOT_CONNECTED');
    const sent = await this.client.im.v1.message.create({
      params: { receive_id_type: 'chat_id' },
      data: {
        receive_id: chatId,
        msg_type: 'interactive',
        content: buildFeishuApprovalCardJson(spec),
      },
    });
    const messageId = sent?.data?.message_id;
    if (messageId) this.cardSpecs.set(messageId, spec);
    return { messageId };
  }

  async updateApprovalResult(
    _chatId: string,
    messageId: string,
    resolved: 'approved' | 'denied' | 'expired',
  ): Promise<void> {
    if (!this.client) return;
    const spec = this.cardSpecs.get(messageId) ?? {
      attentionId: '',
      title: 'Approval',
      summary: '',
      executorName: 'BOT',
    };
    await this.client.im.v1.message
      .patch({
        path: { message_id: messageId },
        data: { content: buildFeishuApprovalCardJson(spec, resolved) },
      })
      .catch(() => {});
    this.cardSpecs.delete(messageId);
  }
}
