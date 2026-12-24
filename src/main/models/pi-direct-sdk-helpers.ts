import type { Data } from '../../shared/host';
import type { ModelProtocol } from '../../shared/provider-presets';
import { isContentFilteredErrorMessage, isContextOverflowErrorMessage, record, str } from './types';

export const DIRECT_SDK_PROTOCOLS: ReadonlySet<ModelProtocol> = new Set(['bedrock-converse-stream', 'google-vertex']);

export function classifyDirectSdkErrorCode(message: string | undefined): string {
  if (!message) return 'MODEL_PROVIDER_FAILED';
  if (isContextOverflowErrorMessage(message)) return 'MODEL_CONTEXT_OVERFLOW';
  if (isContentFilteredErrorMessage(message)) return 'MODEL_CONTENT_FILTERED';
  if (/\b(timed?\s*out|timeout|headers\s*timeout)\b/iu.test(message)) return 'MODEL_PROTOCOL_TIMEOUT';
  if (
    /\b(401|403|unauthorized|unauthenticated|access\s*denied|invalid\s*(?:api\s*)?key|invalid\s*credentials|expired\s*token|security\s*token|permission\s*denied|forbidden)\b/iu.test(
      message,
    )
  ) {
    return 'MODEL_AUTH_FAILED';
  }
  if (
    /\b(429|rate\s*limit(?:ed)?|too\s*many\s*requests|throttl(?:ed|ing)|quota\s*exceeded|resource_exhausted)\b/iu.test(
      message,
    )
  ) {
    return 'MODEL_RATE_LIMITED';
  }
  if (/\b(404|model\s*not\s*found|not\s*found|does\s*not\s*exist|unknown\s*model|resourcenotfound)\b/iu.test(message)) {
    return 'MODEL_NOT_FOUND';
  }
  if (
    /\b(502|503|504|529|service\s*unavailable|overloaded|temporarily\s*unavailable|internal\s*server\s*error|econnreset|etimedout|network\s*error|socket\s*hang\s*up)\b/iu.test(
      message,
    )
  ) {
    return 'MODEL_UPSTREAM_TEMPORARY';
  }
  return 'MODEL_PROVIDER_FAILED';
}

export function extractBedrockRegionFromBaseUrl(baseUrl?: string): string | undefined {
  if (!baseUrl) return undefined;
  try {
    const match = /^bedrock-runtime\.([a-z0-9-]+)\.amazonaws\.com$/iu.exec(new URL(baseUrl).hostname);
    return match?.[1];
  } catch {
    return undefined;
  }
}

export function extractVertexLocationFromBaseUrl(baseUrl?: string): string | undefined {
  if (!baseUrl) return undefined;
  try {
    const match = /^([a-z0-9-]+)-aiplatform\.googleapis\.com$/iu.exec(new URL(baseUrl).hostname);
    return match?.[1];
  } catch {
    return undefined;
  }
}

export function buildDirectSdkPrompt(messages: readonly { role: string; content: string }[], resumed = false): string {
  let selected = messages;
  if (resumed) {
    const nonSystem = messages.filter((msg) => msg.role !== 'system');
    let lastAssistantIdx = -1;
    for (let i = nonSystem.length - 1; i >= 0; i -= 1) {
      if (nonSystem[i]!.role === 'assistant') {
        lastAssistantIdx = i;
        break;
      }
    }
    if (lastAssistantIdx >= 0 && lastAssistantIdx < nonSystem.length - 1) {
      selected = nonSystem.slice(lastAssistantIdx + 1);
    } else if (nonSystem.length > 0) {
      selected = nonSystem.slice(-1);
    } else {
      selected = messages.slice(-1);
    }
    if (selected.length === 1 && selected[0]!.role === 'user') {
      return selected[0]!.content.trim() || '[tidehand-turn]';
    }
  }
  const sections: string[] = [];
  for (const msg of selected) {
    const body = msg.content.trim();
    if (!body) continue;
    if (msg.role === 'system') sections.push(`[System]\n${body}`);
    else if (msg.role === 'assistant') sections.push(`[Assistant]\n${body}`);
    else sections.push(`[User]\n${body}`);
  }
  return sections.join('\n\n') || '[tidehand-turn]';
}

export function resolvePiToolCallName(updateObj: Data): string | undefined {
  const direct = str(updateObj.toolName) ?? str(updateObj.name);
  if (direct) return direct;
  const partial = record(updateObj.partial);
  const content = Array.isArray(partial.content) ? partial.content : undefined;
  const idx = typeof updateObj.contentIndex === 'number' ? updateObj.contentIndex : undefined;
  if (content && idx !== undefined && idx >= 0 && idx < content.length) {
    const block = record(content[idx]);
    const blockName = str(block.name) ?? str(block.toolName);
    if (blockName) return blockName;
  }
  return undefined;
}
