import { readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { HostError, type Data } from '../../shared/host';
import type { ModelProtocol } from '../../shared/provider-presets';
import { DEFAULT_MODEL_CONTEXT_WINDOW, MIN_VALID_CONTEXT_WINDOW, resolveModelMetadata } from './metadata-catalog';
import type { ProviderCompatProfile } from './model-compat';
import {
  isContentFilteredErrorMessage,
  isContextOverflowErrorMessage,
  record,
  RunError,
  str,
  type RuntimeInput,
} from './types';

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

export function positiveFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : undefined;
}

export async function hasPiSessionJsonl(historyDir: string): Promise<boolean> {
  try {
    const entries = await readdir(historyDir);
    return entries.some((entry) => entry.endsWith('.jsonl'));
  } catch {
    // Missing session history directory indicates no persisted Pi transcript yet.
    return false;
  }
}

export function parseCatalogEntries(raw: unknown): {
  items: unknown[];
  nextCursor?: { param: 'after_id' | 'page_token' | 'pageToken'; value: string };
} {
  if (Array.isArray(raw)) return { items: raw };
  const obj = record(raw);
  const items = Array.isArray(obj.data) ? obj.data : Array.isArray(obj.models) ? obj.models : undefined;
  if (!items) throw new HostError('MODEL_PROTOCOL_ERROR');
  if (obj.has_more === true) {
    const lastId = str(obj.last_id);
    if (lastId) return { items, nextCursor: { param: 'after_id', value: lastId } };
  }
  const snakePageToken = str(obj.next_page_token);
  if (snakePageToken) return { items, nextCursor: { param: 'page_token', value: snakePageToken } };
  const camelPageToken = str(obj.nextPageToken);
  if (camelPageToken) return { items, nextCursor: { param: 'pageToken', value: camelPageToken } };
  return { items };
}

export function buildCloudSdkEnv(
  protocol: ModelProtocol,
  effectiveBaseUrl: string | undefined,
  credentials: { apiKey?: string; envVars?: Record<string, string> },
): Record<string, string> {
  const cloudSdkEnv: Record<string, string> = {};
  if (protocol === 'bedrock-converse-stream') {
    const derivedRegion = extractBedrockRegionFromBaseUrl(effectiveBaseUrl);
    if (derivedRegion && !credentials.envVars?.AWS_REGION) {
      cloudSdkEnv.AWS_REGION = derivedRegion;
    }
    if (credentials.apiKey && !credentials.envVars?.AWS_BEARER_TOKEN_BEDROCK) {
      cloudSdkEnv.AWS_BEARER_TOKEN_BEDROCK = credentials.apiKey;
    }
  } else if (protocol === 'google-vertex') {
    const derivedLocation = extractVertexLocationFromBaseUrl(effectiveBaseUrl);
    if (derivedLocation && !credentials.envVars?.GOOGLE_CLOUD_LOCATION) {
      cloudSdkEnv.GOOGLE_CLOUD_LOCATION = derivedLocation;
    }
    if (credentials.apiKey && !credentials.envVars?.GOOGLE_CLOUD_API_KEY) {
      cloudSdkEnv.GOOGLE_CLOUD_API_KEY = credentials.apiKey;
    }
  }
  return cloudSdkEnv;
}

export interface PiSessionModelWindowState {
  modelId: string;
  contextWindow: number;
}

/**
 * Resolves the effective `contextWindow` and `autoCompactTargetTokens` for a Pi turn.
 * When switching an existing session to an unknown or custom model (omitted/invalid `contextWindow`),
 * resets any cached larger window from the previous model back to the resolved model's catalog window
 * or `DEFAULT_MODEL_CONTEXT_WINDOW`, and clamps stale larger `autoCompactTargetTokens` proportionally.
 */
