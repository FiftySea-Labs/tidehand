/**
 * Scans redacted background terminal output for loopback and RFC1918 local
 * service URLs so the composer status capsule can surface clickable links
 * (with one-click Open in Embedded Browser) and stall indicators.
 */

export const TERMINAL_URL_SCAN_MAX_LINES = 400;
export const TERMINAL_STALL_MS = 5 * 60_000;

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ANSI escape stripping
const ANSI_ESCAPE_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
const RAW_URL_RE = /\bhttps?:\/\/(?:\[[0-9a-fA-F:]+\]|[^\s"'<>`()[\]{}]+)(?:[^\s"'<>`()[\]{}]*)/gi;
const LOCAL_KEYWORD_RE = /\blocal\b/i;

export function stripAnsiSequences(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, '');
}

function isLoopbackOrRfc1918Host(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '0.0.0.0' || host === '::' || host === '::1' || host === '0:0:0:0:0:0:0:1') return true;
  if (host.startsWith('127.')) {
    const parts = host.split('.').map(Number);
    return parts.length === 4 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255);
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!ipv4) return false;
  const a = Number(ipv4[1]);
  const b = Number(ipv4[2]);
  const c = Number(ipv4[3]);
  const d = Number(ipv4[4]);
  if ([a, b, c, d].some((n) => n < 0 || n > 255)) return false;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function normalizeCandidateUrl(raw: string): string | null {
  const cleaned = raw.replace(/[.,;:!?)\]}'"]+$/g, '');
  if (!cleaned) return null;
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const hostBare = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!isLoopbackOrRfc1918Host(hostBare)) return null;
  // Strip embedded credentials so `http://user:pass@localhost:...` never leaks into capsules, tooltips, or browser IPC.
  parsed.username = '';
  parsed.password = '';
  if (hostBare === '0.0.0.0' || hostBare === '::' || hostBare === '0:0:0:0:0:0:0:0') {
    parsed.hostname = 'localhost';
  }
  // Remove redundant trailing slash when path is bare root and no query/hash.
  const href = parsed.href;
  return parsed.pathname === '/' && !parsed.search && !parsed.hash ? href.replace(/\/$/, '') : href;
}

/**
 * Extracts deduplicated loopback / RFC1918 service URLs from the last 400 lines
 * of redacted terminal output, normalizing `0.0.0.0` / `[::]` to `localhost`
 * and prioritizing lines containing `\blocal\b`.
 */
export function extractLocalServiceUrls(redactedText: string, maxLines = TERMINAL_URL_SCAN_MAX_LINES): string[] {
  if (!redactedText) return [];
  const plain = stripAnsiSequences(redactedText);
  const lines = plain.split(/\r?\n/);
  const windowLines = lines.length > maxLines ? lines.slice(-maxLines) : lines;

  const prioritized: string[] = [];
  const others: string[] = [];
  const seen = new Set<string>();

  for (const line of windowLines) {
    if (
      !line.includes('http://') &&
      !line.includes('https://') &&
      !line.includes('HTTP://') &&
      !line.includes('HTTPS://')
    ) {
      continue;
    }
    const isLocalLine = LOCAL_KEYWORD_RE.test(line);
    const matches = line.match(RAW_URL_RE);
    if (!matches) continue;
    for (const raw of matches) {
      const normalized = normalizeCandidateUrl(raw);
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      if (isLocalLine) prioritized.push(normalized);
      else others.push(normalized);
    }
  }

  return [...prioritized, ...others];
}

export function isTerminalStalled(running: boolean, lastOutputAt: number, now = Date.now()): boolean {
  return running && now - lastOutputAt >= TERMINAL_STALL_MS;
}

