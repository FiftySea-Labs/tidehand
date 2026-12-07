import { HostError, type Data } from '../../../shared/host';
import { isExternalMcpToolSuppressed } from '../../policy/capability-routing';
import { isControlledBridgeTool } from '../acp-bridge';
import { AcpDirectoryGuard, isSensitiveCredentialPath } from '../acp-sandbox';
import { evaluateNativeToolDecision, type ToolExecutionProfile } from '../execution-profile';
import { record, str } from '../types';
import type { AcpToolBridge } from './http-mcp-bridge';
import { extractAcpToolName, extractAcpToolPaths } from './protocol';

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
  cancelRequest(requestId: string | number): void;
  dispose(): void;
};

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

  function selectRejectOption(params: Data): Data {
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
    async handleRequest(method: string, params: Data, id?: string | number): Promise<Data> {
      const reqKey = id !== undefined ? String(id) : undefined;
      const localAbort = new AbortController();
      if (reqKey) pendingRequests.set(reqKey, localAbort);

      try {
        if (method === 'session/request_permission') {
          if (params.sessionId !== options.sessionId || options.signal.aborted || localAbort.signal.aborted) {
            return { outcome: { outcome: 'cancelled' } };
          }
          const requestedTool = extractAcpToolName(params);
          const isBridgeTool = Boolean(
            options.bridge && isControlledBridgeTool(requestedTool, options.bridge.exposedNames),
          );
          if (isBridgeTool) {
            return selectAllowOption(params);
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
            return selectRejectOption(params);
          }

          const isAllowedNative =
            typeof requestedTool === 'string' &&
            Boolean(options.allowedNativeTools?.some((pattern) => pattern.test(requestedTool.trim())));
          if (isAllowedNative && pathsAllowed(params)) {
            if (options.executionProfile) {
              const toolCall = record(params.toolCall);
              const rawInput = record(toolCall.rawInput);
              const kind = str(toolCall.kind)?.toLowerCase();
              const extractedPaths = extractAcpToolPaths(params);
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
                str(params.toolName),
                str(params.name),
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
                return selectAllowOption(params);
              }
              if (allNamesWebSearch) {
                return selectRejectOption(params);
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
                return selectRejectOption(params);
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
              if (decision.action === 'allow') return selectAllowOption(params);
              if (decision.action === 'deny') return selectRejectOption(params);
              if (!options.askApproval || options.executionProfile.failClosedOnApproval) {
                return selectRejectOption(params);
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
                return allowed ? selectAllowOption(params) : selectRejectOption(params);
              } catch {
                return selectRejectOption(params);
              } finally {
                if (onAbort) {
                  localAbort.signal.removeEventListener('abort', onAbort);
                  options.signal.removeEventListener('abort', onAbort);
                }
                releaseIdle();
              }
            }
            return selectAllowOption(params);
          }

          return selectRejectOption(params);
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
    },
  };
}
