import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostError, isToolDenialCode, type Data, type RunToolDenialDetail } from '../../../shared/host';
import { createLogger, getLogContext, withLogContext, withoutLogContext } from '../../diagnostics/logger';
import { redactText } from '../../diagnostics/redact';
import { classifyToolDenialSource } from '../../policy/action-review';
import {
  collectSuppressedExternalMcpPatterns,
  evaluateCapabilityRoutingPolicy,
  type CapabilityConflictDomain,
} from '../../policy/capability-routing';
import { wrapPromptEnvelope } from '../acp-bridge';
import { isWithinWorkspace, type ToolExecutionProfile } from '../execution-profile';
import { defaultInlineImagePreprocessor } from '../inline-image-preprocessor';
import {
  completion,
  DEFAULT_IDLE_TIMEOUT_MS,
  processEnv,
  ProtocolClient,
  ProtocolError,
  type ChildProcesses,
} from '../process';
import {
  isContextOverflowErrorMessage,
  isQuotaExhaustedErrorMessage,
  isRefusedSessionMessage,
  record,
  RunError,
  str,
  type ListedModel,
  type RuntimeInput,
  type RuntimeOutput,
} from '../types';
import {
  createAcpToolBridge,
  toolCatalogFingerprint,
  type AcpMcpBridgeOptions,
  type AcpToolBridge,
} from './http-mcp-bridge';
import { createAcpPermissionGate, type RejectedAcpPermission } from './permission-gate';
import {
  buildStrictNativeToolGuardrailPrefix,
  buildStrictNativeToolRecoveryPrompt,
  isRecoverableStrictNativeRejection,
} from './strict-tool-recovery';
import {
  ACP_CLIENT_CAPABILITIES,
  ACP_CLIENT_INFO,
  ACP_PROTOCOL_VERSION,
  matchesAcpModelSelection,
  normalizeAcpUsage,
  parseAcpAgentCapabilities,
  parseAcpSessionOptions,
  type AcpAgentCapabilities,
} from './protocol';
import type { AcpSessionPool, WarmAcpSession } from './session-pool';
import type { SpilloverReadOnlyRoot } from './spillover-guard';
import { AcpUpdateTranslator } from './translator';

const log = createLogger('models:acp');
const PROMPT_STEER_ACK_WINDOW_MS = 500;

/**
 * Resolves the inactivity watchdog for an ACP `session/prompt` turn.
 *
 * Interactive Owner 1:1 turns — including workspace-less BOT conversations
 * (`strictModeReason === 'no_workspace'`) — disable the 180s idle kill timer
 * (`null`) so deep reasoning and long-running native commands are never
 * prematurely aborted; lifecycle termination relies on subprocess exit/disconnect,
 * explicit protocol errors, user cancellation (`input.signal`), and the 45-minute
 * sleep-aware `TurnStallWatchdog`. Unattended runs (`failClosedOnApproval` for
 * schedules, flows, internal meta runs, shared groups, and non-owner runs) and
 * Settings probes (`probe`) retain `DEFAULT_IDLE_TIMEOUT_MS` (paused while any
 * native or bridged tool is actively running).
 */
export function resolveAcpPromptIdleTimeoutMs(options: {
  probe?: boolean;
  failClosedOnApproval?: boolean;
  strictModeReason?: ToolExecutionProfile['strictModeReason'];
}): number | null {
  if (options.probe === true) {
    return DEFAULT_IDLE_TIMEOUT_MS;
  }
  if (options.failClosedOnApproval === true && options.strictModeReason !== 'no_workspace') {
    return DEFAULT_IDLE_TIMEOUT_MS;
  }
  return null;
}

export type AcpSpawnSpec = {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Optional extra parameters merged into `session/new`, `session/resume`, and `session/load` (e.g., `_meta`). */
  newSessionParams?: Data;
  /** Optional extra parameters merged into `session/prompt` (e.g., `_meta`). */
  promptExtraParams?: Data;
  /** Optional resolver returning session-scoped read-only spillover directories preserved across warm pool reuses. */
  resolveSpilloverReadOnlyDirs?: (sessionId: string) => SpilloverReadOnlyRoot[];
  /** Optional host-managed private runtime directories blocked for native file tools across warm pool reuses. */
  protectedRuntimeDirs?: string[];
};

