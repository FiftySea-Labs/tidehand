import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { HostError, type Data } from '../../shared/host';
import { normalizeGenericUsage } from '../usage/normalize';
import { createControlledToolBridge, isControlledBridgeTool, wrapPromptEnvelope } from './acp-bridge';
import {
  completion,
  DEFAULT_MAX_RUN_TIMEOUT_MS,
  executablePath,
  processEnv,
  ProtocolClient,
  workspace,
  type ChildProcesses,
} from './process';
import {
  asText,
  record,
  RunError,
  str,
  validModelId,
  type Connection,
  type ListedModel,
  type PluginCapabilities,
  type Runtime,
  type RuntimeOutput,
} from './types';

export type AcpPluginManifest = {
  pluginId: string;
  engineId: string;
  name: string;
  command: string;
  args: string[];
  capabilities: PluginCapabilities;
  models: ListedModel[];
};

/**
 * Builds the canonical standalone ACP plugin engine identifier
 * using the `acp-plugin:<pluginId>:<engineId>` convention.
 */
export function pluginEngineId(pluginId: string, engineId: string): string {
  return `acp-plugin:${pluginId}:${engineId}`;
}

/**
 * Validates and normalizes a local standalone ACP plugin engine manifest.
 * Strictly rejects non-ACP protocols, remote URLs, or invalid command shapes.
 */
export function parseAcpPluginManifest(raw: Data): AcpPluginManifest {
  const protocol = raw.protocol ?? 'acp';
  if (protocol !== 'acp') throw new HostError('MODEL_ACP_PROTOCOL_UNSUPPORTED');
  const plugin = asText(raw.pluginId, 64);
  const engine = asText(raw.engineId, 64);
  if (!/^[a-z0-9._-]+$/iu.test(plugin) || !/^[a-z0-9._-]+$/iu.test(engine)) {
    throw new HostError('INVALID_MODEL_INPUT');
  }
  const name = asText(raw.name, 128);
  const command = asText(raw.command, 1_024);
  if (!isAbsolute(command)) throw new HostError('MODEL_RUNTIME_PATH_REQUIRED');
  const rawArgs = raw.args === undefined ? [] : raw.args;
  if (
    !Array.isArray(rawArgs) ||
    rawArgs.length > 32 ||
    rawArgs.some((item) => typeof item !== 'string' || item.length > 512)
  ) {
    throw new HostError('INVALID_MODEL_INPUT');
  }
  const caps = record(raw.capabilities);
  const capabilities: PluginCapabilities = {
    tools: caps.tools === true,
    permissionGate: caps.permissionGate === true,
    sameTurnSteer: caps.sameTurnSteer === true,
    efforts: caps.efforts === true,
    models: caps.models !== false,
  };
  const rawModels = Array.isArray(raw.models) ? raw.models : [];
  if (rawModels.length > 500) throw new HostError('MODEL_CATALOG_TOO_LARGE');
  const models: ListedModel[] = rawModels.map((item) => {
    const entry = record(item);
    const id = validModelId(typeof item === 'string' ? item : (entry.modelId ?? entry.id));
    const efforts = Array.isArray(entry.efforts)
      ? entry.efforts.filter(
          (value): value is string => typeof value === 'string' && value.length > 0 && value.length <= 32,
        )
      : [];
    return {
      modelId: id,
      name: asText(entry.name ?? id, 256),
      modelKey: `${pluginEngineId(plugin, engine)}/${id}`,
      efforts,
      tools: capabilities.tools === true,
    };
  });
  return { pluginId: plugin, engineId: engine, name, command, args: rawArgs as string[], capabilities, models };
}

function extractToolName(params: Record<string, unknown>): string | undefined {
  const toolCall = record(params.toolCall);
  return str(toolCall.title) ?? str(toolCall.name) ?? str(params.toolName) ?? str(params.name);
}

