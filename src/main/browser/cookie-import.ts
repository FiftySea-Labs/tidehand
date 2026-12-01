import { execFileSync } from 'node:child_process';
import { createDecipheriv, pbkdf2Sync } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostError } from '../../shared/host';

export interface NormalizedImportCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
  expires?: number;
  partitioned?: boolean;
}

export interface HostBrowserCookieSource {
  id: string;
  browser: string;
  profileName: string;
  profileDir: string;
  cookiesPath: string;
  keychainService: string;
  keychainAccount: string;
}

export interface CookieImportSummary {
  ok: true;
  site: string;
  source: string;
  imported: number;
  skipped: number;
  refused: number;
  skipReasons: Record<string, number>;
}

export interface CookieSink {
  writeCookies(cookies: NormalizedImportCookie[]): Promise<{ written: number; refused: number }>;
}

const GOOGLE_REFUSED_DOMAINS = [
  'google.com',
  'youtube.com',
  'gmail.com',
  'googleusercontent.com',
  'googleapis.com',
  'gstatic.com',
];

const CHROME_EPOCH_OFFSET_SEC = 11_644_473_600;

/**
 * Normalizes and validates a target site domain for single-site cookie import.
 * Rejects invalid hostnames, loopback/IP addresses, and Google-bound auth domains.
 */
export function normalizeImportSite(rawSite: string): string {
  const trimmed = rawSite.trim().toLowerCase();
  if (!trimmed) throw new HostError('BROWSER_COOKIE_SITE_INVALID', { reason: 'Empty site domain.' });

  let host = trimmed;
  if (/^https?:\/\//i.test(host)) {
    try {
      host = new URL(host).hostname.toLowerCase();
    } catch {
      throw new HostError('BROWSER_COOKIE_SITE_INVALID', { reason: 'Invalid URL or domain.' });
    }
  }
  host = host.replace(/^\.+/, '').replace(/\/.*$/, '');
  if (
    !host ||
    !host.includes('.') ||
    /[^a-z0-9.-]/.test(host) ||
    host === 'localhost' ||
    /^\d+\.\d+\.\d+\.\d+$/.test(host)
  ) {
    throw new HostError('BROWSER_COOKIE_SITE_INVALID', {
      site: rawSite,
      reason: 'Provide a single domain such as x.com or github.com.',
    });
  }
  if (GOOGLE_REFUSED_DOMAINS.some((g) => host === g || host.endsWith(`.${g}`))) {
    throw new HostError('BROWSER_COOKIE_GOOGLE_REFUSED', {
      site: host,
      reason:
        'Google binds sessions to the originating browser. Sign in directly inside the TideHand browser window instead.',
    });
  }
  return host;
}

function cookieMatchesSite(cookieDomain: string, site: string): boolean {
  const clean = cookieDomain.trim().toLowerCase().replace(/^\.+/, '');
  if (!clean) return false;
  return clean === site || clean.endsWith(`.${site}`) || site.endsWith(`.${clean}`);
}

function parseSameSite(raw: unknown): 'Strict' | 'Lax' | 'None' | undefined {
  if (typeof raw === 'number') {
    if (raw === 2) return 'Strict';
    if (raw === 1) return 'Lax';
    if (raw === 0) return 'None';
    return undefined;
  }
  const s = String(raw ?? '')
    .trim()
    .toLowerCase();
  if (s === 'strict') return 'Strict';
  if (s === 'lax') return 'Lax';
  if (s === 'none' || s === 'no_restriction') return 'None';
  return undefined;
}

/**
 * Parses cookies from either JSON array format (Playwright / EditThisCookie / Cookie-Editor)
 * or standard Netscape `cookies.txt` TSV format. Never logs or echoes cookie values.
 */
