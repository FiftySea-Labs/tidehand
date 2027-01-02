import { randomUUID } from 'node:crypto';
import { HostError } from '../../../shared/host';
import { isSensitiveWorkspacePath } from '../../domains/turn-changes';
import { normalizeImApprovalCardSpec } from '../im-approval-guard';
import { ConnectionRetry } from '../retry';
import type {
  ApprovalCardSpec,
  ChannelBotIdentity,
  ChannelDriver,
  ChannelDriverCallbacks,
  ChannelDriverConfig,
  DownloadedInboundMediaResult,
  InboundChannelMediaRef,
  OutboundChannelMedia,
} from '../types';
import { IlinkApiClient, type IlinkFetchLike, isValidUpdatesPayload } from './client';
import { decodeInboundWeixinMessage } from './codec';
import { chunkWechatText, filterWechatMarkdown } from './markdown';
import {
  downloadWeixinMedia,
  IlinkUploadMediaType,
  prepareWeixinUpload,
  sanitizeWeixinFileName,
  sniffWeixinMediaType,
  uploadWeixinCiphertext,
  WEIXIN_MEDIA_MAX_BYTES,
  WEIXIN_MEDIA_TRANSFER_TIMEOUT_MS,
  type WeixinMediaCache,
} from './media';
import {
  asWeixinIlinkError,
  ILINK_DEFAULT_BASE_URL,
  ILINK_SESSION_EXPIRED_ERRCODE,
  WeixinIlinkError,
} from './protocol';
import type { WeixinRuntimeStore } from './runtime-store';

export interface WeixinDriverOptions {
  fetchImpl?: IlinkFetchLike;
  runtimeStore: WeixinRuntimeStore;
  mediaCache?: WeixinMediaCache;
  pollTimeoutMs?: number;
  mediaTransferTimeoutMs?: number;
  chunkPaceMs?: number;
  idlePollDelayMs?: number;
  onLog?: (level: 'warn' | 'info', message: string) => void;
  onDeliveryError?: (errorCode?: string) => void;
}

const DEFAULT_POLL_TIMEOUT_MS = 35_000;
const DEFAULT_CHUNK_PACE_MS = 400;
const DEFAULT_IDLE_POLL_DELAY_MS = 100;
const TYPING_TICKET_TTL_MS = 10 * 60_000;
const ERROR_SUMMARY_INTERVAL_MS = 5 * 60_000;
const ERROR_SUMMARY_EVERY = 60;

/**
 * Pure-outbound personal WeChat channel driver built on Tencent's iLink Bot API.
 * Supports persistent sync cursors, per-peer context_token tracking, typing
 * indicators, Markdown sanitization, paced chunked delivery, transient error
 * coalescing, and system wake recovery.
 */
export class WeixinChannelDriver implements ChannelDriver {
  readonly supportsInteractiveCards = false;
  readonly maxOutboundMediaBytes = WEIXIN_MEDIA_MAX_BYTES;

  private readonly retry = new ConnectionRetry(1_000, 30_000);
  private readonly typingTickets = new Map<string, { ticket: string; fetchedAt: number }>();
  private readonly sendChains = new Map<string, Promise<unknown>>();
  private readonly lastMediaSentAt = new Map<string, number>();
  private readonly activeMediaAborts = new Set<AbortController>();
  private client?: IlinkApiClient;
  private bot?: ChannelBotIdentity;
  private bindingEpoch = 'default';
  private quoteCacheEnabled = true;
  private running = false;
  private generation = 0;
  private pollAbort?: AbortController;
  private stopAbort?: AbortController;
  private backoffWake?: () => void;
  private callbacks?: ChannelDriverCallbacks;
  private pollTimeoutMs: number;
  private readonly mediaTransferTimeoutMs: number;
  private readonly chunkPaceMs: number;
  private readonly idlePollDelayMs: number;

  constructor(
    private readonly channelId: string,
    private readonly options: WeixinDriverOptions,
  ) {
    this.pollTimeoutMs = options.pollTimeoutMs ?? DEFAULT_POLL_TIMEOUT_MS;
    this.mediaTransferTimeoutMs = options.mediaTransferTimeoutMs ?? WEIXIN_MEDIA_TRANSFER_TIMEOUT_MS;
    this.chunkPaceMs = options.chunkPaceMs ?? DEFAULT_CHUNK_PACE_MS;
    this.idlePollDelayMs = options.idlePollDelayMs ?? DEFAULT_IDLE_POLL_DELAY_MS;
  }

