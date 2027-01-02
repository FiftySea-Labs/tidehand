import { extname } from 'node:path';
import { MAX_ATTACHMENTS_PER_MESSAGE } from '../../shared/attachments';
import { HostError, type Data } from '../../shared/host';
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
  InboundChannelMediaRef,
  OutboundChannelMedia,
  ProgressPostHandle,
} from './types';

export const TELEGRAM_MEDIA_MAX_INBOUND_BYTES = 20 * 1024 * 1024;
export const TELEGRAM_MEDIA_MAX_OUTBOUND_BYTES = 50 * 1024 * 1024;
export const TELEGRAM_PHOTO_MAX_OUTBOUND_BYTES = 10 * 1024 * 1024;
export const TELEGRAM_MEDIA_DOWNLOAD_TIMEOUT_MS = 30_000;

interface TelegramUser {
  id: number;
  username?: string;
  first_name?: string;
}

interface TelegramPhotoSize {
  file_id: string;
  file_unique_id?: string;
  width: number;
  height: number;
  file_size?: number;
}

interface TelegramDocument {
  file_id: string;
  file_unique_id?: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

interface TelegramFileInfo {
  file_id: string;
  file_unique_id?: string;
  file_size?: number;
  file_path?: string;
}

interface TelegramMessage {
  message_id: number;
  from?: TelegramUser;
  chat: { id: number; type: 'private' | 'group' | 'supergroup' | 'channel'; title?: string };
  message_thread_id?: number;
  text?: string;
  caption?: string;
  reply_to_message?: { from?: TelegramUser };
  photo?: TelegramPhotoSize[];
  document?: TelegramDocument;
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
  mediaDownloadTimeoutMs?: number;
}

const MAX_MESSAGE_LEN = 3800;

const EXT_MIME_MAP: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.html': 'text/html',
  '.zip': 'application/zip',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

const INBOUND_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const INBOUND_IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);
const PHOTO_RASTER_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const PHOTO_RASTER_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp']);

function chunkText(text: string): string[] {
  const parts = chunkChannelText(text, { maxChars: MAX_MESSAGE_LEN });
  return parts.length > 0 ? parts : [text];
}

function sanitizeTelegramFileName(raw: string | undefined, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw
    .replace(/[\u0000-\u001f\u007f]/gu, '')
    .split(/[/\\]+/)
    .pop()
    ?.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..') return fallback;
  return trimmed.slice(0, 180);
}

function parseNumericId(raw: string | undefined): number | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) return undefined;
  const num = Number(trimmed);
  return Number.isSafeInteger(num) && num > 0 ? num : undefined;
}

function isInboundImageDocument(mimeType: string | undefined, fileName: string): boolean {
  const cleanMime = mimeType?.split(';')[0]?.trim().toLowerCase();
  if (cleanMime && INBOUND_IMAGE_MIMES.has(cleanMime)) return true;
  if (cleanMime && !cleanMime.startsWith('image/') && cleanMime !== 'application/octet-stream') return false;
  return INBOUND_IMAGE_EXTS.has(extname(fileName).toLowerCase());
}

function shouldSendAsTelegramPhoto(media: OutboundChannelMedia, fileName: string, mimeType: string): boolean {
  if (media.bytes.byteLength > TELEGRAM_PHOTO_MAX_OUTBOUND_BYTES) return false;
  const ext = extname(fileName).toLowerCase();
  if (mimeType === 'image/svg+xml' || mimeType === 'image/gif' || ext === '.svg' || ext === '.gif') {
    return false;
  }
  if (PHOTO_RASTER_MIMES.has(mimeType)) return true;
  if (PHOTO_RASTER_EXTS.has(ext) && (mimeType === 'application/octet-stream' || mimeType.startsWith('image/'))) {
    return true;
  }
  return false;
}

function normalizeMime(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = raw.split(';')[0]?.trim().toLowerCase();
  return clean && /^[\w.+-]+\/[\w.+-]+$/u.test(clean) ? clean : undefined;
}

function inferTelegramMimeType(
  refMime: string | undefined,
  headerContentType: string | null,
  fileName: string,
  isImage: boolean,
): string {
  const cleanRef = normalizeMime(refMime);
  if (cleanRef && cleanRef !== 'application/octet-stream') return cleanRef;
  const cleanHeader = normalizeMime(headerContentType);
  if (cleanHeader && cleanHeader !== 'application/octet-stream') return cleanHeader;
  const ext = extname(fileName).toLowerCase();
  if (ext && Object.hasOwn(EXT_MIME_MAP, ext)) return EXT_MIME_MAP[ext]!;
  if (cleanRef) return cleanRef;
  return isImage ? 'image/jpeg' : 'application/octet-stream';
}

