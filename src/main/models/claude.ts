import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { HostError, type Data, type NativeCompactionResult, type PromptMessage } from '../../shared/host';
import { createLogger } from '../diagnostics/logger';
import { redactText } from '../diagnostics/redact';
const log = createLogger('models:claude');
import {
  CLAUDE_CONNECTOR_CANDIDATE_MCPS,
  collectSuppressedExternalMcpPatterns,
  evaluateCapabilityRoutingPolicy,
  isExternalMcpToolSuppressed,
  type CapabilityConflictDomain,
} from '../policy/capability-routing';
import {
  collectNonArchivingToolContext,
  isToolCallWrapperName,
  shouldPreserveProseBeforeTool,
} from '../policy/step-narration-policy';
import { normalizeAnthropicUsage } from '../../shared/usage-normalize';
import { createControlledToolBridge, wrapPromptEnvelope } from './acp-bridge';
import {
  buildClaudePostCompactContext,
  createNativeClaudeClient,
  normalizeClaudeEffort,
  type ClaudeControlClient,
} from './claude-native-client';
import { claudeProfiles, inspectAndRepairClaudeSessionJsonl } from './claude-profile';
import {
  evaluateNativeToolDecision,
  isSensitivePath,
  isTrustedOwnerExecutionProfile,
  trustedSshAgentEnv,
  type ToolExecutionProfile,
} from './execution-profile';
import { defaultInlineImagePreprocessor } from './inline-image-preprocessor';
import { encodeToolWireName } from './tool-wire-names';
import { completion, executablePath, processEnv, ProtocolClient, workspace, type ChildProcesses } from './process';
import { classifyNativeToolEffect } from './runtime-events';
import { buildModelProxyEnv, getModelNetworkFetch } from './proxy-env';
import { CLAUDE_OAUTH_USAGE_URL, parseClaudeOAuthUsage } from './quota-providers';
import type { ResolveRuntime } from './runtimes/manager';
import { loadModelShim } from './shims/loader';
import {
  isContentFilteredErrorMessage,
  isContextOverflowErrorMessage,
  isRefusedSessionMessage,
  record,
  RunError,
  str,
  type Connection,
  type ListedModel,
  type Runtime,
  type RuntimeOutput,
} from './types';

export { buildClaudePostCompactContext, normalizeClaudeEffort };

const CLAUDE_READONLY_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'NotebookRead']);
const CLAUDE_SAFE_STATEFUL_TOOLS = new Set(['TodoWrite', 'BashOutput', 'KillShell', 'KillBash']);
const CLAUDE_WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const CLAUDE_SHELL_TOOLS = new Set(['Bash', 'PowerShell']);

export function classifyClaudeNativeTool(toolName: string): {
  isWrite: boolean;
  isShell: boolean;
  isUnknownTool: boolean;
} {
  const isShell = CLAUDE_SHELL_TOOLS.has(toolName);
  const isWrite = CLAUDE_WRITE_TOOLS.has(toolName);
  const isKnownSafe =
    CLAUDE_READONLY_TOOLS.has(toolName) ||
    CLAUDE_SAFE_STATEFUL_TOOLS.has(toolName) ||
    toolName.startsWith('mcp__tidehand__');
  return {
    isWrite,
    isShell,
    isUnknownTool: !isShell && !isWrite && !isKnownSafe,
  };
}
const CLAUDE_ALWAYS_DISALLOWED = [
  'EnterPlanMode',
  'ExitPlanMode',
  'AskUserQuestion',
  'NotebookEdit',
  'Task',
  'Agent',
  'CronCreate',
  'CronDelete',
  'CronList',
  'ScheduleWakeup',
  'RemoteTrigger',
  'ListAgents',
  'Workflow',
  'WebFetch',
];

/**
 * Builds Claude Code's native OS sandbox settings for non-trusted native shell sessions.
 * Keeps `autoAllowBashIfSandboxed: false` so TideHand's permission policy remains authoritative.
 */
export function buildClaudeSandboxSettings(
  profile: ToolExecutionProfile | undefined,
  options?: { platform?: NodeJS.Platform; dataRoot?: string },
): Data | undefined {
  if (
    !profile ||
    profile.nonOwner ||
    profile.mode === 'host_controlled_strict' ||
    !profile.allowNativeFileTools ||
    !profile.allowNativeShell ||
    !profile.workspacePath
  ) {
    return undefined;
  }
  if (isTrustedOwnerExecutionProfile(profile) && !profile.planMode && profile.allowNativeFileWrites !== false) {
    return undefined;
  }
  const cwd = profile.workspacePath;
  const effectiveDataRoot = options?.dataRoot ?? profile.dataRoot;
  const allowWrite: string[] = [];
  if (profile.allowNativeFileWrites !== false) {
    const seen = new Set<string>();
    const addPath = (raw: string | undefined) => {
      const trimmed = raw?.trim();
      if (!trimmed || seen.has(trimmed)) return;
      if (trimmed !== cwd && (!isAbsolute(trimmed) || isSensitivePath(trimmed, effectiveDataRoot, cwd))) return;
      seen.add(trimmed);
      allowWrite.push(trimmed);
    };
    addPath(cwd);
    for (const dir of profile.writableDirs ?? []) addPath(dir);
  }
  const platform = options?.platform ?? process.platform;
  const offlineWorkspaceAuto = profile.permissionPolicy === 'workspace_auto';
  return {
    enabled: true,
    autoAllowBashIfSandboxed: false,
    allowUnsandboxedCommands: false,
    failIfUnavailable: platform === 'darwin',
    filesystem: {
      allowWrite,
    },
    ...(offlineWorkspaceAuto ? { network: { allowedDomains: [] } } : {}),
  };
}

/**
 * Returns true only when Claude Code's OS sandbox is configured fail-closed with
 * offline network denial (`network.allowedDomains: []`) for an owner `workspace_auto`
 * shell session.
 */
