import { z } from 'zod';
import { HostError, type Data, type Handlers, type Item, type Store } from '../../shared/host';
import { detectLocalProxyOrTun } from '../remote/proxy-diagnostics';
import { optionalText, text } from './common';
import type { DomainSecrets } from './mcp';
import { assertPublicUrl, guardedFetch, readBodyLimited, type DnsLookupFn } from './net-guard';
import { getRegisteredRuntimeFetch } from '../platform/runtime-fetch';
import { defineBuiltinTool, parseToolArguments } from './tool-registry';
import { STORE_TABLES } from '../../shared/store-tables';

export const WEB_SEARCH_PROVIDERS = ['auto', 'tavily', 'brave', 'exa', 'firecrawl', 'searxng'] as const;
export type WebSearchProvider = (typeof WEB_SEARCH_PROVIDERS)[number];
type KeyedWebSearchProvider = 'tavily' | 'brave' | 'exa' | 'firecrawl';
const KEYED_PROVIDERS = new Set<string>(['tavily', 'brave', 'exa', 'firecrawl']);

function isKeyedProvider(provider: WebSearchProvider): provider is KeyedWebSearchProvider {
  return KEYED_PROVIDERS.has(provider);
}

export interface WebSearchSettingsRecord extends Item {
  version: number;
  provider: WebSearchProvider;
  /** Legacy shared secret slot (migrated lazily into `secretIds[provider]`). */
  secretId?: string;
  /** Per-provider encrypted API key secret slots so switching engines never leaks keys across providers. */
  secretIds?: Partial<Record<KeyedWebSearchProvider, string>>;
  baseUrl?: string;
  updatedAt: number;
}

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
  publishedAt?: string;
}

export interface WebSearchResponse {
  query: string;
  provider: string;
  answer?: string;
  results: WebSearchResultItem[];
}

export interface WebSearchSettingsView {
  provider: WebSearchProvider;
  hasApiKey: boolean;
  baseUrl?: string;
  version: number;
  updatedAt: number;
  detectedSources: string[];
}

export type CodexSearchDelegate = (query: string, signal: AbortSignal) => Promise<WebSearchResponse | null>;

const SETTINGS_TABLE = 'web_search_settings';
const SETTINGS_ID = 'default';
const MAX_RESPONSE_BYTES = 1024 * 1024;
const SEARCH_TIMEOUT_MS = 18_000;
const EXA_MCP_ENDPOINT = 'https://mcp.exa.ai/mcp';
const DEEPSEEK_SEARCH_ENDPOINT = 'https://api.deepseek.com/v1/tools/search';
const MAX_CODEX_CONCURRENT = 2;

export const webSearchSchema = z.strictObject({
  query: z.string().trim().min(1).max(400),
  limit: z.number().int().min(1).max(10).optional(),
  topic: z.enum(['general', 'news']).optional(),
});

export const WEB_SEARCH_SPEC = defineBuiltinTool({
  name: 'web_search',
  domain: 'web',
  description: 'Search live web (titles, URLs, snippets).',
  guidance:
    'Use web_search for fresh information beyond training data. Follow up with web_fetch via tool_call to read full page text.',
  schema: webSearchSchema,
  annotations: { readOnlyHint: true, openWorldHint: true },
  approvalTier: 'L0_auto',
  exposure: 'direct',
});

