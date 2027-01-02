import { createHmac, timingSafeEqual } from 'node:crypto';
import { extname } from 'node:path';
import WebSocket from 'ws';
import { MAX_ATTACHMENTS_PER_MESSAGE } from '../../shared/attachments';
import { HostError } from '../../shared/host';
import { fetchJsonWithRateLimitRetry, readJsonBodySafe } from './http-retry';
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

export const SLACK_MEDIA_MAX_BYTES = 20 * 1024 * 1024;
export const SLACK_MEDIA_DOWNLOAD_TIMEOUT_MS = 30_000;
const SLACK_TEXT_MAX_CHARS = 3900;
const SLACK_PROGRESS_MAX_CHARS = 3800;

type FetchFn = typeof fetch;

export interface SlackSocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: 'open', listener: () => void): unknown;
  on(event: 'message', listener: (data: unknown) => void): unknown;
  on(event: 'close', listener: (code: number, reason: Buffer) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
}

export interface SlackDriverOptions {
  apiBase?: string;
  fetchImpl?: FetchFn;
  wsFactory?: (url: string) => SlackSocketLike;
  mediaDownloadTimeoutMs?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  rateLimitSleepImpl?: (ms: number) => Promise<void>;
}

interface SlackFileItem {
  id?: string;
  name?: string;
  mimetype?: string;
  size?: number;
  url_private_download?: string;
  url_private?: string;
}

interface SlackEventPayload {
  type?: string;
  subtype?: string;
  channel?: string;
  channel_type?: string;
  user?: string;
  bot_id?: string;
  text?: string;
  ts?: string;
  thread_ts?: string;
  files?: SlackFileItem[];
}

interface SlackInteractivePayload {
  type?: string;
  user?: { id?: string; username?: string; name?: string };
  channel?: { id?: string };
  message?: { ts?: string; thread_ts?: string };
  actions?: Array<{ action_id?: string; value?: string }>;
}

interface SlackEnvelope {
  envelope_id?: string;
  type?: string;
  reason?: string;
  payload?: {
    event?: SlackEventPayload;
  } & SlackInteractivePayload;
}

const SLACK_REACTION_NAMES: Readonly<Record<ChannelReactionKind, string>> = {
  seen: 'eyes',
  done: 'white_check_mark',
  stopped: 'octagonal_sign',
  failed: 'x',
};

/**
 * Verifies a Slack Events / Interactivity `X-Slack-Signature` (`v0=<hex>`) with ±5 min replay window.
 */
export function verifySlackSignature(params: {
  rawBody: string;
  timestamp: string;
  signature: string;
  signingSecret: string;
  nowMs?: number;
}): boolean {
  const ts = Number.parseInt(params.timestamp.trim(), 10);
  if (!Number.isFinite(ts) || !params.signingSecret || !params.signature.startsWith('v0=')) return false;
  const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
  if (Math.abs(nowSec - ts) > 300) return false;
  const provided = params.signature.slice(3).trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(provided)) return false;
  const base = `v0:${ts}:${params.rawBody}`;
  const expected = createHmac('sha256', params.signingSecret).update(base, 'utf8').digest('hex');
  return timingSafeEqual(Buffer.from(provided, 'hex'), Buffer.from(expected, 'hex'));
}

function isAllowedSlackMediaUrl(rawUrl: string, apiBase: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) return false;
    const apiOrigin = new URL(apiBase).origin;
    if (parsed.origin === apiOrigin) return true;
    if (parsed.protocol !== 'https:') return false;
    if (parsed.port && parsed.port !== '443') return false;
    const host = parsed.hostname.toLowerCase();
    return host === 'files.slack.com' || host.endsWith('.slack.com') || host.endsWith('.slack-edge.com');
  } catch {
    return false;
  }
}

function sanitizeSlackFileName(raw: string | undefined, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw
    .replace(/[\u0000-\u001f\u007f]/gu, '')
    .split(/[/\\]+/)
    .pop()
    ?.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..') return fallback;
  return trimmed.slice(0, 180);
}