export function parseCookiePayload(rawText: string): {
  cookies: NormalizedImportCookie[];
  skipped: Record<string, number>;
} {
  const trimmed = rawText.trim();
  const cookies: NormalizedImportCookie[] = [];
  const skipped: Record<string, number> = {};
  const bump = (reason: string) => {
    skipped[reason] = (skipped[reason] ?? 0) + 1;
  };

  if (!trimmed) return { cookies, skipped };

  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new HostError('BROWSER_COOKIE_PARSE_FAILED', { reason: 'Malformed JSON cookie payload.' });
    }
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { cookies?: unknown }).cookies)
        ? (parsed as { cookies: unknown[] }).cookies
        : null;
    if (!list) {
      throw new HostError('BROWSER_COOKIE_PARSE_FAILED', { reason: 'Expected a JSON array of cookies.' });
    }
    for (const item of list) {
      if (!item || typeof item !== 'object') {
        bump('malformed');
        continue;
      }
      const c = item as Record<string, unknown>;
      const name = typeof c.name === 'string' ? c.name.trim() : '';
      const value = typeof c.value === 'string' ? c.value : '';
      const domain = typeof c.domain === 'string' ? c.domain.trim() : '';
      if (!name || !domain) {
        bump('missing_fields');
        continue;
      }
      const partitioned = Boolean(c.partitionKey || c.partitionKeyOpaque === true);
      const rawExp =
        typeof c.expirationDate === 'number' ? c.expirationDate : typeof c.expires === 'number' ? c.expires : undefined;
      cookies.push({
        name,
        value,
        domain,
        path: typeof c.path === 'string' && c.path.startsWith('/') ? c.path : '/',
        secure: c.secure === true,
        httpOnly: c.httpOnly === true,
        sameSite: parseSameSite(c.sameSite),
        ...(rawExp && rawExp > 0 ? { expires: rawExp } : {}),
        ...(partitioned ? { partitioned: true } : {}),
      });
    }
    return { cookies, skipped };
  }

  // Netscape cookies.txt format: domain \t includeSubdomains \t path \t secure \t expires \t name \t value
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || (line.startsWith('#') && !line.startsWith('#HttpOnly_'))) continue;
    const httpOnly = line.startsWith('#HttpOnly_');
    const body = httpOnly ? line.slice('#HttpOnly_'.length) : line;
    const cols = body.split('\t');
    if (cols.length < 7) {
      bump('malformed');
      continue;
    }
    const domain = cols[0]!.trim();
    const path = cols[2]!.trim() || '/';
    const secure = cols[3]!.trim().toUpperCase() === 'TRUE';
    const expNum = Number(cols[4]!.trim());
    const name = cols[5]!.trim();
    const value = cols.slice(6).join('\t');
    if (!name || !domain) {
      bump('missing_fields');
      continue;
    }
    cookies.push({
      name,
      value,
      domain,
      path: path.startsWith('/') ? path : '/',
      secure,
      httpOnly,
      ...(Number.isFinite(expNum) && expNum > 0 ? { expires: expNum } : {}),
    });
  }
  return { cookies, skipped };
}

/**
 * Discovers installed macOS Chromium-family browser profiles that store a Cookies SQLite DB.
 */
