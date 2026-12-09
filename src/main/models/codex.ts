import { createHash, randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { RateWindow, RouteQuota } from '../../shared/model-routing';
import {
  HostError,
  type Data,
  type ImageGenerationUiBlock,
  type NativeCompactionResult,
  type ToolDefinition,
} from '../../shared/host';
import { formatToolErrorText } from '../../shared/tool-errors';
import { createLogger } from '../diagnostics/logger';
import { redactText } from '../diagnostics/redact';
const log = createLogger('models:codex');
import {
  CODEX_BUNDLED_CANDIDATE_PLUGINS,
  collectSuppressedExternalMcpPatterns,
  evaluateCapabilityRoutingPolicy,
  formatCodexDisabledPluginsCliArg,
  isExternalMcpToolSuppressed,
  type CapabilityConflictDomain,
} from '../policy/capability-routing';
import { computeCodexTurnDelta, parseCodexCounter, type TokenCounterSnapshot } from '../../shared/usage-normalize';
import {
  buildCodexDeveloperInstructions,
  formatCodexHandle,
  formatCodexTurnText,
  parseCodexHandle,
} from './codex-prompt';
import { extractCodexItemObservationEvent, isCodexOutputLimitError } from './codex-item-events';
import { codexProfiles } from './codex-profile';
import * as codexPerms from './codex-permissions';
import { evaluateNativeToolDecision, trustedSshAgentEnv } from './execution-profile';
import { parseCodexImageGenerationItem, resolveCodexGeneratedImage } from './image-generation';
import { formatCodexToolContentItems } from './mcp-result-format';
import type { ResolveRuntime } from './runtimes/manager';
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
import {
  failureCode,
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

export function codexQuota(value: unknown, observedAt = Date.now()): RouteQuota {
  const snapshot = record(value);
  const windows = [snapshot.primary, snapshot.secondary].flatMap((raw) => {
    const window = record(raw);
    const { usedPercent, resetsAt, windowDurationMins } = window;
    if (typeof usedPercent !== 'number' || !Number.isFinite(usedPercent) || usedPercent < 0) return [];
    return [
      {
        remaining: Math.max(0, 100 - usedPercent),
        resetsAt:
          typeof resetsAt === 'number' && Number.isFinite(resetsAt) && resetsAt > 0 ? resetsAt * 1000 : undefined,
        minutes: typeof windowDurationMins === 'number' && windowDurationMins > 0 ? windowDurationMins : undefined,
      } satisfies RateWindow,
    ];
  });
  const credits = record(snapshot.credits);
  const accountBlocked =
    snapshot.spendControlReached === true ||
    [
      'workspace_owner_credits_depleted',
      'workspace_member_credits_depleted',
      'workspace_owner_usage_limit_reached',
      'workspace_member_usage_limit_reached',
    ].includes(String(snapshot.rateLimitReachedType));
  return {
    windows,
    observedAt,
    credits: credits.hasCredits === true || credits.unlimited === true,
    blocked: accountBlocked,
    ...(accountBlocked ? { accountBlocked: true } : {}),
  };
}

export function codexFastTier(model: Data): string | undefined {
  const tiers = Array.isArray(model.serviceTiers) ? model.serviceTiers.map(record) : [];
  const fast = tiers.find((tier) => str(tier.name)?.trim().toLowerCase() === 'fast' || tier.id === 'fast')?.id;
  if (typeof fast === 'string' && /^[a-zA-Z0-9_-]{1,64}$/u.test(fast)) return fast;
  const legacy = Array.isArray(model.additionalSpeedTiers) ? model.additionalSpeedTiers : [];
  return legacy.includes('fast') ? 'fast' : undefined;
}

export function createCodex(
  processes: ChildProcesses,
  root: string,
  localHome?: string,
  resolveExecutable: ResolveRuntime = executablePath,
): Runtime {
  const profiles = codexProfiles(root, localHome);
  const logins = new Map<string, ProtocolClient>();
  const loginFailures = new Map<string, string>();
  async function connect(
    connection: Connection,
    dir: string,
    timeout?: number,
    signal?: AbortSignal,
    options?: {
      allowWebSearch?: boolean;
      allowNativeShell?: boolean;
      cwd?: string;
      extraEnv?: Record<string, string>;
      suppressedPlugins?: readonly string[];
      loopbackBridge?: { baseUrl: string; token: string };
    },
  ) {
    const exe = await resolveExecutable(connection.executable, 'codex', signal);
    signal?.throwIfAborted();
    const bridgeUrl =
      options?.loopbackBridge?.baseUrl && /^http:\/\/127\.0\.0\.1:\d+\/v1$/u.test(options.loopbackBridge.baseUrl)
        ? options.loopbackBridge.baseUrl
        : undefined;
    // Persist bridged Codex CODEX_HOME under a stable connection-scoped directory (not ephemeral workspace dir)
    // so multi-turn `thread/resume` continues to work across turns.
    const safeBridgeId = connection.id.replace(/[^A-Za-z0-9_-]/gu, '_');
    const profile = bridgeUrl ? join(root, `bridge-${safeBridgeId}`) : await profiles.prepare(connection);
    if (bridgeUrl) await mkdir(profile, { recursive: true, mode: 0o700 });
    // Always use file-backed credentials scoped to the connection's isolated CODEX_HOME
    // so sandboxed HOME directories never fail macOS Keychain lookup (`persist_failed`).
    const webSearchMode = options?.allowWebSearch === true ? 'live' : 'disabled';
    const shellToolFlag = options?.allowNativeShell === true ? 'true' : 'false';
    const proxyEnv = await buildModelProxyEnv({ targetUrl: bridgeUrl ?? 'https://api.openai.com/v1' });
    const pluginsCliArg = formatCodexDisabledPluginsCliArg(options?.suppressedPlugins ?? []);
    const bridgeArgs = bridgeUrl
      ? [
          '-c',
          'model_provider="tidehand_bridge"',
          '-c',
          'model_providers.tidehand_bridge.name="TideHand Bridge"',
          '-c',
          `model_providers.tidehand_bridge.base_url=${JSON.stringify(bridgeUrl)}`,
          '-c',
          'model_providers.tidehand_bridge.wire_api="responses"',
          '-c',
          'model_providers.tidehand_bridge.env_key="TIDEHAND_CODEX_BRIDGE_TOKEN"',
        ]
      : [];
    const client = new ProtocolClient(
      processes.start(
        exe,
        [
          '-c',
          'cli_auth_credentials_store="file"',
          '-c',
          `web_search="${webSearchMode}"`,
          '-c',
          `features.shell_tool=${shellToolFlag}`,
          '-c',
          'features.memories=false',
          '-c',
          'memories.generate_memories=false',
          '-c',
          'memories.use_memories=false',
          ...bridgeArgs,
          ...(pluginsCliArg ? ['-c', pluginsCliArg] : []),
          'app-server',
        ],
        options?.cwd ?? join(dir, 'work'),
        processEnv(dir, exe, {
          ...proxyEnv,
          ...(bridgeUrl ? {} : (options?.extraEnv ?? {})),
          ...(bridgeUrl && options?.loopbackBridge?.token
            ? { TIDEHAND_CODEX_BRIDGE_TOKEN: options.loopbackBridge.token }
            : {}),
          CODEX_HOME: profile,
        }),
      ),
      'jsonrpc',
    );
    try {
      await client.call(
        'initialize',
        {
          clientInfo: { name: 'tidehand', title: 'TideHand', version: '0.1.0' },
          capabilities: { experimentalApi: true },
        },
        timeout,
      );
      client.tell('initialized');
      return client;
    } catch (error) {
      client.close();
      throw error;
    }
  }
  async function accountDetails(
    client: ProtocolClient,
    timeout?: number,
  ): Promise<{ fingerprint: string; label?: string }> {
    let result: Data;
    try {
      result = record((await client.call('account/read', { refreshToken: false }, timeout)).account);
    } catch (error) {
      if (error instanceof ProtocolError && error.method === 'account/read' && error.protocolCode === -32600) {
        throw new HostError('MODEL_AUTH_REQUIRED');
      }
      throw error;
    }
    const id = str(result.accountId) ?? str(result.email);
    if (result.type !== 'chatgpt' || !id) throw new HostError('MODEL_AUTH_REQUIRED');
    const email = str(result.email)?.trim();
    const plan = str(result.planType)?.trim();
    const label = [email, plan].filter(Boolean).join(' · ') || undefined;
    return { fingerprint: createHash('sha256').update(id).digest('hex'), label };
  }
  async function account(client: ProtocolClient, timeout?: number): Promise<string> {
    return (await accountDetails(client, timeout)).fingerprint;
  }
  async function inspectAccount(connection: Connection, credentials?: { envVars?: Record<string, string> }) {
    return workspace(async (dir) => {
      const client = await connect(connection, dir, undefined, undefined, { extraEnv: credentials?.envVars });
      try {
        const { fingerprint, label } = await accountDetails(client);
        if (connection.accountFingerprint && fingerprint !== connection.accountFingerprint) {
          throw new HostError('MODEL_ACCOUNT_CHANGED');
        }
        const models: ListedModel[] = [];
        let cursor: string | undefined;
        for (let page = 0; page < 20; page++) {
          const response = await client.call('model/list', { cursor, limit: 100, includeHidden: false });
          if (!Array.isArray(response.data)) throw new HostError('MODEL_PROTOCOL_ERROR');
          for (const raw of response.data) {
            const model = record(raw);
            const modelId = str(model.model);
            if (!modelId) continue;
            const levels = Array.isArray(model.supportedReasoningEfforts) ? model.supportedReasoningEfforts : [];
            const efforts = levels.flatMap((level) => str(record(level).reasoningEffort) ?? []);
            models.push({
              modelId,
              name: str(model.displayName) ?? modelId,
              efforts,
              fastTier: codexFastTier(model),
              modelKey: 'openai/' + modelId,
              tools: true,
            });
          }
          cursor = str(response.nextCursor);
          if (!cursor) return { fingerprint, label, models };
        }
        throw new HostError('MODEL_CATALOG_TOO_LARGE');
      } finally {
        client.close();
      }
    });
  }
  return {
    tools: true,
    inspectAccount,
    forgetProfile: profiles.forget,
    hasLocalAccount: profiles.hasLocalAccount,
    async inspectLocal() {
      return { available: await profiles.hasLocalAccount() };
    },
    loginError(connection) {
      return loginFailures.get(connection.id);
    },
    cancelLogin(connection) {
      loginFailures.delete(connection.id);
      logins.get(connection.id)?.close();
    },
    async login(connection) {
      if (connection.authMode === 'local') throw new HostError('MODEL_LOCAL_ACCOUNT_REAUTHORIZE');
      loginFailures.delete(connection.id);
      logins.get(connection.id)?.close();
      let reply!: (data: Data) => void;
      let reject!: (error: unknown) => void;
      const result = new Promise<Data>((good, bad) => {
        reply = good;
        reject = bad;
      });
      void workspace(async (dir) => {
        const client = await connect(connection, dir);
        logins.set(connection.id, client);
        const done = completion<Data>(AbortSignal.timeout(300_000), () => {}, 300_000);
        client.disconnect = done.reject;
        client.notify = (frame) => {
          if (frame.method === 'account/login/completed') {
            const params = record(frame.params);
            const ok = params.success === true;
            if (!ok) loginFailures.set(connection.id, 'MODEL_AUTH_FAILED');
            else loginFailures.delete(connection.id);
            done.resolve({ success: ok });
          }
        };
        try {
          const login = await client.call('account/login/start', { type: 'chatgpt' });
          const authUrl = str(login.authUrl);
          if (!authUrl) throw new HostError('MODEL_AUTH_REQUIRED');
          const url = new URL(authUrl);
          if (
            url.protocol !== 'https:' ||
            !['auth.openai.com', 'chatgpt.com'].includes(url.hostname) ||
            url.username ||
            url.password ||
            url.port
          )
            throw new HostError('MODEL_AUTH_URL_INVALID');
          reply({ authUrl, loginId: str(login.loginId) ?? randomUUID() });
          await done.promise;
        } finally {
          done.clear();
          if (logins.get(connection.id) === client) logins.delete(connection.id);
          client.close();
        }
      }).catch(reject);
      return result;
    },
    async quota(connection) {
      return workspace(async (dir) => {
        // Generous RPC timeouts match real Codex app-server cold-start and ChatGPT backend latency
        // (background routing pre-fetch imposes its own outer 2s race budget in `refreshRoutingQuota`).
        const client = await connect(connection, dir, 5_000);
        try {
          if (!connection.accountFingerprint || (await account(client, 8_000)) !== connection.accountFingerprint) {
            throw new HostError('MODEL_ACCOUNT_CHANGED');
          }
          const pickRateLimits = (res: Data): unknown => {
            const byId = record(res.rateLimitsByLimitId);
            if (byId.codex && typeof byId.codex === 'object') return byId.codex;
            return res.rateLimits;
          };
          try {
            const response = await client.call('account/rateLimits/read', {}, 10_000);
            return codexQuota(pickRateLimits(response));
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error ?? '');
            const looksExpired = /\b401\b|token_expired|unauthorized/iu.test(msg);
            if (!looksExpired) throw error;
            // Refresh expired ChatGPT OAuth token and retry once before failing the rate-limit read.
            await client.call('account/read', { refreshToken: true }, 8_000);
            const retried = await client.call('account/rateLimits/read', {}, 10_000);
            return codexQuota(pickRateLimits(retried));
          }
        } finally {
          client.close();
        }
      });
    },
    async catalog(connection) {
      return (await inspectAccount(connection)).models;
    },
    async run(input) {
      return workspace(async (dir) => {
        const profileDir = input.connection.profileId ? join(root, input.connection.profileId) : undefined;
        const execProfile = input.executionProfile;
        const nativeWorkspaceEnabled = Boolean(execProfile?.allowNativeFileTools && execProfile.workspacePath);
        const cwd = nativeWorkspaceEnabled ? execProfile!.workspacePath! : join(dir, 'work');
        const hostOwnedDomains = new Set<CapabilityConflictDomain>(['user_deliverables', 'browser', 'computer_use']);
        const routingDecision = evaluateCapabilityRoutingPolicy({
          harness: 'codex',
          hostOwnedDomains,
          candidatePlugins: CODEX_BUNDLED_CANDIDATE_PLUGINS,
        });
        log.debug('Codex capability routing evaluated', {
          suppressedPlugins: routingDecision.suppressedPlugins,
          disallowedNativeTools: routingDecision.disallowedNativeTools,
          appliedRuleIds: routingDecision.appliedRuleIds,
        });
        const suppressedExternalMcpPatterns = collectSuppressedExternalMcpPatterns({
          harness: 'codex',
          hostOwnedDomains,
        });
        const client = await connect(input.connection, dir, undefined, input.signal, {
          allowWebSearch: input.allowWebSearch === true,
          allowNativeShell: nativeWorkspaceEnabled && execProfile?.allowNativeShell === true,
          cwd,
          extraEnv: {
            ...trustedSshAgentEnv(execProfile),
            ...(input.loopbackBridge ? {} : (input.credentials.envVars ?? {})),
          },
          suppressedPlugins: routingDecision.suppressedPlugins,
          loopbackBridge: input.loopbackBridge,
        });
        const isBridge = Boolean(
          input.loopbackBridge?.baseUrl && /^http:\/\/127\.0\.0\.1:\d+\/v1$/u.test(input.loopbackBridge.baseUrl),
        );
        try {
          const identity = isBridge ? `bridge:${input.connection.id}` : await account(client);
          if (!isBridge && input.connection.accountFingerprint && input.connection.accountFingerprint !== identity) {
            throw new HostError('MODEL_ACCOUNT_CHANGED');
          }
          if (!isBridge && !input.probe && !input.connection.accountFingerprint) {
            throw new HostError('MODEL_AUTH_REQUIRED');
          }
          const suppressedNative = new Set(
            routingDecision.disallowedNativeTools.map((name) => name.trim().toLowerCase()),
          );
          const toolByExposedName = new Map<string, ToolDefinition>();
          const dynamicToolMeta: Array<{ exposedName: string; originalName: string }> = [];
          // Never filter TideHand's own host-managed `input.tools` (e.g. `cua_click`, `cua_type`);
          // `suppressedNative` only blocks conflicting native/external Codex harness actions below.
          const dynamicTools = input.tools.map((tool, index) => {
            const exposedName =
              /^[a-zA-Z0-9_-]{1,64}$/u.test(tool.name) && !toolByExposedName.has(tool.name)
                ? tool.name
                : `tidehand_${index}`;
            toolByExposedName.set(exposedName, tool);
            dynamicToolMeta.push({ exposedName, originalName: tool.name });
            return {
              type: 'function' as const,
              name: exposedName,
              description: tool.description || tool.name,
              inputSchema: tool.inputSchema,
            };
          });
          const handle =
            input.sessionMode === 'resume_owned' && execProfile?.nonOwner !== true
              ? parseCodexHandle(identity, input.handle)
              : undefined;
          const resumed = !!handle;
          const developerInstructions = buildCodexDeveloperInstructions(
            input.messages,
            dynamicToolMeta,
            nativeWorkspaceEnabled,
          );
          const threadPerms = codexPerms.codexThreadPermissions(cwd, execProfile);
          const setup = {
            model: input.modelId,
            cwd,
            ...threadPerms,
            ...(developerInstructions ? { developerInstructions } : {}),
          };
          const requireEphemeral = input.sessionMode === 'new_ephemeral' || execProfile?.nonOwner === true;
          const opened = handle
            ? await client.call('thread/resume', { ...setup, threadId: handle, excludeTurns: true })
            : await client.call('thread/start', {
                ...setup,
                ephemeral: requireEphemeral,
                ...(dynamicTools.length ? { dynamicTools } : {}),
              });
          const thread = record(opened.thread);
          const rawThreadId = str(thread.id);
          const offlineSandbox = codexPerms.assertCodexThreadPermissions(opened, execProfile, cwd);
          if (!rawThreadId || (requireEphemeral && thread.ephemeral !== true)) {
            throw new HostError('MODEL_SESSION_ISOLATION_UNVERIFIED');
          }
          const threadId: string = rawThreadId;
          let turnId: string | undefined;
          const itemBuffers = new Map<string, string>();
          let currentSegmentOrder: string[] = [];
          const committedSegments: string[] = [];
          const committedItemLengths = new Map<string, number>();
          const staleRetryItemIds = new Set<string>();
          let lastArchivedText = '';
          let retrySeenSinceLastAnswer = false;
          let fallbackItemSeq = 0;
          let activeFallbackItemId: string | undefined;
          let usage: Data | undefined;
          let codexTotal: TokenCounterSnapshot | undefined;
          let codexLast: TokenCounterSnapshot | undefined;
          const earlyEvents: Data[] = [];
          const isStaleRetryItem = (rawItemId: string | undefined): boolean =>
            rawItemId !== undefined && staleRetryItemIds.has(rawItemId);
          const resetRetriedAttempt = () => {
            for (const staleId of currentSegmentOrder) itemBuffers.delete(staleId);
            currentSegmentOrder = [];
            activeFallbackItemId = undefined;
            retrySeenSinceLastAnswer = false;
          };
          const ensureAnswerBucket = (rawItemId: string | undefined): string => {
            if (retrySeenSinceLastAnswer) {
              resetRetriedAttempt();
            }
            const bucketId = rawItemId ?? (activeFallbackItemId ??= `__agent_msg_${++fallbackItemSeq}`);
            if (!itemBuffers.has(bucketId)) {
              itemBuffers.set(bucketId, '');
              currentSegmentOrder.push(bucketId);
            }
            return bucketId;
          };
          const finalizeText = (): string => {
            const currentParts = currentSegmentOrder.map((bucketId) => itemBuffers.get(bucketId) ?? '').filter(Boolean);
            let joinedCurrent = '';
            for (const part of currentParts) {
              if (joinedCurrent && !/\s$/u.test(joinedCurrent) && !/^\s/u.test(part)) {
                joinedCurrent += `\n\n${part}`;
              } else {
                joinedCurrent += part;
              }
            }
            return [...committedSegments, ...(joinedCurrent ? [joinedCurrent] : [])].join('');
          };
          const archiveCodexInterim = () => {
            const current = finalizeText();
            if (!current.trim()) return;
            lastArchivedText = current;
            committedSegments.length = 0;
            for (const bucketId of currentSegmentOrder) {
              const len = itemBuffers.get(bucketId)?.length ?? 0;
              if (len > 0) committedItemLengths.set(bucketId, (committedItemLengths.get(bucketId) ?? 0) + len);
              itemBuffers.delete(bucketId);
            }
            currentSegmentOrder = [];
            activeFallbackItemId = undefined;
            input.archiveInterimText?.();
          };
          const imageBlocks = new Map<string, ImageGenerationUiBlock>();
          const imageIdleHolds = new Map<string, () => void>();
          const releaseAllImageHolds = () => {
            for (const release of imageIdleHolds.values()) release();
            imageIdleHolds.clear();
          };
          const interrupt = () => {
            if (turnId) void client.call('turn/interrupt', { threadId, turnId }).catch(() => {});
          };
          const complete = completion<RuntimeOutput>(input.signal, interrupt);
          client.disconnect = complete.reject;
          client.request = async (method, params) => {
            if (method.includes('requestApproval')) {
              if (!nativeWorkspaceEnabled || !execProfile || input.signal.aborted) return { decision: 'decline' };
              if (params.threadId !== threadId || (turnId && params.turnId && params.turnId !== turnId)) {
                return { decision: 'decline' };
              }
              const requestedNativeTool = (str(params.tool) ?? str(params.toolName) ?? '').trim().toLowerCase();
              if (
                requestedNativeTool &&
                (suppressedNative.has(requestedNativeTool) ||
                  isExternalMcpToolSuppressed(
                    requestedNativeTool,
                    routingDecision.suppressedExternalMcps,
                    suppressedExternalMcpPatterns,
                  ))
              ) {
                return { decision: 'decline' };
              }
              input.accepted({ threadId, turnId });
              const isShell = method.toLowerCase().includes('command');
              const isWrite = !isShell;
              const rawCmd = params.command;
              const command = Array.isArray(rawCmd)
                ? rawCmd.map((part) => String(part)).join(' ')
                : typeof rawCmd === 'string'
                  ? rawCmd
                  : undefined;
              const decision = evaluateNativeToolDecision({
                profile: execProfile,
                toolName: isShell ? 'codex_command' : 'codex_file_change',
                isWrite,
                isShell,
                input: params,
                command,
                dataRoot: input.dataRoot,
                osOfflineSandboxActive: offlineSandbox && !codexPerms.codexApprovalRequestsSandboxEscalation(params),
              });
              if (decision.action === 'allow') return { decision: 'accept' };
              if (decision.action === 'deny') return { decision: 'decline' };
              const releaseIdle = complete.hold();
              try {
                const askFn = input.askApproval ?? input.ask;
                const answer = await askFn({
                  type: 'tool_approval',
                  toolName: isShell ? 'run_shell' : 'edit_file',
                  toolLabel: isShell ? 'Codex Shell Command' : 'Codex File Change',
                  input: params,
                  riskLevel: decision.riskLevel ?? 'medium',
                  argumentSummary: decision.argumentSummary ?? command ?? method,
                  ...(decision.sessionScopeKey ? { sessionScopeKey: decision.sessionScopeKey } : {}),
                  ...(decision.sessionScopeLabel ? { sessionScopeLabel: decision.sessionScopeLabel } : {}),
                  ...(decision.reason ? { reason: decision.reason } : {}),
                });
                const allowed = answer.decision === 'allow' || answer.approved === true;
                return { decision: allowed ? 'accept' : 'decline' };
              } catch {
                return { decision: 'decline' };
              } finally {
                releaseIdle();
              }
            }
            if (method === 'item/tool/call') {
              if (params.threadId !== threadId || params.turnId !== turnId || input.signal.aborted) {
                return { success: false, contentItems: [{ type: 'inputText', text: 'MODEL_TOOL_DENIED' }] };
              }
              archiveCodexInterim();
              const requestedName = str(params.tool);
              const target = requestedName ? toolByExposedName.get(requestedName) : undefined;
              if (!target) {
                return { success: false, contentItems: [{ type: 'inputText', text: 'MODEL_TOOL_DENIED' }] };
              }
              const callId = str(params.callId) ?? randomUUID();
              input.accepted({ threadId, turnId });
              const releaseIdle = complete.hold();
              try {
                const result = await input.callTool(callId, target.name, record(params.arguments));
                return {
                  success: true,
                  contentItems: formatCodexToolContentItems(result),
                };
              } catch (error) {
                const code = failureCode(error, 'MODEL_TOOL_DENIED');
                if (code === 'EXECUTION_UNKNOWN' || code === 'EXECUTION_CANCELLED') throw error;
                return {
                  success: false,
                  contentItems: [{ type: 'inputText', text: formatToolErrorText(error, code) }],
                };
              } finally {
                releaseIdle();
              }
            }
            if (method === 'item/tool/requestUserInput' && params.threadId === threadId && params.turnId === turnId) {
              const releaseIdle = complete.hold();
              try {
                const answer = await input.ask({ questions: params.questions });
                return record(answer);
              } finally {
                releaseIdle();
              }
            }
            throw new HostError('MODEL_TOOL_DENIED');
          };
          const isRetryFrame = (frame: Data): boolean => {
            const frameParams = record(frame.params);
            return (
              (frame.method === 'error' &&
                (frameParams.willRetry === true || record(frameParams.error).willRetry === true)) ||
              frame.method === 'turn/retry' ||
              frame.method === 'turn/retrying'
            );
          };
          let lastToolDeltaActivityAt = 0;
          function observe(frame: Data) {
            const params = record(frame.params);
            if (frame.method === 'account/rateLimits/updated') {
              const snapshot = record(params.rateLimits);
              if (!snapshot.limitId || snapshot.limitId === 'codex') input.onQuota?.(codexQuota(snapshot));
            }
            const isRetryEvent = isRetryFrame(frame);
            if (params.threadId !== threadId && !(isRetryEvent && !params.threadId)) return;
            const eventTurn = str(params.turnId) ?? str(record(params.turn).id);
            if (!turnId || (eventTurn !== turnId && !(isRetryEvent && !eventTurn))) return;
            complete.touch();
            if (isRetryEvent) {
              for (const bucketId of currentSegmentOrder) {
                staleRetryItemIds.add(bucketId);
              }
              if (currentSegmentOrder.length > 0) {
                retrySeenSinceLastAnswer = true;
              }
              return;
            }
            if (frame.method === 'item/agentMessage/delta' && typeof params.delta === 'string') {
              const rawItemId = str(params.itemId) ?? str(record(params.item).id);
              if (isStaleRetryItem(rawItemId)) return;
              input.accepted({ threadId, turnId });
              const hadPriorText = currentSegmentOrder.some((id) => (itemBuffers.get(id)?.length ?? 0) > 0);
              const isNewBucket = !rawItemId ? !activeFallbackItemId : !itemBuffers.has(rawItemId);
              const prevBucketText =
                hadPriorText && isNewBucket
                  ? (itemBuffers.get(currentSegmentOrder[currentSegmentOrder.length - 1]!) ?? '')
                  : '';
              const bucketId = ensureAnswerBucket(rawItemId);
              const needsBreak =
                isNewBucket &&
                prevBucketText.length > 0 &&
                !/\s$/u.test(prevBucketText) &&
                params.delta.length > 0 &&
                !/^\s/u.test(params.delta);
              itemBuffers.set(bucketId, (itemBuffers.get(bucketId) ?? '') + params.delta);
              input.delta(needsBreak ? `\n\n${params.delta}` : params.delta);
            }
            if (
              (frame.method === 'item/reasoning/summaryTextDelta' || frame.method === 'item/reasoning/textDelta') &&
              typeof params.delta === 'string'
            ) {
              input.accepted({ threadId, turnId });
              input.reasoningDelta?.(params.delta);
            }
            if (
              (frame.method === 'item/commandExecution/outputDelta' ||
                frame.method === 'item/fileChange/outputDelta') &&
              input.onEvent
            ) {
              const now = Date.now();
              if (now - lastToolDeltaActivityAt >= 5_000) {
                lastToolDeltaActivityAt = now;
                input.onEvent({ kind: 'activity', source: 'codex_tool_delta' });
              }
            }
            if (frame.method === 'item/started' || frame.method === 'item/completed') {
              const observedItemEvent = extractCodexItemObservationEvent(frame.method, params);
              if (observedItemEvent) input.onEvent?.(observedItemEvent);
              const rawItem = record(params.item);
              const itemType = str(rawItem.type);
              if (
                frame.method === 'item/started' &&
                itemType &&
                itemType !== 'agentMessage' &&
                itemType !== 'reasoning' &&
                itemType !== 'userMessage'
              ) {
                archiveCodexInterim();
              }
              if (itemType === 'agentMessage') {
                const rawItemId = str(rawItem.id) ?? str(params.itemId);
                if (frame.method === 'item/started') {
                  if (rawItemId && !isStaleRetryItem(rawItemId)) ensureAnswerBucket(rawItemId);
                } else {
                  const completedText = str(rawItem.text);
                  const staleFallbackId = (() => {
                    if (
                      rawItemId !== undefined ||
                      activeFallbackItemId === undefined ||
                      !staleRetryItemIds.has(activeFallbackItemId)
                    ) {
                      return undefined;
                    }
                    const existing = itemBuffers.get(activeFallbackItemId) ?? '';
                    if (
                      completedText === undefined ||
                      !existing.length ||
                      completedText.startsWith(existing) ||
                      existing.startsWith(completedText)
                    ) {
                      return activeFallbackItemId;
                    }
                    return undefined;
                  })();
                  const staleId = isStaleRetryItem(rawItemId) ? rawItemId : staleFallbackId;
                  if (staleId !== undefined) {
                    // Out-of-order completion for a pre-retry attempt: keep retrySeenSinceLastAnswer armed
                    // so only a fresh retried item resets and replaces the stale attempt cleanly.
                    if (completedText !== undefined && retrySeenSinceLastAnswer && itemBuffers.has(staleId)) {
                      const existing = itemBuffers.get(staleId) ?? '';
                      if (
                        !existing.length ||
                        (completedText.length > existing.length && completedText.startsWith(existing))
                      ) {
                        itemBuffers.set(staleId, completedText);
                      }
                    }
                    if (staleFallbackId !== undefined) {
                      activeFallbackItemId = undefined;
                    }
                  } else {
                    if (completedText !== undefined) {
                      input.accepted({ threadId, turnId });
                      const committedLen = rawItemId ? committedItemLengths.get(rawItemId) : undefined;
                      if (committedLen !== undefined) {
                        const alreadyCaptured = committedLen + (itemBuffers.get(rawItemId!)?.length ?? 0);
                        if (completedText.length > alreadyCaptured) {
                          const bucketId = ensureAnswerBucket(rawItemId);
                          itemBuffers.set(
                            bucketId,
                            (itemBuffers.get(bucketId) ?? '') + completedText.slice(alreadyCaptured),
                          );
                        }
                      } else {
                        const bucketId = ensureAnswerBucket(rawItemId);
                        const existing = itemBuffers.get(bucketId) ?? '';
                        if (
                          !existing.length ||
                          (completedText.length > existing.length && completedText.startsWith(existing))
                        ) {
                          itemBuffers.set(bucketId, completedText);
                        }
                      }
                    }
                    if (rawItemId === undefined) {
                      activeFallbackItemId = undefined;
                    }
                  }
                }
              }
              const parsed = parseCodexImageGenerationItem(rawItem);
              if (parsed) {
                input.accepted({ threadId, turnId });
                const previous = imageBlocks.get(parsed.id);
                if (frame.method === 'item/started') {
                  if (!imageIdleHolds.has(parsed.id)) {
                    imageIdleHolds.set(parsed.id, complete.hold());
                  }
                  const startedAt =
                    typeof params.startedAtMs === 'number' ? params.startedAtMs : (previous?.startedAt ?? Date.now());
                  const block: ImageGenerationUiBlock = {
                    ...(previous ?? {}),
                    id: parsed.id,
                    kind: 'image_generation',
                    status: 'generating',
                    ...((parsed.prompt ?? previous?.prompt) ? { prompt: parsed.prompt ?? previous?.prompt } : {}),
                    ...((parsed.aspectRatio ?? previous?.aspectRatio)
                      ? { aspectRatio: parsed.aspectRatio ?? previous?.aspectRatio }
                      : {}),
                    startedAt,
                  };
                  imageBlocks.set(parsed.id, block);
                  input.recordUiBlock?.(block);
                } else {
                  imageIdleHolds.get(parsed.id)?.();
                  imageIdleHolds.delete(parsed.id);
                  const completedAt = typeof params.completedAtMs === 'number' ? params.completedAtMs : Date.now();
                  const startedAt = previous?.startedAt ?? completedAt;
                  const prompt = parsed.prompt ?? previous?.prompt;
                  if (parsed.status === 'failed' || parsed.failure) {
                    const failedBlock: ImageGenerationUiBlock = {
                      ...(previous ?? {}),
                      id: parsed.id,
                      kind: 'image_generation',
                      status: 'failed',
                      ...(prompt ? { prompt } : {}),
                      ...((parsed.aspectRatio ?? previous?.aspectRatio)
                        ? { aspectRatio: parsed.aspectRatio ?? previous?.aspectRatio }
                        : {}),
                      error: parsed.failure ?? 'Image generation failed.',
                      startedAt,
                      completedAt,
                    };
                    imageBlocks.set(parsed.id, failedBlock);
                    input.recordUiBlock?.(failedBlock);
                  } else {
                    const decoded = resolveCodexGeneratedImage(parsed, profileDir);
                    let attachment: ImageGenerationUiBlock['attachment'];
                    let stageError: string | undefined;
                    if (decoded && input.stageGeneratedImage) {
                      try {
                        attachment = input.stageGeneratedImage({
                          name: decoded.name,
                          mimeType: decoded.mimeType,
                          bytes: decoded.bytes,
                        });
                      } catch (err) {
                        stageError = err instanceof HostError ? err.code : 'Failed to store generated image.';
                      }
                    } else if (!decoded) {
                      stageError = 'Image generation did not return a valid image.';
                    } else {
                      stageError = 'Image storage is unavailable.';
                    }
                    const finalBlock: ImageGenerationUiBlock = attachment
                      ? {
                          ...(previous ?? {}),
                          id: parsed.id,
                          kind: 'image_generation',
                          status: 'completed',
                          ...(prompt ? { prompt } : {}),
                          ...((decoded?.aspectRatio ?? parsed.aspectRatio ?? previous?.aspectRatio)
                            ? { aspectRatio: decoded?.aspectRatio ?? parsed.aspectRatio ?? previous?.aspectRatio }
                            : {}),
                          ...(decoded?.width ? { width: decoded.width } : {}),
                          ...(decoded?.height ? { height: decoded.height } : {}),
                          attachment,
                          startedAt,
                          completedAt,
                        }
                      : {
                          ...(previous ?? {}),
                          id: parsed.id,
                          kind: 'image_generation',
                          status: 'failed',
                          ...(prompt ? { prompt } : {}),
                          ...((parsed.aspectRatio ?? previous?.aspectRatio)
                            ? { aspectRatio: parsed.aspectRatio ?? previous?.aspectRatio }
                            : {}),
                          error: stageError ?? 'Image generation failed.',
                          startedAt,
                          completedAt,
                        };
                    imageBlocks.set(parsed.id, finalBlock);
                    input.recordUiBlock?.(finalBlock);
                  }
                }
              }
            }
            if (frame.method === 'thread/tokenUsage/updated') {
              const tokenUsage = record(params.tokenUsage);
              codexTotal = parseCodexCounter(tokenUsage.total) ?? codexTotal;
              codexLast = parseCodexCounter(tokenUsage.last) ?? codexLast;
              const preview = computeCodexTurnDelta({
                total: codexTotal,
                last: codexLast,
                resumedWithoutCheckpoint: resumed,
              });
              if (preview.usage) {
                usage = preview.usage as Data;
                input.reportUsage?.(preview.usage);
              }
            }
            if (frame.method === 'turn/completed') {
              const status = record(params.turn).status;
              if (status === 'completed') {
                const usageMeta =
                  codexTotal || codexLast
                    ? {
                        codexCounterKey: `codex:${input.connection.id}:${threadId}`,
                        ...(codexTotal ? { codexTotal } : {}),
                        ...(codexLast ? { codexLast } : {}),
                        codexResumed: resumed,
                      }
                    : undefined;
                const settledText = finalizeText();
                complete.resolve({
                  handle: formatCodexHandle(identity, threadId),
                  text: settledText.trim().length > 0 ? settledText : lastArchivedText,
                  usage,
                  ...(usageMeta ? { usageMeta } : {}),
                  accountFingerprint: identity,
                });
              } else if (status === 'interrupted' && input.signal.aborted) {
                complete.reject(new RunError('EXECUTION_CANCELLED', 'cancelled'));
              } else {
                const turnErr = record(record(params.turn).error);
                const codexErrorInfo = str(turnErr.codexErrorInfo) ?? str(record(turnErr.codexErrorInfo).type);
                const errDetail = str(turnErr.message) ?? str(turnErr.code) ?? str(record(params.turn).error);
                const isCodexWindowExceeded =
                  codexErrorInfo === 'contextWindowExceeded' ||
                  (errDetail !== undefined && /\bran out of room in the model'?s context window\b/iu.test(errDetail));
                if (isCodexWindowExceeded || isContextOverflowErrorMessage(errDetail)) {
                  complete.reject(
                    new RunError('MODEL_CONTEXT_OVERFLOW', 'unexecuted', true, {
                      reason: 'CONTEXT_LENGTH_EXCEEDED',
                      ...(codexErrorInfo ? { codexErrorInfo } : {}),
                      ...(errDetail ? { protocolMessage: redactText(errDetail, { maxLength: 512 }) } : {}),
                    }),
                  );
                } else if (isCodexOutputLimitError(errDetail, codexErrorInfo)) {
                  const totalOut = codexLast ? codexLast.outputTokens + codexLast.reasoningTokens : 0;
                  const outputLimit =
                    totalOut > 0
                      ? {
                          outputTokens: totalOut,
                          ...(codexLast!.reasoningTokens > 0 ? { reasoningTokens: codexLast!.reasoningTokens } : {}),
                          ...(codexLast!.reasoningTokens > 0 && codexLast!.outputTokens === 0
                            ? { reasoningDominated: true }
                            : {}),
                        }
                      : undefined;
                  input.onEvent?.({ kind: 'output_limit', ...(outputLimit ? { details: outputLimit } : {}) });
                  complete.reject(
                    new RunError('MODEL_OUTPUT_TRUNCATED', 'failed', false, {
                      reason: 'MAX_OUTPUT_TOKENS',
                      ...(outputLimit ? { outputLimit } : {}),
                      ...(errDetail ? { protocolMessage: redactText(errDetail, { maxLength: 512 }) } : {}),
                    }),
                  );
                } else if (isRefusedSessionMessage(errDetail)) {
                  complete.reject(new RunError('MODEL_SESSION_REFUSED', 'unexecuted', true));
                } else {
                  complete.reject(new RunError('MODEL_PROVIDER_FAILED', 'failed'));
                }
              }
            }
          }
          client.notify = (frame) => {
            const frameParams = record(frame.params);
            const matchesThread = frameParams.threadId === threadId || (isRetryFrame(frame) && !frameParams.threadId);
            if (
              !turnId &&
              matchesThread &&
              [
                'item/agentMessage/delta',
                'item/started',
                'item/completed',
                'turn/completed',
                'thread/tokenUsage/updated',
                'error',
                'turn/retry',
                'turn/retrying',
              ].includes(String(frame.method))
            ) {
              if (earlyEvents.length < 64) earlyEvents.push(frame);
              else complete.reject(new HostError('MODEL_PROTOCOL_ERROR'));
              return;
            }
            observe(frame);
          };
          try {
            if (input.signal.aborted) throw new RunError('EXECUTION_CANCELLED', 'cancelled');
            input.sent();
            try {
              const latestImages = input.messages.at(-1)?.parts?.filter((part) => part.type === 'image') ?? [];
              const turnInput: Data[] = [
                { type: 'text', text: formatCodexTurnText(input.messages, resumed) },
                ...latestImages.map((img) => ({ type: 'localImage', path: img.path })),
              ];
              const answer = await client.call('turn/start', {
                threadId,
                cwd,
                approvalPolicy: threadPerms.approvalPolicy,
                effort: input.effort && input.effort !== 'none' ? input.effort : undefined,
                model: input.modelId,
                summary: 'auto',
                ...(input.fastTier !== undefined ? { serviceTier: input.fastTier } : {}),
                input: turnInput,
              });
              const returnedTurn = str(record(answer.turn).id);
              if (!returnedTurn) throw new HostError('MODEL_PROTOCOL_ERROR');
              turnId = returnedTurn;
              input.accepted({ threadId, turnId });
              input.onSteerReady?.(async (steered) => {
                if (!turnId || input.signal.aborted) return false;
                const steerImages = steered.parts?.filter((part) => part.type === 'image') ?? [];
                const steerInput: Data[] = [
                  { type: 'text', text: steered.content },
                  ...steerImages.map((img) => ({ type: 'localImage', path: img.path })),
                ];
                await client.call('turn/steer', {
                  threadId,
                  expectedTurnId: turnId,
                  input: steerInput,
                });
                // Commit pre-steer answer segments so subsequent post-steer replies append
                // cleanly rather than being mistaken for a retry duplicate, while dropping
                // stale pre-retry buckets if a steer races a retry.
                if (currentSegmentOrder.length > 0) {
                  for (const bucketId of currentSegmentOrder) {
                    if (!retrySeenSinceLastAnswer && !staleRetryItemIds.has(bucketId)) {
                      const chunk = itemBuffers.get(bucketId) ?? '';
                      if (chunk) {
                        committedSegments.push(chunk);
                        committedItemLengths.set(bucketId, (committedItemLengths.get(bucketId) ?? 0) + chunk.length);
                      }
                    }
                    itemBuffers.delete(bucketId);
                  }
                  currentSegmentOrder = [];
                }
                activeFallbackItemId = undefined;
                retrySeenSinceLastAnswer = false;
                return true;
              });
              for (const frame of earlyEvents) observe(frame);
            } catch (error) {
              if (error instanceof ProtocolError && error.protocolCode === -32602) {
                throw new RunError('MODEL_INVALID_REQUEST', 'unexecuted');
              }
              throw error;
            }
            if (input.signal.aborted) interrupt();
            return await complete.promise;
          } finally {
            input.onSteerReady?.(undefined);
            releaseAllImageHolds();
            complete.clear();
          }
        } finally {
          client.close();
        }
      });
    },
    async compactSession(input): Promise<NativeCompactionResult> {
      return workspace(async (dir) => {
        const cwd = input.cwd?.trim() || join(dir, 'work');
        const client = await connect(input.connection, dir, undefined, input.signal, {
          allowWebSearch: false,
          allowNativeShell: false,
          cwd,
          extraEnv: input.loopbackBridge ? undefined : input.credentials.envVars,
          loopbackBridge: input.loopbackBridge,
        });
        const isBridge = Boolean(
          input.loopbackBridge?.baseUrl && /^http:\/\/127\.0\.0\.1:\d+\/v1$/u.test(input.loopbackBridge.baseUrl),
        );
        try {
          const identity = isBridge ? `bridge:${input.connection.id}` : await account(client);
          if (!isBridge && input.connection.accountFingerprint && input.connection.accountFingerprint !== identity) {
            return { status: 'session_missing', reason: 'account_changed' };
          }
          const threadId = parseCodexHandle(identity, input.handle);
          if (!threadId) return { status: 'session_missing', reason: 'invalid_handle' };
          const threadPerms = codexPerms.codexThreadPermissions(cwd, undefined);
          const resumed = await client.call('thread/resume', {
            model: input.modelId,
            cwd,
            ...threadPerms,
            threadId,
            excludeTurns: true,
          });
          codexPerms.assertCodexThreadPermissions(resumed, undefined, cwd);
          let turnId: string | undefined;
          let summaryText = '';
          let compactedSeen = false;
          let usage: Data | undefined;
          let codexTotal: TokenCounterSnapshot | undefined;
          let codexLast: TokenCounterSnapshot | undefined;
          const complete = completion<NativeCompactionResult>(input.signal, () => {
            if (turnId) void client.call('turn/interrupt', { threadId, turnId }).catch(() => {});
            complete.resolve({ status: 'failed', reason: 'aborted' });
          });
          client.disconnect = () => {
            if (compactedSeen) {
              complete.resolve({
                status: 'compacted',
                ...(summaryText.trim() ? { summary: summaryText.trim() } : {}),
                updatedHandle: formatCodexHandle(identity, threadId),
                ...(usage ? { usage } : {}),
              });
              return;
            }
            complete.resolve({ status: 'failed', reason: 'codex_disconnected' });
          };
          client.request = async () => ({ decision: 'decline' });
          client.notify = (frame) => {
            complete.touch();
            const params = record(frame.params);
            const frameThreadId = str(params.threadId) ?? str(record(params.turn).threadId);
            if (frameThreadId && frameThreadId !== threadId) return;
            if (frame.method === 'turn/started') {
              turnId = str(record(params.turn).id) ?? str(params.turnId) ?? turnId;
            }
            if (frame.method === 'thread/tokenUsage/updated') {
              const tokenUsage = record(params.tokenUsage);
              codexTotal = parseCodexCounter(tokenUsage.total) ?? codexTotal;
              codexLast = parseCodexCounter(tokenUsage.last) ?? codexLast;
              const preview = computeCodexTurnDelta({
                total: codexTotal,
                last: codexLast,
                resumedWithoutCheckpoint: true,
              });
              if (preview.usage) {
                const { contextTokens: _omit, ...billingUsage } = preview.usage;
                usage = billingUsage as Data;
              }
            }
            if (frame.method === 'item/agentMessage/delta' && typeof params.delta === 'string') {
              summaryText += params.delta;
            }
            if (frame.method === 'item/completed') {
              const item = record(params.item);
              if (
                (item.type === 'contextCompaction' || item.type === 'compaction') &&
                typeof item.summary === 'string'
              ) {
                compactedSeen = true;
                summaryText = item.summary;
              }
            }
            if (frame.method === 'thread/compacted') {
              compactedSeen = true;
              const compactSummary = str(params.summary);
              if (compactSummary) summaryText = compactSummary;
            }
            if (frame.method === 'turn/completed') {
              const status = record(params.turn).status;
              if (status === 'completed') {
                complete.resolve({
                  status: 'compacted',
                  ...(summaryText.trim() ? { summary: summaryText.trim() } : {}),
                  updatedHandle: formatCodexHandle(identity, threadId),
                  ...(usage ? { usage } : {}),
                });
              } else {
                const turnErr = record(record(params.turn).error);
                const detail = str(turnErr.message) ?? str(turnErr.code) ?? 'turn_not_completed';
                complete.resolve({
                  status: isRefusedSessionMessage(detail) ? 'session_missing' : 'failed',
                  reason: detail,
                });
              }
            }
          };
          try {
            if (input.signal.aborted) return { status: 'failed', reason: 'aborted' };
            const started = await client.call('thread/compact/start', { threadId });
            turnId = str(record(started.turn).id) ?? str(started.turnId) ?? turnId;
            if (!turnId && started.compacted === true) {
              return {
                status: 'compacted',
                ...(str(started.summary) ? { summary: str(started.summary) } : {}),
                updatedHandle: formatCodexHandle(identity, threadId),
                ...(usage ? { usage } : {}),
              };
            }
            return await complete.promise;
          } finally {
            complete.clear();
          }
        } catch (error) {
          const detail = error instanceof Error ? error.message : 'codex_compact_exception';
          if (isRefusedSessionMessage(detail)) {
            return { status: 'session_missing', reason: detail };
          }
          return { status: 'failed', reason: detail };
        } finally {
          client.close();
        }
      });
    },
    close() {
      for (const client of logins.values()) client.close();
      logins.clear();
    },
  };
}
