import { HostError, type Data } from '../../shared/host';
import { ConnectionRetry } from './retry';
import type { ApprovalCardSpec, ChannelBotIdentity, ChannelDriver, ChannelDriverCallbacks } from './types';

interface TelegramUser {
  id: number;
  username?: string;
  first_name?: string;
}

interface TelegramMessage {
  message_id: number;
  from?: TelegramUser;
  chat: { id: number; type: 'private' | 'group' | 'supergroup' | 'channel'; title?: string };
  message_thread_id?: number;
  text?: string;
  caption?: string;
  reply_to_message?: { from?: TelegramUser };
  photo?: unknown[];
  document?: unknown;
  voice?: unknown;
  video?: unknown;
  video_note?: unknown;
  audio?: unknown;
  sticker?: unknown;
  animation?: unknown;
}

interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  message?: TelegramMessage;
  data?: string;
}

interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

export interface TelegramDriverOptions {
  apiBaseUrl?: string;
  fetchImpl?: typeof fetch;
  pollTimeoutSec?: number;
  handshakeTimeoutMs?: number;
}

const MAX_MESSAGE_LEN = 3800;

function chunkText(text: string): string[] {
  if (text.length <= MAX_MESSAGE_LEN) return [text];
  const chunks: string[] = [];
  for (let offset = 0; offset < text.length; offset += MAX_MESSAGE_LEN) {
    chunks.push(text.slice(offset, offset + MAX_MESSAGE_LEN));
  }
  return chunks;
}

/**
 * Pure-local Telegram Bot API long-polling driver with zero external SDK
 * dependencies. Supports 15s getMe handshake, 429 retry_after backoff,
 * 409 conflict detection, and inline keyboard approval buttons.
 */
export class TelegramChannelDriver implements ChannelDriver {
  private readonly apiBaseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly pollTimeoutSec: number;
  private readonly handshakeTimeoutMs: number;
  private readonly retry = new ConnectionRetry();
  private token = '';
  private bot?: ChannelBotIdentity;
  private offset = 0;
  private running = false;
  private reconnectRequested = false;
  private pollController?: AbortController;
  private wakeRetryWait?: () => void;
  private callbacks?: ChannelDriverCallbacks;
  private readonly channelId: string;

  constructor(channelId: string, options: TelegramDriverOptions = {}) {
    this.channelId = channelId;
    const envBase = process.env.TIDEHAND_TELEGRAM_API_BASE?.trim();
    const safeEnvBase =
      envBase && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(envBase) ? envBase : undefined;
    this.apiBaseUrl = (options.apiBaseUrl ?? safeEnvBase ?? 'https://api.telegram.org').replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.pollTimeoutSec = options.pollTimeoutSec ?? 25;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? 15_000;
  }

