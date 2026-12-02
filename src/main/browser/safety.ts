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
const EVAL_CREDENTIAL_EXFIL_RE =
  /\bdocument\s*(?:\?\.\s*cookie|\.\s*cookie|\?\.\s*\[\s*['"]cookie['"]\s*\]|\[\s*['"]cookie['"]\s*\])|\bcookieStore\b|(?:password|passcode|passwd|secret)[\s\S]{0,160}\.\s*value\b/i;
const EVAL_PAYMENT_EXPR_RE =
  /autocomplete\s*=\s*['"]?cc-|input\[[^\]]*(?:card[-_]?number|credit[-_]?card|cvv|cvc|security[-_]?code|cc-)[^\]]*\]|(?:card[-_]?number|credit[-_]?card|cvv|cvc|security[-_]?code)[\s\S]{0,160}\.\s*value\b/i;
const PAYMENT_URL_PATH_RE = /(?:^|\/)(?:checkout|pay|payment|billing|cart\/pay)(?:\/|$)/i;

function isPaymentPageUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return PAYMENT_URL_PATH_RE.test(parsed.pathname);
  } catch {
    return false;
  }
}

export const SECRET_TAINT_TTL_MS = 15 * 60_000;

/**
 * Classifies `browser_evaluate` calls against the target-oriented password/payment
 * safety floor:
 * - Tainted pages (where a password or Vault secret was recently entered on the
 *   same origin + path) are hard-blocked synchronously without prompting.
 * - Expressions referencing password/credential extraction or payment inputs
 *   require explicit high-risk confirmation with distinct reason codes.
 * - Active payment/checkout pages require explicit high-risk confirmation.
 * - Benign page queries or same-origin API checks on pages that merely contain
 *   a login modal or password input are NOT misclassified as password field edits;
 *   login wall signals are surfaced separately in tool results.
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
  const pageUrl = context.url;
  if (context.isTainted) {
    return {
      sensitive: true,
      requiresApproval: false,
      hardBlockCode: 'BROWSER_SECRET_TAINT_BLOCKED',
      reason: 'BROWSER_SECRET_TAINT_BLOCKED',
      pageUrl,
      targetDescription: 'JavaScript evaluation blocked on password-tainted page',
    };
  }
  if (EVAL_PASSWORD_EXPR_RE.test(expression) || EVAL_CREDENTIAL_EXFIL_RE.test(expression)) {
    return {
      sensitive: true,
      requiresApproval: true,
      reason: 'BROWSER_EVAL_PASSWORD_ACCESS',
      pageUrl,
      targetDescription: 'JavaScript evaluation accessing password or credential data',
    };
  }
  if (EVAL_PAYMENT_EXPR_RE.test(expression)) {
    return {
      sensitive: true,
      requiresApproval: true,
      reason: 'BROWSER_EVAL_PAYMENT_ACCESS',
      pageUrl,
      targetDescription: 'JavaScript evaluation accessing payment fields',
    };
  }
  if (context.hasPaymentInput || isPaymentPageUrl(pageUrl)) {
    return {
      sensitive: true,
      requiresApproval: true,
      reason: 'BROWSER_EVAL_PAYMENT_PAGE',
      pageUrl,
      targetDescription: 'JavaScript evaluation on payment or checkout page',
    };
  }
  return { sensitive: false, ...(pageUrl ? { pageUrl } : {}) };
}

/**
 * Lightweight page signal detector for login walls and interactive anti-bot challenges.
 * Guides models to call `browser_handoff` in interactive runs or report sign-in expiry
 * immediately in unattended runs instead of blind retries.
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
 * Tracks tabs that have touched a password field using path-scoped secret tainting
 * (`origin + pathname`) with a bounded TTL. While a tab stays on that tainted page
 * within the TTL window, arbitrary JS evaluation and raw network inspection are
 * blocked to prevent credential exfiltration. Navigating to a different path on the
 * same origin (such as completing login and landing on `/home`) releases the taint.
 */
export class SecretTaintTracker {
  private readonly tainted = new Map<string, { pageKey: string; expiresAt: number }>();

  constructor(
    private readonly ttlMs: number = SECRET_TAINT_TTL_MS,
    private readonly now: () => number = () => Date.now(),
  ) {}

  mark(tabId: string, url: string): void {
    const pageKey = safePageKey(url);
    if (!pageKey) return;
    this.tainted.set(tabId, { pageKey, expiresAt: this.now() + this.ttlMs });
  }

  isTainted(tabId: string, currentUrl: string): boolean {
    const entry = this.tainted.get(tabId);
    if (!entry) return false;
    if (this.now() >= entry.expiresAt) {
      this.tainted.delete(tabId);
      return false;
    }
    const currentPageKey = safePageKey(currentUrl);
    if (!currentPageKey || currentPageKey !== entry.pageKey) {
      this.tainted.delete(tabId);
      return false;
    }
    return true;
  }

  clear(tabId: string): void {
    this.tainted.delete(tabId);
  }
}

/**
 * Reverse isolation guard: records tabs where `browser_evaluate` has executed on
 * the current document navigation generation so subsequent `browser_fill_secret`
 * calls are refused until the page reloads or navigates to a genuinely new document
 * (immune to same-document `location.hash` / `history.pushState` / `replaceState`).
 */
export class ScriptedDocumentGuard {
  private readonly scripted = new Map<string, number>();

  mark(tabId: string, navGeneration: number): void {
    this.scripted.set(tabId, navGeneration);
  }

  isScripted(tabId: string, currentNavGeneration: number): boolean {
    const entry = this.scripted.get(tabId);
    if (entry === undefined) return false;
    if (currentNavGeneration !== entry) {
      this.scripted.delete(tabId);
      return false;
    }
    return true;
  }

  clear(tabId: string): void {
    this.scripted.delete(tabId);
  }
}

function safePageKey(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const normalizedPath = parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/u, '') : parsed.pathname;
    return `${parsed.origin}${normalizedPath || '/'}`;
  } catch {
    return null;
  }
}
