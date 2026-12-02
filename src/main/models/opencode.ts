import { access, mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { HostError } from '../../shared/host';
import {
  isFreeOpenCodeModel,
  isOpenCodeGoModel,
  isOpenCodeZenModel,
  OPENCODE_EAGER_TOOL_CAP,
  sortOpenCodeModels,
} from '../../shared/opencode-models';
import { normalizeGenericUsage } from '../usage/normalize';
import { createControlledToolBridge, discoverLocalCli, isControlledBridgeTool, wrapPromptEnvelope } from './acp-bridge';
import { assertEndpointStatus, endpoint, readLimited } from './network';
import {
  completion,
  DEFAULT_MAX_RUN_TIMEOUT_MS,
  executablePath,
  processEnv,
  ProtocolClient,
  workspace,
  type ChildProcesses,
} from './process';
import { piProxy } from './pi-proxy';
import { buildModelProxyEnv } from './proxy-env';
import { darwinArm64Assets } from './runtimes/assets';
import type { ResolveRuntime } from './runtimes/manager';
import { probeRuntime } from './runtimes/probe';
import {
  isRefusedSessionMessage,
  record,
  RunError,
  str,
  type Connection,
  type ListedModel,
  type Runtime,
  type RuntimeOutput,
} from './types';

function extractToolName(params: Record<string, unknown>): string | undefined {
  const toolCall = record(params.toolCall);
  return str(toolCall.title) ?? str(toolCall.name) ?? str(params.toolName) ?? str(params.name);
}

/**
 * Normalizes OpenCode's ACP `model` configOptions entries across v1 (flat list)
 * and v2 (grouped by provider) formats.
 */
function flattenModelOptions(raw: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(raw)) return [];
  const items: Array<Record<string, unknown>> = [];
  const visit = (entries: unknown) => {
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      const obj = record(entry);
      if (str(obj.value) || str(obj.id)) {
        items.push(obj);
      } else if (Array.isArray(obj.options)) {
        visit(obj.options);
      }
    }
  };
  visit(raw);
  return items;
}

/**
 * Strips leading `provider/` or `OpenCode Zen/` prefix from ACP display labels
 * so UI badges stay concise and scannable.
 */
function formatOpenCodeModelName(modelId: string, rawName?: string): string {
  const trimmed = rawName?.trim();
  if (!trimmed) return modelId;
  const slash = trimmed.indexOf('/');
  const clean = slash >= 0 ? trimmed.slice(slash + 1).trim() : trimmed;
  if (!clean) return modelId;
  if (isOpenCodeZenModel(modelId)) return `Zen · ${clean}`;
  if (isOpenCodeGoModel(modelId)) return `Go · ${clean}`;
  return clean;
}

/**
 * Classifies OpenCode ACP JSON-RPC prompt errors into structured TideHand error
 * codes without leaking raw credentials or upstream stack traces.
 */
export function classifyOpenCodePromptError(error: unknown): RunError {
  if (error instanceof RunError) return error;
  const raw = error instanceof Error ? error.message : String(error ?? '');
  const details = error instanceof HostError ? record(error.details) : {};
  const data = record((error as { data?: unknown } | null)?.data ?? details.data);
  const errorName = str(data.errorName) ?? '';
  const code = (error as { code?: unknown } | null)?.code;
  const combined = `${errorName} ${raw}`;

  if (errorName === 'provider.free-limit' || /\bFreeUsageLimitError\b|\bfree\s+usage\s+limit\b/iu.test(combined)) {
    return new RunError('MODEL_OPENCODE_FREE_LIMIT', 'unexecuted', false);
  }
  if (
    /\bnot available in your country\b|\bregion\b.{0,40}\b(?:restricted|unavailable|not supported)\b/iu.test(combined)
  ) {
    return new RunError('MODEL_OPENCODE_REGION_UNAVAILABLE', 'unexecuted', false);
  }
  if (
    errorName === 'provider.go-limit' ||
    errorName === 'provider.quota' ||
    errorName === 'provider.budget-limit' ||
    /\bGoUsageLimitError\b|insufficient (?:account )?(?:funds|balance|credits?)|out of credits?|payment required|\b402\b/iu.test(
      combined,
    )
  ) {
    return new RunError('MODEL_QUOTA_EXHAUSTED', 'unexecuted', false);
  }
  if (
    code === -32000 ||
    errorName === 'provider.auth' ||
    /invalid api key|api key (?:is )?(?:invalid|missing|revoked|expired)|unauthori[sz]ed|\b401\b|authentication (?:failed|required)/iu.test(
      combined,
    )
  ) {
    return new RunError('MODEL_AUTH_FAILED', 'unexecuted', false);
  }
  if (isRefusedSessionMessage(combined)) {
    return new RunError('MODEL_SESSION_REFUSED', 'unexecuted', true);
  }
  if (errorName === 'provider.rate-limit' || /\brate[ _-]?limit|\btoo many requests\b|\b429\b/iu.test(combined)) {
    return new RunError('MODEL_RATE_LIMITED', 'unexecuted', true);
  }
  if (error instanceof HostError) {
    return new RunError(error.code, 'failed', false);
  }
  return new RunError('MODEL_PROVIDER_FAILED', 'failed', false);
}

