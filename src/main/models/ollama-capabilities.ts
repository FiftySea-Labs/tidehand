import { getModelNetworkFetch } from './proxy-env';

export interface OllamaModelCapabilities {
  thinking: boolean;
  vision: boolean;
  tools: boolean;
  contextWindow?: number;
}

export const MAX_OLLAMA_CAPABILITY_PROBE_MODELS = 60;

const THINKING_MODEL_HINT_RE = /\b(deepseek-r1|qwq|qwen3|o1|o3|o4|r1|thinking|reasoning|magistral)\b/iu;
const VISION_MODEL_HINT_RE = /\b(llava|bakllava|minicpm-v|qwen2\.5vl|qwen2-vl|llama3\.2-vision|gemma3|pixtral|vl)\b/iu;

/**
 * Resolves the Ollama native HTTP root (e.g. `http://127.0.0.1:11434`) from a
 * connection's OpenAI-compatible `baseUrl` when it targets a local Ollama instance.
 */
export function resolveOllamaRoot(baseUrl?: string, presetId?: string): string | undefined {
  if (!baseUrl) return undefined;
  try {
    const parsed = new URL(baseUrl);
    const isLoopback =
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === 'localhost' ||
      parsed.hostname === '::1' ||
      parsed.hostname === '[::1]';
    if (!isLoopback) return undefined;
    if (presetId === 'ollama' || parsed.port === '11434') {
      return `${parsed.protocol}//${parsed.host}`;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Parses an Ollama `/api/show` JSON payload into normalized TideHand model capabilities.
 */
export function parseOllamaShowResponse(modelId: string, raw: unknown): OllamaModelCapabilities {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const capabilities = Array.isArray(obj.capabilities)
    ? obj.capabilities.filter((item): item is string => typeof item === 'string').map((s) => s.toLowerCase())
    : [];
  const capSet = new Set(capabilities);
  const template = typeof obj.template === 'string' ? obj.template.toLowerCase() : '';
  const modelInfo =
    obj.model_info && typeof obj.model_info === 'object' && !Array.isArray(obj.model_info)
      ? (obj.model_info as Record<string, unknown>)
      : {};

  let contextWindow: number | undefined;
  for (const [key, val] of Object.entries(modelInfo)) {
    if (key.endsWith('.context_length') && typeof val === 'number' && Number.isInteger(val) && val > 0) {
      contextWindow = val;
      break;
    }
  }

  const hasNativeCapabilities = capabilities.length > 0;
  const thinking = hasNativeCapabilities
    ? capSet.has('thinking') || capSet.has('reasoning')
    : template.includes('<think>') || THINKING_MODEL_HINT_RE.test(modelId);

  const vision = hasNativeCapabilities
    ? capSet.has('vision') || capSet.has('image')
    : Object.keys(modelInfo).some((k) => k.includes('vision.')) || VISION_MODEL_HINT_RE.test(modelId);

  const tools = hasNativeCapabilities
    ? capSet.has('tools')
    : template.includes('.tools') || template.includes('tool_call');

  return {
    thinking,
    vision,
    tools,
    ...(contextWindow ? { contextWindow } : {}),
  };
}

/**
 * Queries Ollama `/api/show` for a list of models with bounded timeout and concurrency.
 * Gracefully returns an empty map or partial results on network/timeout errors.
 */
export async function probeOllamaCapabilities(
  ollamaRoot: string,
  modelIds: readonly string[],
  options: { fetchImpl?: typeof fetch; timeoutMs?: number; concurrency?: number } = {},
): Promise<Map<string, OllamaModelCapabilities>> {
  const results = new Map<string, OllamaModelCapabilities>();
  if (!modelIds.length) return results;

  const fetchImpl = options.fetchImpl ?? getModelNetworkFetch();
  const timeoutMs = options.timeoutMs ?? 2_500;
  const concurrency = Math.max(1, Math.min(options.concurrency ?? 4, 8));
  const queue = [...new Set(modelIds)].slice(0, MAX_OLLAMA_CAPABILITY_PROBE_MODELS);
  let cursor = 0;

  async function worker() {
    while (cursor < queue.length) {
      const idx = cursor++;
      const modelId = queue[idx]!;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      timer.unref?.();
      try {
        const res = await fetchImpl(`${ollamaRoot.replace(/\/+$/u, '')}/api/show`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ name: modelId }),
          signal: controller.signal,
        });
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          continue;
        }
        const json = await res.json();
        results.set(modelId, parseOllamaShowResponse(modelId, json));
      } catch {
        // Gracefully ignore per-model timeout or older Ollama versions.
      } finally {
        clearTimeout(timer);
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, () => worker()));
  return results;
}
