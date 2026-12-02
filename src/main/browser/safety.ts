import { isIP } from 'node:net';
import { HostError } from '../../shared/host';
import { isCloudMetadataIp, isLocalHostname, isLoopbackIp, isPrivateOrReservedIp } from '../domains/net-guard';
import type { BrowserInspection, BrowserPageSignals } from './types';

export function parseBrowserElementRef(ref: string): { revision: number; index: number } | null {
  const match = /^r(\d+):e(\d+)$/.exec(ref.trim());
  if (!match) return null;
  return { revision: Number(match[1]), index: Number(match[2]) };
}

export function isOAuthNavigationUrl(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl);
    return /oauth|authorize/i.test(url.pathname) && url.searchParams.has('client_id');
  } catch {
    return false;
  }
}

function hostMatchesAllowlist(host: string, allowedDomains: readonly string[]): boolean {
  return allowedDomains.some((domain) => {
    const normalized = domain.trim().toLowerCase().replace(/^\*\./, '');
    return Boolean(normalized) && (host === normalized || host.endsWith(`.${normalized}`));
  });
}

function isLocalOrPrivateHost(host: string): boolean {
  const bare = host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/gu, '');
  if (!bare) return true;
  if (isIP(bare)) return isPrivateOrReservedIp(bare);
  return isLocalHostname(bare);
}

/**
 * Validates that a browser URL uses HTTP(S), never targets cloud metadata IPs,
 * and obeys optional domain allowlists.
 */
export function validateBrowserUrl(rawUrl: string, allowedDomains: readonly string[]): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new HostError('BROWSER_URL_INVALID');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new HostError('BROWSER_URL_BLOCKED', { protocol: parsed.protocol });
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, '');
  if (!host) throw new HostError('BROWSER_URL_INVALID');
  if (isIP(host) && isCloudMetadataIp(host)) {
    throw new HostError('BROWSER_SSRF_BLOCKED', { reason: 'CLOUD_METADATA_IP', host });
  }
  if (host === 'metadata.google.internal' || host === 'metadata.goog') {
    throw new HostError('BROWSER_SSRF_BLOCKED', { reason: 'CLOUD_METADATA_HOST', host });
  }
  if (allowedDomains.length > 0 && !hostMatchesAllowlist(host, allowedDomains)) {
    throw new HostError('BROWSER_DOMAIN_BLOCKED', { hostname: host });
  }
  return parsed.href;
}

/**
 * Classifies a navigation URL for F10 sensitivity and localhost review gating.
 * - Cloud metadata IPs and non-HTTP(S) schemes are hard-blocked.
 * - OAuth authorization URLs always require L3 review.
 * - `localhost` / loopback / private hosts require single-call approval unless
 *   explicitly enabled in settings (`allowLocalhost`) or explicitly listed in `allowedDomains`.
 */
export function inspectNavigationUrl(
  rawUrl: string,
  options: { allowedDomains: readonly string[]; allowLocalhost: boolean },
): BrowserInspection & { url: string } {
  const url = validateBrowserUrl(rawUrl, options.allowedDomains);
  const parsed = new URL(url);
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, '');

  if (isOAuthNavigationUrl(url)) {
    return { url, sensitive: true, requiresApproval: true, reason: 'OAUTH_AUTHORIZE_PAGE' };
  }

  const explicitlyAllowlisted = options.allowedDomains.length > 0 && hostMatchesAllowlist(host, options.allowedDomains);
  const isLoopback = host === 'localhost' || host.endsWith('.localhost') || (Boolean(isIP(host)) && isLoopbackIp(host));
  if (isLoopback && !options.allowLocalhost && !explicitlyAllowlisted) {
    return {
      url,
      sensitive: false,
      requiresApproval: true,
      reason: 'LOCALHOST_ACCESS_REVIEW',
      targetDescription: `Localhost (${parsed.host})`,
    };
  }
  if (!isLoopback && isLocalOrPrivateHost(host) && !explicitlyAllowlisted) {
    return {
      url,
      sensitive: true,
      requiresApproval: true,
      reason: 'PRIVATE_NETWORK_REVIEW',
      targetDescription: `Private network (${parsed.host})`,
    };
  }
  return { url, sensitive: false, requiresApproval: false };
}