export type AcpTurnProfile = {
  /** Stable profile identifier used in warm pool keys (e.g. 'opencode', 'antigravity', 'deepseek-harness', 'acp-plugin'). */
  profileId: string;
  /** Prepare isolated temp dir, env, and executable spec for a fresh subprocess. */
  prepareSpawn(tempDir: string): Promise<AcpSpawnSpec>;
  /** Optional post-initialize hook (e.g., calling `authenticate` for API-key authMethods). */
  afterInitialize?(client: ProtocolClient, hello: Data): Promise<void>;
  /** Effective model ID sent to ACP `session/set_config_option`. Defaults to `input.modelId`. */
  effectiveModelId?: string;
  /** Optional extra parameters merged into `session/prompt` (e.g., `_meta.effort`), preserved across warm pool hits. */
  promptExtraParams?: Data;
  /** Optional explicit idle timeout override for `session/prompt` (primarily for deterministic unit tests). */
  idleTimeoutMs?: number | null;
  /** Optional MCP bridge budget options (e.g., 12 KB cap or 96-tool cap). */
  bridgeOptions?: AcpMcpBridgeOptions;
  /** Whether to prefer in-process Streamable HTTP MCP when the agent advertises `mcpCapabilities.http`. Default true. */
  preferHttpMcp?: boolean;
  /** Optional native tool allowlist patterns (e.g., `/^web[_-]?search$/iu`). */
  allowedNativeTools?: RegExp[];
  /** Optional extra native tool names explicitly disallowed for this harness (merged with capability routing). */
  extraDisallowedNativeTools?: readonly string[];
  /** Optional desired ACP `mode` config option value (e.g., `'plan'` or `'default'`), applied when advertised. */
  desiredSessionMode?: string;
  /** Optional extra external MCP server names to suppress in the ACP permission gate (e.g., host-local CLI configs). */
  extraSuppressedExternalMcps?: readonly string[];
  /** Whether to split inline `<think>...</think>` blocks emitted inside `agent_message_chunk`. */
  extractLeadingThoughts?: boolean;
  /** Whether to require explicit model verification when `session/set_config_option` returns a mismatched currentValue. Default true. */
  strictModelCheck?: boolean;
  /** Whether to allow `session/set_model` fallback if `session/set_config_option` returns `-32601`. Default true. */
  allowLegacySetModel?: boolean;
  /** Allow warm pooling of persistent sessions between turns. */
  poolable?: boolean;
  /** Optional pool key suffix to partition connections with different configs/credentials. */
  poolKeySuffix?: string;
  /** Minimum `agentInfo.version` supporting concurrent `session/prompt` mid-turn steering. */
  steerByPromptSince?: string;
  /** Optional `agentCapabilities._meta` flag indicating concurrent `session/prompt` mid-turn steering. */
  steerByPromptCapability?: string;
  /** Optional custom `session/update` hook (e.g., OpenCode compaction loop breaker). */
  onCustomUpdate?(update: Data, controls: { reject(error: RunError): void; cancel(): void }): void;
  /** Optional custom error classifier for `session/prompt` or config RPC failures. */
  classifyError?(error: unknown): RunError;
  /** Optional check indicating whether an external gateway (like piProxy) already emitted `sent()` or recorded an error. */
  externalGateway?: {
    alreadySent?: boolean;
    error(): string | undefined;
    started(): boolean;
  };
  /** Optional post-prompt account fingerprint resolver. */
  resolveAccountFingerprint?(): string | undefined;
  /** Optional extra cleanup executed when the subprocess is finally disposed (not on warm pool handoff). */
  onDispose?(): Promise<void> | void;
};

export type AcpCatalogOptions = {
  processes: ChildProcesses;
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  newSessionParams?: Data;
  modelKeyPrefix?: string;
  tools?: boolean;
  timeoutMs?: number;
  formatName?: (modelId: string, rawName?: string) => string;
  filterModel?: (model: ListedModel) => boolean;
};

/**
 * Discovers an ACP agent's advertised model & reasoning effort catalog via
 * `initialize` + throwaway `session/new` in an isolated workspace directory.
 */
