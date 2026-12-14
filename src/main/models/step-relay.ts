import type { Data, PromptMessage } from '../../shared/host';
import { computeHandoffCharBudget } from './dispatch-diagnostics';
import { redactHandoffText } from './dispatch-overflow';

export const MAX_STEP_RELAY_FALLBACKS = 1;

const STEP_RELAY_ELIGIBLE_CODES = new Set([
  'MODEL_TOOL_LOOP_DETECTED',
  'MODEL_PROVIDER_FAILED',
  'MODEL_UPSTREAM_TEMPORARY',
  'MODEL_STREAM_INTERRUPTED',
  'MODEL_PROTOCOL_TIMEOUT',
  'MODEL_TURN_STALL_TIMEOUT',
  'MODEL_RATE_LIMITED',
  'MODEL_PAYMENT_REQUIRED',
  'MODEL_QUOTA_EXHAUSTED',
  'MODEL_OUTPUT_TRUNCATED',
  'MODEL_CONTENT_FILTERED',
]);

export interface StepRelayToolRecord {
  readonly stepSeq: number;
  readonly id: string;
  readonly name: string;
  readonly logicalName: string;
  readonly arguments: Data;
  readonly resultSummary: string;
  readonly isError: boolean;
  readonly mutatingConfirmed: boolean;
}

export interface StepRelaySnapshot {
  readonly records: readonly StepRelayToolRecord[];
  readonly confirmedMutations: readonly string[];
  readonly exchangeCount: number;
}

const relayByError = new WeakMap<object, StepRelaySnapshot>();

/**
 * Attaches an ephemeral mid-turn step-relay snapshot to an error instance so
 * `dispatch.ts` can hand off completed steps without leaking telemetry into
 * persisted `errorDetail` records.
 */
export function attachStepRelaySnapshot(error: unknown, snapshot: StepRelaySnapshot | undefined): void {
  if (!snapshot || snapshot.records.length === 0) return;
  if (error && (typeof error === 'object' || typeof error === 'function')) {
    relayByError.set(error as object, snapshot);
  }
}

export function readStepRelaySnapshot(error: unknown): StepRelaySnapshot | undefined {
  if (!error || (typeof error !== 'object' && typeof error !== 'function')) return undefined;
  return relayByError.get(error as object);
}

export function isStepRelayEligibleCutoffCode(code: string): boolean {
  return STEP_RELAY_ELIGIBLE_CODES.has(code);
}

function compactScalar(value: unknown, maxLen: number): string {
  let raw: string;
  if (typeof value === 'string') {
    raw = value;
  } else {
    try {
      raw = JSON.stringify(value) ?? '';
    } catch {
      raw = String(value);
    }
  }
  const redacted = redactHandoffText(raw).replace(/\s+/gu, ' ').trim();
  if (redacted.length <= maxLen) return redacted;
  return `${redacted.slice(0, Math.max(0, maxLen - 3))}...`;
}

export function summarizeRelayToolResult(result: unknown, isError: boolean): string {
  const maxLen = isError ? 480 : 1_100;
  return compactScalar(result, maxLen);
}

function formatCompactArgs(args: Data, maxLen = 280): string {
  const keys = Object.keys(args);
  if (keys.length === 0) return '{}';
  return compactScalar(args, maxLen);
}

export function buildStepRelaySnapshot(records: readonly StepRelayToolRecord[]): StepRelaySnapshot | undefined {
  if (records.length === 0) return undefined;
  const confirmedMutations: string[] = [];
  const seenSteps = new Set<number>();
  for (const rec of records) {
    seenSteps.add(rec.stepSeq);
    if (!rec.mutatingConfirmed) continue;
    const argsHint = formatCompactArgs(rec.arguments, 180);
    const resultHint = compactScalar(rec.resultSummary, 160);
    confirmedMutations.push(
      `- ${rec.logicalName} (call ${rec.id}): args=${argsHint}${resultHint ? ` -> ${resultHint}` : ''}`,
    );
  }
  return {
    records: [...records],
    confirmedMutations,
    exchangeCount: Math.max(1, seenSteps.size),
  };
}

/**
 * Builds bounded, secret-redacted continuation messages for a Pi-to-Pi mid-turn
 * step relay. Always preserves the exact ledger of confirmed mutating external
 * actions so the backup model continues remaining work without duplicating
 * already-confirmed side effects.
 */
