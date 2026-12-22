import { existsSync, realpathSync, statSync } from 'node:fs';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { dirname, extname, isAbsolute, relative, resolve } from 'node:path';

export const ACADEMIC_ARXIV_MCP_VERSION = '2.0.0';

export const ACADEMIC_ARXIV_TOOL_NAMES = [
  'arxiv_search',
  'arxiv_get_paper',
  'doi_resolve',
  'parse_and_verify_bib',
  'format_bibtex_entry',
] as const;

export const ACADEMIC_ARXIV_ALLOWED_HOSTS: ReadonlySet<string> = new Set([
  'export.arxiv.org',
  'api.crossref.org',
  'doi.org',
  'data.crosscite.org',
  'api.semanticscholar.org',
]);

export const ACADEMIC_ARXIV_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export const ACADEMIC_ARXIV_MAX_REDIRECT_HOPS = 3;
export const ACADEMIC_ARXIV_TIMEOUT_MS = 15_000;
export const ACADEMIC_ARXIV_USER_AGENT = 'TideHand-AcademicBridge/2.0';

const SENSITIVE_PATH_PATTERNS = [
  /(?:^|[\\/])\.(?:ssh|aws|gnupg|kube|docker|git-credentials|netrc|npmrc)(?:$|[\\/])/i,
  /(?:^|[\\/])\.env(?:\.[^\\/]*)?$/i,
  /(?:^|[\\/])id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?$/i,
  /(?:^|[\\/])(?:(?:[a-z]+\.)?passwd|shadow|keychain)$/i,
];

/**
 * Validates that a target URL strictly uses HTTPS and points to one of the explicitly
 * allowlisted public academic metadata hosts (rejecting IP literals, loopback, private,
 * cloud metadata, and non-HTTPS schemes).
 */