function inferSlackMimeType(refMime: string | undefined, headerMime: string | null, fileName: string): string {
  for (const candidate of [refMime, headerMime]) {
    if (typeof candidate === 'string' && candidate.trim()) {
      const clean = candidate.split(';')[0]?.trim().toLowerCase();
      if (clean && /^[\w.+-]+\/[\w.+-]+$/u.test(clean) && clean !== 'application/octet-stream') return clean;
    }
  }
  const ext = extname(fileName).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.pdf') return 'application/pdf';
  return 'application/octet-stream';
}

async function readBoundedSlackResponse(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<{ ok: true; bytes: Buffer } | { ok: false; errorCode: string }> {
  if (signal.aborted) return { ok: false, errorCode: 'SLACK_MEDIA_TIMEOUT' };
  const rawLength = response.headers.get('content-length');
  const contentLength = rawLength !== null ? Number(rawLength) : NaN;
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel().catch(() => {
      // Best-effort cancel of oversized stream.
    });
    return { ok: false, errorCode: 'SLACK_MEDIA_TOO_LARGE' };
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) return { ok: false, errorCode: 'SLACK_MEDIA_TOO_LARGE' };
    if (buf.byteLength === 0) return { ok: false, errorCode: 'SLACK_MEDIA_DOWNLOAD_FAILED' };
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
        return { ok: false, errorCode: 'SLACK_MEDIA_TIMEOUT' };
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {
          // Best-effort cancel on byte cap exceeded.
        });
        return { ok: false, errorCode: 'SLACK_MEDIA_TOO_LARGE' };
      }
      chunks.push(Buffer.from(value));
    }
  } catch {
    if (signal.aborted) return { ok: false, errorCode: 'SLACK_MEDIA_TIMEOUT' };
    return { ok: false, errorCode: 'SLACK_MEDIA_DOWNLOAD_FAILED' };
  }
  if (total === 0) return { ok: false, errorCode: 'SLACK_MEDIA_DOWNLOAD_FAILED' };
  return { ok: true, bytes: Buffer.concat(chunks, total) };
}

function buildSlackProgressBlocks(text: string, stopToken?: string): unknown[] {
  const safeText = (text || 'Working…').slice(0, 2950);
  const blocks: unknown[] = [
    {
      type: 'section',
      text: { type: 'mrkdwn', text: safeText },
    },
  ];
  if (stopToken) {
    blocks.push({
      type: 'actions',
      elements: [
        {
          type: 'button',
          text: { type: 'plain_text', text: 'Stop' },
          style: 'danger',
          value: stopToken,
          action_id: 'tidehand_stop',
        },
      ],
    });
  }
  return blocks;
}

/**
 * Slack Socket Mode (over `ws`) + Web API channel driver with zero extra SDK
 * dependencies. When `appToken` (`xapp-...`) is configured, establishes a
 * full-duplex outbound Socket Mode connection behind NAT; when omitted,
 * degrades cleanly to outbound Web API mode.
 */
export class SlackChannelDriver implements ChannelDriver {
  readonly supportsStreamingEdit = true;
  readonly supportsStopButton = true;
  readonly supportsReactions = true;
  readonly supportsMedia = true;
  readonly maxOutboundMediaBytes = SLACK_MEDIA_MAX_BYTES;

  private botToken = '';
  private appToken = '';
  private botUserId = '';
  private readonly apiBase: string;
  private readonly fetchImpl: FetchFn;
  private readonly wsFactory: (url: string) => SlackSocketLike;
  private readonly mediaDownloadTimeoutMs: number;
  private readonly retry: ConnectionRetry;
  private readonly rateLimitSleepImpl?: (ms: number) => Promise<void>;
  private socket?: SlackSocketLike;
  private callbacks?: ChannelDriverCallbacks;
  private running = false;
  private generation = 0;

  constructor(
    private readonly channelId: string,
    options: SlackDriverOptions = {},
  ) {
    this.apiBase = (options.apiBase ?? 'https://slack.com/api').replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.wsFactory = options.wsFactory ?? ((url) => new WebSocket(url));
    this.mediaDownloadTimeoutMs = options.mediaDownloadTimeoutMs ?? SLACK_MEDIA_DOWNLOAD_TIMEOUT_MS;
    this.retry = new ConnectionRetry(options.retryBaseMs, options.retryMaxMs);
    this.rateLimitSleepImpl = options.rateLimitSleepImpl;
  }

