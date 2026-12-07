import { constants } from 'node:fs';
import { access, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { HostError, type Data } from '../../shared/host';
import {
  AcpSessionPool,
  DEEPSEEK_HARNESS_MIN_NODE_VERSION,
  DEEPSEEK_HARNESS_PRESET_ID,
  discoverAcpCatalog,
  discoverLocalNodeExecutable,
  ensureDeepSeekHarnessHome,
  executeAcpTurn,
} from './acp';
import { isNodeLauncher, mergePathEnv, processEnv, type ChildProcesses } from './process';
import { buildModelProxyEnv } from './proxy-env';
import {
  asText,
  record,
  validModelId,
  type Connection,
  type ListedModel,
  type PluginCapabilities,
  type Runtime,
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
  if (
    !/^[a-z0-9][a-z0-9._-]{0,63}$/iu.test(plugin) ||
    plugin.includes('..') ||
    !/^[a-z0-9][a-z0-9._-]{0,63}$/iu.test(engine) ||
    engine.includes('..')
  ) {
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
    ...(caps.streamingMode === 'step-committed' || caps.streamingMode === 'token'
      ? { streamingMode: caps.streamingMode }
      : {}),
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

/**
 * Standalone local ACP plugin engine runtime built atop TideHand's unified ACP Core.
 * Enforces explicit capability declaration and fail-closed degradation boundaries,
 * supports Streamable HTTP MCP (with lazy stdio fallback), session resume, reasoning
 * streams, warm session pooling, and isolated `DSH_HOME` for DeepSeek Harness presets.
 */
export function createAcpPluginRuntime(processes: ChildProcesses, runtimeRoot?: string): Runtime {
  const pool = new AcpSessionPool();
  const baseRoot = runtimeRoot ?? join(homedir(), 'Library', 'Application Support', 'TideHand', 'model-runtimes');

  async function assertExecutable(command: string | undefined): Promise<string> {
    if (!command || !isAbsolute(command)) throw new HostError('MODEL_RUNTIME_PATH_REQUIRED');
    try {
      await access(command, constants.X_OK);
      return command;
    } catch {
      throw new HostError('MODEL_RUNTIME_MISSING');
    }
  }

  async function buildPluginEnv(
    connection: Connection,
    credentials: { apiKey?: string; envVars?: Record<string, string> },
    command: string,
  ): Promise<NodeJS.ProcessEnv> {
    const isDeepSeekHarness = connection.presetId === DEEPSEEK_HARNESS_PRESET_ID;
    const proxyEnv = await buildModelProxyEnv(isDeepSeekHarness ? { targetUrl: 'https://api.deepseek.com' } : {});
    const env: NodeJS.ProcessEnv = {
      ...proxyEnv,
      ...(credentials.envVars ?? {}),
    };
    const extraPathDirs: string[] = [];
    if (isDeepSeekHarness) {
      env.DSH_HOME = await ensureDeepSeekHarnessHome(baseRoot, connection.profileId ?? connection.id);
      if (credentials.apiKey) {
        env.DEEPSEEK_API_KEY = credentials.apiKey;
      }
      const node = await discoverLocalNodeExecutable({ minVersion: DEEPSEEK_HARNESS_MIN_NODE_VERSION });
      if (node.executable) {
        extraPathDirs.push(dirname(node.executable));
      }
    } else if (basename(command).toLowerCase().startsWith('npx') || isNodeLauncher(command)) {
      const node = await discoverLocalNodeExecutable();
      if (node.executable) {
        extraPathDirs.push(dirname(node.executable));
      }
    }
    if (extraPathDirs.length > 0) {
      env.PATH = mergePathEnv(extraPathDirs, env.PATH);
    }
    return env;
  }

  return {
    tools: true,
    async catalog(connection: Connection, credentials) {
      const command = await assertExecutable(connection.executable);
      const args = Array.isArray(connection.executableArgs) ? connection.executableArgs : [];
      const env = await buildPluginEnv(connection, credentials, command);
      const prefix = connection.pluginEngineId ?? connection.id;
      return discoverAcpCatalog({
        processes,
        command,
        args,
        env,
        modelKeyPrefix: prefix,
        tools: connection.pluginCapabilities?.tools === true,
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
      const isDeepSeekHarness = input.connection.presetId === DEEPSEEK_HARNESS_PRESET_ID;
      const allowWebSearch = input.allowWebSearch === true;

      return executeAcpTurn(
        processes,
        input,
        {
          profileId: isDeepSeekHarness ? DEEPSEEK_HARNESS_PRESET_ID : (input.connection.pluginEngineId ?? 'acp-plugin'),
          allowedNativeTools: allowWebSearch ? [/^web[_-]?search$/iu] : undefined,
          extractLeadingThoughts: true,
          poolable: true,
          poolKeySuffix: `${command}:${allowWebSearch ? 'web' : 'noweb'}`,
          ...(input.effort && capabilities.efforts ? { promptExtraParams: { _meta: { effort: input.effort } } } : {}),
          prepareSpawn: async (dir) => {
            const extraEnv = await buildPluginEnv(input.connection, input.credentials, command);
            let cwd = join(dir, 'work');
            if (isDeepSeekHarness && input.sessionMode !== 'new_ephemeral' && extraEnv.DSH_HOME) {
              cwd = join(extraEnv.DSH_HOME, 'work');
              await mkdir(cwd, { recursive: true, mode: 0o700 });
            }
            return {
              command,
              args,
              cwd,
              env: processEnv(dir, command, extraEnv),
              newSessionParams: {
                _meta: {
                  tidehand: { allowWebSearch },
                },
              },
            };
          },
        },
        pool,
      );
    },
    evictConnection(connectionId: string) {
      pool.evictConnection(connectionId);
    },
    async forgetProfile(connection: Connection) {
      pool.evictConnection(connection.id);
    },
    close() {
      pool.close();
    },
  };
}
