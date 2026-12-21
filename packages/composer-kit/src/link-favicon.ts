import type { ClassifiedInlineLink } from './inline-links';

export interface LinkFaviconTarget {
  /** Canonical `https://<host>` origin (trailing dot stripped) used as cache key. */
  origin: string;
  /** Direct root favicon URL (`${origin}/favicon.ico`). */
  url: string;
}

export interface LinkFaviconOriginCache {
  isFailed(origin: string): boolean;
  isLoaded(origin: string): boolean;
  markFailed(origin: string): boolean;
  markLoaded(origin: string): boolean;
  clear(): void;
}

const DEFAULT_MAX_TRACKED_ORIGINS = 500;

const PRIVATE_OR_RESERVED_HOST_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.lan',
  '.localdomain',
  '.corp',
  '.home',
  '.intranet',
  '.private',
  '.arpa',
  '.onion',
  '.test',
  '.invalid',
  '.example',
] as const;

const STRICT_ASCII_HOSTNAME_RE = /^[a-z0-9.-]+$/;
const VALID_DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const ALPHA_OR_PUNYCODE_TLD_RE = /^(?:[a-z]{2,63}|xn--[a-z0-9]{2,59})$/;
const IPV4_LITERAL_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function addBounded(set: Set<string>, origin: string, maxEntries: number): boolean {
  if (set.has(origin)) {
    set.delete(origin);
    set.add(origin);
    return false;
  }
  if (set.size >= maxEntries) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(origin);
  return true;
}

/**
 * Creates a bounded in-memory LRU cache tracking loaded and failed favicon origins
 * (shared across Desktop and Mobile renderers).
 */
export function createLinkFaviconCache(maxEntries = DEFAULT_MAX_TRACKED_ORIGINS): LinkFaviconOriginCache {
  const failed = new Set<string>();
  const loaded = new Set<string>();
  return {
    isFailed: (origin) => failed.has(origin),
    isLoaded: (origin) => loaded.has(origin),
    markFailed: (origin) => {
      if (!origin) return false;
      loaded.delete(origin);
      return addBounded(failed, origin, maxEntries);
    },
    markLoaded: (origin) => {
      if (!origin) return false;
      failed.delete(origin);
      return addBounded(loaded, origin, maxEntries);
    },
    clear: () => {
      failed.clear();
      loaded.clear();
    },
  };
}

function normalizeAndValidatePublicHostname(rawHostname: string): string | null {
  // Reject non-ASCII characters fail-closed before normalization so runtimes without
  // UTS#46 IDNA (e.g. Expo's `whatwg-url-without-unicode`) cannot bypass private-host
  // checks via full-width dots (`。` / `．`) or full-width digits/letters.
  const lowered = rawHostname.trim().toLowerCase();
  if (!lowered || !STRICT_ASCII_HOSTNAME_RE.test(lowered)) return null;

  // Reject multiple trailing dots (`example.com..`) and canonicalize a single trailing dot.
  if (lowered.endsWith('..')) return null;
  const host = lowered.endsWith('.') ? lowered.slice(0, -1) : lowered;
  if (!host || host.length > 253) return null;

  // Reject localhost and single-label intranet hostnames without a dot.
  if (host === 'localhost' || !host.includes('.')) return null;

  for (const suffix of PRIVATE_OR_RESERVED_HOST_SUFFIXES) {
    if (host.endsWith(suffix)) return null;
  }

  const ipv4 = IPV4_LITERAL_RE.exec(host);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    const c = Number(ipv4[3]);
    const d = Number(ipv4[4]);
    if (a > 255 || b > 255 || c > 255 || d > 255) return null;
    // Reject leading-zero octets (e.g. `0177.0.0.1` in non-normalizing URL parsers).
    if (
      (ipv4[1]!.length > 1 && ipv4[1]!.startsWith('0')) ||
      (ipv4[2]!.length > 1 && ipv4[2]!.startsWith('0')) ||
      (ipv4[3]!.length > 1 && ipv4[3]!.startsWith('0')) ||
      (ipv4[4]!.length > 1 && ipv4[4]!.startsWith('0'))
    ) {
      return null;
    }

    // 0.0.0.0/8 (unspecified), 10.0.0.0/8 (RFC1918), 127.0.0.0/8 (loopback)
    if (a === 0 || a === 10 || a === 127) return null;
    // 100.64.0.0/10 (CGNAT / Tailscale)
    if (a === 100 && b >= 64 && b <= 127) return null;
    // 169.254.0.0/16 (link-local / cloud metadata)
    if (a === 169 && b === 254) return null;
    // 172.16.0.0/12 (RFC1918)
    if (a === 172 && b >= 16 && b <= 31) return null;
    // 192.168.0.0/16 (RFC1918)
    if (a === 192 && b === 168) return null;
    // 192.0.0.0/24 (IETF protocol assignments), 192.0.2.0/24 (TEST-NET-1), 192.88.99.0/24 (6to4 relay)
    if (a === 192 && ((b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) return null;
    // 198.18.0.0/15 (benchmarking), 198.51.100.0/24 (TEST-NET-2)
    if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return null;
    // 203.0.113.0/24 (TEST-NET-3)
    if (a === 203 && b === 0 && c === 113) return null;
    // 224.0.0.0/4 (multicast) and 240.0.0.0/4 (reserved / broadcast)
    if (a >= 224) return null;

    return host;
  }

  const labels = host.split('.');
  if (labels.length < 2) return null;
  for (const label of labels) {
    if (!VALID_DNS_LABEL_RE.test(label)) return null;
  }

  // Require a valid public-looking TLD (at least 2 ASCII letters or Punycode `xn--...`).
  // Also naturally filters half-typed streaming bare URLs like `https://gi.c` or numeric tails.
  const tld = labels[labels.length - 1]!;
  if (!ALPHA_OR_PUNYCODE_TLD_RE.test(tld)) return null;

  return host;
}

/**
 * Resolves a safe public `https:` root `/favicon.ico` target for an inline web link,
 * or returns `null` when the link should strictly keep its local semantic/fallback icon.
 *
 * - Excludes GitHub semantic subtypes (`pull`, `issue`, `discussion`, `commit`, `file`,
 *   `folder`, `release`), local file/folder paths, remote PDFs, `mailto:`, and internal routes.
 * - Requires `https:` on the default HTTPS port (`443`), rejects credentials, non-ASCII
 *   unnormalized hostnames (fail-closed for runtimes without UTS#46 IDNA), private/reserved
 *   IPs, intranet/reserved TLDs, and malformed or single-letter TLDs.
 */
export function resolveLinkFaviconTarget(classified: ClassifiedInlineLink): LinkFaviconTarget | null {
  if (classified.action !== 'external' || classified.kind !== 'web' || !classified.href) {
    return null;
  }
  if (classified.fileVisualKind) {
    return null;
  }
  if (classified.githubSubkind && classified.githubSubkind !== 'repo') {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(classified.href);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  // Restrict to default HTTPS port (443) so links never probe arbitrary internal/non-web ports.
  if (parsed.port && parsed.port !== '443') return null;

  const publicHost = normalizeAndValidatePublicHostname(parsed.hostname);
  if (!publicHost) return null;

  const origin = `https://${publicHost}`;
  return {
    origin,
    url: `${origin}/favicon.ico`,
  };
}
