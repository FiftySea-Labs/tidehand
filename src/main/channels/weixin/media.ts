import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import type { IlinkFetchLike } from './client';
import { asWeixinIlinkError, type WeixinMediaRef, WeixinIlinkError } from './protocol';
import { validateTencentMediaUrl } from './security';

export const WEIXIN_MEDIA_MAX_BYTES = 5 * 1024 * 1024;
export const WEIXIN_MEDIA_CIPHERTEXT_MAX_BYTES = WEIXIN_MEDIA_MAX_BYTES + 16;
export const WEIXIN_MEDIA_CACHE_TTL_MS = 24 * 60 * 60_000;
export const WEIXIN_MEDIA_TRANSFER_TIMEOUT_MS = 30_000;
export const WEIXIN_CDN_FALLBACK_ORIGIN = 'https://novac2c.cdn.weixin.qq.com';

function combineTransferAbortSignal(
  outer: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; timedOut: () => boolean; cleanup: () => void } {
  const controller = new AbortController();
  let timedOut = false;
  const onOuterAbort = () => controller.abort(outer?.reason);
  if (outer?.aborted) {
    controller.abort(outer.reason);
  } else {
    outer?.addEventListener('abort', onOuterAbort, { once: true });
  }
  const timer = setTimeout(
    () => {
      timedOut = true;
      controller.abort();
    },
    Math.max(50, timeoutMs),
  );
  timer.unref?.();
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      outer?.removeEventListener('abort', onOuterAbort);
    },
  };
}

export const IlinkUploadMediaType = {
  IMAGE: 1,
  VIDEO: 2,
  FILE: 3,
} as const;

export interface SniffedMediaInfo {
  mimeType: string;
  extension: string;
  isImage: boolean;
}

export interface PreparedWeixinUpload {
  aesKey: Buffer;
  aesKeyHex: string;
  aesKeyBase64: string;
  ciphertext: Buffer;
  fileKey: string;
  md5Hex: string;
  rawSize: number;
  encryptedSize: number;
}

function assertAes128Key(key: Uint8Array): Buffer {
  if (key.byteLength !== 16) {
    throw new WeixinIlinkError('WEIXIN_PROTOCOL_ERROR', 'iLink media AES key must be 16 bytes.', false);
  }
  return Buffer.from(key);
}

/**
 * Encrypts plaintext with AES-128-ECB + PKCS#7 padding for Tencent iLink CDN media transfer.
 */
export function encryptWeixinAes128Ecb(plaintext: Uint8Array, key: Uint8Array): Buffer {
  const cipher = createCipheriv('aes-128-ecb', assertAes128Key(key), null);
  return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}

/**
 * Decrypts ciphertext with AES-128-ECB + PKCS#7 padding from Tencent iLink CDN.
 */
