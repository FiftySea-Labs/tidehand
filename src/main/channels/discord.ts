import { extname } from 'node:path';
import WebSocket from 'ws';
import { MAX_ATTACHMENTS_PER_MESSAGE } from '../../shared/attachments';
import { HostError } from '../../shared/host';
import { fetchJsonWithRateLimitRetry } from './http-retry';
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

export const DISCORD_MEDIA_MAX_OUTBOUND_BYTES = 25 * 1024 * 1024;
export const DISCORD_MEDIA_MAX_INBOUND_BYTES = 20 * 1024 * 1024;
export const DISCORD_MEDIA_DOWNLOAD_TIMEOUT_MS = 30_000;
const DISCORD_TEXT_MAX_CHARS = 1900;

// Discord Gateway Intents:
// Guilds (1 << 0) | GuildMessages (1 << 9) | DirectMessages (1 << 12) | MessageContent (1 << 15)
const DISCORD_INTENTS_FULL = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15);
const DISCORD_INTENTS_FALLBACK = (1 << 0) | (1 << 9) | (1 << 12);

const DISCORD_REACTION_EMOJIS: Readonly<Record<ChannelReactionKind, string>> = {
  seen: '👀',
  done: '✅',
  stopped: '⏹️',
  failed: '❌',
};

type FetchFn = typeof fetch;

export interface DiscordSocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  terminate?(): void;
  on(event: 'open', listener: () => void): unknown;
  on(event: 'message', listener: (data: unknown) => void): unknown;
  on(event: 'close', listener: (code: number, reason: Buffer) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
}

export interface DiscordDriverOptions {
  apiBase?: string;
  fetchImpl?: FetchFn;
  wsFactory?: (url: string) => DiscordSocketLike;
  mediaDownloadTimeoutMs?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  heartbeatJitterFactor?: number;
  rateLimitSleepImpl?: (ms: number) => Promise<void>;
}

interface DiscordGatewayPayload {
  op: number;
  d: unknown;
  s?: number | null;
  t?: string | null;
}

interface DiscordAttachment {
  id?: string;
  filename?: string;
  content_type?: string;
  size?: number;
  url?: string;
}

interface DiscordMessageCreate {
  id?: string;
  channel_id?: string;
  guild_id?: string;
  content?: string;
  author?: { id?: string; username?: string; global_name?: string; bot?: boolean };
  mentions?: Array<{ id?: string }>;
  thread?: { id?: string };
  attachments?: DiscordAttachment[];
}

interface DiscordInteractionCreate {
  id?: string;
  application_id?: string;
  type?: number;
  token?: string;
  channel_id?: string;
  message?: { id?: string };
  member?: { user?: { id?: string; username?: string } };
  user?: { id?: string; username?: string };
  data?: { custom_id?: string; component_type?: number };
}

function isAllowedDiscordMediaUrl(rawUrl: string, apiBase: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) return false;
    const apiOrigin = new URL(apiBase).origin;
    if (parsed.origin === apiOrigin) return true;
    if (parsed.protocol !== 'https:') return false;
    if (parsed.port && parsed.port !== '443') return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'cdn.discordapp.com' ||
      host === 'media.discordapp.net' ||
      host === 'attachments.discordapp.net' ||
      host.endsWith('.discordapp.com') ||
      host.endsWith('.discordapp.net')
    );
  } catch {
    return false;
  }
}

function sanitizeDiscordFileName(raw: string | undefined, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw
    .replace(/[\u0000-\u001f\u007f]/gu, '')
    .split(/[/\\]+/)
    .pop()
    ?.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..') return fallback;
  return trimmed.slice(0, 180);
}