  async start(
    credentials: Record<string, string>,
    config: ChannelDriverConfig,
    callbacks: ChannelDriverCallbacks,
  ): Promise<{ botIdentity?: ChannelBotIdentity }> {
    const botToken = credentials.botToken?.trim();
    if (!botToken) throw new HostError('CHANNEL_CREDENTIAL_REQUIRED');
    await this.stop();

    const baseUrl = config.weixinBaseUrl?.trim() || ILINK_DEFAULT_BASE_URL;
    this.bindingEpoch = config.bindingEpoch?.trim() || 'default';
    this.quoteCacheEnabled = config.weixinQuoteCacheEnabled !== false;
    this.options.runtimeStore.ensureEpoch(this.channelId, this.bindingEpoch);

    this.client = new IlinkApiClient({
      baseUrl,
      token: botToken,
      fetchImpl: this.options.fetchImpl,
      longPollTimeoutMs: this.pollTimeoutMs,
    });
    this.bot = {
      id: config.botIdentityId || credentials.ilinkBotId?.trim() || 'weixin-bot',
      name: 'WeChat',
    };
    this.callbacks = callbacks;
    this.stopAbort = new AbortController();
    this.retry.arm();
    this.running = true;
    const gen = ++this.generation;
    callbacks.onStatus('connecting');

    // Best-effort lifecycle notification; never blocks startup if unsupported or transient.
    await this.client.notifyStart(this.stopAbort.signal).catch(() => {});
    if (!this.running || this.generation !== gen) {
      throw new HostError('CHANNEL_STOPPED');
    }

    callbacks.onStatus('connected');
    void this.pollLoop(gen);
    return { botIdentity: this.bot };
  }

  private abortActiveMediaTransfers(): void {
    for (const controller of this.activeMediaAborts) {
      controller.abort();
    }
    this.activeMediaAborts.clear();
  }

  private createTransferAbort(): { controller: AbortController; cleanup: () => void } {
    const controller = new AbortController();
    const onStop = () => controller.abort();
    if (this.stopAbort?.signal.aborted) {
      controller.abort();
    } else {
      this.stopAbort?.signal.addEventListener('abort', onStop, { once: true });
    }
    this.activeMediaAborts.add(controller);
    return {
      controller,
      cleanup: () => {
        this.activeMediaAborts.delete(controller);
        this.stopAbort?.signal.removeEventListener('abort', onStop);
      },
    };
  }

  /**
   * Aborts any hung long-poll socket, active retry backoff, or stalled CDN
   * media transfer immediately (e.g., after OS sleep/wake) so the loop
   * reconnects cleanly without waiting on a stale half-open socket.
   */
  triggerReconnect(): void {
    if (!this.running) return;
    this.retry.reset();
    this.pollAbort?.abort();
    this.abortActiveMediaTransfers();
    const wake = this.backoffWake;
    this.backoffWake = undefined;
    wake?.();
  }

  /**
   * Persists the peer's latest `context_token` and clears stale delivery errors
   * ONLY after the orchestrator confirms the sender passed owner/allowlist checks.
   */
  onAuthorizedInbound(chatId: string, contextToken?: string): void {
    if (contextToken) {
      this.options.runtimeStore.rememberContextToken(this.channelId, this.bindingEpoch, chatId, contextToken);
    }
    this.options.onDeliveryError?.(undefined);
  }

  async stop(): Promise<void> {
    this.running = false;
    this.generation += 1;
    this.retry.cancel();
    this.pollAbort?.abort();
    this.pollAbort = undefined;
    this.abortActiveMediaTransfers();
    const wake = this.backoffWake;
    this.backoffWake = undefined;
    wake?.();
    const client = this.client;
    this.stopAbort?.abort();
    this.stopAbort = undefined;
    this.client = undefined;
    this.typingTickets.clear();
    this.lastMediaSentAt.clear();
    if (client) {
      await client.notifyStop(AbortSignal.timeout(2_000)).catch(() => {});
    }
  }

