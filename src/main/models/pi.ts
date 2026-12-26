import { randomUUID } from 'node:crypto';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { modelProtocol, providerPreset, type ModelProtocol } from '../../shared/provider-presets';
import { HostError, type Data, type NativeCompactionResult, type RunUsage } from '../../shared/host';
import { parseOutputLimitDetails, type OutputLimitDetails } from '../../shared/models/output-limit';
import { createLogger, getLogContext } from '../diagnostics/logger';
import { redactText } from '../diagnostics/redact';
import { shouldPreserveProseBeforeTool } from '../policy/step-narration-policy';
import { createLeakedToolMarkupStreamFilter } from './leaked-tool-markup';
import { normalizeGenericUsage } from '../../shared/usage-normalize';
import { assertEndpointStatus, endpoint, isCopilotEndpoint, readLimited } from './network';
import { isMagpiePreset, parseMagpieCatalogItems, probeMagpieHello } from './magpie';
import { DEFAULT_MODEL_CONTEXT_WINDOW, DEFAULT_MODEL_MAX_OUTPUT } from './metadata-catalog';
import { resolveProviderCompat } from './model-compat';
import { getModelNetworkFetch } from './proxy-env';
import { probeOllamaCapabilities, resolveOllamaRoot } from './ollama-capabilities';
import { createPiCompactProxy } from './pi-compact-proxy';
import {
  completion,
  executablePath,
  processEnv,
  ProtocolClient,
  ProtocolError,
  workspace,
  type ChildProcesses,
} from './process';
import { buildModelProxyEnv } from './proxy-env';
import { mergeRunUsage, piProxy, resolvePiToolBindings, type PiProxyErrorDetail } from './pi-proxy';
import {
  buildDirectSdkPrompt,
  classifyDirectSdkErrorCode,
  DIRECT_SDK_PROTOCOLS,
  extractBedrockRegionFromBaseUrl,
  extractVertexLocationFromBaseUrl,
  resolvePiToolCallName,
} from './pi-direct-sdk-helpers';
import { RunawayRepetitionWatch } from './runaway-repetition';
import { attachStepRelaySnapshot } from './step-relay';
import { MAX_TRANSIENT_STEP_RETRIES } from './stream-resilience';
import { createRuntimeToolPreparingTracker } from './tool-preparing-tracker';
import type { ResolveRuntime } from './runtimes/manager';
import { piRpcArguments } from './runtimes/probe';
import { loadModelShim } from './shims/loader';
import { PI_TOOL_CAPABLE_PROTOCOLS } from './web-search-native';
import {
  isContentFilteredErrorMessage,
  isContextOverflowErrorMessage,
  record,
  RunError,
  str,
  type ListedModel,
  type NativeMidTurnCompaction,
  type Runtime,
  type RuntimeOutput,
} from './types';

const PI_VALID_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

/**
 * Normalizes and clamps reasoning effort tiers for Pi RPC (`set_thinking_level`)
 * and outbound provider compatibility. Codex-only tiers such as `persistent` clamp
 * to `xhigh` on Responses/Anthropic protocols and `high` on Chat/other protocols.
 */
export function normalizePiEffort(effort: string | undefined, protocol?: ModelProtocol): string | undefined {
  const trimmed = effort?.trim().toLowerCase();
  if (!trimmed || trimmed === 'none') return undefined;
  if (trimmed === 'persistent') {
    return protocol === 'openai-responses' || protocol === 'anthropic-messages' ? 'xhigh' : 'high';
  }
  return PI_VALID_EFFORTS.has(trimmed) ? trimmed : undefined;
}

export function bridgeSource(
  baseUrl: string,
  tools: { name: string; description?: string; inputSchema: Data }[],
): string {
  const definitions = resolvePiToolBindings(tools).map(({ exposedName, tool }) => {
    const rawDescription = tool.description || tool.name;
    const description =
      exposedName === tool.name || rawDescription.startsWith(`[${tool.name}]`)
        ? rawDescription
        : `[${tool.name}] ${rawDescription}`;
    return { ...tool, name: exposedName, description };
  });
  const shimBody = loadModelShim('pi-host-bridge.mjs');
  return [
    shimBody,
    `const __TIDEHAND_TARGET_URL = ${JSON.stringify(`${baseUrl}/tool`)};`,
    `const __TIDEHAND_TOOLS = ${JSON.stringify(definitions)};`,
    'export default function (pi) { registerPiHostTools(pi, __TIDEHAND_TARGET_URL, __TIDEHAND_TOOLS); }',
  ].join('\n');
}

const GENERIC_GATEWAY_ERROR_RE = /TideHand model gateway rejected the request|Model endpoint rejected the request/iu;
const BUN_FETCH_VERBOSE_HINT_RE =
  /\s*For more information,\s*pass\s+[`'"]?verbose:\s*true[`'"]?\s+in the second argument to fetch\(\)\.?\s*/giu;
const PROXY_UPSTREAM_FAULT_RE =
  /^(?:Upstream stream interrupted|Upstream model request failed|Model stream closed)\b/iu;
const LOOPBACK_SECONDARY_ERROR_RE =
  /^(?:(?:Type|API|Connection)?Error:\s*)?(?:ECONNRESET|EPIPE|ECONNABORTED|UND_ERR_SOCKET|UND_ERR_CLOSED|fetch failed|terminated)\b|socket connection was closed|socket hang up|other side closed/iu;
const PI_COMPACT_NOOP_RE = /nothing to compact|too small|already compacted/iu;
const PI_COMPACT_RPC_TIMEOUT_MS = 55_000;
const PI_SESSION_STATS_TIMEOUT_MS = 2_000;
const piLogger = createLogger('models:pi', { stream: 'runtime' });

function positiveFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : undefined;
}

async function hasPiSessionJsonl(historyDir: string): Promise<boolean> {
  try {
    const entries = await readdir(historyDir);
    return entries.some((entry) => entry.endsWith('.jsonl'));
  } catch {
    return false;
  }
}

