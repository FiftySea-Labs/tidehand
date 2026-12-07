import { HostError, type Data } from '../../../shared/host';
import { createLogger } from '../../diagnostics/logger';
import { isExternalMcpToolSuppressed } from '../../policy/capability-routing';
import { isControlledBridgeTitle, isControlledBridgeTool } from '../acp-bridge';
import { AcpDirectoryGuard, isSensitiveCredentialPath } from '../acp-sandbox';
import { evaluateNativeToolDecision, type ToolExecutionProfile } from '../execution-profile';
import { record, str } from '../types';
import type { AcpToolBridge } from './http-mcp-bridge';
import { extractAcpToolName, extractAcpToolPaths } from './protocol';

const log = createLogger('models:acp');
const MAX_OBSERVED_TOOL_CALLS = 256;
const FILE_MUTATION_KINDS = new Set(['edit', 'delete', 'move', 'write']);
const EXECUTION_KINDS = new Set(['execute', 'shell', 'command']);
const GENERIC_MCP_WRAPPER_NAMES = new Set(['call_mcp_tool', 'mcp_tool']);

export type RejectedAcpPermission = {
  toolName?: string;
  kind?: string;
  reason: string;
};

type ObservedAcpToolCall = {
  toolCallId: string;
  name?: string;
  title?: string;
  kind?: string;
  rawInput?: unknown;
  locations?: unknown;
  _meta?: unknown;
};

export type AcpPermissionGateOptions = {
  sessionId: string;
  cwd: string;
  signal: AbortSignal;
  bridge?: AcpToolBridge;
  /** Optional native tool allowlist regexes (e.g. OpenCode native `web_search` when enabled). */
  allowedNativeTools?: RegExp[];
  /** Native harness tool names explicitly disallowed by `CapabilityRoutingPolicy`. */
  disallowedNativeTools?: readonly string[];
  /** External MCP server names/patterns explicitly suppressed by `CapabilityRoutingPolicy`. */
  suppressedExternalMcps?: readonly string[];
  suppressedExternalMcpPatterns?: readonly RegExp[];
  /** Optional execution profile & approval callback for interactive workspace-scoped native tools. */
  executionProfile?: ToolExecutionProfile;
  dataRoot?: string;
  askApproval?: (details: Data) => Promise<Data>;
  /** Optional read-only extra directory grants for AcpDirectoryGuard. */
  readOnlyDirs?: string[];
  /** Optional writable extra directory grants for AcpDirectoryGuard. */
  writableDirs?: string[];
  holdIdle(): () => void;
  ask(details: Data): Promise<Data>;
};

export type AcpPermissionGate = {
  handleRequest(method: string, params: Data, id?: string | number): Promise<Data>;
  observeToolCall(update: Data): void;
  getRejectedPermissions(): readonly RejectedAcpPermission[];
  cancelRequest(requestId: string | number): void;
  dispose(): void;
};

function mergeWithObservedToolCall(params: Data, observedById: Map<string, ObservedAcpToolCall>): Data {
  const toolCall = record(params.toolCall);
  const toolCallId = str(toolCall.toolCallId);
  if (!toolCallId) return params;
  const observed = observedById.get(toolCallId);
  if (!observed) return params;
  const name = str(toolCall.name) ?? observed.name;
  const title = str(toolCall.title) ?? observed.title;
  const kind = str(toolCall.kind) ?? observed.kind;
  const rawInput = toolCall.rawInput !== undefined ? toolCall.rawInput : observed.rawInput;
  const locations = toolCall.locations !== undefined ? toolCall.locations : observed.locations;
  const meta = toolCall._meta !== undefined ? toolCall._meta : observed._meta;
  const mergedToolCall: Data = {
    ...toolCall,
    ...(name ? { name } : {}),
    ...(title ? { title } : {}),
    ...(kind ? { kind } : {}),
    ...(rawInput !== undefined ? { rawInput } : {}),
    ...(locations !== undefined ? { locations } : {}),
    ...(meta !== undefined ? { _meta: meta } : {}),
  };
  return { ...params, toolCall: mergedToolCall };
}

function extractExplicitAcpToolName(params: Data): string | undefined {
  const toolCall = record(params.toolCall);
  const meta = record(toolCall._meta);
  const dshMeta = record(meta.deepseekHarness);
  return str(dshMeta.toolName) ?? str(toolCall.name) ?? str(params.toolName) ?? str(params.name);
}

/**
 * Verifies whether an ACP `session/request_permission` payload legitimately targets
 * TideHand's controlled MCP bridge for the current run while preventing native shell
 * or file-edit tools from spoofing bridge titles or rawInput fields.
 */
