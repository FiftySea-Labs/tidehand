import type {
  EmbeddingDiscoveredModel,
  EmbeddingDiscoveredProvider,
  EmbeddingProtocol,
} from '../../../shared/embeddings';
import { HostError, type Store } from '../../../shared/host';
import { providerPreset } from '../../../shared/provider-presets';
import { STORE_TABLES } from '../../../shared/store-tables';
import { redactInlineSecrets } from '../../policy/redact';
import {
  isLoopbackUrl,
  isMagpiePreset,
  MAGPIE_APP_KEY,
  MAGPIE_USER_AGENT,
  probeMagpieHello,
  resolveMagpieLocalPort,
} from '../magpie';
import { readLimited } from '../network';
import { getModelNetworkFetch } from '../proxy-env';
import type { Connection } from '../types';
import {
  EMBEDDING_INDEX_TIMEOUT_MS,
  EmbeddingRequestError,
  MAX_EMBEDDING_BATCH_RESPONSE_BYTES,
  MAX_EMBEDDING_DIMS,
  MAX_EMBEDDING_DISCOVERY_RESPONSE_BYTES,
  MAX_EMBEDDING_ERROR_BYTES,
  normalizeEmbeddingBaseUrl,
  validateEmbeddingModelId,
  type EmbeddingBatchResult,
  type ResolvedEmbeddingTarget,
} from './types';

const PEM_BLOCK_RE = /-----BEGIN [A-Z0-9 ]{2,48}-----[\s\S]{0,20000}?-----END [A-Z0-9 ]{2,48}-----/g;
const TRUNCATED_PEM_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*/g;
const AWS_ACCESS_KEY_RE = /\bAKIA[0-9A-Z]{16}\b/g;

function scrubErrorDetail(raw: string, apiKey?: string): string {
  let out = raw
    .replace(PEM_BLOCK_RE, '[redacted]')
    .replace(TRUNCATED_PEM_RE, '[redacted]')
    .replace(AWS_ACCESS_KEY_RE, '[redacted]');
  out = redactInlineSecrets(out, '[redacted]');
  if (apiKey && apiKey.length >= 6) {
    out = out.split(apiKey).join('[redacted]');
  }
  return out.slice(0, 240).trim();
}

const EMBEDDING_MODEL_NAME_RE =
  /(?:embed|bge|e5-|gte-|nomic|mxbai|snowflake-arctic|jina-embeddings|voyage|text-embedding|gemini-embedding|qwen.*embed)/i;

const KNOWN_CLOUD_EMBEDDING_SUGGESTIONS: Readonly<Record<string, EmbeddingDiscoveredModel[]>> = {
  openai: [
    { modelId: 'text-embedding-3-small', name: 'text-embedding-3-small' },
    { modelId: 'text-embedding-3-large', name: 'text-embedding-3-large' },
  ],
  'openai-api': [
    { modelId: 'text-embedding-3-small', name: 'text-embedding-3-small' },
    { modelId: 'text-embedding-3-large', name: 'text-embedding-3-large' },
  ],
  google: [
    { modelId: 'gemini-embedding-001', name: 'gemini-embedding-001' },
    { modelId: 'text-embedding-004', name: 'text-embedding-004' },
  ],
  'google-gemini': [
    { modelId: 'gemini-embedding-001', name: 'gemini-embedding-001' },
    { modelId: 'text-embedding-004', name: 'text-embedding-004' },
  ],
  siliconflow: [
    { modelId: 'BAAI/bge-m3', name: 'BAAI/bge-m3' },
    { modelId: 'Qwen/Qwen3-Embedding-8B', name: 'Qwen/Qwen3-Embedding-8B' },
  ],
  dashscope: [
    { modelId: 'text-embedding-v3', name: 'text-embedding-v3' },
    { modelId: 'text-embedding-v4', name: 'text-embedding-v4' },
  ],
  openrouter: [{ modelId: 'openai/text-embedding-3-small', name: 'openai/text-embedding-3-small' }],
};

function parseRetryAfterMs(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined;
  const seconds = Number(headerValue.trim());
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(60_000, Math.round(seconds * 1000));
  }
  const dateMs = Date.parse(headerValue);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    if (delta > 0) return Math.min(60_000, delta);
  }
  return undefined;
}

function buildOpenAiEmbeddingsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/u, '');
  if (trimmed.endsWith('/embeddings')) return trimmed;
  if (/\/v\d+(?:alpha|beta)?$/iu.test(trimmed)) return `${trimmed}/embeddings`;
  return `${trimmed}/v1/embeddings`;
}

