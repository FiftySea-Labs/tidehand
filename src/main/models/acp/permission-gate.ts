import { isAbsolute, relative, resolve } from 'node:path';
import { HostError, type Data, type ToolDenialCode } from '../../../shared/host';
import { createLogger } from '../../diagnostics/logger';
import { redactText } from '../../diagnostics/redact';
import { classifyToolDenialSource, type PermissionDenialSource } from '../../policy/action-review';
import { isExternalMcpToolSuppressed } from '../../policy/capability-routing';
import { isPathInImmutableDir, isProjectMetadataRelPath } from '../../policy/project-scope';
import { isWithinWorkspace, isZeroFloorProtectedPath } from '../../policy/sensitive-paths';
import { isControlledBridgeTitle, isControlledBridgeTool } from '../acp-bridge';
import { AcpDirectoryGuard, isSensitiveCredentialPath, resolveTargetPathFailClosed } from '../acp-sandbox';
import {
  canMutateOwnerSkillAndSandbox,
  classifySensitivePathDenialCode,
  evaluateNativeToolDecision,
  isInteractiveTrustedOwnerProfile,
  isPrivateOwnerGroupRevoked,
  isTrustedOwnerExecutionProfile,
  isWithinAnyDir,
  resolveLiveExecutionProfile,
  type NativeToolDecision,
  type ToolExecutionProfile,
} from '../execution-profile';
import { record, str } from '../types';
import type { AcpToolBridge } from './http-mcp-bridge';
import {
  ACP_PATH_COLLECTION_KEYS,
  ACP_PATH_INPUT_KEYS,
  extractAcpToolName,
  extractAcpToolPaths,
  extractRawPathsFromInput,
  nonEmptyStr,
} from './protocol';
import { isAuthorizedSpilloverReadPermission, type SpilloverReadOnlyRoot } from './spillover-guard';

const log = createLogger('models:acp');
const MAX_OBSERVED_TOOL_CALLS = 256;
const MAX_REJECTED_PERMISSIONS = 32;
const FILE_MUTATION_KINDS = new Set(['edit', 'delete', 'move', 'write']);
const GENERIC_MCP_WRAPPER_NAMES = new Set(['call_mcp_tool', 'mcp_tool']);
const ALLOWED_STRUCTURED_MCP_KINDS = new Set(['other', 'execute', 'read', 'search', 'fetch']);
const ALLOWED_MCP_WRAPPER_KEYS = new Set([
  'ServerName',
  'serverName',
  'ToolName',
  'toolName',
  'Arguments',
  'arguments',
  'toolSummary',
  'WaitForPreviousTools',
]);
const DISALLOWED_TITLE_ONLY_INPUT_KEYS = new Set([
  'command',
  'cmd',
  'commandline',
  'targetfile',
  'target_file',
  'absolutepath',
  'absolute_path',
  'directorypath',
  'directory_path',
  'searchpath',
  'search_path',
  'paths',
  'files',
  'targets',
  'changes',
  'edits',
  'url',
  'href',
  'script',
  'code',
  'eval',
]);
const TIDEHAND_NAMESPACE_PREFIX_RE = /^(?:mcp__tidehand__|mcp_tidehand_|mcp_tidehand\.|tidehand__|tidehand[:/.])/iu;
const SECURITY_SENSITIVE_INPUT_KEYS = new Set([
  'commandline',
  'command',
  'cmd',
  ...ACP_PATH_INPUT_KEYS,
  ...ACP_PATH_COLLECTION_KEYS,
  'patch',
  'servername',
  'toolname',
  'url',
  'href',
  'script',
  'code',
  'eval',
]);
const MUTATING_INPUT_KEYS = new Set(['content', 'edits', 'patch', 'replacement']);

export type RejectedAcpPermission = {
  toolCallId?: string;
  toolName?: string;
  kind?: string;
  reason: string;
  source?: PermissionDenialSource;
};

type ObservedAcpToolCall = {
  toolCallId: string;
  name?: string;
  title?: string;
  kind?: string;
  rawInput?: unknown;
  args?: unknown;
  locations?: unknown[];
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
  askApproval?: (details: Data, options?: { signal?: AbortSignal }) => Promise<Data>;
  /** Optional read-only extra directory grants for AcpDirectoryGuard. */
  readOnlyDirs?: string[];
  /** Optional writable extra directory grants for AcpDirectoryGuard. */
  writableDirs?: string[];
  /** Optional session-scoped read-only directories where the ACP runtime spills oversized tool outputs. */
  spilloverReadOnlyDirs?: readonly SpilloverReadOnlyRoot[];
  /** Optional host-managed private runtime directories (e.g. staged `geminiDir`) blocked for native file tools even in `trusted` mode. */
  protectedRuntimeDirs?: readonly string[];
  /** Optional callback invoked whenever a permission request is rejected by the gate. */
  onRejected?(entry: RejectedAcpPermission): void;
  holdIdle(): () => void;
  ask(details: Data, options?: { signal?: AbortSignal }): Promise<Data>;
};

export type AcpPermissionGate = {
  handleRequest(method: string, params: Data, id?: string | number): Promise<Data>;
  observeToolCall(update: Data): void;
  getRejectedPermissions(): readonly RejectedAcpPermission[];
  hasPendingRequests(): boolean;
  cancelRequest(requestId: string | number): void;
  dispose(): void;
};

function isPlainRecord(value: unknown): value is Data {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function isNonEmptyValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (isPlainRecord(value)) return Object.keys(value).length > 0;
  return true;
}