function isAuthorizedBridgePermission(params: Data, bridge: AcpToolBridge | undefined): boolean {
  if (!bridge || bridge.exposedNames.size === 0) return false;
  const toolCall = record(params.toolCall);
  const kind = str(toolCall.kind)?.toLowerCase();
  if (kind && FILE_MUTATION_KINDS.has(kind)) return false;

  const rawInput = record(toolCall.rawInput);
  if (rawInput.CommandLine !== undefined) return false;

  const explicitName = extractExplicitAcpToolName(params);
  if (explicitName) {
    if (isControlledBridgeTool(explicitName, bridge.exposedNames)) {
      return true;
    }
    if (!GENERIC_MCP_WRAPPER_NAMES.has(explicitName.trim().toLowerCase())) {
      return false;
    }
  }

  const serverName = str(rawInput.ServerName)?.trim().toLowerCase();
  const rawToolName = str(rawInput.ToolName)?.trim();
  if (
    serverName === 'tidehand' &&
    rawToolName &&
    bridge.exposedNames.has(rawToolName) &&
    rawInput.TargetFile === undefined &&
    rawInput.command === undefined &&
    rawInput.cmd === undefined
  ) {
    return true;
  }

  if (explicitName) return false;
  if (kind && EXECUTION_KINDS.has(kind)) return false;
  return isControlledBridgeTitle(str(toolCall.title), bridge.exposedNames);
}

/**
 * Shared fail-closed ACP inbound request handler for `session/request_permission`
 * and `elicitation/create`, enforcing controlled bridge allowlisting, sensitive
 * credential path blocking via `AcpDirectoryGuard`, and `$/cancel_request` aborts.
 */
