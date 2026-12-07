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
  try {
    if (targetHarness === 'claude') {
      bridge = await startAnthropicCompatBridge({
        connection: input.connection,
        credentials: input.credentials,
        modelId: input.modelId,
        endpointOverride: input.endpoint,
        protocolOverride: input.protocol,
        signal: input.signal,
      });
      return await runtimes.claude.run({
        ...input,
        connection: {
          ...input.connection,
          kind: 'claude',
          authMode: 'api-key',
        },
        credentials: {
          apiKey: bridge.token,
          envVars: {
            ...(input.credentials.envVars ?? {}),
            TIDEHAND_CLAUDE_BRIDGE_URL: bridge.baseUrl,
            ANTHROPIC_BASE_URL: bridge.baseUrl,
            ANTHROPIC_API_KEY: bridge.token,
          },
        },
      });
    }

    bridge = await startCodexCompatBridge({
      connection: input.connection,
      credentials: input.credentials,
      modelId: input.modelId,
      endpointOverride: input.endpoint,
      protocolOverride: input.protocol,
      signal: input.signal,
    });
    return await runtimes.codex.run({
      ...input,
      connection: {
        ...input.connection,
        kind: 'codex',
        authMode: 'api-key',
      },
      credentials: {
        envVars: {
          ...(input.credentials.envVars ?? {}),
          TIDEHAND_CODEX_BRIDGE_URL: bridge.baseUrl,
          TIDEHAND_CODEX_BRIDGE_TOKEN: bridge.token,
        },
      },
    });
  } finally {
    await bridge?.close();
  }
}