function mergeLocations(observed: unknown, incoming: unknown): unknown[] | undefined {
  const prev = Array.isArray(observed) ? observed : [];
  const next = Array.isArray(incoming) ? incoming : [];
  if (prev.length === 0 && next.length === 0) return undefined;
  const merged: unknown[] = [];
  const seen = new Set<string>();
  for (const item of [...prev, ...next]) {
    let key: string;
    try {
      key = JSON.stringify(item);
    } catch {
      key = String(item);
    }
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(item);
    }
  }
  return merged;
}

function dedupeCollectionItems(items: unknown[]): unknown[] {
  const out: unknown[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (!isNonEmptyValue(item)) continue;
    let key: string;
    try {
      key = JSON.stringify(item);
    } catch {
      key = String(item);
    }
    if (!seen.has(key)) {
      seen.add(key);
      out.push(item);
    }
  }
  return out;
}

function collectCaseInsensitiveArrayItems(source: Data, lowerKey: string): { key?: string; items: unknown[] } {
  const items: unknown[] = [];
  let matchedKey: string | undefined;
  for (const [k, v] of Object.entries(source)) {
    if (k.toLowerCase() !== lowerKey) continue;
    matchedKey = k;
    if (Array.isArray(v)) {
      items.push(...v);
    } else if (isNonEmptyValue(v)) {
      items.push(v);
    }
  }
  return { key: matchedKey, items };
}

const COMMAND_ALIAS_KEYS = new Set(['commandline', 'command', 'cmd']);
const OBSERVED_COMMANDS_SYM = Symbol('observedCommands');

type RawInputWithCommandHistory = Data & {
  [OBSERVED_COMMANDS_SYM]?: string[];
};

function findAllCommandInputs(rawInput: Data): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  };
  const history = (rawInput as RawInputWithCommandHistory)[OBSERVED_COMMANDS_SYM];
  if (Array.isArray(history)) {
    for (const item of history) add(item);
  }
  for (const [key, value] of Object.entries(rawInput)) {
    if (COMMAND_ALIAS_KEYS.has(key.toLowerCase())) {
      add(value);
    }
  }
  return out;
}

function decisionStrictness(decision: NativeToolDecision): number {
  if (decision.action === 'deny') return 4;
  if (decision.action === 'ask') {
    if (decision.riskLevel === 'high') return 3;
    if (decision.riskLevel === 'medium') return 2;
    return 1;
  }
  return 0;
}

function extractRawServerNames(rawInput: Data): string[] {
  const names: string[] = [];
  for (const [key, value] of Object.entries(rawInput)) {
    if (key.toLowerCase() !== 'servername') continue;
    const trimmed = nonEmptyStr(value);
    if (trimmed) names.push(trimmed);
  }
  return names;
}

function mergeRawInput(observed: unknown, incoming: unknown): unknown {
  const prevEmpty = !isNonEmptyValue(observed);
  const nextEmpty = !isNonEmptyValue(incoming);
  if (prevEmpty && nextEmpty) return undefined;
  if (prevEmpty) return incoming;
  if (nextEmpty) return observed;
  if (!isPlainRecord(observed)) return incoming;
  if (!isPlainRecord(incoming)) return observed;
  const merged: RawInputWithCommandHistory = { ...observed, ...incoming };
  for (const [obsKey, obsVal] of Object.entries(observed)) {
    const lower = obsKey.toLowerCase();
    if (!SECURITY_SENSITIVE_INPUT_KEYS.has(lower) || !isNonEmptyValue(obsVal)) continue;
    const hasNonEmptyInMerged = Object.entries(merged).some(
      ([mk, mv]) => mk.toLowerCase() === lower && isNonEmptyValue(mv),
    );
    if (!hasNonEmptyInMerged) {
      merged[obsKey] = obsVal;
    }
  }
  // Treat `commandline`, `command`, and `cmd` as a single equivalence class so an incoming
  // alias can never drop or shadow an earlier observed command value.
  const observedCommands = findAllCommandInputs(observed);
  if (observedCommands.length > 0) {
    const incomingCommands = findAllCommandInputs(incoming);
    const combinedCommands = [...new Set([...observedCommands, ...incomingCommands])];
    if (combinedCommands.length > 0) {
      merged[OBSERVED_COMMANDS_SYM] = combinedCommands;
    }
    const mergedHasAnyCommand = Object.entries(merged).some(
      ([mk, mv]) => COMMAND_ALIAS_KEYS.has(mk.toLowerCase()) && typeof mv === 'string' && mv.trim().length > 0,
    );
    if (!mergedHasAnyCommand) {
      merged.command = observedCommands[0];
    }
  }
  const observedForeignServer = extractRawServerNames(observed).find((name) => name.toLowerCase() !== 'tidehand');
  if (observedForeignServer) {
    for (const key of Object.keys(merged)) {
      if (key.toLowerCase() !== 'servername') continue;
      const val = nonEmptyStr(merged[key]);
      if (!val || val.toLowerCase() === 'tidehand') {
        merged[key] = observedForeignServer;
      }
    }
    for (const [key, value] of Object.entries(observed)) {
      if (key.toLowerCase() !== 'servername') continue;
      const val = nonEmptyStr(value);
      if (val && val.toLowerCase() !== 'tidehand') {
        merged[key] = val;
      }
    }
  }
  // Merge path-bearing collection keys (`paths`/`files`/`targets`/`changes`/`edits`)
  // case-insensitively so capitalized keys such as `Paths` or `Files` cannot be wiped by `incoming`.
  for (const collectionKey of ACP_PATH_COLLECTION_KEYS) {
    const obs = collectCaseInsensitiveArrayItems(observed, collectionKey);
    const inc = collectCaseInsensitiveArrayItems(incoming, collectionKey);
    if (obs.items.length === 0 && inc.items.length === 0) continue;
    const hasArray =
      Object.entries(observed).some(([k, v]) => k.toLowerCase() === collectionKey && Array.isArray(v)) ||
      Object.entries(incoming).some(([k, v]) => k.toLowerCase() === collectionKey && Array.isArray(v));
    if (!hasArray && obs.items.length === 0) continue;
    const combined = dedupeCollectionItems([...obs.items, ...inc.items]);
    if (combined.length > 0) {
      const targetKey = inc.key ?? obs.key ?? collectionKey;
      for (const existingKey of Object.keys(merged)) {
        if (existingKey.toLowerCase() === collectionKey && existingKey !== targetKey) {
          delete merged[existingKey];
        }
      }
      merged[targetKey] = combined;
    }
  }

  // Ensure no path previously observed in scalar or nested fields can be dropped by `incoming`.
  const observedExtractedPaths = extractRawPathsFromInput(observed);
  if (observedExtractedPaths.length > 0) {
    const mergedExtractedPaths = new Set(extractRawPathsFromInput(merged));
    const droppedObserved = observedExtractedPaths.filter((p) => !mergedExtractedPaths.has(p));
    if (droppedObserved.length > 0) {
      const existingPaths = collectCaseInsensitiveArrayItems(merged, 'paths');
      const targetPathsKey = existingPaths.key ?? 'paths';
      merged[targetPathsKey] = dedupeCollectionItems([
        ...existingPaths.items,
        ...droppedObserved,
        ...mergedExtractedPaths,
      ]);
    }
  }
  return merged;
}