export function assertAllowedAcademicUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`Blocked non-HTTPS protocol "${parsed.protocol}". Only https: is allowed.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Blocked URL containing embedded credentials.');
  }
  if (parsed.port && parsed.port !== '443') {
    throw new Error(`Blocked non-standard port "${parsed.port}". Only default HTTPS port 443 is allowed.`);
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || isIP(host) !== 0) {
    throw new Error(`Blocked IP literal host "${host}".`);
  }
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error(`Blocked local or internal host "${host}".`);
  }
  if (!ACADEMIC_ARXIV_ALLOWED_HOSTS.has(host)) {
    throw new Error(`Blocked disallowed host "${host}".`);
  }
  return parsed;
}

/**
 * Performs an HTTPS fetch confined to `ACADEMIC_ARXIV_ALLOWED_HOSTS`, validating every
 * manual redirect hop (<= 3 hops) and enforcing a hard 2 MiB response size cap.
 */
export async function safeAcademicFetch(
  rawUrl: string,
  options: {
    headers?: Record<string, string>;
    fetchImpl?: typeof fetch;
    maxBytes?: number;
    maxRedirects?: number;
    timeoutMs?: number;
  } = {},
): Promise<{ status: number; url: string; contentType: string; text: string }> {
  const fetchFn = options.fetchImpl ?? fetch;
  const maxBytes = options.maxBytes ?? ACADEMIC_ARXIV_MAX_RESPONSE_BYTES;
  const maxRedirects = options.maxRedirects ?? ACADEMIC_ARXIV_MAX_REDIRECT_HOPS;
  const timeoutMs = options.timeoutMs ?? ACADEMIC_ARXIV_TIMEOUT_MS;

  let currentUrl = assertAllowedAcademicUrl(rawUrl).toString();
  const baseHeaders: Record<string, string> = {
    'User-Agent': ACADEMIC_ARXIV_USER_AGENT,
    ...(options.headers ?? {}),
  };

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    assertAllowedAcademicUrl(currentUrl);
    const res = await fetchFn(currentUrl, {
      method: 'GET',
      headers: baseHeaders,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      await res.body?.cancel().catch(() => {});
      if (!location) {
        throw new Error(`HTTP ${res.status} redirect missing Location header.`);
      }
      if (hop >= maxRedirects) {
        throw new Error(`Exceeded maximum redirect hops (${maxRedirects}).`);
      }
      const nextUrl = new URL(location, currentUrl).toString();
      assertAllowedAcademicUrl(nextUrl);
      currentUrl = nextUrl;
      continue;
    }

    const declaredLength = Number(res.headers.get('content-length') ?? '0');
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      throw new Error(`Response exceeded max allowed size (${maxBytes} bytes).`);
    }

    let text: string;
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new Error(`Response exceeded max allowed size (${maxBytes} bytes).`);
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock?.();
      }
      text = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
    } else {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.byteLength > maxBytes) {
        throw new Error(`Response exceeded max allowed size (${maxBytes} bytes).`);
      }
      text = buf.toString('utf8');
    }

    return {
      status: res.status,
      url: currentUrl,
      contentType: res.headers.get('content-type') ?? '',
      text,
    };
  }

  throw new Error(`Exceeded maximum redirect hops (${maxRedirects}).`);
}

function safeFromCodePoint(cp: number, fallback: string): string {
  return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff)
    ? String.fromCodePoint(cp)
    : fallback;
}

export function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (m, hex: string) => safeFromCodePoint(parseInt(hex, 16), m))
    .replace(/&#(\d+);/g, (m, dec: string) => safeFromCodePoint(parseInt(dec, 10), m))
    .replace(/&amp;/g, '&');
}

function extractXmlTagBlocks(xml: string, tagName: string): string[] {
  const blocks: string[] = [];
  const lower = xml.toLowerCase();
  const openToken = `<${tagName.toLowerCase()}`;
  const closeToken = `</${tagName.toLowerCase()}>`;
  let cursor = 0;
  while (cursor < xml.length) {
    const start = lower.indexOf(openToken, cursor);
    if (start < 0) break;
    const afterName = lower[start + openToken.length];
    if (afterName !== '>' && afterName !== ' ' && afterName !== '\t' && afterName !== '\n' && afterName !== '\r') {
      cursor = start + openToken.length;
      continue;
    }
    const openEnd = xml.indexOf('>', start + openToken.length);
    if (openEnd < 0) break;
    const closeIdx = lower.indexOf(closeToken, openEnd + 1);
    if (closeIdx < 0) break;
    blocks.push(xml.slice(openEnd + 1, closeIdx));
    cursor = closeIdx + closeToken.length;
  }
  return blocks;
}

export interface ParsedArxivPaper {
  arxivId: string;
  title: string;
  authors: string[];
  year?: number;
  published: string;
  updated?: string;
  summary: string;
  pdfUrl: string;
  doi?: string;
  categories: string[];
}

export function normalizeArxivId(raw: string): string {
  let cleaned = String(raw || '').trim();
  cleaned = cleaned.replace(/^https?:\/\/(?:export\.)?arxiv\.org\/(?:abs|pdf)\//i, '');
  cleaned = cleaned.replace(/^arxiv:/i, '');
  cleaned = cleaned.replace(/\.pdf$/i, '');
  cleaned = cleaned.replace(/[?#].*$/, '').trim();
  if (!/^(?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z-]+)?\/\d{7})(?:v\d+)?$/i.test(cleaned)) {
    throw new Error(`Invalid arXiv identifier "${raw}".`);
  }
  return cleaned;
}

export function normalizeDoi(raw: string): string {
  let cleaned = String(raw || '').trim();
  cleaned = cleaned.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '');
  cleaned = cleaned.replace(/^doi:\s*/i, '').trim();
  if (!/^10\.\d{4,9}\/[^\s"<>]+$/i.test(cleaned)) {
    throw new Error(`Invalid DOI "${raw}".`);
  }
  return cleaned;
}

export function parseArxivAtomXml(xml: string): { totalResults: number; papers: ParsedArxivPaper[] } {
  const totalMatch = xml.match(/<opensearch:totalResults[^>]*>(\d+)<\/opensearch:totalResults>/i);
  const totalResults = totalMatch ? Number(totalMatch[1]) : 0;
  const papers: ParsedArxivPaper[] = [];

  for (const block of extractXmlTagBlocks(xml, 'entry')) {
    const readTag = (tag: string): string => {
      const inner = extractXmlTagBlocks(block, tag)[0];
      return inner ? decodeXmlEntities(inner).replace(/\s+/g, ' ').trim() : '';
    };
    const idUrl = readTag('id');
    const idMatch = idUrl.match(/\/abs\/([^?#]+)$/i);
    const arxivId = idMatch?.[1] ? idMatch[1].trim() : idUrl;
    const title = readTag('title');
    if (!arxivId || !title || title.toLowerCase() === 'error') continue;

    const authors: string[] = [];
    for (const authorBlock of extractXmlTagBlocks(block, 'author')) {
      const rawName = extractXmlTagBlocks(authorBlock, 'name')[0];
      const name = rawName ? decodeXmlEntities(rawName).replace(/\s+/g, ' ').trim() : '';
      if (name) authors.push(name);
    }

    const published = readTag('published');
    const updated = readTag('updated') || undefined;
    const yearMatch = published.match(/^(\d{4})/);
    const year = yearMatch ? Number(yearMatch[1]) : undefined;
    const summary = readTag('summary');
    const doi = readTag('arxiv:doi') || undefined;

    let pdfUrl = '';
    for (const linkMatch of block.matchAll(/<link\b([^>]*)\/?>/gi)) {
      const attrs = linkMatch[1] ?? '';
      if (/title=["']pdf["']/i.test(attrs) || /type=["']application\/pdf["']/i.test(attrs)) {
        const hrefMatch = attrs.match(/href=["']([^"']+)["']/i);
        if (hrefMatch?.[1]) {
          pdfUrl = decodeXmlEntities(hrefMatch[1]).replace(/^http:\/\//i, 'https://');
          break;
        }
      }
    }
    if (!pdfUrl) {
      pdfUrl = `https://arxiv.org/pdf/${arxivId}.pdf`;
    }

    const categories: string[] = [];
    for (const catMatch of block.matchAll(/<category\b[^>]*term=["']([^"']+)["'][^>]*\/?>/gi)) {
      const term = decodeXmlEntities(catMatch[1] ?? '').trim();
      if (term && !categories.includes(term)) categories.push(term);
    }

    papers.push({
      arxivId,
      title,
      authors,
      ...(year ? { year } : {}),
      published,
      ...(updated ? { updated } : {}),
      summary,
      pdfUrl,
      ...(doi ? { doi } : {}),
      categories,
    });
  }

  return { totalResults: totalResults || papers.length, papers };
}