/**
 * Validates a Telegram `getFile` `file_path` and returns a safely percent-encoded relative path.
 * Accepts literal `%` characters (e.g. `documents/report 50%.pdf`) without throwing and avoids
 * double-encoding already-percent-encoded segments (e.g. `documents/my%20file.pdf`), while
 * strictly rejecting traversal (`..`, `%2e%2e`), absolute/scheme paths, slashes, backslashes,
 * NUL bytes, and ASCII control characters in both raw and decoded forms.
 */
export function validateTelegramFilePath(rawPath: string | undefined): string | undefined {
  if (typeof rawPath !== 'string') return undefined;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.startsWith('/') || trimmed.startsWith('\\')) return undefined;
  if (/[\u0000-\u001f\u007f]/u.test(trimmed)) return undefined;
  if (trimmed.includes('\\') || /^[a-z][a-z0-9+.-]*:/iu.test(trimmed)) return undefined;
  const segments = trimmed.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) return undefined;

  const encodedSegments: string[] = [];
  for (const seg of segments) {
    let hasForbiddenEncodedByte = false;
    // Decode only valid contiguous `%XX` runs so literal `%` (e.g. `50%`) never throws URIError,
    // and check every `%XX` byte for control chars, NUL, `/`, or `\` even inside invalid UTF-8 runs.
    const decoded = seg.replace(/(?:%[0-9a-f]{2})+/giu, (run) => {
      for (let i = 0; i < run.length; i += 3) {
        const byte = Number.parseInt(run.slice(i + 1, i + 3), 16);
        if (byte <= 0x1f || byte === 0x7f || byte === 0x2f || byte === 0x5c) {
          hasForbiddenEncodedByte = true;
        }
      }
      try {
        return decodeURIComponent(run);
      } catch {
        // Non-UTF-8 `%XX` sequence (e.g. literal `%FF` in filename): keep raw text for re-encoding.
        return run;
      }
    });
    if (
      hasForbiddenEncodedByte ||
      !decoded ||
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      /[\u0000-\u001f\u007f]/u.test(decoded)
    ) {
      return undefined;
    }
    encodedSegments.push(encodeURIComponent(decoded));
  }
  return encodedSegments.join('/');
}

function pickBestTelegramPhoto(photos: readonly TelegramPhotoSize[]): TelegramPhotoSize | undefined {
  let best: TelegramPhotoSize | undefined;
  let bestPixels = -1;
  let bestSize = -1;
  for (const entry of photos) {
    if (!entry || typeof entry.file_id !== 'string' || !entry.file_id.trim()) continue;
    const pixels =
      (typeof entry.width === 'number' && Number.isFinite(entry.width) ? entry.width : 0) *
      (typeof entry.height === 'number' && Number.isFinite(entry.height) ? entry.height : 0);
    const size = typeof entry.file_size === 'number' && Number.isFinite(entry.file_size) ? entry.file_size : 0;
    if (pixels > bestPixels || (pixels === bestPixels && size >= bestSize)) {
      best = entry;
      bestPixels = pixels;
      bestSize = size;
    }
  }
  return best;
}

async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<{ ok: true; bytes: Buffer } | { ok: false; errorCode: string }> {
  if (signal.aborted) return { ok: false, errorCode: 'TELEGRAM_MEDIA_TIMEOUT' };
  const rawLength = response.headers.get('content-length');
  const contentLength = rawLength !== null ? Number(rawLength) : NaN;
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel().catch(() => {
      // Best-effort cancel of rejected oversized stream.
    });
    return { ok: false, errorCode: 'TELEGRAM_MEDIA_TOO_LARGE' };
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) return { ok: false, errorCode: 'TELEGRAM_MEDIA_TOO_LARGE' };
    if (buf.byteLength === 0) return { ok: false, errorCode: 'TELEGRAM_MEDIA_DOWNLOAD_FAILED' };
    return { ok: true, bytes: buf };
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      if (signal.aborted) {
        await reader.cancel().catch(() => {
          // Best-effort cancel on abort/timeout.
        });
        return { ok: false, errorCode: 'TELEGRAM_MEDIA_TIMEOUT' };
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {
          // Best-effort cancel when stream exceeds byte cap.
        });
        return { ok: false, errorCode: 'TELEGRAM_MEDIA_TOO_LARGE' };
      }
      chunks.push(Buffer.from(value));
    }
  } catch {
    if (signal.aborted) return { ok: false, errorCode: 'TELEGRAM_MEDIA_TIMEOUT' };
    return { ok: false, errorCode: 'TELEGRAM_MEDIA_DOWNLOAD_FAILED' };
  }
  if (total === 0) return { ok: false, errorCode: 'TELEGRAM_MEDIA_DOWNLOAD_FAILED' };
  return { ok: true, bytes: Buffer.concat(chunks, total) };
}