/**
 * Standalone local ACP plugin engine runtime.
 * Enforces explicit capability declaration and fail-closed degradation boundaries
 * (never silently falls back to Claude Code or Pi).
 */
export function createAcpPluginRuntime(processes: ChildProcesses): Runtime {
  async function assertExecutable(command: string | undefined): Promise<string> {
    if (!command || !isAbsolute(command)) throw new HostError('MODEL_RUNTIME_PATH_REQUIRED');
    try {
      await access(command, constants.X_OK);
      return command;
    } catch {
      throw new HostError('MODEL_RUNTIME_MISSING');
    }
  }

  return {
    tools: true,
    async catalog(connection: Connection, credentials) {
      const command = await assertExecutable(connection.executable);
      const args = Array.isArray(connection.executableArgs) ? connection.executableArgs : [];
      return workspace(async (dir) => {
        const cwd = join(dir, 'work');
        const client = new ProtocolClient(
          processes.start(command, args, cwd, processEnv(dir, command, credentials.envVars ?? {})),
          'jsonrpc',
        );
        try {
          const hello = await client.call('initialize', {
            protocolVersion: 1,
            clientInfo: { name: 'tidehand', version: '0.1.0' },
            clientCapabilities: { elicitation: { form: true } },
          });
          if (hello.protocolVersion !== 1) throw new HostError('MODEL_PROTOCOL_ERROR');
          const session = await client.call('session/new', { cwd, mcpServers: [] });
          const options = Array.isArray(session.configOptions) ? session.configOptions.map(record) : [];
          const modelOpt = options.find((item) => item.id === 'model');
          const rawValues = Array.isArray(modelOpt?.options) ? modelOpt.options.map(record) : [];
          const prefix = connection.pluginEngineId ?? connection.id;
          return rawValues.flatMap((item) => {
            const id = str(item.value) ?? str(item.id);
            if (!id) return [];
            const efforts = Array.isArray(item.efforts)
              ? item.efforts.filter((value): value is string => typeof value === 'string')
              : [];
            return [
              {
                modelId: id,
                name: str(item.name) ?? id,
                modelKey: `${prefix}/${id}`,
                efforts,
                tools: connection.pluginCapabilities?.tools === true,
              } satisfies ListedModel,
            ];
          });
        } finally {
          client.close();
        }
      });
    },
    async run(input) {
      const capabilities = input.connection.pluginCapabilities ?? {};
      // Fail-closed capability checks before spawning or sending any user data.
      if (input.tools.length > 0 && capabilities.tools !== true) {
        throw new HostError('MODEL_TOOLS_UNVERIFIED');
      }
      if (input.strictPermissionGate && capabilities.permissionGate !== true) {
        throw new HostError('MODEL_PERMISSION_GATE_UNSUPPORTED');
      }
      const command = await assertExecutable(input.connection.executable);
      const args = Array.isArray(input.connection.executableArgs) ? input.connection.executableArgs : [];

      return workspace(async (dir) => {
        const cwd = join(dir, 'work');
        let activeComplete: ReturnType<typeof completion<RuntimeOutput>> | undefined;
        const bridgedInput: typeof input = {
          ...input,
          async callTool(callId, name, args) {
            const releaseIdle = activeComplete?.hold();
            try {
              return await input.callTool(callId, name, args);
            } finally {
              releaseIdle?.();
            }
          },
        };
        const bridge = input.tools.length ? await createControlledToolBridge(dir, bridgedInput) : undefined;
        let rpc: ProtocolClient | undefined;
        try {
          const client = new ProtocolClient(
            processes.start(command, args, cwd, processEnv(dir, command, input.credentials.envVars ?? {})),
            'jsonrpc',
          );
          rpc = client;
          const hello = await client.call('initialize', {
            protocolVersion: 1,
            clientInfo: { name: 'tidehand', version: '0.1.0' },
            clientCapabilities: { elicitation: { form: true } },
          });
          if (hello.protocolVersion !== 1) throw new HostError('MODEL_PROTOCOL_ERROR');

          const agentCaps = record(hello.agentCapabilities);
          if (input.strictPermissionGate && record(agentCaps._meta).permissionGate === false) {
            throw new HostError('MODEL_PERMISSION_GATE_UNSUPPORTED');
          }

          const node = bridge ? await executablePath(undefined, 'node') : undefined;
          const mcpServers =
            bridge && node
              ? [
                  {
                    name: 'tidehand',
                    command: node,
                    args: [bridge.scriptPath],
                    env: [],
                  },
                ]
              : [];

          const session = await client.call('session/new', { cwd, mcpServers });
          const sessionId = str(session.sessionId);
          if (!sessionId) throw new HostError('MODEL_PROTOCOL_ERROR');

          const configured = await client.call('session/set_config_option', {
            sessionId,
            configId: 'model',
            value: input.modelId,
          });
          const options = Array.isArray(configured.configOptions) ? configured.configOptions.map(record) : [];
          const effective = options.find((item) => item.id === 'model');
          if (effective && effective.currentValue !== input.modelId) {
            throw new HostError('MODEL_NOT_FOUND');
          }

          let text = '';
          let usage: Data | undefined;
          const complete = completion<RuntimeOutput>(input.signal, () => {
            client.tell('session/cancel', { sessionId });
          });
          activeComplete = complete;
          client.disconnect = complete.reject;
          client.notify = (frame) => {
            const params = record(frame.params);
            if (frame.method !== 'session/update' || params.sessionId !== sessionId) return;
            complete.touch();
            const update = record(params.update);
            if (update.sessionUpdate === 'agent_message_chunk') {
              const delta = str(record(update.content).text);
              if (delta) {
                input.accepted({ sessionId });
                text += delta;
                input.delta(delta);
              }
            }
          };
          client.request = async (method, params) => {
            if (method === 'session/request_permission') {
              if (params.sessionId !== sessionId || input.signal.aborted || !bridge) {
                return { outcome: { outcome: 'cancelled' } };
              }
              const requestedTool = extractToolName(params);
              if (isControlledBridgeTool(requestedTool, bridge.exposedNames)) {
                return { outcome: { outcome: 'selected', optionId: 'allow_once' } };
              }
              return { outcome: { outcome: 'cancelled' } };
            }
            if (method === 'elicitation/create' && params.sessionId === sessionId && !input.signal.aborted) {
              const releaseIdle = complete.hold();
              try {
                const answer = await input.ask({ message: params.message, schema: params.requestedSchema });
                return { action: 'accept', content: answer };
              } finally {
                releaseIdle();
              }
            }
            throw new HostError('MODEL_TOOL_DENIED');
          };

          try {
            if (input.signal.aborted) throw new RunError('EXECUTION_CANCELLED', 'cancelled');
            input.sent();
            void client
              .call(
                'session/prompt',
                {
                  sessionId,
                  prompt: [{ type: 'text', text: wrapPromptEnvelope(input.messages) }],
                  ...(input.effort && capabilities.efforts ? { _meta: { effort: input.effort } } : {}),
                },
                DEFAULT_MAX_RUN_TIMEOUT_MS,
              )
              .then((answer) => {
                const normalizedUsage = normalizeGenericUsage(answer.usage);
                if (normalizedUsage) usage = normalizedUsage;
                if (answer.stopReason === 'cancelled' && input.signal.aborted) {
                  complete.reject(new RunError('EXECUTION_CANCELLED', 'cancelled'));
                } else if (answer.stopReason === 'end_turn') {
                  input.accepted({ sessionId });
                  complete.resolve({ text, usage });
                } else {
                  complete.reject(new RunError('MODEL_PROVIDER_FAILED', 'failed'));
                }
              }, complete.reject);
            return await complete.promise;
          } finally {
            complete.clear();
          }
        } finally {
          rpc?.close();
          bridge?.close();
        }
      });
    },
  };
}