export function isClaudeOfflineSandboxActive(
  sandbox: Data | undefined,
  profile: ToolExecutionProfile | undefined,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!sandbox || !profile) return false;
  if (sandbox.enabled !== true || sandbox.allowUnsandboxedCommands !== false) return false;
  if ((platform !== 'darwin' && platform !== 'linux') || sandbox.failIfUnavailable !== true) return false;
  const network = record(sandbox.network);
  const allowedDomains = Array.isArray(network.allowedDomains) ? network.allowedDomains : undefined;
  if (!allowedDomains || allowedDomains.length > 0) return false;
  return Boolean(
    !profile.nonOwner &&
      profile.mode !== 'host_controlled_strict' &&
      profile.permissionPolicy === 'workspace_auto' &&
      !profile.planMode &&
      profile.allowNativeShell &&
      profile.allowNativeFileWrites !== false,
  );
}

const DEFAULT_CLAUDE_MODELS: ListedModel[] = [
  {
    modelId: 'claude-opus-5',
    name: 'Claude Opus 5',
    modelKey: 'anthropic/claude-opus-5',
    contextWindow: 1_000_000,
    maxOutput: 64_000,
    images: true,
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    tools: true,
  },
  {
    modelId: 'claude-sonnet-5',
    name: 'Claude Sonnet 5',
    modelKey: 'anthropic/claude-sonnet-5',
    contextWindow: 1_000_000,
    maxOutput: 64_000,
    images: true,
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    tools: true,
  },
  {
    modelId: 'claude-haiku-4-5',
    name: 'Claude Haiku 4.5',
    modelKey: 'anthropic/claude-haiku-4-5',
    contextWindow: 200_000,
    maxOutput: 64_000,
    images: true,
    efforts: ['low', 'medium', 'high'],
    tools: true,
  },
];

async function buildClaudeContentBlocks(
  promptMessages: PromptMessage[],
  envelopeText: string,
  signal: AbortSignal,
): Promise<Data[] | undefined> {
  const images = promptMessages.flatMap((message) =>
    message.role === 'user' ? (message.parts?.filter((part) => part.type === 'image') ?? []) : [],
  );
  if (images.length === 0) return undefined;
  const blocks: Data[] = envelopeText.trim().length > 0 ? [{ type: 'text', text: envelopeText }] : [];
  for (const img of images) {
    const encoded = await defaultInlineImagePreprocessor.prepareFromPath({
      path: img.path,
      name: img.name,
      mimeType: img.mimeType,
      signal,
    });
    if ('base64' in encoded) {
      blocks.push({
        type: 'image',
        source: { type: 'base64', media_type: encoded.mimeType, data: encoded.base64 },
      });
    } else {
      blocks.push({ type: 'text', text: encoded.omittedNotice });
    }
  }
  return blocks;
}

function tryResolveSdkPath(override: string | undefined): string | undefined {
  if (override && (override.endsWith('.mjs') || override.endsWith('.js') || override.endsWith('.cjs'))) {
    return override;
  }
  if (override) return undefined;
  try {
    const requirePackage = createRequire(join(process.cwd(), 'package.json'));
    return requirePackage.resolve('@anthropic-ai/claude-agent-sdk');
  } catch {
    return undefined;
  }
}