  private async pollLoop(gen: number): Promise<void> {
    let consecutiveFailures = 0;
    let lastErrKey = '';
    let errCount = 0;
    let lastLogAt = 0;

    const logTransient = (key: string, msg: string) => {
      const now = Date.now();
      if (key !== lastErrKey) {
        if (errCount > 1) {
          this.options.onLog?.('warn', `WeChat poll previous error repeated ${errCount} times (${lastErrKey})`);
        }
        lastErrKey = key;
        errCount = 1;
        lastLogAt = now;
        this.options.onLog?.('warn', msg);
        return;
      }
      errCount += 1;
      if (errCount % ERROR_SUMMARY_EVERY === 0 || now - lastLogAt >= ERROR_SUMMARY_INTERVAL_MS) {
        lastLogAt = now;
        this.options.onLog?.('warn', `${msg} (repeated ${errCount} times)`);
      }
    };

    const clearTransient = () => {
      if (errCount > 1) {
        this.options.onLog?.('info', `WeChat poll recovered after ${errCount} failures (${lastErrKey})`);
      }
      lastErrKey = '';
      errCount = 0;
      lastLogAt = 0;
    };

    while (this.running && this.generation === gen && this.client) {
      const cursor = this.options.runtimeStore.getCursor(this.channelId, this.bindingEpoch);
      const pollAbort = new AbortController();
      this.pollAbort = pollAbort;
      const onStop = () => pollAbort.abort();
      this.stopAbort?.signal.addEventListener('abort', onStop, { once: true });
      const startedAt = Date.now();

      try {
        const response = await this.client.getUpdates(cursor, pollAbort.signal, this.pollTimeoutMs + 15_000);
        if (!this.running || this.generation !== gen) break;

        if (!isValidUpdatesPayload(response)) {
          throw new WeixinIlinkError('WEIXIN_BAD_RESPONSE', 'iLink returned an unreadable getupdates payload.', true);
        }

        const errcode = typeof response.errcode === 'number' ? response.errcode : undefined;
        const ret = typeof response.ret === 'number' ? response.ret : undefined;
        const isExpiredCode = (code: number | undefined) =>
          code === ILINK_SESSION_EXPIRED_ERRCODE || code === 401 || code === 403;
        if (isExpiredCode(errcode) || isExpiredCode(ret)) {
          this.running = false;
          this.retry.cancel();
          this.stopAbort?.abort();
          this.callbacks?.onStatus('error', 'WEIXIN_SESSION_EXPIRED');
          break;
        }
        const nonZeroCode = errcode !== undefined && errcode !== 0 ? errcode : ret !== undefined && ret !== 0 ? ret : 0;
        if (nonZeroCode !== 0) {
          throw new WeixinIlinkError('WEIXIN_PROTOCOL_ERROR', `iLink getupdates returned code=${nonZeroCode}`, true, {
            ret: nonZeroCode,
          });
        }

        if (
          typeof response.longpolling_timeout_ms === 'number' &&
          Number.isFinite(response.longpolling_timeout_ms) &&
          response.longpolling_timeout_ms >= 5_000 &&
          response.longpolling_timeout_ms <= 90_000
        ) {
          this.pollTimeoutMs = Math.floor(response.longpolling_timeout_ms);
        }

        consecutiveFailures = 0;
        this.retry.reset();
        clearTransient();
        this.callbacks?.onStatus('connected');

        const messages = this.client.extractMessages(response);
        if (typeof response.get_updates_buf === 'string' && response.get_updates_buf !== cursor) {
          this.options.runtimeStore.setCursor(this.channelId, this.bindingEpoch, response.get_updates_buf);
        }

        for (let idx = 0; idx < messages.length; idx += 1) {
          if (!this.running || this.generation !== gen) break;
          const decoded = decodeInboundWeixinMessage(messages[idx]!, cursor, idx);
          if (!decoded) continue;
          if (!decoded.text && decoded.media.length === 0 && decoded.unsupportedMediaKinds.length === 0) continue;

          let resolvedQuote = decoded.quote;
          if (resolvedQuote && !resolvedQuote.text && resolvedQuote.referencedMessageId && this.quoteCacheEnabled) {
            const cached = this.options.runtimeStore.lookupSentMessage(
              this.channelId,
              this.bindingEpoch,
              decoded.senderId,
              resolvedQuote.referencedMessageId,
            );
            if (cached) {
              resolvedQuote = { ...resolvedQuote, text: cached };
            }
          }

          await this.callbacks?.onMessage({
            channelId: this.channelId,
            platform: 'weixin',
            messageId: decoded.messageId,
            chatId: decoded.senderId,
            chatType: 'dm',
            senderId: decoded.senderId,
            text: decoded.text,
            mentionedBot: true,
            ...(decoded.contextToken ? { weixinContextToken: decoded.contextToken } : {}),
            ...(decoded.media.length > 0 ? { mediaRefs: decoded.media } : {}),
            ...(decoded.unsupportedMediaKinds.length > 0
              ? { unsupportedMediaKinds: decoded.unsupportedMediaKinds }
              : {}),
            ...(resolvedQuote ? { quote: resolvedQuote } : {}),
          });
        }

        if (this.idlePollDelayMs > 0) {
          await sleepAbortable(this.idlePollDelayMs, this.stopAbort?.signal);
        }
      } catch (error) {
        if (!this.running || this.generation !== gen) break;
        const safe = asWeixinIlinkError(error);
        const elapsed = Date.now() - startedAt;

        // Normal idle long-poll expiration or deliberate wake reconnect resets backoff immediately.
        if (safe.code === 'WEIXIN_TIMEOUT' && elapsed >= this.pollTimeoutMs / 2) {
          consecutiveFailures = 0;
          this.retry.reset();
          if (this.idlePollDelayMs > 0) {
            await sleepAbortable(this.idlePollDelayMs, this.stopAbort?.signal);
          }
          continue;
        }
        if (safe.code === 'WEIXIN_ABORTED' && !this.stopAbort?.signal.aborted) {
          // Triggered by triggerReconnect() (e.g., OS sleep resume).
          continue;
        }
        if (safe.code === 'WEIXIN_SESSION_EXPIRED') {
          this.running = false;
          this.retry.cancel();
          this.stopAbort?.abort();
          this.callbacks?.onStatus('error', 'WEIXIN_SESSION_EXPIRED');
          break;
        }

        consecutiveFailures += 1;
        logTransient(`${safe.code}:${safe.message}`, `WeChat poll error (${safe.code}): ${safe.message}`);
        this.callbacks?.onStatus(consecutiveFailures >= 3 ? 'error' : 'connecting', 'WEIXIN_NETWORK_OFFLINE');
        await new Promise<void>((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            if (this.backoffWake === finish) this.backoffWake = undefined;
            resolve();
          };
          this.backoffWake = finish;
          if (this.retry.schedule(finish) === null) finish();
        });
      } finally {
        this.stopAbort?.signal.removeEventListener('abort', onStop);
        if (this.pollAbort === pollAbort) this.pollAbort = undefined;
      }
    }
  }

  private enqueueSend<T>(chatId: string, work: () => Promise<T>): Promise<T> {
    const prev = this.sendChains.get(chatId) ?? Promise.resolve();
    const next = prev.then(work, work);
    const cleanup = () => {
      if (this.sendChains.get(chatId) === next) this.sendChains.delete(chatId);
    };
    next.then(cleanup, cleanup);
    this.sendChains.set(chatId, next);
    return next;
  }

  async sendTyping(chatId: string, active: boolean): Promise<void> {
    const client = this.client;
    if (!client || !this.running) return;
    const contextToken = this.options.runtimeStore.getContextToken(this.channelId, this.bindingEpoch, chatId);
    if (!contextToken) return;
    try {
      let cached = this.typingTickets.get(chatId);
      if (!cached || Date.now() - cached.fetchedAt > TYPING_TICKET_TTL_MS) {
        const ticket = await client.getTypingTicket(chatId, contextToken, this.stopAbort?.signal);
        cached = { ticket, fetchedAt: Date.now() };
        this.typingTickets.set(chatId, cached);
      }
      await client.sendTyping(chatId, cached.ticket, active, this.stopAbort?.signal);
    } catch {
      this.typingTickets.delete(chatId);
    }
  }

  async sendText(chatId: string, rawText: string, _replyToMessageId?: string): Promise<{ messageId?: string }> {
    return this.enqueueSend(chatId, async () => {
      const client = this.client;
      if (!client || !this.running) throw new HostError('CHANNEL_NOT_CONNECTED');

      const contextToken = this.options.runtimeStore.getContextToken(this.channelId, this.bindingEpoch, chatId);
      if (!contextToken) {
        this.options.onDeliveryError?.('WEIXIN_REPLY_WINDOW_EXPIRED');
        throw new HostError('WEIXIN_REPLY_WINDOW_EXPIRED');
      }

      const cleaned = filterWechatMarkdown(rawText);
      const chunks = chunkWechatText(cleaned || rawText);
      if (chunks.length === 0) return {};

      let lastClientId: string | undefined;
      for (let i = 0; i < chunks.length; i += 1) {
        const chunk = chunks[i]!;
        const clientId = randomUUID();
        try {
          await client.sendText(
            {
              peerId: chatId,
              text: chunk,
              contextToken,
              clientId,
            },
            this.stopAbort?.signal,
          );
          lastClientId = clientId;
          if (this.quoteCacheEnabled) {
            this.options.runtimeStore.recordSentMessage(this.channelId, this.bindingEpoch, chatId, clientId, chunk);
          }
          this.options.onDeliveryError?.(undefined);
        } catch (error) {
          const safe = asWeixinIlinkError(error);
          if (safe.code === 'WEIXIN_SESSION_EXPIRED') {
            this.running = false;
            this.retry.cancel();
            this.pollAbort?.abort();
            this.stopAbort?.abort();
            const wake = this.backoffWake;
            this.backoffWake = undefined;
            wake?.();
            this.callbacks?.onStatus('error', 'WEIXIN_SESSION_EXPIRED');
            throw new HostError('WEIXIN_SESSION_EXPIRED');
          }
          if (safe.code === 'WEIXIN_SEND_REJECTED') {
            this.options.onDeliveryError?.('WEIXIN_SEND_REJECTED');
            throw new HostError('WEIXIN_SEND_REJECTED', { ret: safe.ret });
          }
          throw new HostError(safe.code);
        }
        if (i + 1 < chunks.length && this.chunkPaceMs > 0) {
          await sleepAbortable(this.chunkPaceMs, this.stopAbort?.signal);
        }
      }
      return { messageId: lastClientId };
    });
  }

  /**
   * Downloads and decrypts authorized inbound WeChat images/files from Tencent's
   * official CDN. Called strictly AFTER owner/allowlist authorization succeeds.
   */
  async downloadInboundMedia(refs: InboundChannelMediaRef[]): Promise<DownloadedInboundMediaResult[]> {
    const client = this.client;
    if (!client || !this.running) {
      return refs.map((ref) => ({ ok: false, errorCode: 'CHANNEL_NOT_CONNECTED', fileName: ref.fileName }));
    }
    const fetchImpl = client.getFetchImpl();
    const results: DownloadedInboundMediaResult[] = [];
    for (const ref of refs.slice(0, 4)) {
      const transfer = this.createTransferAbort();
      try {
        const downloaded = await downloadWeixinMedia(
          ref,
          fetchImpl,
          transfer.controller.signal,
          this.mediaTransferTimeoutMs,
        );
        const cachePath = this.options.mediaCache?.writeTempFile(this.channelId, downloaded.fileName, downloaded.bytes);
        results.push({
          ok: true,
          bytes: downloaded.bytes,
          fileName: downloaded.fileName,
          mimeType: downloaded.mimeType,
          isImage: downloaded.isImage,
          ...(cachePath ? { cachePath } : {}),
        });
      } catch (error) {
        const safe = asWeixinIlinkError(error);
        results.push({
          ok: false,
          errorCode: safe.code,
          ...(ref.fileName ? { fileName: ref.fileName } : {}),
        });
      } finally {
        transfer.cleanup();
      }
    }
    return results;
  }

  /**
   * Encrypts, uploads to Tencent's official CDN via `getuploadurl`, and delivers
   * an outbound image or file message to an authorized WeChat DM peer.
   */
  async sendMedia(chatId: string, media: OutboundChannelMedia): Promise<{ messageId?: string }> {
    return this.enqueueSend(chatId, async () => {
      const client = this.client;
      if (!client || !this.running) throw new HostError('CHANNEL_NOT_CONNECTED');

      const contextToken = this.options.runtimeStore.getContextToken(this.channelId, this.bindingEpoch, chatId);
      if (!contextToken) {
        this.options.onDeliveryError?.('WEIXIN_REPLY_WINDOW_EXPIRED');
        throw new HostError('WEIXIN_REPLY_WINDOW_EXPIRED');
      }

      const sniffed = sniffWeixinMediaType(media.bytes, media.fileName);
      const isImage =
        media.kind === 'image' ||
        (media.kind !== 'file' && (sniffed.isImage || (media.mimeType?.toLowerCase().startsWith('image/') ?? false)));
      const resolvedKind: 'image' | 'file' = isImage ? 'image' : 'file';
      const safeName = sanitizeWeixinFileName(
        media.fileName,
        sniffed.extension,
        resolvedKind === 'image' ? 'image' : 'file',
      );
      if (isSensitiveWorkspacePath(media.fileName) || isSensitiveWorkspacePath(safeName)) {
        throw new HostError('SENSITIVE_PATH_BLOCKED', { fileName: media.fileName });
      }

      if (this.chunkPaceMs > 0) {
        const lastAt = this.lastMediaSentAt.get(chatId);
        if (lastAt !== undefined) {
          const remaining = this.chunkPaceMs - (Date.now() - lastAt);
          if (remaining > 0) {
            await sleepAbortable(remaining, this.stopAbort?.signal);
          }
        }
      }

      const clientId = randomUUID();
      const transfer = this.createTransferAbort();
      try {
        const prepared = prepareWeixinUpload(media.bytes);
        const uploadMeta = await client.getUploadUrl(
          {
            peerId: chatId,
            fileKey: prepared.fileKey,
            mediaType: resolvedKind === 'image' ? IlinkUploadMediaType.IMAGE : IlinkUploadMediaType.FILE,
            rawSize: prepared.rawSize,
            rawMd5: prepared.md5Hex,
            encryptedSize: prepared.encryptedSize,
            aesKeyHex: prepared.aesKeyHex,
          },
          transfer.controller.signal,
        );
        const encryptedQuery = await uploadWeixinCiphertext(
          {
            uploadFullUrl: uploadMeta.uploadFullUrl,
            uploadParam: uploadMeta.uploadParam,
            fileKey: prepared.fileKey,
            ciphertext: prepared.ciphertext,
          },
          client.getFetchImpl(),
          transfer.controller.signal,
          this.mediaTransferTimeoutMs,
        );
        await client.sendMedia(
          {
            peerId: chatId,
            contextToken,
            clientId,
            kind: resolvedKind,
            encryptedQuery,
            aesKeyBase64: prepared.aesKeyBase64,
            fileName: safeName,
            rawSize: prepared.rawSize,
            encryptedSize: prepared.encryptedSize,
          },
          transfer.controller.signal,
        );
        this.lastMediaSentAt.set(chatId, Date.now());
        if (this.quoteCacheEnabled) {
          const summary = resolvedKind === 'image' ? `[Image: ${safeName}]` : `[File: ${safeName}]`;
          this.options.runtimeStore.recordSentMessage(this.channelId, this.bindingEpoch, chatId, clientId, summary);
        }
        this.options.onDeliveryError?.(undefined);
        return { messageId: clientId };
      } catch (error) {
        const safe = asWeixinIlinkError(error);
        if (safe.code === 'WEIXIN_SESSION_EXPIRED') {
          this.running = false;
          this.retry.cancel();
          this.pollAbort?.abort();
          this.stopAbort?.abort();
          this.abortActiveMediaTransfers();
          const wake = this.backoffWake;
          this.backoffWake = undefined;
          wake?.();
          this.callbacks?.onStatus('error', 'WEIXIN_SESSION_EXPIRED');
          throw new HostError('WEIXIN_SESSION_EXPIRED');
        }
        if (safe.code === 'WEIXIN_SEND_REJECTED') {
          this.options.onDeliveryError?.('WEIXIN_SEND_REJECTED');
          throw new HostError('WEIXIN_SEND_REJECTED', { ret: safe.ret });
        }
        throw new HostError(safe.code);
      } finally {
        transfer.cleanup();
      }
    });
  }

  async sendApprovalCard(chatId: string, spec: ApprovalCardSpec): Promise<{ messageId?: string }> {
    const safe = normalizeImApprovalCardSpec('weixin', spec);
    const lines = [
      `[Approval Required] ${safe.title}`,
      `BOT: ${safe.executorName}`,
      ...(safe.sourceLabel ? [`Source: ${safe.sourceLabel}`] : []),
      safe.summary,
      '',
      'Reply with a number:',
      ...(safe.allowDisabled
        ? ['2 - Decline']
        : ['1 - Allow once', '2 - Decline', ...(safe.sessionApprovalEligible ? ['3 - Allow for session'] : [])]),
    ];
    return this.sendText(chatId, lines.join('\n'));
  }

  async updateApprovalResult(
    chatId: string,
    _messageId: string,
    resolved: 'approved' | 'denied' | 'expired',
  ): Promise<void> {
    const label = resolved === 'approved' ? 'Approved' : resolved === 'denied' ? 'Declined' : 'Expired';
    await this.sendText(chatId, `[Approval ${label}]`).catch(() => {});
  }
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted || ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