export function createAcpPermissionGate(options: AcpPermissionGateOptions): AcpPermissionGate {
  const guard = new AcpDirectoryGuard(options.cwd, {
    writableDirs: options.writableDirs,
    readOnlyDirs: options.readOnlyDirs,
  });
  const pendingRequests = new Map<string, AbortController>();
  const observedToolCalls = new Map<string, ObservedAcpToolCall>();
  const rejectedPermissions: RejectedAcpPermission[] = [];
  const disallowedNativeSet = new Set((options.disallowedNativeTools ?? []).map((name) => name.trim().toLowerCase()));

  function selectAllowOption(params: Data): Data {
    const allowOption = Array.isArray(params.options)
      ? params.options.map(record).find((item) => item.kind === 'allow_once' || item.optionId === 'allow_once')
      : undefined;
    return {
      outcome: {
        outcome: 'selected',
        optionId: str(allowOption?.optionId) ?? 'allow_once',
      },
    };
  }

  function selectRejectOption(params: Data, reason: string, toolName?: string): Data {
    const toolCall = record(params.toolCall);
    const kind = str(toolCall.kind)?.toLowerCase();
    const entry: RejectedAcpPermission = {
      ...(toolName ? { toolName } : {}),
      ...(kind ? { kind } : {}),
      reason,
    };
    rejectedPermissions.push(entry);
    log.warn('ACP permission request rejected', {
      sessionId: options.sessionId,
      toolCallId: str(toolCall.toolCallId),
      toolName,
      title: str(toolCall.title)?.slice(0, 120),
      kind,
      reason,
    });
    const rejectOption = Array.isArray(params.options)
      ? params.options.map(record).find((item) => item.kind === 'reject_once' || item.optionId === 'reject_once')
      : undefined;
    if (rejectOption && str(rejectOption.optionId)) {
      return {
        outcome: {
          outcome: 'selected',
          optionId: str(rejectOption.optionId),
        },
      };
    }
    return { outcome: { outcome: 'cancelled' } };
  }

  function pathsAllowed(params: Data): boolean {
    const paths = extractAcpToolPaths(params);
    if (paths.length === 0) return true;
    const toolCall = record(params.toolCall);
    const kind = str(toolCall.kind)?.toLowerCase();
    const isWrite = kind === 'edit' || kind === 'delete' || kind === 'move' || kind === 'write';
    for (const target of paths) {
      if (isSensitiveCredentialPath(target)) return false;
      if (isWrite) {
        const decision = guard.verifyWritePath(target, options.cwd);
        if (!decision.allowed) return false;
      } else {
        const decision = guard.verifyReadPath(target, options.cwd);
        if (!decision.allowed) return false;
      }
    }
    return true;
  }

  return {
    observeToolCall(update: Data) {
      const updateKind = str(update.sessionUpdate);
      if (updateKind !== 'tool_call' && updateKind !== 'tool_call_update') return;
      const toolCallId = str(update.toolCallId);
      if (!toolCallId) return;
      const existing = observedToolCalls.get(toolCallId);
      if (!existing && observedToolCalls.size >= MAX_OBSERVED_TOOL_CALLS) {
        const oldestKey = observedToolCalls.keys().next().value;
        if (oldestKey !== undefined) observedToolCalls.delete(oldestKey);
      }
      observedToolCalls.set(toolCallId, {
        toolCallId,
        name: str(update.name) ?? existing?.name,
        title: str(update.title) ?? existing?.title,
        kind: str(update.kind) ?? existing?.kind,
        rawInput: update.rawInput !== undefined ? update.rawInput : existing?.rawInput,
        locations: update.locations !== undefined ? update.locations : existing?.locations,
        _meta: update._meta !== undefined ? update._meta : existing?._meta,
      });
    },
    getRejectedPermissions() {
      return rejectedPermissions;
    },
    async handleRequest(method: string, params: Data, id?: string | number): Promise<Data> {
      const reqKey = id !== undefined ? String(id) : undefined;
      const localAbort = new AbortController();
      if (reqKey) pendingRequests.set(reqKey, localAbort);

      try {
        if (method === 'session/request_permission') {
          if (params.sessionId !== options.sessionId || options.signal.aborted || localAbort.signal.aborted) {
            return { outcome: { outcome: 'cancelled' } };
          }
          const resolvedParams = mergeWithObservedToolCall(params, observedToolCalls);
          const requestedTool = extractAcpToolName(resolvedParams);
          if (isAuthorizedBridgePermission(resolvedParams, options.bridge)) {
            return selectAllowOption(resolvedParams);
          }

          if (
            typeof requestedTool === 'string' &&
            (disallowedNativeSet.has(requestedTool.trim().toLowerCase()) ||
              isExternalMcpToolSuppressed(
                requestedTool,
                options.suppressedExternalMcps ?? [],
                options.suppressedExternalMcpPatterns ?? [],
              ))
          ) {
            return selectRejectOption(resolvedParams, 'suppressed_tool', requestedTool);
          }

          const isAllowedNative =
            typeof requestedTool === 'string' &&
            Boolean(options.allowedNativeTools?.some((pattern) => pattern.test(requestedTool.trim())));
          if (isAllowedNative && pathsAllowed(resolvedParams)) {
            if (options.executionProfile) {
              const toolCall = record(resolvedParams.toolCall);
              const rawInput = record(toolCall.rawInput);
              const kind = str(toolCall.kind)?.toLowerCase();
              const extractedPaths = extractAcpToolPaths(resolvedParams);
              const isExplicitReadOnlyKind =
                kind === 'read' || kind === 'search' || kind === 'fetch' || kind === 'think';
              const isShell =
                kind === 'execute' ||
                kind === 'shell' ||
                kind === 'command' ||
                typeof rawInput.command === 'string' ||
                typeof rawInput.cmd === 'string';
              const WEB_SEARCH_NAME_RE = /^web[_-]?search$/iu;
              const nameCandidates = [
                requestedTool,
                str(toolCall.name),
                str(toolCall.title),
                str(resolvedParams.toolName),
                str(resolvedParams.name),
              ].filter((v): v is string => Boolean(v?.trim()));
              const allNamesWebSearch =
                nameCandidates.length > 0 && nameCandidates.every((n) => WEB_SEARCH_NAME_RE.test(n.trim()));
              const hasMutatingFields =
                rawInput.content !== undefined || rawInput.edits !== undefined || rawInput.patch !== undefined;
              const hasWriteOrLocalFields =
                extractedPaths.length > 0 ||
                rawInput.paths !== undefined ||
                rawInput.changes !== undefined ||
                hasMutatingFields;
              const isPureAllowedWebSearch =
                options.executionProfile.allowNativeWeb === true &&
                !isShell &&
                allNamesWebSearch &&
                (kind === 'search' || kind === 'fetch') &&
                !hasWriteOrLocalFields;
              if (isPureAllowedWebSearch) {
                return selectAllowOption(resolvedParams);
              }
              if (allNamesWebSearch) {
                return selectRejectOption(resolvedParams, 'native_web_denied', requestedTool);
              }
              // Fail closed on missing or ambiguous `kind` (e.g., `undefined` or `'other'`).
              const isWrite =
                !isShell &&
                (kind === 'edit' ||
                  kind === 'delete' ||
                  kind === 'move' ||
                  kind === 'write' ||
                  hasMutatingFields ||
                  !isExplicitReadOnlyKind);

              if ((isWrite || isShell) && !options.executionProfile.allowNativeFileTools) {
                return selectRejectOption(resolvedParams, 'native_file_tools_disabled', requestedTool);
              }

              const commandText =
                str(rawInput.command) ?? str(rawInput.cmd) ?? (isShell ? str(toolCall.title) : undefined);
              const rawInputPaths = Array.isArray(rawInput.paths)
                ? rawInput.paths.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
                : [];
              const mergedPaths = [...new Set([...rawInputPaths, ...extractedPaths])];
              const unpackedInput: Data = {
                ...rawInput,
                ...(mergedPaths.length > 0 ? { paths: mergedPaths, path: str(rawInput.path) ?? mergedPaths[0] } : {}),
                ...(commandText ? { command: commandText } : {}),
              };

              const decision = evaluateNativeToolDecision({
                profile: options.executionProfile,
                toolName: requestedTool,
                isWrite,
                isShell,
                input: unpackedInput,
                dataRoot: options.dataRoot,
              });
              if (decision.action === 'allow') return selectAllowOption(resolvedParams);
              if (decision.action === 'deny') return selectRejectOption(resolvedParams, 'policy_denied', requestedTool);
              if (!options.askApproval || options.executionProfile.failClosedOnApproval) {
                return selectRejectOption(resolvedParams, 'approval_unavailable', requestedTool);
              }
              const releaseIdle = options.holdIdle();
              let onAbort: (() => void) | undefined;
              try {
                const cancelledToken = Symbol('cancelled');
                const abortPromise = new Promise<typeof cancelledToken>((resolveAbort) => {
                  onAbort = () => resolveAbort(cancelledToken);
                  if (localAbort.signal.aborted || options.signal.aborted) {
                    resolveAbort(cancelledToken);
                    return;
                  }
                  localAbort.signal.addEventListener('abort', onAbort, { once: true });
                  options.signal.addEventListener('abort', onAbort, { once: true });
                });
                const answer = await Promise.race([
                  options.askApproval({
                    type: 'tool_approval',
                    toolName: requestedTool,
                    toolLabel: `ACP ${requestedTool}`,
                    input: unpackedInput,
                    riskLevel: decision.riskLevel ?? 'medium',
                    argumentSummary: decision.argumentSummary ?? requestedTool,
                    ...(decision.sessionScopeKey ? { sessionScopeKey: decision.sessionScopeKey } : {}),
                    ...(decision.sessionScopeLabel ? { sessionScopeLabel: decision.sessionScopeLabel } : {}),
                    ...(decision.reason ? { reason: decision.reason } : {}),
                  }),
                  abortPromise,
                ]);
                if (answer === cancelledToken || localAbort.signal.aborted || options.signal.aborted) {
                  return { outcome: { outcome: 'cancelled' } };
                }
                const allowed = answer.decision === 'allow' || answer.approved === true;
                return allowed
                  ? selectAllowOption(resolvedParams)
                  : selectRejectOption(resolvedParams, 'user_denied', requestedTool);
              } catch {
                return selectRejectOption(resolvedParams, 'approval_error', requestedTool);
              } finally {
                if (onAbort) {
                  localAbort.signal.removeEventListener('abort', onAbort);
                  options.signal.removeEventListener('abort', onAbort);
                }
                releaseIdle();
              }
            }
            return selectAllowOption(resolvedParams);
          }

          return selectRejectOption(
            resolvedParams,
            isAllowedNative ? 'path_guard_denied' : 'unauthorized_tool',
            requestedTool,
          );
        }

        if (
          method === 'elicitation/create' &&
          params.sessionId === options.sessionId &&
          !options.signal.aborted &&
          !localAbort.signal.aborted
        ) {
          const releaseIdle = options.holdIdle();
          let onAbort: (() => void) | undefined;
          try {
            const cancelledToken = Symbol('cancelled');
            const abortPromise = new Promise<typeof cancelledToken>((resolveAbort) => {
              onAbort = () => resolveAbort(cancelledToken);
              if (localAbort.signal.aborted || options.signal.aborted) {
                resolveAbort(cancelledToken);
                return;
              }
              localAbort.signal.addEventListener('abort', onAbort, { once: true });
              options.signal.addEventListener('abort', onAbort, { once: true });
            });
            const askPromise = options.ask({ message: params.message, schema: params.requestedSchema });
            // Prevent unhandled rejection if ask rejects after cancellation wins the race.
            askPromise.catch(() => {});
            const winner = await Promise.race([askPromise, abortPromise]);
            if (winner === cancelledToken || localAbort.signal.aborted || options.signal.aborted) {
              return { action: 'cancel' };
            }
            return { action: 'accept', content: winner };
          } finally {
            if (onAbort) {
              localAbort.signal.removeEventListener('abort', onAbort);
              options.signal.removeEventListener('abort', onAbort);
            }
            releaseIdle();
          }
        }

        throw new HostError('MODEL_TOOL_DENIED');
      } finally {
        if (reqKey) pendingRequests.delete(reqKey);
      }
    },
    cancelRequest(requestId: string | number) {
      const key = String(requestId);
      const controller = pendingRequests.get(key);
      if (controller) {
        controller.abort();
        pendingRequests.delete(key);
      }
    },
    dispose() {
      for (const controller of pendingRequests.values()) controller.abort();
      pendingRequests.clear();
      observedToolCalls.clear();
    },
  };
}
