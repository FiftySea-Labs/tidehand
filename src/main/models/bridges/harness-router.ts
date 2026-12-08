import { HostError, type NativeCompactionResult } from '../../../shared/host';
import { modelProtocol, type ModelProtocol } from '../../../shared/provider-presets';
import { isMagpiePreset, resolveMagpieProtocolBaseUrl } from '../magpie';
import type { ExecutionHarness, Kind, Runtime, RuntimeCompactionInput, RuntimeInput, RuntimeOutput } from '../types';
import { startAnthropicCompatBridge, type LoopbackBridgeHandle } from './anthropic-compat-bridge';
import { startCodexCompatBridge } from './codex-compat-bridge';

const CLAUDE_BRIDGE_PROTOCOLS: ReadonlySet<ModelProtocol> = new Set([
  'anthropic-messages',
  'openai-chat',
  'openai-responses',
  'azure-openai-responses',
  'mistral-conversations',
  'google-generative-ai',
]);

const CODEX_BRIDGE_PROTOCOLS: ReadonlySet<ModelProtocol> = new Set([
  'openai-responses',
  'azure-openai-responses',
  'openai-chat',
  'anthropic-messages',
  'mistral-conversations',
]);

const MAX_GEMINI_SIGNATURE_SESSIONS = 128;
const MAX_GEMINI_SIGNATURES_PER_SESSION = 256;
const geminiThoughtSignatureCache = new Map<string, Map<string, string>>();

function geminiSignatureCacheKey(connectionId: string, sessionHandle: string): string {
  return `${connectionId}:${sessionHandle}`;
}

export function getGeminiThoughtSignatures(connectionId: string, sessionHandle?: string): Map<string, string> {
  if (!sessionHandle) return new Map<string, string>();
  const key = geminiSignatureCacheKey(connectionId, sessionHandle);
  const existing = geminiThoughtSignatureCache.get(key);
  if (existing) {
    // Refresh LRU position.
    geminiThoughtSignatureCache.delete(key);
    geminiThoughtSignatureCache.set(key, existing);
    return existing;
  }
  if (geminiThoughtSignatureCache.size >= MAX_GEMINI_SIGNATURE_SESSIONS) {
    const oldest = geminiThoughtSignatureCache.keys().next().value;
    if (oldest !== undefined) geminiThoughtSignatureCache.delete(oldest);
  }
  const fresh = new Map<string, string>();
  geminiThoughtSignatureCache.set(key, fresh);
  return fresh;
}

function persistGeminiThoughtSignatures(
  connectionId: string,
  sessionHandle: string | undefined,
  signatures: Map<string, string>,
): void {
  if (!sessionHandle || signatures.size === 0) return;
  const target = getGeminiThoughtSignatures(connectionId, sessionHandle);
  if (target === signatures) return;
  for (const [callId, sig] of signatures.entries()) {
    if (target.size >= MAX_GEMINI_SIGNATURES_PER_SESSION && !target.has(callId)) {
      const oldest = target.keys().next().value;
      if (oldest !== undefined) target.delete(oldest);
    }
    target.set(callId, sig);
  }
}

export function isExecutionHarnessSupportedForProtocol(harness: ExecutionHarness, protocol: ModelProtocol): boolean {
  if (harness === 'pi') return true;
  if (harness === 'claude') return CLAUDE_BRIDGE_PROTOCOLS.has(protocol);
  if (harness === 'codex') return CODEX_BRIDGE_PROTOCOLS.has(protocol);
  return false;
}

export function executionHarnessField(
  kind: Kind,
  requested: unknown,
  previous?: ExecutionHarness,
  protocol?: ModelProtocol,
): { executionHarness: ExecutionHarness } | Record<string, never> {
  if (kind !== 'pi') return {};
  if (requested === 'claude' || requested === 'codex') {
    if (protocol && !isExecutionHarnessSupportedForProtocol(requested, protocol)) {
      throw new HostError('MODEL_PROTOCOL_UNAVAILABLE', {
        executionHarness: requested,
        protocol,
      });
    }
    return { executionHarness: requested };
  }
  if (requested === 'pi' || requested === '') return {};
  if (previous) {
    if (protocol && !isExecutionHarnessSupportedForProtocol(previous, protocol)) {
      return {};
    }
    return { executionHarness: previous };
  }
  return {};
}