export function discoverHostCookieSources(platform: NodeJS.Platform = process.platform): HostBrowserCookieSource[] {
  if (platform !== 'darwin') return [];
  const base = join(homedir(), 'Library', 'Application Support');
  const candidates: Array<{
    browser: string;
    root: string;
    keychainService: string;
    keychainAccount: string;
  }> = [
    {
      browser: 'Google Chrome',
      root: join(base, 'Google', 'Chrome'),
      keychainService: 'Chrome Safe Storage',
      keychainAccount: 'Chrome',
    },
    {
      browser: 'Brave Browser',
      root: join(base, 'BraveSoftware', 'Brave-Browser'),
      keychainService: 'Brave Safe Storage',
      keychainAccount: 'Brave',
    },
    {
      browser: 'Microsoft Edge',
      root: join(base, 'Microsoft Edge'),
      keychainService: 'Microsoft Edge Safe Storage',
      keychainAccount: 'Microsoft Edge',
    },
    {
      browser: 'Arc',
      root: join(base, 'Arc', 'User Data'),
      keychainService: 'Arc Safe Storage',
      keychainAccount: 'Arc',
    },
    {
      browser: 'Chromium',
      root: join(base, 'Chromium'),
      keychainService: 'Chromium Safe Storage',
      keychainAccount: 'Chromium',
    },
  ];

  const sources: HostBrowserCookieSource[] = [];
  for (const item of candidates) {
    if (!existsSync(item.root)) continue;
    const localStateNames: Record<string, string> = {};
    try {
      const statePath = join(item.root, 'Local State');
      if (existsSync(statePath)) {
        const parsed = JSON.parse(readFileSync(statePath, 'utf8')) as {
          profile?: { info_cache?: Record<string, { name?: string }> };
        };
        const cache = parsed.profile?.info_cache ?? {};
        for (const [dirName, info] of Object.entries(cache)) {
          if (typeof info?.name === 'string' && info.name.trim()) {
            localStateNames[dirName] = info.name.trim();
          }
        }
      }
    } catch {
      // Ignore unreadable Local State.
    }

    let entries: string[];
    try {
      entries = readdirSync(item.root);
    } catch {
      continue;
    }
    for (const dirName of entries) {
      if (dirName !== 'Default' && !dirName.startsWith('Profile ')) continue;
      const profileDir = join(item.root, dirName);
      const cookiesPath = join(profileDir, 'Cookies');
      if (!existsSync(cookiesPath)) continue;
      const friendly = localStateNames[dirName] ? `${localStateNames[dirName]} (${dirName})` : dirName;
      sources.push({
        id: `${item.browser.toLowerCase().replace(/\s+/g, '-')}:${dirName}`,
        browser: item.browser,
        profileName: friendly,
        profileDir,
        cookiesPath,
        keychainService: item.keychainService,
        keychainAccount: item.keychainAccount,
      });
    }
  }
  return sources;
}