function buildGeminiBatchEmbedUrl(baseUrl: string, modelId: string): { url: string; modelPath: string } {
  const trimmed = baseUrl.trim().replace(/\/+$/u, '');
  const cleanModel = modelId.trim().replace(/^models\//u, '');
  const modelPath = `models/${cleanModel}`;
  const root = trimmed.replace(/\/v1beta$/iu, '').replace(/\/v1$/iu, '');
  return {
    url: `${root}/v1beta/${modelPath}:batchEmbedContents`,
    modelPath,
  };
}

function combineSignals(
  timeoutMs: number,
  externalSignal?: AbortSignal,
): {
  signal: AbortSignal;
  cleanup: () => void;
  didTimeout: () => boolean;
} {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(
    () => {
      timedOut = true;
      controller.abort(new Error('embedding_timeout'));
    },
    Math.max(1, timeoutMs),
  );
  timer.unref?.();

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason ?? new Error('embedding_aborted'));
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      onExternalAbort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    },
  };
}

function toFloat32Vector(raw: unknown): Float32Array {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new EmbeddingRequestError('EMBEDDING_INVALID_RESPONSE', 'Embedding vector payload is empty or malformed.', {
      retryable: false,
    });
  }
  if (raw.length > MAX_EMBEDDING_DIMS) {
    throw new EmbeddingRequestError(
      'EMBEDDING_INVALID_RESPONSE',
      `Embedding vector dimensions (${raw.length}) exceed maximum limit (${MAX_EMBEDDING_DIMS}).`,
      { retryable: false },
    );
  }
  const vec = new Float32Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    const val = Number(raw[i]);
    if (!Number.isFinite(val)) {
      throw new EmbeddingRequestError('EMBEDDING_INVALID_RESPONSE', 'Embedding vector contains non-finite values.', {
        retryable: false,
      });
    }
    vec[i] = val;
  }
  return vec;
}

/**
 * Invokes an OpenAI-compatible `POST /v1/embeddings` or Google Gemini native
 * `batchEmbedContents` endpoint using TideHand's proxy-aware model fetch.
 */
