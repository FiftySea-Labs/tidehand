/**
 * Structured, bounded `<turn-context>` delta builder used across BOT and Group Chat
 * turns to stream mid-session changes in user messages without busting KV prompt caches.
 */

export type TurnContextKind =
  | 'memory_delta'
  | 'roster_delta'
  | 'capability_delta'
  | 'workspace_instructions_delta'
  | 'delegations'
  | 'schedule_digests'
  | 'mobile_context'
  | 'group_note';

export interface TurnContextSection {
  readonly kind: TurnContextKind;
  readonly lines: readonly string[];
}

export interface ResumedTurnDeltaInput {
  /**
   * True when this resumed turn continues the same compaction / harness-epoch segment
   * whose baseline was already delivered in the initial system prompt. When false (the
   * first turn after compaction or session epoch reset), fresh state is already rendered
   * in `SystemSegments` and baseline-seeded deltas MUST be suppressed to avoid duplication.
   */
  readonly sameCompactionSegment: boolean;
  readonly memoryDeltaLines?: readonly string[];
  readonly rosterChanged?: boolean;
  readonly rosterText?: string;
  readonly capabilityDeltaLine?: string;
  readonly workspaceInstructionsDeltaLines?: readonly string[];
  readonly delegationLines?: readonly string[];
}

/**
 * Collects mid-session `<turn-context>` delta sections for a resumed turn, uniformly
 * gating all baseline-seeded deltas (`memory_delta`, `roster_delta`, `capability_delta`,
 * `workspace_instructions_delta`) on `sameCompactionSegment` so BOT and Group Chat
 * executors share identical compaction-reset semantics.
 */
export function collectResumedTurnContextSections(input: ResumedTurnDeltaInput): TurnContextSection[] {
  const sections: TurnContextSection[] = [];
  if (input.sameCompactionSegment) {
    if (input.memoryDeltaLines && input.memoryDeltaLines.length > 0) {
      sections.push({ kind: 'memory_delta', lines: input.memoryDeltaLines });
    }
    if (input.rosterChanged && input.rosterText) {
      sections.push({ kind: 'roster_delta', lines: [input.rosterText.slice(0, 1000)] });
    }
    if (input.capabilityDeltaLine) {
      sections.push({ kind: 'capability_delta', lines: [input.capabilityDeltaLine] });
    }
    if (input.workspaceInstructionsDeltaLines && input.workspaceInstructionsDeltaLines.length > 0) {
      sections.push({ kind: 'workspace_instructions_delta', lines: input.workspaceInstructionsDeltaLines });
    }
  }
  if (input.delegationLines && input.delegationLines.length > 0) {
    sections.push({ kind: 'delegations', lines: input.delegationLines });
  }
  return sections;
}

const DEFAULT_MAX_TURN_CONTEXT_CHARS = 4_000;

function escapeTurnContextLine(line: string): string {
  return line.replace(/<\/turn-context>/gi, '<\\/turn-context>');
}

export function renderTurnContextBlock(
  sections: readonly TurnContextSection[],
  maxChars = DEFAULT_MAX_TURN_CONTEXT_CHARS,
): string | undefined {
  const lines: string[] = [];
  for (const section of sections) {
    for (const line of section.lines) {
      if (line.trim().length > 0) lines.push(escapeTurnContextLine(line));
    }
  }
  if (lines.length === 0) return undefined;
  return `<turn-context>\n${lines.join('\n').slice(0, maxChars)}\n</turn-context>`;
}

export function prependTurnContext(userText: string, turnContextBlock: string | undefined): string {
  if (!turnContextBlock) return userText;
  return `${turnContextBlock}\n\n${userText}`;
}
