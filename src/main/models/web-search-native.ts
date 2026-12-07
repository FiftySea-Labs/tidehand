import { modelProtocol, providerPreset, type ModelProtocol } from '../../shared/provider-presets';
import type { Data } from '../../shared/host';
import type { Connection, Kind } from './types';

/**
 * Direct-API wire protocols supported by TideHand's Pi proxy tool loop.
 */
export const PI_TOOL_CAPABLE_PROTOCOLS: ReadonlySet<ModelProtocol> = new Set([
  'openai-chat',
  'openai-responses',
  'anthropic-messages',
  'google-generative-ai',
  'azure-openai-responses',
  'bedrock-converse-stream',
  'google-vertex',
  'mistral-conversations',
]);

/**
 * Runtimes that ship their own first-party web search capability when
 * `allowWebSearch` is active.
 */
const NATIVE_WEB_SEARCH_RUNTIMES = new Set<Kind>(['codex', 'claude', 'opencode', 'antigravity']);

/**
 * Well-known hosted API provider hostnames whose chat endpoints support
 * standard OpenAI function/tool calling without requiring a manual probe first.
 */
const TOOL_CAPABLE_API_HOSTS = new Set([
  'api.deepseek.com',
  'api.openai.com',
  'openrouter.ai',
  'api.anthropic.com',
  'api.x.ai',
  'api.groq.com',
  'api.mistral.ai',
  'api.moonshot.cn',
  'api.moonshot.ai',
  'dashscope.aliyuncs.com',
  'dashscope-intl.aliyuncs.com',
  'ark.cn-beijing.volces.com',
  'api.siliconflow.cn',
  'api.siliconflow.com',
  'api.fireworks.ai',
  'api.together.xyz',
  'open.bigmodel.cn',
  'api.z.ai',
  'api.minimax.chat',
  'api.minimaxi.com',
  'generativelanguage.googleapis.com',
]);

export function hasNativeRuntimeWebSearch(kind: Kind): boolean {
  return NATIVE_WEB_SEARCH_RUNTIMES.has(kind);
}

/**
 * Determines whether a `pi` direct-API connection belongs to a known cloud
 * preset or official provider endpoint with reliable standard tool calling.
 * Unknown local/custom servers still rely on explicit verification (`model.tools`).
 */
export function isToolCapablePiConnection(connection: Connection): boolean {
  if (connection.kind !== 'pi') return false;
  const protocol = modelProtocol(connection.protocol);
  if (!PI_TOOL_CAPABLE_PROTOCOLS.has(protocol)) return false;
  if (connection.presetId === 'magpie') return true;
  if (connection.presetId) {
    const preset = providerPreset(connection.presetId);
    if (preset && preset.available && !preset.local && PI_TOOL_CAPABLE_PROTOCOLS.has(preset.protocol)) {
      return true;
    }
  }
  if (connection.baseUrl) {
    try {
      const host = new URL(connection.baseUrl).hostname.toLowerCase();
      if (TOOL_CAPABLE_API_HOSTS.has(host)) return true;
    } catch {
      // Ignore malformed URL.
    }
  }
  return false;
}

/**
 * Resolves a provider-native server-side web search tool descriptor for
 * non-chat-completions protocols (`openai-responses` and `anthropic-messages`)
 * when `allowWebSearch` is active.
 */
export function resolveNativeApiWebSearchTool(connection: Connection, protocol: ModelProtocol): Data | undefined {
  let host = '';
  if (connection.baseUrl) {
    try {
      host = new URL(connection.baseUrl).hostname.toLowerCase();
    } catch {
      host = '';
    }
  }
  if (protocol === 'openai-responses' || protocol === 'azure-openai-responses') {
    if (
      connection.presetId === 'openai-api' ||
      connection.presetId === 'xai-api' ||
      host === 'api.openai.com' ||
      host === 'api.x.ai'
    ) {
      return { type: 'web_search' };
    }
  }
  if (protocol === 'google-generative-ai') {
    return { googleSearch: {} };
  }
  if (protocol === 'anthropic-messages') {
    if (connection.presetId === 'anthropic-api' || host === 'api.anthropic.com') {
      return { type: 'web_search_20250305', name: 'web_search', max_uses: 5 };
    }
  }
  return undefined;
}