export function decryptWeixinAes128Ecb(ciphertext: Uint8Array, key: Uint8Array): Buffer {
  const decipher = createDecipheriv('aes-128-ecb', assertAes128Key(key), null);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export function aes128EcbPaddedSize(plaintextSize: number): number {
  if (!Number.isSafeInteger(plaintextSize) || plaintextSize < 0) {
    throw new WeixinIlinkError('WEIXIN_PROTOCOL_ERROR', 'Media size must be a safe non-negative integer.', false);
  }
  return Math.ceil((plaintextSize + 1) / 16) * 16;
}

/**
 * Parses either a 32-char hex AES key (`image_item.aeskey`) or a Base64-encoded
 * 16-byte raw key / 32-char ASCII hex key (`media.aes_key`).
 */
export function parseWeixinAesKey(ref: Pick<WeixinMediaRef, 'aesKeyHex' | 'aesKeyBase64'>): Buffer {
  if (ref.aesKeyHex && /^[0-9a-fA-F]{32}$/.test(ref.aesKeyHex.trim())) {
    return Buffer.from(ref.aesKeyHex.trim(), 'hex');
  }
  if (!ref.aesKeyBase64?.trim()) {
    throw new WeixinIlinkError('WEIXIN_PROTOCOL_ERROR', 'iLink media omitted its AES key.', false);
  }
  const decoded = Buffer.from(ref.aesKeyBase64.trim(), 'base64');
  if (decoded.byteLength === 16) return decoded;
  if (decoded.byteLength === 32) {
    const ascii = decoded.toString('ascii');
    if (/^[0-9a-fA-F]{32}$/.test(ascii)) {
      return Buffer.from(ascii, 'hex');
    }
  }
  throw new WeixinIlinkError('WEIXIN_PROTOCOL_ERROR', 'iLink media AES key has an invalid encoding.', false);
}

/**
 * Sniffs common image and document types from magic bytes so decrypted WeChat
 * payloads receive accurate MIME types and safe file extensions.
 */
export function sniffWeixinMediaType(bytes: Uint8Array, fallbackName?: string): SniffedMediaInfo {
  const buf = Buffer.from(bytes);
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { mimeType: 'image/png', extension: '.png', isImage: true };
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mimeType: 'image/jpeg', extension: '.jpg', isImage: true };
  }
  if (buf.length >= 6 && buf.subarray(0, 6).toString('ascii').startsWith('GIF8')) {
    return { mimeType: 'image/gif', extension: '.gif', isImage: true };
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { mimeType: 'image/webp', extension: '.webp', isImage: true };
  }
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) {
    return { mimeType: 'image/bmp', extension: '.bmp', isImage: true };
  }
  if (buf.length >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-') {
    return { mimeType: 'application/pdf', extension: '.pdf', isImage: false };
  }

  const lowerExt = extname(fallbackName ?? '').toLowerCase();
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) {
    if (lowerExt === '.docx') {
      return {
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        extension: '.docx',
        isImage: false,
      };
    }
    if (lowerExt === '.xlsx') {
      return {
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        extension: '.xlsx',
        isImage: false,
      };
    }
    if (lowerExt === '.pptx') {
      return {
        mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        extension: '.pptx',
        isImage: false,
      };
    }
    return { mimeType: 'application/zip', extension: '.zip', isImage: false };
  }

  if (lowerExt === '.md' || lowerExt === '.markdown') {
    return { mimeType: 'text/markdown', extension: '.md', isImage: false };
  }
  if (lowerExt === '.csv') {
    return { mimeType: 'text/csv', extension: '.csv', isImage: false };
  }
  if (lowerExt === '.json') {
    return { mimeType: 'application/json', extension: '.json', isImage: false };
  }
  if (lowerExt === '.txt' || lowerExt === '.log') {
    return { mimeType: 'text/plain', extension: lowerExt, isImage: false };
  }
  return {
    mimeType: 'application/octet-stream',
    extension: lowerExt && /^[.][a-z0-9]{1,10}$/.test(lowerExt) ? lowerExt : '.bin',
    isImage: false,
  };
}

export function sanitizeWeixinFileName(
  rawName: string | undefined,
  fallbackExt: string,
  prefix = 'wechat-file',
): string {
  const base = rawName ? basename(rawName.replace(/\\/g, '/')) : '';
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 120);
  if (!cleaned) return `${prefix}${fallbackExt}`;
  return extname(cleaned) ? cleaned : `${cleaned}${fallbackExt}`;
}

function buildDownloadUrl(ref: WeixinMediaRef): URL {
  if (ref.downloadUrl?.trim()) {
    return validateTencentMediaUrl(ref.downloadUrl);
  }
  if (!ref.encryptedQuery?.trim()) {
    throw new WeixinIlinkError('WEIXIN_PROTOCOL_ERROR', 'iLink media omitted its download reference.', false);
  }
  const url = new URL('/c2c/download', WEIXIN_CDN_FALLBACK_ORIGIN);
  url.searchParams.set('encrypted_query_param', ref.encryptedQuery.trim());
  return validateTencentMediaUrl(url.toString());
}

async function readBoundedBytes(response: Response, maxBytes: number, signal?: AbortSignal): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new WeixinIlinkError('WEIXIN_MEDIA_TOO_LARGE', 'WeChat media exceeded the 5 MB size limit.', false);
  }
  if (!response.body) {
    const raw = Buffer.from(await response.arrayBuffer());
    if (raw.byteLength > maxBytes) {
      throw new WeixinIlinkError('WEIXIN_MEDIA_TOO_LARGE', 'WeChat media exceeded the 5 MB size limit.', false);
    }
    return raw;
  }
  const reader = response.body.getReader();
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  if (signal?.aborted) {
    void reader.cancel().catch(() => {});
    throw new WeixinIlinkError('WEIXIN_ABORTED', 'WeChat media read cancelled.', false);
  }
  signal?.addEventListener('abort', onAbort, { once: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new WeixinIlinkError('WEIXIN_MEDIA_TOO_LARGE', 'WeChat media exceeded the 5 MB size limit.', false);
      }
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
}

