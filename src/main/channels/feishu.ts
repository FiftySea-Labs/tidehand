import type * as Lark from '@larksuiteoapi/node-sdk';
import { extname } from 'node:path';

let larkSdkPromise: Promise<typeof import('@larksuiteoapi/node-sdk')> | undefined;
function loadLarkSdk(): Promise<typeof import('@larksuiteoapi/node-sdk')> {
  return (larkSdkPromise ??= import('@larksuiteoapi/node-sdk').catch((err) => {
    larkSdkPromise = undefined;
    throw err;
  }));
}
import { MAX_ATTACHMENTS_PER_MESSAGE } from '../../shared/attachments';
import { HostError, type Data, type Item, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { normalizeImApprovalCardSpec } from './im-approval-guard';
import { ConnectionRetry } from './retry';
import { chunkChannelText } from './text-chunker';
import type {
  ApprovalCardSpec,
  ChannelBotIdentity,
  ChannelDriver,
  ChannelDriverCallbacks,
  ChannelReactionKind,
  DownloadedInboundMediaResult,
  FeishuDomainKind,
  InboundChannelMediaRef,
  OutboundChannelMedia,
  ProgressPostHandle,
} from './types';

export const FEISHU_MEDIA_MAX_BYTES = 20 * 1024 * 1024;
export const FEISHU_MEDIA_DOWNLOAD_TIMEOUT_MS = 30_000;
const FEISHU_IMAGE_UPLOAD_MAX_BYTES = 10 * 1024 * 1024;
const FEISHU_TEXT_MAX_UTF8_BYTES = 24 * 1024;
const FEISHU_MAX_PERSISTED_THREAD_ROOTS = 2000;
const FEISHU_RESOURCE_ID_RE = /^[A-Za-z0-9._-]{1,256}$/;

function isSafeFeishuResourceId(value: string | undefined): value is string {
  return Boolean(
    value && FEISHU_RESOURCE_ID_RE.test(value) && value !== '.' && value !== '..' && !value.includes('..'),
  );
}

export interface FeishuDriverOptions {
  clientFactory?: (opts: { appId: string; appSecret: string; domain: Lark.Domain }) => Lark.Client;
  wsClientFactory?: (opts: {
    appId: string;
    appSecret: string;
    domain: Lark.Domain;
    loggerLevel: Lark.LoggerLevel;
  }) => Lark.WSClient;
  mediaDownloadTimeoutMs?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  store?: Store;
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
          } else if (
            record.tag === 'img' &&
            typeof record.image_key === 'string' &&
            record.image_key.trim() &&
            mediaRefs.length < MAX_ATTACHMENTS_PER_MESSAGE
          ) {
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
  signal: AbortSignal,
): Promise<{ ok: true; bytes: Buffer; contentType?: string } | { ok: false; errorCode: string }> {
  if (signal.aborted) {
    return { ok: false, errorCode: 'FEISHU_MEDIA_TIMEOUT' };
  }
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
    if (typeof obj.getReadableStream === 'function') {
      try {
        obj.getReadableStream().destroy?.();
      } catch {
        // Best-effort cleanup of rejected oversized stream.
      }
    }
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
      signal.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const onAbort = () => {
      try {
        stream.destroy?.();
      } catch {
        // Ignore stream destroy errors on timeout.
      }
      finish({ ok: false, errorCode: 'FEISHU_MEDIA_TIMEOUT' });
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    stream.on('data', (chunk: unknown) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      total += buf.byteLength;
      if (total > maxBytes) {
        try {
          stream.destroy?.();
        } catch {
          // Ignore stream destroy errors when exceeding byte cap.
        }
        finish({ ok: false, errorCode: 'FEISHU_MEDIA_TOO_LARGE' });
        return;
      }
      chunks.push(buf);
    });
    stream.on('end', () => finish({ ok: true, bytes: Buffer.concat(chunks, total), contentType }));
    stream.on('error', () => finish({ ok: false, errorCode: 'FEISHU_MEDIA_DOWNLOAD_FAILED' }));
    stream.on('close', () => finish({ ok: false, errorCode: 'FEISHU_MEDIA_DOWNLOAD_FAILED' }));
  });
}

