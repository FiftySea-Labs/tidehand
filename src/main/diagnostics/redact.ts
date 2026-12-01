/**
 * Unified layered redaction engine for TideHand diagnostics, logs, stderr capture,
 * bundle export, and outbound channel messages.
 *
 * Combines:
 * 1. Dynamic runtime secret registry with public-value allowlist exemptions;
 * 2. Ordered redline regex rules: full Auth/Cookie headers, quoted sensitive keys, KV/JSON pairs,
 *    known secret prefixes, JWTs, PEM private key blocks (including truncated halves), URL passwords,
 *    sensitive query params, emails, and OS home directory user segments;
 * 3. Recursive object/Error/headers sanitization with cycle detection and depth/length limits.
 */

import { homedir } from 'node:os';

const MIN_REGISTERED_SECRET_LENGTH = 8;
const MAX_OBJECT_DEPTH = 8;
const MAX_STRING_LENGTH = 4_000;

const SENSITIVE_FIELD_NAMES =
  'password|passwd|pwd|passphrase|secret|token|api[_-]?key|apikey|access[_-]?key|access[_-]?key[_-]?id|' +
  'secret[_-]?access[_-]?key|refresh[_-]?token|access[_-]?token|id[_-]?token|client[_-]?secret|' +
  'private[_-]?key|signing[_-]?key|credential|credentials|authorization|cookie|session[_-]?key|app[_-]?secret';

const AUTH_HEADER_NAMES = 'authorization|proxy-authorization|cookie|set-cookie|x-api-key';

const SECRET_KEY_RE = new RegExp(`^(?:[\\w-]*?(?:${SENSITIVE_FIELD_NAMES})[\\w-]*|keys?)$`, 'i');
const HEADER_KEY_RE = /^headers$/i;

interface RedactRule {
  name: string;
  pattern: RegExp;
  replace: (...args: string[]) => string;
}

function tag(name: string): string {
  return `<redacted:${name}>`;
}