export function resolvePiSessionWindowAndTarget(params: {
  modelId: string;
  explicitContextWindow?: number;
  autoCompactTargetTokens?: number;
  presetId?: string;
  baseUrl?: string;
  previousState?: PiSessionModelWindowState;
}): { contextWindow: number; autoCompactTargetTokens?: number; resetFromPreviousWindow: boolean } {
  const explicitValid =
    typeof params.explicitContextWindow === 'number' &&
    Number.isFinite(params.explicitContextWindow) &&
    params.explicitContextWindow >= MIN_VALID_CONTEXT_WINDOW
      ? Math.floor(params.explicitContextWindow)
      : undefined;
  const catalogWindow =
    explicitValid === undefined
      ? resolveModelMetadata({
          modelId: params.modelId,
          presetId: params.presetId,
          baseUrl: params.baseUrl,
        })?.contextWindow
      : undefined;
  const contextWindow =
    explicitValid ??
    (typeof catalogWindow === 'number' && catalogWindow >= MIN_VALID_CONTEXT_WINDOW
      ? Math.floor(catalogWindow)
      : DEFAULT_MODEL_CONTEXT_WINDOW);
  const resetFromPreviousWindow = Boolean(
    params.previousState &&
      params.previousState.modelId !== params.modelId &&
      params.previousState.contextWindow > contextWindow,
  );
  let autoCompactTargetTokens = params.autoCompactTargetTokens;
  if (
    typeof autoCompactTargetTokens === 'number' &&
    Number.isFinite(autoCompactTargetTokens) &&
    autoCompactTargetTokens >= contextWindow
  ) {
    autoCompactTargetTokens = Math.max(1024, Math.floor(contextWindow * 0.8));
  }
  return { contextWindow, autoCompactTargetTokens, resetFromPreviousWindow };
}

export async function writePiModelsJson(params: {
  configDir: string;
  baseUrl: string;
  protocol: ModelProtocol;
  directSdkMode: boolean;
  modelId: string;
  contextWindow: number;
  maxTokens: number;
  compat: ProviderCompatProfile;
  effectiveEffort?: string;
  includeImageInput: boolean;
}): Promise<void> {
  await writeFile(
    join(params.configDir, 'models.json'),
    JSON.stringify({
      providers: {
        tidehand: {
          baseUrl: params.baseUrl,
          api: params.protocol === 'openai-chat' ? 'openai-completions' : params.protocol,
          apiKey: params.directSdkMode ? 'tidehand-cloud-sdk' : 'tidehand-local-gateway',
          models: [
            {
              id: params.modelId,
              name: params.modelId,
              type: 'chat',
              input: params.includeImageInput ? ['text', 'image'] : ['text'],
              reasoning: Boolean(params.effectiveEffort),
              contextWindow: params.contextWindow,
              maxTokens: params.maxTokens,
              compat: {
                maxTokensField: params.compat.maxTokensField,
                supportsReasoningEffort: params.compat.supportsReasoningEffort,
                requiresReasoningContentOnAssistantMessages: params.compat.requiresReasoningContentOnAssistantMessages,
                ...(params.compat.forceAdaptiveThinking ? { forceAdaptiveThinking: true } : {}),
              },
              ...(params.effectiveEffort
                ? {
                    thinkingLevelMap: {
                      low: 'low',
                      medium: 'medium',
                      high: 'high',
                      xhigh: 'xhigh',
                      max: 'max',
                    },
                  }
                : {}),
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            },
          ],
        },
      },
    }),
    { mode: 0o600 },
  );
}

const MAX_TRACKED_PI_SESSION_WINDOWS = 512;