  private async apiPost<T extends { ok?: boolean; error?: string }>(
    method: string,
    body: Record<string, unknown>,
    token = this.botToken,
  ): Promise<T> {
    const { res, data } = await fetchJsonWithRateLimitRetry<T>(
      this.fetchImpl,
      `${this.apiBase}/${method}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json; charset=utf-8',
        },
        body: JSON.stringify(body),
      },
      { sleep: this.rateLimitSleepImpl },
    );
    if (!res.ok || !data?.ok) {
      const errCode = data?.error ?? `http_${res.status}`;
      if (errCode === 'invalid_auth' || errCode === 'token_revoked' || errCode === 'not_authed') {
        throw new HostError('CHANNEL_INVALID_TOKEN', { detail: errCode });
      }
      throw new Error(data?.error ?? `Slack ${method} failed (${res.status})`);
    }
    return data;
  }

  async start(
    credentials: Record<string, string>,
    _config: { feishuDomain?: FeishuDomainKind },
    callbacks: ChannelDriverCallbacks,
  ): Promise<{ botIdentity?: ChannelBotIdentity }> {
    const botToken = (credentials.botToken ?? '').trim();
    const appToken = (credentials.appToken ?? '').trim();
    if (!botToken) {
      callbacks.onStatus('error', 'CHANNEL_CREDENTIAL_REQUIRED');
      throw new Error('Slack botToken is required');
    }
    await this.stop();
    this.botToken = botToken;
    this.appToken = appToken;
    this.callbacks = callbacks;
    this.running = true;
    this.retry.arm();

    const { res: authRes, data } = await fetchJsonWithRateLimitRetry<{
      ok?: boolean;
      user_id?: string;
      user?: string;
      bot_id?: string;
      error?: string;
    }>(
      this.fetchImpl,
      `${this.apiBase}/auth.test`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.botToken}`,
          'Content-Type': 'application/json; charset=utf-8',
        },
      },
      { sleep: this.rateLimitSleepImpl },
    );
    if (!authRes.ok || !data?.ok) {
      callbacks.onStatus('error', 'CHANNEL_AUTH_FAILED');
      throw new Error(data?.error ?? `Slack auth.test failed (${authRes.status})`);
    }
    this.botUserId = data.user_id ?? '';
    const botIdentity: ChannelBotIdentity = {
      id: data.bot_id ?? data.user_id ?? 'slack-bot',
      name: data.user ?? 'Slack Bot',
      username: data.user,
    };

    if (this.appToken) {
      callbacks.onStatus('connecting');
      const gen = ++this.generation;
      await this.connectSocketMode(gen);
    } else {
      callbacks.onStatus('connected');
    }

    return { botIdentity };
  }

  private async connectSocketMode(gen: number): Promise<void> {
    if (!this.running || this.generation !== gen || !this.appToken) return;
    const opened = await this.apiPost<{ ok?: boolean; url?: string; error?: string }>(
      'apps.connections.open',
      {},
      this.appToken,
    );
    if (!opened.url) {
      throw new HostError('CHANNEL_CONNECT_FAILED');
    }
    if (!this.running || this.generation !== gen) return;

    const ws = this.wsFactory(opened.url);
    this.socket = ws;

    ws.on('open', () => {
      if (this.generation !== gen || this.socket !== ws) return;
      this.retry.reset();
      this.callbacks?.onStatus('connected');
    });

    ws.on('message', (raw) => {
      if (this.generation !== gen || this.socket !== ws) return;
      const str = typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
      let envelope: SlackEnvelope;
      try {
        envelope = JSON.parse(str) as SlackEnvelope;
      } catch {
        return;
      }
      // Strictly ACK every Socket Mode envelope immediately (within Slack's 3-second deadline).
      if (envelope.envelope_id) {
        try {
          ws.send(JSON.stringify({ envelope_id: envelope.envelope_id }));
        } catch {
          // Best-effort ACK on closing socket.
        }
      }
      if (envelope.type === 'hello') {
        this.retry.reset();
        this.callbacks?.onStatus('connected');
        return;
      }
      if (envelope.type === 'disconnect') {
        try {
          ws.close(1000, envelope.reason ?? 'refresh_requested');
        } catch {
          // Ignore close errors during requested reconnect.
        }
        return;
      }
      if (envelope.type === 'events_api' && envelope.payload?.event) {
        void this.handleEventCallback(envelope.payload.event).catch(() => {
          // Best-effort inbound event dispatch.
        });
        return;
      }
      if (envelope.type === 'interactive' && envelope.payload) {
        void this.handleInteractivePayload(envelope.payload).catch(() => {
          // Best-effort interactive callback dispatch.
        });
      }
    });

    ws.on('close', () => {
      if (this.generation !== gen || this.socket !== ws) return;
      this.socket = undefined;
      if (!this.running) return;
      this.callbacks?.onStatus('connecting');
      this.scheduleSocketReconnect(gen);
    });

    ws.on('error', () => {
      if (this.generation !== gen || this.socket !== ws) return;
      this.callbacks?.onStatus('error', 'CHANNEL_NETWORK_ERROR');
    });
  }

  private scheduleSocketReconnect(gen: number): void {
    if (!this.running || this.generation !== gen) return;
    this.retry.schedule(() => {
      if (!this.running || this.generation !== gen) return;
      void this.connectSocketMode(gen).catch((error) => {
        if (!this.running || this.generation !== gen) return;
        const code = error instanceof HostError ? error.code : 'CHANNEL_NETWORK_ERROR';
        this.callbacks?.onStatus('error', code);
        if (code !== 'CHANNEL_INVALID_TOKEN') {
          this.scheduleSocketReconnect(gen);
        }
      });
    });
  }

  private async handleEventCallback(event: SlackEventPayload): Promise<void> {
    if (!event.channel || !event.ts) return;
    if (event.bot_id) return;
    if (!event.user || (this.botUserId && event.user === this.botUserId)) return;

    const isDm = event.type === 'message' && event.channel_type === 'im';
    const isMention = event.type === 'app_mention';
    if (!isDm && !isMention) return;
    if (event.subtype && event.subtype !== 'file_share') return;

    let cleanText = (event.text ?? '').trim();
    if (this.botUserId) {
      cleanText = cleanText.replace(new RegExp(`<@${this.botUserId}>`, 'giu'), '').trim();
    }

    const mediaRefs: InboundChannelMediaRef[] = [];
    for (const file of (event.files ?? []).slice(0, MAX_ATTACHMENTS_PER_MESSAGE)) {
      const downloadUrl = file.url_private_download ?? file.url_private;
      if (!downloadUrl) continue;
      const mimeType = typeof file.mimetype === 'string' ? file.mimetype.trim().toLowerCase() : undefined;
      const isImage = Boolean(mimeType?.startsWith('image/'));
      mediaRefs.push({
        kind: isImage ? 'image' : 'file',
        downloadUrl,
        fileKey: file.id,
        fileName: sanitizeSlackFileName(file.name, isImage ? 'image.png' : 'file'),
        ...(mimeType ? { mimeType } : {}),
        ...(typeof file.size === 'number' && Number.isFinite(file.size) ? { byteLength: file.size } : {}),
      });
    }

    if (!cleanText && mediaRefs.length === 0) return;

    await this.callbacks?.onMessage({
      channelId: this.channelId,
      platform: 'slack',
      messageId: event.ts,
      chatId: event.channel,
      chatType: isDm ? 'dm' : 'group',
      threadId: event.thread_ts || undefined,
      senderId: event.user,
      text: cleanText,
      mentionedBot: isDm || isMention,
      ...(mediaRefs.length > 0 ? { mediaRefs } : {}),
    });
  }

  private async handleInteractivePayload(payload: SlackInteractivePayload): Promise<void> {
    if (payload.type !== 'block_actions') return;
    const operatorUserId = payload.user?.id ?? '';
    const chatId = payload.channel?.id ?? '';
    const messageId = payload.message?.ts;
    const threadId = payload.message?.thread_ts;
    if (!operatorUserId || !chatId) return;

    for (const action of payload.actions ?? []) {
      const actionId = action.action_id ?? '';
      const value = action.value ?? '';
      if (actionId === 'tidehand_stop' && value) {
        await this.callbacks?.onStopAction?.({
          channelId: this.channelId,
          platform: 'slack',
          stopToken: value,
          operatorUserId,
          chatId,
          messageId,
          threadId,
          respondEphemeral: async (msg) => {
            await this.apiPost('chat.postEphemeral', {
              channel: chatId,
              user: operatorUserId,
              text: msg,
              ...(threadId ? { thread_ts: threadId } : {}),
            }).catch(() => {
              // Best-effort ephemeral feedback.
            });
          },
        });
        continue;
      }

      const match = /^(allow_session|allow|deny):([A-Za-z0-9_-]+)$/.exec(value);
      if (match) {
        await this.callbacks?.onAction({
          channelId: this.channelId,
          platform: 'slack',
          attentionId: match[2]!,
          decision: match[1] === 'deny' ? 'deny' : 'allow',
          ...(match[1] === 'allow_session' ? { rememberForSession: true } : {}),
          operatorUserId,
          chatId,
          messageId,
        });
      }
    }
  }

  triggerReconnect(): void {
    if (!this.running || !this.appToken) return;
    this.retry.cancel();
    this.retry.arm();
    const prev = this.socket;
    this.socket = undefined;
    const gen = ++this.generation;
    if (prev) {
      try {
        prev.close(1000, 'reconnect');
      } catch {
        // Ignore close errors on stale socket.
      }
    }
    this.callbacks?.onStatus('connecting');
    void this.connectSocketMode(gen).catch((error) => {
      if (!this.running || this.generation !== gen) return;
      const code = error instanceof HostError ? error.code : 'CHANNEL_NETWORK_ERROR';
      this.callbacks?.onStatus('error', code);
      if (code !== 'CHANNEL_INVALID_TOKEN') {
        this.scheduleSocketReconnect(gen);
      }
    });
  }

  async stop(): Promise<void> {
    this.running = false;
    this.generation += 1;
    this.retry.cancel();
    const ws = this.socket;
    this.socket = undefined;
    if (ws) {
      try {
        ws.close(1000, 'stopped');
      } catch {
        // Ignore close errors on stop.
      }
    }
    this.botToken = '';
    this.appToken = '';
    this.botUserId = '';
  }

  async sendText(
    chatId: string,
    text: string,
    replyToMessageId?: string,
    options?: { threadId?: string },
  ): Promise<{ messageId?: string }> {
    const parts = chunkChannelText(text, { maxChars: SLACK_TEXT_MAX_CHARS });
    const chunks = parts.length > 0 ? parts : [text];
    const threadTs = options?.threadId ?? replyToMessageId;
    let lastTs: string | undefined;
    for (const chunk of chunks) {
      const data = await this.apiPost<{ ok?: boolean; ts?: string; error?: string }>('chat.postMessage', {
        channel: chatId,
        text: chunk,
        ...(threadTs ? { thread_ts: threadTs } : {}),
      });
      lastTs = data.ts ?? lastTs;
    }
    return { messageId: lastTs };
  }

  async createProgressPost(
    chatId: string,
    text: string,
    options?: { replyToMessageId?: string; threadId?: string; stopToken?: string },
  ): Promise<ProgressPostHandle> {
    const safeText = (text || 'Working…').slice(0, SLACK_PROGRESS_MAX_CHARS);
    const threadTs = options?.threadId ?? options?.replyToMessageId;
    const data = await this.apiPost<{ ok?: boolean; ts?: string; error?: string }>('chat.postMessage', {
      channel: chatId,
      text: safeText,
      blocks: buildSlackProgressBlocks(safeText, options?.stopToken),
      ...(threadTs ? { thread_ts: threadTs } : {}),
    });
    return { messageId: data.ts };
  }

  async updateProgressPost(
    chatId: string,
    handle: ProgressPostHandle,
    text: string,
    options?: { stopToken?: string; final?: boolean },
  ): Promise<void> {
    if (!this.botToken || !handle.messageId) return;
    const safeText = (text || 'Done.').slice(0, SLACK_PROGRESS_MAX_CHARS);
    const isFinal = options?.final === true || !options?.stopToken;
    await this.apiPost('chat.update', {
      channel: chatId,
      ts: handle.messageId,
      text: safeText,
      blocks: isFinal ? [] : buildSlackProgressBlocks(safeText, options?.stopToken),
    });
  }

  async addReaction(chatId: string, messageId: string, kind: ChannelReactionKind): Promise<void> {
    if (!this.botToken || !messageId) return;
    const name = SLACK_REACTION_NAMES[kind];
    await this.apiPost('reactions.add', { channel: chatId, timestamp: messageId, name }).catch(() => {
      // Best-effort reaction (ignores already_reacted / missing scope).
    });
  }

  async removeReaction(chatId: string, messageId: string, kind: 'seen'): Promise<void> {
    if (!this.botToken || !messageId) return;
    const name = SLACK_REACTION_NAMES[kind];
    await this.apiPost('reactions.remove', { channel: chatId, timestamp: messageId, name }).catch(() => {
      // Best-effort reaction cleanup (ignores no_reaction).
    });
  }

  async sendMedia(
    chatId: string,
    media: OutboundChannelMedia,
    options?: { replyToMessageId?: string; threadId?: string },
  ): Promise<{ messageId?: string }> {
    if (!this.botToken) throw new HostError('CHANNEL_NOT_CONNECTED');
    if (!media?.bytes || media.bytes.byteLength === 0) {
      throw new HostError('INVALID_FIELD', { field: 'media' });
    }
    if (media.bytes.byteLength > SLACK_MEDIA_MAX_BYTES) {
      throw new HostError('CHANNEL_MEDIA_TOO_LARGE');
    }
    const fileName = sanitizeSlackFileName(media.fileName, media.kind === 'image' ? 'image.png' : 'attachment');
    const urlRes = await this.fetchImpl(`${this.apiBase}/files.getUploadURLExternal`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.botToken}`,
        'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
      },
      body: new URLSearchParams({
        filename: fileName,
        length: String(media.bytes.byteLength),
      }).toString(),
    });
    const urlData = await readJsonBodySafe<{ ok?: boolean; upload_url?: string; file_id?: string; error?: string }>(
      urlRes,
    );
    if (!urlRes.ok || !urlData?.ok || !urlData.upload_url || !urlData.file_id) {
      throw new Error(urlData?.error ?? `Slack getUploadURLExternal failed (${urlRes.status})`);
    }

    // Upload raw bytes directly to Slack's signed external upload URL without sending bot Authorization headers.
    const uploadRes = await this.fetchImpl(urlData.upload_url, {
      method: 'POST',
      headers: { 'Content-Type': media.mimeType || 'application/octet-stream' },
      body: new Uint8Array(media.bytes),
    });
    if (!uploadRes.ok) {
      throw new Error(`Slack file upload failed (${uploadRes.status})`);
    }

    const threadTs = options?.threadId ?? options?.replyToMessageId;
    await this.apiPost('files.completeUploadExternal', {
      files: [{ id: urlData.file_id, title: fileName }],
      channel_id: chatId,
      ...(threadTs ? { thread_ts: threadTs } : {}),
    });
    return { messageId: urlData.file_id };
  }

  async downloadInboundMedia(refs: InboundChannelMediaRef[]): Promise<DownloadedInboundMediaResult[]> {
    const capped = refs.slice(0, MAX_ATTACHMENTS_PER_MESSAGE);
    if (!this.botToken) {
      return capped.map((ref) => ({ ok: false, errorCode: 'CHANNEL_NOT_CONNECTED', fileName: ref.fileName }));
    }
    const results: DownloadedInboundMediaResult[] = [];
    for (const ref of capped) {
      const fileName = sanitizeSlackFileName(ref.fileName, ref.kind === 'image' ? 'image.png' : 'file');
      const downloadUrl = typeof ref.downloadUrl === 'string' ? ref.downloadUrl.trim() : '';
      if (!downloadUrl || !isAllowedSlackMediaUrl(downloadUrl, this.apiBase)) {
        results.push({ ok: false, errorCode: 'SLACK_MEDIA_INVALID_URL', fileName });
        continue;
      }
      if (typeof ref.byteLength === 'number' && ref.byteLength > SLACK_MEDIA_MAX_BYTES) {
        results.push({ ok: false, errorCode: 'SLACK_MEDIA_TOO_LARGE', fileName });
        continue;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.mediaDownloadTimeoutMs);
      timer.unref?.();
      try {
        const res = await this.fetchImpl(downloadUrl, {
          method: 'GET',
          headers: { Authorization: `Bearer ${this.botToken}` },
          // Reject redirects so bot Authorization headers can never leak off-origin.
          redirect: 'error',
          signal: controller.signal,
        });
        if (!res.ok) {
          await res.body?.cancel().catch(() => {
            // Best-effort cancel of failed media response.
          });
          results.push({ ok: false, errorCode: 'SLACK_MEDIA_DOWNLOAD_FAILED', fileName });
          continue;
        }
        const payload = await readBoundedSlackResponse(res, SLACK_MEDIA_MAX_BYTES, controller.signal);
        if (!payload.ok) {
          results.push({ ok: false, errorCode: payload.errorCode, fileName });
          continue;
        }
        const mimeType = inferSlackMimeType(ref.mimeType, res.headers.get('content-type'), fileName);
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
          errorCode: controller.signal.aborted ? 'SLACK_MEDIA_TIMEOUT' : 'SLACK_MEDIA_DOWNLOAD_FAILED',
          fileName,
        });
      } finally {
        clearTimeout(timer);
      }
    }
    return results;
  }

  async sendApprovalCard(
    chatId: string,
    spec: ApprovalCardSpec,
    options?: { threadId?: string },
  ): Promise<{ messageId?: string }> {
    const safe = normalizeImApprovalCardSpec('slack', spec);
    const data = await this.apiPost<{ ok?: boolean; ts?: string; error?: string }>('chat.postMessage', {
      channel: chatId,
      text: `[Approval] ${safe.title} (${safe.executorName}): ${safe.summary}`,
      ...(options?.threadId ? { thread_ts: options.threadId } : {}),
      blocks: [
        {
          type: 'section',
          text: {
            type: 'mrkdwn',
            text: `*${safe.title}*\n_BOT: ${safe.executorName}${safe.sourceLabel ? ` · ${safe.sourceLabel}` : ''}_\n${safe.summary}`,
          },
        },
        {
          type: 'actions',
          elements: [
            ...(safe.allowDisabled
              ? []
              : [
                  {
                    type: 'button',
                    text: { type: 'plain_text', text: 'Allow' },
                    style: 'primary',
                    value: `allow:${safe.attentionId}`,
                    action_id: 'tidehand_allow',
                  },
                  ...(safe.sessionApprovalEligible
                    ? [
                        {
                          type: 'button',
                          text: { type: 'plain_text', text: 'Allow for session' },
                          value: `allow_session:${safe.attentionId}`,
                          action_id: 'tidehand_allow_session',
                        },
                      ]
                    : []),
                ]),
            {
              type: 'button',
              text: { type: 'plain_text', text: safe.allowDisabled ? 'Decline' : 'Deny' },
              style: 'danger',
              value: `deny:${safe.attentionId}`,
              action_id: 'tidehand_deny',
            },
          ],
        },
      ],
    });
    return { messageId: data.ts };
  }

  async updateApprovalResult(
    chatId: string,
    messageId: string,
    resolved: 'approved' | 'denied' | 'expired',
  ): Promise<void> {
    if (!this.botToken) return;
    const label = resolved === 'approved' ? 'Approved' : resolved === 'denied' ? 'Declined' : 'Expired';
    await this.apiPost('chat.update', {
      channel: chatId,
      ts: messageId,
      text: `[Approval ${label}]`,
      blocks: [
        {
          type: 'section',
          text: { type: 'mrkdwn', text: `*Approval ${label}*` },
        },
      ],
    }).catch(() => {
      // Best-effort approval card finalization.
    });
  }
}
