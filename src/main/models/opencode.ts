import { access, mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { HostError } from '../../shared/host';
import { redactText } from '../diagnostics/redact';
import {
  isFreeOpenCodeModel,
  isOpenCodeGoModel,
  isOpenCodeZenModel,
  sortOpenCodeModels,
} from '../../shared/opencode-models';
import { AcpSessionPool, discoverAcpCatalog, executeAcpTurn } from './acp';
import { getHarnessDescriptor } from './harness-descriptors';
import { discoverLocalCli } from './acp-bridge';
import { assertEndpointStatus, endpoint, readLimited } from './network';
import { piProxy } from './pi-proxy';
import { executablePath, processEnv, ProtocolError, workspace, type ChildProcesses } from './process';
import { buildModelProxyEnv } from './proxy-env';
import type { ResolveRuntime } from './runtimes/manager';
import { probeRuntime } from './runtimes/probe';
import {
  isContentFilteredErrorMessage,
  isContextOverflowErrorMessage,
  isProtocolTimeoutErrorMessage,
  isRefusedSessionMessage,
  record,
  RunError,
  str,
  type Connection,
  type ListedModel,
  type Runtime,
} from './types';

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
  const details = error instanceof HostError ? record(error.details) : {};
  const protocolError = error instanceof ProtocolError ? error : undefined;
  const raw =
    protocolError?.protocolMessage ??
    str(details.protocolMessage) ??
    (error instanceof Error ? error.message : String(error ?? ''));
  const safeProtocolMessage = raw && raw !== 'MODEL_PROTOCOL_ERROR' ? redactText(raw, { maxLength: 512 }) : undefined;
  const data = record(protocolError?.protocolData ?? (error as { data?: unknown } | null)?.data ?? details.data);
  const errorName = str(data.errorName) ?? '';
  const code =
    protocolError?.protocolCode ??
    (typeof details.protocolCode === 'number' ? details.protocolCode : undefined) ??
    (typeof (error as { code?: unknown } | null)?.code === 'number'
      ? ((error as { code?: number }).code as number)
      : undefined);
  const rawRetryAfter = data.retryAfterMs ?? data.retry_after_ms;
  const retryAfterMs =
    typeof rawRetryAfter === 'number' && Number.isFinite(rawRetryAfter) && rawRetryAfter > 0
      ? rawRetryAfter
      : undefined;
  const preservedDetails =
    protocolError || Object.keys(details).length > 0 || retryAfterMs !== undefined
      ? {
          ...details,
          ...(code !== undefined ? { protocolCode: code } : {}),
          ...(safeProtocolMessage ? { protocolMessage: safeProtocolMessage } : {}),
          ...(errorName ? { errorName } : {}),
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        }
      : undefined;
  const combined = `${errorName} ${raw}`;

  if (errorName === 'provider.free-limit' || /\bFreeUsageLimitError\b|\bfree\s+usage\s+limit\b/iu.test(combined)) {
    return new RunError('MODEL_OPENCODE_FREE_LIMIT', 'unexecuted', false, preservedDetails);
  }
  if (
    /\bnot available in your country\b|\bregion\b.{0,40}\b(?:restricted|unavailable|not supported)\b/iu.test(combined)
  ) {
    return new RunError('MODEL_OPENCODE_REGION_UNAVAILABLE', 'unexecuted', false, preservedDetails);
  }
  if (
    errorName === 'provider.go-limit' ||
    errorName === 'provider.quota' ||
    errorName === 'provider.budget-limit' ||
    /\bGoUsageLimitError\b|insufficient (?:account )?(?:funds|balance|credits?)|out of credits?|payment required|\b402\b/iu.test(
      combined,
    )
  ) {
    return new RunError('MODEL_QUOTA_EXHAUSTED', 'unexecuted', false, preservedDetails);
  }
  if (
    code === -32000 ||
    errorName === 'provider.auth' ||
    /invalid api key|api key (?:is )?(?:invalid|missing|revoked|expired)|unauthori[sz]ed|\b401\b|authentication (?:failed|required)/iu.test(
      combined,
    )
  ) {
    return new RunError('MODEL_AUTH_FAILED', 'unexecuted', false, preservedDetails);
  }
  if (isContextOverflowErrorMessage(combined)) {
    return new RunError('MODEL_CONTEXT_OVERFLOW', 'unexecuted', true, {
      ...(preservedDetails ?? {}),
      reason: 'CONTEXT_LENGTH_EXCEEDED',
    });
  }
  if (isContentFilteredErrorMessage(combined)) {
    return new RunError('MODEL_CONTENT_FILTERED', 'failed', false, {
      ...(preservedDetails ?? {}),
      reason: 'CONTENT_FILTERED',
    });
  }
  if (isRefusedSessionMessage(combined)) {
    return new RunError('MODEL_SESSION_REFUSED', 'unexecuted', true, preservedDetails);
  }
  if (errorName === 'provider.rate-limit' || /\brate[ _-]?limit|\btoo many requests\b|\b429\b/iu.test(combined)) {
    return new RunError('MODEL_RATE_LIMITED', 'unexecuted', true, preservedDetails);
  }
  if (
    (errorName === 'provider.invalid-request' &&
      /\b(?:deprecated|not found|unknown model|unsupported model|does not exist)\b/iu.test(combined)) ||
    /\bmodel\b.{0,48}\b(?:has been deprecated|deprecated|not found|does not exist)\b/iu.test(combined)
  ) {
    return new RunError('MODEL_NOT_FOUND', 'unexecuted', false, preservedDetails);
  }
  if (
    errorName === 'provider.no-route' ||
    errorName === 'provider.unavailable' ||
    /\bmodel unavailable\b|\bservice unavailable\b|\b503\b/iu.test(combined)
  ) {
    return new RunError('MODEL_UPSTREAM_TEMPORARY', 'unexecuted', true, preservedDetails);
  }
  if (isProtocolTimeoutErrorMessage(combined)) {
    return new RunError('MODEL_PROTOCOL_TIMEOUT', 'unexecuted', true, preservedDetails);
  }
  if (error instanceof HostError) {
    return new RunError(error.code, 'failed', false, preservedDetails);
  }
  return new RunError('MODEL_PROVIDER_FAILED', 'failed', false, preservedDetails);
}