export function mergePiErrorDetails(
  proxyDetail: PiProxyErrorDetail | undefined,
  assistantErrorMessage: string | undefined,
): Data | undefined {
  const proxyMessage = proxyDetail?.protocolMessage;
  const cleanedAssistantMessage = assistantErrorMessage
    ? assistantErrorMessage.replace(BUN_FETCH_VERBOSE_HINT_RE, ' ').trim() || undefined
    : undefined;
  let protocolMessage: string | undefined;
  if (proxyMessage && cleanedAssistantMessage) {
    const redundant =
      cleanedAssistantMessage === proxyMessage ||
      proxyMessage.includes(cleanedAssistantMessage) ||
      GENERIC_GATEWAY_ERROR_RE.test(cleanedAssistantMessage) ||
      (PROXY_UPSTREAM_FAULT_RE.test(proxyMessage) && LOOPBACK_SECONDARY_ERROR_RE.test(cleanedAssistantMessage));
    protocolMessage = redundant
      ? proxyMessage
      : redactText(`${proxyMessage} | ${cleanedAssistantMessage}`, { maxLength: 512 });
  } else {
    protocolMessage = proxyMessage ?? cleanedAssistantMessage;
  }
  const out: Data = {
    ...(proxyDetail?.reason ? { reason: proxyDetail.reason } : {}),
    ...(proxyDetail?.protocolCode !== undefined ? { protocolCode: proxyDetail.protocolCode } : {}),
    ...(proxyDetail?.errorName ? { errorName: proxyDetail.errorName } : {}),
    ...(proxyDetail?.retryAfterMs !== undefined ? { retryAfterMs: proxyDetail.retryAfterMs } : {}),
    ...(proxyDetail?.retryAttempts !== undefined && proxyDetail.retryAttempts > 0
      ? { retryAttempts: proxyDetail.retryAttempts }
      : {}),
    ...(protocolMessage ? { protocolMessage } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseCatalogEntries(raw: unknown): {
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

function buildCloudSdkEnv(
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

/** Attaches a diagnostic `phase` while preserving `RunError` `outcome` and `retryable`. */
export function attachPiErrorPhase(err: HostError, phase: string): HostError {
  const details: Data = { ...(err.details ?? {}), phase };
  return err instanceof RunError
    ? new RunError(err.code, err.outcome, err.retryable, details)
    : new HostError(err.code, details);
}

export function createPi(
  processes: ChildProcesses,
  root: string,
  resolveExecutable: ResolveRuntime = executablePath,
): Runtime {
  return {
    tools: true,
    async catalog(connection, credentials) {
      if (!connection.baseUrl) throw new HostError('INVALID_MODEL_DESTINATION');
      const protocol = modelProtocol(connection.protocol);
      if (DIRECT_SDK_PROTOCOLS.has(protocol)) {
        const preset = connection.presetId ? providerPreset(connection.presetId) : undefined;
        return (preset?.models ?? []).map((item) => ({
          modelId: item.modelId,
          name: item.name,
          ...(item.contextWindow ? { contextWindow: item.contextWindow } : {}),
          ...(item.maxOutput ? { maxOutput: item.maxOutput } : {}),
          ...(item.efforts ? { efforts: item.efforts } : {}),
          ...(item.images !== undefined ? { images: item.images } : {}),
          protocol,
        }));
      }
      const isCopilot = isCopilotEndpoint(connection.baseUrl, connection.presetId);
      const basePath: 'models' | 'models?client_version=0.147.0' | 'v1/models' =
        connection.presetId === 'sub2api'
          ? 'models?client_version=0.147.0'
          : isCopilot
            ? 'models'
            : protocol === 'anthropic-messages' && !connection.baseUrl.endsWith('/v1')
              ? 'v1/models'
              : 'models';
      const isMagpie = isMagpiePreset(connection.presetId);
      const seenIds = new Set<string>();
      const listed: ListedModel[] = [];
      let nextPath: 'models' | `models?${string}` | 'v1/models' | `v1/models?${string}` = basePath;
      const seenCursors = new Set<string>();

      for (let page = 0; page < 10; page += 1) {
        const response = await endpoint(connection.baseUrl, nextPath, credentials, {
          protocol,
          authMode: connection.authMode,
          presetId: connection.presetId,
          sessionId: `tidehand-catalog-${connection.id}`,
          forCatalog: true,
        });
        assertEndpointStatus(response);
        const parsed = parseCatalogEntries(JSON.parse(await readLimited(response.body, 2 * 1024 * 1024)));
        const { models: pageModels } = parseMagpieCatalogItems(parsed.items, { assumeMagpie: isMagpie });
        for (const item of pageModels) {
          if (seenIds.has(item.modelId)) continue;
          seenIds.add(item.modelId);
          listed.push(item);
        }
        if (!parsed.nextCursor) break;
        const cursorKey = `${parsed.nextCursor.param}=${parsed.nextCursor.value}`;
        if (seenCursors.has(cursorKey)) break;
        seenCursors.add(cursorKey);
        const sep = basePath.includes('?') ? '&' : '?';
        nextPath = `${basePath}${sep}${parsed.nextCursor.param}=${encodeURIComponent(parsed.nextCursor.value)}` as
          | `models?${string}`
          | `v1/models?${string}`;
      }
      if (isMagpie && listed.length === 0) {
        const identity = await probeMagpieHello(connection.baseUrl, { fetchImpl: getModelNetworkFetch() });
        if (!identity) {
          throw new HostError('MODEL_PROTOCOL_ERROR');
        }
      }
      const ollamaRoot = resolveOllamaRoot(connection.baseUrl, connection.presetId);
      if (ollamaRoot && listed.length > 0) {
        const capsMap = await probeOllamaCapabilities(
          ollamaRoot,
          listed.map((item) => item.modelId),
        );
        for (const item of listed) {
          const caps = capsMap.get(item.modelId);
          if (!caps) continue;
          if (caps.thinking) item.efforts = ['medium', 'high'];
          if (caps.vision) item.images = true;
          if (caps.tools) item.tools = true;
          if (caps.contextWindow) item.contextWindow = caps.contextWindow;
        }
      }
      return listed;
    },
    async run(input) {
      const protocol = modelProtocol(input.protocol ?? input.connection.protocol);
      if (!PI_TOOL_CAPABLE_PROTOCOLS.has(protocol) && input.tools.length) {
        throw new HostError('MODEL_TOOLS_UNVERIFIED');
      }
      return workspace(async (dir) => {
        const executable = await resolveExecutable(input.connection.executable, 'pi', input.signal);
        input.signal.throwIfAborted();
        const modelWindow = input.contextWindow ?? DEFAULT_MODEL_CONTEXT_WINDOW;
        const directSdkMode = DIRECT_SDK_PROTOCOLS.has(protocol);
        const effectiveBaseUrl = input.endpoint ?? input.connection.baseUrl;
        const isOwnedPersistent = input.sessionMode !== 'new_ephemeral' && !input.probe;
        const enableAutoCompaction =
          !directSdkMode &&
          isOwnedPersistent &&
          typeof input.autoCompactTargetTokens === 'number' &&
          Number.isFinite(input.autoCompactTargetTokens) &&
          input.autoCompactTargetTokens > 0 &&
          modelWindow > 1024;
        const effectiveEffort = normalizePiEffort(input.effort, protocol);
        const proxyInput =
          input.effort === 'none'
            ? input
            : effectiveEffort !== input.effort
              ? { ...input, effort: effectiveEffort }
              : input;
        let activeComplete: ReturnType<typeof completion<RuntimeOutput>> | undefined;
        const proxy = await piProxy(proxyInput, {
          onActivity: () => activeComplete?.touch(),
          holdIdle: () => (activeComplete ? activeComplete.hold() : () => {}),
          nativeAutoCompactionEnabled: enableAutoCompaction,
          onWrapUpNudge: (decision) => {
            input.onEvent?.({ kind: 'wrap_up_nudge', decision });
          },
        });
        let rpc: ProtocolClient | undefined;
        try {
          const config = join(dir, 'pi');
          const extension = join(dir, 'tidehand.ts');
          await mkdir(config, { mode: 0o700 });
          const persistPiSession = isOwnedPersistent && (directSdkMode || enableAutoCompaction);
          const targetTrigger = enableAutoCompaction
            ? Math.min(modelWindow - 1, Math.max(1024, Math.floor(input.autoCompactTargetTokens!)))
            : undefined;
          const reserveTokens = targetTrigger !== undefined ? Math.max(1, modelWindow - targetTrigger) : undefined;
          const compat = resolveProviderCompat({
            presetId: input.connection.presetId,
            baseUrl: effectiveBaseUrl,
            modelId: input.modelId,
            protocol,
          });
          const effectiveMaxTokens = compat.maxOutputTokensCap
            ? Math.min(input.maxOutput ?? DEFAULT_MODEL_MAX_OUTPUT, compat.maxOutputTokensCap)
            : (input.maxOutput ?? DEFAULT_MODEL_MAX_OUTPUT);
          await writeFile(
            join(config, 'models.json'),
            JSON.stringify({
              providers: {
                tidehand: {
                  baseUrl: directSdkMode && effectiveBaseUrl ? effectiveBaseUrl : proxy.baseUrl,
                  api: protocol === 'openai-chat' ? 'openai-completions' : protocol,
                  apiKey: directSdkMode ? 'tidehand-cloud-sdk' : 'tidehand-local-gateway',
                  models: [
                    {
                      id: input.modelId,
                      name: input.modelId,
                      type: 'chat',
                      input: ['text', 'image'],
                      reasoning: Boolean(effectiveEffort),
                      contextWindow: modelWindow,
                      maxTokens: effectiveMaxTokens,
                      compat: {
                        maxTokensField: compat.maxTokensField,
                        supportsReasoningEffort: compat.supportsReasoningEffort,
                        requiresReasoningContentOnAssistantMessages: compat.requiresReasoningContentOnAssistantMessages,
                        ...(compat.forceAdaptiveThinking ? { forceAdaptiveThinking: true } : {}),
                      },
                      ...(effectiveEffort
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
          const enablePiAutoRetry = !directSdkMode && !input.probe;
          const piSettings: Data = {};
          if (enableAutoCompaction && reserveTokens !== undefined) {
            piSettings.compaction = {
              enabled: true,
              reserveTokens,
            };
          }
          if (enablePiAutoRetry) {
            piSettings.retry = {
              enabled: true,
              maxRetries: MAX_TRANSIENT_STEP_RETRIES,
              baseDelayMs: 1_500,
              maxDelayMs: 5_000,
              maxAgentDelayMs: 5_000,
            };
          }
          if (Object.keys(piSettings).length > 0) {
            await writeFile(join(config, 'settings.json'), JSON.stringify(piSettings), { mode: 0o600 });
          }
          const args = [...piRpcArguments];
          let handle: string | undefined;
          let workDir = join(dir, 'work');
          let resumedPersistedSession = false;
          if (!persistPiSession) {
            args.push('--no-session');
            if (input.sessionMode !== 'new_ephemeral') {
              handle = input.sessionMode === 'resume_owned' ? input.handle : randomUUID();
              if (!handle || !/^[0-9a-f-]{36}$/u.test(handle) || !/^[0-9a-f-]{36}$/u.test(input.connection.id)) {
                throw new HostError('MODEL_SESSION_ISOLATION_UNVERIFIED');
              }
              const ownedDir = join(root, input.connection.id, String(input.connection.identityEpoch), handle);
              workDir = join(ownedDir, 'work');
              await mkdir(workDir, { recursive: true, mode: 0o700 });
            }
          } else {
            handle = input.sessionMode === 'resume_owned' ? input.handle : randomUUID();
            if (!handle || !/^[0-9a-f-]{36}$/u.test(handle) || !/^[0-9a-f-]{36}$/u.test(input.connection.id)) {
              throw new HostError('MODEL_SESSION_ISOLATION_UNVERIFIED');
            }
            const ownedDir = join(root, input.connection.id, String(input.connection.identityEpoch), handle);
            const historyDir = join(ownedDir, 'history');
            workDir = join(ownedDir, 'work');
            await mkdir(historyDir, { recursive: true, mode: 0o700 });
            await mkdir(workDir, { recursive: true, mode: 0o700 });
            resumedPersistedSession = input.sessionMode === 'resume_owned' && (await hasPiSessionJsonl(historyDir));
            args.push('--session-dir', historyDir, '--session-id', handle);
          }
          if (input.tools.length) {
            await writeFile(extension, bridgeSource(proxy.baseUrl, input.tools), { mode: 0o600 });
            args.push('--extension', extension);
          }

          const proxyEnv = await buildModelProxyEnv({
            targetUrl: effectiveBaseUrl ?? 'https://api.openai.com/v1',
          });
          const cloudSdkEnv = buildCloudSdkEnv(protocol, effectiveBaseUrl, input.credentials);
          const client = new ProtocolClient(
            processes.start(
              executable,
              args,
              workDir,
              processEnv(dir, executable, {
                ...proxyEnv,
                ...cloudSdkEnv,
                ...(input.credentials.envVars ?? {}),
                PI_CODING_AGENT_DIR: config,
              }),
            ),
            'pi',
          );
          rpc = client;
          const selection = await client.call('set_model', { provider: 'tidehand', modelId: input.modelId });
          if (selection.id !== input.modelId || selection.provider !== 'tidehand')
            throw new HostError('MODEL_NOT_FOUND');
          await client.call('set_auto_retry', { enabled: enablePiAutoRetry });
          if (enableAutoCompaction) {
            await client.call('set_auto_compaction', { enabled: true }).catch(() => {});
          } else {
            await client.call('set_auto_compaction', { enabled: false });
          }
          if (effectiveEffort) {
            await client.call('set_thinking_level', { level: effectiveEffort });
          }

          const toolPreparing = createRuntimeToolPreparingTracker(input.onEvent, () => activeComplete?.touch());
          const complete = completion<RuntimeOutput>(input.signal, () => {
            toolPreparing.clear();
            void client.call('abort').catch(() => {});
          });
          activeComplete = complete;
          let activeToolStarts = 0;
          let activeToolEnds = 0;
          const activeLogContext = getLogContext();
          client.disconnect = (err) => {
            toolPreparing.clear();
            const unsettledTools = Math.max(0, activeToolStarts - activeToolEnds);
            if (unsettledTools > 0 && !input.signal.aborted) {
              piLogger.warn(
                'Pi process exited unexpectedly during tool execution',
                { unsettledTools, code: err.code },
                activeLogContext,
              );
              complete.reject(attachPiErrorPhase(err, 'tool_execution'));
              return;
            }
            complete.reject(err);
          };
          let settled = false;
          let repetitionStopped = false;
          let repetitionChannel: 'text' | 'thinking' | undefined;
          let awaitingAutoRetry = false;
          let pendingAutoRetryDecision = false;
          const textRepetitionWatch = new RunawayRepetitionWatch();
          const thinkingRepetitionWatch = new RunawayRepetitionWatch();
          const stopOnRunawayRepetition = (channel: 'text' | 'thinking') => {
            if (settled || repetitionStopped) return;
            repetitionStopped = true;
            repetitionChannel = channel;
            settled = true;
            toolPreparing.clear();
            piLogger.warn(
              'Detected runaway periodic repetition in Pi stream; aborting turn',
              { modelId: input.modelId, channel },
              activeLogContext,
            );
            void client.call('abort').catch(() => {});
            complete.reject(
              new RunError('MODEL_REPETITION_LOOP_DETECTED', 'failed', false, {
                reason: 'MODEL_REPETITION_LOOP_DETECTED',
                channel,
              }),
            );
          };
          const exposedToolNames = new Set<string>();
          for (const binding of resolvePiToolBindings(input.tools)) {
            exposedToolNames.add(binding.tool.name);
            exposedToolNames.add(binding.exposedName);
          }
          let text = '';
          let lastArchivedText = '';
          let needsParagraphBreak = false;
          let failed = false;
          let assistantErrorMessage: string | undefined;
          let lastAssistantStopReason: string | undefined;
          let finalTurnHasThinking = false;
          let finalTurnHasToolCall = false;
          let finalTurnHasText = false;
          const emitFilteredChunk = (raw: string) => {
            if (!raw) return;
            let chunk = raw;
            if (needsParagraphBreak && chunk.length > 0) {
              if (!text.endsWith('\n') && !chunk.startsWith('\n')) {
                chunk = `\n\n${chunk}`;
              }
              needsParagraphBreak = false;
            }
            text += chunk;
            if (chunk.trim().length > 0) finalTurnHasText = true;
            input.delta(chunk);
          };
          const leakFilter = createLeakedToolMarkupStreamFilter({
            exposedToolNames,
            onRecoveredCard: (block) => {
              input.recordUiBlock?.(block);
            },
            onStripped: (ev) => {
              piLogger.warn(
                'Stripped leaked raw tool markup from assistant stream',
                {
                  modelId: input.modelId,
                  toolName: ev.toolName,
                  bytesStripped: ev.bytesStripped,
                  recoveredCard: ev.recoveredCard,
                },
                activeLogContext,
              );
            },
          });
          const flushLeakFilter = () => {
            const flushed = leakFilter.flush();
            if (flushed) emitFilteredChunk(flushed);
          };
          let finalAssistantOutputLimit: OutputLimitDetails | undefined;
          let fallbackUsage: RunUsage | undefined;
          let fallbackUsageSeq = 0;
          const nativeCompactions: NativeMidTurnCompaction[] = [];
          let directAccepted = false;
          const settleTurn = () => {
            if (settled) return;
            settled = true;
            toolPreparing.clear();
            if (repetitionStopped) {
              complete.reject(
                new RunError('MODEL_REPETITION_LOOP_DETECTED', 'failed', false, {
                  reason: 'MODEL_REPETITION_LOOP_DETECTED',
                  ...(repetitionChannel ? { channel: repetitionChannel } : {}),
                }),
              );
              return;
            }
            const errorDetails = mergePiErrorDetails(proxy.errorDetail(), assistantErrorMessage);
            if (proxy.error() === 'EXECUTION_UNKNOWN') {
              complete.reject(new HostError('EXECUTION_UNKNOWN', errorDetails));
            } else if (input.signal.aborted) {
              complete.reject(new RunError('EXECUTION_CANCELLED', 'cancelled'));
            } else if (proxy.rejectedBeforeExecution()) {
              complete.reject(new RunError(proxy.error() ?? 'MODEL_PROVIDER_FAILED', 'unexecuted', true, errorDetails));
            } else if (proxy.error() || failed) {
              const code =
                proxy.error() ??
                (directSdkMode
                  ? classifyDirectSdkErrorCode(assistantErrorMessage)
                  : assistantErrorMessage && isContextOverflowErrorMessage(assistantErrorMessage)
                    ? 'MODEL_CONTEXT_OVERFLOW'
                    : assistantErrorMessage && isContentFilteredErrorMessage(assistantErrorMessage)
                      ? 'MODEL_CONTENT_FILTERED'
                      : assistantErrorMessage &&
                          /\b(timed?\s*out|timeout|headers\s*timeout)\b/iu.test(assistantErrorMessage)
                        ? 'MODEL_PROTOCOL_TIMEOUT'
                        : 'MODEL_PROVIDER_FAILED');
              const enrichedErrorDetails =
                code === 'MODEL_CONTENT_FILTERED' && !errorDetails?.reason
                  ? { ...(errorDetails ?? {}), reason: 'CONTENT_FILTERED' }
                  : errorDetails;
              if (directSdkMode && !directAccepted) {
                complete.reject(
                  new RunError(code, 'unexecuted', code !== 'MODEL_CONTEXT_OVERFLOW', enrichedErrorDetails),
                );
              } else {
                complete.reject(new RunError(code, 'failed', false, enrichedErrorDetails));
              }
            } else if (!proxy.started()) {
              complete.reject(new RunError('MODEL_PROMPT_NOT_STARTED', 'unexecuted', true));
            } else if (lastAssistantStopReason === 'refusal' || lastAssistantStopReason === 'content_filter') {
              complete.reject(
                new RunError('MODEL_CONTENT_FILTERED', 'failed', false, {
                  ...(errorDetails ?? {}),
                  reason: 'CONTENT_FILTERED',
                }),
              );
            } else if (
              (lastAssistantStopReason === 'length' || lastAssistantStopReason === 'max_tokens') &&
              !finalTurnHasText
            ) {
              const outputLimit = parseOutputLimitDetails({
                ...(finalAssistantOutputLimit ?? {}),
                ...(finalTurnHasThinking && !finalTurnHasText ? { reasoningDominated: true } : {}),
              });
              complete.reject(
                new RunError('MODEL_OUTPUT_TRUNCATED', 'failed', false, {
                  ...(mergePiErrorDetails(
                    proxy.errorDetail(),
                    assistantErrorMessage ?? 'Model reached max output tokens before generating a visible reply',
                  ) ?? {}),
                  ...(outputLimit ? { outputLimit } : {}),
                }),
              );
            } else if (lastAssistantStopReason === 'aborted' && !input.signal.aborted) {
              const isContentFiltered = isContentFilteredErrorMessage(assistantErrorMessage);
              complete.reject(
                new RunError(isContentFiltered ? 'MODEL_CONTENT_FILTERED' : 'MODEL_PROVIDER_FAILED', 'failed', false, {
                  ...(mergePiErrorDetails(
                    proxy.errorDetail(),
                    assistantErrorMessage ?? 'Model response stream aborted unexpectedly',
                  ) ?? {}),
                  ...(isContentFiltered ? { reason: 'CONTENT_FILTERED' } : {}),
                }),
              );
            } else if (
              lastAssistantStopReason === undefined &&
              finalTurnHasThinking &&
              !finalTurnHasToolCall &&
              !finalTurnHasText
            ) {
              const outputLimit = parseOutputLimitDetails({
                ...(finalAssistantOutputLimit ?? {}),
                reasoningDominated: true,
              });
              complete.reject(
                new RunError('MODEL_OUTPUT_TRUNCATED', 'failed', false, {
                  ...(mergePiErrorDetails(
                    proxy.errorDetail(),
                    assistantErrorMessage ?? 'Model stream ended during reasoning without producing a reply',
                  ) ?? {}),
                  ...(outputLimit ? { outputLimit } : {}),
                }),
              );
            } else {
              flushLeakFilter();
              const usage = proxy.usage() ?? fallbackUsage;
              complete.resolve({
                text: text.trim().length > 0 ? text : lastArchivedText,
                handle,
                ...(usage ? { usage } : {}),
                ...(nativeCompactions.length > 0 ? { nativeCompactions } : {}),
              });
            }
          };
          const markDirectAccepted = () => {
            if (!directSdkMode || directAccepted) return;
            directAccepted = true;
            proxy.markStarted();
            try {
              input.sent();
              input.accepted();
            } catch (err) {
              complete.reject(err);
            }
          };
          client.notify = (event) => {
            complete.touch();
            if (event.type === 'auto_retry_start') {
              if (settled) return;
              const beginAutoRetry = () => {
                if (settled) return;
                if (!directSdkMode && !proxy.canTransientRetry()) {
                  // Fail fast without waiting for Pi's backoff whenever the proxy did not authorize
                  // a transient single-step retry (e.g. pre-execution 429/502 fallback or visible text already streamed).
                  void client.call('abort').catch(() => {});
                  settleTurn();
                  return;
                }
                awaitingAutoRetry = true;
                leakFilter.reset();
                textRepetitionWatch.reset();
                thinkingRepetitionWatch.reset();
                toolPreparing.clear();
                failed = false;
                assistantErrorMessage = undefined;
                lastAssistantStopReason = undefined;
                finalAssistantOutputLimit = undefined;
                finalTurnHasThinking = false;
                finalTurnHasToolCall = false;
                finalTurnHasText = false;
                const attempt = positiveFiniteNumber(event.attempt) ?? proxy.transientRetryCount() + 1;
                const maxAttempts = positiveFiniteNumber(event.maxAttempts) ?? MAX_TRANSIENT_STEP_RETRIES;
                const delayMs = positiveFiniteNumber(event.delayMs);
                input.onRetryProgress?.({
                  attempt,
                  maxAttempts,
                  ...(delayMs !== undefined ? { delayMs } : {}),
                  active: true,
                });
              };
              if (!directSdkMode && !proxy.canTransientRetry()) {
                pendingAutoRetryDecision = true;
                void proxy.waitInFlightSettled().finally(() => {
                  pendingAutoRetryDecision = false;
                  beginAutoRetry();
                });
                return;
              }
              beginAutoRetry();
              return;
            }
            if (event.type === 'auto_retry_end') {
              pendingAutoRetryDecision = false;
              awaitingAutoRetry = false;
              const attempt = positiveFiniteNumber(event.attempt) ?? proxy.transientRetryCount();
              input.onRetryProgress?.({
                attempt,
                maxAttempts: MAX_TRANSIENT_STEP_RETRIES,
                active: false,
              });
              if (event.success === true) {
                failed = false;
                assistantErrorMessage = undefined;
                return;
              }
              if (settled) return;
              const rawFinalErr = str(event.finalError);
              if (rawFinalErr) {
                assistantErrorMessage = redactText(rawFinalErr, { maxLength: 512 });
              }
              settleTurn();
              return;
            }
            if (event.type === 'compaction_start') {
              input.onEvent?.({ kind: 'compaction', phase: 'start' });
              proxy.setMidTurnCompacting(true);
              return;
            }
            if (event.type === 'compaction_end') {
              input.onEvent?.({ kind: 'compaction', phase: 'end' });
              if (event.aborted !== true && event.result && typeof event.result === 'object') {
                const res = record(event.result);
                const summary = str(res.summary)?.trim();
                if (summary) {
                  const beforeTokens = positiveFiniteNumber(res.tokensBefore);
                  const afterTokens = positiveFiniteNumber(res.estimatedTokensAfter);
                  const reason = str(event.reason);
                  nativeCompactions.push({
                    summary,
                    ...(beforeTokens !== undefined ? { beforeTokens } : {}),
                    ...(afterTokens !== undefined ? { afterTokens } : {}),
                    ...(reason ? { reason } : {}),
                  });
                  const recoveringOverflow =
                    event.willRetry === true &&
                    (reason === 'overflow' ||
                      proxy.error() === 'MODEL_CONTEXT_OVERFLOW' ||
                      Boolean(assistantErrorMessage && isContextOverflowErrorMessage(assistantErrorMessage)));
                  if (recoveringOverflow) {
                    failed = false;
                    assistantErrorMessage = undefined;
                    lastAssistantStopReason = undefined;
                    finalTurnHasThinking = false;
                    finalTurnHasToolCall = false;
                    finalTurnHasText = false;
                  }
                  proxy.applyMidTurnCompaction(summary, { clearOverflowError: recoveringOverflow });
                }
              }
              proxy.setMidTurnCompacting(false);
              return;
            }
            const endMessage = event.type === 'message_end' ? record(event.message) : undefined;
            if (
              directSdkMode &&
              !directAccepted &&
              (event.type === 'message_update' ||
                event.type === 'tool_execution_start' ||
                (endMessage !== undefined &&
                  endMessage.role === 'assistant' &&
                  endMessage.stopReason !== 'error' &&
                  endMessage.stopReason !== 'aborted'))
            ) {
              markDirectAccepted();
            }
            if (event.type === 'message_start') {
              const startMessage = record(event.message);
              if (!startMessage.role || startMessage.role === 'assistant') {
                textRepetitionWatch.reset();
                thinkingRepetitionWatch.reset();
                toolPreparing.clear();
                input.onEvent?.({ kind: 'assistant_turn_start' });
                if (text.trim().length > 0) {
                  needsParagraphBreak = true;
                }
                lastAssistantStopReason = undefined;
                finalAssistantOutputLimit = undefined;
                finalTurnHasThinking = false;
                finalTurnHasToolCall = false;
                finalTurnHasText = false;
              }
            }
            if (event.type === 'tool_execution_start') {
              activeToolStarts += 1;
              toolPreparing.clear();
              flushLeakFilter();
              finalTurnHasToolCall = true;
              const startedToolName = str(event.toolName);
              const startedToolArgs = record(event.args);
              if (
                shouldPreserveProseBeforeTool({
                  toolName: startedToolName,
                  input: startedToolArgs,
                  text,
                })
              ) {
                if (text.trim().length > 0) {
                  needsParagraphBreak = true;
                }
              } else if (text.trim().length > 0) {
                lastArchivedText = text;
                text = '';
                needsParagraphBreak = false;
                input.archiveInterimText?.();
              }
            }
            if (event.type === 'tool_execution_end') {
              activeToolEnds += 1;
            }
            const update = record(event.assistantMessageEvent);
            if (event.type === 'message_update' && update.type === 'toolcall_start') {
              toolPreparing.start(resolvePiToolCallName(update));
              return;
            }
            if (event.type === 'message_update' && update.type === 'toolcall_delta') {
              toolPreparing.delta(typeof update.delta === 'string' ? update.delta : undefined);
              return;
            }
            if (event.type === 'message_update' && update.type === 'text_delta' && typeof update.delta === 'string') {
              toolPreparing.clear();
              emitFilteredChunk(leakFilter.push(update.delta));
              if (textRepetitionWatch.feed(update.delta)) {
                stopOnRunawayRepetition('text');
              }
            }
            if (
              event.type === 'message_update' &&
              update.type === 'thinking_delta' &&
              typeof update.delta === 'string'
            ) {
              toolPreparing.clear();
              if (update.delta.length > 0) finalTurnHasThinking = true;
              input.reasoningDelta?.(update.delta);
              if (thinkingRepetitionWatch.feed(update.delta)) {
                stopOnRunawayRepetition('thinking');
              }
            }
            if (event.type === 'message_end') {
              const message = record(event.message);
              if (message.role === 'assistant') {
                textRepetitionWatch.reset();
                thinkingRepetitionWatch.reset();
                flushLeakFilter();
                const stopReason = str(message.stopReason);
                if (stopReason === 'error' || stopReason === 'aborted' || stopReason === 'stop') {
                  toolPreparing.clear();
                }
                lastAssistantStopReason = stopReason;
                if (stopReason === 'error') {
                  failed = true;
                }
                if (
                  stopReason === 'error' ||
                  stopReason === 'aborted' ||
                  stopReason === 'length' ||
                  stopReason === 'max_tokens' ||
                  stopReason === 'refusal' ||
                  stopReason === 'content_filter'
                ) {
                  const rawErr = str(message.errorMessage);
                  if (rawErr) {
                    assistantErrorMessage = redactText(rawErr, { maxLength: 512 });
                  }
                }
              }
              if (message.usage) {
                const parsed = normalizeGenericUsage(message.usage);
                if (parsed) {
                  fallbackUsage = mergeRunUsage(fallbackUsage, parsed);
                  const proxyStepUsage = !directSdkMode ? proxy.lastStepUsage() : undefined;
                  if (directSdkMode) {
                    input.reportUsage?.(parsed, { mode: 'step', receiptId: `pi-direct:${++fallbackUsageSeq}` });
                  } else if (!proxyStepUsage) {
                    const stepSeq = proxy.currentStepSeq();
                    const receiptId = stepSeq > 0 ? `pi-step:${stepSeq}` : `pi-msg:${++fallbackUsageSeq}`;
                    input.reportUsage?.(parsed, { mode: 'step', receiptId });
                  }
                  if (message.role === 'assistant') {
                    const outTokens = parsed.outputTokens ?? proxyStepUsage?.outputTokens ?? 0;
                    const reasonTokens = parsed.reasoningTokens ?? proxyStepUsage?.reasoningTokens ?? 0;
                    const totalOut = outTokens + reasonTokens;
                    finalAssistantOutputLimit = parseOutputLimitDetails({
                      outputTokens: totalOut > 0 ? totalOut : undefined,
                      reasoningTokens: reasonTokens > 0 ? reasonTokens : undefined,
                      ...(reasonTokens > 0 && outTokens === 0 ? { reasoningDominated: true } : {}),
                    });
                  }
                }
              } else if (message.role === 'assistant' && !directSdkMode) {
                const proxyStepUsage = proxy.lastStepUsage();
                if (proxyStepUsage) {
                  const outTokens = proxyStepUsage.outputTokens ?? 0;
                  const reasonTokens = proxyStepUsage.reasoningTokens ?? 0;
                  const totalOut = outTokens + reasonTokens;
                  finalAssistantOutputLimit = parseOutputLimitDetails({
                    outputTokens: totalOut > 0 ? totalOut : undefined,
                    reasoningTokens: reasonTokens > 0 ? reasonTokens : undefined,
                    ...(reasonTokens > 0 && outTokens === 0 ? { reasoningDominated: true } : {}),
                  });
                }
              }
            }
            if (event.type === 'agent_settled') {
              if (settled || awaitingAutoRetry || pendingAutoRetryDecision) return;
              settleTurn();
            }
          };
          try {
            if (input.signal.aborted) throw new RunError('EXECUTION_CANCELLED', 'cancelled');
            input.onSteerReady?.(async (steered) => {
              if (input.signal.aborted) return false;
              const revokeSteer = proxy.authorizeSteer(steered.content);
              if (!revokeSteer) return false;
              try {
                toolPreparing.clear();
                await client.call('steer', { message: steered.content });
                return true;
              } catch {
                revokeSteer();
                return false;
              }
            });
            // TideHand's piProxy replaces Pi's placeholder prompt with input.messages for proxied
            // protocols; direct cloud SDK protocols (Bedrock / Vertex) receive the formatted prompt
            // directly while still bridging all host tools through piProxy's /tool endpoint.
            const promptMessage = directSdkMode
              ? buildDirectSdkPrompt(input.messages, resumedPersistedSession)
              : '[tidehand-turn]';
            await client.call('prompt', { message: promptMessage }).then((result) => {
              if (result.disposition === 'handled' && !proxy.started()) {
                complete.reject(new RunError('MODEL_PROMPT_NOT_STARTED', 'unexecuted', true));
              }
            });
            return await complete.promise.catch((err) => {
              toolPreparing.clear();
              if (!proxy.hasUnconfirmedSideEffect() && !proxy.hasEmittedServerToolUse()) {
                attachStepRelaySnapshot(err, proxy.stepRelaySnapshot());
              }
              throw err;
            });
          } finally {
            toolPreparing.dispose();
            input.onSteerReady?.(undefined);
            complete.clear();
          }
        } finally {
          rpc?.close();
          proxy.close();
        }
      });
    },
    async compactSession(input): Promise<NativeCompactionResult> {
      if (!/^[0-9a-f-]{36}$/u.test(input.handle) || !/^[0-9a-f-]{36}$/u.test(input.connection.id)) {
        return { status: 'session_missing', reason: 'invalid_handle' };
      }
      const destination = input.endpoint ?? input.connection.baseUrl;
      if (!destination) {
        return { status: 'failed', reason: 'invalid_model_destination' };
      }
      const ownedDir = join(root, input.connection.id, String(input.connection.identityEpoch), input.handle);
      const historyDir = join(ownedDir, 'history');
      const workDir = join(ownedDir, 'work');
      if (!(await hasPiSessionJsonl(historyDir))) {
        return { status: 'session_missing', reason: 'pi_session_missing' };
      }
      const protocol = modelProtocol(input.protocol ?? input.connection.protocol);
      const directSdkMode = DIRECT_SDK_PROTOCOLS.has(protocol);
      return workspace(async (dir) => {
        let compactProxy: Awaited<ReturnType<typeof createPiCompactProxy>> | undefined;
        let rpc: ProtocolClient | undefined;
        let onAbort: (() => void) | undefined;
        try {
          const executable = await resolveExecutable(input.connection.executable, 'pi', input.signal);
          if (input.signal.aborted) return { status: 'failed', reason: 'aborted' };
          let lastActivityAt = Date.now();
          if (!directSdkMode) {
            compactProxy = await createPiCompactProxy(input, {
              onActivity: () => {
                lastActivityAt = Date.now();
              },
            });
          }
          void lastActivityAt;
          const config = join(dir, 'pi');
          await mkdir(config, { mode: 0o700 });
          await mkdir(workDir, { recursive: true, mode: 0o700 });
          const compat = resolveProviderCompat({
            presetId: input.connection.presetId,
            baseUrl: destination,
            modelId: input.modelId,
            protocol,
          });
          const effectiveMaxTokens = compat.maxOutputTokensCap
            ? Math.min(input.maxOutput ?? DEFAULT_MODEL_MAX_OUTPUT, compat.maxOutputTokensCap)
            : (input.maxOutput ?? DEFAULT_MODEL_MAX_OUTPUT);
          await writeFile(
            join(config, 'models.json'),
            JSON.stringify({
              providers: {
                tidehand: {
                  baseUrl: directSdkMode ? destination : compactProxy!.baseUrl,
                  api: protocol === 'openai-chat' ? 'openai-completions' : protocol,
                  apiKey: directSdkMode ? 'tidehand-cloud-sdk' : 'tidehand-local-gateway',
                  models: [
                    {
                      id: input.modelId,
                      name: input.modelId,
                      type: 'chat',
                      input: ['text'],
                      reasoning: false,
                      contextWindow: input.contextWindow ?? DEFAULT_MODEL_CONTEXT_WINDOW,
                      maxTokens: effectiveMaxTokens,
                      compat: {
                        maxTokensField: compat.maxTokensField,
                        supportsReasoningEffort: compat.supportsReasoningEffort,
                        requiresReasoningContentOnAssistantMessages: compat.requiresReasoningContentOnAssistantMessages,
                        ...(compat.forceAdaptiveThinking ? { forceAdaptiveThinking: true } : {}),
                      },
                      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                    },
                  ],
                },
              },
            }),
            { mode: 0o600 },
          );
          const args = [...piRpcArguments, '--session-dir', historyDir, '--session-id', input.handle];
          const proxyEnv = await buildModelProxyEnv({
            targetUrl: destination,
          });
          const cloudSdkEnv = buildCloudSdkEnv(protocol, destination, input.credentials);
          const client = new ProtocolClient(
            processes.start(
              executable,
              args,
              workDir,
              processEnv(dir, executable, {
                ...proxyEnv,
                ...cloudSdkEnv,
                ...(input.credentials.envVars ?? {}),
                PI_CODING_AGENT_DIR: config,
              }),
            ),
            'pi',
          );
          rpc = client;

          let eventSummary: string | undefined;
          let eventAfterTokens: number | undefined;
          client.notify = (event) => {
            if (event.type !== 'compaction_end') return;
            const res = record(event.result);
            const sum = str(res.summary)?.trim();
            if (sum) eventSummary = sum;
            const est = positiveFiniteNumber(res.estimatedTokensAfter);
            if (est !== undefined) eventAfterTokens = est;
          };

          let abortReject: ((err: Error) => void) | undefined;
          const abortPromise = new Promise<never>((_resolve, reject) => {
            abortReject = reject;
          });
          void abortPromise.catch(() => {});
          onAbort = () => {
            void client.call('abort').catch(() => {});
            abortReject?.(new HostError('EXECUTION_CANCELLED'));
          };
          input.signal.addEventListener('abort', onAbort, { once: true });
          if (input.signal.aborted) return { status: 'failed', reason: 'aborted' };

          const selection = await Promise.race([
            client.call('set_model', { provider: 'tidehand', modelId: input.modelId }),
            abortPromise,
          ]);
          if (selection.id !== input.modelId || selection.provider !== 'tidehand') {
            return { status: 'failed', reason: 'model_not_found' };
          }
          await Promise.race([client.call('set_auto_retry', { enabled: false }), abortPromise]);
          await Promise.race([client.call('set_auto_compaction', { enabled: false }), abortPromise]);

          const compactParams: Data = input.instructions?.trim()
            ? { customInstructions: input.instructions.trim() }
            : {};
          const compactResult = await Promise.race([
            client.call('compact', compactParams, PI_COMPACT_RPC_TIMEOUT_MS),
            abortPromise,
          ]);

          const summary = str(compactResult.summary)?.trim() || eventSummary;
          if (!summary) {
            return { status: 'failed', reason: 'empty_summary' };
          }
          const resultAfterTokens = positiveFiniteNumber(compactResult.estimatedTokensAfter) ?? eventAfterTokens;
          let statsAfterTokens: number | undefined;
          if (!input.signal.aborted) {
            try {
              const stats = await Promise.race([
                client.call('get_session_stats', {}, PI_SESSION_STATS_TIMEOUT_MS),
                abortPromise,
              ]);
              const contextUsage = record(stats.contextUsage);
              statsAfterTokens = positiveFiniteNumber(contextUsage.tokens);
            } catch {
              // Best-effort post-compaction stats probe; fall back to compactResult.estimatedTokensAfter.
            }
          }
          const postTokens = statsAfterTokens ?? resultAfterTokens;
          return {
            status: 'compacted',
            summary,
            updatedHandle: input.handle,
            ...(postTokens !== undefined ? { usage: { contextTokens: postTokens } } : {}),
          };
        } catch (error) {
          if (input.signal.aborted || (error instanceof HostError && error.code === 'EXECUTION_CANCELLED')) {
            return { status: 'failed', reason: 'aborted' };
          }
          const message =
            error instanceof ProtocolError
              ? (error.protocolMessage ?? error.message)
              : error instanceof Error
                ? error.message
                : String(error);
          if (PI_COMPACT_NOOP_RE.test(message)) {
            return { status: 'unsupported', reason: 'nothing_to_compact' };
          }
          return {
            status: 'failed',
            reason: redactText(compactProxy?.error() ?? message, { maxLength: 256 }),
          };
        } finally {
          if (onAbort) input.signal.removeEventListener('abort', onAbort);
          rpc?.close();
          compactProxy?.close();
        }
      });
    },
  };
}