export async function requestEmbeddingsBatch(
  target: ResolvedEmbeddingTarget,
  texts: readonly string[],
  options: {
    timeoutMs?: number;
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<EmbeddingBatchResult> {
  if (texts.length === 0) {
    return { vectors: [], dims: target.dims ?? 0, latencyMs: 0 };
  }
  let safeEndpoint: string;
  let safeModelId: string;
  try {
    safeEndpoint = normalizeEmbeddingBaseUrl(target.endpoint);
  } catch (err) {
    const reason =
      err instanceof HostError && typeof err.details?.reason === 'string'
        ? err.details.reason
        : err instanceof Error
          ? err.message
          : 'Invalid embedding endpoint.';
    throw new EmbeddingRequestError('EMBEDDING_INVALID_ENDPOINT', reason, { retryable: false });
  }
  try {
    safeModelId = validateEmbeddingModelId(target.modelId, target.protocol);
  } catch (err) {
    const reason =
      err instanceof HostError && typeof err.details?.reason === 'string'
        ? err.details.reason
        : err instanceof Error
          ? err.message
          : 'Invalid embedding model ID.';
    throw new EmbeddingRequestError('EMBEDDING_INVALID_MODEL_ID', reason, { retryable: false });
  }

  const fetchImpl = options.fetchImpl ?? getModelNetworkFetch();
  const timeoutMs = options.timeoutMs ?? EMBEDDING_INDEX_TIMEOUT_MS;
  const startedAt = Date.now();
  const { signal, cleanup, didTimeout } = combineSignals(timeoutMs, options.signal);

  try {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json',
      ...(target.headers ?? {}),
    };
    if (target.isMagpie) {
      headers['user-agent'] = MAGPIE_USER_AGENT;
      headers['x-magpie-app'] = MAGPIE_APP_KEY;
    }

    let url: string;
    let body: string;

    if (target.protocol === 'gemini-embeddings') {
      const built = buildGeminiBatchEmbedUrl(safeEndpoint, safeModelId);
      url = built.url;
      if (target.apiKey) {
        headers['x-goog-api-key'] = target.apiKey;
      }
      body = JSON.stringify({
        requests: texts.map((text) => ({
          model: built.modelPath,
          content: { parts: [{ text }] },
        })),
      });
    } else {
      url = buildOpenAiEmbeddingsUrl(safeEndpoint);
      if (target.apiKey && !headers.authorization) {
        headers.authorization = `Bearer ${target.apiKey}`;
      }
      body = JSON.stringify({
        model: safeModelId,
        input: texts,
        encoding_format: 'float',
      });
    }

    const res = await fetchImpl(url, {
      method: 'POST',
      headers,
      body,
      redirect: 'error',
      signal,
    });

    if (!res.ok) {
      const retryable = res.status === 429 || res.status >= 500;
      const retryAfterMs = parseRetryAfterMs(res.headers?.get?.('retry-after') ?? null);
      let detail = `HTTP ${res.status}`;
      try {
        const rawErr = await readLimited(res.body, MAX_EMBEDDING_ERROR_BYTES);
        const errText = scrubErrorDetail(rawErr, target.apiKey);
        if (errText) detail = `HTTP ${res.status}: ${errText}`;
      } catch {
        // Ignore error body read or size-limit failure.
      }
      throw new EmbeddingRequestError('EMBEDDING_HTTP_ERROR', detail, {
        status: res.status,
        retryable,
        retryAfterMs,
      });
    }

    let rawPayload: string;
    try {
      rawPayload = await readLimited(res.body, MAX_EMBEDDING_BATCH_RESPONSE_BYTES);
    } catch (err) {
      if (err instanceof HostError && err.code === 'MODEL_FRAME_TOO_LARGE') {
        throw new EmbeddingRequestError(
          'EMBEDDING_RESPONSE_TOO_LARGE',
          'Embedding batch response exceeded maximum allowed size (16 MiB).',
          { retryable: false },
        );
      }
      throw err;
    }

    let json: Record<string, unknown>;
    try {
      json = JSON.parse(rawPayload) as Record<string, unknown>;
    } catch {
      throw new EmbeddingRequestError('EMBEDDING_INVALID_RESPONSE', 'Embedding endpoint returned malformed JSON.', {
        retryable: false,
      });
    }
    let vectors: Float32Array[];

    if (target.protocol === 'gemini-embeddings') {
      const embeddings = json?.embeddings;
      if (!Array.isArray(embeddings) || embeddings.length !== texts.length) {
        throw new EmbeddingRequestError(
          'EMBEDDING_INVALID_RESPONSE',
          'Gemini batchEmbedContents returned unexpected embedding count.',
          { retryable: false },
        );
      }
      vectors = embeddings.map((entry) => toFloat32Vector((entry as { values?: unknown } | undefined)?.values));
    } else {
      const data = json?.data;
      if (!Array.isArray(data) || data.length !== texts.length) {
        throw new EmbeddingRequestError(
          'EMBEDDING_INVALID_RESPONSE',
          'OpenAI embeddings endpoint returned unexpected vector count.',
          { retryable: false },
        );
      }
      const indexed = data.map((entry, pos) => {
        const rec = entry as { index?: unknown; embedding?: unknown };
        const idx = typeof rec?.index === 'number' && Number.isInteger(rec.index) ? rec.index : pos;
        return { idx, vec: toFloat32Vector(rec?.embedding) };
      });
      indexed.sort((a, b) => a.idx - b.idx);
      vectors = indexed.map((item) => item.vec);
    }

    const dims = vectors[0]?.length ?? 0;
    for (const vec of vectors) {
      if (vec.length !== dims || dims === 0) {
        throw new EmbeddingRequestError(
          'EMBEDDING_DIM_MISMATCH',
          'Inconsistent embedding vector dimensions in batch.',
          {
            retryable: false,
          },
        );
      }
    }

    return {
      vectors,
      dims,
      latencyMs: Math.max(0, Date.now() - startedAt),
    };
  } catch (err) {
    if (err instanceof EmbeddingRequestError) throw err;
    if (didTimeout()) {
      throw new EmbeddingRequestError('EMBEDDING_TIMEOUT', `Embedding request timed out after ${timeoutMs}ms`, {
        retryable: true,
      });
    }
    if (options.signal?.aborted) {
      throw new EmbeddingRequestError('EMBEDDING_ABORTED', 'Embedding request aborted', { retryable: false });
    }
    throw new EmbeddingRequestError('EMBEDDING_NETWORK_ERROR', err instanceof Error ? err.message : String(err), {
      retryable: true,
    });
  } finally {
    cleanup();
  }
}

async function fetchJsonSafe(
  fetchImpl: typeof fetch,
  url: string,
  timeoutMs: number,
  extraHeaders?: Record<string, string>,
): Promise<unknown | null> {
  const { signal, cleanup } = combineSignals(timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json', ...(extraHeaders ?? {}) },
      redirect: 'error',
      signal,
    });
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      return null;
    }
    const raw = await readLimited(res.body, MAX_EMBEDDING_DISCOVERY_RESPONSE_BYTES);
    return JSON.parse(raw);
  } catch {
    return null;
  } finally {
    cleanup();
  }
}

