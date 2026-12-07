import { isMagpiePreset, resolveMagpieProtocolBaseUrl } from '../magpie';
import type { ExecutionHarness, Kind, Runtime, RuntimeInput, RuntimeOutput } from '../types';
import { startAnthropicCompatBridge, type LoopbackBridgeHandle } from './anthropic-compat-bridge';
import { startCodexCompatBridge } from './codex-compat-bridge';

export function executionHarnessField(
  kind: Kind,
  requested: unknown,
  previous?: ExecutionHarness,
): { executionHarness: ExecutionHarness } | Record<string, never> {
  if (kind !== 'pi') return {};
  if (requested === 'claude' || requested === 'codex') return { executionHarness: requested };
  if (requested === 'pi' || requested === '') return {};
  return previous ? { executionHarness: previous } : {};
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
      bridge = await startAnthropicCompatBridge({
        connection: input.connection,
        credentials: input.credentials,
        modelId: input.modelId,
        endpointOverride,
        protocolOverride,
        signal: input.signal,
      });
      return await runtimes.claude.run({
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
    }

    const endpointOverride =
      isMagpie && rawBaseUrl ? resolveMagpieProtocolBaseUrl(rawBaseUrl, 'openai-responses') : input.endpoint;
    const protocolOverride = isMagpie ? 'openai-responses' : input.protocol;
    bridge = await startCodexCompatBridge({
      connection: input.connection,
      credentials: input.credentials,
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