const PAYMENT_LABEL_RE =
  /\b(?:pay|buy|checkout|purchase|order|donate|transfer|place order)\b|支付|付款|下单|结算|购买|转账|打赏/iu;
const DELETE_LABEL_RE = /\b(?:delete|remove|destroy|purge|erase|deactivate)\b|删除|移除|销毁|注销|清空/iu;

export interface ElementSensitivityProbe {
  tag?: string;
  type?: string;
  role?: string;
  autocomplete?: string;
  name?: string;
  label?: string;
  href?: string;
  hasDownload?: boolean;
  pageUrl?: string;
}

/**
 * Heuristic element sensitivity classifier for credential, payment, and sensitive form controls.
 */
export function classifyElementSensitivity(
  action: 'click' | 'type' | 'fill' | 'press' | 'select' | 'check' | 'hover' | 'scroll' | 'wait',
  probe: ElementSensitivityProbe,
): BrowserInspection {
  const tag = (probe.tag ?? '').toLowerCase();
  const type = (probe.type ?? '').toLowerCase();
  const ac = (probe.autocomplete ?? '').toLowerCase();
  const name = probe.name ?? '';
  const label = (probe.label ?? '').trim();

  if (type === 'password' || ac.includes('password') || /\bpassword\b|密码/iu.test(name)) {
    return {
      sensitive: true,
      requiresApproval: true,
      reason: 'PASSWORD_FIELD',
      targetDescription: label || name || 'password field',
    };
  }
  if (ac.startsWith('cc-') || /\b(?:card|cvv|cvc|pan|expir)/iu.test(name)) {
    return {
      sensitive: true,
      requiresApproval: true,
      reason: 'PAYMENT_FIELD',
      targetDescription: label || name || 'payment field',
    };
  }
  if (probe.pageUrl && isOAuthNavigationUrl(probe.pageUrl) && (action === 'click' || action === 'press')) {
    return {
      sensitive: true,
      requiresApproval: true,
      reason: 'OAUTH_AUTHORIZE_PAGE',
      targetDescription: label || 'OAuth authorization',
    };
  }
  if (tag === 'a' && (probe.hasDownload || /oauth|authorize/i.test(probe.href ?? ''))) {
    return {
      sensitive: true,
      requiresApproval: true,
      reason: 'SENSITIVE_LINK',
      targetDescription: label || probe.href,
    };
  }
  if ((action === 'click' || action === 'press') && label) {
    if (PAYMENT_LABEL_RE.test(label)) {
      return { sensitive: true, requiresApproval: true, reason: 'PAYMENT_ACTION', targetDescription: label };
    }
    if (DELETE_LABEL_RE.test(label)) {
      return { sensitive: true, requiresApproval: true, reason: 'DELETE_ACTION', targetDescription: label };
    }
  }
  return { sensitive: false };
}