function inferDiscordMimeType(refMime: string | undefined, headerMime: string | null, fileName: string): string {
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

async function readBoundedDiscordResponse(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<{ ok: true; bytes: Buffer } | { ok: false; errorCode: string }> {
  if (signal.aborted) return { ok: false, errorCode: 'DISCORD_MEDIA_TIMEOUT' };
  const rawLength = response.headers.get('content-length');
  const contentLength = rawLength !== null ? Number(rawLength) : NaN;
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel().catch(() => {
      // Best-effort cancel of oversized response.
    });
    return { ok: false, errorCode: 'DISCORD_MEDIA_TOO_LARGE' };
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) return { ok: false, errorCode: 'DISCORD_MEDIA_TOO_LARGE' };
    if (buf.byteLength === 0) return { ok: false, errorCode: 'DISCORD_MEDIA_DOWNLOAD_FAILED' };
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
        return { ok: false, errorCode: 'DISCORD_MEDIA_TIMEOUT' };
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {
          // Best-effort cancel on byte cap exceeded.
        });
        return { ok: false, errorCode: 'DISCORD_MEDIA_TOO_LARGE' };
      }
      chunks.push(Buffer.from(value));
    }
  } catch {
    if (signal.aborted) return { ok: false, errorCode: 'DISCORD_MEDIA_TIMEOUT' };
    return { ok: false, errorCode: 'DISCORD_MEDIA_DOWNLOAD_FAILED' };
  }
  if (total === 0) return { ok: false, errorCode: 'DISCORD_MEDIA_DOWNLOAD_FAILED' };
  return { ok: true, bytes: Buffer.concat(chunks, total) };
}

function appendGatewayQuery(baseUrl: string): string {
  const clean = baseUrl.replace(/\/+$/, '');
  return clean.includes('?') ? `${clean}&v=10&encoding=json` : `${clean}/?v=10&encoding=json`;
}

/**
 * Discord Gateway v10 (over `ws`) + REST v10 channel driver using zero extra
 * SDK dependencies. Reuses the existing single `botToken` for full-duplex
 * messaging, interactive components, streaming progress edits, reactions, and
 * bidirectional media behind NAT.
 */
export class DiscordChannelDriver implements ChannelDriver {
  readonly supportsStreamingEdit = true;
  readonly supportsStopButton = true;
  readonly supportsReactions = true;
  readonly supportsMedia = true;
  readonly maxOutboundMediaBytes = DISCORD_MEDIA_MAX_OUTBOUND_BYTES;

  private botToken = '';
  private bot?: ChannelBotIdentity;
  private readonly apiBase: string;
  private readonly fetchImpl: FetchFn;
  private readonly wsFactory: (url: string) => DiscordSocketLike;
  private readonly mediaDownloadTimeoutMs: number;
  private readonly retry: ConnectionRetry;
  private readonly heartbeatJitterFactor?: number;
  private readonly rateLimitSleepImpl?: (ms: number) => Promise<void>;
  private callbacks?: ChannelDriverCallbacks;
  private socket?: DiscordSocketLike;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private initialHeartbeatTimer?: ReturnType<typeof setTimeout>;
  private heartbeatAcked = true;
  private seq: number | null = null;
  private sessionId?: string;
  private resumeGatewayUrl?: string;
  private gatewayUrl?: string;
  private intents = DISCORD_INTENTS_FULL;
  private running = false;
  private generation = 0;

  constructor(
    private readonly channelId: string,
    options: DiscordDriverOptions = {},
  ) {
    this.apiBase = (options.apiBase ?? 'https://discord.com/api/v10').replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.wsFactory = options.wsFactory ?? ((url) => new WebSocket(url));
    this.mediaDownloadTimeoutMs = options.mediaDownloadTimeoutMs ?? DISCORD_MEDIA_DOWNLOAD_TIMEOUT_MS;
    this.retry = new ConnectionRetry(options.retryBaseMs, options.retryMaxMs);
    this.heartbeatJitterFactor = options.heartbeatJitterFactor;
    this.rateLimitSleepImpl = options.rateLimitSleepImpl;
  }

  private restRequest<T = Record<string, unknown>>(
    path: string,
    initOrFactory: RequestInit | (() => RequestInit),
  ): Promise<{ res: Response; data: T | null }> {
    return fetchJsonWithRateLimitRetry<T>(this.fetchImpl, `${this.apiBase}${path}`, initOrFactory, {
      sleep: this.rateLimitSleepImpl,
    });
  }

