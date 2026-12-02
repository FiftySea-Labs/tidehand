import { MAX_OLLAMA_CAPABILITY_PROBE_MODELS, probeOllamaCapabilities } from './ollama-capabilities';
import type { Connection } from './types';

export interface LocalModelServerProbe {
  id: 'ollama' | 'lmstudio';
  name: string;
  baseUrl: string;
  protocol: 'openai-chat';
  reachable: boolean;
  models: Array<{
    modelId: string;
    name: string;
    thinking?: boolean;
    vision?: boolean;
    tools?: boolean;
    contextWindow?: number;
  }>;
  alreadyConnected: boolean;
  connectionId?: string;
}

export interface DiscoverLocalServersOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  existingConnections?: readonly Connection[];
  ollamaHost?: string;
  lmStudioHost?: string;
}

function normalizeUrlBase(url: string | undefined): string {
  return (url ?? '').trim().replace(/\/+$/, '').toLowerCase();
}

async function fetchJsonWithTimeout(fetchImpl: typeof fetch, url: string, timeoutMs: number): Promise<unknown | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Probes loopback local model runtimes (Ollama on :11434 and LM Studio on :1234)
 * with a short bounded timeout so users can attach local models in one click.
 */
export async function discoverLocalModelServers(
  options: DiscoverLocalServersOptions = {},
): Promise<LocalModelServerProbe[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 1500;
  const existing = (options.existingConnections ?? []).filter((c) => !c.removed);
  const ollamaRoot = (options.ollamaHost ?? 'http://127.0.0.1:11434').replace(/\/+$/, '');
  const lmStudioRoot = (options.lmStudioHost ?? 'http://127.0.0.1:1234').replace(/\/+$/, '');

  const ollamaBaseUrl = `${ollamaRoot}/v1`;
  const lmStudioBaseUrl = `${lmStudioRoot}/v1`;

  const matchExisting = (baseUrl: string) => {
    const norm = normalizeUrlBase(baseUrl);
    return existing.find((c) => {
      const cNorm = normalizeUrlBase(c.baseUrl);
      return cNorm === norm || cNorm === norm.replace(/\/v1$/, '');
    });
  };

  const [ollamaRaw, lmRaw] = await Promise.all([
    fetchJsonWithTimeout(fetchImpl, `${ollamaRoot}/api/tags`, timeoutMs),
    fetchJsonWithTimeout(fetchImpl, `${lmStudioRoot}/v1/models`, timeoutMs),
  ]);

  const ollamaModels: LocalModelServerProbe['models'] = [];
  if (ollamaRaw && typeof ollamaRaw === 'object' && Array.isArray((ollamaRaw as { models?: unknown[] }).models)) {
    for (const entry of (ollamaRaw as { models: Array<{ name?: unknown; model?: unknown }> }).models) {
      const id =
        typeof entry?.name === 'string' && entry.name.trim()
          ? entry.name.trim()
          : typeof entry?.model === 'string' && entry.model.trim()
            ? entry.model.trim()
            : '';
      if (id) ollamaModels.push({ modelId: id, name: id });
    }
  }

  if (ollamaModels.length > 0) {
    const capsMap = await probeOllamaCapabilities(
      ollamaRoot,
      ollamaModels.slice(0, MAX_OLLAMA_CAPABILITY_PROBE_MODELS).map((m) => m.modelId),
      { fetchImpl, timeoutMs: Math.min(timeoutMs, 2_500) },
    );
    for (const model of ollamaModels) {
      const caps = capsMap.get(model.modelId);
      if (caps) {
        if (caps.thinking) model.thinking = true;
        if (caps.vision) model.vision = true;
        if (caps.tools) model.tools = true;
        if (caps.contextWindow) model.contextWindow = caps.contextWindow;
      }
    }
  }

  const lmModels: Array<{ modelId: string; name: string }> = [];
  if (lmRaw && typeof lmRaw === 'object' && Array.isArray((lmRaw as { data?: unknown[] }).data)) {
    for (const entry of (lmRaw as { data: Array<{ id?: unknown }> }).data) {
      const id = typeof entry?.id === 'string' && entry.id.trim() ? entry.id.trim() : '';
      if (id) lmModels.push({ modelId: id, name: id });
    }
  }

  const ollamaConn = matchExisting(ollamaBaseUrl);
  const lmConn = matchExisting(lmStudioBaseUrl);

  return [
    {
      id: 'ollama',
      name: 'Ollama (Local)',
      baseUrl: ollamaBaseUrl,
      protocol: 'openai-chat',
      reachable: ollamaRaw !== null,
      models: ollamaModels.slice(0, MAX_OLLAMA_CAPABILITY_PROBE_MODELS),
      alreadyConnected: Boolean(ollamaConn),
      ...(ollamaConn ? { connectionId: ollamaConn.id } : {}),
    },
    {
      id: 'lmstudio',
      name: 'LM Studio (Local)',
      baseUrl: lmStudioBaseUrl,
      protocol: 'openai-chat',
      reachable: lmRaw !== null,
      models: lmModels.slice(0, 60),
      alreadyConnected: Boolean(lmConn),
      ...(lmConn ? { connectionId: lmConn.id } : {}),
    },
  ];
}