/**
 * Downloads, decrypts, and verifies an inbound WeChat CDN media payload.
 * Enforces official Tencent HTTPS origin, manual redirect blocking (SSRF guard),
 * per-transfer timeout, 5 MiB ceiling, AES-128-ECB decryption, exact file length
 * check, and MD5 check.
 */
export async function downloadWeixinMedia(
  ref: WeixinMediaRef,
  fetchImpl: IlinkFetchLike,
  signal?: AbortSignal,
  timeoutMs = WEIXIN_MEDIA_TRANSFER_TIMEOUT_MS,
): Promise<{ bytes: Buffer; mimeType: string; fileName: string; isImage: boolean }> {
  if (
    (ref.byteLength !== undefined && ref.byteLength > WEIXIN_MEDIA_MAX_BYTES) ||
    (ref.encryptedByteLength !== undefined && ref.encryptedByteLength > WEIXIN_MEDIA_CIPHERTEXT_MAX_BYTES)
  ) {
    throw new WeixinIlinkError('WEIXIN_MEDIA_TOO_LARGE', 'WeChat media metadata exceeded the 5 MB size limit.', false);
  }

  const targetUrl = buildDownloadUrl(ref);
  const combined = combineTransferAbortSignal(signal, timeoutMs);
  let encrypted: Buffer;
  try {
    let response: Response;
    try {
      response = await fetchImpl(targetUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: combined.signal,
      });
    } catch (error) {
      if (error instanceof WeixinIlinkError) throw error;
      if (signal?.aborted) {
        throw new WeixinIlinkError('WEIXIN_ABORTED', 'WeChat media download cancelled.', false, { cause: error });
      }
      if (combined.timedOut()) {
        throw new WeixinIlinkError('WEIXIN_TIMEOUT', 'WeChat media download timed out.', true, { cause: error });
      }
      throw asWeixinIlinkError(error);
    }
    if (response.status >= 300 && response.status < 400) {
      throw new WeixinIlinkError(
        'WEIXIN_PROTOCOL_ERROR',
        `Unexpected HTTP redirect (${response.status}) during WeChat media download.`,
        false,
        { status: response.status },
      );
    }
    if (!response.ok) {
      throw new WeixinIlinkError(
        'WEIXIN_NETWORK_OFFLINE',
        `WeChat media download failed with HTTP ${response.status}.`,
        response.status >= 500,
        { status: response.status },
      );
    }
    try {
      encrypted = await readBoundedBytes(response, WEIXIN_MEDIA_CIPHERTEXT_MAX_BYTES, combined.signal);
    } catch (error) {
      if (signal?.aborted) {
        throw new WeixinIlinkError('WEIXIN_ABORTED', 'WeChat media download cancelled.', false, { cause: error });
      }
      if (combined.timedOut()) {
        throw new WeixinIlinkError('WEIXIN_TIMEOUT', 'WeChat media download timed out.', true, { cause: error });
      }
      if (error instanceof WeixinIlinkError) throw error;
      throw asWeixinIlinkError(error);
    }
  } finally {
    combined.cleanup();
  }

  if (encrypted.byteLength === 0) {
    throw new WeixinIlinkError('WEIXIN_BAD_RESPONSE', 'WeChat media download returned empty body.', false);
  }

  let plaintext: Buffer;
  try {
    plaintext = decryptWeixinAes128Ecb(encrypted, parseWeixinAesKey(ref));
  } catch (error) {
    if (error instanceof WeixinIlinkError) throw error;
    throw new WeixinIlinkError('WEIXIN_PROTOCOL_ERROR', 'WeChat media decryption failed.', false, { cause: error });
  }

  if (plaintext.byteLength === 0) {
    throw new WeixinIlinkError('WEIXIN_BAD_RESPONSE', 'WeChat media decrypted to an empty payload.', false);
  }
  if (plaintext.byteLength > WEIXIN_MEDIA_MAX_BYTES) {
    throw new WeixinIlinkError('WEIXIN_MEDIA_TOO_LARGE', 'WeChat media plaintext exceeded the 5 MB limit.', false);
  }
  if (ref.kind === 'file' && ref.byteLength !== undefined && plaintext.byteLength !== ref.byteLength) {
    throw new WeixinIlinkError('WEIXIN_PROTOCOL_ERROR', 'WeChat file byte length did not match metadata.', false);
  }
  if (ref.md5Hex?.trim()) {
    const actualMd5 = createHash('md5').update(plaintext).digest('hex');
    if (actualMd5 !== ref.md5Hex.trim().toLowerCase()) {
      throw new WeixinIlinkError('WEIXIN_PROTOCOL_ERROR', 'WeChat media MD5 checksum mismatch.', false);
    }
  }

  const sniffed = sniffWeixinMediaType(plaintext, ref.fileName);
  const fileName = sanitizeWeixinFileName(
    ref.fileName,
    sniffed.extension,
    sniffed.isImage || ref.kind === 'image' ? 'wechat-image' : 'wechat-file',
  );
  return {
    bytes: plaintext,
    mimeType: sniffed.mimeType,
    fileName,
    isImage: sniffed.isImage || ref.kind === 'image',
  };
}