  private clearHeartbeat(): void {
    if (this.initialHeartbeatTimer) {
      clearTimeout(this.initialHeartbeatTimer);
      this.initialHeartbeatTimer = undefined;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  private clearSession(): void {
    this.sessionId = undefined;
    this.resumeGatewayUrl = undefined;
    this.seq = null;
  }

  async start(
    credentials: Record<string, string>,
    _config: { feishuDomain?: FeishuDomainKind },
    callbacks: ChannelDriverCallbacks,
  ): Promise<{ botIdentity?: ChannelBotIdentity }> {
    const token = (credentials.botToken ?? '').trim();
    if (!token) {
      callbacks.onStatus('error', 'CHANNEL_CREDENTIAL_REQUIRED');
      throw new Error('Discord botToken is required');
    }
    await this.stop();
    this.botToken = token;
    this.callbacks = callbacks;
    this.running = true;
    this.intents = DISCORD_INTENTS_FULL;
    this.retry.arm();

    const { res, data } = await this.restRequest<{ id?: string; username?: string; global_name?: string }>(
      '/users/@me',
      {
        method: 'GET',
        headers: { Authorization: `Bot ${this.botToken}` },
      },
    );
    if (!res.ok || !data?.id) {
      const code = res.status === 401 ? 'CHANNEL_INVALID_TOKEN' : 'CHANNEL_AUTH_FAILED';
      callbacks.onStatus('error', code);
      throw new HostError(code);
    }
    this.bot = {
      id: data.id,
      name: data.global_name ?? data.username ?? 'Discord Bot',
      username: data.username,
    };

    // Query Discord Gateway URL; if a minimal REST-only test mock omits `url`, stay connected in REST mode.
    try {
      const { res: gwRes, data: gwData } = await this.restRequest<{ url?: string }>('/gateway/bot', {
        method: 'GET',
        headers: { Authorization: `Bot ${this.botToken}` },
      });
      if (gwRes.status === 401) {
        callbacks.onStatus('error', 'CHANNEL_INVALID_TOKEN');
        throw new HostError('CHANNEL_INVALID_TOKEN');
      }
      if (gwRes.ok) {
        if (typeof gwData?.url === 'string' && /^wss?:\/\//iu.test(gwData.url.trim())) {
          this.gatewayUrl = gwData.url.trim();
          callbacks.onStatus('connecting');
          const gen = ++this.generation;
          this.openGatewaySocket(gen);
          return { botIdentity: this.bot };
        }
      }
    } catch (error) {
      if (error instanceof HostError && error.code === 'CHANNEL_INVALID_TOKEN') {
        throw error;
      }
      // Best-effort gateway discovery fallback.
    }

    callbacks.onStatus('connected');
    return { botIdentity: this.bot };
  }

  private openGatewaySocket(gen: number): void {
    if (!this.running || this.generation !== gen) return;
    const baseUrl = this.sessionId && this.resumeGatewayUrl ? this.resumeGatewayUrl : this.gatewayUrl;
    if (!baseUrl) return;

    this.clearHeartbeat();
    this.heartbeatAcked = true;
    const ws = this.wsFactory(appendGatewayQuery(baseUrl));
    this.socket = ws;

    ws.on('message', (raw) => {
      if (this.generation !== gen || this.socket !== ws) return;
      const str = typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
      let payload: DiscordGatewayPayload;
      try {
        payload = JSON.parse(str) as DiscordGatewayPayload;
      } catch {
        return;
      }
      if (typeof payload.s === 'number') {
        this.seq = payload.s;
      }

      switch (payload.op) {
        case 10: {
          // Hello: start jittered heartbeat loop and Identify or Resume.
          const hello = payload.d as { heartbeat_interval?: number } | null;
          const intervalMs = Math.max(50, Number(hello?.heartbeat_interval ?? 41_250));
          this.startHeartbeatLoop(ws, gen, intervalMs);
          try {
            if (this.sessionId && this.seq !== null) {
              ws.send(
                JSON.stringify({
                  op: 6,
                  d: {
                    token: this.botToken,
                    session_id: this.sessionId,
                    seq: this.seq,
                  },
                }),
              );
            } else {
              ws.send(
                JSON.stringify({
                  op: 2,
                  d: {
                    token: this.botToken,
                    intents: this.intents,
                    properties: {
                      os: process.platform,
                      browser: 'TideHand',
                      device: 'TideHand',
                    },
                  },
                }),
              );
            }
          } catch {
            // Socket closed before Identify/Resume could be sent; close handler triggers reconnect.
          }
          break;
        }
        case 1: {
          // Immediate heartbeat request from Discord.
          try {
            ws.send(JSON.stringify({ op: 1, d: this.seq }));
          } catch {
            // Socket closed before immediate heartbeat reply could be sent.
          }
          break;
        }
        case 11: {
          this.heartbeatAcked = true;
          break;
        }
        case 7: {
          // Reconnect requested by Discord Gateway (preserve session for Resume).
          try {
            ws.close(4000, 'reconnect');
          } catch {
            // Ignore close errors during reconnect.
          }
          break;
        }
        case 9: {
          // Invalid Session: d === true means resumable; d === false requires fresh Identify.
          if (payload.d !== true) {
            this.clearSession();
          }
          try {
            ws.close(4000, 'invalid_session');
          } catch {
            // Ignore close errors on invalid session.
          }
          break;
        }
        case 0: {
          void this.handleDispatch(payload.t ?? '', payload.d).catch(() => {
            // Best-effort gateway dispatch handling.
          });
          break;
        }
        default:
          break;
      }
    });

    ws.on('close', (code) => {
      if (this.generation !== gen || this.socket !== ws) return;
      this.clearHeartbeat();
      this.socket = undefined;
      if (!this.running) return;

      if (code === 4004) {
        // Authentication failed: fatal token error.
        this.running = false;
        this.callbacks?.onStatus('error', 'CHANNEL_INVALID_TOKEN');
        return;
      }
      if (code === 4010 || code === 4011 || code === 4012 || code === 4013) {
        // Fatal Discord Gateway configuration/intent error: stop reconnecting.
        this.running = false;
        this.clearSession();
        this.callbacks?.onStatus('error', code === 4013 ? 'CHANNEL_INTENT_DISALLOWED' : 'CHANNEL_CONFIG_ERROR');
        return;
      }
      if (code === 4014) {
        // Disallowed intents: gracefully downgrade by dropping MessageContent intent once.
        if (this.intents !== DISCORD_INTENTS_FALLBACK) {
          this.intents = DISCORD_INTENTS_FALLBACK;
          this.clearSession();
          this.callbacks?.onStatus('connecting', 'DISCORD_MESSAGE_CONTENT_INTENT_DISABLED');
          this.scheduleReconnect(gen);
          return;
        }
        this.running = false;
        this.callbacks?.onStatus('error', 'CHANNEL_INTENT_DISALLOWED');
        return;
      }
      if (code === 4007 || code === 4009) {
        this.clearSession();
      }
      this.callbacks?.onStatus('connecting');
      this.scheduleReconnect(gen);
    });

    ws.on('error', () => {
      if (this.generation !== gen || this.socket !== ws) return;
      this.callbacks?.onStatus('error', 'CHANNEL_NETWORK_ERROR');
    });
  }

  private startHeartbeatLoop(ws: DiscordSocketLike, gen: number, intervalMs: number): void {
    this.clearHeartbeat();
    this.heartbeatAcked = true;
    const sendBeat = () => {
      if (!this.running || this.generation !== gen || this.socket !== ws) return;
      if (!this.heartbeatAcked) {
        // Zombie connection detected: force-terminate TCP socket before falling back to close.
        try {
          if (typeof ws.terminate === 'function') {
            ws.terminate();
          } else {
            ws.close(4000, 'heartbeat_timeout');
          }
        } catch {
          try {
            ws.close(4000, 'heartbeat_timeout');
          } catch {
            // Ignore close errors on zombie socket.
          }
        }
        return;
      }
      this.heartbeatAcked = false;
      try {
        ws.send(JSON.stringify({ op: 1, d: this.seq }));
      } catch {
        // Best-effort heartbeat send.
      }
    };
    const jitter = this.heartbeatJitterFactor ?? Math.random();
    const initialDelay = Math.max(10, Math.round(intervalMs * jitter));
    this.initialHeartbeatTimer = setTimeout(() => {
      this.initialHeartbeatTimer = undefined;
      sendBeat();
      this.heartbeatTimer = setInterval(sendBeat, intervalMs);
      this.heartbeatTimer.unref?.();
    }, initialDelay);
    this.initialHeartbeatTimer.unref?.();
  }

  private scheduleReconnect(gen: number): void {
    if (!this.running || this.generation !== gen) return;
    this.retry.schedule(() => {
      if (!this.running || this.generation !== gen) return;
      this.openGatewaySocket(gen);
    });
  }

  private async handleDispatch(eventName: string, data: unknown): Promise<void> {
    if (eventName === 'READY') {
      const ready = data as {
        session_id?: string;
        resume_gateway_url?: string;
        user?: { id?: string; username?: string; global_name?: string };
      };
      if (ready.session_id) this.sessionId = ready.session_id;
      if (ready.resume_gateway_url) this.resumeGatewayUrl = ready.resume_gateway_url;
      if (ready.user?.id) {
        this.bot = {
          id: ready.user.id,
          name: ready.user.global_name ?? ready.user.username ?? 'Discord Bot',
          username: ready.user.username,
        };
      }
      this.retry.reset();
      this.callbacks?.onStatus('connected');
      return;
    }

    if (eventName === 'RESUMED') {
      this.retry.reset();
      this.callbacks?.onStatus('connected');
      return;
    }

    if (eventName === 'MESSAGE_CREATE') {
      const msg = data as DiscordMessageCreate;
      if (!msg?.id || !msg.channel_id || !msg.author?.id) return;
      if (msg.author.bot === true || msg.author.id === this.bot?.id) return;

      const isGroup = Boolean(msg.guild_id);
      const rawText = (msg.content ?? '').trim();
      const botId = this.bot?.id ?? '';
      const mentionedBot =
        !isGroup ||
        Boolean(msg.mentions?.some((m) => m.id === botId)) ||
        (Boolean(botId) && new RegExp(`<@!?${botId}>`, 'u').test(rawText));
      const cleanText = botId ? rawText.replace(new RegExp(`<@!?${botId}>`, 'gu'), '').trim() : rawText;

      const mediaRefs: InboundChannelMediaRef[] = [];
      for (const att of (msg.attachments ?? []).slice(0, MAX_ATTACHMENTS_PER_MESSAGE)) {
        if (!att.url) continue;
        const mimeType =
          typeof att.content_type === 'string' ? att.content_type.split(';')[0]?.trim().toLowerCase() : undefined;
        const isImage = Boolean(mimeType?.startsWith('image/'));
        mediaRefs.push({
          kind: isImage ? 'image' : 'file',
          downloadUrl: att.url,
          fileKey: att.id,
          fileName: sanitizeDiscordFileName(att.filename, isImage ? 'image.png' : 'attachment'),
          ...(mimeType ? { mimeType } : {}),
          ...(typeof att.size === 'number' && Number.isFinite(att.size) ? { byteLength: att.size } : {}),
        });
      }

      if (!cleanText && mediaRefs.length === 0) return;

      await this.callbacks?.onMessage({
        channelId: this.channelId,
        platform: 'discord',
        messageId: msg.id,
        chatId: msg.channel_id,
        chatType: isGroup ? 'group' : 'dm',
        threadId: msg.thread?.id || undefined,
        senderId: msg.author.id,
        senderName: msg.author.global_name ?? msg.author.username,
        text: cleanText,
        mentionedBot,
        ...(mediaRefs.length > 0 ? { mediaRefs } : {}),
      });
      return;
    }

    if (eventName === 'INTERACTION_CREATE') {
      const interaction = data as DiscordInteractionCreate;
      if (interaction.type !== 3 || !interaction.id || !interaction.token) return;
      const customId = interaction.data?.custom_id ?? '';
      const operatorUserId = interaction.member?.user?.id ?? interaction.user?.id ?? '';
      const chatId = interaction.channel_id ?? '';
      const messageId = interaction.message?.id;
      if (!operatorUserId || !chatId) return;

      const ackCallback = async (body: Record<string, unknown>) => {
        await this.fetchImpl(
          `${this.apiBase}/interactions/${encodeURIComponent(interaction.id!)}/${encodeURIComponent(interaction.token!)}/callback`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          },
        ).catch(() => {
          // Best-effort interaction ACK.
        });
      };

      const stopMatch = /^tidehand:stop:([A-Za-z0-9_-]{8,128})$/.exec(customId);
      if (stopMatch) {
        let responded = false;
        const respondOnce = async (msg: string) => {
          if (responded) return;
          responded = true;
          await ackCallback({
            type: 4,
            data: { content: msg, flags: 64 },
          });
        };
        // Safety fallback so Discord always gets a callback within its 3-second deadline.
        const ackDeadline = setTimeout(() => {
          if (!responded) {
            responded = true;
            void ackCallback({ type: 6 });
          }
        }, 2000);
        ackDeadline.unref?.();
        try {
          await this.callbacks?.onStopAction?.({
            channelId: this.channelId,
            platform: 'discord',
            stopToken: stopMatch[1]!,
            operatorUserId,
            chatId,
            messageId,
            respondEphemeral: respondOnce,
          });
        } finally {
          clearTimeout(ackDeadline);
        }
        if (!responded) {
          responded = true;
          await ackCallback({ type: 6 });
        }
        return;
      }

      const approvalMatch = /^tidehand:(allow_session|allow|deny):([A-Za-z0-9_-]+)$/.exec(customId);
      if (approvalMatch) {
        // Strictly acknowledge within 3s using DEFERRED_UPDATE_MESSAGE (type: 6).
        await ackCallback({ type: 6 });
        await this.callbacks?.onAction({
          channelId: this.channelId,
          platform: 'discord',
          decision: approvalMatch[1] === 'deny' ? 'deny' : 'allow',
          ...(approvalMatch[1] === 'allow_session' ? { rememberForSession: true } : {}),
          attentionId: approvalMatch[2]!,
          operatorUserId,
          chatId,
          messageId,
        });
      }
    }
  }

  triggerReconnect(): void {
    if (!this.running || !this.gatewayUrl) return;
    this.retry.cancel();
    this.retry.arm();
    this.clearHeartbeat();
    const prev = this.socket;
    this.socket = undefined;
    const gen = ++this.generation;
    if (prev) {
      try {
        prev.close(4000, 'reconnect');
      } catch {
        // Ignore close errors on stale socket.
      }
    }
    this.callbacks?.onStatus('connecting');
    this.openGatewaySocket(gen);
  }

  async stop(): Promise<void> {
    this.running = false;
    this.generation += 1;
    this.retry.cancel();
    this.clearHeartbeat();
    const ws = this.socket;
    this.socket = undefined;
    if (ws) {
      try {
        ws.close(1000, 'stopped');
      } catch {
        // Ignore close errors on stop.
      }
    }
    this.clearSession();
    this.gatewayUrl = undefined;
    this.botToken = '';
  }

  async sendText(
    chatId: string,
    text: string,
    replyToMessageId?: string,
    options?: { threadId?: string },
  ): Promise<{ messageId?: string }> {
    const targetChannelId = options?.threadId || chatId;
    const parts = chunkChannelText(text, { maxChars: DISCORD_TEXT_MAX_CHARS });
    const chunks = parts.length > 0 ? parts : [text.slice(0, DISCORD_TEXT_MAX_CHARS)];
    let lastId: string | undefined;
    for (const chunk of chunks) {
      const { res, data } = await this.restRequest<{ id?: string }>(
        `/channels/${encodeURIComponent(targetChannelId)}/messages`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bot ${this.botToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            content: chunk,
            ...(replyToMessageId && !lastId && !options?.threadId
              ? { message_reference: { message_id: replyToMessageId } }
              : {}),
          }),
        },
      );
      if (!res.ok) throw new Error(`Discord send failed (${res.status})`);
      lastId = data?.id;
    }
    return { messageId: lastId };
  }

  async createProgressPost(
    chatId: string,
    text: string,
    options?: { replyToMessageId?: string; inboundMessageId?: string; threadId?: string; stopToken?: string },
  ): Promise<ProgressPostHandle> {
    const targetChannelId = options?.threadId || chatId;
    const { res, data } = await this.restRequest<{ id?: string }>(
      `/channels/${encodeURIComponent(targetChannelId)}/messages`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bot ${this.botToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          content: (text || 'Working…').slice(0, DISCORD_TEXT_MAX_CHARS),
          ...(options?.replyToMessageId && !options?.threadId
            ? { message_reference: { message_id: options.replyToMessageId } }
            : {}),
          ...(options?.stopToken
            ? {
                components: [
                  {
                    type: 1,
                    components: [{ type: 2, style: 4, label: 'Stop', custom_id: `tidehand:stop:${options.stopToken}` }],
                  },
                ],
              }
            : {}),
        }),
      },
    );
    if (!res.ok) throw new Error(`Discord progress post failed (${res.status})`);
    return {
      messageId: data?.id,
      ...(options?.threadId ? { threadId: options.threadId } : {}),
    };
  }

  async updateProgressPost(
    chatId: string,
    handle: ProgressPostHandle,
    text: string,
    options?: { stopToken?: string; final?: boolean; threadId?: string },
  ): Promise<void> {
    if (!this.botToken || !handle.messageId) return;
    const targetChannelId = handle.threadId || options?.threadId || chatId;
    const isFinal = options?.final === true || !options?.stopToken;
    const { res } = await this.restRequest(
      `/channels/${encodeURIComponent(targetChannelId)}/messages/${encodeURIComponent(handle.messageId)}`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bot ${this.botToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          content: (text || 'Done.').slice(0, DISCORD_TEXT_MAX_CHARS),
          components: isFinal
            ? []
            : [
                {
                  type: 1,
                  components: [{ type: 2, style: 4, label: 'Stop', custom_id: `tidehand:stop:${options!.stopToken}` }],
                },
              ],
        }),
      },
    );
    if (!res.ok) throw new Error(`Discord progress edit failed (${res.status})`);
  }

  async addReaction(chatId: string, messageId: string, kind: ChannelReactionKind): Promise<void> {
    if (!this.botToken || !messageId) return;
    const emoji = encodeURIComponent(DISCORD_REACTION_EMOJIS[kind]);
    await this.fetchImpl(
      `${this.apiBase}/channels/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}/reactions/${emoji}/@me`,
      {
        method: 'PUT',
        headers: { Authorization: `Bot ${this.botToken}` },
      },
    ).catch(() => {
      // Best-effort reaction update.
    });
  }

  async removeReaction(chatId: string, messageId: string, kind: 'seen'): Promise<void> {
    if (!this.botToken || !messageId) return;
    const emoji = encodeURIComponent(DISCORD_REACTION_EMOJIS[kind]);
    await this.fetchImpl(
      `${this.apiBase}/channels/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}/reactions/${emoji}/@me`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bot ${this.botToken}` },
      },
    ).catch(() => {
      // Best-effort reaction removal.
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
    if (media.bytes.byteLength > DISCORD_MEDIA_MAX_OUTBOUND_BYTES) {
      throw new HostError('CHANNEL_MEDIA_TOO_LARGE');
    }
    const targetChannelId = options?.threadId || chatId;
    const fileName = sanitizeDiscordFileName(media.fileName, media.kind === 'image' ? 'image.png' : 'attachment');
    const mimeType = inferDiscordMimeType(media.mimeType, null, fileName);
    const payload: Record<string, unknown> = {
      attachments: [{ id: 0, filename: fileName }],
      ...(options?.replyToMessageId && !options?.threadId
        ? { message_reference: { message_id: options.replyToMessageId } }
        : {}),
    };
    const { res, data } = await this.restRequest<{ id?: string }>(
      `/channels/${encodeURIComponent(targetChannelId)}/messages`,
      () => {
        const form = new FormData();
        form.set('payload_json', JSON.stringify(payload));
        form.set('files[0]', new Blob([new Uint8Array(media.bytes)], { type: mimeType }), fileName);
        return {
          method: 'POST',
          headers: { Authorization: `Bot ${this.botToken}` },
          body: form,
        };
      },
    );
    if (!res.ok) throw new Error(`Discord media send failed (${res.status})`);
    return { messageId: data?.id };
  }

  async downloadInboundMedia(refs: InboundChannelMediaRef[]): Promise<DownloadedInboundMediaResult[]> {
    const capped = refs.slice(0, MAX_ATTACHMENTS_PER_MESSAGE);
    const results: DownloadedInboundMediaResult[] = [];
    for (const ref of capped) {
      const fileName = sanitizeDiscordFileName(ref.fileName, ref.kind === 'image' ? 'image.png' : 'attachment');
      const downloadUrl = typeof ref.downloadUrl === 'string' ? ref.downloadUrl.trim() : '';
      if (!downloadUrl || !isAllowedDiscordMediaUrl(downloadUrl, this.apiBase)) {
        results.push({ ok: false, errorCode: 'DISCORD_MEDIA_INVALID_URL', fileName });
        continue;
      }
      if (typeof ref.byteLength === 'number' && ref.byteLength > DISCORD_MEDIA_MAX_INBOUND_BYTES) {
        results.push({ ok: false, errorCode: 'DISCORD_MEDIA_TOO_LARGE', fileName });
        continue;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.mediaDownloadTimeoutMs);
      timer.unref?.();
      try {
        const res = await this.fetchImpl(downloadUrl, {
          method: 'GET',
          redirect: 'error',
          signal: controller.signal,
        });
        if (!res.ok) {
          await res.body?.cancel().catch(() => {
            // Best-effort cancel of failed media response.
          });
          results.push({ ok: false, errorCode: 'DISCORD_MEDIA_DOWNLOAD_FAILED', fileName });
          continue;
        }
        const payload = await readBoundedDiscordResponse(res, DISCORD_MEDIA_MAX_INBOUND_BYTES, controller.signal);
        if (!payload.ok) {
          results.push({ ok: false, errorCode: payload.errorCode, fileName });
          continue;
        }
        const mimeType = inferDiscordMimeType(ref.mimeType, res.headers.get('content-type'), fileName);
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
          errorCode: controller.signal.aborted ? 'DISCORD_MEDIA_TIMEOUT' : 'DISCORD_MEDIA_DOWNLOAD_FAILED',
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
    const safe = normalizeImApprovalCardSpec('discord', spec);
    const targetChannelId = options?.threadId || chatId;
    const { res, data } = await this.restRequest<{ id?: string }>(
      `/channels/${encodeURIComponent(targetChannelId)}/messages`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bot ${this.botToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          content: `**${safe.title}** (${safe.executorName}${safe.sourceLabel ? ` · ${safe.sourceLabel}` : ''})\n${safe.summary}`,
          components: [
            {
              type: 1,
              components: [
                ...(safe.allowDisabled
                  ? []
                  : [
                      { type: 2, style: 3, label: 'Allow', custom_id: `tidehand:allow:${safe.attentionId}` },
                      ...(safe.sessionApprovalEligible
                        ? [
                            {
                              type: 2,
                              style: 1,
                              label: 'Allow for session',
                              custom_id: `tidehand:allow_session:${safe.attentionId}`,
                            },
                          ]
                        : []),
                    ]),
                {
                  type: 2,
                  style: 4,
                  label: safe.allowDisabled ? 'Decline' : 'Deny',
                  custom_id: `tidehand:deny:${safe.attentionId}`,
                },
              ],
            },
          ],
        }),
      },
    );
    if (!res.ok) throw new Error(`Discord approval send failed (${res.status})`);
    return { messageId: data?.id };
  }

  async updateApprovalResult(
    chatId: string,
    messageId: string,
    resolved: 'approved' | 'denied' | 'expired',
    options?: { threadId?: string },
  ): Promise<void> {
    if (!this.botToken) return;
    const targetChannelId = options?.threadId || chatId;
    const label = resolved === 'approved' ? 'Approved' : resolved === 'denied' ? 'Declined' : 'Expired';
    await this.restRequest(
      `/channels/${encodeURIComponent(targetChannelId)}/messages/${encodeURIComponent(messageId)}`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bot ${this.botToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          content: `[Approval ${label}]`,
          components: [],
        }),
      },
    ).catch(() => {
      // Best-effort approval card finalization.
    });
  }
}