  private async apiCall<T = Data>(method: string, body?: Data, timeoutMs = 15_000, signal?: AbortSignal): Promise<T> {
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await this.fetchImpl(`${this.apiBaseUrl}/bot${this.token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
        signal: controller.signal,
      });
      const raw = await response.text();
      let parsed: {
        ok?: boolean;
        result?: T;
        error_code?: number;
        description?: string;
        parameters?: { retry_after?: number };
      };
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new HostError('CHANNEL_API_ERROR', { status: response.status });
      }
      if (!response.ok || parsed.ok !== true) {
        const code = parsed.error_code ?? response.status;
        if (code === 401 || code === 404) throw new HostError('CHANNEL_INVALID_TOKEN');
        if (code === 409) throw new HostError('CHANNEL_CONFLICT');
        if (code === 429) {
          const retryAfterMs =
            typeof parsed.parameters?.retry_after === 'number' ? parsed.parameters.retry_after * 1000 : 5_000;
          throw new HostError('CHANNEL_RATE_LIMITED', { retryAfterMs });
        }
        throw new HostError('CHANNEL_API_ERROR', { status: code });
      }
      return parsed.result as T;
    } catch (error) {
      if (error instanceof HostError) throw error;
      if (signal?.aborted) throw new HostError('CHANNEL_STOPPED');
      throw new HostError('CHANNEL_NETWORK_ERROR');
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async start(
    credentials: Record<string, string>,
    _config: Record<string, unknown>,
    callbacks: ChannelDriverCallbacks,
  ): Promise<{ botIdentity?: ChannelBotIdentity }> {
    const botToken = credentials.botToken?.trim();
    if (!botToken) throw new HostError('CHANNEL_CREDENTIAL_REQUIRED');
    await this.stop();
    this.token = botToken;
    this.callbacks = callbacks;
    this.retry.arm();
    callbacks.onStatus('connecting');

    const me = await this.apiCall<TelegramUser>('getMe', {}, this.handshakeTimeoutMs);
    this.bot = {
      id: String(me.id),
      username: me.username,
      name: me.first_name ?? me.username,
    };
    this.running = true;
    callbacks.onStatus('connected');
    void this.pollLoop();
    return { botIdentity: this.bot };
  }

  private async pollLoop(): Promise<void> {
    while (this.running) {
      this.pollController = new AbortController();
      try {
        const updates = await this.apiCall<TelegramUpdate[]>(
          'getUpdates',
          {
            offset: this.offset,
            timeout: this.pollTimeoutSec,
            allowed_updates: ['message', 'callback_query'],
          },
          (this.pollTimeoutSec + 10) * 1000,
          this.pollController.signal,
        );
        this.retry.reset();
        this.callbacks?.onStatus('connected');
        for (const update of updates ?? []) {
          this.offset = Math.max(this.offset, update.update_id + 1);
          await this.handleUpdate(update);
        }
      } catch (error) {
        if (!this.running) break;
        if (this.reconnectRequested) {
          this.reconnectRequested = false;
          this.retry.reset();
          continue;
        }
        const code = error instanceof HostError ? error.code : 'CHANNEL_NETWORK_ERROR';
        if (code === 'CHANNEL_STOPPED') break;
        if (code === 'CHANNEL_INVALID_TOKEN') {
          this.running = false;
          this.callbacks?.onStatus('error', 'CHANNEL_INVALID_TOKEN');
          break;
        }
        if (code === 'CHANNEL_CONFLICT') {
          this.running = false;
          this.callbacks?.onStatus('conflict', 'CHANNEL_CONFLICT');
          break;
        }
        const retryAfterMs =
          error instanceof HostError && typeof error.details?.retryAfterMs === 'number'
            ? error.details.retryAfterMs
            : undefined;
        this.callbacks?.onStatus('error', code);
        await new Promise<void>((resolve) => {
          const done = () => {
            if (this.wakeRetryWait === done) this.wakeRetryWait = undefined;
            resolve();
          };
          this.wakeRetryWait = done;
          if (this.retry.schedule(done, retryAfterMs) === null) done();
        });
      }
    }
  }

  private async handleUpdate(update: TelegramUpdate): Promise<void> {
    if (update.callback_query) {
      const cq = update.callback_query;
      const raw = cq.data ?? '';
      const match = /^(allow_session|allow|deny):([A-Za-z0-9_-]+)$/.exec(raw);
      void this.apiCall('answerCallbackQuery', { callback_query_id: cq.id, text: match ? 'Received' : '' }).catch(
        () => {},
      );
      if (match && cq.message) {
        const isSession = match[1] === 'allow_session';
        await this.callbacks?.onAction({
          channelId: this.channelId,
          platform: 'telegram',
          decision: match[1] === 'deny' ? 'deny' : 'allow',
          ...(isSession ? { rememberForSession: true } : {}),
          attentionId: match[2]!,
          operatorUserId: String(cq.from.id),
          chatId: String(cq.message.chat.id),
          messageId: String(cq.message.message_id),
        });
      }
      return;
    }

    const msg = update.message;
    if (!msg || !msg.from) return;
    const rawText = (msg.text ?? msg.caption ?? '').trim();
    const unsupportedMediaKinds: Array<'image' | 'file' | 'video' | 'voice'> = [];
    if (!rawText) {
      if (Array.isArray(msg.photo) && msg.photo.length > 0) unsupportedMediaKinds.push('image');
      if (msg.sticker) unsupportedMediaKinds.push('image');
      if (msg.document) unsupportedMediaKinds.push('file');
      if (msg.voice || msg.audio) unsupportedMediaKinds.push('voice');
      if (msg.video || msg.video_note || msg.animation) unsupportedMediaKinds.push('video');
      if (unsupportedMediaKinds.length === 0) return;
    }
    const isGroup = msg.chat.type === 'group' || msg.chat.type === 'supergroup';
    const username = this.bot?.username?.toLowerCase();
    const mentionTag = username ? `@${username}` : '';
    const mentionedBot = !isGroup || (Boolean(mentionTag) && rawText.toLowerCase().includes(mentionTag));
    const replyToBot = Boolean(msg.reply_to_message?.from && String(msg.reply_to_message.from.id) === this.bot?.id);
    const cleanedText = mentionTag ? rawText.replace(new RegExp(`@${this.bot!.username}`, 'gi'), '').trim() : rawText;
    if (!cleanedText && unsupportedMediaKinds.length === 0) return;

    await this.callbacks?.onMessage({
      channelId: this.channelId,
      platform: 'telegram',
      messageId: String(msg.message_id),
      chatId: String(msg.chat.id),
      chatType: isGroup ? 'group' : 'dm',
      threadId: msg.message_thread_id !== undefined ? String(msg.message_thread_id) : undefined,
      senderId: String(msg.from.id),
      senderName: msg.from.first_name ?? msg.from.username,
      text: cleanedText,
      mentionedBot,
      replyToBot,
      ...(unsupportedMediaKinds.length > 0 ? { unsupportedMediaKinds } : {}),
    });
  }

  triggerReconnect(): void {
    if (!this.running) return;
    this.reconnectRequested = true;
    this.retry.reset();
    if (this.wakeRetryWait) {
      this.retry.cancel();
      this.retry.arm();
      const wake = this.wakeRetryWait;
      this.wakeRetryWait = undefined;
      wake();
    }
    this.pollController?.abort();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.reconnectRequested = false;
    this.retry.cancel();
    if (this.wakeRetryWait) {
      const wake = this.wakeRetryWait;
      this.wakeRetryWait = undefined;
      wake();
    }
    this.pollController?.abort();
    this.pollController = undefined;
  }

  async sendText(chatId: string, text: string, replyToMessageId?: string): Promise<{ messageId?: string }> {
    let lastId: string | undefined;
    for (const part of chunkText(text)) {
      const res = await this.apiCall<{ message_id: number }>('sendMessage', {
        chat_id: chatId,
        text: part,
        ...(replyToMessageId && !lastId ? { reply_to_message_id: Number(replyToMessageId) || undefined } : {}),
      });
      lastId = String(res.message_id);
    }
    return { messageId: lastId };
  }

  async sendApprovalCard(chatId: string, spec: ApprovalCardSpec): Promise<{ messageId?: string }> {
    const lines = [
      `[Approval Required] ${spec.title}`,
      `BOT: ${spec.executorName}`,
      ...(spec.sourceLabel ? [`Source: ${spec.sourceLabel}`] : []),
      spec.summary,
    ];
    const res = await this.apiCall<{ message_id: number }>('sendMessage', {
      chat_id: chatId,
      text: lines.join('\n'),
      reply_markup: {
        inline_keyboard: [
          [
            { text: 'Allow once', callback_data: `allow:${spec.attentionId}` },
            { text: 'Decline', callback_data: `deny:${spec.attentionId}` },
          ],
          ...(spec.sessionApprovalEligible
            ? [[{ text: 'Allow for session', callback_data: `allow_session:${spec.attentionId}` }]]
            : []),
        ],
      },
    });
    return { messageId: String(res.message_id) };
  }

  async updateApprovalResult(
    chatId: string,
    messageId: string,
    resolved: 'approved' | 'denied' | 'expired',
  ): Promise<void> {
    const label = resolved === 'approved' ? 'Approved' : resolved === 'denied' ? 'Declined' : 'Expired';
    await this.apiCall('editMessageText', {
      chat_id: chatId,
      message_id: Number(messageId),
      text: `[Approval ${label}]`,
    }).catch(() => {});
  }
}