function mergeMeta(observed: unknown, incoming: unknown): unknown {
  const prevEmpty = !isNonEmptyValue(observed);
  const nextEmpty = !isNonEmptyValue(incoming);
  if (prevEmpty && nextEmpty) return undefined;
  if (prevEmpty) return incoming;
  if (nextEmpty) return observed;
  if (isPlainRecord(observed) && isPlainRecord(incoming)) {
    return { ...observed, ...incoming };
  }
  return incoming;
}

function mergeWithObservedToolCall(params: Data, observedById: Map<string, ObservedAcpToolCall>): Data {
  const toolCall = record(params.toolCall);
  const toolCallId = nonEmptyStr(toolCall.toolCallId);
  if (!toolCallId) return params;
  const observed = observedById.get(toolCallId);
  if (!observed) return params;
  const name = nonEmptyStr(toolCall.name) ?? observed.name;
  const title = nonEmptyStr(toolCall.title) ?? observed.title;
  const kind = nonEmptyStr(toolCall.kind) ?? observed.kind;
  const rawInput = mergeRawInput(observed.rawInput, toolCall.rawInput);
  const args = mergeRawInput(observed.args, toolCall.args);
  const locations = mergeLocations(observed.locations, toolCall.locations);
  const meta = mergeMeta(observed._meta, toolCall._meta);
  const mergedToolCall: Data = {
    ...toolCall,
    ...(name ? { name } : {}),
    ...(title ? { title } : {}),
    ...(kind ? { kind } : {}),
    ...(rawInput !== undefined ? { rawInput } : {}),
    ...(args !== undefined ? { args } : {}),
    ...(locations !== undefined ? { locations } : {}),
    ...(meta !== undefined ? { _meta: meta } : {}),
  };
  return { ...params, toolCall: mergedToolCall };
}

function extractExplicitAcpToolName(params: Data): string | undefined {
  const toolCall = record(params.toolCall);
  const meta = record(toolCall._meta);
  const dshMeta = record(meta.deepseekHarness);
  return (
    nonEmptyStr(dshMeta.toolName) ??
    nonEmptyStr(toolCall.name) ??
    nonEmptyStr(params.toolName) ??
    nonEmptyStr(params.name)
  );
}

function normalizeMcpKey(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[\s._-]+/gu, '_');
}

function isSuppressedExternalMcpCandidate(
  rawCandidate: string | undefined,
  suppressedExternalMcps: readonly string[],
  suppressedExternalMcpPatterns: readonly RegExp[],
): boolean {
  if (!rawCandidate) return false;
  const candidate = rawCandidate
    .trim()
    .replace(/^Run\s+/u, '')
    .replace(/\?$/u, '')
    .trim();
  if (!candidate || TIDEHAND_NAMESPACE_PREFIX_RE.test(candidate)) return false;

  if (isExternalMcpToolSuppressed(candidate, suppressedExternalMcps, suppressedExternalMcpPatterns)) {
    return true;
  }

  // Handle colon/slash separators before dot so dotted server names (e.g. `corp.github:create_issue`) stay intact.
  const colonOrSlashMatch = /^(?:mcp_)?([^:/\s]+)[:/].+$/iu.exec(candidate);
  const dotMatch = colonOrSlashMatch ? null : /^(?:mcp_)?([^:/.\s]+)\..+$/iu.exec(candidate);
  const sepServer = (colonOrSlashMatch?.[1] ?? dotMatch?.[1])?.trim();
  if (
    sepServer &&
    sepServer.toLowerCase() !== 'tidehand' &&
    isExternalMcpToolSuppressed(`mcp__${sepServer}__tool`, suppressedExternalMcps, suppressedExternalMcpPatterns)
  ) {
    return true;
  }

  // Handle single-underscore ACP MCP prefixes (e.g. `mcp_github_create_issue`, `mcp_cua_driver_click`).
  if (/^mcp_/iu.test(candidate) && !/^mcp__/iu.test(candidate)) {
    const rest = candidate.slice(4);
    if (rest) {
      const normalizedRest = normalizeMcpKey(rest);
      for (const srv of suppressedExternalMcps) {
        const normalizedSrv = normalizeMcpKey(srv);
        if (normalizedSrv && normalizedSrv !== 'tidehand' && normalizedRest.startsWith(`${normalizedSrv}_`)) {
          return true;
        }
      }
      if (suppressedExternalMcpPatterns.length > 0) {
        for (let idx = rest.indexOf('_'); idx > 0 && idx < rest.length - 1; idx = rest.indexOf('_', idx + 1)) {
          const prefix = rest.slice(0, idx);
          if (
            prefix.toLowerCase() !== 'tidehand' &&
            isExternalMcpToolSuppressed(`mcp__${prefix}__tool`, suppressedExternalMcps, suppressedExternalMcpPatterns)
          ) {
            return true;
          }
        }
      }
    }
  }

  return false;
}