export function formatBibtexEntry(args: {
  citeKey: string;
  title: string;
  authors: string;
  year: number;
  venue?: string;
  doi?: string;
}): string {
  const key = String(args.citeKey || 'ref').replace(/[^a-zA-Z0-9:_-]/g, '');
  const lines = [
    `@article{${key},`,
    `  title = {${String(args.title || '').trim()}},`,
    `  author = {${String(args.authors || '').trim()}},`,
    `  year = {${Number(args.year || 2026)}},`,
    ...(args.venue ? [`  journal = {${String(args.venue).trim()}},`] : []),
    ...(args.doi ? [`  doi = {${String(args.doi).trim()}},`] : []),
    '}',
  ];
  return lines.join('\n');
}

export interface ParsedBibEntry {
  entryType: string;
  citeKey: string;
  fields: Record<string, string>;
}

/**
 * Lightweight, brace-balanced BibTeX parser (Zotero / BetterBibTeX compatible).
 */
export function parseBibtexEntries(raw: string): {
  entries: ParsedBibEntry[];
  duplicateCiteKeys: string[];
  duplicateDois: string[];
} {
  const entries: ParsedBibEntry[] = [];
  const citeKeyCounts = new Map<string, number>();
  const doiCounts = new Map<string, number>();
  const len = raw.length;
  let i = 0;

  while (i < len) {
    const atIdx = raw.indexOf('@', i);
    if (atIdx < 0) break;
    let cursor = atIdx + 1;
    while (cursor < len && /\s/.test(raw[cursor]!)) cursor += 1;
    const typeStart = cursor;
    while (cursor < len && /[a-zA-Z]/.test(raw[cursor]!)) cursor += 1;
    const entryType = raw.slice(typeStart, cursor).toLowerCase();
    while (cursor < len && /\s/.test(raw[cursor]!)) cursor += 1;
    const openChar = raw[cursor];
    if (!entryType || (openChar !== '{' && openChar !== '(')) {
      i = cursor + 1;
      continue;
    }
    const closeChar = openChar === '{' ? '}' : ')';
    cursor += 1;
    const bodyStart = cursor;
    let depth = 1;
    let inQuotes = false;
    while (cursor < len && depth > 0) {
      const ch = raw[cursor]!;
      const prev = cursor > 0 ? raw[cursor - 1] : '';
      if (ch === '"' && prev !== '\\') {
        inQuotes = !inQuotes;
      } else if (!inQuotes) {
        if (ch === openChar) depth += 1;
        else if (ch === closeChar) depth -= 1;
      }
      cursor += 1;
    }
    const body = raw.slice(bodyStart, Math.max(bodyStart, cursor - 1));
    i = cursor;

    if (entryType === 'comment' || entryType === 'preamble' || entryType === 'string') {
      continue;
    }
    const commaIdx = body.indexOf(',');
    if (commaIdx < 0) continue;
    const citeKey = body.slice(0, commaIdx).trim();
    if (!citeKey) continue;

    const fields: Record<string, string> = {};
    let p = commaIdx + 1;
    const bLen = body.length;
    while (p < bLen) {
      while (p < bLen && /[\s,]/.test(body[p]!)) p += 1;
      if (p >= bLen) break;
      const keyStart = p;
      while (p < bLen && /[a-zA-Z0-9_-]/.test(body[p]!)) p += 1;
      const fieldKey = body.slice(keyStart, p).trim().toLowerCase();
      while (p < bLen && /\s/.test(body[p]!)) p += 1;
      if (!fieldKey || body[p] !== '=') {
        while (p < bLen && body[p] !== ',') p += 1;
        continue;
      }
      p += 1; // skip '='
      while (p < bLen && /\s/.test(body[p]!)) p += 1;
      if (p >= bLen) break;

      let value = '';
      if (body[p] === '{') {
        p += 1;
        const valStart = p;
        let braceDepth = 1;
        while (p < bLen && braceDepth > 0) {
          if (body[p] === '{' && body[p - 1] !== '\\') braceDepth += 1;
          else if (body[p] === '}' && body[p - 1] !== '\\') braceDepth -= 1;
          p += 1;
        }
        value = body
          .slice(valStart, Math.max(valStart, p - 1))
          .replace(/\s+/g, ' ')
          .trim();
      } else if (body[p] === '"') {
        p += 1;
        const valStart = p;
        while (p < bLen && !(body[p] === '"' && body[p - 1] !== '\\')) p += 1;
        value = body.slice(valStart, p).replace(/\s+/g, ' ').trim();
        if (p < bLen && body[p] === '"') p += 1;
      } else {
        const valStart = p;
        while (p < bLen && body[p] !== ',' && body[p] !== '\n') p += 1;
        value = body.slice(valStart, p).trim();
      }
      fields[fieldKey] = value;
    }

    entries.push({ entryType, citeKey, fields });
    citeKeyCounts.set(citeKey, (citeKeyCounts.get(citeKey) ?? 0) + 1);
    const rawDoi = fields.doi?.trim().toLowerCase();
    if (rawDoi) {
      const normDoi = rawDoi.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '').replace(/^doi:\s*/i, '');
      if (normDoi) doiCounts.set(normDoi, (doiCounts.get(normDoi) ?? 0) + 1);
    }
  }

  const duplicateCiteKeys = [...citeKeyCounts.entries()].filter(([, c]) => c > 1).map(([k]) => k);
  const duplicateDois = [...doiCounts.entries()].filter(([, c]) => c > 1).map(([d]) => d);
  return { entries, duplicateCiteKeys, duplicateDois };
}