export function createPiSessionCompactionCoordinator() {
  const sessionWindowByHandle = new Map<string, PiSessionModelWindowState>();
  const activeCompactions = new Map<string, { controller: AbortController; settled: Promise<void> }>();
  const midTurnCompactingHandles = new Set<string>();

  return {
    isCompacting(handle?: string): boolean {
      if (handle) return activeCompactions.has(handle) || midTurnCompactingHandles.has(handle);
      return activeCompactions.size > 0 || midTurnCompactingHandles.size > 0;
    },
    getPreviousWindow(handle: string | undefined): PiSessionModelWindowState | undefined {
      return handle ? sessionWindowByHandle.get(handle) : undefined;
    },
    rememberWindow(handle: string | undefined, modelId: string, contextWindow: number): void {
      if (!handle) return;
      if (sessionWindowByHandle.has(handle)) {
        sessionWindowByHandle.delete(handle);
      } else if (sessionWindowByHandle.size >= MAX_TRACKED_PI_SESSION_WINDOWS) {
        const oldest = sessionWindowByHandle.keys().next().value;
        if (oldest) sessionWindowByHandle.delete(oldest);
      }
      sessionWindowByHandle.set(handle, { modelId, contextWindow });
    },
    async cancelAndAwaitInflightCompaction(handle: string | undefined, signal: AbortSignal): Promise<void> {
      if (!handle) return;
      const inflight = activeCompactions.get(handle);
      if (!inflight) return;
      inflight.controller.abort();
      await Promise.race([
        inflight.settled,
        new Promise<void>((_, reject) => {
          if (signal.aborted) {
            reject(new RunError('EXECUTION_CANCELLED', 'cancelled'));
            return;
          }
          signal.addEventListener('abort', () => reject(new RunError('EXECUTION_CANCELLED', 'cancelled')), {
            once: true,
          });
        }),
      ]);
    },
    beginStandaloneCompaction(
      handle: string,
      baseSignal: AbortSignal,
    ): { combinedSignal: AbortSignal; release: () => void } | null {
      if (activeCompactions.has(handle) || midTurnCompactingHandles.has(handle)) {
        return null;
      }
      const busyController = new AbortController();
      const combinedSignal = AbortSignal.any([baseSignal, busyController.signal]);
      let releaseBusy!: () => void;
      const settled = new Promise<void>((resolve) => {
        releaseBusy = resolve;
      });
      activeCompactions.set(handle, { controller: busyController, settled });
      return {
        combinedSignal,
        release: () => {
          if (activeCompactions.get(handle)?.controller === busyController) {
            activeCompactions.delete(handle);
          }
          releaseBusy();
        },
      };
    },
    createTurnCompactionGuard(
      signal: AbortSignal,
      refreshCredentials: RuntimeInput['refreshCredentials'],
    ): {
      isCompacting: () => boolean;
      setCompacting: (active: boolean, handle?: string) => void;
      guardedRefreshCredentials: RuntimeInput['refreshCredentials'];
    } {
      let turnIsCompacting = false;
      let activeRefreshPromise: Promise<RuntimeInput['credentials'] | undefined> | undefined;
      let waiters: Array<() => void> = [];
      const setCompacting = (active: boolean, handle?: string) => {
        turnIsCompacting = active;
        if (handle) {
          if (active) midTurnCompactingHandles.add(handle);
          else midTurnCompactingHandles.delete(handle);
        }
        if (!active && waiters.length > 0) {
          const pending = waiters;
          waiters = [];
          for (const wake of pending) wake();
        }
      };
      const guardedRefreshCredentials = refreshCredentials
        ? async () => {
            if (turnIsCompacting) {
              await new Promise<void>((resolve) => {
                if (!turnIsCompacting || signal.aborted) {
                  resolve();
                  return;
                }
                const onDone = () => {
                  signal.removeEventListener('abort', onAbort);
                  resolve();
                };
                const onAbort = () => {
                  const idx = waiters.indexOf(onDone);
                  if (idx >= 0) waiters.splice(idx, 1);
                  resolve();
                };
                signal.addEventListener('abort', onAbort, { once: true });
                waiters.push(onDone);
              });
            }
            signal.throwIfAborted();
            if (!activeRefreshPromise) {
              activeRefreshPromise = Promise.resolve(refreshCredentials()).finally(() => {
                activeRefreshPromise = undefined;
              });
            }
            return activeRefreshPromise;
          }
        : undefined;
      return { isCompacting: () => turnIsCompacting, setCompacting, guardedRefreshCredentials };
    },
  };
}