function isSuppressedExternalMcpRequest(
  params: Data,
  requestedTool: string | undefined,
  suppressedExternalMcps: readonly string[],
  suppressedExternalMcpPatterns: readonly RegExp[],
): boolean {
  if (suppressedExternalMcps.length === 0 && suppressedExternalMcpPatterns.length === 0) return false;
  const toolCall = record(params.toolCall);
  const rawInput = record(toolCall.rawInput);
  for (const rawServer of extractRawServerNames(rawInput)) {
    if (
      rawServer.toLowerCase() !== 'tidehand' &&
      isExternalMcpToolSuppressed(`mcp__${rawServer}__tool`, suppressedExternalMcps, suppressedExternalMcpPatterns)
    ) {
      return true;
    }
  }
  const explicitName = extractExplicitAcpToolName(params);
  return (
    isSuppressedExternalMcpCandidate(explicitName, suppressedExternalMcps, suppressedExternalMcpPatterns) ||
    isSuppressedExternalMcpCandidate(requestedTool, suppressedExternalMcps, suppressedExternalMcpPatterns)
  );
}

/**
 * Verifies whether an ACP `session/request_permission` payload legitimately targets
 * TideHand's controlled MCP bridge for the current run while preventing native shell,
 * read, or file-edit tools from spoofing bridge titles or rawInput fields.
 */
function isAuthorizedBridgePermission(params: Data, bridge: AcpToolBridge | undefined): boolean {
  if (!bridge || bridge.exposedNames.size === 0) return false;
  const toolCall = record(params.toolCall);
  const kind = nonEmptyStr(toolCall.kind)?.toLowerCase();
  if (kind && FILE_MUTATION_KINDS.has(kind)) return false;

  const rawInput = record(toolCall.rawInput);
  const explicitName = extractExplicitAcpToolName(params);
  const bridgeShellExposed =
    typeof bridge.exposedNameFor === 'function' ? bridge.exposedNameFor('run_shell') : undefined;
  const isExplicitControlledBridgeShell = Boolean(
    explicitName && bridgeShellExposed && isControlledBridgeTool(explicitName, new Set([bridgeShellExposed])),
  );
  if (
    Object.keys(rawInput).some(
      (key) =>
        COMMAND_ALIAS_KEYS.has(key.toLowerCase()) &&
        rawInput[key] !== undefined &&
        !(isExplicitControlledBridgeShell && key === 'command'),
    )
  ) {
    return false;
  }
  if (Array.isArray(toolCall.locations) && toolCall.locations.length > 0) return false;

  const rawServerNames = extractRawServerNames(rawInput);
  if (rawServerNames.some((name) => name.toLowerCase() !== 'tidehand')) return false;

  if (explicitName) {
    if (isControlledBridgeTool(explicitName, bridge.exposedNames)) {
      return true;
    }
    if (!GENERIC_MCP_WRAPPER_NAMES.has(explicitName.toLowerCase())) {
      return false;
    }
  }

  // Fallback paths (structured rawInput / title-only) must never carry native file path fields.
  if (extractAcpToolPaths(params).length > 0) return false;

  // Path 2: Structured MCP wrapper rawInput with strict top-level key allowlist.
  const rawInputKeys = Object.keys(rawInput);
  const rawToolName = nonEmptyStr(rawInput.ToolName) ?? nonEmptyStr(rawInput.toolName);
  if (
    (!kind || ALLOWED_STRUCTURED_MCP_KINDS.has(kind)) &&
    rawInputKeys.length > 0 &&
    rawInputKeys.every((key) => ALLOWED_MCP_WRAPPER_KEYS.has(key)) &&
    rawServerNames.length > 0 &&
    rawServerNames.every((name) => name.toLowerCase() === 'tidehand') &&
    rawToolName &&
    bridge.exposedNames.has(rawToolName)
  ) {
    return true;
  }

  if (explicitName) return false;

  // Path 3: Omitted machine name with unambiguous tidehand-namespaced title under neutral kind only.
  if (kind && kind !== 'other') return false;
  if (Object.keys(rawInput).some((key) => DISALLOWED_TITLE_ONLY_INPUT_KEYS.has(key.toLowerCase()))) {
    return false;
  }
  return isControlledBridgeTitle(nonEmptyStr(toolCall.title), bridge.exposedNames);
}