function sortEmbeddingModelsFirst(models: EmbeddingDiscoveredModel[]): EmbeddingDiscoveredModel[] {
  return [...models].sort((a, b) => {
    const aEmb = EMBEDDING_MODEL_NAME_RE.test(a.modelId) ? 0 : 1;
    const bEmb = EMBEDDING_MODEL_NAME_RE.test(b.modelId) ? 0 : 1;
    return aEmb - bEmb || a.modelId.localeCompare(b.modelId);
  });
}

function extractOpenAiModelList(raw: unknown): EmbeddingDiscoveredModel[] {
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as { data?: unknown[] }).data)) return [];
  const list: EmbeddingDiscoveredModel[] = [];
  for (const item of (raw as { data: Array<{ id?: unknown; name?: unknown }> }).data) {
    const id = typeof item?.id === 'string' && item.id.trim() ? item.id.trim() : '';
    if (!id) continue;
    const name = typeof item?.name === 'string' && item.name.trim() ? item.name.trim() : id;
    list.push({ modelId: id, name });
  }
  return sortEmbeddingModelsFirst(list);
}

/**
 * Infers the embedding wire protocol (`gemini-embeddings` vs `openai-embeddings`)
 * for an existing TideHand `Connection`.
 */
export function inferEmbeddingProtocolForConnection(connection: Connection): EmbeddingProtocol {
  const preset = connection.presetId ? providerPreset(connection.presetId) : undefined;
  const proto = connection.protocol ?? preset?.protocol;
  const baseUrl = (connection.baseUrl ?? preset?.baseUrl ?? '').toLowerCase();
  if (
    proto === 'google-generative-ai' ||
    connection.presetId === 'google' ||
    connection.presetId === 'google-gemini' ||
    baseUrl.includes('generativelanguage.googleapis.com')
  ) {
    return 'gemini-embeddings';
  }
  return 'openai-embeddings';
}

/**
 * Resolves the effective HTTP base URL for an existing TideHand `Connection`,
 * falling back to its provider preset's canonical base URL when omitted.
 */
export function resolveConnectionEmbeddingEndpoint(connection: Connection): string | undefined {
  const preset = connection.presetId ? providerPreset(connection.presetId) : undefined;
  const raw = (connection.baseUrl ?? preset?.baseUrl ?? '').trim();
  return raw || undefined;
}

/**
 * Discovers local loopback embedding providers (Magpie `?kind=embedding`, Ollama,
 * LM Studio, llama.cpp, vLLM) plus existing configured Connections that support embeddings.
 */