/**
 * Extracts citation keys from LaTeX (`\cite{...}`, `\citep`, `\citet`, `\autocite`, etc.)
 * and Pandoc Markdown (`[@key1; @key2]`) manuscripts.
 */
export function extractCitationKeysFromManuscript(content: string): string[] {
  const withoutComments = content
    .split(/\r?\n/)
    .map((line) => line.replace(/(^|[^\\])%.*$/, '$1'))
    .join('\n');

  const keys = new Set<string>();
  const latexRe =
    /\\(?:no)?(?:foot|text|paren|auto|super)?cite(?:p|t|alp|alt|author|year|yearpar|num|s)?\*?(?:\s*\[[^\]]*\]){0,2}\s*\{([^}]+)\}/g;
  for (const m of withoutComments.matchAll(latexRe)) {
    const inner = m[1] ?? '';
    for (const part of inner.split(',')) {
      const key = part.trim();
      if (key && key !== '*') keys.add(key);
    }
  }

  const pandocBracketRe = /\[([^[\]]*)\]/g;
  for (const m of withoutComments.matchAll(pandocBracketRe)) {
    const inner = m[1] ?? '';
    if (!inner.includes('@')) continue;
    for (const km of inner.matchAll(/(?:^|[\s;,])@([a-zA-Z0-9_][a-zA-Z0-9_.:-]*)/g)) {
      const key = km[1]?.trim();
      if (key) keys.add(key);
    }
  }

  return [...keys];
}