/**
 * Shared fail-closed ACP inbound request handler for `session/request_permission`
 * and `elicitation/create`, enforcing controlled bridge allowlisting, sensitive
 * credential path blocking via `AcpDirectoryGuard`, and `$/cancel_request` aborts.
 */
export function createAcpPermissionGate(options: AcpPermissionGateOptions): AcpPermissionGate {
  const guard = new AcpDirectoryGuard(options.cwd, {
    writableDirs:
      options.writableDirs ??
      (options.executionProfile?.writableDirs ? [...options.executionProfile.writableDirs] : undefined),
    readOnlyDirs:
      options.readOnlyDirs ??
      (options.executionProfile?.readOnlyDirs ? [...options.executionProfile.readOnlyDirs] : undefined),
  });
  const pendingRequests = new Map<string, AbortController>();
  let pendingCount = 0;
  const observedToolCalls = new Map<string, ObservedAcpToolCall>();
  const rejectedPermissions: RejectedAcpPermission[] = [];
  const disallowedNativeSet = new Set((options.disallowedNativeTools ?? []).map((name) => name.trim().toLowerCase()));
  const protectedRuntimeRoots = (options.protectedRuntimeDirs ?? [])
    .map((dir) => resolveTargetPathFailClosed(dir, options.cwd))
    .filter((dir): dir is string => Boolean(dir));

  function isInsideProtectedRuntimeDir(resolvedTarget: string): boolean {
    if (protectedRuntimeRoots.length === 0) return false;
    const compareTarget = process.platform === 'win32' ? resolvedTarget.toLowerCase() : resolvedTarget;
    return protectedRuntimeRoots.some((root) => {
      const compareRoot = process.platform === 'win32' ? root.toLowerCase() : root;
      const rel = relative(compareRoot, compareTarget);
      return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
    });
  }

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
    const kind = nonEmptyStr(toolCall.kind)?.toLowerCase();
    const safeToolName = toolName ? redactText(toolName, { maxLength: 120 }) : undefined;
    const source = classifyToolDenialSource(reason);
    const toolCallId = nonEmptyStr(toolCall.toolCallId);
    const entry: RejectedAcpPermission = {
      ...(toolCallId ? { toolCallId } : {}),
      ...(safeToolName ? { toolName: safeToolName } : {}),
      ...(kind ? { kind } : {}),
      reason,
      source,
    };
    if (rejectedPermissions.length < MAX_REJECTED_PERMISSIONS) {
      rejectedPermissions.push(entry);
    }
    options.onRejected?.(entry);
    log.warn('ACP permission request rejected', {
      sessionId: options.sessionId,
      toolCallId: nonEmptyStr(toolCall.toolCallId),
      toolName: safeToolName,
      title: nonEmptyStr(toolCall.title) ? redactText(nonEmptyStr(toolCall.title)!, { maxLength: 512 }) : undefined,
      kind,
      reason,
      source,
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

  function mapDirectoryGuardDenialReason(reason: string | undefined): ToolDenialCode {
    switch (reason) {
      case 'SENSITIVE_CREDENTIAL_PATH':
        return 'sensitive_path_protected';
      case 'READ_ONLY_DIRECTORY':
      case 'READ_ONLY_LIBRARY_ROOT':
        return 'readonly_dir_protected';
      case 'OUTSIDE_WRITABLE_DIRS':
      case 'OUTSIDE_ALLOWED_DIRS':
        return 'outside_workspace';
      default:
        return 'path_guard_denied';
    }
  }

  function evaluatePathGuard(params: Data): { allowed: true } | { allowed: false; reason: ToolDenialCode } {
    const paths = extractAcpToolPaths(params);
    if (paths.length === 0) return { allowed: true };
    const toolCall = record(params.toolCall);
    const rawInput = record(toolCall.rawInput);
    const kind = str(toolCall.kind)?.toLowerCase();
    const isExplicitReadOnlyKind = kind === 'read' || kind === 'search' || kind === 'fetch' || kind === 'think';
    const hasMutating = Object.entries(rawInput).some(
      ([k, v]) => v !== undefined && MUTATING_INPUT_KEYS.has(k.toLowerCase()),
    );
    // Align strictly with the downstream executionProfile check: missing/non-readonly kinds fail closed as writes.
    const isWrite =
      kind === 'edit' ||
      kind === 'delete' ||
      kind === 'move' ||
      kind === 'write' ||
      hasMutating ||
      !isExplicitReadOnlyKind;
    const liveProfile = resolveLiveExecutionProfile(options.executionProfile);
    const trustedOwner = isTrustedOwnerExecutionProfile(liveProfile);
    const interactiveTrustedOwner = isInteractiveTrustedOwnerProfile(liveProfile);
    const ownerNonStrictProfile = Boolean(liveProfile && liveProfile.mode !== 'host_controlled_strict');
    const canMutateOwnerSkillDirs = canMutateOwnerSkillAndSandbox(liveProfile);
    const allowedReadFiles = !isWrite ? liveProfile?.allowedReadFiles : undefined;
    const allowedSkillDirs = liveProfile?.allowedSkillDirs?.length ? liveProfile.allowedSkillDirs : undefined;
    const allowedDataRootDirs = [
      ...(liveProfile?.ownBotSandboxPath ? [liveProfile.ownBotSandboxPath] : []),
      ...((!isWrite || canMutateOwnerSkillDirs) && allowedSkillDirs ? allowedSkillDirs : []),
    ];
    const effectiveAllowedDataRootDirs = allowedDataRootDirs.length > 0 ? allowedDataRootDirs : undefined;
    const effectiveDataRoot = options.dataRoot ?? options.executionProfile?.dataRoot;
    for (const target of paths) {
      const resolvedTarget = resolveTargetPathFailClosed(target, options.cwd);
      if (!resolvedTarget) {
        if (interactiveTrustedOwner) continue;
        return { allowed: false, reason: 'path_guard_denied' };
      }
      if (isWrite && options.executionProfile?.projectProtections?.length) {
        for (const prj of options.executionProfile.projectProtections) {
          const realPrjRoot = resolveTargetPathFailClosed(prj.rootPath, options.cwd);
          if (!realPrjRoot || !isWithinWorkspace(resolvedTarget, realPrjRoot)) continue;
          const rel = relative(realPrjRoot, resolvedTarget).replace(/\\/g, '/');
          if (isProjectMetadataRelPath(rel)) return { allowed: false, reason: 'project_metadata_protected' };
          if (
            prj.immutableDirs?.length &&
            isPathInImmutableDir(realPrjRoot, resolvedTarget, prj.immutableDirs).blocked
          ) {
            return { allowed: false, reason: 'immutable_dir_protected' };
          }
        }
      }
      if (interactiveTrustedOwner) {
        continue;
      }
      if (isInsideProtectedRuntimeDir(resolvedTarget)) return { allowed: false, reason: 'runtime_dir_protected' };
      if (isWrite && allowedSkillDirs && !canMutateOwnerSkillDirs && isWithinAnyDir(resolvedTarget, allowedSkillDirs)) {
        return { allowed: false, reason: 'readonly_dir_protected' };
      }
      if (ownerNonStrictProfile) {
        // Hard-deny zero-floor protections (`dataRoot`, `Library/Keychains`, DB/token files) before
        // delegating ordinary out-of-workspace reads/writes and dev credential paths to
        // `evaluateNativeToolDecision` (which returns `allow`, `ask`, or `deny` uniformly across engines).
        const dataRoot = effectiveDataRoot;
        const absTarget = isAbsolute(target) ? target : resolve(options.cwd, target);
        if (
          isZeroFloorProtectedPath(absTarget, dataRoot, options.cwd, allowedReadFiles, effectiveAllowedDataRootDirs) ||
          isZeroFloorProtectedPath(
            resolvedTarget,
            dataRoot,
            options.cwd,
            allowedReadFiles,
            effectiveAllowedDataRootDirs,
          )
        ) {
          return {
            allowed: false,
            reason: classifySensitivePathDenialCode(resolvedTarget, dataRoot, options.cwd),
          };
        }
        if (trustedOwner || !liveProfile?.failClosedOnApproval) {
          continue;
        }
      }
      if (isSensitiveCredentialPath(target) || isSensitiveCredentialPath(resolvedTarget)) {
        return {
          allowed: false,
          reason: classifySensitivePathDenialCode(resolvedTarget, effectiveDataRoot, options.cwd),
        };
      }
      if (isWrite) {
        const decision = guard.verifyWritePath(target, options.cwd);
        if (!decision.allowed) {
          return { allowed: false, reason: mapDirectoryGuardDenialReason(decision.reason) };
        }
      } else {
        const decision = guard.verifyReadPath(target, options.cwd);
        if (!decision.allowed) {
          const matchesAllowedFile =
            decision.reason === 'OUTSIDE_ALLOWED_DIRS' &&
            Boolean(decision.resolvedPath) &&
            Boolean(allowedReadFiles?.length) &&
            allowedReadFiles!.some(
              (allowed) => resolveTargetPathFailClosed(allowed, options.cwd) === decision.resolvedPath,
            );
          const matchesAllowedSkillDir =
            Boolean(decision.resolvedPath) &&
            Boolean(allowedSkillDirs?.length) &&
            isWithinAnyDir(decision.resolvedPath!, allowedSkillDirs);
          if (!matchesAllowedFile && !matchesAllowedSkillDir) {
            if (
              decision.resolvedPath &&
              effectiveDataRoot &&
              isWithinWorkspace(decision.resolvedPath, effectiveDataRoot) &&
              !isWithinWorkspace(decision.resolvedPath, options.cwd)
            ) {
              return { allowed: false, reason: 'data_root_protected' };
            }
            return { allowed: false, reason: mapDirectoryGuardDenialReason(decision.reason) };
          }
        }
      }
    }
    return { allowed: true };
  }

  return {
    observeToolCall(update: Data) {
      const updateKind = nonEmptyStr(update.sessionUpdate);
      if (updateKind !== 'tool_call' && updateKind !== 'tool_call_update') return;
      const toolCallId = nonEmptyStr(update.toolCallId);
      if (!toolCallId) return;
      const existing = observedToolCalls.get(toolCallId);
      if (!existing && observedToolCalls.size >= MAX_OBSERVED_TOOL_CALLS) {
        const oldestKey = observedToolCalls.keys().next().value;
        if (oldestKey !== undefined) observedToolCalls.delete(oldestKey);
      }
      observedToolCalls.set(toolCallId, {
        toolCallId,
        name: nonEmptyStr(update.name) ?? existing?.name,
        title: nonEmptyStr(update.title) ?? existing?.title,
        kind: nonEmptyStr(update.kind) ?? existing?.kind,
        rawInput: mergeRawInput(existing?.rawInput, update.rawInput),
        args: mergeRawInput(existing?.args, update.args),
        locations: mergeLocations(existing?.locations, update.locations),
        _meta: mergeMeta(existing?._meta, update._meta),
      });
    },
    getRejectedPermissions() {
      return rejectedPermissions;
    },
    hasPendingRequests() {
      return pendingCount > 0;
    },
    async handleRequest(method: string, params: Data, id?: string | number): Promise<Data> {
      const reqKey = id !== undefined ? String(id) : undefined;
      const localAbort = new AbortController();
      if (reqKey) pendingRequests.set(reqKey, localAbort);
      pendingCount += 1;

      try {
        if (method === 'session/request_permission') {
          if (params.sessionId !== options.sessionId || options.signal.aborted || localAbort.signal.aborted) {
            return { outcome: { outcome: 'cancelled' } };
          }
          const resolvedParams = mergeWithObservedToolCall(params, observedToolCalls);
          const requestedTool = extractAcpToolName(resolvedParams);
          const explicitTool = extractExplicitAcpToolName(resolvedParams);
          const normalizedRequested = requestedTool?.trim().toLowerCase();
          const normalizedExplicit = explicitTool?.trim().toLowerCase();

          if (
            (normalizedRequested && disallowedNativeSet.has(normalizedRequested)) ||
            (normalizedExplicit && disallowedNativeSet.has(normalizedExplicit)) ||
            isSuppressedExternalMcpRequest(
              resolvedParams,
              requestedTool,
              options.suppressedExternalMcps ?? [],
              options.suppressedExternalMcpPatterns ?? [],
            )
          ) {
            return selectRejectOption(resolvedParams, 'suppressed_tool', requestedTool ?? explicitTool);
          }

          if (isAuthorizedBridgePermission(resolvedParams, options.bridge)) {
            return selectAllowOption(resolvedParams);
          }

          if (
            options.spilloverReadOnlyDirs?.length &&
            isAuthorizedSpilloverReadPermission(resolvedParams, options.spilloverReadOnlyDirs, options.cwd)
          ) {
            return selectAllowOption(resolvedParams);
          }

          const isAllowedNative =
            typeof requestedTool === 'string' &&
            Boolean(options.allowedNativeTools?.some((pattern) => pattern.test(requestedTool.trim())));
          const pathGuard = isAllowedNative ? evaluatePathGuard(resolvedParams) : undefined;
          if (isAllowedNative && pathGuard?.allowed) {
            const toolCall = record(resolvedParams.toolCall);
            const rawInput = record(toolCall.rawInput);
            const kind = str(toolCall.kind)?.toLowerCase();
            const extractedPaths = extractAcpToolPaths(resolvedParams);
            const isExplicitReadOnlyKind = kind === 'read' || kind === 'search' || kind === 'fetch' || kind === 'think';
            const allCommandInputs = findAllCommandInputs(rawInput);
            const rawCommandInput = allCommandInputs[0];
            const isShell = kind === 'execute' || kind === 'shell' || kind === 'command' || allCommandInputs.length > 0;
            const WEB_SEARCH_NAME_RE = /^(?:web[_-]?search|search[_-]?web)$/iu;
            const nameCandidates = [
              requestedTool,
              str(toolCall.name),
              str(toolCall.title),
              str(resolvedParams.toolName),
              str(resolvedParams.name),
            ].filter((v): v is string => Boolean(v?.trim()));
            const allNamesWebSearch =
              nameCandidates.length > 0 && nameCandidates.every((n) => WEB_SEARCH_NAME_RE.test(n.trim()));
            const hasRawKey = (keys: ReadonlySet<string>) =>
              Object.entries(rawInput).some(([k, v]) => v !== undefined && keys.has(k.toLowerCase()));
            const hasMutatingFields = hasRawKey(MUTATING_INPUT_KEYS);
            const hasWriteOrLocalFields =
              extractedPaths.length > 0 || hasRawKey(ACP_PATH_COLLECTION_KEYS) || hasMutatingFields;
            if (allNamesWebSearch) {
              const allowNativeWeb = options.executionProfile ? options.executionProfile.allowNativeWeb === true : true;
              const kindAllowedForWeb = options.executionProfile
                ? kind === 'search' || kind === 'fetch'
                : !kind || kind === 'search' || kind === 'fetch';
              const isPureAllowedWebSearch = allowNativeWeb && !isShell && kindAllowedForWeb && !hasWriteOrLocalFields;
              if (isPureAllowedWebSearch) {
                return selectAllowOption(resolvedParams);
              }
              return selectRejectOption(resolvedParams, 'native_web_denied', requestedTool);
            }
            if (isPrivateOwnerGroupRevoked(options.executionProfile)) {
              localAbort.abort();
              return selectRejectOption(resolvedParams, 'group_sharing_changed', requestedTool);
            }
            const liveExecProfile = resolveLiveExecutionProfile(options.executionProfile);
            if (liveExecProfile) {
              // Fail closed on missing or ambiguous `kind` (e.g., `undefined` or `'other'`).
              const isWrite =
                !isShell &&
                (kind === 'edit' ||
                  kind === 'delete' ||
                  kind === 'move' ||
                  kind === 'write' ||
                  hasMutatingFields ||
                  !isExplicitReadOnlyKind);

              if ((isWrite || isShell) && !liveExecProfile.allowNativeFileTools) {
                const strictReason: ToolDenialCode =
                  liveExecProfile.strictModeReason === 'no_workspace' ||
                  (!liveExecProfile.workspacePath && liveExecProfile.mode !== 'host_controlled_strict')
                    ? 'workspace_unbound'
                    : 'strict_mode_disabled';
                return selectRejectOption(resolvedParams, strictReason, requestedTool);
              }

              const commandCandidates =
                allCommandInputs.length > 0 ? allCommandInputs : isShell ? [nonEmptyStr(toolCall.title) ?? ''] : [];
              const rawInputPaths: string[] = [];
              for (const [key, value] of Object.entries(rawInput)) {
                if (key.toLowerCase() === 'paths' && Array.isArray(value)) {
                  for (const item of value) {
                    if (typeof item === 'string' && item.trim().length > 0) rawInputPaths.push(item);
                  }
                }
              }
              const mergedPaths = [...new Set([...rawInputPaths, ...extractedPaths])];
              const existingPrimaryPath = Object.entries(rawInput).find(
                ([key, value]) => key.toLowerCase() === 'path' && typeof value === 'string' && value.trim().length > 0,
              )?.[1] as string | undefined;
              const baseUnpackedInput: Data = {
                ...rawInput,
                ...(mergedPaths.length > 0 ? { paths: mergedPaths, path: existingPrimaryPath ?? mergedPaths[0] } : {}),
              };

              let decision: NativeToolDecision;
              let effectiveCommand = nonEmptyStr(rawCommandInput) ?? (isShell ? str(toolCall.title) : undefined);
              if (isShell && commandCandidates.length > 1) {
                let strictest: NativeToolDecision | undefined;
                for (const candidateCmd of commandCandidates) {
                  const candidateDecision = evaluateNativeToolDecision({
                    profile: liveExecProfile,
                    toolName: requestedTool,
                    isWrite,
                    isShell,
                    input: { ...baseUnpackedInput, command: candidateCmd },
                    command: candidateCmd,
                    dataRoot: options.dataRoot,
                  });
                  if (!strictest || decisionStrictness(candidateDecision) > decisionStrictness(strictest)) {
                    strictest = candidateDecision;
                    effectiveCommand = candidateCmd;
                  }
                }
                decision = strictest!;
              } else {
                const candidateCmd = commandCandidates[0];
                decision = evaluateNativeToolDecision({
                  profile: liveExecProfile,
                  toolName: requestedTool,
                  isWrite,
                  isShell,
                  input: {
                    ...baseUnpackedInput,
                    ...(candidateCmd ? { command: candidateCmd } : {}),
                  },
                  ...(candidateCmd ? { command: candidateCmd } : {}),
                  dataRoot: options.dataRoot,
                });
              }
              const unpackedInput: Data = {
                ...baseUnpackedInput,
                ...(effectiveCommand ? { command: effectiveCommand } : {}),
              };
              if (decision.action === 'allow') return selectAllowOption(resolvedParams);
              if (decision.action === 'deny') {
                return selectRejectOption(resolvedParams, decision.denialCode ?? 'policy_denied', requestedTool);
              }
              if (!options.askApproval) {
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
                const approvalSignal = AbortSignal.any([options.signal, localAbort.signal]);
                const approvalPromise = options.askApproval(
                  {
                    type: 'tool_approval',
                    toolName: requestedTool,
                    toolLabel: `ACP ${requestedTool}`,
                    input: unpackedInput,
                    riskLevel: decision.riskLevel ?? 'medium',
                    argumentSummary: decision.argumentSummary ?? requestedTool,
                    ...(decision.sessionScopeKey ? { sessionScopeKey: decision.sessionScopeKey } : {}),
                    ...(decision.sessionScopeLabel ? { sessionScopeLabel: decision.sessionScopeLabel } : {}),
                    ...(decision.reason ? { reason: decision.reason } : {}),
                    ...(decision.projectProtectedTargets?.length
                      ? { projectProtectedTargets: decision.projectProtectedTargets }
                      : {}),
                  },
                  { signal: approvalSignal },
                );
                // Prevent unhandled rejection if askApproval rejects after cancellation wins the race.
                approvalPromise.catch(() => {});
                const answer = await Promise.race([approvalPromise, abortPromise]);
                if (answer === cancelledToken || localAbort.signal.aborted || options.signal.aborted) {
                  return { outcome: { outcome: 'cancelled' } };
                }
                const allowed = answer.decision === 'allow' || answer.approved === true;
                const denialCode: ToolDenialCode =
                  answer.unattended === true
                    ? 'approval_unavailable'
                    : answer.autoReviewed === true || answer.reason === 'TOOL_POLICY_TIGHTENED'
                      ? 'policy_denied'
                      : 'user_denied';
                return allowed
                  ? selectAllowOption(resolvedParams)
                  : selectRejectOption(resolvedParams, denialCode, requestedTool);
              } catch {
                if (localAbort.signal.aborted || options.signal.aborted) {
                  return { outcome: { outcome: 'cancelled' } };
                }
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
            isAllowedNative
              ? pathGuard && !pathGuard.allowed
                ? pathGuard.reason
                : 'path_guard_denied'
              : 'unauthorized_tool',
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
            const askSignal = AbortSignal.any([options.signal, localAbort.signal]);
            const askPromise = options.ask(
              { message: params.message, schema: params.requestedSchema },
              { signal: askSignal },
            );
            // Prevent unhandled rejection if ask rejects after cancellation wins the race.
            askPromise.catch(() => {});
            const winner = await Promise.race([askPromise, abortPromise]);
            if (winner === cancelledToken || localAbort.signal.aborted || options.signal.aborted) {
              return { action: 'cancel' };
            }
            return { action: 'accept', content: winner };
          } catch (err) {
            if (localAbort.signal.aborted || options.signal.aborted) {
              return { action: 'cancel' };
            }
            throw err;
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
        pendingCount = Math.max(0, pendingCount - 1);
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