export function extractTailLines(redactedText: string, maxLines = 8): string[] {
  if (!redactedText) return [];
  const plain = stripAnsiSequences(redactedText).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = plain.split('\n');
  while (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  const limit = Math.max(1, Math.min(200, Math.floor(maxLines)));
  return lines.slice(-limit);
}

const MAX_REDACTION_CARRY_CHARS = 4_096;

export function buildSecretNeedles(secrets: readonly { value: string }[]): string[] {
  const seen = new Set<string>();
  for (const { value } of secrets) {
    if (!value) continue;
    const trimmed = value.trim();
    if (value.length >= 4) seen.add(value);
    if (trimmed.length >= 4) seen.add(trimmed);
    if (trimmed.length >= 6) {
      try {
        const enc = encodeURIComponent(trimmed);
        if (enc.length >= 6) seen.add(enc);
      } catch {
        // Ignore malformed surrogate sequences.
      }
      const b64 = Buffer.from(trimmed, 'utf8').toString('base64');
      if (b64.length >= 8) seen.add(b64);
    }
  }
  return [...seen];
}

export function computeTrailingPrefixHoldLen(text: string, needles: readonly string[]): number {
  let hold = 0;
  const len = text.length;
  for (const needle of needles) {
    const maxK = Math.min(len, needle.length - 1, MAX_REDACTION_CARRY_CHARS);
    if (maxK <= hold) continue;
    const first = needle.charCodeAt(0);
    for (let k = maxK; k > hold; k -= 1) {
      if (text.charCodeAt(len - k) === first && text.endsWith(needle.slice(0, k))) {
        hold = k;
        break;
      }
    }
  }
  if (
    hold > 0 &&
    hold < len &&
    text.charCodeAt(len - hold - 1) >= 0xd800 &&
    text.charCodeAt(len - hold - 1) <= 0xdbff
  ) {
    hold += 1;
  }
  return hold;
}

/**
 * Splits a UTF-8 string into pieces each at most `maxBytes` bytes without breaking surrogate pairs.
 */
export function splitUtf8Chunks(text: string, maxBytes: number): string[] {
  if (!text) return [];
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return [text];
  const parts: string[] = [];
  let start = 0;
  let bytes = 0;
  for (let i = 0; i < text.length; ) {
    const code = text.charCodeAt(i);
    const isSurrogate =
      code >= 0xd800 &&
      code <= 0xdbff &&
      i + 1 < text.length &&
      text.charCodeAt(i + 1) >= 0xdc00 &&
      text.charCodeAt(i + 1) <= 0xdfff;
    const step = isSurrogate ? 2 : 1;
    const charBytes = isSurrogate ? 4 : code <= 0x7f ? 1 : code <= 0x7ff ? 2 : 3;
    if (bytes + charBytes > maxBytes && i > start) {
      parts.push(text.slice(start, i));
      start = i;
      bytes = 0;
    }
    bytes += charBytes;
    i += step;
  }
  if (start < text.length) parts.push(text.slice(start));
  return parts;
}

export function sliceUtf8Tail(text: string, maxBytes: number): string {
  if (!text || Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const buf = Buffer.from(text, 'utf8');
  let offset = buf.length - maxBytes;
  // Advance past UTF-8 continuation bytes (10xxxxxx) to land on a clean character boundary.
  while (offset < buf.length && (buf[offset]! & 0xc0) === 0x80) {
    offset += 1;
  }
  return buf.subarray(offset).toString('utf8');
}

/**
 * Selects oldest exited terminal IDs exceeding per-run or global retention caps.
 */
export function selectExitedTerminalIdsToEvict(
  sessions: Iterable<{ id: string; runId: string; running: boolean; startedAt: number }>,
  options: { runId?: string; maxPerRun: number; maxTotal: number },
): string[] {
  const toEvict = new Set<string>();
  const exited: Array<{ id: string; runId: string; startedAt: number }> = [];
  for (const s of sessions) {
    if (!s.running) exited.push(s);
  }
  if (options.runId) {
    const forRun = exited.filter((s) => s.runId === options.runId);
    if (forRun.length > options.maxPerRun) {
      forRun.sort((a, b) => a.startedAt - b.startedAt);
      for (const old of forRun.slice(0, forRun.length - options.maxPerRun)) toEvict.add(old.id);
    }
  }
  const remaining = toEvict.size > 0 ? exited.filter((s) => !toEvict.has(s.id)) : exited;
  if (remaining.length > options.maxTotal) {
    remaining.sort((a, b) => a.startedAt - b.startedAt);
    for (const old of remaining.slice(0, remaining.length - options.maxTotal)) toEvict.add(old.id);
  }
  return [...toEvict];
}