const EVAL_PASSWORD_EXPR_RE =
  /type\s*=\s*['"]?password\b|autocomplete\s*=\s*['"]?(?:current|new)-password\b|\.type\s*===?\s*['"]password['"]|input\[[^\]]*password[^\]]*\]/i;
const EVAL_PAYMENT_EXPR_RE = /autocomplete\s*=\s*['"]?cc-|input\[[^\]]*(?:card|cvv|cvc|cc-)[^\]]*\]/i;
const PAYMENT_URL_RE = /\/(?:checkout|pay|payment|billing|cart\/pay)\b/i;

/**
 * Classifies `browser_evaluate` calls against the narrow password/payment safety floor
 * so trusted runs still require explicit confirmation on login/checkout pages or when
 * evaluating expressions targeting password or payment inputs.
 */
export function classifyBrowserEvaluateSensitivity(
  expression: string,
  context: {
    url?: string;
    hasPasswordInput?: boolean;
    hasPaymentInput?: boolean;
    isTainted?: boolean;
  } = {},
): BrowserInspection {
  if (context.isTainted) {
    return {
      sensitive: true,
      requiresApproval: true,
      reason: 'PASSWORD_FIELD',
      targetDescription: 'JavaScript evaluation on password-tainted tab',
    };
  }
  if (EVAL_PASSWORD_EXPR_RE.test(expression)) {
    return {
      sensitive: true,
      requiresApproval: true,
      reason: 'PASSWORD_FIELD',
      targetDescription: 'JavaScript evaluation referencing password input',
    };
  }
  if (EVAL_PAYMENT_EXPR_RE.test(expression)) {
    return {
      sensitive: true,
      requiresApproval: true,
      reason: 'PAYMENT_FIELD',
      targetDescription: 'JavaScript evaluation referencing payment field',
    };
  }
  if (context.hasPasswordInput) {
    return {
      sensitive: true,
      requiresApproval: true,
      reason: 'PASSWORD_FIELD',
      targetDescription: 'JavaScript evaluation on page with password input',
    };
  }
  if (context.hasPaymentInput || (context.url && PAYMENT_URL_RE.test(context.url))) {
    return {
      sensitive: true,
      requiresApproval: true,
      reason: 'PAYMENT_FIELD',
      targetDescription: 'JavaScript evaluation on payment/checkout page',
    };
  }
  return { sensitive: false };
}

/**
 * Lightweight page signal detector for login walls and interactive anti-bot challenges.
 * Guides models to call `browser_handoff` instead of blind retries.
 */
export function detectPageSignals(input: {
  url: string;
  title: string;
  text: string;
  hasPasswordInput?: boolean;
}): BrowserPageSignals {
  const signals: BrowserPageSignals = {};
  const lowerUrl = input.url.toLowerCase();
  const sample = `${input.title}\n${input.text.slice(0, 2500)}`.toLowerCase();

  if (
    input.hasPasswordInput ||
    /(?:\/login|\/signin|\/sign-in|\/i\/flow\/login|\/accounts\/login|\/session)/i.test(lowerUrl)
  ) {
    signals.loginWall = true;
  }

  if (/just a moment|attention required|cf-turnstile|verify you are human|cloudflare/i.test(sample)) {
    signals.challenge = 'cloudflare';
  } else if (/recaptcha|g-recaptcha|i'm not a robot/i.test(sample)) {
    signals.challenge = 'recaptcha';
  } else if (/hcaptcha/i.test(sample)) {
    signals.challenge = 'hcaptcha';
  } else if (/captcha|滑块验证|人机验证|安全验证|请输入验证码/i.test(sample)) {
    signals.challenge = 'captcha';
  }

  return signals;
}

/**
 * Tracks tabs that have touched a password field using origin-scoped secret tainting.
 * While a tab remains on the tainted origin, arbitrary JS evaluation and raw network
 * inspection are blocked to prevent credential exfiltration.
 */
export class SecretTaintTracker {
  private readonly tainted = new Map<string, { origin: string; taintedAt: number }>();

  mark(tabId: string, url: string): void {
    const origin = safeOrigin(url);
    if (!origin) return;
    this.tainted.set(tabId, { origin, taintedAt: Date.now() });
  }

  isTainted(tabId: string, currentUrl: string): boolean {
    const entry = this.tainted.get(tabId);
    if (!entry) return false;
    const currentOrigin = safeOrigin(currentUrl);
    if (!currentOrigin || currentOrigin !== entry.origin) {
      this.tainted.delete(tabId);
      return false;
    }
    return true;
  }

  clear(tabId: string): void {
    this.tainted.delete(tabId);
  }
}

function safeOrigin(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}