function readMacChromiumKey(service: string, account: string): Buffer {
  try {
    const secret = execFileSync('/usr/bin/security', ['find-generic-password', '-w', '-s', service, '-a', account], {
      encoding: 'utf8',
      timeout: 8_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!secret) throw new Error('empty key');
    return pbkdf2Sync(secret, 'saltysalt', 1003, 16, 'sha1');
  } catch {
    throw new HostError('BROWSER_COOKIE_KEY_DENIED', {
      reason: 'Could not read browser Safe Storage key from macOS Keychain. You can paste JSON/cookies.txt instead.',
    });
  }
}

function decryptChromiumCookieValue(encrypted: Buffer, key: Buffer): string | null {
  if (!encrypted || encrypted.length === 0) return '';
  const prefix = encrypted.subarray(0, 3).toString('ascii');
  if (prefix !== 'v10' && prefix !== 'v11') {
    return encrypted.toString('utf8');
  }
  try {
    const iv = Buffer.alloc(16, 0x20); // 16 spaces
    const decipher = createDecipheriv('aes-128-cbc', key, iv);
    const decrypted = Buffer.concat([decipher.update(encrypted.subarray(3)), decipher.final()]);
    // Chrome >=130 prepends a 32-byte SHA-256 domain hash to v10 decrypted values.
    const raw =
      decrypted.length > 32 && decrypted.subarray(0, 32).some((b) => b < 0x20 || b > 0x7e)
        ? decrypted.subarray(32)
        : decrypted;
    return raw.toString('utf8');
  } catch {
    return null;
  }
}

/**
 * Reads single-site cookies from a local macOS Chromium SQLite database copy.
 * Always operates on an isolated 0700 temp copy and deletes it immediately in finally.
 */
export async function readHostChromiumSiteCookies(
  source: HostBrowserCookieSource,
  site: string,
): Promise<{ cookies: NormalizedImportCookie[]; skipped: Record<string, number> }> {
  const scratchDir = mkdtempSync(join(tmpdir(), 'tidehand-cookie-import-'));
  const tempDb = join(scratchDir, 'Cookies');
  const skipped: Record<string, number> = {};
  const bump = (reason: string) => {
    skipped[reason] = (skipped[reason] ?? 0) + 1;
  };

  try {
    copyFileSync(source.cookiesPath, tempDb);
    const key = readMacChromiumKey(source.keychainService, source.keychainAccount);
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(tempDb, { readOnly: true });
    try {
      const rows = db
        .prepare(
          `SELECT host_key, name, value, encrypted_value, path, is_secure, is_httponly, samesite, expires_utc, top_frame_site_key
         FROM cookies
         WHERE host_key = ? OR host_key = ? OR host_key LIKE ?`,
        )
        .all(site, `.${site}`, `%.${site}`) as Array<{
        host_key: string;
        name: string;
        value: string;
        encrypted_value: Uint8Array | null;
        path: string;
        is_secure: number;
        is_httponly: number;
        samesite: number;
        expires_utc: number;
        top_frame_site_key?: string;
      }>;

      const cookies: NormalizedImportCookie[] = [];
      for (const row of rows) {
        if (row.top_frame_site_key && row.top_frame_site_key.length > 0) {
          bump('partitioned');
          continue;
        }
        let val = row.value;
        if (!val && row.encrypted_value && row.encrypted_value.byteLength > 0) {
          const decrypted = decryptChromiumCookieValue(Buffer.from(row.encrypted_value), key);
          if (decrypted === null) {
            bump('decrypt_failed');
            continue;
          }
          val = decrypted;
        }
        const expires =
          row.expires_utc > 0 ? Math.floor(row.expires_utc / 1_000_000 - CHROME_EPOCH_OFFSET_SEC) : undefined;
        cookies.push({
          name: row.name,
          value: val,
          domain: row.host_key,
          path: row.path || '/',
          secure: row.is_secure === 1,
          httpOnly: row.is_httponly === 1,
          sameSite: parseSameSite(row.samesite),
          ...(expires && expires > 0 ? { expires } : {}),
        });
      }
      return { cookies, skipped };
    } finally {
      db.close();
    }
  } catch (err) {
    if (err instanceof HostError) throw err;
    throw new HostError('BROWSER_COOKIE_READ_FAILED', {
      reason: 'Could not read cookies database from selected browser profile.',
    });
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

/**
 * Filters parsed cookies to a single validated site (dropping Google auth, expired,
 * and CHIPS partitioned cookies) and writes them through the provided CookieSink.
 * Returns sanitized counts only — NEVER returns or logs cookie values.
 */
export async function importSingleSiteCookies(params: {
  site: string;
  sourceLabel: string;
  rawCookies: NormalizedImportCookie[];
  initialSkipped?: Record<string, number>;
  sink: CookieSink;
  nowSec?: number;
}): Promise<CookieImportSummary> {
  const site = normalizeImportSite(params.site);
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
  const skipReasons: Record<string, number> = { ...(params.initialSkipped ?? {}) };
  const bump = (reason: string) => {
    skipReasons[reason] = (skipReasons[reason] ?? 0) + 1;
  };

  const eligible: NormalizedImportCookie[] = [];
  for (const cookie of params.rawCookies) {
    if (!cookieMatchesSite(cookie.domain, site)) {
      bump('other_site');
      continue;
    }
    if (cookie.partitioned) {
      bump('partitioned');
      continue;
    }
    if (cookie.expires !== undefined && cookie.expires <= nowSec) {
      bump('expired');
      continue;
    }
    eligible.push(cookie);
  }

  if (eligible.length === 0) {
    throw new HostError('BROWSER_COOKIE_NOTHING_FOUND', {
      site,
      skipReasons,
      reason: `No active cookies found for ${site}.`,
    });
  }

  const { written, refused } = await params.sink.writeCookies(eligible);
  const skipped = Object.values(skipReasons).reduce((sum, n) => sum + n, 0);
  return {
    ok: true,
    site,
    source: params.sourceLabel,
    imported: written,
    skipped,
    refused,
    skipReasons,
  };
}
