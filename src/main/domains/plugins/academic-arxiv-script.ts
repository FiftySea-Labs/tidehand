import {
  ACADEMIC_ARXIV_MAX_REDIRECT_HOPS,
  ACADEMIC_ARXIV_MAX_RESPONSE_BYTES,
  ACADEMIC_ARXIV_MCP_VERSION,
  ACADEMIC_ARXIV_TIMEOUT_MS,
  ACADEMIC_ARXIV_USER_AGENT,
} from './academic-arxiv-helpers';

export {
  ACADEMIC_ARXIV_ALLOWED_HOSTS,
  ACADEMIC_ARXIV_MAX_REDIRECT_HOPS,
  ACADEMIC_ARXIV_MAX_RESPONSE_BYTES,
  ACADEMIC_ARXIV_MCP_VERSION,
  ACADEMIC_ARXIV_TIMEOUT_MS,
  ACADEMIC_ARXIV_TOOL_NAMES,
  ACADEMIC_ARXIV_USER_AGENT,
  assertAllowedAcademicUrl,
  assertSafeAcademicFile,
  decodeXmlEntities,
  extractCitationKeysFromManuscript,
  formatBibtexEntry,
  isSensitiveAcademicFilePath,
  normalizeArxivId,
  normalizeDoi,
  parseArxivAtomXml,
  parseBibtexEntries,
  safeAcademicFetch,
  type ParsedArxivPaper,
  type ParsedBibEntry,
} from './academic-arxiv-helpers';

/**
 * Self-contained body code injected into `buildStdioMcpRuntimeScript` to materialize
 * `<dataRoot>/plugins/runtimes/tidehand.mcp.academic-arxiv/server.mjs` (zero external npm deps).
 */