function buildFeishuApprovalCardJson(spec: ApprovalCardSpec, resolved?: 'approved' | 'denied' | 'expired'): string {
  const safe = normalizeImApprovalCardSpec('feishu', spec);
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
        `**BOT**: ${safe.executorName}`,
        ...(safe.sourceLabel ? [`**Source**: ${safe.sourceLabel}`] : []),
        safe.summary,
        ...(statusTag ? [`\n**Status**: ${statusTag}`] : []),
      ].join('\n'),
    },
  ];
  if (!resolved) {
    elements.push({
      tag: 'action',
      actions: [
        ...(safe.allowDisabled
          ? []
          : [
              {
                tag: 'button',
                text: { tag: 'plain_text', content: 'Allow once' },
                type: 'primary',
                value: { kind: 'tidehand_approval', attentionId: safe.attentionId, decision: 'allow' },
              },
              ...(safe.sessionApprovalEligible
                ? [
                    {
                      tag: 'button',
                      text: { tag: 'plain_text', content: 'Allow for session' },
                      type: 'default',
                      value: {
                        kind: 'tidehand_approval',
                        attentionId: safe.attentionId,
                        decision: 'allow',
                        rememberForSession: true,
                      },
                    },
                  ]
                : []),
            ]),
        {
          tag: 'button',
          text: { tag: 'plain_text', content: 'Decline' },
          type: 'danger',
          value: { kind: 'tidehand_approval', attentionId: safe.attentionId, decision: 'deny' },
        },
      ],
    });
  }
  return JSON.stringify({
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: statusTag ? `${safe.title} (${statusTag})` : `Approval: ${safe.title}` },
      template: resolved === 'approved' ? 'green' : resolved === 'denied' ? 'red' : 'orange',
    },
    elements,
  });
}

function buildFeishuProgressCardJson(text: string, stopToken?: string): string {
  const elements: unknown[] = [
    {
      tag: 'markdown',
      content: text || 'Working…',
    },
  ];
  if (stopToken) {
    elements.push({
      tag: 'action',
      actions: [
        {
          tag: 'button',
          text: { tag: 'plain_text', content: 'Stop' },
          type: 'danger',
          value: { kind: 'tidehand_stop', stopToken },
        },
      ],
    });
  }
  return JSON.stringify({
    config: { wide_screen_mode: true },
    elements,
  });
}

const FEISHU_REACTION_EMOJIS: Readonly<Record<ChannelReactionKind, string>> = {
  seen: 'Typing',
  done: 'DONE',
  stopped: 'NO',
  failed: 'CrossMark',
};

/**
 * Pure-local Feishu / Lark WebSocket long-connection driver backed by the
 * official `@larksuiteoapi/node-sdk` WSClient (no public webhook server needed).
 */