export function createOpenCode(processes: ChildProcesses, root?: string, resolveManaged?: ResolveRuntime): Runtime {
  const sessionRoot = root ?? join(process.cwd(), '.tidehand-opencode-sessions');

  async function resolveOpenCodeBinary(override?: string, signal?: AbortSignal): Promise<string> {
    if (override) return executablePath(override, 'opencode');
    // Delegate to the managed runtime resolver when available so local candidates
    // always pass strict codesign, Team ID, SHA-256, version, and ACP verification
    // instead of shadowing the verified managed binary.
    if (resolveManaged) return resolveManaged(undefined, 'opencode', signal);
    const found = await discoverLocalCli('opencode', [
      join(homedir(), '.opencode', 'bin', 'opencode'),
      join(homedir(), '.local', 'bin', 'opencode'),
      '/opt/homebrew/bin/opencode',
      '/usr/local/bin/opencode',
    ]);
    if (found) return found;
    return executablePath(undefined, 'opencode');
  }

  return {
    tools: true,
    async inspectLocal() {
      const executable = await discoverLocalCli('opencode', [
        join(homedir(), '.opencode', 'bin', 'opencode'),
        join(homedir(), '.local', 'bin', 'opencode'),
        '/opt/homebrew/bin/opencode',
        '/usr/local/bin/opencode',
      ]);
      if (!executable) {
        return { available: false, detail: 'CLI_MISSING' };
      }
      if (process.platform === 'darwin' && process.arch === 'arm64') {
        try {
          await probeRuntime(
            'opencode',
            executable,
            darwinArm64Assets.opencode,
            processes,
            AbortSignal.timeout(10_000),
            false,
          );
        } catch {
          return {
            available: false,
            executable,
            detail: 'CLI_UNVERIFIED',
          };
        }
      }
      const configPath = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'opencode', 'opencode.json');
      const hasConfig = await access(configPath).then(
        () => true,
        () => false,
      );
      return {
        available: true,
        executable,
        label: 'OpenCode ACP',
        detail: hasConfig ? 'CONFIG_DETECTED' : 'CLI_READY',
      };
    },
    async catalog(connection: Connection, credentials) {
      if (connection.baseUrl) {
        const response = await endpoint(connection.baseUrl, 'models', credentials, { protocol: connection.protocol });
        assertEndpointStatus(response);
        const items = record(JSON.parse(await readLimited(response.body, 2 * 1024 * 1024))).data;
        if (!Array.isArray(items)) throw new HostError('MODEL_PROTOCOL_ERROR');
        return items.flatMap((item) => {
          const modelId = str(record(item).id);
          return modelId
            ? [{ modelId, name: str(record(item).name) ?? modelId, tools: true } satisfies ListedModel]
            : [];
        });
      }
      return workspace(async (dir) => {
        const executable = await resolveOpenCodeBinary(connection.executable);
        const freeOnly = connection.authMode === 'free' && !credentials.apiKey;
        const config = join(dir, 'opencode.json');
        await writeFile(
          config,
          JSON.stringify({
            permission: { '*': 'deny' },
            ...(freeOnly ? { enabled_providers: ['opencode'] } : {}),
            instructions: [],
            plugin: [],
            mcp: {},
          }),
          { mode: 0o600 },
        );
        const discoveryEnv: NodeJS.ProcessEnv = {
          OPENCODE_CONFIG: config,
          OPENCODE_DISABLE_PROJECT_CONFIG: 'true',
          OPENCODE_DISABLE_PLUGINS: 'true',
          OPENCODE_DISABLE_EXTERNAL_SKILLS: 'true',
          OPENCODE_DISABLE_AUTOUPDATE: 'true',
          XDG_CONFIG_HOME: join(dir, 'xdg-config'),
          XDG_DATA_HOME: join(dir, 'xdg-data'),
          XDG_CACHE_HOME: join(dir, 'xdg-cache'),
        };
        if (credentials.apiKey) {
          discoveryEnv.OPENCODE_API_KEY = credentials.apiKey;
        } else if (freeOnly) {
          // Ensure inherited host environment keys never bleed into a free-tier discovery probe.
          discoveryEnv.OPENCODE_API_KEY = '';
        }
        const proxyEnv = await buildModelProxyEnv({ targetUrl: 'https://opencode.ai' });
        const client = new ProtocolClient(
          processes.start(
            executable,
            ['acp'],
            join(dir, 'work'),
            processEnv(dir, executable, { ...proxyEnv, ...(credentials.envVars ?? {}), ...discoveryEnv }),
          ),
          'jsonrpc',
        );
        try {
          const hello = await client.call('initialize', {
            protocolVersion: 1,
            clientInfo: { name: 'tidehand', version: '0.1.0' },
            clientCapabilities: { elicitation: { form: true } },
          });
          if (hello.protocolVersion !== 1) throw new HostError('MODEL_PROTOCOL_ERROR');
          const session = await client.call('session/new', { cwd: join(dir, 'work'), mcpServers: [] });
          const options = Array.isArray(session.configOptions) ? session.configOptions.map(record) : [];
          const modelOpt = options.find((item) => item.id === 'model');
          const rawValues = flattenModelOptions(modelOpt?.options);
          const listed: ListedModel[] = [];
          const seen = new Set<string>();
          for (const item of rawValues) {
            const id = str(item.value) ?? str(item.id);
            if (!id || seen.has(id)) continue;
            const rawName = str(item.name);
            const free = isFreeOpenCodeModel(id);
            if (freeOnly && (!isOpenCodeZenModel(id) || !free)) continue;
            seen.add(id);
            listed.push({
              modelId: id,
              name: formatOpenCodeModelName(id, rawName),
              tools: true,
              ...(free ? { price: { input: 0, output: 0 } } : {}),
            });
          }
          return sortOpenCodeModels(listed);
        } finally {
          client.close();
        }
      });
    },
    async run(input) {
      return workspace(async (dir) => {
        const executable = await resolveOpenCodeBinary(input.connection.executable, input.signal);
        const remoteModel = input.modelId.replace(/^tidehand\//u, '');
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
        const custom = input.connection.baseUrl
          ? await piProxy(
              { ...input, modelId: remoteModel },
              {
                onActivity: () => activeComplete?.touch(),
                holdIdle: () => (activeComplete ? activeComplete.hold() : () => {}),
              },
            )
          : undefined;
        // Guard against OpenCode Zen free models' 128-tool hard limit via deferred tool projection.
        const bridge = input.tools.length
          ? await createControlledToolBridge(dir, bridgedInput, { maxEagerTools: OPENCODE_EAGER_TOOL_CAP })
          : undefined;
        let rpc: ProtocolClient | undefined;
        try {
          const environment: NodeJS.ProcessEnv = {
            XDG_CONFIG_HOME: join(dir, 'xdg-config'),
            XDG_CACHE_HOME: join(dir, 'xdg-cache'),
          };
          await mkdir(environment.XDG_CONFIG_HOME!, { recursive: true, mode: 0o700 });
          await mkdir(environment.XDG_CACHE_HOME!, { recursive: true, mode: 0o700 });
          const config = join(dir, 'opencode.json');
          let cwd = join(dir, 'work');
          if (input.sessionMode !== 'new_ephemeral' && /^[0-9a-f-]{36}$/u.test(input.connection.id)) {
            const ownedDir = join(sessionRoot, input.connection.id, String(input.connection.identityEpoch));
            cwd = join(ownedDir, 'work');
            await mkdir(cwd, { recursive: true, mode: 0o700 });
            environment.XDG_DATA_HOME = join(ownedDir, 'data');
            await mkdir(environment.XDG_DATA_HOME, { recursive: true, mode: 0o700 });
          } else {
            environment.XDG_DATA_HOME = join(dir, 'data');
            await mkdir(environment.XDG_DATA_HOME, { recursive: true, mode: 0o700 });
          }
          const allowWebSearch = input.allowWebSearch === true;
          const model = custom ? 'tidehand/' + remoteModel : input.modelId;
          const provider = model.includes('/') ? model.split('/')[0] : '';
          const isZen = isOpenCodeZenModel(model);
          const isGo = isOpenCodeGoModel(model);
          const isFreeConnection = input.connection.authMode === 'free' && !input.credentials.apiKey;
          const configData = {
            permission: allowWebSearch ? { '*': 'deny', websearch: 'allow' } : { '*': 'deny' },
            ...(allowWebSearch ? { websearch: { provider: 'random' } } : {}),
            disabled_providers: custom ? [] : undefined,
            enabled_providers: custom ? ['tidehand'] : [provider],
            instructions: [],
            plugin: [],
            mcp: {},
            providers: custom
              ? {
                  tidehand: {
                    name: 'TideHand',
                    package: '@opencode/ai/providers/openai-compatible',
                    settings: { baseURL: custom.baseUrl, apiKey: 'tidehand-local-gateway' },
                    models: { [remoteModel]: { name: remoteModel } },
                  },
                }
              : undefined,
          };
          if (!custom) {
            if (!model.includes('/') || input.credentials.headers) {
              throw new HostError('MODEL_OPENCODE_PROFILE_UNVERIFIED');
            }
            if (isZen && !input.credentials.apiKey) {
              // Anonymous OpenCode Zen lane: only allow explicitly free models and strip inherited keys.
              if (!isFreeOpenCodeModel(model)) {
                throw new HostError('MODEL_AUTH_REQUIRED');
              }
              environment.OPENCODE_API_KEY = '';
            } else if ((isZen || isGo) && input.credentials.apiKey) {
              environment.OPENCODE_API_KEY = input.credentials.apiKey;
            } else if ((provider === 'openai' || provider === 'anthropic') && input.credentials.apiKey) {
              environment[provider === 'openai' ? 'OPENAI_API_KEY' : 'ANTHROPIC_API_KEY'] = input.credentials.apiKey;
            } else if (isFreeConnection) {
              throw new HostError('MODEL_AUTH_REQUIRED');
            } else {
              throw new HostError('MODEL_OPENCODE_PROFILE_UNVERIFIED');
            }
          }
          await writeFile(config, JSON.stringify(configData), { mode: 0o600 });
          const proxyEnv = await buildModelProxyEnv({ targetUrl: input.connection.baseUrl ?? 'https://opencode.ai' });
          const client = new ProtocolClient(
            processes.start(
              executable,
              ['acp'],
              cwd,
              processEnv(dir, executable, {
                ...proxyEnv,
                ...(input.credentials.envVars ?? {}),
                ...environment,
                OPENCODE_CONFIG: config,
                OPENCODE_DISABLE_PROJECT_CONFIG: 'true',
                OPENCODE_DISABLE_PLUGINS: 'true',
                OPENCODE_DISABLE_EXTERNAL_SKILLS: 'true',
                OPENCODE_DISABLE_AUTOUPDATE: 'true',
              }),
            ),
            'jsonrpc',
          );
          rpc = client;
          const hello = await client.call('initialize', {
            protocolVersion: 1,
            clientInfo: { name: 'tidehand', version: '0.1.0' },
            clientCapabilities: { elicitation: { form: true } },
          });
          if (hello.protocolVersion !== 1) throw new HostError('MODEL_PROTOCOL_ERROR');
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

          let sessionId: string | undefined;
          let resumed = false;
          let prompting = false;
          if (input.sessionMode === 'resume_owned' && input.handle) {
            try {
              await client.call('session/load', { sessionId: input.handle, cwd, mcpServers });
              sessionId = input.handle;
              resumed = true;
            } catch {
              sessionId = undefined;
            }
          }
          if (!sessionId) {
            const session = await client.call('session/new', { cwd, mcpServers });
            sessionId = str(session.sessionId);
          }
          if (!sessionId) throw new HostError('MODEL_PROTOCOL_ERROR');

          const configured = await client.call('session/set_config_option', {
            sessionId,
            configId: 'model',
            value: model,
          });
          const options = Array.isArray(configured.configOptions) ? configured.configOptions.map(record) : [];
          const effective = options.find((item) => item.id === 'model');
          if (effective?.currentValue !== model) {
            throw new HostError('MODEL_NOT_FOUND');
          }
          if (input.effort) {
            const effortOpt = options.find(
              (item) => item.id === 'thought_level' || item.id === 'reasoning_effort' || item.id === 'effort',
            );
            if (effortOpt?.id) {
              await client
                .call('session/set_config_option', {
                  sessionId,
                  configId: String(effortOpt.id),
                  value: input.effort,
                })
                .catch(() => {});
            }
          }

          let text = '';
          let usage: Record<string, unknown> | undefined;
          let noProgressCompactions = 0;
          let toolCallsSinceCompaction = 0;
          const complete = completion<RuntimeOutput>(input.signal, () => {
            client.tell('session/cancel', { sessionId });
          });
          activeComplete = complete;
          client.disconnect = complete.reject;
          client.notify = (frame) => {
            // Suppress replayed historical chunks emitted during session/load prior to session/prompt.
            if (!prompting) return;
            const params = record(frame.params);
            if (frame.method !== 'session/update' || params.sessionId !== sessionId) return;
            complete.touch();
            const update = record(params.update);
            if (update.sessionUpdate === 'tool_call') {
              toolCallsSinceCompaction += 1;
            }
            const updateMeta = record(update._meta);
            const compactionMeta = record(updateMeta['opencode/compaction']);
            const isCompactionCompleted =
              (update.sessionUpdate === 'session_info_update' && compactionMeta.status === 'completed') ||
              (update.sessionUpdate === 'compaction' && update.status === 'completed');
            if (isCompactionCompleted) {
              if (toolCallsSinceCompaction < 3) {
                noProgressCompactions += 1;
                if (noProgressCompactions >= 3) {
                  client.tell('session/cancel', { sessionId });
                  complete.reject(new RunError('MODEL_COMPACTION_LOOP', 'failed', false));
                  return;
                }
              } else {
                noProgressCompactions = 0;
              }
              toolCallsSinceCompaction = 0;
            }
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
              if (params.sessionId !== sessionId || input.signal.aborted) {
                return { outcome: { outcome: 'cancelled' } };
              }
              const requestedTool = extractToolName(params);
              const isNativeSearch =
                allowWebSearch && typeof requestedTool === 'string' && /^web[_-]?search$/iu.test(requestedTool.trim());
              if (isNativeSearch || (bridge && isControlledBridgeTool(requestedTool, bridge.exposedNames))) {
                const allowOption = Array.isArray(params.options)
                  ? params.options
                      .map(record)
                      .find((item) => item.kind === 'allow_once' || item.optionId === 'allow_once')
                  : undefined;
                return {
                  outcome: {
                    outcome: 'selected',
                    optionId: str(allowOption?.optionId) ?? 'allow_once',
                  },
                };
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
            if (!custom) input.sent();
            prompting = true;
            const promptMessages = resumed && input.messages.length > 0 ? input.messages.slice(-1) : input.messages;
            void client
              .call(
                'session/prompt',
                {
                  sessionId,
                  prompt: [{ type: 'text', text: wrapPromptEnvelope(promptMessages) }],
                },
                DEFAULT_MAX_RUN_TIMEOUT_MS,
              )
              .then(
                (answer) => {
                  const normalizedUsage = normalizeGenericUsage(answer.usage);
                  if (normalizedUsage) usage = normalizedUsage;
                  if (answer.stopReason === 'cancelled' && input.signal.aborted) {
                    complete.reject(new RunError('EXECUTION_CANCELLED', 'cancelled'));
                  } else if (answer.stopReason === 'end_turn' && !custom?.error() && (!custom || custom.started())) {
                    if (!custom) input.accepted({ sessionId });
                    complete.resolve({
                      text,
                      usage,
                      handle: input.sessionMode === 'new_ephemeral' ? undefined : sessionId,
                    });
                  } else {
                    complete.reject(new RunError(custom?.error() ?? 'MODEL_PROVIDER_FAILED', 'failed'));
                  }
                },
                (error) => complete.reject(classifyOpenCodePromptError(error)),
              );
            return await complete.promise;
          } finally {
            complete.clear();
          }
        } finally {
          rpc?.close();
          custom?.close();
          bridge?.close();
        }
      });
    },
  };
}
