import type { ModelPrice } from '../../shared/model-routing';
import { discoverLocalMagpie, isLoopbackUrl, MAGPIE_PRESET_ID } from './magpie';
import { MAX_OLLAMA_CAPABILITY_PROBE_MODELS, probeOllamaCapabilities } from './ollama-capabilities';
import type { Connection } from './types';

export interface LocalModelServerProbe {
  id: 'magpie' | 'ollama' | 'lmstudio' | 'vllm' | 'llamacpp';
  name: string;
  baseUrl: string;
  protocol: 'openai-chat';
  reachable: boolean;
  version?: string;
  models: Array<{
    modelId: string;
    name: string;
    thinking?: boolean;
    vision?: boolean;
    tools?: boolean;
    efforts?: string[];
    images?: boolean;
    contextWindow?: number;
    maxOutput?: number;
    price?: ModelPrice;
    supplierLabel?: string;
    opaqueRoute?: boolean;
  }>;
  alreadyConnected: boolean;
  connectionId?: string;
}

export interface DiscoverLocalServersOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  existingConnections?: readonly Connection[];
  magpiePort?: number;
  homeDir?: string;
  env?: Readonly<Record<string, string | undefined>>;
  ollamaHost?: string;
  lmStudioHost?: string;
  vllmHost?: string;
  llamaCppHost?: string;
  includeExtended?: boolean;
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
  const vllmRoot = (options.vllmHost ?? 'http://127.0.0.1:8000').replace(/\/+$/, '');
  const llamaCppRoot = (options.llamaCppHost ?? 'http://127.0.0.1:8080').replace(/\/+$/, '');

  const ollamaBaseUrl = `${ollamaRoot}/v1`;
  const lmStudioBaseUrl = `${lmStudioRoot}/v1`;
  const vllmBaseUrl = `${vllmRoot}/v1`;
  const llamaCppBaseUrl = `${llamaCppRoot}/v1`;

  const matchExisting = (baseUrl: string, presetId?: string) => {
    const norm = normalizeUrlBase(baseUrl);
    return existing.find((c) => {
      if (c.disconnected) return false;
      if (presetId === MAGPIE_PRESET_ID && c.presetId === MAGPIE_PRESET_ID && isLoopbackUrl(c.baseUrl)) {
        return true;
      }
      const cNorm = normalizeUrlBase(c.baseUrl);
      return cNorm === norm || cNorm === norm.replace(/\/v1$/, '');
    });
  };

  const [magpieInfo, ollamaRaw, lmRaw, vllmRaw, llamaCppRaw] = await Promise.all([
    discoverLocalMagpie({
      fetchImpl,
      timeoutMs,
      portOverride: options.magpiePort,
      homeDir: options.homeDir,
      env: options.env,
    }),
    fetchJsonWithTimeout(fetchImpl, `${ollamaRoot}/api/tags`, timeoutMs),
    fetchJsonWithTimeout(fetchImpl, `${lmStudioRoot}/v1/models`, timeoutMs),
    options.includeExtended
      ? fetchJsonWithTimeout(fetchImpl, `${vllmRoot}/v1/models`, timeoutMs)
      : Promise.resolve(null),
    options.includeExtended
      ? fetchJsonWithTimeout(fetchImpl, `${llamaCppRoot}/v1/models`, timeoutMs)
      : Promise.resolve(null),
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

  const extractOpenAiModels = (raw: unknown): Array<{ modelId: string; name: string }> => {
    const list: Array<{ modelId: string; name: string }> = [];
    if (raw && typeof raw === 'object' && Array.isArray((raw as { data?: unknown[] }).data)) {
      for (const entry of (raw as { data: Array<{ id?: unknown }> }).data) {
        const id = typeof entry?.id === 'string' && entry.id.trim() ? entry.id.trim() : '';
        if (id) list.push({ modelId: id, name: id });
      }
    }
    return list;
  };

  const lmModels = extractOpenAiModels(lmRaw);
  const vllmModels = extractOpenAiModels(vllmRaw);
  const llamaCppModels = extractOpenAiModels(llamaCppRaw);

  const magpieConn = matchExisting(magpieInfo.baseUrl, MAGPIE_PRESET_ID);
  const ollamaConn = matchExisting(ollamaBaseUrl);
  const lmConn = matchExisting(lmStudioBaseUrl);
  const vllmConn = matchExisting(vllmBaseUrl);
  const llamaCppConn = matchExisting(llamaCppBaseUrl);

  const baseResults: LocalModelServerProbe[] = [
    {
      id: 'magpie',
      name: 'Magpie',
      baseUrl: magpieInfo.baseUrl,
      protocol: 'openai-chat',
      reachable: magpieInfo.reachable,
      ...(magpieInfo.version ? { version: magpieInfo.version } : {}),
      models: magpieInfo.models.slice(0, 100).map((m) => ({
        modelId: m.modelId,
        name: m.name,
        ...(m.efforts?.length ? { thinking: true, efforts: m.efforts } : {}),
        ...(m.images !== undefined ? { vision: m.images, images: m.images } : {}),
        ...(m.tools !== undefined ? { tools: m.tools } : {}),
        ...(m.contextWindow !== undefined ? { contextWindow: m.contextWindow } : {}),
        ...(m.maxOutput !== undefined ? { maxOutput: m.maxOutput } : {}),
        ...(m.price ? { price: m.price } : {}),
        ...(m.supplierLabel ? { supplierLabel: m.supplierLabel } : {}),
        ...(m.opaqueRoute ? { opaqueRoute: true } : {}),
      })),
      alreadyConnected: Boolean(magpieConn),
      ...(magpieConn ? { connectionId: magpieConn.id } : {}),
    },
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

  if (options.includeExtended) {
    baseResults.push(
      {
        id: 'vllm',
        name: 'vLLM (Local)',
        baseUrl: vllmBaseUrl,
        protocol: 'openai-chat',
        reachable: vllmRaw !== null,
        models: vllmModels.slice(0, 60),
        alreadyConnected: Boolean(vllmConn),
        ...(vllmConn ? { connectionId: vllmConn.id } : {}),
      },
      {
        id: 'llamacpp',
        name: 'llama.cpp (Local)',
        baseUrl: llamaCppBaseUrl,
        protocol: 'openai-chat',
        reachable: llamaCppRaw !== null,
        models: llamaCppModels.slice(0, 60),
        alreadyConnected: Boolean(llamaCppConn),
        ...(llamaCppConn ? { connectionId: llamaCppConn.id } : {}),
      },
    );
  }

  return baseResults;
}