export class FeishuChannelDriver implements ChannelDriver {
  readonly supportsStreamingEdit = true;
  readonly supportsStopButton = true;
  readonly supportsReactions = true;
  readonly maxOutboundMediaBytes = FEISHU_MEDIA_MAX_BYTES;
  private readonly retry: ConnectionRetry;
  private readonly mediaDownloadTimeoutMs: number;
  private readonly cardSpecs = new Map<string, ApprovalCardSpec>();
  private readonly approvalCardChats = new Map<string, string>();
  private readonly progressCardChats = new Map<string, string>();
  private readonly progressCardStopTokens = new Map<string, string>();
  private readonly stopTokenChats = new Map<string, string>();
  private readonly reactionIds = new Map<string, string>();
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
    larkSdk: typeof Lark;
  };
  private reconnecting = false;
  private reconnectGeneration = 0;

  constructor(
    private readonly channelId: string,
    options: FeishuDriverOptions = {},
  ) {
    this.options = options;
    this.retry = new ConnectionRetry(options.retryBaseMs, options.retryMaxMs);
    this.mediaDownloadTimeoutMs = options.mediaDownloadTimeoutMs ?? FEISHU_MEDIA_DOWNLOAD_TIMEOUT_MS;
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
    const generation = ++this.reconnectGeneration;
    this.retry.arm();
    callbacks.onStatus('connecting');

    const LarkSdk = await loadLarkSdk();
    if (this.reconnectGeneration !== generation) return {};

    const domain = config.feishuDomain === 'lark' ? LarkSdk.Domain.Lark : LarkSdk.Domain.Feishu;
    const client = this.options.clientFactory
      ? this.options.clientFactory({ appId, appSecret, domain })
      : new LarkSdk.Client({ appId, appSecret, domain });
    this.client = client;

    // Fetch bot open_id to strictly validate group @-mentions against real identity.
    try {
      const info = (await client.request({ method: 'GET', url: '/open-apis/bot/v3/info' })) as {
        code?: number;
        bot?: { open_id?: string; app_name?: string };
      };
      if (this.reconnectGeneration !== generation) return {};
      if (info?.code && info.code !== 0) {
        throw new HostError('CHANNEL_INVALID_TOKEN');
      }
      this.bot = {
        id: info?.bot?.open_id ?? appId,
        name: info?.bot?.app_name,
      };
    } catch (error) {
      if (this.reconnectGeneration !== generation) return {};
      if (error instanceof HostError) throw error;
      throw new HostError('CHANNEL_INVALID_TOKEN');
    }

    const dispatcher = new LarkSdk.EventDispatcher({}).register({
      'im.message.receive_v1': async (data: unknown) => {
        await this.handleReceiveEvent(data, callbacks);
      },
      'card.action.trigger': async (data: unknown) => {
        const event = data as FeishuCardEvent;
        const operatorId = event.operator?.open_id;
        const value = event.action?.value;
        if (!operatorId || !value) return {};
        if (value.kind === 'tidehand_stop') {
          const stopToken = typeof value.stopToken === 'string' ? value.stopToken.trim() : '';
          if (!stopToken) return {};
          const resolvedChatId =
            (typeof event.context?.open_chat_id === 'string' && event.context.open_chat_id.trim()) ||
            (event.context?.open_message_id ? this.progressCardChats.get(event.context.open_message_id) : undefined) ||
            this.stopTokenChats.get(stopToken) ||
            '';
          let toastContent = 'Stop requested';
          if (callbacks.onStopAction) {
            let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
            try {
              await Promise.race([
                Promise.resolve(
                  callbacks.onStopAction({
                    channelId: this.channelId,
                    platform: 'feishu',
                    stopToken,
                    operatorUserId: operatorId,
                    chatId: resolvedChatId,
                    messageId: event.context?.open_message_id,
                    respondEphemeral: (msg) => {
                      toastContent = msg;
                    },
                  }),
                ).catch(() => {
                  // Best-effort card stop callback handling.
                }),
                new Promise<void>((resolve) => {
                  deadlineTimer = setTimeout(resolve, 1500);
                  deadlineTimer.unref?.();
                }),
              ]);
            } finally {
              if (deadlineTimer) clearTimeout(deadlineTimer);
            }
          }
          return { toast: { type: 'info', content: toastContent } };
        }
        if (value.kind !== 'tidehand_approval') return {};
        const attentionId = typeof value.attentionId === 'string' ? value.attentionId : '';
        const decision = value.decision === 'allow' || value.decision === 'deny' ? value.decision : undefined;
        const rememberForSession = decision === 'allow' && value.rememberForSession === true;
        if (!attentionId || !decision) return {};
        const approvalChatId =
          (typeof event.context?.open_chat_id === 'string' && event.context.open_chat_id.trim()) ||
          (event.context?.open_message_id ? this.approvalCardChats.get(event.context.open_message_id) : undefined) ||
          '';
        setImmediate(() => {
          void callbacks.onAction({
            channelId: this.channelId,
            platform: 'feishu',
            attentionId,
            decision,
            ...(rememberForSession ? { rememberForSession: true } : {}),
            operatorUserId: operatorId,
            chatId: approvalChatId,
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
          loggerLevel: LarkSdk.LoggerLevel.warn,
        })
      : new LarkSdk.WSClient({
          appId,
          appSecret,
          domain,
          loggerLevel: LarkSdk.LoggerLevel.warn,
        });
    if (this.reconnectGeneration !== generation) {
      try {
        wsClient.close({ force: true });
      } catch {
        // Ignore close error on superseded start.
      }
      return {};
    }
    this.wsClient = wsClient;
    this.startContext = { appId, appSecret, domain, dispatcher, callbacks, larkSdk: LarkSdk };

    await wsClient.start({ eventDispatcher: dispatcher });
    if (this.reconnectGeneration !== generation || this.wsClient !== wsClient) {
      try {
        wsClient.close({ force: true });
      } catch {
        // Ignore close error on superseded start.
      }
      return {};
    }
    this.hydrateThreadRootsFromStore();
    callbacks.onStatus('connected');
    return { botIdentity: this.bot };
  }

  private threadRootRecordId(threadId: string): string {
    return `${this.channelId}:${threadId}`;
  }

  private hydrateThreadRootsFromStore(): void {
    const store = this.options.store;
    if (!store) return;
    try {
      const persisted = store
        .list<{ id: string; channelId: string; threadId: string; rootMessageId: string; updatedAt: number }>(
          STORE_TABLES.channel_thread_roots,
        )
        .filter((item) => item.channelId === this.channelId && item.threadId && item.rootMessageId)
        .sort((a, b) => (a.updatedAt ?? 0) - (b.updatedAt ?? 0));
      const excess = persisted.length - FEISHU_MAX_PERSISTED_THREAD_ROOTS;
      if (excess > 0) {
        for (const stale of persisted.slice(0, excess)) {
          store.remove(STORE_TABLES.channel_thread_roots, stale.id);
        }
      }
      for (const entry of persisted.slice(Math.max(0, excess))) {
        this.threadRoots.delete(entry.threadId);
        this.threadRoots.set(entry.threadId, entry.rootMessageId);
      }
    } catch {
      // Ignore storage read errors when hydrating optional thread roots.
    }
  }

  private rememberThreadRoot(threadId: string, rootMessageId: string): void {
    this.threadRoots.delete(threadId);
    let evictedKey: string | undefined;
    if (this.threadRoots.size >= FEISHU_MAX_PERSISTED_THREAD_ROOTS) {
      evictedKey = this.threadRoots.keys().next().value;
      if (evictedKey) this.threadRoots.delete(evictedKey);
    }
    this.threadRoots.set(threadId, rootMessageId);
    const store = this.options.store;
    if (!store) return;
    try {
      if (evictedKey) {
        store.remove(STORE_TABLES.channel_thread_roots, this.threadRootRecordId(evictedKey));
      }
      store.put(STORE_TABLES.channel_thread_roots, {
        id: this.threadRootRecordId(threadId),
        channelId: this.channelId,
        threadId,
        rootMessageId,
        updatedAt: Date.now(),
      });
    } catch {
      // Best-effort persistence for thread roots.
    }
  }

  private async resolveThreadRoot(threadId: string): Promise<string | undefined> {
    const cached = this.threadRoots.get(threadId);
    if (cached) {
      // Refresh LRU recency.
      this.threadRoots.delete(threadId);
      this.threadRoots.set(threadId, cached);
      return cached;
    }
    const store = this.options.store;
    if (store) {
      try {
        const persisted = store.get<Item & { rootMessageId?: string }>(
          STORE_TABLES.channel_thread_roots,
          this.threadRootRecordId(threadId),
        );
        if (typeof persisted?.rootMessageId === 'string' && persisted.rootMessageId.trim()) {
          this.threadRoots.set(threadId, persisted.rootMessageId.trim());
          return persisted.rootMessageId.trim();
        }
      } catch {
        // Ignore store lookup failures and continue to fallback.
      }
    }
    if (!threadId.startsWith('omt_')) return threadId;
    const listMessages = this.client?.im?.v1?.message?.list;
    if (typeof listMessages === 'function') {
      try {
        const res = await listMessages.call(this.client!.im.v1.message, {
          params: { container_id_type: 'thread', container_id: threadId, page_size: 1 },
        });
        const items = (res as { data?: { items?: Array<{ message_id?: string; root_id?: string }> } })?.data?.items;
        const first = items?.[0];
        const discovered = first?.root_id || first?.message_id;
        if (typeof discovered === 'string' && discovered.trim()) {
          this.rememberThreadRoot(threadId, discovered.trim());
          return discovered.trim();
        }
      } catch {
        // Best-effort fallback lookup when thread root was not locally cached.
      }
    }
    return undefined;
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
      this.rememberThreadRoot(topicThreadId, msg.root_id ?? msg.message_id);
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
    this.retry.cancel();
    this.retry.arm();
    const generation = ++this.reconnectGeneration;
    this.runReconnectAttempt(ctx, generation);
  }

  private runReconnectAttempt(ctx: NonNullable<FeishuChannelDriver['startContext']>, generation: number): void {
    if (this.startContext !== ctx || this.reconnectGeneration !== generation || this.reconnecting) return;
    this.reconnecting = true;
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
          loggerLevel: ctx.larkSdk.LoggerLevel.warn,
        })
      : new ctx.larkSdk.WSClient({
          appId: ctx.appId,
          appSecret: ctx.appSecret,
          domain: ctx.domain,
          loggerLevel: ctx.larkSdk.LoggerLevel.warn,
        });
    this.wsClient = nextWs;
    void nextWs
      .start({ eventDispatcher: ctx.dispatcher })
      .then(() => {
        if (this.reconnectGeneration === generation && this.wsClient === nextWs && this.startContext === ctx) {
          this.retry.reset();
          ctx.callbacks.onStatus('connected');
        } else {
          try {
            nextWs.close({ force: true });
          } catch {
            // Ignore close errors on superseded socket.
          }
        }
      })
      .catch(() => {
        if (this.reconnectGeneration === generation && this.wsClient === nextWs && this.startContext === ctx) {
          ctx.callbacks.onStatus('error', 'CHANNEL_NETWORK_ERROR');
          this.reconnecting = false;
          this.retry.schedule(() => {
            if (this.reconnectGeneration === generation && this.startContext === ctx) {
              this.runReconnectAttempt(ctx, generation);
            }
          });
        }
      })
      .finally(() => {
        if (this.reconnectGeneration === generation) {
          this.reconnecting = false;
        }
      });
  }

  async stop(): Promise<void> {
    this.reconnectGeneration += 1;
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
    this.reactionIds.clear();
    this.cardSpecs.clear();
    this.approvalCardChats.clear();
    this.progressCardChats.clear();
    this.progressCardStopTokens.clear();
    this.stopTokenChats.clear();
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
      const anchorMessageId = await this.resolveThreadRoot(threadId);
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
    const parts = chunkChannelText(text, {
      maxUtf8Bytes: FEISHU_TEXT_MAX_UTF8_BYTES,
      maxJsonBytes: FEISHU_TEXT_MAX_UTF8_BYTES - 16,
    });
    const chunks = parts.length > 0 ? parts : [text];
    let lastId: string | undefined;
    for (const chunk of chunks) {
      const sent = await this.sendFeishuMessage(
        chatId,
        'text',
        JSON.stringify({ text: chunk }),
        !lastId ? replyToMessageId : undefined,
        options?.threadId,
      );
      lastId = sent.messageId ?? lastId;
    }
    return { messageId: lastId };
  }

  async downloadInboundMedia(refs: InboundChannelMediaRef[]): Promise<DownloadedInboundMediaResult[]> {
    const results: DownloadedInboundMediaResult[] = [];
    for (const ref of refs.slice(0, MAX_ATTACHMENTS_PER_MESSAGE)) {
      if (!this.client) {
        results.push({ ok: false, errorCode: 'CHANNEL_NOT_CONNECTED', fileName: ref.fileName });
        continue;
      }
      if (!isSafeFeishuResourceId(ref.messageId) || !isSafeFeishuResourceId(ref.fileKey)) {
        results.push({ ok: false, errorCode: 'FEISHU_MEDIA_INVALID', fileName: ref.fileName });
        continue;
      }
      const controller = new AbortController();
      const timeoutTimer = setTimeout(() => controller.abort(), this.mediaDownloadTimeoutMs);
      timeoutTimer.unref?.();
      try {
        const resourceType = ref.resourceType ?? (ref.kind === 'image' ? 'image' : 'file');
        const response = await new Promise<unknown>((resolvePromise, rejectPromise) => {
          const onAbort = () => rejectPromise(new Error('FEISHU_MEDIA_TIMEOUT'));
          controller.signal.addEventListener('abort', onAbort, { once: true });
          void this.client!.im.v1.messageResource.get({
            path: { message_id: ref.messageId!, file_key: ref.fileKey! },
            params: { type: resourceType },
          })
            .then((res) => {
              controller.signal.removeEventListener('abort', onAbort);
              if (controller.signal.aborted) {
                const late = res as { getReadableStream?: () => { destroy?: () => void } } | null;
                try {
                  late?.getReadableStream?.().destroy?.();
                } catch {
                  // Ignore cleanup error on late-resolved timed-out stream.
                }
                return;
              }
              resolvePromise(res);
            })
            .catch((err) => {
              controller.signal.removeEventListener('abort', onAbort);
              rejectPromise(err);
            });
        });
        const downloaded = await readBoundedResourceBytes(response, FEISHU_MEDIA_MAX_BYTES, controller.signal);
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
      } catch (err) {
        const errorCode =
          err instanceof Error && err.message === 'FEISHU_MEDIA_TIMEOUT'
            ? 'FEISHU_MEDIA_TIMEOUT'
            : 'FEISHU_MEDIA_DOWNLOAD_FAILED';
        results.push({ ok: false, errorCode, fileName: ref.fileName });
      } finally {
        clearTimeout(timeoutTimer);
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

  async sendApprovalCard(
    chatId: string,
    spec: ApprovalCardSpec,
    options?: { threadId?: string },
  ): Promise<{ messageId?: string }> {
    const safe = normalizeImApprovalCardSpec('feishu', spec);
    const sent = await this.sendFeishuMessage(
      chatId,
      'interactive',
      buildFeishuApprovalCardJson(safe),
      undefined,
      options?.threadId,
    );
    const messageId = sent.messageId;
    if (messageId) {
      this.cardSpecs.set(messageId, safe);
      if (this.approvalCardChats.size >= 500) {
        const oldest = this.approvalCardChats.keys().next().value;
        if (oldest) this.approvalCardChats.delete(oldest);
      }
      this.approvalCardChats.set(messageId, chatId);
    }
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
      .catch(() => {
        // Best-effort Feishu approval card patch.
      });
    this.cardSpecs.delete(messageId);
    this.approvalCardChats.delete(messageId);
  }

  async createProgressPost(
    chatId: string,
    text: string,
    options?: { replyToMessageId?: string; inboundMessageId?: string; threadId?: string; stopToken?: string },
  ): Promise<ProgressPostHandle> {
    const sent = await this.sendFeishuMessage(
      chatId,
      'interactive',
      buildFeishuProgressCardJson(text, options?.stopToken),
      options?.replyToMessageId,
      options?.threadId,
    );
    if (sent.messageId) {
      if (this.progressCardChats.size >= 500) {
        const oldest = this.progressCardChats.keys().next().value;
        if (oldest) this.progressCardChats.delete(oldest);
      }
      this.progressCardChats.set(sent.messageId, chatId);
    }
    if (options?.stopToken) {
      if (this.stopTokenChats.size >= 500) {
        const oldest = this.stopTokenChats.keys().next().value;
        if (oldest) this.stopTokenChats.delete(oldest);
      }
      this.stopTokenChats.set(options.stopToken, chatId);
      if (sent.messageId) {
        if (this.progressCardStopTokens.size >= 500) {
          const oldest = this.progressCardStopTokens.keys().next().value;
          if (oldest) this.progressCardStopTokens.delete(oldest);
        }
        this.progressCardStopTokens.set(sent.messageId, options.stopToken);
      }
    }
    return { messageId: sent.messageId };
  }

  async updateProgressPost(
    _chatId: string,
    handle: ProgressPostHandle,
    text: string,
    options?: { stopToken?: string; final?: boolean; threadId?: string },
  ): Promise<void> {
    if (!this.client || !handle.messageId) return;
    await this.client.im.v1.message.patch({
      path: { message_id: handle.messageId },
      data: {
        content: buildFeishuProgressCardJson(text, options?.final ? undefined : options?.stopToken),
      },
    });
    if (options?.final) {
      this.progressCardChats.delete(handle.messageId);
      const trackedStopToken = this.progressCardStopTokens.get(handle.messageId);
      this.progressCardStopTokens.delete(handle.messageId);
      if (trackedStopToken) this.stopTokenChats.delete(trackedStopToken);
      if (options.stopToken) this.stopTokenChats.delete(options.stopToken);
    }
  }

  async addReaction(_chatId: string, messageId: string, kind: ChannelReactionKind): Promise<void> {
    if (!this.client || !isSafeFeishuResourceId(messageId)) return;
    const emojiType = FEISHU_REACTION_EMOJIS[kind];
    try {
      const res = (await this.client.request({
        method: 'POST',
        url: `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions`,
        data: { reaction_type: { emoji_type: emojiType } },
      })) as { data?: { reaction_id?: string } } | null;
      const reactionId = res?.data?.reaction_id;
      if (reactionId) {
        if (this.reactionIds.size >= 500) {
          const oldest = this.reactionIds.keys().next().value;
          if (oldest) this.reactionIds.delete(oldest);
        }
        this.reactionIds.set(`${messageId}:${kind}`, reactionId);
      }
    } catch {
      // Best-effort reaction update; never fail inbound/outbound turns.
    }
  }

  async removeReaction(_chatId: string, messageId: string, kind: 'seen'): Promise<void> {
    if (!this.client || !isSafeFeishuResourceId(messageId)) return;
    const key = `${messageId}:${kind}`;
    const reactionId = this.reactionIds.get(key);
    this.reactionIds.delete(key);
    if (!reactionId || !isSafeFeishuResourceId(reactionId)) return;
    try {
      await this.client.request({
        method: 'DELETE',
        url: `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions/${encodeURIComponent(reactionId)}`,
      });
    } catch {
      // Best-effort reaction removal.
    }
  }
}
