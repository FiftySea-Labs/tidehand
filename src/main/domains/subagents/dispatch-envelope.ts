import type { Item, Run, Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { redactOutboundText } from '../../diagnostics/redact';
import { queryAllSessionMessages } from '../../storage/indexed-queries';

export const MAX_VERBATIM_USER_PROMPT_CHARS = 2_400;

interface StoredMessageRow extends Item {
  botId: string;
  sessionId: string;
  seq: number;
  role?: string;
  text?: string;
  runId?: string;
}

function clampVerbatimText(raw: string, maxChars = MAX_VERBATIM_USER_PROMPT_CHARS): string {
  const cleaned = redactOutboundText(raw).trim();
  if (cleaned.length <= maxChars) return cleaned;
  // Preserve both opening intent and trailing constraints/details.
  const headLen = Math.floor(maxChars * 0.65);
  const tailLen = Math.max(0, maxChars - headLen - 24);
  return `${cleaned.slice(0, headLen).trimEnd()}\n… [middle omitted] …\n${cleaned.slice(cleaned.length - tailLen).trimStart()}`;
}

/**
 * Deterministically extracts the triggering user message verbatim for the parent run
 * without relying on the coordinator LLM to paraphrase or remember every constraint.
 */
export function extractParentVerbatimUserPrompt(store: Store, parentRun: Run): string | undefined {
  const directInput = parentRun.request.input;
  const messageId =
    typeof directInput?.messageId === 'string' && directInput.messageId.trim()
      ? directInput.messageId.trim()
      : undefined;

  if (messageId) {
    const stored = store.get<StoredMessageRow>(STORE_TABLES.messages, messageId);
    if (stored?.role === 'user' && typeof stored.text === 'string' && stored.text.trim()) {
      return clampVerbatimText(stored.text);
    }
  }

  // Fallback 1: raw text attached to parent run request.
  const rawRequestText =
    (typeof directInput?.text === 'string' && directInput.text.trim()) ||
    (typeof directInput?.request === 'string' && directInput.request.trim()) ||
    undefined;
  if (rawRequestText) {
    return clampVerbatimText(rawRequestText);
  }

  // Fallback 2: most recent user message on the parent session.
  const botId = parentRun.request.executor.kind === 'bot' ? parentRun.request.executor.id : undefined;
  const sessionId =
    typeof parentRun.request.target.sessionId === 'string' && parentRun.request.target.sessionId.trim()
      ? parentRun.request.target.sessionId.trim()
      : undefined;
  if (!botId || !sessionId) return undefined;

  const latestUser = queryAllSessionMessages<StoredMessageRow>(store, botId, sessionId)
    .filter((row) => row.role === 'user' && Boolean(row.text?.trim()))
    .sort((a, b) => b.seq - a.seq)[0];
  return latestUser?.text ? clampVerbatimText(latestUser.text) : undefined;
}

export interface SubagentHardConstraintsInput {
  readonly readOnlyOnly: boolean;
  readonly immutableDirs?: readonly string[];
  readonly excludedSubdirs?: readonly string[];
  readonly expectedDeliverables?: readonly string[];
  readonly hasParallelWriteSiblings?: boolean;
}

/**
 * Formats deterministic, host-enforced hard constraints injected alongside the verbatim
 * user prompt so subagents never violate project immutability or scope boundaries.
 */
export function buildSubagentHardConstraints(input: SubagentHardConstraintsInput): string[] {
  const lines: string[] = [];
  if (input.readOnlyOnly) {
    lines.push('Read-only boundary: file edits, shell mutations, and external writes are disabled.');
  }
  if (input.immutableDirs?.length) {
    lines.push(
      `Immutable original directories (strictly read-only; never edit, move, or delete): ${input.immutableDirs.join(', ')}.`,
    );
  }
  if (input.excludedSubdirs?.length) {
    lines.push(`Excluded directories (out of scope): ${input.excludedSubdirs.join(', ')}.`);
  }
  if (input.expectedDeliverables?.length) {
    lines.push(`Expected deliverable paths to produce and verify: ${input.expectedDeliverables.join(', ')}.`);
  }
  if (input.hasParallelWriteSiblings && !input.readOnlyOnly) {
    lines.push(
      'Parallel write caution: sibling subagents are active in this batch; modify only files explicitly scoped to your assigned task.',
    );
  }
  return lines;
}