export const ACADEMIC_ARXIV_MCP_BODY = `
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { dirname, extname, isAbsolute, relative, resolve } from 'node:path';

const SERVER_INFO = { name: 'tidehand-academic-arxiv-bridge', version: '${ACADEMIC_ARXIV_MCP_VERSION}' };
const ALLOWED_HOSTS = new Set([
  'export.arxiv.org',
  'api.crossref.org',
  'doi.org',
  'data.crosscite.org',
  'api.semanticscholar.org',
]);
const MAX_RESPONSE_BYTES = ${ACADEMIC_ARXIV_MAX_RESPONSE_BYTES};
const MAX_REDIRECT_HOPS = ${ACADEMIC_ARXIV_MAX_REDIRECT_HOPS};
const FETCH_TIMEOUT_MS = ${ACADEMIC_ARXIV_TIMEOUT_MS};
const ARXIV_MIN_INTERVAL_MS = 3000;
const USER_AGENT = '${ACADEMIC_ARXIV_USER_AGENT}';
const SENSITIVE_PATH_PATTERNS = [
  /(?:^|[\\\\/])\\.(?:ssh|aws|gnupg|kube|docker|git-credentials|netrc|npmrc)(?:$|[\\\\/])/i,
  /(?:^|[\\\\/])\\.env(?:\\.[^\\\\/]*)?$/i,
  /(?:^|[\\\\/])id_(?:rsa|ed25519|ecdsa|dsa)(?:\\.pub)?$/i,
  /(?:^|[\\\\/])(?:(?:[a-z]+\\.)?passwd|shadow|keychain)$/i,
];

let lastArxivRequestAt = 0;

const TOOLS = [
  {
    name: 'arxiv_search',
    description: 'Search arXiv papers via export.arxiv.org Atom API (max 20 results). Returns structured metadata and PDF URLs.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search terms or arXiv query string.' },
        author: { type: 'string', description: 'Optional author name filter.' },
        category: { type: 'string', description: 'Optional arXiv category (e.g. cs.CL, cs.LG, stat.ML).' },
        maxResults: { type: 'number', minimum: 1, maximum: 20, description: 'Number of papers to return (default 5, max 20).' },
        sortBy: { type: 'string', enum: ['relevance', 'lastUpdatedDate', 'submittedDate'] },
      },
      required: ['query'],
    },
  },
  {
    name: 'arxiv_get_paper',
    description: 'Fetch authoritative metadata and formatted BibTeX for a specific arXiv paper ID.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        arxivId: { type: 'string', description: 'arXiv ID (e.g. 2401.12345, arXiv:2401.12345v2, or arxiv.org URL).' },
      },
      required: ['arxivId'],
    },
  },
  {
    name: 'doi_resolve',
    description: 'Resolve a DOI via CrossRef / doi.org to authoritative venue, authors, year, citation count, PDF URL, and BibTeX.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        doi: { type: 'string', description: 'DOI string (e.g. 10.1145/3292500.3330701 or https://doi.org/...).' },
      },
      required: ['doi'],
    },
  },
  {
    name: 'parse_and_verify_bib',
    description: 'Parse a local .bib file (Zotero/BetterBibTeX compatible), detect duplicate citeKeys/DOIs, and optionally verify \\\\cite{...} references in a .tex/.md manuscript.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        bibPath: { type: 'string', description: 'Path to the .bib file inside the workspace.' },
        manuscriptPath: { type: 'string', description: 'Optional path to a .tex or .md manuscript to verify citation keys.' },
      },
      required: ['bibPath'],
    },
  },
  {
    name: 'format_bibtex_entry',
    description: 'Format structured paper metadata into a clean BibTeX citation block.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        citeKey: { type: 'string' },
        title: { type: 'string' },
        authors: { type: 'string' },
        year: { type: 'number' },
        venue: { type: 'string' },
        doi: { type: 'string' },
      },
      required: ['citeKey', 'title', 'authors', 'year'],
    },
  },
];

function assertAllowedAcademicUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid URL: ' + rawUrl);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('Blocked non-HTTPS protocol "' + parsed.protocol + '". Only https: is allowed.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Blocked URL containing embedded credentials.');
  }
  if (parsed.port && parsed.port !== '443') {
    throw new Error('Blocked non-standard port "' + parsed.port + '". Only default HTTPS port 443 is allowed.');
  }
  const host = parsed.hostname.toLowerCase().replace(/^\\[|\\]$/g, '');
  if (!host || isIP(host) !== 0) {
    throw new Error('Blocked IP literal host "' + host + '".');
  }
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('Blocked local or internal host "' + host + '".');
  }
  if (!ALLOWED_HOSTS.has(host)) {
    throw new Error('Blocked disallowed host "' + host + '".');
  }
  return parsed;
}

async function waitForArxivRateLimit(urlObj) {
  if (urlObj.hostname.toLowerCase() !== 'export.arxiv.org') return;
  const now = Date.now();
  const waitMs = ARXIV_MIN_INTERVAL_MS - (now - lastArxivRequestAt);
  if (waitMs > 0) {
    await new Promise((r) => setTimeout(r, waitMs));
  }
  lastArxivRequestAt = Date.now();
}

async function safeFetch(rawUrl, extraHeaders) {
  let currentUrl = assertAllowedAcademicUrl(rawUrl).toString();
  const headers = { 'User-Agent': USER_AGENT, ...(extraHeaders || {}) };
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    const parsed = assertAllowedAcademicUrl(currentUrl);
    await waitForArxivRateLimit(parsed);
    const res = await fetch(currentUrl, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      await res.body?.cancel().catch(() => {});
      if (!loc) throw new Error('Redirect response missing Location header.');
      if (hop >= MAX_REDIRECT_HOPS) throw new Error('Exceeded maximum redirect hops (' + MAX_REDIRECT_HOPS + ').');
      const nextUrl = new URL(loc, currentUrl).toString();
      assertAllowedAcademicUrl(nextUrl);
      currentUrl = nextUrl;
      continue;
    }
    const contentLen = Number(res.headers.get('content-length') || '0');
    if (Number.isFinite(contentLen) && contentLen > MAX_RESPONSE_BYTES) {
      throw new Error('Response exceeded max allowed size (2 MiB).');
    }
    let text;
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      try {
        while (true) {
          const step = await reader.read();
          if (step.done) break;
          if (!step.value) continue;
          total += step.value.byteLength;
          if (total > MAX_RESPONSE_BYTES) {
            await reader.cancel().catch(() => {});
            throw new Error('Response exceeded max allowed size (2 MiB).');
          }
          chunks.push(Buffer.from(step.value));
        }
      } finally {
        reader.releaseLock?.();
      }
      text = Buffer.concat(chunks).toString('utf8');
    } else {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.byteLength > MAX_RESPONSE_BYTES) throw new Error('Response exceeded max allowed size (2 MiB).');
      text = buf.toString('utf8');
    }
    return { status: res.status, url: currentUrl, text };
  }
  throw new Error('Exceeded maximum redirect hops.');
}

function safeFromCodePoint(cp, fallback) {
  return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff)
    ? String.fromCodePoint(cp)
    : fallback;
}

function decodeXmlEntities(raw) {
  return String(raw || '')
    .replace(/<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (m, hex) => safeFromCodePoint(parseInt(hex, 16), m))
    .replace(/&#(\\d+);/g, (m, dec) => safeFromCodePoint(parseInt(dec, 10), m))
    .replace(/&amp;/g, '&');
}

function extractXmlTagBlocks(xml, tagName) {
  const blocks = [];
  const lower = xml.toLowerCase();
  const openToken = '<' + tagName.toLowerCase();
  const closeToken = '</' + tagName.toLowerCase() + '>';
  let cursor = 0;
  while (cursor < xml.length) {
    const start = lower.indexOf(openToken, cursor);
    if (start < 0) break;
    const afterName = lower[start + openToken.length];
    if (afterName !== '>' && afterName !== ' ' && afterName !== '\\t' && afterName !== '\\n' && afterName !== '\\r') {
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

function parseArxivAtomXml(xml) {
  const totalMatch = xml.match(/<opensearch:totalResults[^>]*>(\\d+)<\\/opensearch:totalResults>/i);
  const totalResults = totalMatch ? Number(totalMatch[1]) : 0;
  const papers = [];
  for (const block of extractXmlTagBlocks(xml, 'entry')) {
    const readTag = (tag) => {
      const inner = extractXmlTagBlocks(block, tag)[0];
      return inner ? decodeXmlEntities(inner).replace(/\\s+/g, ' ').trim() : '';
    };
    const idUrl = readTag('id');
    const idMatch = idUrl.match(/\\/abs\\/([^?#]+)$/i);
    const arxivId = idMatch && idMatch[1] ? idMatch[1].trim() : idUrl;
    const title = readTag('title');
    if (!arxivId || !title || title.toLowerCase() === 'error') continue;
    const authors = [];
    for (const authorBlock of extractXmlTagBlocks(block, 'author')) {
      const rawName = extractXmlTagBlocks(authorBlock, 'name')[0];
      const name = rawName ? decodeXmlEntities(rawName).replace(/\\s+/g, ' ').trim() : '';
      if (name) authors.push(name);
    }
    const published = readTag('published');
    const updated = readTag('updated') || undefined;
    const yearMatch = published.match(/^(\\d{4})/);
    const year = yearMatch ? Number(yearMatch[1]) : undefined;
    const summary = readTag('summary');
    const doi = readTag('arxiv:doi') || undefined;
    let pdfUrl = '';
    for (const linkMatch of block.matchAll(/<link\\b([^>]*)\\/?>/gi)) {
      const attrs = linkMatch[1] || '';
      if (/title=["']pdf["']/i.test(attrs) || /type=["']application\\/pdf["']/i.test(attrs)) {
        const hrefMatch = attrs.match(/href=["']([^"']+)["']/i);
        if (hrefMatch && hrefMatch[1]) {
          pdfUrl = decodeXmlEntities(hrefMatch[1]).replace(/^http:\\/\\//i, 'https://');
          break;
        }
      }
    }
    if (!pdfUrl) pdfUrl = 'https://arxiv.org/pdf/' + arxivId + '.pdf';
    const categories = [];
    for (const catMatch of block.matchAll(/<category\\b[^>]*term=["']([^"']+)["'][^>]*\\/?>/gi)) {
      const term = decodeXmlEntities(catMatch[1] || '').trim();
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

function normalizeArxivId(raw) {
  let cleaned = String(raw || '').trim();
  cleaned = cleaned.replace(/^https?:\\/\\/(?:export\\.)?arxiv\\.org\\/(?:abs|pdf)\\//i, '');
  cleaned = cleaned.replace(/^arxiv:/i, '');
  cleaned = cleaned.replace(/\\.pdf$/i, '');
  cleaned = cleaned.replace(/[?#].*$/, '').trim();
  if (!/^(?:\\d{4}\\.\\d{4,5}|[a-z-]+(?:\\.[a-z-]+)?\\/\\d{7})(?:v\\d+)?$/i.test(cleaned)) {
    throw new Error('Invalid arXiv identifier "' + raw + '".');
  }
  return cleaned;
}

function normalizeDoi(raw) {
  let cleaned = String(raw || '').trim();
  cleaned = cleaned.replace(/^https?:\\/\\/(?:dx\\.)?doi\\.org\\//i, '');
  cleaned = cleaned.replace(/^doi:\\s*/i, '').trim();
  if (!/^10\\.\\d{4,9}\\/[^\\s"<>]+$/i.test(cleaned)) {
    throw new Error('Invalid DOI "' + raw + '".');
  }
  return cleaned;
}

function formatBibtexEntry(args) {
  const key = String(args.citeKey || 'ref').replace(/[^a-zA-Z0-9:_-]/g, '');
  const lines = [
    '@article{' + key + ',',
    '  title = {' + String(args.title || '').trim() + '},',
    '  author = {' + String(args.authors || '').trim() + '},',
    '  year = {' + Number(args.year || 2026) + '},',
    ...(args.venue ? ['  journal = {' + String(args.venue).trim() + '},'] : []),
    ...(args.doi ? ['  doi = {' + String(args.doi).trim() + '},'] : []),
    '}',
  ];
  return lines.join('\\n');
}

function makeDefaultCiteKey(authors, year, fallbackId) {
  const first = Array.isArray(authors) && authors[0] ? String(authors[0]) : 'paper';
  const last = first.trim().split(/\\s+/).pop() || 'paper';
  const slug = last.toLowerCase().replace(/[^a-z0-9]/g, '') || 'paper';
  const suffix = String(fallbackId || '').replace(/[^a-zA-Z0-9]/g, '').slice(-6);
  return slug + String(year || 2026) + (suffix ? '_' + suffix : '');
}

function assertSafeScopedFile(rawPath, allowedExts) {
  const cleaned = String(rawPath || '').trim();
  if (!cleaned || cleaned.startsWith('-') || cleaned.includes('\\0')) {
    throw new Error('Invalid file path.');
  }
  if (cleaned.split(/[\\\\/]/).includes('..')) {
    throw new Error('Path traversal ("..") is not permitted.');
  }
  const ext = extname(cleaned).toLowerCase();
  if (!allowedExts.includes(ext)) {
    throw new Error('Unsupported file extension "' + ext + '". Allowed: ' + allowedExts.join(', '));
  }
  const rootEnv = (process.env.ACADEMIC_WORKSPACE_ROOT || '').trim();
  if (!rootEnv) {
    throw new Error('ACADEMIC_WORKSPACE_ROOT must be configured to a project/workspace directory.');
  }
  let realRoot;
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
    throw new Error('ACADEMIC_WORKSPACE_ROOT cannot be filesystem root or home directory; configure a workspace directory.');
  }
  const rawRootResolved = resolve(rootEnv);
  let abs;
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
  if (SENSITIVE_PATH_PATTERNS.some((re) => re.test(cleaned) || re.test(abs))) {
    throw new Error('Access to sensitive credential paths is forbidden.');
  }
  if (!existsSync(abs)) {
    throw new Error('File does not exist: ' + cleaned);
  }
  const realTarget = realpathSync(abs);
  const realRel = relative(realRoot, realTarget);
  if (!realRel || realRel === '.' || realRel.startsWith('..') || isAbsolute(realRel)) {
    throw new Error('Path escapes configured ACADEMIC_WORKSPACE_ROOT.');
  }
  const realExt = extname(realTarget).toLowerCase();
  if (!allowedExts.includes(realExt)) {
    throw new Error('Resolved file extension "' + realExt + '" is not permitted. Allowed: ' + allowedExts.join(', '));
  }
  if (SENSITIVE_PATH_PATTERNS.some((re) => re.test(realTarget))) {
    throw new Error('Access to sensitive credential paths is forbidden.');
  }
  const st = statSync(realTarget);
  if (!st.isFile()) throw new Error('Expected a regular file.');
  if (st.size > MAX_RESPONSE_BYTES) throw new Error('File exceeds 2 MiB safety cap.');
  return realTarget;
}

function parseBibtexEntries(raw) {
  const entries = [];
  const citeKeyCounts = new Map();
  const doiCounts = new Map();
  const len = raw.length;
  let i = 0;
  while (i < len) {
    const atIdx = raw.indexOf('@', i);
    if (atIdx < 0) break;
    let cursor = atIdx + 1;
    while (cursor < len && /\\s/.test(raw[cursor])) cursor += 1;
    const typeStart = cursor;
    while (cursor < len && /[a-zA-Z]/.test(raw[cursor])) cursor += 1;
    const entryType = raw.slice(typeStart, cursor).toLowerCase();
    while (cursor < len && /\\s/.test(raw[cursor])) cursor += 1;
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
      const ch = raw[cursor];
      const prev = cursor > 0 ? raw[cursor - 1] : '';
      if (ch === '"' && prev !== '\\\\') inQuotes = !inQuotes;
      else if (!inQuotes) {
        if (ch === openChar) depth += 1;
        else if (ch === closeChar) depth -= 1;
      }
      cursor += 1;
    }
    const body = raw.slice(bodyStart, Math.max(bodyStart, cursor - 1));
    i = cursor;
    if (entryType === 'comment' || entryType === 'preamble' || entryType === 'string') continue;
    const commaIdx = body.indexOf(',');
    if (commaIdx < 0) continue;
    const citeKey = body.slice(0, commaIdx).trim();
    if (!citeKey) continue;
    const fields = {};
    let p = commaIdx + 1;
    const bLen = body.length;
    while (p < bLen) {
      while (p < bLen && /[\\s,]/.test(body[p])) p += 1;
      if (p >= bLen) break;
      const keyStart = p;
      while (p < bLen && /[a-zA-Z0-9_-]/.test(body[p])) p += 1;
      const fieldKey = body.slice(keyStart, p).trim().toLowerCase();
      while (p < bLen && /\\s/.test(body[p])) p += 1;
      if (!fieldKey || body[p] !== '=') {
        while (p < bLen && body[p] !== ',') p += 1;
        continue;
      }
      p += 1;
      while (p < bLen && /\\s/.test(body[p])) p += 1;
      if (p >= bLen) break;
      let value = '';
      if (body[p] === '{') {
        p += 1;
        const valStart = p;
        let braceDepth = 1;
        while (p < bLen && braceDepth > 0) {
          if (body[p] === '{' && body[p - 1] !== '\\\\') braceDepth += 1;
          else if (body[p] === '}' && body[p - 1] !== '\\\\') braceDepth -= 1;
          p += 1;
        }
        value = body.slice(valStart, Math.max(valStart, p - 1)).replace(/\\s+/g, ' ').trim();
      } else if (body[p] === '"') {
        p += 1;
        const valStart = p;
        while (p < bLen && !(body[p] === '"' && body[p - 1] !== '\\\\')) p += 1;
        value = body.slice(valStart, p).replace(/\\s+/g, ' ').trim();
        if (p < bLen && body[p] === '"') p += 1;
      } else {
        const valStart = p;
        while (p < bLen && body[p] !== ',' && body[p] !== '\\n') p += 1;
        value = body.slice(valStart, p).trim();
      }
      fields[fieldKey] = value;
    }
    entries.push({ entryType, citeKey, fields });
    citeKeyCounts.set(citeKey, (citeKeyCounts.get(citeKey) || 0) + 1);
    const rawDoi = (fields.doi || '').trim().toLowerCase();
    if (rawDoi) {
      const normDoi = rawDoi.replace(/^https?:\\/\\/(?:dx\\.)?doi\\.org\\//i, '').replace(/^doi:\\s*/i, '');
      if (normDoi) doiCounts.set(normDoi, (doiCounts.get(normDoi) || 0) + 1);
    }
  }
  return {
    entries,
    duplicateCiteKeys: [...citeKeyCounts.entries()].filter((e) => e[1] > 1).map((e) => e[0]),
    duplicateDois: [...doiCounts.entries()].filter((e) => e[1] > 1).map((e) => e[0]),
  };
}

function extractCitationKeys(content) {
  const withoutComments = content
    .split(/\\r?\\n/)
    .map((line) => line.replace(/(^|[^\\\\])%.*$/, '$1'))
    .join('\\n');
  const keys = new Set();
  const latexRe = /\\\\(?:no)?(?:foot|text|paren|auto|super)?cite(?:p|t|alp|alt|author|year|yearpar|num|s)?\\*?(?:\\s*\\[[^\\]]*\\]){0,2}\\s*\\{([^}]+)\\}/g;
  for (const m of withoutComments.matchAll(latexRe)) {
    for (const part of String(m[1] || '').split(',')) {
      const k = part.trim();
      if (k && k !== '*') keys.add(k);
    }
  }
  for (const m of withoutComments.matchAll(/\\[([^\\[\\]]*)\\]/g)) {
    const inner = String(m[1] || '');
    if (!inner.includes('@')) continue;
    for (const km of inner.matchAll(/(?:^|[\\s;,])@([a-zA-Z0-9_][a-zA-Z0-9_.:-]*)/g)) {
      if (km[1]) keys.add(km[1].trim());
    }
  }
  return [...keys];
}

async function handleToolCall(name, args) {
  if (name === 'format_bibtex_entry') {
    return { content: [{ type: 'text', text: formatBibtexEntry(args || {}) }] };
  }

  if (name === 'arxiv_search') {
    const query = String(args?.query || '').trim();
    if (!query) throw new Error('query is required.');
    const parts = [];
    parts.push('all:' + query.replace(/[()]/g, ' ').trim());
    if (args?.author && String(args.author).trim()) {
      parts.push('au:' + String(args.author).trim());
    }
    if (args?.category && String(args.category).trim()) {
      parts.push('cat:' + String(args.category).trim());
    }
    const maxResults = Math.max(1, Math.min(20, Math.floor(Number(args?.maxResults || 5))));
    const allowedSort = new Set(['relevance', 'lastUpdatedDate', 'submittedDate']);
    const sortBy = allowedSort.has(String(args?.sortBy || '')) ? String(args.sortBy) : 'relevance';
    const url =
      'https://export.arxiv.org/api/query?search_query=' +
      encodeURIComponent(parts.join(' AND ')) +
      '&start=0&max_results=' +
      maxResults +
      '&sortBy=' +
      encodeURIComponent(sortBy) +
      '&sortOrder=descending';
    const res = await safeFetch(url, { Accept: 'application/atom+xml' });
    if (res.status < 200 || res.status >= 300) {
      throw new Error('arXiv API returned HTTP ' + res.status);
    }
    const parsed = parseArxivAtomXml(res.text);
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ totalResults: parsed.totalResults, count: parsed.papers.length, papers: parsed.papers }),
        },
      ],
    };
  }

  if (name === 'arxiv_get_paper') {
    const arxivId = normalizeArxivId(args?.arxivId);
    const url = 'https://export.arxiv.org/api/query?id_list=' + encodeURIComponent(arxivId);
    const res = await safeFetch(url, { Accept: 'application/atom+xml' });
    if (res.status < 200 || res.status >= 300) {
      throw new Error('arXiv API returned HTTP ' + res.status);
    }
    const parsed = parseArxivAtomXml(res.text);
    const paper = parsed.papers[0];
    if (!paper) throw new Error('arXiv paper not found: ' + arxivId);
    const bibtex = formatBibtexEntry({
      citeKey: makeDefaultCiteKey(paper.authors, paper.year, paper.arxivId),
      title: paper.title,
      authors: paper.authors.join(' and '),
      year: paper.year || new Date().getFullYear(),
      venue: 'arXiv preprint arXiv:' + paper.arxivId,
      doi: paper.doi,
    });
    return { content: [{ type: 'text', text: JSON.stringify({ paper, bibtex }) }] };
  }

  if (name === 'doi_resolve') {
    const doi = normalizeDoi(args?.doi);
    const encoded = encodeURIComponent(doi);
    try {
      const crUrl = 'https://api.crossref.org/works/' + encoded;
      const crRes = await safeFetch(crUrl, { Accept: 'application/json' });
      if (crRes.status >= 200 && crRes.status < 300) {
        const json = JSON.parse(crRes.text);
        const msg = json?.message || {};
        const title = Array.isArray(msg.title) ? String(msg.title[0] || '').trim() : String(msg.title || '').trim();
        const authors = Array.isArray(msg.author)
          ? msg.author
              .map((a) => [a?.given, a?.family].filter(Boolean).join(' ').trim() || a?.name || '')
              .filter(Boolean)
          : [];
        const dateParts =
          msg.published?.['date-parts']?.[0] ||
          msg['published-print']?.['date-parts']?.[0] ||
          msg['published-online']?.['date-parts']?.[0] ||
          msg.issued?.['date-parts']?.[0] ||
          [];
        const year = Number(dateParts[0]) || undefined;
        const venue = Array.isArray(msg['container-title'])
          ? String(msg['container-title'][0] || '').trim()
          : undefined;
        const citationCount = typeof msg['is-referenced-by-count'] === 'number' ? msg['is-referenced-by-count'] : undefined;
        const pdfLink = Array.isArray(msg.link)
          ? msg.link.find((l) => typeof l?.URL === 'string' && /pdf/i.test(String(l?.['content-type'] || '')))?.URL
          : undefined;
        const bibtex = formatBibtexEntry({
          citeKey: makeDefaultCiteKey(authors, year, doi),
          title: title || doi,
          authors: authors.join(' and ') || 'Unknown',
          year: year || new Date().getFullYear(),
          venue,
          doi,
        });
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                doi,
                title,
                authors,
                ...(year ? { year } : {}),
                ...(venue ? { venue } : {}),
                ...(citationCount !== undefined ? { citationCount } : {}),
                ...(pdfLink ? { pdfUrl: pdfLink } : {}),
                bibtex,
                source: 'crossref',
              }),
            },
          ],
        };
      }
    } catch {
      // Fall through to doi.org BibTeX negotiation below.
    }
    const doiRes = await safeFetch('https://doi.org/' + encoded, { Accept: 'application/x-bibtex' });
    if (doiRes.status < 200 || doiRes.status >= 300) {
      throw new Error('Failed to resolve DOI "' + doi + '" (HTTP ' + doiRes.status + ').');
    }
    const parsedBib = parseBibtexEntries(doiRes.text);
    const first = parsedBib.entries[0];
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            doi,
            title: first?.fields?.title || '',
            authors: first?.fields?.author ? first.fields.author.split(/\\s+and\\s+/i) : [],
            ...(first?.fields?.year ? { year: Number(first.fields.year) || undefined } : {}),
            ...(first?.fields?.journal || first?.fields?.booktitle
              ? { venue: first.fields.journal || first.fields.booktitle }
              : {}),
            bibtex: doiRes.text.trim(),
            source: 'doi.org',
          }),
        },
      ],
    };
  }

  if (name === 'parse_and_verify_bib') {
    const bibAbs = assertSafeScopedFile(args?.bibPath, ['.bib']);
    const bibRaw = readFileSync(bibAbs, 'utf8');
    const parsed = parseBibtexEntries(bibRaw);
    const keySet = new Set(parsed.entries.map((e) => e.citeKey));
    const result = {
      bibPath: bibAbs,
      entryCount: parsed.entries.length,
      duplicateCiteKeys: parsed.duplicateCiteKeys,
      duplicateDois: parsed.duplicateDois,
      entries: parsed.entries.slice(0, 200).map((e) => ({
        entryType: e.entryType,
        citeKey: e.citeKey,
        title: e.fields.title || '',
        author: e.fields.author || '',
        year: e.fields.year || '',
        ...(e.fields.doi ? { doi: e.fields.doi } : {}),
      })),
    };
    if (args?.manuscriptPath && String(args.manuscriptPath).trim()) {
      const msAbs = assertSafeScopedFile(args.manuscriptPath, ['.tex', '.md', '.markdown', '.txt']);
      const msRaw = readFileSync(msAbs, 'utf8');
      const citedKeys = extractCitationKeys(msRaw);
      const citedSet = new Set(citedKeys);
      result.manuscriptPath = msAbs;
      result.citedKeys = citedKeys;
      result.missingCiteKeys = citedKeys.filter((k) => !keySet.has(k));
      result.uncitedKeys = [...keySet].filter((k) => !citedSet.has(k));
    }
    return { content: [{ type: 'text', text: JSON.stringify(result) }] };
  }

  throw new Error('Unknown tool: ' + name);
}
`;