const REDLINE_RULES: readonly RedactRule[] = [
  // 1. Full auth/cookie headers (consume to EOL to prevent trailing token fragments).
  {
    name: 'auth-header',
    pattern: new RegExp(`\\b(${AUTH_HEADER_NAMES})\\s*:\\s*[^\\r\\n]*`, 'gi'),
    replace: (_m, name: string) => `${name}: ${tag('auth-header')}`,
  },
  // 2. Quoted sensitive keys in JSON / escaped JSON / util.inspect objects (e.g. "x-api-key": "val").
  {
    name: 'sensitive-field-quoted-key',
    pattern: new RegExp(
      `((\\\\?['"\`])[\\w-]*(?:${SENSITIVE_FIELD_NAMES})[\\w-]*\\2\\s*[:=]\\s*)` +
        `(?:(\\\\?['"\`])(?:\\\\.|(?!\\3)[^\\r\\n])*\\3|[^\\s&;,}\\]\\r\\n]+)`,
      'gi',
    ),
    replace: (_m, keyPart: string) => `${keyPart}${tag('sensitive-field')}`,
  },
  // 3. Unquoted sensitive field assignments with auth scheme (e.g. token=Bearer xxx).
  {
    name: 'sensitive-field-scheme',
    pattern: new RegExp(
      `\\b(${SENSITIVE_FIELD_NAMES})\\s*[:=]\\s*(?:Bearer|Basic|Digest|Token|Bot|ApiKey|AWS4-HMAC-SHA256)\\s+[^\\r\\n]*`,
      'gi',
    ),
    replace: (_m, name: string) => `${name}=${tag('sensitive-field')}`,
  },
  // 4. Unquoted sensitive key=value / key: value assignments.
  {
    name: 'sensitive-field-kv',
    pattern: new RegExp(
      `\\b(${SENSITIVE_FIELD_NAMES})\\s*[:=]\\s*(?:["'][^"'\\r\\n]*["']|[^\\s&;,"'\\}\\]\\r\\n]+)`,
      'gi',
    ),
    replace: (_m, name: string) => `${name}=${tag('sensitive-field')}`,
  },
  // 5. PEM private key blocks — complete block first, then truncated half-block to end of text.
  {
    name: 'private-key',
    pattern:
      /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----|-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]*/g,
    replace: () => tag('private-key'),
  },
  // 6. JWT tokens.
  {
    name: 'jwt',
    pattern: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g,
    replace: () => tag('jwt'),
  },
  // 7. Standalone Bearer tokens.
  {
    name: 'bearer',
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{10,}/gi,
    replace: () => `Bearer ${tag('bearer')}`,
  },
  // 8. Known provider / platform key prefixes.
  {
    name: 'secret-token',
    pattern:
      /(?<![A-Za-z0-9_-])(?:(?:sk-ant-|sk-proj-|sk-or-|sk-|sk_|xai-|gh[pousr]_|github_pat_|xox[abeoprs]-|xapp-|glpat-|rk_live_|rk_test_|whsec_)[A-Za-z0-9._~+/-]{10,}|cli_[a-f0-9]{12,}|LTAI[A-Za-z0-9]{12,}|(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])|AIza[0-9A-Za-z_-]{30,}|(?:npm|hf|gsk)_[A-Za-z0-9]{24,}|ya29\.[A-Za-z0-9_-]{20,}|GOCSPX-[A-Za-z0-9_-]{16,}|(?:bot)?\d{6,12}:[A-Za-z0-9_-]{30,}(?![A-Za-z0-9_-]))/g,
    replace: () => tag('secret-token'),
  },
  // 9. Webhook URLs containing embedded secrets.
  {
    name: 'webhook-url',
    pattern:
      /(https:\/\/(?:hooks\.slack\.com\/(?:services|workflows|triggers)\/|(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/|open\.feishu\.cn\/open-apis\/bot\/v2\/hook\/))[^\s"'<>?#)\]]+/gi,
    replace: (_m, prefix: string) => `${prefix}${tag('webhook-secret')}`,
  },
  // 10. URL embedded passwords (scheme://user:pass@host).
  {
    name: 'url-password',
    pattern: /(\b[a-z][a-z0-9+.-]{0,31}:\/\/[^:\s/@"'<>]{1,128}:)([^@\s/"'<>]{1,256})(@)/gi,
    replace: (_m, head: string, _pw: string, at: string) => `${head}${tag('url-password')}${at}`,
  },
  // 11. Sensitive URL query parameters (preserve key name, mask value).
  {
    name: 'url-query',
    pattern:
      /([?&](?:api[_-]?key|access[_-]?token|token|secret|key|code|ticket|sig|signature|auth|password|session)=)([^\s&#"'<>)\]]+)/gi,
    replace: (_m, head: string) => `${head}${tag('url-query')}`,
  },
  // 12. Email addresses (preserve first char + domain for correlation without identity).
  {
    name: 'email',
    pattern: /\b([A-Za-z0-9])[A-Za-z0-9._%+-]*(@[A-Za-z0-9.-]+\.[A-Za-z]{2,24})\b/g,
    replace: (_m, first: string, domain: string) => `${first}***${domain}`,
  },
  // 13. OS home directory username segment.
  {
    name: 'home-user',
    pattern: /(\/Users\/|\/home\/|[A-Za-z]:\\Users\\)(?!<user>)([^/\\\s:*?"<>|]+)/g,
    replace: (_m, prefix: string) => `${prefix}<user>`,
  },
];

// ── Dynamic Secret Registry ──────────────────────────────────────────────────

const DEFAULT_PUBLIC_VALUES: readonly string[] = [
  'anthropic',
  'openai',
  'google',
  'gemini',
  'deepseek',
  'openrouter',
  'application/json',
  'text/plain',
  'text/event-stream',
  'content-type',
  'user-agent',
  'accept',
  'http-referer',
  'x-title',
  'localhost',
  '127.0.0.1',
];

const publicValues = new Set<string>(DEFAULT_PUBLIC_VALUES.map((v) => v.toLowerCase()));
const globalSecrets = new Set<string>();
const secretGroups = new Map<string, Set<string>>();
let cachedSecrets: string[] | null = null;

function collectSecretForms(target: Set<string>, values: Iterable<string>, allowShort = false): void {
  const minLen = allowShort ? 4 : MIN_REGISTERED_SECRET_LENGTH;
  for (const raw of values) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (trimmed.length < minLen) continue;
    if (publicValues.has(trimmed.toLowerCase())) continue;
    target.add(trimmed);
    const encoded = encodeURIComponent(trimmed);
    if (encoded !== trimmed && encoded.length >= minLen) target.add(encoded);
  }
}

function invalidateSecretCache(): void {
  cachedSecrets = null;
}

function getAllRegisteredSecrets(): readonly string[] {
  if (cachedSecrets) return cachedSecrets;
  const combined = new Set<string>(globalSecrets);
  for (const group of secretGroups.values()) {
    for (const secret of group) combined.add(secret);
  }
  // Replace longer secrets first so partial overlaps do not leave trailing fragments.
  cachedSecrets = [...combined].sort((a, b) => b.length - a.length);
  return cachedSecrets;
}

export function registerPublicValues(values: Iterable<string>): void {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) {
      publicValues.add(value.trim().toLowerCase());
    }
  }
}

export function registerSecretValue(value: string, options?: { allowShort?: boolean }): void {
  registerSecretValues([value], options);
}

export function registerSecretValues(values: Iterable<string>, options?: { allowShort?: boolean }): void {
  const before = globalSecrets.size;
  collectSecretForms(globalSecrets, values, options?.allowShort);
  if (globalSecrets.size !== before) invalidateSecretCache();
}

export function replaceSecretGroup(group: string, values: Iterable<string>, options?: { allowShort?: boolean }): void {
  const forms = new Set<string>();
  collectSecretForms(forms, values, options?.allowShort);
  if (forms.size > 0) secretGroups.set(group, forms);
  else secretGroups.delete(group);
  invalidateSecretCache();
}

export function removeSecretGroup(group: string): void {
  if (secretGroups.delete(group)) invalidateSecretCache();
}

export function clearRegisteredSecretsForTest(): void {
  globalSecrets.clear();
  secretGroups.clear();
  publicValues.clear();
  for (const v of DEFAULT_PUBLIC_VALUES) publicValues.add(v.toLowerCase());
  invalidateSecretCache();
}

function homeUserName(dir: string): string | null {
  const parts = dir.split(/[/\\]/).filter(Boolean);
  const last = parts.at(-1);
  return last && last.length >= 3 ? last : null;
}

export interface RedactOptions {
  extraSecrets?: readonly string[];
  homeDir?: string;
  maskPaths?: ReadonlyArray<{ path: string; alias: string }>;
  maskNonLocalUrls?: boolean;
  maxLength?: number;
}

function replaceLiteralSecret(input: string, secret: string, replacement: string): string {
  if (!secret || !input.includes(secret)) return input;
  // Avoid clobbering explicitly registered public values that happen to contain a short secret.
  if (publicValues.has(secret.toLowerCase())) return input;
  return input.split(secret).join(replacement);
}

const NON_OFFICIAL_URL_HOST = /\b(https?:\/\/(?:[^\s/?#@]+@)?)([A-Za-z0-9._-]{1,255})/gi;
const SAFE_SERVICE_HOSTS = [
  'localhost',
  '127.0.0.1',
  'api.openai.com',
  'chatgpt.com',
  'api.anthropic.com',
  'claude.ai',
  'openrouter.ai',
  'api.deepseek.com',
  'generativelanguage.googleapis.com',
  'github.com',
  'api.github.com',
  'open.feishu.cn',
  'api.telegram.org',
];

function isSafeHost(host: string): boolean {
  const lower = host.toLowerCase();
  return SAFE_SERVICE_HOSTS.some((allowed) => lower === allowed || lower.endsWith(`.${allowed}`));
}

/**
 * Redacts credentials, tokens, headers, emails, home user segments, registered dynamic secrets,
 * and optional workspace paths from any text string.
 */
export function redactText(text: string, options: RedactOptions = {}): string {
  if (!text) return '';
  let output = text;

  // 1. Replace explicit path aliases (e.g. bound workspaces) before generic path redaction.
  if (options.maskPaths?.length) {
    const sorted = [...options.maskPaths]
      .filter((p) => p.path.length > 1)
      .sort((a, b) => b.path.length - a.path.length);
    for (const entry of sorted) {
      if (output.includes(entry.path)) output = output.split(entry.path).join(entry.alias);
    }
  }

  // 2. Replace registered dynamic secrets and caller-provided extra secrets.
  for (const secret of getAllRegisteredSecrets()) {
    output = replaceLiteralSecret(output, secret, '<redacted:secret>');
  }
  if (options.extraSecrets?.length) {
    for (const secret of options.extraSecrets) {
      if (!secret || secret.length < MIN_REGISTERED_SECRET_LENGTH) continue;
      output = replaceLiteralSecret(output, secret, '<redacted:secret>');
    }
  }

  // 3. Apply ordered redline regex rules.
  for (const rule of REDLINE_RULES) {
    output = output.replace(new RegExp(rule.pattern.source, rule.pattern.flags), rule.replace as never);
  }

  // 4. Mask OS home username if present outside standard /Users/<name> form.
  const user = homeUserName(options.homeDir ?? homedir());
  if (user && output.includes(user)) {
    // Only mask when bounded as a path segment or standalone identifier to avoid mangling unrelated words.
    const escaped = user.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    output = output.replace(new RegExp(`([/\\\\:@]|^)${escaped}(?=[/\\\\:@\\s"'\`]|$)`, 'g'), '$1<user>');
  }

  // 5. Optional non-official URL host masking (used during export bundle sanitization).
  if (options.maskNonLocalUrls) {
    output = output.replace(NON_OFFICIAL_URL_HOST, (match, scheme: string, host: string) =>
      isSafeHost(host) ? match : `${scheme}[custom-host]`,
    );
  }

  const maxLength = options.maxLength ?? MAX_STRING_LENGTH;
  if (output.length > maxLength) {
    output = `${output.slice(0, maxLength)}…[truncated:${output.length}]`;
  }
  return output;
}

function redactHeadersObject(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[too-deep]';
  if (typeof value === 'string') {
    if (publicValues.has(value.toLowerCase())) return value;
    return '<redacted:header>';
  }
  if (Array.isArray(value)) return value.map((item) => redactHeadersObject(item, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const lower = k.toLowerCase();
      if (lower === 'content-type' || lower === 'accept' || lower === 'http-referer' || lower === 'x-title') {
        out[k] = typeof v === 'string' ? redactText(v) : v;
      } else {
        out[k] = redactHeadersObject(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

/**
 * Recursively sanitizes structured values, Error instances, headers, and nested records
 * while guarding against circular references and excessive depth.
 */
export function redactValue(
  value: unknown,
  options: RedactOptions = {},
  seen = new WeakSet<object>(),
  depth = 0,
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactText(value, options);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return `${value.toString()}n`;
  if (value instanceof Error) {
    const rec: Record<string, unknown> = {
      name: redactText(value.name, options),
      message: redactText(value.message, options),
    };
    const code = (value as { code?: unknown }).code;
    if (typeof code === 'string' || typeof code === 'number') rec.code = code;
    if (typeof value.stack === 'string') rec.stack = redactText(value.stack, options);
    const details = (value as { details?: unknown }).details;
    if (details !== undefined && depth < MAX_OBJECT_DEPTH) {
      rec.details = redactValue(details, options, seen, depth + 1);
    }
    return rec;
  }
  if (typeof value !== 'object') {
    try {
      return redactText(String(value), options);
    } catch {
      return '[unserializable]';
    }
  }
  if (seen.has(value)) return '[circular]';
  if (depth >= MAX_OBJECT_DEPTH) return '[too-deep]';
  seen.add(value);

  if (Array.isArray(value)) {
    return value.slice(0, 100).map((item) => redactValue(item, options, seen, depth + 1));
  }

  let entries: [string, unknown][];
  try {
    entries = Object.entries(value);
  } catch {
    return '[unserializable]';
  }
  const hasSecretNamePair = entries.some(
    ([k, v]) => (k === 'name' || k === 'key') && typeof v === 'string' && SECRET_KEY_RE.test(v),
  );
  const out: Record<string, unknown> = {};
  for (const [key, entry] of entries.slice(0, 80)) {
    const cleanKey = redactText(key, options);
    if (SECRET_KEY_RE.test(key) || (hasSecretNamePair && key === 'value')) {
      out[cleanKey] = '<redacted:field>';
    } else if (HEADER_KEY_RE.test(key) && entry && typeof entry === 'object') {
      out[cleanKey] = redactHeadersObject(entry);
    } else {
      out[cleanKey] = redactValue(entry, options, seen, depth + 1);
    }
  }
  return out;
}

/** Reduce an absolute path to its trailing 2 segments so user home prefix is stripped. */
export function maskPath(p: string | null | undefined): string {
  if (!p) return '<null>';
  const sep = p.includes('\\') ? '\\' : '/';
  const parts = p.split(sep).filter(Boolean);
  if (parts.length <= 2) return p;
  return `...${sep}${parts.slice(-2).join(sep)}`;
}

/** Mask email address while keeping first char and domain for correlation. */
export function maskEmail(email: string | null | undefined): string {
  if (!email) return '<none>';
  const at = email.indexOf('@');
  if (at <= 0) return '***';
  const local = email.slice(0, at);
  const domain = email.slice(at);
  return local.length < 2 ? `***${domain}` : `${local[0]}***${domain}`;
}

/**
 * Compatibility helper for IM channel & remote projector outbound redaction
 * (preserves `[REDACTED]` marker while reusing the unified redaction rules).
 */
export function redactOutboundText(text: string, extraSecrets: readonly string[] = []): string {
  return redactText(text, { extraSecrets, maxLength: 64_000 }).replace(/<redacted:[a-z-]+>/g, '[REDACTED]');
}