export async function discoverEmbeddingProviders(
  store: Store,
  options: {
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    magpiePort?: number;
    ollamaHost?: string;
    lmStudioHost?: string;
    llamaCppHost?: string;
    vllmHost?: string;
  } = {},
): Promise<EmbeddingDiscoveredProvider[]> {
  const fetchImpl = options.fetchImpl ?? getModelNetworkFetch();
  const timeoutMs = options.timeoutMs ?? 1_500;

  const magpiePort = options.magpiePort ?? (await resolveMagpieLocalPort());
  const magpieRoot = `http://127.0.0.1:${magpiePort}`;
  const ollamaRoot = (options.ollamaHost ?? 'http://127.0.0.1:11434').replace(/\/+$/u, '');
  const lmRoot = (options.lmStudioHost ?? 'http://127.0.0.1:1234').replace(/\/+$/u, '');
  const llamaCppRoot = (options.llamaCppHost ?? 'http://127.0.0.1:8080').replace(/\/+$/u, '');
  const vllmRoot = (options.vllmHost ?? 'http://127.0.0.1:8000').replace(/\/+$/u, '');

  const [magpieHello, ollamaRaw, lmRaw, llamaCppRaw, vllmRaw] = await Promise.all([
    probeMagpieHello(magpieRoot, { fetchImpl, timeoutMs }),
    fetchJsonSafe(fetchImpl, `${ollamaRoot}/api/tags`, timeoutMs),
    fetchJsonSafe(fetchImpl, `${lmRoot}/v1/models`, timeoutMs),
    fetchJsonSafe(fetchImpl, `${llamaCppRoot}/v1/models`, timeoutMs),
    fetchJsonSafe(fetchImpl, `${vllmRoot}/v1/models`, timeoutMs),
  ]);

  let magpieModels: EmbeddingDiscoveredModel[] = [];
  if (magpieHello) {
    const rawMagpieEmb = await fetchJsonSafe(fetchImpl, `${magpieRoot}/v1/models?kind=embedding`, timeoutMs, {
      'user-agent': MAGPIE_USER_AGENT,
      'x-magpie-app': MAGPIE_APP_KEY,
    });
    magpieModels = extractOpenAiModelList(rawMagpieEmb);
  }

  const ollamaModels: EmbeddingDiscoveredModel[] = [];
  if (ollamaRaw && typeof ollamaRaw === 'object' && Array.isArray((ollamaRaw as { models?: unknown[] }).models)) {
    for (const item of (ollamaRaw as { models: Array<{ name?: unknown; model?: unknown }> }).models) {
      const id =
        typeof item?.name === 'string' && item.name.trim()
          ? item.name.trim()
          : typeof item?.model === 'string' && item.model.trim()
            ? item.model.trim()
            : '';
      if (id) ollamaModels.push({ modelId: id, name: id });
    }
  }

  const localProviders: EmbeddingDiscoveredProvider[] = [
    {
      id: 'local:magpie',
      kind: 'local',
      name: 'Magpie (Local)',
      baseUrl: `${magpieRoot}/v1`,
      protocol: 'openai-embeddings',
      reachable: Boolean(magpieHello),
      isLoopback: true,
      models: magpieModels,
    },
    {
      id: 'local:ollama',
      kind: 'local',
      name: 'Ollama (Local)',
      baseUrl: `${ollamaRoot}/v1`,
      protocol: 'openai-embeddings',
      reachable: ollamaRaw !== null,
      isLoopback: true,
      models: sortEmbeddingModelsFirst(ollamaModels),
    },
    {
      id: 'local:lmstudio',
      kind: 'local',
      name: 'LM Studio (Local)',
      baseUrl: `${lmRoot}/v1`,
      protocol: 'openai-embeddings',
      reachable: lmRaw !== null,
      isLoopback: true,
      models: extractOpenAiModelList(lmRaw),
    },
    {
      id: 'local:llamacpp',
      kind: 'local',
      name: 'llama.cpp (Local)',
      baseUrl: `${llamaCppRoot}/v1`,
      protocol: 'openai-embeddings',
      reachable: llamaCppRaw !== null,
      isLoopback: true,
      models: extractOpenAiModelList(llamaCppRaw),
    },
    {
      id: 'local:vllm',
      kind: 'local',
      name: 'vLLM (Local)',
      baseUrl: `${vllmRoot}/v1`,
      protocol: 'openai-embeddings',
      reachable: vllmRaw !== null,
      isLoopback: true,
      models: extractOpenAiModelList(vllmRaw),
    },
  ];

  const connections = store
    .list<Connection>(STORE_TABLES.model_connections)
    .filter(
      (conn) => !conn.removed && !conn.pendingLogin && conn.enabled && !conn.disconnected && conn.authMode !== 'oauth',
    );

  const connectionProviders: EmbeddingDiscoveredProvider[] = [];
  for (const conn of connections) {
    const endpoint = resolveConnectionEmbeddingEndpoint(conn);
    if (!endpoint) continue;
    const protocol = inferEmbeddingProtocolForConnection(conn);
    // Anthropic-only connections do not expose /v1/embeddings.
    if (
      protocol === 'openai-embeddings' &&
      (conn.protocol === 'anthropic-messages' || conn.presetId === 'anthropic' || conn.presetId === 'anthropic-api') &&
      !isMagpiePreset(conn.presetId)
    ) {
      continue;
    }
    const presetSuggestions = conn.presetId ? (KNOWN_CLOUD_EMBEDDING_SUGGESTIONS[conn.presetId] ?? []) : [];
    connectionProviders.push({
      id: `connection:${conn.id}`,
      kind: 'connection',
      name: conn.name,
      baseUrl: endpoint,
      protocol,
      reachable: true,
      isLoopback: isLoopbackUrl(endpoint),
      connectionId: conn.id,
      models: presetSuggestions,
    });
  }

  return [...localProviders, ...connectionProviders];
}