/**
 * Prepares random per-file AES-128-ECB key, encrypted ciphertext, fileKey, and MD5
 * for uploading an outbound image or file to Tencent's iLink CDN.
 */
export function prepareWeixinUpload(bytes: Uint8Array): PreparedWeixinUpload {
  if (bytes.byteLength === 0) {
    throw new WeixinIlinkError('WEIXIN_PROTOCOL_ERROR', 'WeChat outbound media cannot be empty.', false);
  }
  if (bytes.byteLength > WEIXIN_MEDIA_MAX_BYTES) {
    throw new WeixinIlinkError('WEIXIN_MEDIA_TOO_LARGE', 'WeChat outbound media must be 5 MB or smaller.', false);
  }
  const aesKey = randomBytes(16);
  const aesKeyHex = aesKey.toString('hex');
  const ciphertext = encryptWeixinAes128Ecb(bytes, aesKey);
  return {
    aesKey,
    aesKeyHex,
    // iLink sendmessage media.aes_key encodes the 32-char ASCII hex string in Base64.
    aesKeyBase64: Buffer.from(aesKeyHex, 'ascii').toString('base64'),
    ciphertext,
    fileKey: randomBytes(16).toString('hex'),
    md5Hex: createHash('md5').update(bytes).digest('hex'),
    rawSize: bytes.byteLength,
    encryptedSize: ciphertext.byteLength,
  };
}

/**
 * Uploads AES-128-ECB encrypted ciphertext to Tencent's official CDN upload URL
 * and returns the `x-encrypted-param` handle required by `sendmessage`.
 */