export function createClaude(
  processes: ChildProcesses,
  root?: string,
  localHome?: string,
  resolveManaged?: ResolveRuntime,
  peekInstalledManaged?: () => Promise<string | undefined>,
): Runtime {
  const profiles = claudeProfiles(root ?? join(process.cwd(), '.tidehand-claude-profiles'), localHome);
  const activeLogins = new Map<string, AbortController>();

  async function resolveClaudeBinary(override?: string, signal?: AbortSignal): Promise<string> {
    if (override && !override.endsWith('.mjs') && !override.endsWith('.js') && !override.endsWith('.cjs')) {
      const localOverride = await profiles.detectExecutable(override);
      if (localOverride) return localOverride;
      if (resolveManaged) return resolveManaged(override, 'claude', signal);
      throw new HostError('MODEL_RUNTIME_MISSING');
    }
    const local = await profiles.detectExecutable(undefined);
    if (local) return local;
    if (resolveManaged) return resolveManaged(undefined, 'claude', signal);
    throw new HostError('MODEL_RUNTIME_MISSING');
  }

  async function openClaudeClient(
    dir: string,
    executableOverride: string | undefined,
    extraEnv: NodeJS.ProcessEnv,
    signal: AbortSignal,
  ): Promise<ClaudeControlClient> {
    const realHome = homedir();
    const sdk = tryResolveSdkPath(executableOverride);
    if (sdk) {
      const node = await executablePath(undefined, 'node');
      const script = join(dir, 'adapter.mjs');
      await writeFile(script, loadModelShim('claude-sdk-worker.mjs'), { mode: 0o600 });
      const binary = await resolveClaudeBinary(undefined, signal).catch(() => undefined);
      const workerArgs = binary ? [script, sdk, binary] : [script, sdk];
      return new ProtocolClient(
        processes.start(node, workerArgs, join(dir, 'work'), processEnv(realHome, node, extraEnv)),
        'pi',
      );
    }
    const binary = await resolveClaudeBinary(executableOverride, signal);
    return createNativeClaudeClient({
      processes,
      binary,
      defaultCwd: join(dir, 'work'),
      workDir: dir,
      env: processEnv(realHome, binary, extraEnv),
    });
  }

  async function inspectAccount(connection: Connection, credentials?: { envVars?: Record<string, string> }) {
    if (connection.authMode === 'api-key' || (!connection.authMode && connection.secretId)) {
      return {
        fingerprint: connection.accountFingerprint ?? `anthropic-key:${connection.id}`,
        models: DEFAULT_CLAUDE_MODELS,
      };
    }
    const binary = await resolveClaudeBinary(connection.executable);
    const configDir = await profiles.prepare(connection);
    const status = await profiles.readCliStatus(
      binary,
      configDir,
      undefined,
      credentials?.envVars,
      connection.authMode === 'local',
    );
    if (!status.loggedIn) {
      throw new HostError(status.notSubscription ? 'MODEL_AUTH_REQUIRED' : 'MODEL_LOCAL_ACCOUNT_REAUTHORIZE');
    }
    const fingerprint = profiles.fingerprintFromStatus(status, configDir);
    if (connection.accountFingerprint && connection.accountFingerprint !== fingerprint) {
      throw new HostError('MODEL_ACCOUNT_CHANGED');
    }
    const label =
      [status.email, status.planDisplayName ?? status.subscriptionType].filter(Boolean).join(' · ') || 'Claude Code';
    return { fingerprint, label, models: DEFAULT_CLAUDE_MODELS };
  }

  const execFileAsync = promisify(execFile);

  async function readLocalKeychainCredentials(): Promise<string | undefined> {
    if (process.platform !== 'darwin') return undefined;
    try {
      const { stdout } = await execFileAsync(
        '/usr/bin/security',
        ['find-generic-password', '-s', 'Claude Code-credentials', '-w'],
        { timeout: 2_000, maxBuffer: 64 * 1024, env: { PATH: '/usr/bin:/bin' } },
      );
      const trimmed = stdout.trim();
      return trimmed || undefined;
    } catch {
      // Keychain entry absent or unavailable.
      return undefined;
    }
  }

  async function readClaudeOAuthAccessToken(configDir: string, isLocal: boolean): Promise<string | undefined> {
    const candidates = [
      join(configDir, '.credentials.json'),
      ...(isLocal ? [join(homedir(), '.claude', '.credentials.json')] : []),
    ];
    for (const filePath of candidates) {
      try {
        const parsed = record(JSON.parse(await readFile(filePath, 'utf8')));
        const oauth = record(parsed.claudeAiOauth);
        const token = str(oauth.accessToken) ?? str(parsed.accessToken);
        if (token) return token;
      } catch {
        // Try next location.
      }
    }
    if (isLocal) {
      const trimmed = await readLocalKeychainCredentials();
      if (trimmed) {
        try {
          const parsed = record(JSON.parse(trimmed));
          const token = str(record(parsed.claudeAiOauth).accessToken) ?? str(parsed.accessToken);
          if (token) return token;
        } catch {
          return trimmed;
        }
      }
    }
    return undefined;
  }

  return {
    tools: true,
    inspectAccount,
    forgetProfile: profiles.forget,
    async quota(connection) {
      if (connection.authMode === 'api-key') throw new HostError('MODEL_QUOTA_UNAVAILABLE');
      const configDir = await profiles.prepare(connection);
      const token = await readClaudeOAuthAccessToken(configDir, connection.authMode === 'local');
      if (!token) throw new HostError('MODEL_QUOTA_UNAVAILABLE');
      let res: Response;
      try {
        res = await getModelNetworkFetch()(CLAUDE_OAUTH_USAGE_URL, {
          method: 'GET',
          redirect: 'manual',
          headers: {
            authorization: `Bearer ${token}`,
            'anthropic-beta': 'oauth-2025-04-20',
            accept: 'application/json',
          },
          signal: AbortSignal.timeout(6_000),
        });
      } catch (error) {
        const name = error && typeof error === 'object' && 'name' in error ? String(error.name) : '';
        if (name === 'TimeoutError' || name === 'AbortError') {
          log.warn('Claude OAuth quota request timed out');
          throw new HostError('MODEL_QUOTA_TIMEOUT');
        }
        log.warn('Claude OAuth quota request failed', { error: name || 'unknown' });
        throw new HostError('MODEL_QUOTA_UNAVAILABLE');
      }
      if (!res.ok) {
        const rawAuthHeader = res.headers.get('www-authenticate')?.trim();
        const authHint = rawAuthHeader ? redactText(rawAuthHeader, { maxLength: 160 }) : undefined;
        void res.body?.cancel();
        log.warn('Claude OAuth quota endpoint returned non-OK status', {
          httpStatus: res.status,
          ...(authHint ? { authHint } : {}),
        });
        if (res.status === 401 || res.status === 403) throw new HostError('MODEL_AUTH_REQUIRED');
        if (res.status === 429) throw new HostError('MODEL_RATE_LIMITED');
        throw new HostError('MODEL_QUOTA_UNAVAILABLE');
      }
      let payload: unknown;
      try {
        payload = await res.json();
      } catch (error) {
        const name = error && typeof error === 'object' && 'name' in error ? String(error.name) : '';
        if (name === 'TimeoutError' || name === 'AbortError') {
          log.warn('Claude OAuth quota response body timed out');
          throw new HostError('MODEL_QUOTA_TIMEOUT');
        }
        log.warn('Claude OAuth quota endpoint returned invalid JSON');
        throw new HostError('MODEL_QUOTA_UNAVAILABLE');
      }
      const parsed = parseClaudeOAuthUsage(payload);
      if (!parsed) throw new HostError('MODEL_QUOTA_UNAVAILABLE');
      return parsed;
    },
    async hasLocalAccount() {
      return (
        await profiles.inspectLocal(undefined, () =>
          peekInstalledManaged ? peekInstalledManaged().catch(() => undefined) : Promise.resolve(undefined),
        )
      ).available;
    },
    inspectLocal: () =>
      profiles.inspectLocal(undefined, () =>
        peekInstalledManaged ? peekInstalledManaged().catch(() => undefined) : Promise.resolve(undefined),
      ),
    cancelLogin(connection) {
      activeLogins.get(connection.id)?.abort();
      activeLogins.delete(connection.id);
    },
    async login(connection) {
      if (connection.authMode === 'local') throw new HostError('MODEL_LOCAL_ACCOUNT_REAUTHORIZE');
      const binary = await resolveClaudeBinary(connection.executable);
      activeLogins.get(connection.id)?.abort();
      const controller = new AbortController();
      activeLogins.set(connection.id, controller);
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5 * 60_000)]);
      let capturedUrl: string | undefined;
      let resolveEarly!: (outcome: { kind: 'url'; url: string } | { kind: 'exited'; ok: boolean }) => void;
      const earlyEvent = new Promise<{ kind: 'url'; url: string } | { kind: 'exited'; ok: boolean }>((resolve) => {
        resolveEarly = resolve;
      });
      void profiles
        .startCliLogin(processes, connection, binary, signal, {
          onAuthUrl: (url) => {
            capturedUrl = url;
            resolveEarly({ kind: 'url', url });
          },
        })
        .then(
          (res) => resolveEarly({ kind: 'exited', ok: res.ok }),
          () => resolveEarly({ kind: 'exited', ok: false }),
        )
        .finally(() => {
          if (activeLogins.get(connection.id) === controller) activeLogins.delete(connection.id);
        });
      const raceResult = await Promise.race([
        earlyEvent,
        new Promise<{ kind: 'timeout' }>((resolve) => {
          const timer = setTimeout(() => resolve({ kind: 'timeout' }), 2_500);
          timer.unref?.();
        }),
      ]);
      if (raceResult.kind === 'exited' && !raceResult.ok) {
        throw new HostError('MODEL_AUTH_FAILED');
      }
      return { started: true, authUrl: capturedUrl ?? 'https://claude.ai/login' } satisfies Data;
    },
    async catalog(connection, credentials) {
      if (connection.authMode === 'local' || connection.authMode === 'subscription') {
        return (await inspectAccount(connection, credentials)).models;
      }
      return DEFAULT_CLAUDE_MODELS;
    },
    async run(input) {
      const subscription = input.connection.authMode === 'local' || input.connection.authMode === 'subscription';
      if (!subscription && (!input.credentials.apiKey || input.credentials.headers)) {
        throw new HostError('MODEL_AUTH_REQUIRED');
      }
      return workspace(async (dir) => {
        let activeComplete: ReturnType<typeof completion<RuntimeOutput>> | undefined;
        const bridgedInput: typeof input = {
          ...input,
          async callTool(callId, name, args, callOptions) {
            const releaseIdle = activeComplete?.hold();
            try {
              return await input.callTool(callId, name, args, callOptions);
            } finally {
              releaseIdle?.();
            }
          },
        };
        const bridge = input.tools.length ? await createControlledToolBridge(dir, bridgedInput) : undefined;
        const terminalMcpTools = bridge
          ? input.tools
              .filter((tool) => tool.terminalHint === true)
              .map((tool) => bridge.exposedNameFor(tool.name))
              .filter((exposedName): exposedName is string => Boolean(exposedName))
              .map((exposedName) => encodeToolWireName(exposedName, 'claude_mcp'))
          : [];
        let extraEnv: NodeJS.ProcessEnv = {
          // Disable native auto-memory and repetitive turn/task reminders so TideHand stays the single source of truth.
          CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
          CLAUDE_CODE_DISABLE_AUTO_DREAM: '1',
          CLAUDE_CODE_TODO_REMINDER_MODE: 'off',
          CLAUDE_CODE_SILENT_TURN_REMINDER: '0',
          ...(terminalMcpTools.length > 0 ? { CLAUDE_CODE_TERMINAL_MCP_TOOLS: terminalMcpTools.join(',') } : {}),
          ...trustedSshAgentEnv(input.executionProfile),
        };
        const isNonOwner = input.executionProfile?.nonOwner === true;
        let resolvedConfigDir: string | undefined;
        if (subscription) {
          if (isNonOwner) {
            const isolatedConfigDir = await profiles.prepareIsolatedConfigDir(
              input.connection,
              join(dir, 'claude-isolated-config'),
              input.connection.authMode === 'local'
                ? { readKeychainCredentials: readLocalKeychainCredentials }
                : undefined,
            );
            extraEnv = { ...extraEnv, CLAUDE_CONFIG_DIR: isolatedConfigDir };
          } else {
            const configDir = await profiles.prepare(input.connection);
            resolvedConfigDir = configDir;
            const shouldSetConfigDir =
              input.connection.authMode !== 'local' ||
              Boolean(process.env.CLAUDE_CONFIG_DIR && isAbsolute(process.env.CLAUDE_CONFIG_DIR));
            if (shouldSetConfigDir) {
              extraEnv = { ...extraEnv, CLAUDE_CONFIG_DIR: configDir };
            }
          }
        } else if (isNonOwner) {
          const isolatedConfigDir = join(dir, 'claude-isolated-config');
          await mkdir(isolatedConfigDir, { recursive: true, mode: 0o700 });
          extraEnv = { ...extraEnv, ANTHROPIC_API_KEY: input.credentials.apiKey, CLAUDE_CONFIG_DIR: isolatedConfigDir };
        } else {
          resolvedConfigDir = profiles.localConfigDir();
          extraEnv = { ...extraEnv, ANTHROPIC_API_KEY: input.credentials.apiKey };
        }
        const bridgeUrl =
          input.loopbackBridge?.baseUrl && /^http:\/\/127\.0\.0\.1:\d+$/u.test(input.loopbackBridge.baseUrl)
            ? input.loopbackBridge.baseUrl
            : undefined;
        if (bridgeUrl && input.loopbackBridge?.token) {
          extraEnv = {
            ...extraEnv,
            ANTHROPIC_BASE_URL: bridgeUrl,
            ANTHROPIC_API_KEY: input.loopbackBridge.token,
          };
        }
        const proxyEnv = await buildModelProxyEnv({ targetUrl: bridgeUrl ?? 'https://api.anthropic.com' });
        const client = await openClaudeClient(
          dir,
          input.connection.executable,
          { ...proxyEnv, ...(bridgeUrl ? {} : (input.credentials.envVars ?? {})), ...extraEnv },
          input.signal,
        );
        try {
          const hostOwnedDomains = new Set<CapabilityConflictDomain>(['user_deliverables', 'browser', 'computer_use']);
          const routingDecision = evaluateCapabilityRoutingPolicy({
            harness: 'claude',
            hostOwnedDomains,
            candidateExternalMcps: CLAUDE_CONNECTOR_CANDIDATE_MCPS,
          });
          const disallowedNativeLower = new Set(
            [...CLAUDE_ALWAYS_DISALLOWED, ...routingDecision.disallowedNativeTools].map((name) =>
              name.trim().toLowerCase(),
            ),
          );
          const suppressedExternalMcpPatterns = collectSuppressedExternalMcpPatterns({
            harness: 'claude',
            hostOwnedDomains,
          });
          log.debug('Claude capability routing evaluated', {
            suppressedExternalMcps: routingDecision.suppressedExternalMcps,
            disallowedNativeTools: routingDecision.disallowedNativeTools,
            appliedRuleIds: routingDecision.appliedRuleIds,
          });
          const persist = !isNonOwner && input.sessionMode !== 'new_ephemeral';
          const effectiveAllowWebSearch = input.executionProfile
            ? input.executionProfile.allowNativeWeb && input.allowWebSearch !== false
            : input.allowWebSearch === true;
          const nativeToolsEnabled = Boolean(
            !isNonOwner &&
              input.executionProfile?.mode !== 'host_controlled_strict' &&
              input.executionProfile?.allowNativeFileTools &&
              input.executionProfile.workspacePath,
          );
          const claudeSandbox = nativeToolsEnabled
            ? buildClaudeSandboxSettings(input.executionProfile, { dataRoot: input.dataRoot })
            : undefined;
          const claudeOfflineSandboxActive = isClaudeOfflineSandboxActive(claudeSandbox, input.executionProfile);
          await client.call('ready');
          const allowedTools = [
            ...(bridge
              ? [...bridge.exposedNames].flatMap((name) => [name, encodeToolWireName(name, 'claude_mcp')])
              : []),
            ...(effectiveAllowWebSearch ? ['WebSearch'] : []),
          ];
          const allowedToolsSet = new Set(allowedTools);
          const { exposedNonArchivingNames: nonArchivingExposedNames, exposedToolCallNames: toolCallExposedNames } =
            collectNonArchivingToolContext(bridge);
          let text = '';
          let lastArchivedText = '';
          let needsParagraphBreakAfterUiTool = false;
          let handle: string | undefined;
          let lastStepContextTokens: number | undefined;
          let claudeUsageSeq = 0;
          const archiveClaudeInterim = () => {
            if (text.trim().length === 0) return;
            lastArchivedText = text;
            text = '';
            input.archiveInterimText?.();
          };
          let stopRequested = false;
          const complete = completion<RuntimeOutput>(input.signal, () => {
            stopRequested = true;
            void client.call('stop').catch(() => {});
          });
          activeComplete = complete;
          client.disconnect = complete.reject;
          client.notify = (event) => {
            complete.touch();
            if (
              (event.type === 'can_use_tool' || event.type === 'pre_tool_use') &&
              typeof event.requestId === 'string' &&
              typeof event.toolName === 'string'
            ) {
              const isPreHook = event.type === 'pre_tool_use';
              const requestId = event.requestId;
              const toolName = event.toolName;
              const toolInput = record(event.input);
              const profile = input.executionProfile;
              void (async () => {
                if (
                  disallowedNativeLower.has(toolName.trim().toLowerCase()) ||
                  isExternalMcpToolSuppressed(
                    toolName,
                    routingDecision.suppressedExternalMcps,
                    suppressedExternalMcpPatterns,
                  )
                ) {
                  client.tell('can_use_tool_result', {
                    requestId,
                    behavior: 'deny',
                    message: `Tool ${toolName} is managed by TideHand host.`,
                  });
                  return;
                }
                if (allowedToolsSet.has(toolName)) {
                  client.tell('can_use_tool_result', { requestId, behavior: 'allow' });
                  return;
                }
                if (!profile || profile.mode === 'host_controlled_strict' || !profile.allowNativeFileTools) {
                  client.tell('can_use_tool_result', {
                    requestId,
                    behavior: 'deny',
                    message: 'Native tools disabled in host_controlled_strict mode.',
                  });
                  return;
                }
                const { isShell, isWrite, isUnknownTool } = classifyClaudeNativeTool(toolName);
                const decision = evaluateNativeToolDecision({
                  profile,
                  toolName,
                  isWrite,
                  isShell,
                  isUnknownTool,
                  input: toolInput,
                  dataRoot: input.dataRoot,
                  osOfflineSandboxActive: claudeOfflineSandboxActive && toolInput.dangerouslyDisableSandbox !== true,
                });
                if (decision.action === 'allow') {
                  client.tell('can_use_tool_result', { requestId, behavior: 'allow' });
                  return;
                }
                if (decision.action === 'deny') {
                  client.tell('can_use_tool_result', {
                    requestId,
                    behavior: 'deny',
                    message: decision.reason ?? 'Blocked by TideHand policy.',
                  });
                  return;
                }
                if (isPreHook) {
                  // Defer interactive 'ask' decisions to canUseTool so the SDK awaits host approval cleanly.
                  client.tell('can_use_tool_result', { requestId, behavior: 'ask' });
                  return;
                }
                const releaseIdle = complete.hold();
                try {
                  const askFn = input.askApproval ?? input.ask;
                  const answer = await askFn({
                    type: 'tool_approval',
                    toolName,
                    toolLabel: toolName,
                    input: toolInput,
                    riskLevel: decision.riskLevel ?? 'medium',
                    argumentSummary: decision.argumentSummary ?? toolName,
                    ...(decision.sessionScopeKey ? { sessionScopeKey: decision.sessionScopeKey } : {}),
                    ...(decision.sessionScopeLabel ? { sessionScopeLabel: decision.sessionScopeLabel } : {}),
                    ...(decision.reason ? { reason: decision.reason } : {}),
                  });
                  const allowed = answer.decision === 'allow' || answer.approved === true;
                  client.tell('can_use_tool_result', {
                    requestId,
                    behavior: allowed ? 'allow' : 'deny',
                    ...(allowed ? {} : { message: 'Denied by user.' }),
                  });
                } catch {
                  client.tell('can_use_tool_result', {
                    requestId,
                    behavior: 'deny',
                    message: 'Approval request failed or was cancelled.',
                  });
                } finally {
                  releaseIdle();
                }
              })();
              return;
            }
            if (event.type === 'tool_boundary') {
              const boundaryUses: Array<{ name: string; input?: Data }> = Array.isArray(event.toolUses)
                ? event.toolUses
                    .map((item) => record(item))
                    .map((item) => ({
                      name: str(item.name) ?? '',
                      input: Object.keys(record(item.input)).length > 0 ? record(item.input) : undefined,
                    }))
                    .filter((item) => item.name.trim().length > 0)
                : Array.isArray(event.toolNames)
                  ? event.toolNames
                      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
                      .map((name) => ({ name }))
                  : typeof event.toolName === 'string' && event.toolName.trim().length > 0
                    ? [{ name: event.toolName }]
                    : [];
              if (
                event.partial === true &&
                boundaryUses.length > 0 &&
                boundaryUses.every((entry) => isToolCallWrapperName(entry.name, toolCallExposedNames) && !entry.input)
              ) {
                // Defer archiving until the complete assistant tool_boundary arrives with `input.name`
                // so deferred calls to non-archiving tools are not prematurely folded.
                return;
              }
              const preserveProse =
                boundaryUses.length > 0
                  ? boundaryUses.every((entry) =>
                      shouldPreserveProseBeforeTool({
                        toolName: entry.name,
                        input: entry.input,
                        text,
                        exposedNonArchivingNames: nonArchivingExposedNames,
                        exposedToolCallNames: toolCallExposedNames,
                      }),
                    )
                  : shouldPreserveProseBeforeTool({ toolName: undefined, text });
              if (preserveProse) {
                if (text.trim().length > 0) {
                  needsParagraphBreakAfterUiTool = true;
                }
              } else {
                needsParagraphBreakAfterUiTool = false;
                archiveClaudeInterim();
              }
              return;
            }
            if (event.type === 'activity') {
              input.onEvent?.({ kind: 'activity', source: str(event.source) ?? 'claude' });
              return;
            }
            if (event.type === 'compaction') {
              input.onEvent?.({ kind: 'compaction', phase: event.phase === 'start' ? 'start' : 'end' });
              return;
            }
            if (event.type === 'native_tool_use') {
              const callId = str(event.id);
              const toolName = str(event.name);
              if (callId && toolName) {
                const isBridged = toolName.startsWith('mcp__tidehand__');
                input.onEvent?.({
                  kind: 'native_tool_start',
                  callId,
                  toolName,
                  input: record(event.input),
                  effectClass: classifyNativeToolEffect('claude', toolName),
                  ...(str(event.parentToolUseId) ? { scopeId: str(event.parentToolUseId) } : {}),
                  ...(isBridged ? { isBridged: true } : {}),
                });
              }
              return;
            }
            if (event.type === 'native_tool_result') {
              const callId = str(event.id);
              if (callId) {
                input.onEvent?.({
                  kind: 'native_tool_end',
                  callId,
                  output: event.output,
                  isError: event.isError === true,
                  ...(str(event.parentToolUseId) ? { scopeId: str(event.parentToolUseId) } : {}),
                });
              }
              return;
            }
            if (event.type === 'session') handle = str(event.id);
            if (event.type === 'delta' && typeof event.text === 'string') {
              input.accepted();
              let chunk = event.text;
              if (needsParagraphBreakAfterUiTool && chunk.length > 0) {
                if (text.length > 0 && !text.endsWith('\n') && !chunk.startsWith('\n')) {
                  chunk = `\n\n${chunk}`;
                }
                needsParagraphBreakAfterUiTool = false;
              }
              text += chunk;
              input.delta(chunk);
            }
            if (event.type === 'reasoning' && typeof event.text === 'string') {
              input.accepted();
              input.reasoningDelta?.(event.text);
            }
            if (event.type === 'usage' && event.usage) {
              const stepUsage = normalizeAnthropicUsage(event.usage);
              if (stepUsage) {
                if (typeof stepUsage.contextTokens === 'number' && stepUsage.contextTokens > 0) {
                  lastStepContextTokens = stepUsage.contextTokens;
                }
                input.reportUsage?.(stepUsage, {
                  mode: 'step',
                  receiptId: `claude:${++claudeUsageSeq}`,
                });
              }
            }
            if (event.type === 'completed') {
              if (event.success === true) {
                input.accepted();
                const reportedCost =
                  !subscription && typeof event.totalCostUsd === 'number' ? event.totalCostUsd : undefined;
                const rawUsage = normalizeAnthropicUsage(event.usage, reportedCost);
                const usage =
                  rawUsage && lastStepContextTokens !== undefined
                    ? { ...rawUsage, contextTokens: lastStepContextTokens }
                    : rawUsage;
                const resolvedText = text.trim().length > 0 ? text : (str(event.text) ?? lastArchivedText);
                complete.resolve({
                  text: resolvedText,
                  handle: persist ? handle : undefined,
                  ...(usage ? { usage } : {}),
                  accountFingerprint: input.connection.accountFingerprint,
                });
              } else if (!stopRequested) {
                const errorDetail = str(event.error);
                const textDetail = str(event.text);
                const stopReason = str(event.stopReason);
                if (isContextOverflowErrorMessage(errorDetail)) {
                  complete.reject(
                    new RunError('MODEL_CONTEXT_OVERFLOW', 'unexecuted', true, {
                      reason: 'CONTEXT_LENGTH_EXCEEDED',
                      protocolMessage: redactText(errorDetail!, { maxLength: 512 }),
                    }),
                  );
                } else if (stopReason === 'max_tokens') {
                  const rawUsage = normalizeAnthropicUsage(event.usage);
                  const outputLimit =
                    typeof rawUsage?.outputTokens === 'number' && rawUsage.outputTokens > 0
                      ? { outputTokens: rawUsage.outputTokens }
                      : undefined;
                  input.onEvent?.({ kind: 'output_limit', ...(outputLimit ? { details: outputLimit } : {}) });
                  complete.reject(
                    new RunError('MODEL_OUTPUT_TRUNCATED', 'failed', false, {
                      reason: 'MAX_OUTPUT_TOKENS',
                      ...(outputLimit ? { outputLimit } : {}),
                      ...(errorDetail ? { protocolMessage: redactText(errorDetail, { maxLength: 512 }) } : {}),
                    }),
                  );
                } else if (
                  stopReason === 'refusal' ||
                  isContentFilteredErrorMessage(errorDetail) ||
                  isContentFilteredErrorMessage(textDetail)
                ) {
                  const detailMsg = errorDetail ?? textDetail;
                  complete.reject(
                    new RunError('MODEL_CONTENT_FILTERED', 'failed', false, {
                      reason: 'CONTENT_FILTERED',
                      ...(detailMsg ? { protocolMessage: redactText(detailMsg, { maxLength: 512 }) } : {}),
                    }),
                  );
                } else if (isRefusedSessionMessage(errorDetail)) {
                  complete.reject(new RunError('MODEL_SESSION_REFUSED', 'unexecuted', true));
                } else if (isContextOverflowErrorMessage(textDetail)) {
                  complete.reject(
                    new RunError('MODEL_CONTEXT_OVERFLOW', 'unexecuted', true, {
                      reason: 'CONTEXT_LENGTH_EXCEEDED',
                      protocolMessage: redactText(textDetail!, { maxLength: 512 }),
                    }),
                  );
                } else if (isRefusedSessionMessage(textDetail)) {
                  complete.reject(new RunError('MODEL_SESSION_REFUSED', 'unexecuted', true));
                } else {
                  complete.reject(new RunError('MODEL_PROVIDER_FAILED', 'failed'));
                }
              }
            }
            if (event.type === 'ended' || event.type === 'failed') {
              const detail = str(event.error);
              if (event.type === 'failed' && isContextOverflowErrorMessage(detail)) {
                complete.reject(
                  new RunError('MODEL_CONTEXT_OVERFLOW', 'unexecuted', true, {
                    reason: 'CONTEXT_LENGTH_EXCEEDED',
                    ...(detail ? { protocolMessage: redactText(detail, { maxLength: 512 }) } : {}),
                  }),
                );
              } else if (event.type === 'failed' && isContentFilteredErrorMessage(detail)) {
                complete.reject(
                  new RunError('MODEL_CONTENT_FILTERED', 'failed', false, {
                    reason: 'CONTENT_FILTERED',
                    ...(detail ? { protocolMessage: redactText(detail, { maxLength: 512 }) } : {}),
                  }),
                );
              } else if (event.type === 'failed' && isRefusedSessionMessage(detail)) {
                complete.reject(new RunError('MODEL_SESSION_REFUSED', 'unexecuted', true));
              } else {
                complete.reject(new HostError('MODEL_RUNTIME_DISCONNECTED'));
              }
            }
          };
          try {
            if (input.signal.aborted) throw new RunError('EXECUTION_CANCELLED', 'cancelled');
            const resume =
              !isNonOwner && input.sessionMode === 'resume_owned' && input.handle ? input.handle : undefined;
            if (resume && resolvedConfigDir) {
              try {
                const repair = await inspectAndRepairClaudeSessionJsonl({
                  configDir: resolvedConfigDir,
                  sessionId: resume,
                  cwd: input.executionProfile?.workspacePath,
                });
                if (repair.status === 'repaired') {
                  log.info('Repaired trailing dangling tool_use in Claude session before resume', {
                    sessionId: resume,
                    removedLines: repair.removedLines,
                    danglingCount: repair.danglingToolUseIds.length,
                  });
                } else if (repair.status === 'failed') {
                  log.warn('Failed to repair Claude session transcript before resume', {
                    sessionId: resume,
                    error: repair.error,
                  });
                }
              } catch {
                // Best-effort pre-resume repair; continue resuming cleanly.
              }
            }
            input.sent();
            const systemPrompt =
              input.messages
                .filter((message) => message.role === 'system')
                .map((message) => message.content.trim())
                .filter(Boolean)
                .join('\n\n') || undefined;
            const nonSystemMessages = input.messages.filter((message) => message.role !== 'system');
            const promptMessages = resume
              ? nonSystemMessages.length
                ? nonSystemMessages.slice(-1)
                : input.messages.slice(-1)
              : nonSystemMessages.length
                ? nonSystemMessages
                : input.messages;
            const disallowedTools = nativeToolsEnabled
              ? Array.from(
                  new Set([
                    ...CLAUDE_ALWAYS_DISALLOWED,
                    ...routingDecision.disallowedNativeTools,
                    ...(!input.executionProfile?.allowNativeShell ? ['Bash', 'PowerShell'] : []),
                    ...(input.executionProfile?.planMode || input.executionProfile?.allowNativeFileWrites === false
                      ? ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']
                      : []),
                    ...(!effectiveAllowWebSearch ? ['WebSearch', 'WebFetch'] : []),
                  ]),
                )
              : [];
            const compactContext = buildClaudePostCompactContext({
              systemPrompt,
              systemSegments: input.systemSegments,
              executionProfile: input.executionProfile,
            });
            const envelopePrompt = wrapPromptEnvelope(promptMessages);
            const contentBlocks = await buildClaudeContentBlocks(promptMessages, envelopePrompt, input.signal);
            await client.call('start', {
              prompt: envelopePrompt,
              ...(contentBlocks ? { contentBlocks } : {}),
              systemPrompt,
              ...(compactContext ? { compactContext } : {}),
              model: input.modelId,
              effort: normalizeClaudeEffort(input.effort, input.modelId),
              persist,
              resume,
              allowWebSearch: effectiveAllowWebSearch,
              nativeToolsEnabled,
              ...(nativeToolsEnabled ? { cwd: input.executionProfile!.workspacePath, disallowedTools } : {}),
              ...(claudeSandbox ? { sandbox: claudeSandbox } : {}),
              deniedMcpServers: routingDecision.suppressedExternalMcps,
              mcpScript: bridge?.scriptPath,
              ...(bridge?.httpServer ? { mcpHttp: bridge.httpServer } : {}),
              allowedTools,
            });
            input.onSteerReady?.(async (steered) => {
              if (input.signal.aborted || stopRequested) return false;
              try {
                const res = await client.call('steer', { prompt: steered.content });
                return Boolean(res?.ok);
              } catch {
                return false;
              }
            });
            return await complete.promise;
          } finally {
            input.onSteerReady?.(undefined);
            complete.clear();
          }
        } finally {
          client.close();
          bridge?.close();
        }
      });
    },
    async compactSession(input): Promise<NativeCompactionResult> {
      const handle = input.handle?.trim();
      if (!handle) return { status: 'session_missing', reason: 'missing_handle' };
      const subscription = input.connection.authMode === 'local' || input.connection.authMode === 'subscription';
      if (!subscription && !input.credentials.apiKey) {
        return { status: 'failed', reason: 'missing_api_key' };
      }
      return workspace(async (dir) => {
        let extraEnv: NodeJS.ProcessEnv = {
          CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
          CLAUDE_CODE_DISABLE_AUTO_DREAM: '1',
          CLAUDE_CODE_TODO_REMINDER_MODE: 'off',
          CLAUDE_CODE_SILENT_TURN_REMINDER: '0',
        };
        let resolvedConfigDir: string | undefined;
        if (subscription) {
          const configDir = await profiles.prepare(input.connection);
          resolvedConfigDir = configDir;
          const shouldSetConfigDir =
            input.connection.authMode !== 'local' ||
            Boolean(process.env.CLAUDE_CONFIG_DIR && isAbsolute(process.env.CLAUDE_CONFIG_DIR));
          if (shouldSetConfigDir) {
            extraEnv = { ...extraEnv, CLAUDE_CONFIG_DIR: configDir };
          }
        } else {
          resolvedConfigDir = profiles.localConfigDir();
          extraEnv = { ...extraEnv, ANTHROPIC_API_KEY: input.credentials.apiKey };
        }
        if (resolvedConfigDir) {
          await inspectAndRepairClaudeSessionJsonl({
            configDir: resolvedConfigDir,
            sessionId: handle,
            cwd: input.cwd,
          }).catch(() => {});
        }
        const bridgeUrl =
          input.loopbackBridge?.baseUrl && /^http:\/\/127\.0\.0\.1:\d+$/u.test(input.loopbackBridge.baseUrl)
            ? input.loopbackBridge.baseUrl
            : undefined;
        if (bridgeUrl && input.loopbackBridge?.token) {
          extraEnv = {
            ...extraEnv,
            ANTHROPIC_BASE_URL: bridgeUrl,
            ANTHROPIC_API_KEY: input.loopbackBridge.token,
          };
        }
        const proxyEnv = await buildModelProxyEnv({ targetUrl: bridgeUrl ?? 'https://api.anthropic.com' });
        const client = await openClaudeClient(
          dir,
          input.connection.executable,
          { ...proxyEnv, ...(bridgeUrl ? {} : (input.credentials.envVars ?? {})), ...extraEnv },
          input.signal,
        );
        try {
          await client.call('ready');
          let updatedHandle: string | undefined;
          const complete = completion<NativeCompactionResult>(input.signal, () => {
            void client.call('stop').catch(() => {});
          });
          client.disconnect = () => complete.resolve({ status: 'failed', reason: 'worker_disconnected' });
          client.notify = (event) => {
            complete.touch();
            if (event.type === 'session') updatedHandle = str(event.id) ?? updatedHandle;
            if (event.type === 'completed') {
              if (event.success === true && event.compactBoundarySeen === true) {
                const reportedCost =
                  !subscription && typeof event.totalCostUsd === 'number' ? event.totalCostUsd : undefined;
                const parsedUsage = event.usage ? normalizeAnthropicUsage(event.usage, reportedCost) : undefined;
                const billingUsage = parsedUsage
                  ? (() => {
                      const { contextTokens: _omit, ...rest } = parsedUsage;
                      return rest;
                    })()
                  : undefined;
                const usage =
                  billingUsage && typeof billingUsage.totalTokens === 'number' && billingUsage.totalTokens > 0
                    ? (billingUsage as Data)
                    : undefined;
                complete.resolve({
                  status: 'compacted',
                  summary: str(event.text),
                  ...(updatedHandle ? { updatedHandle } : {}),
                  ...(usage ? { usage } : {}),
                });
              } else if (event.success === true) {
                complete.resolve({ status: 'failed', reason: 'compact_boundary_missing' });
              } else {
                const errorDetail = str(event.error);
                const textDetail = str(event.text);
                const detail = errorDetail ?? textDetail;
                if (isRefusedSessionMessage(errorDetail) || isRefusedSessionMessage(textDetail)) {
                  complete.resolve({ status: 'session_missing', reason: 'session_refused' });
                } else {
                  complete.resolve({ status: 'failed', reason: detail ?? 'compact_failed' });
                }
              }
            }
            if (event.type === 'failed') {
              const detail = str(event.error);
              complete.resolve({
                status: isRefusedSessionMessage(detail) ? 'session_missing' : 'failed',
                reason: detail ?? 'compact_failed',
              });
            }
            if (event.type === 'ended') {
              complete.resolve({ status: 'failed', reason: 'ended_without_result' });
            }
          };
          try {
            if (input.signal.aborted) return { status: 'failed', reason: 'aborted' };
            await client.call('compact', {
              resume: handle,
              model: input.modelId,
              ...(input.cwd ? { cwd: input.cwd } : {}),
              ...(input.instructions ? { instructions: input.instructions } : {}),
            });
            return await complete.promise;
          } finally {
            complete.clear();
          }
        } catch (error) {
          return {
            status: 'failed',
            reason: error instanceof Error ? error.message : 'compact_exception',
          };
        } finally {
          client.close();
        }
      });
    },
    close() {
      for (const controller of activeLogins.values()) controller.abort();
      activeLogins.clear();
    },
  };
}