export function isSensitiveAcademicFilePath(filePath: string): boolean {
  return SENSITIVE_PATH_PATTERNS.some((re) => re.test(filePath));
}

export function assertSafeAcademicFile(
  rawPath: string,
  allowedExts: readonly string[],
  workspaceRoot = process.env.ACADEMIC_WORKSPACE_ROOT,
): string {
  const cleaned = String(rawPath || '').trim();
  if (!cleaned || cleaned.startsWith('-') || cleaned.includes('\0')) {
    throw new Error('Invalid file path.');
  }
  if (cleaned.split(/[\\/]/).includes('..')) {
    throw new Error('Path traversal ("..") is not permitted.');
  }
  const ext = extname(cleaned).toLowerCase();
  if (!allowedExts.includes(ext)) {
    throw new Error(`Unsupported file extension "${ext}". Allowed: ${allowedExts.join(', ')}`);
  }
  const rootEnv = String(workspaceRoot || '').trim();
  if (!rootEnv) {
    throw new Error('ACADEMIC_WORKSPACE_ROOT must be configured to a project/workspace directory.');
  }
  let realRoot: string;
  try {
    realRoot = realpathSync(rootEnv);
  } catch {
    throw new Error('Configured ACADEMIC_WORKSPACE_ROOT does not exist or is unreadable.');
  }
  if (!statSync(realRoot).isDirectory()) {
    throw new Error('Configured ACADEMIC_WORKSPACE_ROOT must be a directory.');
  }
  const home = homedir();
  let realHome = '';
  try {
    realHome = home ? realpathSync(home) : '';
  } catch {
    realHome = home ? resolve(home) : '';
  }
  if (dirname(realRoot) === realRoot || (realHome && realRoot === realHome)) {
    throw new Error(
      'ACADEMIC_WORKSPACE_ROOT cannot be filesystem root or home directory; configure a workspace directory.',
    );
  }
  const rawRootResolved = resolve(rootEnv);
  let abs: string;
  if (isAbsolute(cleaned)) {
    const resolvedInput = resolve(cleaned);
    const relFromRaw = relative(rawRootResolved, resolvedInput);
    if (relFromRaw && relFromRaw !== '.' && !relFromRaw.startsWith('..') && !isAbsolute(relFromRaw)) {
      abs = resolve(realRoot, relFromRaw);
    } else {
      abs = resolvedInput;
    }
  } else {
    abs = resolve(realRoot, cleaned);
  }
  const preRel = relative(realRoot, abs);
  if (!preRel || preRel === '.' || preRel.startsWith('..') || isAbsolute(preRel)) {
    throw new Error('Path escapes configured ACADEMIC_WORKSPACE_ROOT.');
  }
  if (isSensitiveAcademicFilePath(cleaned) || isSensitiveAcademicFilePath(abs)) {
    throw new Error('Access to sensitive credential paths is forbidden.');
  }
  if (!existsSync(abs)) {
    throw new Error(`File does not exist: ${cleaned}`);
  }
  const realTarget = realpathSync(abs);
  const realRel = relative(realRoot, realTarget);
  if (!realRel || realRel === '.' || realRel.startsWith('..') || isAbsolute(realRel)) {
    throw new Error('Path escapes configured ACADEMIC_WORKSPACE_ROOT.');
  }
  const realExt = extname(realTarget).toLowerCase();
  if (!allowedExts.includes(realExt)) {
    throw new Error(`Resolved file extension "${realExt}" is not permitted. Allowed: ${allowedExts.join(', ')}`);
  }
  if (isSensitiveAcademicFilePath(realTarget)) {
    throw new Error('Access to sensitive credential paths is forbidden.');
  }
  const st = statSync(realTarget);
  if (!st.isFile()) throw new Error('Expected a regular file.');
  if (st.size > ACADEMIC_ARXIV_MAX_RESPONSE_BYTES) throw new Error('File exceeds 2 MiB safety cap.');
  return realTarget;
}