export function createOpenCode(processes: ChildProcesses, root?: string, resolveManaged?: ResolveRuntime): Runtime {
  const sessionRoot = root ?? join(process.cwd(), '.tidehand-opencode-sessions');
  const pool = new AcpSessionPool();

  async function resolveOpenCodeBinary(override?: string, signal?: AbortSignal): Promise<string> {
    if (override) return executablePath(override, 'opencode');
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
      if (process.platform === 'darwin' && (process.arch === 'arm64' || process.arch === 'x64')) {
        try {
          await probeRuntime('opencode', executable, undefined, processes, AbortSignal.timeout(10_000), false);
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
        const response = await endpoint(connection.baseUrl, 'models', credentials, {
          protocol: connection.protocol,
          authMode: connection.authMode,
          presetId: connection.presetId,
          sessionId: `tidehand-catalog-${connection.id}`,
          forCatalog: true,
        });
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
      const executable = await resolveOpenCodeBinary(connection.executable);
      const freeOnly = connection.authMode === 'free' && !credentials.apiKey;
      const proxyEnv = await buildModelProxyEnv({ targetUrl: 'https://opencode.ai' });

      return workspace(async (dir) => {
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
          ...proxyEnv,
          ...(credentials.envVars ?? {}),
          OPENCODE_CONFIG: config,
          OPENCODE_DISABLE_PROJECT_CONFIG: 'true',
          OPENCODE_DISABLE_PLUGINS: 'true',
          OPENCODE_DISABLE_EXTERNAL_SKILLS: 'true',
          OPENCODE_DISABLE_AUTOUPDATE: 'true',
          XDG_CONFIG_HOME: join(dir, 'xdg-config'),
          XDG_DATA_HOME: join(dir, 'xdg-data'),
          XDG_CACHE_HOME: join(dir, 'xdg-cache'),
          ...(credentials.apiKey ? { OPENCODE_API_KEY: credentials.apiKey } : freeOnly ? { OPENCODE_API_KEY: '' } : {}),
        };

        const discovered = await discoverAcpCatalog({
          processes,
          command: executable,
          args: ['acp'],
          env: discoveryEnv,
          tools: true,
          formatName: formatOpenCodeModelName,
          filterModel: (item) => !freeOnly || (isOpenCodeZenModel(item.modelId) && isFreeOpenCodeModel(item.modelId)),
        });

        const enriched = discovered.map((item) =>
          isFreeOpenCodeModel(item.modelId) ? { ...item, price: { input: 0, output: 0 } } : item,
        );
        return sortOpenCodeModels(enriched);
      });
    },
    async run(input) {
      const executable = await resolveOpenCodeBinary(input.connection.executable, input.signal);
      const remoteModel = input.modelId.replace(/^tidehand\//u, '');
      const custom = input.connection.baseUrl ? await piProxy({ ...input, modelId: remoteModel }) : undefined;
      const allowWebSearch = input.allowWebSearch === true;
      const effectiveModel = custom ? `tidehand/${remoteModel}` : input.modelId;
      const provider = effectiveModel.includes('/') ? effectiveModel.split('/')[0] : '';
      const isZen = isOpenCodeZenModel(effectiveModel);
      const isGo = isOpenCodeGoModel(effectiveModel);
      const isFreeConnection = input.connection.authMode === 'free' && !input.credentials.apiKey;

      let noProgressCompactions = 0;
      let toolCallsSinceCompaction = 0;

      try {
        return await executeAcpTurn(
          processes,
          input,
          {
            profileId: 'opencode',
            effectiveModelId: effectiveModel,
            bridgeOptions: { maxEagerTools: getHarnessDescriptor('opencode').defaultMaxEagerTools },
            allowedNativeTools: allowWebSearch ? [/^web[_-]?search$/iu] : undefined,
            extractLeadingThoughts: true,
            allowLegacySetModel: false,
            poolable: !custom,
            poolKeySuffix: `${allowWebSearch ? 'web' : 'noweb'}:${isFreeConnection ? 'free' : 'auth'}`,
            externalGateway: custom
              ? {
                  alreadySent: true,
                  error: () => custom.error(),
                  started: () => custom.started(),
                }
              : undefined,
            classifyError: classifyOpenCodePromptError,
            onCustomUpdate: (update, controls) => {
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
                    controls.cancel();
                    controls.reject(new RunError('MODEL_COMPACTION_LOOP', 'failed', false));
                    return;
                  }
                } else {
                  noProgressCompactions = 0;
                }
                toolCallsSinceCompaction = 0;
              }
            },
            prepareSpawn: async (dir) => {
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
                if (!effectiveModel.includes('/') || input.credentials.headers) {
                  throw new HostError('MODEL_OPENCODE_PROFILE_UNVERIFIED');
                }
                if (isZen && !input.credentials.apiKey) {
                  if (!isFreeOpenCodeModel(effectiveModel)) {
                    throw new HostError('MODEL_AUTH_REQUIRED');
                  }
                  environment.OPENCODE_API_KEY = '';
                } else if ((isZen || isGo) && input.credentials.apiKey) {
                  environment.OPENCODE_API_KEY = input.credentials.apiKey;
                } else if ((provider === 'openai' || provider === 'anthropic') && input.credentials.apiKey) {
                  environment[provider === 'openai' ? 'OPENAI_API_KEY' : 'ANTHROPIC_API_KEY'] =
                    input.credentials.apiKey;
                } else if (isFreeConnection) {
                  throw new HostError('MODEL_AUTH_REQUIRED');
                } else {
                  throw new HostError('MODEL_OPENCODE_PROFILE_UNVERIFIED');
                }
              }

              await writeFile(config, JSON.stringify(configData), { mode: 0o600 });
              const proxyEnv = await buildModelProxyEnv({
                targetUrl: input.connection.baseUrl ?? 'https://opencode.ai',
              });
              return {
                command: executable,
                args: ['acp'],
                cwd,
                env: processEnv(dir, executable, {
                  ...proxyEnv,
                  ...(input.credentials.envVars ?? {}),
                  ...environment,
                  OPENCODE_CONFIG: config,
                  OPENCODE_DISABLE_PROJECT_CONFIG: 'true',
                  OPENCODE_DISABLE_PLUGINS: 'true',
                  OPENCODE_DISABLE_EXTERNAL_SKILLS: 'true',
                  OPENCODE_DISABLE_AUTOUPDATE: 'true',
                }),
              };
            },
          },
          pool,
        );
      } finally {
        custom?.close();
      }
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
