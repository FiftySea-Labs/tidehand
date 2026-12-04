import { randomBytes } from 'node:crypto';
import { WeixinIlinkError } from './protocol';

const OFFICIAL_MEDIA_HOSTS = new Set([
  'novac2c.cdn.weixin.qq.com',
  'ilinkai.weixin.qq.com',
  'wx.qlogo.cn',
  'thirdwx.qlogo.cn',
  'res.wx.qq.com',
  'mmbiz.qpic.cn',
  'mmbiz.qlogo.cn',
]);

export function isOfficialWeixinHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === 'weixin.qq.com' ||
    lower.endsWith('.weixin.qq.com') ||
    lower === 'wechat.qq.com' ||
    lower.endsWith('.wechat.qq.com') ||
    lower === 'wechat.com' ||
    lower.endsWith('.wechat.com')
  );
}

/**
 * Validates that an iLink API origin returned by QR login or redirect is a
 * credential-free official Tencent HTTPS default-port origin (SSRF guard).
 */
export function validateTencentIlinkBaseUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new WeixinIlinkError('WEIXIN_PROTOCOL_ERROR', 'iLink base URL is invalid.', false);
  }
  if (
    url.protocol !== 'https:' ||
    url.username !== '' ||
    url.password !== '' ||
    (url.port !== '' && url.port !== '443') ||
    url.search !== '' ||
    url.hash !== '' ||
    (url.pathname !== '/' && url.pathname !== '') ||
    !isOfficialWeixinHost(url.hostname)
  ) {
    throw new WeixinIlinkError(
      'WEIXIN_PROTOCOL_ERROR',
      'iLink base URL must be a credential-free official Tencent HTTPS origin.',
      false,
    );
  }
  return new URL(`${url.origin}/`);
}

/**
 * Validates a QR authorization content URL returned by `get_bot_qrcode`.
 */
export function validateTencentQrUrl(raw: string): string {
  const trimmed = raw.trim();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new WeixinIlinkError('WEIXIN_BAD_RESPONSE', 'iLink returned an invalid QR URL.', false);
  }
  if (
    url.protocol !== 'https:' ||
    url.username !== '' ||
    url.password !== '' ||
    (url.port !== '' && url.port !== '443') ||
    !isOfficialWeixinHost(url.hostname)
  ) {
    throw new WeixinIlinkError('WEIXIN_BAD_RESPONSE', 'iLink returned an untrusted QR URL.', false);
  }
  return url.toString();
}

/**
 * Validates a Tencent CDN media download/upload URL (prevents SSRF and scheme downgrade).
 */
export function validateTencentMediaUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new WeixinIlinkError('WEIXIN_PROTOCOL_ERROR', 'iLink media URL is invalid.', false);
  }
  if (
    url.protocol !== 'https:' ||
    url.username !== '' ||
    url.password !== '' ||
    (url.port !== '' && url.port !== '443') ||
    (!OFFICIAL_MEDIA_HOSTS.has(url.hostname.toLowerCase()) && !isOfficialWeixinHost(url.hostname))
  ) {
    throw new WeixinIlinkError(
      'WEIXIN_PROTOCOL_ERROR',
      'iLink media URL must be a credential-free official Tencent HTTPS URL.',
      false,
    );
  }
  return url;
}

/**
 * Validates a `redirect_host` value from `scaned_but_redirect` and returns a safe origin.
 */
export function validateTencentRedirectHost(redirectHost: string): string {
  const trimmed = redirectHost.trim();
  if (!trimmed || !/^[A-Za-z0-9.-]+$/.test(trimmed)) {
    throw new WeixinIlinkError('WEIXIN_BAD_RESPONSE', 'iLink returned an invalid redirect host.', true);
  }
  return validateTencentIlinkBaseUrl(`https://${trimmed}`).origin;
}

/**
 * Sanitizes a User-Agent-like `bot_agent` token string.
 */
export function sanitizeBotAgent(raw: string): string {
  const productRe = /^[A-Za-z0-9_.-]{1,32}\/[A-Za-z0-9_.+-]{1,32}$/;
  const accepted = raw
    .trim()
    .split(/\s+/)
    .filter((token) => productRe.test(token));
  const out: string[] = [];
  let len = 0;
  for (const token of accepted) {
    const next = len + (out.length ? 1 : 0) + Buffer.byteLength(token);
    if (next > 256) break;
    out.push(token);
    len = next;
  }
  return out.join(' ') || 'TideHand/0.1.0';
}

/**
 * Generates a fresh per-request Base64-encoded random uint32 string for `X-WECHAT-UIN`.
 */
export function randomWechatUin(): string {
  return Buffer.from(String(randomBytes(4).readUInt32BE(0)), 'utf8').toString('base64');
}