export async function uploadWeixinCiphertext(
  params: {
    uploadFullUrl?: string;
    uploadParam?: string;
    fileKey: string;
    ciphertext: Uint8Array;
  },
  fetchImpl: IlinkFetchLike,
  signal?: AbortSignal,
  timeoutMs = WEIXIN_MEDIA_TRANSFER_TIMEOUT_MS,
): Promise<string> {
  let targetUrl: URL;
  if (params.uploadFullUrl?.trim()) {
    targetUrl = validateTencentMediaUrl(params.uploadFullUrl);
  } else if (params.uploadParam?.trim()) {
    const fallback = new URL('/c2c/upload', WEIXIN_CDN_FALLBACK_ORIGIN);
    fallback.searchParams.set('encrypted_query_param', params.uploadParam.trim());
    fallback.searchParams.set('filekey', params.fileKey);
    targetUrl = validateTencentMediaUrl(fallback.toString());
  } else {
    throw new WeixinIlinkError('WEIXIN_BAD_RESPONSE', 'iLink omitted its media upload URL.', true);
  }

  const combined = combineTransferAbortSignal(signal, timeoutMs);
  let response: Response;
  try {
    response = await fetchImpl(targetUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: Buffer.from(params.ciphertext),
      redirect: 'manual',
      signal: combined.signal,
    });
  } catch (error) {
    if (error instanceof WeixinIlinkError) throw error;
    if (signal?.aborted) {
      throw new WeixinIlinkError('WEIXIN_ABORTED', 'WeChat media upload cancelled.', false, { cause: error });
    }
    if (combined.timedOut()) {
      throw new WeixinIlinkError('WEIXIN_TIMEOUT', 'WeChat media upload timed out.', true, { cause: error });
    }
    throw asWeixinIlinkError(error);
  } finally {
    combined.cleanup();
  }

  if (response.status >= 300 && response.status < 400) {
    throw new WeixinIlinkError(
      'WEIXIN_PROTOCOL_ERROR',
      `Unexpected HTTP redirect (${response.status}) during WeChat media upload.`,
      false,
      { status: response.status },
    );
  }
  if (!response.ok || response.status !== 200) {
    throw new WeixinIlinkError(
      'WEIXIN_NETWORK_OFFLINE',
      `WeChat media upload failed with HTTP ${response.status}.`,
      response.status >= 500,
      { status: response.status },
    );
  }
  const encryptedParam = response.headers.get('x-encrypted-param')?.trim();
  if (!encryptedParam) {
    throw new WeixinIlinkError('WEIXIN_BAD_RESPONSE', 'WeChat media upload omitted x-encrypted-param.', true);
  }
  return encryptedParam;
}

function safeSegment(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '');
  return cleaned.slice(0, 120) || 'default';
}

/**
 * Manages temporary per-channel media files under `<userData>/channel-media/<channelId>/`
 * with strict 0o600/0o700 permissions, automatic 24-hour TTL sweeping, and complete
 * physical deletion on channel unbind, owner reset, or removal.
 */
export class WeixinMediaCache {
  constructor(private readonly rootDir?: string) {}

  channelDir(channelId: string): string | undefined {
    if (!this.rootDir) return undefined;
    return join(this.rootDir, safeSegment(channelId));
  }

  writeTempFile(channelId: string, fileName: string, bytes: Uint8Array): string | undefined {
    const dir = this.channelDir(channelId);
    if (!dir) return undefined;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Ignore chmod failures on filesystems that do not support POSIX modes.
    }
    const safeName = sanitizeWeixinFileName(fileName, '.bin');
    const filePath = join(dir, `${Date.now()}-${randomUUID().slice(0, 8)}-${safeName}`);
    writeFileSync(filePath, bytes, { mode: 0o600 });
    return filePath;
  }

  deleteFile(filePath: string | undefined): void {
    if (!filePath || !this.rootDir) return;
    if (!filePath.startsWith(this.rootDir)) return;
    try {
      unlinkSync(filePath);
    } catch {
      // Ignore already-deleted or concurrent sweep races.
    }
  }

  sweepExpired(now = Date.now(), ttlMs = WEIXIN_MEDIA_CACHE_TTL_MS): number {
    if (!this.rootDir || !existsSync(this.rootDir)) return 0;
    let removed = 0;
    for (const channelEntry of readdirSync(this.rootDir, { withFileTypes: true })) {
      if (!channelEntry.isDirectory()) continue;
      const channelPath = join(this.rootDir, channelEntry.name);
      let remaining = 0;
      for (const fileEntry of readdirSync(channelPath, { withFileTypes: true })) {
        const fullPath = join(channelPath, fileEntry.name);
        if (!fileEntry.isFile()) {
          remaining += 1;
          continue;
        }
        try {
          const stat = statSync(fullPath);
          if (now - stat.mtimeMs >= ttlMs) {
            unlinkSync(fullPath);
            removed += 1;
          } else {
            remaining += 1;
          }
        } catch {
          // Ignore races with concurrent removal.
        }
      }
      if (remaining === 0) {
        try {
          rmSync(channelPath, { recursive: true, force: true });
        } catch {
          // Ignore directory removal races.
        }
      }
    }
    return removed;
  }

  purgeChannel(channelId: string): void {
    const dir = this.channelDir(channelId);
    if (!dir || !existsSync(dir)) return;
    rmSync(dir, { recursive: true, force: true });
  }
}