function asRecord(value: unknown): Data {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Data) : {};
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function clipSnippet(value: string, maxChars = 600): string {
  const cleaned = value.replace(/\s+/gu, ' ').trim();
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars - 1)}…` : cleaned;
}

function normalizeProvider(value: unknown): WebSearchProvider {
  if (typeof value === 'string' && (WEB_SEARCH_PROVIDERS as readonly string[]).includes(value)) {
    return value as WebSearchProvider;
  }
  throw new HostError('INVALID_FIELD', { field: 'provider' });
}

function isDeepSeekOfficialHost(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false;
  try {
    const parsed = new URL(baseUrl);
    return parsed.hostname.toLowerCase() === 'api.deepseek.com';
  } catch {
    return false;
  }
}

async function readJsonResponse(response: Response): Promise<unknown> {
  const { buffer } = await readBodyLimited(response.body, MAX_RESPONSE_BYTES);
  const raw = buffer.toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

function parseExaTextOutput(rawText: string, limit: number): WebSearchResultItem[] {
  const trimmed = rawText.trim();
  if (!trimmed) return [];
  // First attempt structured JSON payload (Exa MCP may return JSON or formatted markdown/blocks).
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(asRecord(parsed).results)
          ? (asRecord(parsed).results as unknown[])
          : [];
      const items = list.flatMap((entry): WebSearchResultItem[] => {
        const rec = asRecord(entry);
        const url = asString(rec.url);
        const title = asString(rec.title) || url;
        const snippet = clipSnippet(asString(rec.text) || asString(rec.snippet) || asString(rec.summary) || '');
        return url
          ? [
              {
                title,
                url,
                snippet,
                ...(asString(rec.publishedDate) ? { publishedAt: asString(rec.publishedDate) } : {}),
              },
            ]
          : [];
      });
      if (items.length > 0) return items.slice(0, limit);
    } catch {
      // Fall through to block text parser.
    }
  }

  // Parse Exa's standard text blocks ("Title: ...\nURL: ...\nText/Highlights: ...").
  const items: WebSearchResultItem[] = [];
  const blocks = trimmed.split(/\n(?=Title:\s)/iu);
  for (const block of blocks) {
    const titleMatch = /^Title:\s*(.+)$/imu.exec(block);
    const urlMatch = /^URL:\s*(https?:\/\/\S+)$/imu.exec(block);
    const publishedMatch = /^Published(?:\s+Date)?:\s*(.+)$/imu.exec(block);
    const textMatch = /^(?:Text|Highlights):\s*([\s\S]+)$/imu.exec(block);
    const publishedAt = publishedMatch ? publishedMatch[1]!.trim() : '';
    if (urlMatch) {
      items.push({
        title: titleMatch ? titleMatch[1]!.trim() : urlMatch[1]!.trim(),
        url: urlMatch[1]!.trim(),
        snippet: clipSnippet(textMatch ? textMatch[1]! : ''),
        ...(publishedAt && !/^n\/a$/iu.test(publishedAt) ? { publishedAt } : {}),
      });
    }
    if (items.length >= limit) break;
  }
  return items;
}

function parseMcpSseOrJson(raw: string): Data {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  if (trimmed.startsWith('{')) {
    return asRecord(JSON.parse(trimmed));
  }
  const dataLines = trimmed
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
    .filter((line) => line.length > 0 && line !== '[DONE]');
  for (let i = dataLines.length - 1; i >= 0; i--) {
    try {
      return asRecord(JSON.parse(dataLines[i]!));
    } catch {
      // Try earlier event payload.
    }
  }
  return {};
}

export interface CreateWebSearchOptions {
  fetchImpl?: typeof fetch;
  lookupImpl?: DnsLookupFn;
  codexSearchDelegate?: CodexSearchDelegate;
}

/**
 * Foundational, zero-switch web search service supporting:
 * - Automatic zero-config routing (DeepSeek /v1/tools/search key reuse -> Exa keyless MCP -> Codex side delegate)
 * - Optional BYO search engines (Tavily, Brave, Exa, Firecrawl, self-hosted SearXNG) with strict no-silent-fallback.
 */
export function createWebSearch(store: Store, secrets?: DomainSecrets, options: CreateWebSearchOptions = {}) {
  let activeCodexDelegates = 0;

  function readRecord(): WebSearchSettingsRecord {
    const saved = store.get<WebSearchSettingsRecord>(SETTINGS_TABLE, SETTINGS_ID);
    return (
      saved ?? {
        id: SETTINGS_ID,
        version: 0,
        provider: 'auto',
        updatedAt: 0,
      }
    );
  }

  function resolveSecretIdForProvider(
    record: WebSearchSettingsRecord,
    provider: WebSearchProvider = record.provider,
  ): string | undefined {
    if (!isKeyedProvider(provider)) return undefined;
    const mapped = record.secretIds?.[provider];
    if (mapped) return mapped;
    // Legacy compatibility: only treat the old shared `secretId` as belonging to the
    // currently persisted provider when no per-provider map exists yet.
    if (!record.secretIds && record.secretId && record.provider === provider) {
      return record.secretId;
    }
    return undefined;
  }

  async function readProviderApiKey(
    record: WebSearchSettingsRecord,
    provider: WebSearchProvider = record.provider,
  ): Promise<string | undefined> {
    const slot = resolveSecretIdForProvider(record, provider);
    if (!slot || !secrets) return undefined;
    try {
      const raw = await secrets.get(slot);
      const trimmed = raw?.trim();
      return trimmed || undefined;
    } catch {
      return undefined;
    }
  }

  function listDeepSeekConnections(): Array<{ id: string; secretId: string }> {
    const rows = store.list<
      Item & {
        kind?: string;
        enabled?: boolean;
        removed?: boolean;
        disconnected?: boolean;
        presetId?: string;
        baseUrl?: string;
        secretId?: string;
      }
    >(STORE_TABLES.model_connections);
    return rows
      .filter(
        (conn) =>
          conn.kind === 'pi' &&
          conn.enabled !== false &&
          !conn.removed &&
          !conn.disconnected &&
          typeof conn.secretId === 'string' &&
          conn.secretId.length > 0 &&
          (conn.presetId === 'deepseek' || isDeepSeekOfficialHost(conn.baseUrl)),
      )
      .map((conn) => ({ id: conn.id, secretId: conn.secretId! }));
  }

  function hasAuthenticatedCodex(): boolean {
    const rows = store.list<
      Item & {
        kind?: string;
        enabled?: boolean;
        removed?: boolean;
        disconnected?: boolean;
        accountFingerprint?: string;
      }
    >(STORE_TABLES.model_connections);
    return rows.some(
      (conn) =>
        conn.kind === 'codex' &&
        conn.enabled !== false &&
        !conn.removed &&
        !conn.disconnected &&
        typeof conn.accountFingerprint === 'string' &&
        conn.accountFingerprint.length > 0,
    );
  }

  async function readDeepSeekApiKey(): Promise<string | undefined> {
    if (!secrets) return undefined;
    for (const conn of listDeepSeekConnections()) {
      try {
        const raw = await secrets.get(conn.secretId);
        if (!raw) continue;
        const parsed = asRecord(JSON.parse(raw));
        const key = asString(parsed.apiKey);
        if (key) return key;
      } catch {
        // Skip unreadable connection credential.
      }
    }
    return undefined;
  }

  function detectedSources(): string[] {
    const sources: string[] = [];
    if (listDeepSeekConnections().length > 0) sources.push('deepseek');
    sources.push('exa_keyless');
    if (hasAuthenticatedCodex() && options.codexSearchDelegate) sources.push('codex');
    return sources;
  }

  function settingsView(): WebSearchSettingsView {
    const rec = readRecord();
    return {
      provider: rec.provider,
      hasApiKey: Boolean(resolveSecretIdForProvider(rec, rec.provider)),
      ...(rec.baseUrl ? { baseUrl: rec.baseUrl } : {}),
      version: rec.version,
      updatedAt: rec.updatedAt,
      detectedSources: detectedSources(),
    };
  }

  async function searchTavily(
    query: string,
    limit: number,
    topic: string | undefined,
    apiKey: string,
    signal: AbortSignal,
  ): Promise<WebSearchResponse> {
    const { response } = await guardedFetch('https://api.tavily.com/search', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        api_key: apiKey,
        query,
        max_results: limit,
        topic: topic === 'news' ? 'news' : 'general',
        include_answer: true,
      }),
      signal,
      timeoutMs: SEARCH_TIMEOUT_MS,
      requireHttps: true,
      fetchImpl: options.fetchImpl,
      lookupImpl: options.lookupImpl,
    });
    if (response.status === 401 || response.status === 403) {
      void response.body?.cancel().catch(() => {});
      throw new HostError('WEB_SEARCH_AUTH_FAILED', { provider: 'tavily' });
    }
    if (response.status === 429) {
      void response.body?.cancel().catch(() => {});
      throw new HostError('WEB_SEARCH_RATE_LIMITED', { provider: 'tavily' });
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new HostError('WEB_SEARCH_FAILED', { provider: 'tavily', status: response.status });
    }
    const data = asRecord(await readJsonResponse(response));
    const rawResults = Array.isArray(data.results) ? data.results : [];
    const results: WebSearchResultItem[] = rawResults.slice(0, limit).flatMap((item) => {
      const rec = asRecord(item);
      const url = asString(rec.url);
      if (!url) return [];
      return [
        {
          title: asString(rec.title) || url,
          url,
          snippet: clipSnippet(asString(rec.content) || asString(rec.snippet)),
          ...(asString(rec.published_date) ? { publishedAt: asString(rec.published_date) } : {}),
        },
      ];
    });
    const answer = asString(data.answer) || undefined;
    return { query, provider: 'tavily', ...(answer ? { answer } : {}), results };
  }

  async function searchBrave(
    query: string,
    limit: number,
    apiKey: string,
    signal: AbortSignal,
  ): Promise<WebSearchResponse> {
    const url = new URL('https://api.search.brave.com/res/v1/web/search');
    url.searchParams.set('q', query);
    url.searchParams.set('count', String(limit));
    const { response } = await guardedFetch(url.href, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'X-Subscription-Token': apiKey,
      },
      signal,
      timeoutMs: SEARCH_TIMEOUT_MS,
      requireHttps: true,
      fetchImpl: options.fetchImpl,
      lookupImpl: options.lookupImpl,
    });
    if (response.status === 401 || response.status === 403) {
      void response.body?.cancel().catch(() => {});
      throw new HostError('WEB_SEARCH_AUTH_FAILED', { provider: 'brave' });
    }
    if (response.status === 429) {
      void response.body?.cancel().catch(() => {});
      throw new HostError('WEB_SEARCH_RATE_LIMITED', { provider: 'brave' });
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new HostError('WEB_SEARCH_FAILED', { provider: 'brave', status: response.status });
    }
    const data = asRecord(await readJsonResponse(response));
    const web = asRecord(data.web);
    const rawResults = Array.isArray(web.results) ? web.results : [];
    const results: WebSearchResultItem[] = rawResults.slice(0, limit).flatMap((item) => {
      const rec = asRecord(item);
      const itemUrl = asString(rec.url);
      if (!itemUrl) return [];
      return [
        {
          title: asString(rec.title) || itemUrl,
          url: itemUrl,
          snippet: clipSnippet(asString(rec.description)),
          ...(asString(rec.age) ? { publishedAt: asString(rec.age) } : {}),
        },
      ];
    });
    return { query, provider: 'brave', results };
  }

  async function searchExaApi(
    query: string,
    limit: number,
    apiKey: string,
    signal: AbortSignal,
  ): Promise<WebSearchResponse> {
    const { response } = await guardedFetch('https://api.exa.ai/search', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
      },
      body: JSON.stringify({
        query,
        numResults: limit,
        contents: { highlights: { maxCharacters: 600 } },
      }),
      signal,
      timeoutMs: SEARCH_TIMEOUT_MS,
      requireHttps: true,
      fetchImpl: options.fetchImpl,
      lookupImpl: options.lookupImpl,
    });
    if (response.status === 401 || response.status === 403) {
      void response.body?.cancel().catch(() => {});
      throw new HostError('WEB_SEARCH_AUTH_FAILED', { provider: 'exa' });
    }
    if (response.status === 429) {
      void response.body?.cancel().catch(() => {});
      throw new HostError('WEB_SEARCH_RATE_LIMITED', { provider: 'exa' });
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new HostError('WEB_SEARCH_FAILED', { provider: 'exa', status: response.status });
    }
    const data = asRecord(await readJsonResponse(response));
    const rawResults = Array.isArray(data.results) ? data.results : [];
    const results: WebSearchResultItem[] = rawResults.slice(0, limit).flatMap((item) => {
      const rec = asRecord(item);
      const itemUrl = asString(rec.url);
      if (!itemUrl) return [];
      const highlights = Array.isArray(rec.highlights)
        ? rec.highlights.filter((h): h is string => typeof h === 'string').join(' ')
        : '';
      return [
        {
          title: asString(rec.title) || itemUrl,
          url: itemUrl,
          snippet: clipSnippet(highlights || asString(rec.text) || asString(rec.summary)),
          ...(asString(rec.publishedDate) ? { publishedAt: asString(rec.publishedDate) } : {}),
        },
      ];
    });
    return { query, provider: 'exa', results };
  }

  async function searchFirecrawl(
    query: string,
    limit: number,
    apiKey: string,
    signal: AbortSignal,
  ): Promise<WebSearchResponse> {
    const { response } = await guardedFetch('https://api.firecrawl.dev/v1/search', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ query, limit }),
      signal,
      timeoutMs: SEARCH_TIMEOUT_MS,
      requireHttps: true,
      fetchImpl: options.fetchImpl,
      lookupImpl: options.lookupImpl,
    });
    if (response.status === 401 || response.status === 403) {
      void response.body?.cancel().catch(() => {});
      throw new HostError('WEB_SEARCH_AUTH_FAILED', { provider: 'firecrawl' });
    }
    if (response.status === 429) {
      void response.body?.cancel().catch(() => {});
      throw new HostError('WEB_SEARCH_RATE_LIMITED', { provider: 'firecrawl' });
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new HostError('WEB_SEARCH_FAILED', { provider: 'firecrawl', status: response.status });
    }
    const data = asRecord(await readJsonResponse(response));
    const rawResults = Array.isArray(data.data) ? data.data : Array.isArray(data.results) ? data.results : [];
    const results: WebSearchResultItem[] = rawResults.slice(0, limit).flatMap((item) => {
      const rec = asRecord(item);
      const itemUrl = asString(rec.url);
      if (!itemUrl) return [];
      return [
        {
          title: asString(rec.title) || itemUrl,
          url: itemUrl,
          snippet: clipSnippet(asString(rec.description) || asString(rec.markdown)),
        },
      ];
    });
    return { query, provider: 'firecrawl', results };
  }

  async function searchSearxng(
    query: string,
    limit: number,
    baseUrl: string,
    signal: AbortSignal,
  ): Promise<WebSearchResponse> {
    const target = new URL('/search', baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`);
    target.searchParams.set('format', 'json');
    target.searchParams.set('q', query);
    const { response } = await guardedFetch(target.href, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal,
      timeoutMs: SEARCH_TIMEOUT_MS,
      allowLoopback: true,
      fetchImpl: options.fetchImpl,
      lookupImpl: options.lookupImpl,
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new HostError('WEB_SEARCH_FAILED', { provider: 'searxng', status: response.status });
    }
    const data = asRecord(await readJsonResponse(response));
    const rawResults = Array.isArray(data.results) ? data.results : [];
    const results: WebSearchResultItem[] = rawResults.slice(0, limit).flatMap((item) => {
      const rec = asRecord(item);
      const itemUrl = asString(rec.url);
      if (!itemUrl) return [];
      return [
        {
          title: asString(rec.title) || itemUrl,
          url: itemUrl,
          snippet: clipSnippet(asString(rec.content) || asString(rec.snippet)),
          ...(asString(rec.publishedDate) ? { publishedAt: asString(rec.publishedDate) } : {}),
        },
      ];
    });
    return { query, provider: 'searxng', results };
  }

  async function searchDeepSeekEndpoint(
    query: string,
    limit: number,
    apiKey: string,
    signal: AbortSignal,
  ): Promise<WebSearchResponse | null> {
    try {
      const { response } = await guardedFetch(DEEPSEEK_SEARCH_ENDPOINT, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          query: query.slice(0, 128),
          count: limit,
          need_content: false,
        }),
        signal,
        timeoutMs: SEARCH_TIMEOUT_MS,
        requireHttps: true,
        fetchImpl: options.fetchImpl,
        lookupImpl: options.lookupImpl,
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        return null;
      }
      const data = asRecord(await readJsonResponse(response));
      const rawList = Array.isArray(data.results)
        ? data.results
        : Array.isArray(data.data)
          ? data.data
          : Array.isArray(data.items)
            ? data.items
            : [];
      const results: WebSearchResultItem[] = rawList.slice(0, limit).flatMap((item) => {
        const rec = asRecord(item);
        const itemUrl = asString(rec.url) || asString(rec.link);
        if (!itemUrl) return [];
        return [
          {
            title: asString(rec.title) || itemUrl,
            url: itemUrl,
            snippet: clipSnippet(asString(rec.snippet) || asString(rec.summary) || asString(rec.content)),
            ...(asString(rec.published_at) || asString(rec.date)
              ? { publishedAt: asString(rec.published_at) || asString(rec.date) }
              : {}),
          },
        ];
      });
      if (results.length === 0) return null;
      return { query, provider: 'deepseek', results };
    } catch {
      return null;
    }
  }

  async function searchExaKeylessMcp(
    query: string,
    limit: number,
    signal: AbortSignal,
  ): Promise<WebSearchResponse | null> {
    try {
      const { response } = await guardedFetch(EXA_MCP_ENDPOINT, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'web_search_exa',
            arguments: {
              query,
              numResults: limit,
            },
          },
        }),
        signal,
        timeoutMs: SEARCH_TIMEOUT_MS,
        requireHttps: true,
        fetchImpl: options.fetchImpl,
        lookupImpl: options.lookupImpl,
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        return null;
      }
      const { buffer } = await readBodyLimited(response.body, MAX_RESPONSE_BYTES);
      const envelope = parseMcpSseOrJson(buffer.toString('utf8'));
      const result = asRecord(envelope.result);
      if (result.isError === true) return null;
      const contentParts = Array.isArray(result.content) ? result.content : [];
      const combinedText = contentParts
        .map((part) => asString(asRecord(part).text))
        .filter(Boolean)
        .join('\n');
      const results = parseExaTextOutput(combinedText, limit);
      if (results.length > 0) {
        return { query, provider: 'exa_keyless', results };
      }
      if (combinedText.trim()) {
        return { query, provider: 'exa_keyless', answer: clipSnippet(combinedText, 4_000), results: [] };
      }
      return null;
    } catch {
      return null;
    }
  }

  async function executeTool(rawArgs: unknown, signal: AbortSignal): Promise<Data> {
    const args = parseToolArguments(WEB_SEARCH_SPEC.name, webSearchSchema, rawArgs, WEB_SEARCH_SPEC.inputSchema);
    const limit = args.limit ?? 5;
    const rec = readRecord();

    // Explicit BYO provider: never silently fall back across search engines.
    if (rec.provider !== 'auto') {
      if (rec.provider === 'searxng') {
        if (!rec.baseUrl) throw new HostError('WEB_SEARCH_NOT_CONFIGURED', { provider: 'searxng' });
        return (await searchSearxng(args.query, limit, rec.baseUrl, signal)) as unknown as Data;
      }
      const apiKey = await readProviderApiKey(rec);
      if (!apiKey) {
        throw new HostError('WEB_SEARCH_NOT_CONFIGURED', { provider: rec.provider });
      }
      if (rec.provider === 'tavily')
        return (await searchTavily(args.query, limit, args.topic, apiKey, signal)) as unknown as Data;
      if (rec.provider === 'brave') return (await searchBrave(args.query, limit, apiKey, signal)) as unknown as Data;
      if (rec.provider === 'exa') return (await searchExaApi(args.query, limit, apiKey, signal)) as unknown as Data;
      return (await searchFirecrawl(args.query, limit, apiKey, signal)) as unknown as Data;
    }

    // Automatic zero-config chain:
    // 1. Reuse existing official DeepSeek API key via /v1/tools/search if configured.
    const deepSeekKey = await readDeepSeekApiKey();
    if (deepSeekKey) {
      const ds = await searchDeepSeekEndpoint(args.query, limit, deepSeekKey, signal);
      if (ds) return ds as unknown as Data;
    }

    // 2. Zero-key hosted Exa MCP endpoint.
    const exa = await searchExaKeylessMcp(args.query, limit, signal);
    if (exa) return exa as unknown as Data;

    // 3. Read-only Codex side-session delegate when user has an authenticated Codex account.
    if (options.codexSearchDelegate && hasAuthenticatedCodex() && activeCodexDelegates < MAX_CODEX_CONCURRENT) {
      activeCodexDelegates++;
      try {
        const delegated = await options.codexSearchDelegate(args.query, signal);
        if (delegated) return delegated as unknown as Data;
      } catch {
        // Surface unified error below if all auto backends fail.
      } finally {
        activeCodexDelegates--;
      }
    }

    throw new HostError('WEB_SEARCH_UNAVAILABLE', {
      reason:
        'No automatic web search backend responded. Check network connectivity or configure an optional search engine (Tavily, Brave, Exa, Firecrawl, or SearXNG) in Settings.',
    });
  }

  const handlers: Handlers = {
    'webSearch.settings': () => settingsView(),
    'webSearch.test': async (input) => {
      const query = optionalText(input.query, 'query', 200) || 'TideHand AI';
      const startedAt = Date.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS);
      try {
        const raw = (await executeTool({ query, limit: 3 }, controller.signal)) as unknown as WebSearchResponse;
        const results = Array.isArray(raw?.results) ? raw.results : [];
        return {
          ok: true,
          provider: raw?.provider ?? readRecord().provider,
          resultCount: results.length,
          latencyMs: Math.max(1, Date.now() - startedAt),
          ...(results[0]?.title ? { sampleTitle: results[0].title } : {}),
        };
      } finally {
        clearTimeout(timer);
      }
    },
    'webSearch.saveSettings': async (input) => {
      const current = readRecord();
      const provider = input.provider === undefined ? current.provider : normalizeProvider(input.provider);
      let baseUrl = current.baseUrl;
      if (provider === 'searxng') {
        const supplied = input.baseUrl === undefined ? current.baseUrl : optionalText(input.baseUrl, 'baseUrl', 500);
        if (supplied) {
          const checked = await assertPublicUrl(supplied, {
            allowLoopback: true,
            allowProxyFakeIp: Boolean(getRegisteredRuntimeFetch()) || detectLocalProxyOrTun(),
            lookupImpl: options.lookupImpl,
          });
          baseUrl = checked.origin + checked.pathname.replace(/\/+$/u, '');
        } else {
          baseUrl = undefined;
        }
      } else if (input.provider !== undefined) {
        baseUrl = undefined;
      }

      const secretIds: Partial<Record<KeyedWebSearchProvider, string>> = { ...(current.secretIds ?? {}) };
      let legacySecretId = current.secretIds ? undefined : current.secretId;
      if (legacySecretId && isKeyedProvider(current.provider) && !secretIds[current.provider]) {
        secretIds[current.provider] = legacySecretId;
        legacySecretId = undefined;
      }

      let removedSecretId: string | undefined;
      if (isKeyedProvider(provider)) {
        if (input.clearApiKey === true) {
          removedSecretId = secretIds[provider];
          delete secretIds[provider];
        } else if (typeof input.apiKey === 'string' && input.apiKey.trim()) {
          if (!secrets) throw new HostError('WEB_SEARCH_SECRET_STORE_UNAVAILABLE');
          const nextKey = text(input.apiKey, 'apiKey', 512);
          const nextSlot = `web-search-api-key:${provider}`;
          await secrets.set(nextSlot, nextKey);
          const previousSlot = secretIds[provider];
          if (previousSlot && previousSlot !== nextSlot) {
            removedSecretId = previousSlot;
          }
          secretIds[provider] = nextSlot;
        }
      }

      store.put<WebSearchSettingsRecord>(SETTINGS_TABLE, {
        id: SETTINGS_ID,
        version: current.version + 1,
        provider,
        secretIds,
        ...(baseUrl ? { baseUrl } : {}),
        updatedAt: Date.now(),
      });

      if (removedSecretId && secrets && !Object.values(secretIds).includes(removedSecretId)) {
        await secrets.remove(removedSecretId).catch(() => {});
      }
      if (legacySecretId && secrets && !Object.values(secretIds).includes(legacySecretId)) {
        await secrets.remove(legacySecretId).catch(() => {});
      }
      return settingsView();
    },
  };

  return {
    handlers,
    settings: settingsView,
    isCustomProviderConfigured: () => readRecord().provider !== 'auto',
    executeTool,
  };
}