export function buildStepRelayMessages(params: {
  baseMessages: readonly PromptMessage[];
  snapshot: StepRelaySnapshot;
  reasonCode: string;
  targetContextWindow?: number;
}): PromptMessage[] {
  const { baseMessages, snapshot, reasonCode, targetContextWindow } = params;
  const system = baseMessages.filter((item) => item.role === 'system');
  const conversation = baseMessages.filter((item) => item.role !== 'system');
  const latestInput = conversation.findLast((item) => item.role === 'user');
  const totalBudget = computeHandoffCharBudget(targetContextWindow, latestInput?.content.length ?? 0);
  const relayBudget = Math.max(2_400, Math.min(18_000, Math.floor(totalBudget * 0.55)));

  const headerLines = [
    '<step_relay_handoff>',
    `The previous model stopped mid-turn (${reasonCode}) after completing ${snapshot.records.length} tool call(s) across ${snapshot.exchangeCount} step(s).`,
    'Continue directly from where it stopped and finish the remaining work for the user request.',
    'STRICT RULE: Do NOT repeat or duplicate any confirmed external write/mutation listed below—they have already taken effect.',
  ];

  const mutationLines: string[] = [];
  if (snapshot.confirmedMutations.length > 0) {
    mutationLines.push('<completed_external_actions>');
    for (const entry of snapshot.confirmedMutations) {
      mutationLines.push(entry);
    }
    mutationLines.push('</completed_external_actions>');
  }

  const fixedChars =
    headerLines.join('\n').length + mutationLines.join('\n').length + '\n</step_relay_handoff>'.length + 128;
  let remaining = Math.max(600, relayBudget - fixedChars);

  const recentEntries: string[] = [];
  let omittedCount = 0;
  for (let idx = snapshot.records.length - 1; idx >= 0; idx -= 1) {
    const rec = snapshot.records[idx]!;
    const statusTag = rec.isError ? 'ERROR' : rec.mutatingConfirmed ? 'CONFIRMED' : 'OK';
    const argsStr = formatCompactArgs(rec.arguments, 220);
    const outStr = compactScalar(rec.resultSummary, rec.isError ? 320 : 700);
    const line = `[#${idx + 1} ${statusTag}] ${rec.logicalName}(${argsStr}) => ${outStr}`;
    if (line.length > remaining && recentEntries.length > 0) {
      omittedCount += 1;
      continue;
    }
    const bounded = line.length > remaining ? `${line.slice(0, Math.max(0, remaining - 3))}...` : line;
    recentEntries.unshift(bounded);
    remaining -= bounded.length + 1;
    if (remaining <= 120) {
      omittedCount += idx;
      break;
    }
  }

  const bodySections: string[] = [...headerLines, ...mutationLines];
  if (recentEntries.length > 0) {
    bodySections.push('<recent_tool_results>');
    if (omittedCount > 0) {
      bodySections.push(`(${omittedCount} earlier tool call(s) compacted; confirmed mutations are listed above.)`);
    }
    bodySections.push(...recentEntries);
    bodySections.push('</recent_tool_results>');
  }
  bodySections.push('</step_relay_handoff>');
  const relayBlock = bodySections.join('\n');

  const rawTurns: PromptMessage[] = [...conversation, { role: 'user', content: relayBlock }];
  const coalesced: PromptMessage[] = [];
  for (const msg of rawTurns) {
    const prev = coalesced[coalesced.length - 1];
    if (prev && prev.role === msg.role) {
      const mergedContent =
        prev.content && msg.content ? `${prev.content}\n\n${msg.content}` : prev.content || msg.content;
      const mergedParts =
        prev.parts?.length || msg.parts?.length
          ? [
              ...(prev.parts ?? (prev.content ? [{ type: 'text' as const, text: prev.content }] : [])),
              ...(msg.parts ?? (msg.content ? [{ type: 'text' as const, text: msg.content }] : [])),
            ]
          : undefined;
      coalesced[coalesced.length - 1] = {
        role: prev.role,
        content: mergedContent,
        ...(mergedParts ? { parts: mergedParts } : {}),
      };
    } else {
      coalesced.push(msg);
    }
  }
  return [...system, ...coalesced];
}