const TELEGRAM_REACTION_EMOJIS: Readonly<Record<ChannelReactionKind, string>> = {
  seen: '👀',
  done: '👍',
  stopped: '🛑',
  failed: '😢',
};

/**
 * Pure-local Telegram Bot API long-polling driver with zero external SDK
 * dependencies. Supports 15s getMe handshake, 429 retry_after backoff,
 * 409 conflict detection, bidirectional photo/file media, streaming progress
 * edits with Stop buttons, reactions, and inline keyboard approval buttons.
 */
export class TelegramChannelDriver implements ChannelDriver {
  readonly supportsStreamingEdit = true;
  readonly supportsStopButton = true;
  readonly supportsReactions = true;
  readonly maxOutboundMediaBytes = TELEGRAM_MEDIA_MAX_OUTBOUND_BYTES;
  private readonly apiBaseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly pollTimeoutSec: number;
  private readonly handshakeTimeoutMs: number;
  private readonly mediaDownloadTimeoutMs: number;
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
    this.mediaDownloadTimeoutMs = options.mediaDownloadTimeoutMs ?? TELEGRAM_MEDIA_DOWNLOAD_TIMEOUT_MS;
  }

  private parseApiResponse<T>(status: number, ok: boolean, raw: string): T {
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
      throw new HostError('CHANNEL_API_ERROR', { status });
    }
    if (!ok || parsed.ok !== true) {
      const code = parsed.error_code ?? status;
      if (code === 401 || code === 404) throw new HostError('CHANNEL_INVALID_TOKEN');
      if (code === 409) throw new HostError('CHANNEL_CONFLICT');
      if (code === 429) {
        const retryAfterMs =
          typeof parsed.parameters?.retry_after === 'number' ? parsed.parameters.retry_after * 1000 : 5_000;
        throw new HostError('CHANNEL_RATE_LIMITED', { retryAfterMs });
      }
      if (code === 400 && typeof parsed.description === 'string' && /file is too big/iu.test(parsed.description)) {
        throw new HostError('TELEGRAM_MEDIA_TOO_LARGE');
      }
      throw new HostError('CHANNEL_API_ERROR', {
        status: code,
        ...(typeof parsed.description === 'string' ? { description: parsed.description } : {}),
      });
    }
    return parsed.result as T;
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
      return this.parseApiResponse<T>(response.status, response.ok, raw);
    } catch (error) {
      if (error instanceof HostError) throw error;
      if (signal?.aborted) throw new HostError('CHANNEL_STOPPED');
      throw new HostError('CHANNEL_NETWORK_ERROR');
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  private async apiCallForm<T = Data>(
    method: string,
    form: FormData,
    timeoutMs = 60_000,
    signal?: AbortSignal,
  ): Promise<T> {
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await this.fetchImpl(`${this.apiBaseUrl}/bot${this.token}/${method}`, {
        method: 'POST',
        body: form,
        signal: controller.signal,
      });
      const raw = await response.text();
      return this.parseApiResponse<T>(response.status, response.ok, raw);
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
      const stopMatch = /^stop:([A-Za-z0-9_-]{8,128})$/.exec(raw);
      if (stopMatch && cq.message) {
        let answered = false;
        const answerOnce = async (text?: string, showAlert = false) => {
          if (answered) return;
          answered = true;
          await this.apiCall('answerCallbackQuery', {
            callback_query_id: cq.id,
            ...(text ? { text } : {}),
            ...(showAlert ? { show_alert: true } : {}),
          }).catch(() => {
            // Best-effort callback query acknowledgment.
          });
        };
        if (this.callbacks?.onStopAction) {
          await this.callbacks.onStopAction({
            channelId: this.channelId,
            platform: 'telegram',
            stopToken: stopMatch[1]!,
            operatorUserId: String(cq.from.id),
            chatId: String(cq.message.chat.id),
            messageId: String(cq.message.message_id),
            threadId: cq.message.message_thread_id !== undefined ? String(cq.message.message_thread_id) : undefined,
            respondEphemeral: (msg) => answerOnce(msg, true),
          });
        }
        await answerOnce();
        return;
      }
      const match = /^(allow_session|allow|deny):([A-Za-z0-9_-]+)$/.exec(raw);
      void this.apiCall('answerCallbackQuery', { callback_query_id: cq.id, text: match ? 'Received' : '' }).catch(
        () => {
          // Best-effort callback query acknowledgment.
        },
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
    const mediaRefs: InboundChannelMediaRef[] = [];

    if (Array.isArray(msg.photo) && msg.photo.length > 0) {
      const best = pickBestTelegramPhoto(msg.photo);
      if (best) {
        mediaRefs.push({
          kind: 'image',
          messageId: String(msg.message_id),
          fileKey: best.file_id.trim(),
          resourceType: 'image',
          fileName: `photo-${msg.message_id}.jpg`,
          mimeType: 'image/jpeg',
          ...(typeof best.file_size === 'number' && Number.isFinite(best.file_size)
            ? { byteLength: best.file_size }
            : {}),
        });
      }
    }

    if (msg.document && typeof msg.document.file_id === 'string' && msg.document.file_id.trim()) {
      const doc = msg.document;
      const fileName = sanitizeTelegramFileName(doc.file_name, `document-${msg.message_id}`);
      const mimeType = normalizeMime(doc.mime_type);
      const isImage = isInboundImageDocument(mimeType, fileName);
      mediaRefs.push({
        kind: isImage ? 'image' : 'file',
        messageId: String(msg.message_id),
        fileKey: doc.file_id.trim(),
        resourceType: isImage ? 'image' : 'file',
        fileName,
        ...(mimeType ? { mimeType } : {}),
        ...(typeof doc.file_size === 'number' && Number.isFinite(doc.file_size) ? { byteLength: doc.file_size } : {}),
      });
    }

    const unsupportedMediaKinds: Array<'image' | 'file' | 'video' | 'voice'> = [];
    if (!rawText && mediaRefs.length === 0) {
      if (msg.sticker) unsupportedMediaKinds.push('image');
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
    if (!cleanedText && mediaRefs.length === 0 && unsupportedMediaKinds.length === 0) return;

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
      ...(mediaRefs.length > 0 ? { mediaRefs } : {}),
      ...(unsupportedMediaKinds.length > 0 ? { unsupportedMediaKinds } : {}),
    });
  }

  async downloadInboundMedia(refs: InboundChannelMediaRef[]): Promise<DownloadedInboundMediaResult[]> {
    const capped = refs.slice(0, MAX_ATTACHMENTS_PER_MESSAGE);
    if (!this.token) {
      return capped.map((ref) => ({
        ok: false,
        errorCode: 'CHANNEL_NOT_CONNECTED',
        fileName: ref.fileName,
      }));
    }

    const results: DownloadedInboundMediaResult[] = [];
    for (const ref of capped) {
      const fallbackName = ref.kind === 'image' ? 'photo.jpg' : 'file';
      const fileName = sanitizeTelegramFileName(ref.fileName, fallbackName);
      const fileId = typeof ref.fileKey === 'string' ? ref.fileKey.trim() : '';
      if (!fileId) {
        results.push({ ok: false, errorCode: 'TELEGRAM_MEDIA_INVALID_KEY', fileName });
        continue;
      }
      if (typeof ref.byteLength === 'number' && ref.byteLength > TELEGRAM_MEDIA_MAX_INBOUND_BYTES) {
        results.push({ ok: false, errorCode: 'TELEGRAM_MEDIA_TOO_LARGE', fileName });
        continue;
      }

      let fileInfo: TelegramFileInfo;
      try {
        fileInfo = await this.apiCall<TelegramFileInfo>('getFile', { file_id: fileId }, this.mediaDownloadTimeoutMs);
      } catch (error) {
        const errorCode =
          error instanceof HostError && error.code === 'TELEGRAM_MEDIA_TOO_LARGE'
            ? 'TELEGRAM_MEDIA_TOO_LARGE'
            : 'TELEGRAM_MEDIA_DOWNLOAD_FAILED';
        results.push({ ok: false, errorCode, fileName });
        continue;
      }

      if (typeof fileInfo?.file_size === 'number' && fileInfo.file_size > TELEGRAM_MEDIA_MAX_INBOUND_BYTES) {
        results.push({ ok: false, errorCode: 'TELEGRAM_MEDIA_TOO_LARGE', fileName });
        continue;
      }

      const encodedPath = validateTelegramFilePath(fileInfo?.file_path);
      if (!encodedPath) {
        results.push({ ok: false, errorCode: 'TELEGRAM_MEDIA_INVALID_PATH', fileName });
        continue;
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.mediaDownloadTimeoutMs);
      try {
        const response = await this.fetchImpl(`${this.apiBaseUrl}/file/bot${this.token}/${encodedPath}`, {
          method: 'GET',
          // Block unexpected HTTP redirects so the bot token URL is never forwarded off-origin.
          redirect: 'error',
          signal: controller.signal,
        });
        if (!response.ok) {
          await response.body?.cancel().catch(() => {
            // Best-effort cancel of failed download response body.
          });
          results.push({ ok: false, errorCode: 'TELEGRAM_MEDIA_DOWNLOAD_FAILED', fileName });
          continue;
        }
        const payload = await readBoundedResponseBytes(response, TELEGRAM_MEDIA_MAX_INBOUND_BYTES, controller.signal);
        if (!payload.ok) {
          results.push({ ok: false, errorCode: payload.errorCode, fileName });
          continue;
        }
        const mimeType = inferTelegramMimeType(
          ref.mimeType,
          response.headers.get('content-type'),
          fileName,
          ref.kind === 'image',
        );
        const isImage = ref.kind === 'image' || isInboundImageDocument(mimeType, fileName);
        results.push({
          ok: true,
          bytes: payload.bytes,
          fileName,
          mimeType,
          isImage,
        });
      } catch {
        results.push({
          ok: false,
          errorCode: controller.signal.aborted ? 'TELEGRAM_MEDIA_TIMEOUT' : 'TELEGRAM_MEDIA_DOWNLOAD_FAILED',
          fileName,
        });
      } finally {
        clearTimeout(timer);
      }
    }
    return results;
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

  async sendText(
    chatId: string,
    text: string,
    replyToMessageId?: string,
    options?: { threadId?: string },
  ): Promise<{ messageId?: string }> {
    const numericThreadId = parseNumericId(options?.threadId);
    const numericReplyId = parseNumericId(replyToMessageId);
    let lastId: string | undefined;
    for (const part of chunkText(text)) {
      const res = await this.apiCall<{ message_id: number }>('sendMessage', {
        chat_id: chatId,
        text: part,
        ...(numericThreadId !== undefined ? { message_thread_id: numericThreadId } : {}),
        ...(numericReplyId !== undefined && !lastId ? { reply_to_message_id: numericReplyId } : {}),
      });
      lastId = String(res.message_id);
    }
    return { messageId: lastId };
  }

  async sendMedia(
    chatId: string,
    media: OutboundChannelMedia,
    options?: { replyToMessageId?: string; threadId?: string },
  ): Promise<{ messageId?: string }> {
    if (!this.token) throw new HostError('CHANNEL_NOT_CONNECTED');
    if (!media?.bytes || media.bytes.byteLength === 0) {
      throw new HostError('INVALID_FIELD', { field: 'media' });
    }
    if (media.bytes.byteLength > TELEGRAM_MEDIA_MAX_OUTBOUND_BYTES) {
      throw new HostError('CHANNEL_MEDIA_TOO_LARGE');
    }

    const fileName = sanitizeTelegramFileName(media.fileName, media.kind === 'image' ? 'image.png' : 'attachment');
    const mimeType = inferTelegramMimeType(media.mimeType, null, fileName, media.kind === 'image');
    const numericThreadId = parseNumericId(options?.threadId);
    const numericReplyId = parseNumericId(options?.replyToMessageId);

    const buildForm = (fieldName: 'photo' | 'document') => {
      const form = new FormData();
      form.set('chat_id', chatId);
      if (numericThreadId !== undefined) form.set('message_thread_id', String(numericThreadId));
      if (numericReplyId !== undefined) form.set('reply_to_message_id', String(numericReplyId));
      const blob = new Blob([new Uint8Array(media.bytes)], { type: mimeType });
      form.set(fieldName, blob, fileName);
      return form;
    };

    if (shouldSendAsTelegramPhoto(media, fileName, mimeType)) {
      try {
        const res = await this.apiCallForm<{ message_id: number }>('sendPhoto', buildForm('photo'));
        return { messageId: String(res.message_id) };
      } catch (error) {
        if (error instanceof HostError && error.code === 'CHANNEL_API_ERROR' && error.details?.status === 400) {
          const fallback = await this.apiCallForm<{ message_id: number }>('sendDocument', buildForm('document'));
          return { messageId: String(fallback.message_id) };
        }
        throw error;
      }
    }

    const res = await this.apiCallForm<{ message_id: number }>('sendDocument', buildForm('document'));
    return { messageId: String(res.message_id) };
  }

  async sendApprovalCard(
    chatId: string,
    spec: ApprovalCardSpec,
    options?: { threadId?: string },
  ): Promise<{ messageId?: string }> {
    const safe = normalizeImApprovalCardSpec('telegram', spec);
    const numericThreadId = parseNumericId(options?.threadId);
    const lines = [
      `[Approval Required] ${safe.title}`,
      `BOT: ${safe.executorName}`,
      ...(safe.sourceLabel ? [`Source: ${safe.sourceLabel}`] : []),
      safe.summary,
    ];
    const inlineKeyboard = safe.allowDisabled
      ? [[{ text: 'Decline', callback_data: `deny:${safe.attentionId}` }]]
      : [
          [
            { text: 'Allow once', callback_data: `allow:${safe.attentionId}` },
            { text: 'Decline', callback_data: `deny:${safe.attentionId}` },
          ],
          ...(safe.sessionApprovalEligible
            ? [[{ text: 'Allow for session', callback_data: `allow_session:${safe.attentionId}` }]]
            : []),
        ];
    const res = await this.apiCall<{ message_id: number }>('sendMessage', {
      chat_id: chatId,
      text: lines.join('\n'),
      ...(numericThreadId !== undefined ? { message_thread_id: numericThreadId } : {}),
      reply_markup: {
        inline_keyboard: inlineKeyboard,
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
    }).catch(() => {
      // Best-effort approval card cleanup.
    });
  }

  async createProgressPost(
    chatId: string,
    text: string,
    options?: { replyToMessageId?: string; threadId?: string; stopToken?: string },
  ): Promise<ProgressPostHandle> {
    const numericThreadId = parseNumericId(options?.threadId);
    const numericReplyId = parseNumericId(options?.replyToMessageId);
    const res = await this.apiCall<{ message_id: number }>('sendMessage', {
      chat_id: chatId,
      text: (text || 'Working…').slice(0, MAX_MESSAGE_LEN),
      ...(numericThreadId !== undefined ? { message_thread_id: numericThreadId } : {}),
      ...(numericReplyId !== undefined ? { reply_to_message_id: numericReplyId } : {}),
      ...(options?.stopToken
        ? {
            reply_markup: {
              inline_keyboard: [[{ text: 'Stop', callback_data: `stop:${options.stopToken}` }]],
            },
          }
        : {}),
    });
    return { messageId: String(res.message_id) };
  }

  async updateProgressPost(
    chatId: string,
    handle: ProgressPostHandle,
    text: string,
    options?: { stopToken?: string; final?: boolean },
  ): Promise<void> {
    const numericMessageId = parseNumericId(handle.messageId);
    if (numericMessageId === undefined) return;
    try {
      await this.apiCall('editMessageText', {
        chat_id: chatId,
        message_id: numericMessageId,
        text: (text || 'Done.').slice(0, MAX_MESSAGE_LEN),
        reply_markup:
          options?.stopToken && !options?.final
            ? { inline_keyboard: [[{ text: 'Stop', callback_data: `stop:${options.stopToken}` }]] }
            : { inline_keyboard: [] },
      });
    } catch (error) {
      const desc =
        error instanceof HostError && typeof error.details?.description === 'string' ? error.details.description : '';
      if (/message is not modified/iu.test(desc)) return;
      throw error;
    }
  }

  async addReaction(chatId: string, messageId: string, kind: ChannelReactionKind): Promise<void> {
    const numericMessageId = parseNumericId(messageId);
    if (numericMessageId === undefined) return;
    await this.apiCall('setMessageReaction', {
      chat_id: chatId,
      message_id: numericMessageId,
      reaction: [{ type: 'emoji', emoji: TELEGRAM_REACTION_EMOJIS[kind] }],
    }).catch(() => {
      // Best-effort reaction update; some Telegram chats disallow bot reactions.
    });
  }

  async removeReaction(chatId: string, messageId: string, _kind: 'seen'): Promise<void> {
    const numericMessageId = parseNumericId(messageId);
    if (numericMessageId === undefined) return;
    await this.apiCall('setMessageReaction', {
      chat_id: chatId,
      message_id: numericMessageId,
      reaction: [],
    }).catch(() => {
      // Best-effort reaction removal.
    });
  }
}
