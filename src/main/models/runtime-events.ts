import type { Data } from '../../shared/host';
import type { OutputLimitDetails } from '../../shared/models/output-limit';
import type { ToolEffectClass } from './tool-effect';
import type { WrapUpNudgeDecision } from './wrap-up-nudge';

export type RuntimeHarnessKind = 'pi' | 'codex' | 'claude' | 'acp';

export function resolveRuntimeHarnessKind(connection: { kind: string; executionHarness?: string }): RuntimeHarnessKind {
  if (connection.kind === 'pi') {
    if (connection.executionHarness === 'codex') return 'codex';
    if (connection.executionHarness === 'claude') return 'claude';
    return 'pi';
  }
  if (connection.kind === 'codex') return 'codex';
  if (connection.kind === 'claude') return 'claude';
  return 'acp';
}

/**
 * Normalized, read-only observation event emitted by every harness adapter
 * (`pi`, `codex`, `claude`, `acp`) and consumed uniformly by `AttemptGuards`
 * and `dispatch.ts` for stall liveness, tool-loop detection, fail-closed
 * side-effect tracking, and output-limit diagnostics.
 */
export type RuntimeObservationEvent =
  | {
      readonly kind: 'activity';
      readonly source: string;
    }
  | {
      readonly kind: 'compaction';
      readonly phase: 'start' | 'end';
      readonly reason?: string;
    }
  | {
      readonly kind: 'native_tool_start';
      readonly callId: string;
      readonly toolName: string;
      readonly input?: Data;
      readonly effectClass: ToolEffectClass;
      /** Optional isolation key (e.g. Claude `parent_tool_use_id`) for nested subagent calls. */
      readonly scopeId?: string;
      /** True when the tool originates from TideHand's own MCP/host bridge (`input.callTool`). */
      readonly isBridged?: boolean;
    }
  | {
      readonly kind: 'native_tool_end';
      readonly callId: string;
      readonly toolName?: string;
      readonly output?: unknown;
      readonly isError?: boolean;
      readonly scopeId?: string;
      readonly isBridged?: boolean;
    }
  | {
      readonly kind: 'output_limit';
      readonly details?: OutputLimitDetails;
    }
  | {
      readonly kind: 'wrap_up_nudge';
      readonly decision: WrapUpNudgeDecision;
    }
  | {
      readonly kind: 'tool_preparing';
      readonly active: boolean;
      readonly toolName?: string;
      readonly targetPath?: string;
    }
  | {
      /**
       * Signals the start of a new assistant response turn so same-turn tool calls share one contract batch.
       * - `authoritative !== false` (default): exact per-response boundary emitted on every assistant message
       *   (including tool-only turns), such as Pi and Claude `message_start`.
       * - `authoritative === false`: signal-assisted boundary (e.g. ACP thought/message transitions) that advances
       *   the active wave and enables bounded same-turn fast-burst coalescing without disabling silent-turn detection.
       */
      readonly kind: 'assistant_turn_start';
      readonly authoritative?: boolean;
    };

const CODEX_READONLY_NATIVE_TOOLS = new Set([
  'websearch',
  'web_search',
  'viewimage',
  'view_image',
  'read_file',
  'list_dir',
  'grep_files',
]);

const CODEX_EPHEMERAL_UI_NATIVE_TOOLS = new Set(['imagegeneration', 'image_generation']);

const CLAUDE_READONLY_NATIVE_TOOLS = new Set([
  'read',
  'glob',
  'grep',
  'ls',
  'websearch',
  'webfetch',
  'todoread',
  'toolsearch',
  'listmcpresourcestool',
  'readmcpresourcetool',
]);

const ACP_READONLY_KINDS = new Set(['read', 'search', 'think']);

const EXTERNAL_ACP_MCP_TOOL_RE = /^(?:mcp__|mcp_|call_mcp_tool$|mcp_tool$)/iu;

const DESTRUCTIVE_TOOL_VERB_RE =
  /(?:^|[_\-:./\s])(write|edit|replace|delete|remove|rm|create|update|patch|apply|exec|execute|run|shell|bash|terminal|commit|push|send|post|put|deploy|kill|mkdir|move|mv|rename|chmod|chown|install|uninstall)(?:$|[_\-:./\s])/iu;

function stripOwnHarnessPrefix(toolName: string, harness: Exclude<RuntimeHarnessKind, 'pi'>): string {
  const trimmed = toolName.trim();
  const prefix = `${harness}:`;
  if (trimmed.toLowerCase().startsWith(prefix)) {
    return trimmed.slice(prefix.length);
  }
  return trimmed;
}

function splitCamelCaseWords(value: string): string {
  return value.replace(/([a-z0-9])([A-Z])/gu, '$1 $2');
}

/**
 * Classifies a CLI-native tool call under a strict fail-closed policy.
 * Any unknown tool or undeclared external MCP tool defaults to `external_mutation`.
 */