/**
 * Executes a `pi` third-party API/OAuth connection through a selected CLI harness
 * (`claude` or `codex`) backed by an ephemeral 127.0.0.1 loopback compatibility bridge.
 * Real credentials never leave the main process and the bridge tears down unconditionally.
 */
export async function runWithExecutionHarnessBridge(
  runtimes: Record<Kind, Runtime>,
  input: RuntimeInput,
): Promise<RuntimeOutput> {
  const targetHarness = input.connection.executionHarness;
  if (input.connection.kind !== 'pi' || (targetHarness !== 'claude' && targetHarness !== 'codex')) {
    return runtimes[input.connection.kind].run(input);
  }

  let bridge: LoopbackBridgeHandle | undefined;
  const isMagpie = isMagpiePreset(input.connection.presetId);
  const rawBaseUrl = input.endpoint ?? input.connection.baseUrl;
  try {
    if (targetHarness === 'claude') {
      const endpointOverride =
        isMagpie && rawBaseUrl ? resolveMagpieProtocolBaseUrl(rawBaseUrl, 'anthropic-messages') : input.endpoint;
      const protocolOverride = isMagpie ? 'anthropic-messages' : input.protocol;
      const resolvedProtocol = modelProtocol(protocolOverride ?? input.connection.protocol);
      if (!isExecutionHarnessSupportedForProtocol(targetHarness, resolvedProtocol)) {
        throw new HostError('MODEL_PROTOCOL_UNAVAILABLE', {
          executionHarness: targetHarness,
          protocol: resolvedProtocol,
        });
      }
      const geminiThoughtSignatures =
        resolvedProtocol === 'google-generative-ai'
          ? getGeminiThoughtSignatures(input.connection.id, input.handle)
          : undefined;
      bridge = await startAnthropicCompatBridge({
        connection: input.connection,
        credentials: input.credentials,
        refreshCredentials: input.refreshCredentials,
        modelId: input.modelId,
        endpointOverride,
        protocolOverride,
        geminiThoughtSignatures,
        signal: input.signal,
      });
      const output = await runtimes.claude.run({
        ...input,
        connection: {
          ...input.connection,
          kind: 'claude',
          authMode: 'api-key',
          executable: undefined,
        },
        credentials: {
          apiKey: bridge.token,
        },
        loopbackBridge: {
          baseUrl: bridge.baseUrl,
          token: bridge.token,
        },
      });
      if (geminiThoughtSignatures && output.handle) {
        persistGeminiThoughtSignatures(input.connection.id, output.handle, geminiThoughtSignatures);
      }
      return output;
    }

    const endpointOverride =
      isMagpie && rawBaseUrl ? resolveMagpieProtocolBaseUrl(rawBaseUrl, 'openai-responses') : input.endpoint;
    const protocolOverride = isMagpie ? 'openai-responses' : input.protocol;
    const resolvedProtocol = modelProtocol(protocolOverride ?? input.connection.protocol);
    if (!isExecutionHarnessSupportedForProtocol(targetHarness, resolvedProtocol)) {
      throw new HostError('MODEL_PROTOCOL_UNAVAILABLE', {
        executionHarness: targetHarness,
        protocol: resolvedProtocol,
      });
    }
    bridge = await startCodexCompatBridge({
      connection: input.connection,
      credentials: input.credentials,
      refreshCredentials: input.refreshCredentials,
      modelId: input.modelId,
      endpointOverride,
      protocolOverride,
      signal: input.signal,
    });
    return await runtimes.codex.run({
      ...input,
      connection: {
        ...input.connection,
        kind: 'codex',
        authMode: 'api-key',
        executable: undefined,
      },
      credentials: {},
      loopbackBridge: {
        baseUrl: bridge.baseUrl,
        token: bridge.token,
      },
    });
  } finally {
    await bridge?.close();
  }
}

/**
 * Compacts a native session owned by a `pi` connection executing through a bridged
 * CLI harness (`claude` or `codex`), spinning up an ephemeral loopback bridge for the
 * compaction RPC and tearing it down unconditionally.
 */
