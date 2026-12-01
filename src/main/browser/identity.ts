const GREASE_CHARACTERS = [' ', '(', ':', '-', '.', '/', ')', ';', '=', '?', '_'] as const;
const GREASE_VERSIONS = ['8', '99', '24'] as const;
const HINT_ORIGIN_LIMIT = 500;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function parseUrl(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

/**
 * Strips Electron and TideHand product tokens from a Chromium User-Agent string
 * and normalizes the Chrome version to its reduced desktop form (`Chrome/<major>.0.0.0`).
 */
export function sessionBrowserUserAgent(userAgent: string): string {
  return userAgent
    .replace(/\s(?:Electron|TideHand[^\s/]*)\/[^\s]+/giu, '')
    .replace(/(\sChrome\/\d+)\.[\d.]+/u, '$1.0.0.0');
}

/**
 * Produces a reduced desktop Chrome User-Agent string (`Chrome/<major>.0.0.0`)
 * matching the embedded Chromium major version and host OS platform.
 */
export function buildSessionUserAgent(
  chromeVersion?: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const raw = (chromeVersion || process.versions.chrome || '136.0.0.0').trim();
  const major = /^\d+/u.exec(raw)?.[0] || '136';
  const reduced = `${major}.0.0.0`;
  if (platform === 'darwin') {
    return `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${reduced} Safari/537.36`;
  }
  if (platform === 'win32') {
    return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${reduced} Safari/537.36`;
  }
  return `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${reduced} Safari/537.36`;
}

/**
 * Computes the outbound HTTP `User-Agent` header for a request URL.
 *
 * Requests to `accounts.google.com` re-insert the `Electron/<version>` token
 * immediately after `Chrome/<ver>` so Google's account identifier step does not
 * reject the embedded Chromium runtime with `/signin/rejected`. All other hosts
 * and page JS (`navigator.userAgent`) keep the clean reduced Chrome User-Agent.
 */
export function browserRequestUserAgent(
  url: string,
  userAgent: string,
  electronVersion: string,
): string {
  const cleanAgent = sessionBrowserUserAgent(userAgent);
  const hostname = parseUrl(url)?.hostname.toLowerCase().replace(/\.+$/u, '');
  if (hostname !== 'accounts.google.com' || !electronVersion) return cleanAgent;
  return cleanAgent.replace(/(Chrome\/[^\s]+)/u, `$1 Electron/${electronVersion}`);
}

function browserBrandHeader(chromeVersion: string, full: boolean): string {
  const majorVersion = Number.parseInt(chromeVersion, 10) || 136;
  const greaseVersion = GREASE_VERSIONS[majorVersion % GREASE_VERSIONS.length]!;
  const grease = `"Not${GREASE_CHARACTERS[majorVersion % GREASE_CHARACTERS.length]!}A${
    GREASE_CHARACTERS[(majorVersion + 1) % GREASE_CHARACTERS.length]!
  }Brand";v="${full ? `${greaseVersion}.0.0.0` : greaseVersion}"`;
  const chromium = `"Chromium";v="${full ? chromeVersion : majorVersion}"`;
  return majorVersion % 2 === 0 ? `${grease}, ${chromium}` : `${chromium}, ${grease}`;
}

/**
 * Produces low-entropy Client Hints aligned with Electron's native
 * `navigator.userAgentData.brands` (Chromium + version-derived GREASE brand,
 * without spoofing `"Google Chrome"`).
 */
export function browserClientHints(
  chromeVersion: string,
  platform: NodeJS.Platform,
): Record<string, string> {
  const platformName = platform === 'darwin' ? 'macOS' : platform === 'win32' ? 'Windows' : 'Linux';
  return {
    'Sec-CH-UA': browserBrandHeader(chromeVersion, false),
    'Sec-CH-UA-Mobile': '?0',
    'Sec-CH-UA-Platform': `"${platformName}"`,
  };
}

export interface BrowserHintSystem {
  chromeVersion: string;
  platform: NodeJS.Platform;
  arch: string;
  systemVersion: string;
}

/**
 * Produces high-entropy Client Hints matching `navigator.userAgentData.getHighEntropyValues()`.
 * Only sent on same-origin requests after the origin opts in via an `Accept-CH` response header.
 */
export function browserHighEntropyClientHints(system: BrowserHintSystem): Record<string, string> {
  const hints: Record<string, string> = {
    'Sec-CH-UA-Full-Version-List': browserBrandHeader(system.chromeVersion, true),
    'Sec-CH-UA-Full-Version': `"${system.chromeVersion}"`,
    'Sec-CH-UA-Model': '""',
    'Sec-CH-UA-WoW64': '?0',
    'Sec-CH-UA-Form-Factors': '"Desktop"',
  };
  const arch = system.arch === 'arm64' ? 'arm' : system.arch === 'x64' ? 'x86' : undefined;
  if (arch) {
    hints['Sec-CH-UA-Arch'] = `"${arch}"`;
    hints['Sec-CH-UA-Bitness'] = '"64"';
  }
  const numbers = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?/u.exec(system.systemVersion);
  if (system.platform === 'linux') {
    hints['Sec-CH-UA-Platform-Version'] = '""';
  } else if (numbers && system.platform === 'darwin') {
    hints['Sec-CH-UA-Platform-Version'] = `"${numbers[1]}.${numbers[2] ?? 0}.${numbers[3] ?? 0}"`;
  }
  return hints;
}

/**
 * In-memory bounded LRU map tracking origins that requested high-entropy
 * Client Hints via `Accept-CH` on a main-frame response.
 */
export class BrowserHintRequests {
  readonly #origins = new Map<string, ReadonlySet<string>>();

  note(url: string, responseHeaders: Record<string, string[]> | undefined): void {
    const origin = parseUrl(url)?.origin;
    const header = Object.entries(responseHeaders ?? {}).find(([name]) => name.toLowerCase() === 'accept-ch');
    if (!origin || !header) return;
    const names = header[1]
      .flatMap((value) => value.split(','))
      .map((name) => name.trim().toLowerCase())
      .filter(Boolean);
    this.#origins.delete(origin);
    if (names.length === 0) return;
    this.#origins.set(origin, new Set(names));
    const oldest = this.#origins.keys().next().value;
    if (this.#origins.size > HINT_ORIGIN_LIMIT && oldest !== undefined) {
      this.#origins.delete(oldest);
    }
  }

  requested(url: string, pageUrl: string): ReadonlySet<string> | undefined {
    const origin = parseUrl(url)?.origin;
    if (!origin || parseUrl(pageUrl)?.origin !== origin) return undefined;
    return this.#origins.get(origin);
  }
}

export interface BrowserRequestHeaderOptions {
  electronVersion?: string;
  chromeVersion?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  systemVersion?: string;
  requestedHints?: ReadonlySet<string>;
}

function setRequestHeader(headers: Record<string, string>, name: string, value: string): void {
  const existingName = Object.keys(headers).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  if (existingName && existingName !== name) delete headers[existingName];
  headers[name] = value;
}

/**
 * Normalizes outbound HTTP headers for an embedded browser session request:
 * - Applies `browserRequestUserAgent` (clean UA globally, `Electron/` exception for `accounts.google.com`).
 * - Supplies missing low-entropy and same-origin `Accept-CH` high-entropy Client Hints
 *   strictly on HTTPS and loopback HTTP origins while preserving any hints Chromium already added.
 */
export function buildBrowserRequestHeaders(
  url: string,
  requestHeaders: Record<string, string>,
  options?: BrowserRequestHeaderOptions,
): Record<string, string> {
  const headers = { ...requestHeaders };
  const electronVersion = options?.electronVersion ?? process.versions.electron ?? '';
  const chromeVersion = options?.chromeVersion ?? process.versions.chrome ?? '136.0.0.0';
  const platform = options?.platform ?? process.platform;
  const arch = options?.arch ?? process.arch;
  const systemVersion =
    options?.systemVersion ??
    (typeof process.getSystemVersion === 'function' ? process.getSystemVersion() : '');

  const userAgent = Object.entries(headers).find(([name]) => name.toLowerCase() === 'user-agent');
  if (userAgent) {
    setRequestHeader(headers, 'User-Agent', browserRequestUserAgent(url, userAgent[1], electronVersion));
  }

  const target = parseUrl(url);
  if (
    target?.protocol === 'https:' ||
    (target?.protocol === 'http:' && LOOPBACK_HOSTS.has(target.hostname.toLowerCase()))
  ) {
    const requestedHints = options?.requestedHints;
    const highEntropy = requestedHints
      ? Object.entries(
          browserHighEntropyClientHints({
            chromeVersion,
            platform,
            arch,
            systemVersion,
          }),
        ).filter(([name]) => requestedHints.has(name.toLowerCase()))
      : [];

    for (const [name, value] of [
      ...Object.entries(browserClientHints(chromeVersion, platform)),
      ...highEntropy,
    ]) {
      if (!Object.keys(headers).some((candidate) => candidate.toLowerCase() === name.toLowerCase())) {
        headers[name] = value;
      }
    }
  }

  return headers;
}

/**
 * Filters a list of locale tags to canonical BCP-47 tags accepted by `Intl`,
 * excluding Linux sentinel locales such as `C`, `c`, or `POSIX`.
 */
export function validLanguageTags(values: readonly string[]): string[] {
  return values.filter((value) => {
    try {
      return /^[a-z]{2,3}(?:-|$)/u.test(Intl.getCanonicalLocales(value)[0] ?? '');
    } catch {
      return false;
    }
  });
}

/**
 * Expands preferred system languages into a Chrome-style `Accept-Language` list,
 * appending the base language after each regional group (e.g. `en-GB,en`).
 */
export function expandPreferredLanguageCodes(
  preferredLanguages: readonly string[],
  fallbackLocale: string,
): string {
  const languages = validLanguageTags(preferredLanguages);
  const fallback = validLanguageTags([fallbackLocale]);
  const codes = languages.length > 0 ? languages : fallback.length > 0 ? fallback : ['en-US'];
  const base = (code: string) => code.split('-')[0] ?? code;
  const expanded: string[] = [];
  for (const [index, code] of codes.entries()) {
    if (!expanded.includes(code)) expanded.push(code);
    const next = codes[index + 1];
    if (code.includes('-') && (next === undefined || base(next) !== base(code)) && !expanded.includes(base(code))) {
      expanded.push(base(code));
    }
  }
  return expanded.join(',');
}

/**
 * Computes a sanitized `LANGUAGE` environment variable on Linux when Electron
 * reports invalid locale tokens such as `c` (`C.UTF-8`) or `posix` (`POSIX`).
 * Returns `undefined` when no override is needed.
 */
export function computeLinuxLanguageEnv(
  preferredLanguages: readonly string[],
  fallbackLocale: string,
): string | undefined {
  const valid = validLanguageTags(preferredLanguages);
  if (valid.length === preferredLanguages.length) return undefined;
  const [locale = 'en-US'] = validLanguageTags([fallbackLocale]);
  return (valid.length > 0 ? valid : [locale]).map((tag) => tag.replaceAll('-', '_')).join(':');
}