export function classifyNativeToolEffect(
  harness: Exclude<RuntimeHarnessKind, 'pi'>,
  toolName: string,
  options?: {
    readonly acpKind?: string;
    readonly readOnlySafeMcpTools?: ReadonlySet<string>;
  },
): ToolEffectClass {
  const raw = toolName.trim();
  if (!raw) return 'external_mutation';

  if (options?.readOnlySafeMcpTools?.has(raw)) {
    return 'readonly';
  }

  const normalized = stripOwnHarnessPrefix(raw, harness).toLowerCase();

  if (harness === 'codex') {
    if (CODEX_READONLY_NATIVE_TOOLS.has(normalized)) return 'readonly';
    if (CODEX_EPHEMERAL_UI_NATIVE_TOOLS.has(normalized)) return 'ephemeral_ui';
    return 'external_mutation';
  }

  if (harness === 'claude') {
    if (CLAUDE_READONLY_NATIVE_TOOLS.has(normalized)) return 'readonly';
    return 'external_mutation';
  }

  // ACP: untrusted external MCP tools fail closed unless explicitly in `readOnlySafeMcpTools`.
  if (EXTERNAL_ACP_MCP_TOOL_RE.test(raw)) {
    return 'external_mutation';
  }
  // Require an explicitly read-only ACP tool kind AND absence of destructive verbs (including camelCase).
  const acpKind = options?.acpKind?.trim().toLowerCase();
  if (acpKind && ACP_READONLY_KINDS.has(acpKind) && !DESTRUCTIVE_TOOL_VERB_RE.test(splitCamelCaseWords(raw))) {
    return 'readonly';
  }
  return 'external_mutation';
}

export interface EffectSummary {
  readonly anyToolCalled: boolean;
  readonly completedExternalMutation: boolean;
  readonly inFlightNonReadOnlyCount: number;
}

/**
 * Tracks side effects across both TideHand-bridged (`input.callTool`) and CLI-native
 * tool invocations so `dispatch.ts` applies identical fail-closed `EXECUTION_UNKNOWN`
 * semantics regardless of harness.
 */
export class EffectTracker {
  private anyToolCalled = false;
  private completedExternalMutation = false;
  private readonly inFlightNonReadOnly = new Map<string, ToolEffectClass>();

  start(callId: string, effectClass: ToolEffectClass, options?: { readonly deferCommitUntilFinish?: boolean }): void {
    this.anyToolCalled = true;
    if (effectClass === 'external_mutation' && options?.deferCommitUntilFinish !== true) {
      this.completedExternalMutation = true;
    }
    if (effectClass !== 'readonly') {
      this.inFlightNonReadOnly.set(callId, effectClass);
    }
  }

  finish(callId: string, options?: { readonly unexecuted?: boolean }): void {
    const effectClass = this.inFlightNonReadOnly.get(callId);
    this.inFlightNonReadOnly.delete(callId);
    if (effectClass === 'external_mutation' && options?.unexecuted !== true) {
      this.completedExternalMutation = true;
    }
  }

  summary(): EffectSummary {
    return {
      anyToolCalled: this.anyToolCalled,
      completedExternalMutation: this.completedExternalMutation,
      inFlightNonReadOnlyCount: this.inFlightNonReadOnly.size,
    };
  }
}

function isJsonSerializedString(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return false;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

/**
 * Attaches a one-time wrap-up budget notice to a bridged tool result returned to non-Pi
 * harnesses without mutating file-content fields, binary payloads, or JSON-serialized
 * string results. Returns `{ value, applied }` so callers never burn budget silently.
 */
export function appendWrapUpNoticeToToolOutput(
  output: unknown,
  note: string,
): { readonly value: unknown; readonly applied: boolean } {
  if (!note) return { value: output, applied: false };
  if (typeof output === 'string') {
    if (isJsonSerializedString(output)) {
      return { value: output, applied: false };
    }
    return { value: `${output}${note}`, applied: true };
  }
  if (!output || typeof output !== 'object' || Array.isArray(output) || Buffer.isBuffer(output)) {
    return { value: output, applied: false };
  }
  const obj = output as Record<string, unknown>;
  if (Array.isArray(obj.content)) {
    const looksLikeTextBlocks =
      obj.content.length > 0 &&
      obj.content.every(
        (entry) =>
          entry &&
          typeof entry === 'object' &&
          !Array.isArray(entry) &&
          typeof (entry as Record<string, unknown>).type === 'string',
      );
    if (looksLikeTextBlocks) {
      return {
        value: {
          ...obj,
          content: [...obj.content, { type: 'text', text: note.trimStart() }],
        },
        applied: true,
      };
    }
  }
  // Attach a non-colliding `runtimeNotice` metadata field on plain objects so domain fields
  // such as `read_file`'s `content` or `text` are never mutated.
  if (!('runtimeNotice' in obj)) {
    return { value: { ...obj, runtimeNotice: note.trim() }, applied: true };
  }
  return { value: output, applied: false };
}