export async function compactWithExecutionHarnessBridge(
  runtimes: Record<Kind, Runtime>,
  input: RuntimeCompactionInput,
): Promise<NativeCompactionResult> {
  const targetHarness = input.connection.executionHarness;
  if (input.connection.kind !== 'pi' || (targetHarness !== 'claude' && targetHarness !== 'codex')) {
    const runtime = runtimes[input.connection.kind];
    if (!runtime?.compactSession) {
      return { status: 'unsupported', reason: `runtime_${input.connection.kind}_no_native_compaction` };
    }
    return runtime.compactSession(input);
  }

  const targetRuntime = runtimes[targetHarness];
  if (!targetRuntime?.compactSession) {
    return { status: 'unsupported', reason: `runtime_${targetHarness}_no_native_compaction` };
  }

  let bridge: LoopbackBridgeHandle | undefined;
  const isMagpie = isMagpiePreset(input.connection.presetId);
  const rawBaseUrl = input.endpoint ?? input.connection.baseUrl;
  try {
    if (targetHarness === 'claude') {
      const endpointOverride =
        isMagpie && rawBaseUrl ? resolveMagpieProtocolBaseUrl(rawBaseUrl, 'anthropic-messages') : input.endpoint;
      const protocolOverride = isMagpie ? 'anthropic-messages' : input.protocol;
      const resolvedProtocol = modelProtocol(protocolOverride ?? input.connection.protocol);
      if (!isExecutionHarnessSupportedForProtocol(targetHarness, resolvedProtocol)) {
        throw new HostError('MODEL_PROTOCOL_UNAVAILABLE', {
          executionHarness: targetHarness,
          protocol: resolvedProtocol,
        });
      }
      const geminiThoughtSignatures =
        resolvedProtocol === 'google-generative-ai'
          ? getGeminiThoughtSignatures(input.connection.id, input.handle)
          : undefined;
      bridge = await startAnthropicCompatBridge({
        connection: input.connection,
        credentials: input.credentials,
        refreshCredentials: input.refreshCredentials,
        modelId: input.modelId,
        endpointOverride,
        protocolOverride,
        geminiThoughtSignatures,
        signal: input.signal,
      });
      const result = await targetRuntime.compactSession({
        ...input,
        connection: {
          ...input.connection,
          kind: 'claude',
          authMode: 'api-key',
          executable: undefined,
        },
        credentials: {
          apiKey: bridge.token,
        },
        loopbackBridge: {
          baseUrl: bridge.baseUrl,
          token: bridge.token,
        },
      });
      if (geminiThoughtSignatures && result.status === 'compacted' && result.updatedHandle) {
        persistGeminiThoughtSignatures(input.connection.id, result.updatedHandle, geminiThoughtSignatures);
      }
      return result;
    }

    const endpointOverride =
      isMagpie && rawBaseUrl ? resolveMagpieProtocolBaseUrl(rawBaseUrl, 'openai-responses') : input.endpoint;
    const protocolOverride = isMagpie ? 'openai-responses' : input.protocol;
    const resolvedProtocol = modelProtocol(protocolOverride ?? input.connection.protocol);
    if (!isExecutionHarnessSupportedForProtocol(targetHarness, resolvedProtocol)) {
      throw new HostError('MODEL_PROTOCOL_UNAVAILABLE', {
        executionHarness: targetHarness,
        protocol: resolvedProtocol,
      });
    }
    bridge = await startCodexCompatBridge({
      connection: input.connection,
      credentials: input.credentials,
      refreshCredentials: input.refreshCredentials,
      modelId: input.modelId,
      endpointOverride,
      protocolOverride,
      signal: input.signal,
    });
    return await targetRuntime.compactSession({
      ...input,
      connection: {
        ...input.connection,
        kind: 'codex',
        authMode: 'api-key',
        executable: undefined,
      },
      credentials: {},
      loopbackBridge: {
        baseUrl: bridge.baseUrl,
        token: bridge.token,
      },
    });
  } finally {
    await bridge?.close();
  }
}