export async function discoverAcpCatalog(options: AcpCatalogOptions): Promise<ListedModel[]> {
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-acp-cat-'));
  const cwd = options.cwd ?? join(dir, 'work');
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  const env = processEnv(dir, options.command, options.env ?? {});
  const client = new ProtocolClient(options.processes.start(options.command, options.args, cwd, env), 'jsonrpc', {
    ignoreNonJsonLines: true,
  });
  const timeout = options.timeoutMs ?? 25_000;
  try {
    const hello = await client.call(
      'initialize',
      {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientInfo: ACP_CLIENT_INFO,
        clientCapabilities: ACP_CLIENT_CAPABILITIES,
      },
      timeout,
    );
    if (hello.protocolVersion !== ACP_PROTOCOL_VERSION) {
      throw new HostError('MODEL_PROTOCOL_ERROR');
    }
    const session = await client.call(
      'session/new',
      {
        cwd,
        mcpServers: [],
        ...(options.newSessionParams ?? {}),
      },
      timeout,
    );
    const parsed = parseAcpSessionOptions(session, {
      modelKeyPrefix: options.modelKeyPrefix,
      tools: options.tools,
      formatName: options.formatName,
    });
    const sessionId = str(session.sessionId);
    const caps = parseAcpAgentCapabilities(hello);
    if (sessionId && caps.closeSession) {
      try {
        client.tell('session/close', { sessionId });
      } catch {
        // Ignore close notification errors during catalog discovery.
      }
    }
    return options.filterModel ? parsed.models.filter(options.filterModel) : parsed.models;
  } finally {
    client.close();
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

function formatRejectedPermissionsMessage(rejected: readonly RejectedAcpPermission[]): string {
  const items = rejected
    .slice(0, 5)
    .map((entry) => {
      const name = entry.toolName?.trim() || 'unknown_tool';
      return `${name} (${entry.reason})`;
    })
    .filter(Boolean);
  if (items.length === 0) return 'ACP_PERMISSION_REJECTED';
  return redactText(`ACP_PERMISSION_REJECTED: ${items.join(', ')}`, { maxLength: 512 });
}

function buildToolDenialDetail(rejected: readonly RejectedAcpPermission[]): RunToolDenialDetail | undefined {
  if (rejected.length === 0) return undefined;
  const primary = rejected[rejected.length - 1]!;
  const code = isToolDenialCode(primary.reason) ? primary.reason : 'policy_denied';
  const source = primary.source ?? classifyToolDenialSource(code);
  const toolName = primary.toolName?.trim() ? redactText(primary.toolName.trim(), { maxLength: 120 }) : undefined;
  const kind = primary.kind?.trim() ? primary.kind.trim().slice(0, 32) : undefined;
  return {
    code,
    source,
    ...(toolName ? { toolName } : {}),
    ...(kind ? { kind } : {}),
    ...(rejected.length > 1 ? { count: rejected.length } : {}),
  };
}

function defaultClassifyPromptError(error: unknown): RunError {
  if (error instanceof RunError) return error;
  if (error instanceof ProtocolError) {
    const detail = error.protocolMessage ?? error.message;
    if (isContextOverflowErrorMessage(detail)) {
      return new RunError('MODEL_CONTEXT_OVERFLOW', 'unexecuted', true, {
        reason: 'CONTEXT_LENGTH_EXCEEDED',
        ...(detail ? { protocolMessage: redactText(detail, { maxLength: 512 }) } : {}),
      });
    }
    if (isQuotaExhaustedErrorMessage(detail)) {
      return new RunError('MODEL_QUOTA_EXHAUSTED', 'unexecuted', true, {
        reason: 'QUOTA_EXHAUSTED',
        ...(detail ? { protocolMessage: redactText(detail, { maxLength: 512 }) } : {}),
      });
    }
    if (isRefusedSessionMessage(detail)) {
      return new RunError('MODEL_SESSION_REFUSED', 'unexecuted', true);
    }
  }
  if (error instanceof HostError) {
    const retryable =
      error.code === 'MODEL_RATE_LIMITED' ||
      error.code === 'MODEL_QUOTA_EXHAUSTED' ||
      error.code === 'MODEL_SESSION_REFUSED' ||
      error.code === 'MODEL_CONTEXT_OVERFLOW';
    return new RunError(error.code, retryable ? 'unexecuted' : 'failed', retryable, error.details);
  }
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (isContextOverflowErrorMessage(message)) {
    return new RunError('MODEL_CONTEXT_OVERFLOW', 'unexecuted', true, {
      reason: 'CONTEXT_LENGTH_EXCEEDED',
      protocolMessage: redactText(message, { maxLength: 512 }),
    });
  }
  if (isQuotaExhaustedErrorMessage(message)) {
    return new RunError('MODEL_QUOTA_EXHAUSTED', 'unexecuted', true, {
      reason: 'QUOTA_EXHAUSTED',
      protocolMessage: redactText(message, { maxLength: 512 }),
    });
  }
  return new RunError('MODEL_PROVIDER_FAILED', 'failed', false);
}

/**
 * Executes a single conversational/workflow turn over ACP v1 using the unified
 * protocol core, in-process Streamable HTTP MCP bridge (with lazy stdio fallback),
 * `AcpUpdateTranslator`, `AcpPermissionGate`, and optional warm `AcpSessionPool`.
 */
export async function executeAcpTurn(
  processes: ChildProcesses,
  input: RuntimeInput,
  profile: AcpTurnProfile,
  pool?: AcpSessionPool,
): Promise<RuntimeOutput> {
  const effectiveModel = profile.effectiveModelId ?? input.modelId;
  const isNonOwner = input.executionProfile?.nonOwner === true;
  const wantResume = !isNonOwner && input.sessionMode === 'resume_owned' && Boolean(input.handle);
  const canPool = Boolean(
    !isNonOwner && pool && profile.poolable && input.sessionMode !== 'new_ephemeral' && !profile.externalGateway,
  );
  const toolFingerprint = toolCatalogFingerprint(input.tools, profile.bridgeOptions);
  const workspaceKey = input.executionProfile?.workspacePath ?? '';
  const basePoolKey = canPool
    ? `${profile.profileId}:${input.connection.id}:${input.connection.identityEpoch}:${profile.poolKeySuffix ?? ''}:${workspaceKey}:${toolFingerprint}`
    : undefined;
  const poolEntryKey = (sid: string) => (basePoolKey ? `${basePoolKey}::${sid}` : undefined);

  let warmEntry: WarmAcpSession | undefined;
  if (canPool && pool && basePoolKey && wantResume && input.handle) {
    const takeKey = poolEntryKey(input.handle);
    if (takeKey) {
      warmEntry = pool.take(takeKey, input.handle);
    }
    if (!warmEntry) {
      pool.evictSession(input.handle);
    }
  }

  let tempDir: string | undefined;
  let client: ProtocolClient | undefined;
  let bridge: AcpToolBridge | undefined;
  let capabilities: AcpAgentCapabilities;
  let sessionId: string | undefined;
  let modelConfigId: string | undefined;
  let currentModel: string | undefined;
  let effortConfigId: string | undefined;
  let currentEffort: string | undefined;
  let modeConfigId: string | undefined;
  let currentMode: string | undefined;
  let advertisedModes: string[] = [];
  let resumed = false;
  let sessionCwd = '';
  let resolveSpilloverReadOnlyDirs: ((sessionId: string) => SpilloverReadOnlyRoot[]) | undefined;
  let protectedRuntimeDirs: string[] | undefined;
  let warmAccountFingerprint: string | undefined;
  let promptExtraParams: Data | undefined = profile.promptExtraParams;
  let handoffToPool = false;
  let activeComplete: ReturnType<typeof completion<RuntimeOutput>> | undefined;
  let activeClientForHold: ProtocolClient | undefined;

  const holdTurnWait = () => {
    const releaseComplete = activeComplete?.hold();
    const releaseClient = activeClientForHold?.hold(['session/prompt']);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      releaseClient?.();
      releaseComplete?.();
    };
  };

  const hostOwnedDomains = new Set<CapabilityConflictDomain>(['user_deliverables', 'browser', 'computer_use']);
  const routingDecision = evaluateCapabilityRoutingPolicy({
    harness: 'acp',
    hostOwnedDomains,
  });
  const suppressedExternalMcpPatterns = collectSuppressedExternalMcpPatterns({
    harness: 'acp',
    hostOwnedDomains,
  });
  log.debug('ACP capability routing evaluated', {
    disallowedNativeTools: routingDecision.disallowedNativeTools,
    appliedRuleIds: routingDecision.appliedRuleIds,
  });
  const turnLogContext = getLogContext();
  let bridgeCallsSinceLastRejection = 0;
  let activeTranslator: AcpUpdateTranslator | undefined;
  const boundTurn = {
    signal: input.signal,
    tools: input.tools,
    holdTurnWait,
    async callTool(callId: string, name: string, args: Data, callOptions?: { signal?: AbortSignal }) {
      activeTranslator?.noteToolActivity();
      const callSignal = callOptions?.signal;
      if (input.signal.aborted || callSignal?.aborted) {
        throw new HostError('EXECUTION_CANCELLED');
      }
      const invoke = () => input.callTool(callId, name, args, callSignal ? { signal: callSignal } : undefined);
      let onAbort: (() => void) | undefined;
      try {
        const workPromise = turnLogContext ? withLogContext(turnLogContext, invoke) : withoutLogContext(invoke);
        if (!callSignal) {
          const result = await workPromise;
          bridgeCallsSinceLastRejection += 1;
          return result;
        }
        workPromise.catch(() => {});
        const abortedToken = Symbol('call_aborted');
        const abortPromise = new Promise<typeof abortedToken>((resolveAbort) => {
          onAbort = () => resolveAbort(abortedToken);
          if (callSignal.aborted) {
            resolveAbort(abortedToken);
            return;
          }
          callSignal.addEventListener('abort', onAbort, { once: true });
        });
        const winner = await Promise.race([workPromise, abortPromise]);
        if (winner === abortedToken || callSignal.aborted) {
          throw new HostError('EXECUTION_CANCELLED');
        }
        bridgeCallsSinceLastRejection += 1;
        return winner;
      } finally {
        if (onAbort && callSignal) {
          callSignal.removeEventListener('abort', onAbort);
        }
      }
    },
  };

  const cleanupOwnedResources = async () => {
    client?.close();
    bridge?.close();
    if (profile.onDispose) {
      await Promise.resolve(profile.onDispose()).catch(() => {});
    }
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  };

  try {
    if (warmEntry) {
      client = warmEntry.client;
      client.setActiveLogContext(turnLogContext);
      bridge = warmEntry.bridge;
      capabilities = warmEntry.capabilities;
      sessionId = warmEntry.sessionId;
      modelConfigId = warmEntry.modelConfigId;
      currentModel = warmEntry.currentModel;
      effortConfigId = warmEntry.effortConfigId;
      currentEffort = warmEntry.currentEffort;
      modeConfigId = warmEntry.modeConfigId;
      currentMode = warmEntry.currentMode;
      advertisedModes = warmEntry.modes ? [...warmEntry.modes] : [];
      resumed = true;
      sessionCwd = warmEntry.sessionCwd;
      resolveSpilloverReadOnlyDirs = warmEntry.resolveSpilloverReadOnlyDirs;
      protectedRuntimeDirs = warmEntry.protectedRuntimeDirs;
      warmAccountFingerprint = warmEntry.accountFingerprint;
      if (bridge) {
        bridge.bindTurn(boundTurn);
      }
    } else {
      tempDir = await mkdtemp(join(tmpdir(), 'tidehand-acp-'));
      await mkdir(join(tempDir, 'work'), { recursive: true, mode: 0o700 });
      const spawnSpec = await profile.prepareSpawn(tempDir);
      sessionCwd = spawnSpec.cwd;
      resolveSpilloverReadOnlyDirs = spawnSpec.resolveSpilloverReadOnlyDirs;
      protectedRuntimeDirs = spawnSpec.protectedRuntimeDirs;
      if (profile.promptExtraParams || spawnSpec.promptExtraParams) {
        promptExtraParams = { ...(profile.promptExtraParams ?? {}), ...(spawnSpec.promptExtraParams ?? {}) };
      }

      if (input.tools.length > 0) {
        bridge = await createAcpToolBridge(boundTurn, profile.bridgeOptions);
      }

      client = new ProtocolClient(
        processes.start(spawnSpec.command, spawnSpec.args, spawnSpec.cwd, spawnSpec.env),
        'jsonrpc',
        { ignoreNonJsonLines: true },
      );
      client.setActiveLogContext(turnLogContext);

      const hello = await client.call(
        'initialize',
        {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientInfo: ACP_CLIENT_INFO,
          clientCapabilities: ACP_CLIENT_CAPABILITIES,
        },
        20_000,
      );
      if (hello.protocolVersion !== ACP_PROTOCOL_VERSION) {
        throw new HostError('MODEL_PROTOCOL_ERROR');
      }
      if (profile.afterInitialize) {
        await profile.afterInitialize(client, hello);
      }
      capabilities = parseAcpAgentCapabilities(hello, {
        steerByPromptSince: profile.steerByPromptSince,
        steerByPromptCapability: profile.steerByPromptCapability,
      });

      if (input.strictPermissionGate && capabilities.permissionGateSupported === false) {
        throw new HostError('MODEL_PERMISSION_GATE_UNSUPPORTED');
      }

      const useHttpMcp = profile.preferHttpMcp !== false && capabilities.httpMcp;
      const mcpServers = bridge ? await bridge.toAcpMcpServers(useHttpMcp, tempDir) : [];

      let sessionResult: Data | undefined;
      const sessionMetaParams = spawnSpec.newSessionParams ?? {};
      if (!isNonOwner && wantResume && input.handle) {
        // Prefer `session/resume` (no history replay), falling back to `session/load`.
        if (capabilities.resumeSession) {
          try {
            sessionResult = await client.call(
              'session/resume',
              { ...sessionMetaParams, sessionId: input.handle, cwd: sessionCwd, mcpServers },
              20_000,
            );
            sessionId = input.handle;
            resumed = true;
          } catch {
            sessionId = undefined;
          }
        }
        if (!sessionId && capabilities.loadSession) {
          try {
            sessionResult = await client.call(
              'session/load',
              { ...sessionMetaParams, sessionId: input.handle, cwd: sessionCwd, mcpServers },
              20_000,
            );
            sessionId = input.handle;
            resumed = true;
          } catch {
            sessionId = undefined;
          }
        }
        // Fallback attempt when an ACP server omits capability flags but supports session/load.
        if (!sessionId && !capabilities.resumeSession && !capabilities.loadSession) {
          try {
            sessionResult = await client.call(
              'session/load',
              { ...sessionMetaParams, sessionId: input.handle, cwd: sessionCwd, mcpServers },
              20_000,
            );
            sessionId = input.handle;
            resumed = true;
          } catch {
            sessionId = undefined;
          }
        }
      }

      if (!sessionId) {
        sessionResult = await client.call(
          'session/new',
          {
            ...sessionMetaParams,
            cwd: sessionCwd,
            mcpServers,
          },
          25_000,
        );
        sessionId = str(sessionResult.sessionId);
      }
      if (!sessionId) throw new HostError('MODEL_PROTOCOL_ERROR');

      const parsedOptions = parseAcpSessionOptions(sessionResult ?? {});
      modelConfigId = parsedOptions.modelConfigId ?? 'model';
      currentModel = parsedOptions.currentModel;
      effortConfigId = parsedOptions.effortConfigId;
      currentEffort = parsedOptions.currentEffort;
      modeConfigId = parsedOptions.modeConfigId;
      currentMode = parsedOptions.currentMode;
      advertisedModes = parsedOptions.modes;
    }

    // Apply model selection if not already active on a warm session.
    if (!currentModel || !matchesAcpModelSelection(currentModel, currentEffort, effectiveModel)) {
      const targetModelConfigId = modelConfigId ?? 'model';
      try {
        const configured = await client.call(
          'session/set_config_option',
          {
            sessionId,
            configId: targetModelConfigId,
            value: effectiveModel,
          },
          15_000,
        );
        const parsedAfter = parseAcpSessionOptions(configured);
        if (Array.isArray(configured.configOptions)) {
          effortConfigId = parsedAfter.effortConfigId;
          currentEffort = parsedAfter.currentEffort;
          modeConfigId = parsedAfter.modeConfigId;
          currentMode = parsedAfter.currentMode;
          advertisedModes = parsedAfter.modes;
        } else {
          if (parsedAfter.effortConfigId) effortConfigId = parsedAfter.effortConfigId;
          if (parsedAfter.currentEffort) currentEffort = parsedAfter.currentEffort;
          if (parsedAfter.modeConfigId) modeConfigId = parsedAfter.modeConfigId;
          if (parsedAfter.currentMode) currentMode = parsedAfter.currentMode;
          if (parsedAfter.modes.length > 0) advertisedModes = parsedAfter.modes;
        }
        if (
          profile.strictModelCheck !== false &&
          !matchesAcpModelSelection(parsedAfter.currentModel, parsedAfter.currentEffort, effectiveModel)
        ) {
          const actualDesc = parsedAfter.currentEffort
            ? `${parsedAfter.currentModel} (effort: ${parsedAfter.currentEffort})`
            : String(parsedAfter.currentModel);
          throw new HostError('MODEL_NOT_FOUND', {
            reason: 'ACP_MODEL_MISMATCH',
            protocolMessage: `Requested model "${effectiveModel}" but ACP session selected "${actualDesc}"`,
          });
        }
        currentModel = parsedAfter.currentModel ?? effectiveModel;
      } catch (error) {
        if (profile.allowLegacySetModel !== false && error instanceof ProtocolError && error.protocolCode === -32601) {
          await client.call('session/set_model', { sessionId, modelId: effectiveModel }, 15_000).catch(() => {});
          currentModel = effectiveModel;
        } else if (error instanceof ProtocolError && profile.classifyError) {
          throw profile.classifyError(error);
        } else if (error instanceof HostError) {
          throw error;
        } else if (profile.classifyError) {
          throw profile.classifyError(error);
        } else {
          throw error;
        }
      }
    }

    // Apply reasoning effort option if requested and advertised.
    if (input.effort && input.effort !== 'none' && effortConfigId && currentEffort !== input.effort) {
      await client
        .call(
          'session/set_config_option',
          {
            sessionId,
            configId: effortConfigId,
            value: input.effort,
          },
          10_000,
        )
        .then((res) => {
          const parsedEffort = parseAcpSessionOptions(res);
          currentEffort = parsedEffort.currentEffort ?? input.effort;
          if (Array.isArray(res.configOptions)) {
            modeConfigId = parsedEffort.modeConfigId;
            currentMode = parsedEffort.currentMode;
            advertisedModes = parsedEffort.modes;
          } else {
            if (parsedEffort.modeConfigId) modeConfigId = parsedEffort.modeConfigId;
            if (parsedEffort.currentMode) currentMode = parsedEffort.currentMode;
            if (parsedEffort.modes.length > 0) advertisedModes = parsedEffort.modes;
          }
        })
        .catch(() => {});
    }

    // Apply desired ACP session mode (e.g., `plan` or `default`) when advertised.
    if (
      profile.desiredSessionMode &&
      modeConfigId &&
      advertisedModes.includes(profile.desiredSessionMode) &&
      currentMode !== profile.desiredSessionMode
    ) {
      await client
        .call(
          'session/set_config_option',
          {
            sessionId,
            configId: modeConfigId,
            value: profile.desiredSessionMode,
          },
          10_000,
        )
        .then((res) => {
          currentMode = parseAcpSessionOptions(res).currentMode ?? profile.desiredSessionMode;
        })
        .catch(() => {});
    }

    let prompting = false;
    let promptUsage: Data | undefined;
    const activeSessionId = sessionId;
    const activeClient = client;

    const promptIdleTimeoutMs =
      profile.idleTimeoutMs !== undefined
        ? profile.idleTimeoutMs
        : resolveAcpPromptIdleTimeoutMs({
            probe: input.probe,
            failClosedOnApproval: input.executionProfile?.failClosedOnApproval,
            strictModeReason: input.executionProfile?.strictModeReason,
          });
    const complete = completion<RuntimeOutput>(
      input.signal,
      () => {
        activeClient.tell('session/cancel', { sessionId: activeSessionId });
      },
      promptIdleTimeoutMs,
    );
    activeComplete = complete;
    activeClientForHold = activeClient;
    const nativeToolHolds = new Map<string, () => void>();
    const releaseAllNativeToolHolds = () => {
      for (const release of nativeToolHolds.values()) release();
      nativeToolHolds.clear();
    };

    const mergedSuppressedExternalMcps = [
      ...new Set([...routingDecision.suppressedExternalMcps, ...(profile.extraSuppressedExternalMcps ?? [])]),
    ];

    const gateWritableDirs = input.executionProfile?.writableDirs ? [...input.executionProfile.writableDirs] : [];
    const gateReadOnlyDirs = (input.executionProfile?.readOnlyDirs ?? []).filter(
      (ro) =>
        !isWithinWorkspace(ro, sessionCwd) &&
        (!input.executionProfile?.workspacePath || !isWithinWorkspace(ro, input.executionProfile.workspacePath)) &&
        !gateWritableDirs.some((w) => isWithinWorkspace(ro, w)),
    );

    const spilloverReadOnlyDirs = resolveSpilloverReadOnlyDirs?.(activeSessionId) ?? [];

    const mergedDisallowedNativeTools = [
      ...new Set([...routingDecision.disallowedNativeTools, ...(profile.extraDisallowedNativeTools ?? [])]),
    ];

    const permissionGate = createAcpPermissionGate({
      sessionId: activeSessionId,
      cwd: sessionCwd,
      signal: input.signal,
      bridge,
      allowedNativeTools: profile.allowedNativeTools,
      disallowedNativeTools: mergedDisallowedNativeTools,
      suppressedExternalMcps: mergedSuppressedExternalMcps,
      suppressedExternalMcpPatterns,
      executionProfile: input.executionProfile,
      dataRoot: input.dataRoot,
      readOnlyDirs: gateReadOnlyDirs.length > 0 ? gateReadOnlyDirs : undefined,
      writableDirs: gateWritableDirs.length > 0 ? gateWritableDirs : undefined,
      spilloverReadOnlyDirs: spilloverReadOnlyDirs.length > 0 ? spilloverReadOnlyDirs : undefined,
      protectedRuntimeDirs: protectedRuntimeDirs?.length ? protectedRuntimeDirs : undefined,
      askApproval: input.askApproval ? (details, askOptions) => input.askApproval!(details, askOptions) : undefined,
      onRejected: (entry) => {
        bridgeCallsSinceLastRejection = 0;
        if (entry.toolCallId) {
          const release = nativeToolHolds.get(entry.toolCallId);
          if (release) {
            nativeToolHolds.delete(entry.toolCallId);
            release();
          }
        }
      },
      holdIdle: () => holdTurnWait(),
      ask: (details, askOptions) => input.ask(details, askOptions),
    });

    const translator = new AcpUpdateTranslator(
      {
        onAccepted: () => {
          if (!profile.externalGateway?.alreadySent) {
            input.accepted({ sessionId: activeSessionId });
          }
        },
        onDelta: (chunk) => input.delta(chunk),
        onReasoningDelta: (chunk) => input.reasoningDelta?.(chunk),
        onToolCallStart: () => input.archiveInterimText?.(),
        onNativeToolHoldStart: (toolCallId) => {
          if (!nativeToolHolds.has(toolCallId)) {
            nativeToolHolds.set(toolCallId, holdTurnWait());
          }
        },
        onNativeToolHoldEnd: (toolCallId) => {
          const release = nativeToolHolds.get(toolCallId);
          if (release) {
            nativeToolHolds.delete(toolCallId);
            release();
          }
        },
        onEvent: input.onEvent ? (event) => input.onEvent!(event) : undefined,
        onUsage: (usage) => {
          promptUsage = { ...(promptUsage ?? {}), ...usage };
          input.reportUsage?.(promptUsage as Parameters<NonNullable<typeof input.reportUsage>>[0]);
        },
        onLoopDetected: (loopError) => {
          activeClient.tell('session/cancel', { sessionId: activeSessionId });
          complete.reject(loopError);
        },
        onCustomUpdate: profile.onCustomUpdate
          ? (update) =>
              profile.onCustomUpdate!(update, {
                reject: (err) => complete.reject(err),
                cancel: () => activeClient.tell('session/cancel', { sessionId: activeSessionId }),
              })
          : undefined,
      },
      {
        extractLeadingThoughts: profile.extractLeadingThoughts,
        bridge,
      },
    );
    activeTranslator = translator;

    activeClient.disconnect = complete.reject;
    activeClient.notify = (frame) => {
      const method = str(frame.method);
      const params = record(frame.params);
      if (method === '$/cancel_request') {
        const reqId = params.requestId ?? params.id;
        if (typeof reqId === 'string' || typeof reqId === 'number') {
          permissionGate.cancelRequest(reqId);
        }
        return;
      }
      // Suppress replayed historical chunks emitted during session/load prior to session/prompt.
      if (!prompting) return;
      if (method !== 'session/update' || params.sessionId !== activeSessionId) return;
      complete.touch();
      const update = record(params.update);
      permissionGate.observeToolCall(update);
      translator.handle(update);
    };
    activeClient.request = (method, params, id) => permissionGate.handleRequest(method, params, id);

    const promptMessages = resumed && input.messages.length > 0 ? input.messages.slice(-1) : input.messages;
    const isStrictExecutionMode = input.executionProfile?.mode === 'host_controlled_strict';
    const strictGuardrailPrefix =
      !resumed && isStrictExecutionMode
        ? buildStrictNativeToolGuardrailPrefix(input.executionProfile, bridge)
        : undefined;
    const envelopedPromptMessages = strictGuardrailPrefix
      ? [{ role: 'system' as const, content: strictGuardrailPrefix }, ...promptMessages]
      : promptMessages;
    const envelopedPromptText = wrapPromptEnvelope(envelopedPromptMessages);
    const promptBlocks: Data[] = [
      {
        type: 'text',
        text: envelopedPromptText,
      },
    ];
    if (capabilities.imagePrompt) {
      const imageCapBytes = input.connection.kind === 'antigravity' ? 16 * 1024 * 1024 : 5 * 1024 * 1024;
      const images = promptMessages.flatMap((msg) =>
        msg.role === 'user' ? (msg.parts?.filter((part) => part.type === 'image') ?? []) : [],
      );
      for (const img of images) {
        const encoded = await defaultInlineImagePreprocessor.prepareFromPath({
          path: img.path,
          name: img.name,
          mimeType: img.mimeType,
          maxBytes: imageCapBytes,
          signal: input.signal,
        });
        if ('base64' in encoded) {
          promptBlocks.push({ type: 'image', mimeType: encoded.mimeType, data: encoded.base64 });
        } else {
          promptBlocks.push({ type: 'text', text: encoded.omittedNotice });
        }
      }
    }

    try {
      if (input.signal.aborted) throw new RunError('EXECUTION_CANCELLED', 'cancelled');
      if (!profile.externalGateway?.alreadySent) input.sent();
      prompting = true;

      let strictToolRecoveryAttempts = 0;
      let rejectionWatermark = 0;
      let recoveredFromRejections: RejectedAcpPermission[] = [];
      let finishing = false;
      type PendingSteerEntry = { promise: Promise<Data> };
      const pendingSteerEntries: PendingSteerEntry[] = [];
      let currentPromptDone: Promise<void> = Promise.resolve();

      const trackPromptDone = (promise: Promise<Data>) => {
        let done!: () => void;
        currentPromptDone = new Promise<void>((resolve) => {
          done = resolve;
        });
        void promise.then(
          () => done(),
          () => done(),
        );
      };

      const attachPromptHandlers = (promptPromise: Promise<Data>) => {
        trackPromptDone(promptPromise);
        void promptPromise.then(
          (answer) => {
            const normalized = normalizeAcpUsage(answer.usage);
            if (normalized) {
              promptUsage = { ...(promptUsage ?? {}), ...normalized };
            }
            if (!input.signal.aborted && pendingSteerEntries.length > 0) {
              const nextSteer = pendingSteerEntries.shift()!;
              complete.touch();
              attachPromptHandlers(nextSteer.promise);
              return;
            }
            const gatewayError = profile.externalGateway?.error();
            const gatewayOk = !profile.externalGateway || (!gatewayError && profile.externalGateway.started());
            const rejectedPermissions = permissionGate.getRejectedPermissions();
            const recentRejections = rejectedPermissions.slice(rejectionWatermark);
            const canAttemptStrictRecovery =
              isStrictExecutionMode &&
              !input.signal.aborted &&
              gatewayOk &&
              !translator.accumulatedText.trim() &&
              recentRejections.length > 0 &&
              bridgeCallsSinceLastRejection === 0 &&
              (answer.stopReason === 'end_turn' || answer.stopReason === 'cancelled') &&
              strictToolRecoveryAttempts < 1 &&
              isRecoverableStrictNativeRejection(recentRejections);
            if (canAttemptStrictRecovery) {
              strictToolRecoveryAttempts += 1;
              recoveredFromRejections = recentRejections;
              rejectionWatermark = rejectedPermissions.length;
              log.info('ACP strict-mode native tool rejected; issuing single-shot session recovery prompt', {
                sessionId: activeSessionId,
                rejectedTools: recentRejections.map((r) => `${r.toolName ?? 'unknown'}(${r.reason})`),
              });
              complete.touch();
              dispatchPrompt([{ type: 'text', text: buildStrictNativeToolRecoveryPrompt(recentRejections, bridge) }]);
              return;
            }

            finishing = true;
            translator.finish();
            const effectiveRejections = recentRejections.length > 0 ? recentRejections : recoveredFromRejections;
            const cancelledAfterRejection =
              !translator.accumulatedText.trim() &&
              effectiveRejections.length > 0 &&
              bridgeCallsSinceLastRejection === 0;
            if (answer.stopReason === 'cancelled' && input.signal.aborted) {
              complete.reject(new RunError('EXECUTION_CANCELLED', 'cancelled'));
            } else if (answer.stopReason === 'end_turn' && gatewayOk) {
              if (cancelledAfterRejection) {
                const toolDenial = buildToolDenialDetail(effectiveRejections);
                complete.reject(
                  new RunError('MODEL_TOOL_DENIED', 'failed', false, {
                    reason: 'ACP_PERMISSION_REJECTED',
                    protocolMessage: formatRejectedPermissionsMessage(effectiveRejections),
                    rejectedTools: effectiveRejections.slice(0, 5),
                    ...(toolDenial ? { toolDenial } : {}),
                  }),
                );
                return;
              }
              if (!profile.externalGateway?.alreadySent) input.accepted({ sessionId: activeSessionId });
              const accountFingerprint = profile.resolveAccountFingerprint?.() ?? warmAccountFingerprint;
              complete.resolve({
                text: translator.accumulatedText,
                usage: promptUsage,
                handle: isNonOwner || input.sessionMode === 'new_ephemeral' ? undefined : activeSessionId,
                ...(accountFingerprint ? { accountFingerprint } : {}),
              });
            } else if (answer.stopReason === 'cancelled' && gatewayOk && cancelledAfterRejection) {
              const toolDenial = buildToolDenialDetail(effectiveRejections);
              complete.reject(
                new RunError('MODEL_TOOL_DENIED', 'failed', false, {
                  reason: 'ACP_PERMISSION_REJECTED',
                  protocolMessage: formatRejectedPermissionsMessage(effectiveRejections),
                  rejectedTools: effectiveRejections.slice(0, 5),
                  ...(toolDenial ? { toolDenial } : {}),
                }),
              );
            } else if (answer.stopReason === 'max_tokens') {
              const outTokens = typeof promptUsage?.outputTokens === 'number' ? promptUsage.outputTokens : 0;
              const reasonTokens = typeof promptUsage?.reasoningTokens === 'number' ? promptUsage.reasoningTokens : 0;
              const totalOut = outTokens + reasonTokens;
              const outputLimit =
                totalOut > 0
                  ? {
                      outputTokens: totalOut,
                      ...(reasonTokens > 0 ? { reasoningTokens: reasonTokens } : {}),
                      ...(reasonTokens > 0 && outTokens === 0 ? { reasoningDominated: true } : {}),
                    }
                  : undefined;
              input.onEvent?.({ kind: 'output_limit', ...(outputLimit ? { details: outputLimit } : {}) });
              complete.reject(
                new RunError('MODEL_OUTPUT_TRUNCATED', 'failed', false, {
                  reason: 'MAX_OUTPUT_TOKENS',
                  ...(outputLimit ? { outputLimit } : {}),
                }),
              );
            } else {
              const errCode =
                gatewayError ?? (answer.stopReason === 'refusal' ? 'MODEL_CONTENT_FILTERED' : 'MODEL_PROVIDER_FAILED');
              complete.reject(new RunError(errCode, 'failed'));
            }
          },
          (error) => {
            if (!input.signal.aborted && activeClient.isAlive() && pendingSteerEntries.length > 0) {
              const nextSteer = pendingSteerEntries.shift()!;
              complete.touch();
              attachPromptHandlers(nextSteer.promise);
              return;
            }
            finishing = true;
            complete.reject(profile.classifyError ? profile.classifyError(error) : defaultClassifyPromptError(error));
          },
        );
      };

      const dispatchPrompt = (blocks: Data[]) => {
        const callPromise = activeClient.call(
          'session/prompt',
          {
            sessionId: activeSessionId,
            prompt: blocks,
            ...(promptExtraParams ?? {}),
          },
          Number.POSITIVE_INFINITY,
        );
        attachPromptHandlers(callPromise);
      };

      dispatchPrompt(promptBlocks);

      if (capabilities.explicitSteer || capabilities.promptSteer) {
        input.onSteerReady?.(async (steered) => {
          if (
            input.signal.aborted ||
            finishing ||
            !activeSessionId ||
            !activeClient.isAlive() ||
            permissionGate.hasPendingRequests()
          ) {
            return false;
          }
          const payload = [{ type: 'text', text: wrapPromptEnvelope([steered]) }];
          if (capabilities.explicitSteer) {
            try {
              await activeClient.call('_session/steering', { sessionId: activeSessionId, prompt: payload }, 15_000);
              if (finishing || input.signal.aborted) return false;
              translator.noteSteerBoundary();
              return true;
            } catch (error) {
              log.warn('ACP explicit steering RPC rejected; falling back to queue', {
                sessionId: activeSessionId,
                error: error instanceof Error ? error.message : String(error),
              });
              return false;
            }
          }
          if (capabilities.promptSteer) {
            const priorPromptDone = currentPromptDone;
            const steerCall = activeClient.call(
              'session/prompt',
              {
                sessionId: activeSessionId,
                prompt: payload,
                ...(promptExtraParams ?? {}),
              },
              Number.POSITIVE_INFINITY,
            );
            const entry: PendingSteerEntry = { promise: steerCall };
            pendingSteerEntries.push(entry);
            // Attach a no-op rejection observer immediately so pre/post-ack failures never surface as unhandled rejections.
            void steerCall.catch(() => {});
            const removePending = () => {
              const idx = pendingSteerEntries.indexOf(entry);
              if (idx >= 0) pendingSteerEntries.splice(idx, 1);
            };
            let ackTimer: ReturnType<typeof setTimeout> | undefined;
            let onAbort: (() => void) | undefined;
            let ackSettled = false;
            try {
              const accepted = await Promise.race<boolean>([
                priorPromptDone.then(() => {
                  if (input.signal.aborted || finishing || !activeClient.isAlive()) return false;
                  ackSettled = true;
                  return true;
                }),
                steerCall.then(
                  () => {
                    ackSettled = true;
                    return true;
                  },
                  (error) => {
                    log.warn(
                      ackSettled
                        ? 'ACP promptSteer RPC settled with error after ack window'
                        : 'ACP promptSteer RPC rejected; falling back to queue',
                      {
                        sessionId: activeSessionId,
                        error: error instanceof Error ? error.message : String(error),
                      },
                    );
                    return false;
                  },
                ),
                new Promise<boolean>((resolve) => {
                  onAbort = () => resolve(false);
                  if (input.signal.aborted || finishing) {
                    resolve(false);
                    return;
                  }
                  input.signal.addEventListener('abort', onAbort, { once: true });
                  ackTimer = setTimeout(() => {
                    const ok = activeClient.isAlive() && !input.signal.aborted && !finishing;
                    if (ok) ackSettled = true;
                    resolve(ok);
                  }, PROMPT_STEER_ACK_WINDOW_MS);
                }),
              ]);
              if (accepted) {
                translator.noteSteerBoundary();
                return true;
              }
              removePending();
              return false;
            } finally {
              if (ackTimer !== undefined) clearTimeout(ackTimer);
              if (onAbort) input.signal.removeEventListener('abort', onAbort);
            }
          }
          return false;
        });
      }

      const result = await complete.promise;

      // Hand warm subprocess back to pool on clean end_turn for persistent sessions.
      const storeKey = result.handle ? poolEntryKey(result.handle) : undefined;
      if (canPool && pool && storeKey && result.handle && activeClient.isAlive()) {
        handoffToPool = true;
        activeClient.setActiveLogContext(undefined);
        const ownedTempDir = tempDir;
        const ownedDispose = profile.onDispose;
        pool.put({
          key: storeKey,
          connectionId: input.connection.id,
          identityEpoch: input.connection.identityEpoch,
          sessionId: result.handle,
          sessionCwd,
          ...(resolveSpilloverReadOnlyDirs ? { resolveSpilloverReadOnlyDirs } : {}),
          ...(protectedRuntimeDirs?.length ? { protectedRuntimeDirs } : {}),
          ...(result.accountFingerprint ? { accountFingerprint: result.accountFingerprint } : {}),
          client: activeClient,
          bridge,
          capabilities,
          modelConfigId,
          currentModel,
          effortConfigId,
          currentEffort,
          modeConfigId,
          currentMode,
          ...(advertisedModes.length > 0 ? { modes: [...advertisedModes] } : {}),
          lastUsedAt: Date.now(),
          cleanup:
            warmEntry?.cleanup ??
            (async () => {
              if (ownedDispose) await Promise.resolve(ownedDispose()).catch(() => {});
              if (ownedTempDir) await rm(ownedTempDir, { recursive: true, force: true }).catch(() => {});
            }),
        });
      }

      return result;
    } finally {
      input.onSteerReady?.(undefined);
      releaseAllNativeToolHolds();
      permissionGate.dispose();
      bridge?.unbindTurn();
      activeTranslator = undefined;
      activeClientForHold = undefined;
      activeComplete = undefined;
      complete.clear();
    }
  } finally {
    client?.setActiveLogContext(undefined);
    if (!handoffToPool) {
      if (warmEntry?.cleanup) {
        client?.close();
        bridge?.close();
        await Promise.resolve(warmEntry.cleanup()).catch(() => {});
      } else {
        await cleanupOwnedResources();
      }
    }
  }
}
