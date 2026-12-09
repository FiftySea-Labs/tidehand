import type { Data } from '../../shared/host';
import type { OutputLimitDetails } from '../../shared/models/output-limit';
import type { ToolEffectClass } from './tool-effect';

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

const DESTRUCTIVE_TOOL_VERB_RE =
  /(?:^|[_\-:./\s])(write|edit|delete|remove|rm|create|update|patch|apply|exec|execute|run|shell|bash|terminal|commit|push|send|post|put|deploy|kill|mkdir|move|mv|rename|chmod|chown|install|uninstall)(?:$|[_\-:./\s])/iu;

function stripHarnessPrefix(toolName: string): string {
  const trimmed = toolName.trim();
  const idx = trimmed.indexOf(':');
  return idx > 0 ? trimmed.slice(idx + 1) : trimmed;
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

  const normalized = stripHarnessPrefix(raw).toLowerCase();

  if (harness === 'codex') {
    if (CODEX_READONLY_NATIVE_TOOLS.has(normalized)) return 'readonly';
    if (CODEX_EPHEMERAL_UI_NATIVE_TOOLS.has(normalized)) return 'ephemeral_ui';
    return 'external_mutation';
  }

  if (harness === 'claude') {
    if (CLAUDE_READONLY_NATIVE_TOOLS.has(normalized)) return 'readonly';
    return 'external_mutation';
  }

  // ACP: require an explicitly read-only ACP tool kind AND absence of destructive verbs.
  const acpKind = options?.acpKind?.trim().toLowerCase();
  if (acpKind && ACP_READONLY_KINDS.has(acpKind) && !DESTRUCTIVE_TOOL_VERB_RE.test(raw)) {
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
  private readonly inFlightNonReadOnly = new Set<string>();

  start(callId: string, effectClass: ToolEffectClass): void {
    this.anyToolCalled = true;
    if (effectClass === 'external_mutation') {
      this.completedExternalMutation = true;
    }
    if (effectClass !== 'readonly') {
      this.inFlightNonReadOnly.add(callId);
    }
  }

  finish(callId: string): void {
    this.inFlightNonReadOnly.delete(callId);
  }

  summary(): EffectSummary {
    return {
      anyToolCalled: this.anyToolCalled,
      completedExternalMutation: this.completedExternalMutation,
      inFlightNonReadOnlyCount: this.inFlightNonReadOnly.size,
    };
  }
}

/**
 * Appends a one-time wrap-up budget notice to a bridged tool result returned to non-Pi
 * harnesses without mutating binary payloads or breaking structured JSON schemas.
 * Returns the original value untouched when no safe text slot exists.
 */
export function appendWrapUpNoticeToToolOutput(output: unknown, note: string): unknown {
  if (!note) return output;
  if (typeof output === 'string') {
    return `${output}${note}`;
  }
  if (!output || typeof output !== 'object' || Array.isArray(output)) {
    return output;
  }
  const obj = output as Record<string, unknown>;
  if (typeof obj.content === 'string') {
    return { ...obj, content: `${obj.content}${note}` };
  }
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
        ...obj,
        content: [...obj.content, { type: 'text', text: note.trimStart() }],
      };
    }
  }
  if (typeof obj.text === 'string' && Object.keys(obj).length <= 4) {
    return { ...obj, text: `${obj.text}${note}` };
  }
  return output;
}
