/**
 * Individual DAG step execution logic extracted from `flow-dag-runner.ts`:
 * - Upstream context & multi-edge Join assembly
 * - Per-step attachment payload injection with exact `hasImages` calculation
 * - Deterministic zero-token condition checks and LLM semantic fallbacks
 * - Approval checkpoints, BOT/Sub-Flow delegations, and typed-answer retries
 * - Cancellation detection and child-run linkage lookup
 */

import {
  evaluateFlowCheck,
  extractLastJsonObject,
  formatFlowAnswerInstructions,
  parseFlowAnswerSpec,
  parseFlowCheck,
  renderFlowTemplate,
  validateFlowAnswer,
  type FlowAnswerRecord,
  type FlowBranch,
  type FlowEdge,
  type FlowGraphStep,
  type FlowStepExecutionState,
  type FlowStepUsageSummary,
} from '../../shared/flow-graph';
import type {
  ChildRunSummary,
  Data,
  Execution,
  ExecutionResult,
  PreparedRun,
  PromptMessage,
  RunUsage,
  Store,
} from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { createSystemSegments, promptBlock, renderSystemSegments } from '../context/segments';
import { redactInlineSecrets } from '../policy/redact';
import { resolveStepAttachmentPayload, type FlowPreparedAttachments } from './flow-dag-attachments';
import { extractUsageFromResult } from './flow-dag-usage';
import { safeSliceUtf16 } from './flows/dag-checkpoint';

export type ModelStepExecutor = (execution: Execution) => Promise<ExecutionResult>;

export interface FlowDagStepStreamEvent {
  runId: string;
  stepId: string;
  iteration: number;
  kind: 'delta' | 'reasoning_delta';
  chunk: string;
  seq: number;
}

/**
 * Optional extension hooks reserved for incremental per-step streaming telemetry
 * without coupling the core DAG execution loop to transport layers.
 */
export interface FlowDagStreamHooks {
  onStepDelta?: (event: FlowDagStepStreamEvent) => void;
  /** Returns true when `onStepDelta` already forwarded streamed text to `execution.delta` (optionally for a specific stepId). */
  hasStreamedToExecution?: (stepId?: string) => boolean;
}

export interface StepRuntimeEntry {
  state: FlowStepExecutionState;
  seq: number;
  iterations: number;
  /** Cumulative billing from earlier loop iterations preserved outside reset pending state. */
  priorUsage?: FlowStepUsageSummary;
  priorModelCalls?: number;
}

export type StepExecutionOutcome = {
  status: 'succeeded' | 'failed' | 'cancelled';
  output?: string;
  typedAnswer?: FlowAnswerRecord;
  branch?: FlowBranch;
  error?: string;
  childRunId?: string;
};

export const MAX_STEP_OUTPUT_CHARS = 32_000;
export const MAX_FLOW_VALUES_PROMPT_CHARS = MAX_STEP_OUTPUT_CHARS;
const OBJECT_CALLS_TABLE = 'object_calls';

function truncateStringWithCount(value: string, maxStringChars: number): string {
  if (value.length <= maxStringChars) return value;
  let headLen = Math.max(0, maxStringChars - 24);
  let head = safeSliceUtf16(value, headLen);
  let suffix = `... [truncated ${value.length - head.length} chars]`;
  if (head.length + suffix.length > maxStringChars) {
    headLen = Math.max(0, maxStringChars - suffix.length);
    head = safeSliceUtf16(value, headLen);
    suffix = `... [truncated ${value.length - head.length} chars]`;
  }
  if (head.length + suffix.length > maxStringChars) {
    return safeSliceUtf16(value, maxStringChars);
  }
  return `${head}${suffix}`;
}

function sanitizeValueForPromptJson(
  value: unknown,
  ancestors: Set<object>,
  maxStringChars?: number,
  depth = 0,
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return maxStringChars === undefined ? value : truncateStringWithCount(value, maxStringChars);
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (typeof value !== 'object') return String(value);

  const obj = value as object;
  if (ancestors.has(obj)) return '[Circular]';
  if (depth >= 12) return '[Nested]';

  ancestors.add(obj);
  try {
    const maybeToJson = (obj as { toJSON?: unknown }).toJSON;
    if (typeof maybeToJson === 'function') {
      try {
        const converted = (maybeToJson as () => unknown).call(obj);
        if (converted !== obj) {
          return sanitizeValueForPromptJson(converted, ancestors, maxStringChars, depth + 1);
        }
      } catch {
        return '[Unserializable]';
      }
    }

    if (Array.isArray(obj)) {
      const out: unknown[] = [];
      for (let i = 0; i < obj.length; i++) {
        let item: unknown;
        try {
          item = obj[i];
        } catch {
          item = '[Unreadable]';
        }
        const sanitized = sanitizeValueForPromptJson(item, ancestors, maxStringChars, depth + 1);
        out.push(sanitized === undefined ? null : sanitized);
      }
      return out;
    }

    let keys: string[];
    try {
      keys = Object.keys(obj);
    } catch {
      return '[Unreadable]';
    }
    const out: Record<string, unknown> = {};
    for (const key of keys) {
      let propVal: unknown;
      try {
        propVal = (obj as Record<string, unknown>)[key];
      } catch {
        propVal = '[Unreadable]';
      }
      const sanitized = sanitizeValueForPromptJson(propVal, ancestors, maxStringChars, depth + 1);
      if (sanitized !== undefined) {
        out[key] = sanitized;
      }
    }
    return out;
  } finally {
    ancestors.delete(obj);
  }
}

function safeStringifyJson(value: unknown, maxStringChars?: number): string {
  const sanitized = sanitizeValueForPromptJson(value, new Set<object>(), maxStringChars);
  return JSON.stringify(sanitized, null, 2) ?? '{}';
}

/**
 * Deterministically formats structured Flow `values` for LLM prompts with a
 * strict character cap so oversized upstream JSON payloads never overflow
 * the model context window.
 */
export function formatBoundedFlowValues(
  values: Record<string, unknown>,
  maxChars = MAX_FLOW_VALUES_PROMPT_CHARS,
): string {
  const budget = Math.max(1, Math.floor(maxChars));
  const raw = safeStringifyJson(values);
  if (raw.length <= budget) return raw;

  const keyCount = Math.max(1, Object.keys(values).length);
  const perFieldStringBudget = Math.max(256, Math.min(4_096, Math.floor(budget / keyCount)));
  const fieldBounded = safeStringifyJson(values, perFieldStringBudget);
  if (fieldBounded.length <= budget) {
    return fieldBounded;
  }

  const suffix = `\n... [truncated: ${raw.length} chars total, limit ${budget} chars]`;
  if (budget <= suffix.length) {
    return safeSliceUtf16(fieldBounded, budget);
  }
  return `${safeSliceUtf16(fieldBounded, budget - suffix.length)}${suffix}`;
}

export function redactErrorText(raw: string | undefined): string {
  if (!raw) return 'Step failed';
  return redactInlineSecrets(raw, '[REDACTED]').slice(0, 300);
}

export function isCancellationCode(code: string | undefined): boolean {
  return code === 'EXECUTION_CANCELLED' || code === 'RUN_CANCELLED';
}

/**
 * Returns true only when the parent DAG run itself has been aborted.
 * Independent child-run cancellations or inner tool errors carrying cancellation
 * codes while the parent signal is still live must fail the step rather than
 * silently turning the parent DAG into a cancelled/succeeded run.
 */
export function isCancellationError(_err: unknown, signal: AbortSignal): boolean {
  return signal.aborted;
}

export function isStepDone(status: FlowStepExecutionState['status'] | undefined): boolean {
  return status === 'succeeded' || status === 'cached';
}

export function isEdgeActive(edge: FlowEdge, source: FlowStepExecutionState | undefined): boolean {
  if (!source || !isStepDone(source.status)) return false;
  if (edge.branch) return source.branch === edge.branch;
  return true;
}

export function ancestorsOf(targetId: string, incoming: ReadonlyMap<string, readonly FlowEdge[]>): Set<string> {
  const seen = new Set<string>();
  const stack = [targetId];
  while (stack.length > 0) {
    const id = stack.pop()!;
    for (const edge of incoming.get(id) ?? []) {
      if (!seen.has(edge.from)) {
        seen.add(edge.from);
        stack.push(edge.from);
      }
    }
  }
  return seen;
}

export function findLatestChildRunId(store: Store, parentRunId: string, stepId: string): string | undefined {
  const rows = store
    .list<ChildRunSummary>(OBJECT_CALLS_TABLE)
    .filter((row) => row.parentRunId === parentRunId && row.stepId === stepId)
    .sort((a, b) => b.createdAt - a.createdAt);
  return rows[0]?.childRunId;
}

export function buildStepContext(
  step: FlowGraphStep,
  incomingEdges: readonly FlowEdge[],
  incomingAll: ReadonlyMap<string, readonly FlowEdge[]>,
  loopEdgeIds: ReadonlySet<string>,
  entries: ReadonlyMap<string, StepRuntimeEntry>,
  flowInput: Data,
): { values: Record<string, unknown>; upstreamText: string; upstreamTypedKeys: Set<string> } {
  const values: Record<string, unknown> = { ...flowInput };
  const upstreamTypedKeys = new Set<string>();
  // Merge typed answers from all completed/cached ancestors ordered by completion sequence so
  // control-flow gates (`condition`, `approval`) transparently pass through upstream typed fields
  // and newer loop iterations override earlier passes.
  const ancestorIds = ancestorsOf(step.id, incomingAll);
  const completedAncestors = [...ancestorIds]
    .map((id) => ({ id, entry: entries.get(id) }))
    .filter((item): item is { id: string; entry: StepRuntimeEntry } =>
      Boolean(item.entry && isStepDone(item.entry.state.status) && item.entry.state.typedAnswer),
    )
    .sort((a, b) => a.entry.seq - b.entry.seq);

  for (const { entry } of completedAncestors) {
    if (entry.state.typedAnswer) {
      Object.assign(values, entry.state.typedAnswer);
      for (const key of Object.keys(entry.state.typedAnswer)) upstreamTypedKeys.add(key);
    }
  }

  // Direct active incoming edges take final precedence in completion-sequence order.
  const activeSources = incomingEdges
    .map((edge) => ({ edge, entry: entries.get(edge.from) }))
    .filter((item): item is { edge: FlowEdge; entry: StepRuntimeEntry } =>
      Boolean(item.entry && isEdgeActive(item.edge, item.entry.state)),
    )
    .sort((a, b) => a.entry.seq - b.entry.seq);

  for (const { entry } of activeSources) {
    if (entry.state.typedAnswer) {
      Object.assign(values, entry.state.typedAnswer);
      for (const key of Object.keys(entry.state.typedAnswer)) upstreamTypedKeys.add(key);
    }
  }

  const parts: string[] = [];
  const forwardIncoming = incomingEdges.filter((e) => !loopEdgeIds.has(e.id));
  const isJoin = forwardIncoming.length > 1;

  for (const { edge, entry } of activeSources) {
    const text = (entry.state.output ?? '').trim();
    const typedJson = entry.state.typedAnswer ? JSON.stringify(entry.state.typedAnswer) : '';
    const body = text || typedJson;
    if (!body) continue;
    parts.push(isJoin ? `[Input from step "${edge.from}"]\n${body}` : body);
  }

  if (isJoin) {
    for (const edge of forwardIncoming) {
      const entry = entries.get(edge.from);
      if (entry && entry.state.status === 'failed') {
        parts.push(`[Upstream step "${edge.from}" failed: ${redactErrorText(entry.state.error)}]`);
      }
    }
  }

  const joinParts =
    isJoin && parts.length > 1
      ? (() => {
          const perBranchBudget = Math.floor(MAX_STEP_OUTPUT_CHARS / parts.length);
          return parts.map((part) => truncateStringWithCount(part, perBranchBudget));
        })()
      : parts;

  const upstreamText = safeSliceUtf16(joinParts.join('\n\n'), MAX_STEP_OUTPUT_CHARS);
  return { values, upstreamText, upstreamTypedKeys };
}

function makeSubExecution(
  parent: Execution,
  subPrepared: PreparedRun,
  stepId: string,
  iteration: number,
  streamHooks?: FlowDagStreamHooks,
  onArchiveInterimText?: (archivedText: string) => void,
): Execution & { getCapturedText(): string } {
  let stepText = '';
  let lastStepText = '';
  let streamSeq = 0;
  return {
    ...parent,
    prepared: subPrepared,
    delta: (chunk: string) => {
      stepText += chunk;
      if (streamHooks?.onStepDelta) {
        streamSeq += 1;
        streamHooks.onStepDelta({
          runId: parent.run.id,
          stepId,
          iteration,
          kind: 'delta',
          chunk,
          seq: streamSeq,
        });
      }
    },
    archiveInterimText: (explicitText?: string) => {
      const archived = (explicitText ?? stepText).trim();
      if (stepText.trim()) {
        lastStepText = stepText;
        stepText = '';
      }
      if (archived) {
        if (onArchiveInterimText) {
          onArchiveInterimText(archived);
        } else {
          parent.archiveInterimText?.(archived);
        }
      }
    },
    ...(streamHooks?.onStepDelta
      ? {
          reasoningDelta: (chunk: string) => {
            streamSeq += 1;
            streamHooks.onStepDelta?.({
              runId: parent.run.id,
              stepId,
              iteration,
              kind: 'reasoning_delta',
              chunk,
              seq: streamSeq,
            });
          },
        }
      : {}),
    // Preserve tool calls, approvals, steps, work-branch tracking, and abort signal on the parent run.
    callTool: parent.callTool,
    ask: parent.ask,
    recordStep: parent.recordStep,
    recordUiBlock: parent.recordUiBlock,
    phase: parent.phase,
    signal: parent.signal,
    trackWorkBranch: parent.trackWorkBranch,
    getCapturedText: () => (stepText.trim() ? stepText : lastStepText),
  } as Execution & { getCapturedText(): string };
}

export async function executeStepNode(params: {
  store: Store;
  step: FlowGraphStep;
  iteration: number;
  incomingEdges: readonly FlowEdge[];
  incomingAll: ReadonlyMap<string, readonly FlowEdge[]>;
  outgoingEdges: readonly FlowEdge[];
  loopEdgeIds: ReadonlySet<string>;
  entries: ReadonlyMap<string, StepRuntimeEntry>;
  flowInput: Data;
  flowAttachments: FlowPreparedAttachments | undefined;
  onlyStepId?: string;
  execution: Execution;
  executeModelStep: ModelStepExecutor;
  streamHooks?: FlowDagStreamHooks;
  onDirectModelUsage: (usage: RunUsage | undefined) => void;
  onWaitingApproval: () => void;
}): Promise<StepExecutionOutcome> {
  const {
    store,
    step,
    iteration,
    incomingEdges,
    incomingAll,
    outgoingEdges,
    loopEdgeIds,
    entries,
    flowInput,
    flowAttachments,
    onlyStepId,
    execution,
    executeModelStep,
    streamHooks,
    onDirectModelUsage,
    onWaitingApproval,
  } = params;

  const runInWorkBranch = <T>(fn: () => Promise<T>): Promise<T> =>
    execution.trackWorkBranch ? execution.trackWorkBranch(fn) : fn();

  const { values, upstreamText, upstreamTypedKeys } = buildStepContext(
    step,
    incomingEdges,
    incomingAll,
    loopEdgeIds,
    entries,
    flowInput,
  );
  const forwardIncoming = incomingEdges.filter((e) => !loopEdgeIds.has(e.id));
  const stepAttachments = resolveStepAttachmentPayload({
    step,
    forwardIncoming,
    flowAttachments,
    isSoloRun: Boolean(onlyStepId && onlyStepId === step.id),
    hasCachedUpstreamText: Boolean(upstreamText),
    upstreamTypedKeys,
  });

  // Interpolate {{field}} templates with fail-closed validation on missing variables.
  const renderedInstruction = renderFlowTemplate(step.instruction, values, { strict: true });
  if (renderedInstruction.missing.length > 0) {
    return {
      status: 'failed',
      error: `FLOW_TEMPLATE_MISSING_FIELD: ${renderedInstruction.missing.join(', ')}`,
    };
  }

  // -------------------------------------------------------------------------
  // 1. Condition Step (Zero-token deterministic `check` OR lightweight LLM `rule`)
  // -------------------------------------------------------------------------
  if (step.kind === 'condition') {
    const expr = (step.conditionExpr ?? '').trim();
    const deterministic = parseFlowCheck(expr);
    if (deterministic) {
      const passed = evaluateFlowCheck(deterministic, values);
      const branch: FlowBranch = passed ? 'yes' : 'no';
      return {
        status: 'succeeded',
        branch,
        output: `Condition "${expr}" evaluated to ${branch} (deterministic, 0 tokens).`,
      };
    }

    // Fallback to LLM semantic evaluation for natural-language condition rules.
    const rulePrompt = [
      `Evaluate the following Flow condition and answer ONLY with a JSON object: {"branch": "yes" | "no", "reason": "<brief reason>"}.`,
      `Condition rule: ${expr || renderedInstruction.text}`,
      ...(stepAttachments.textSummary ? [stepAttachments.textSummary] : []),
      ...(upstreamText ? [`Upstream context:\n${upstreamText}`] : []),
      ...(Object.keys(values).length > 0 ? [`Structured fields:\n${formatBoundedFlowValues(values)}`] : []),
    ].join('\n\n');

    const conditionUserMessage: PromptMessage =
      stepAttachments.parts.length > 0
        ? { role: 'user', content: rulePrompt, parts: [{ type: 'text', text: rulePrompt }, ...stepAttachments.parts] }
        : { role: 'user', content: rulePrompt };

    const conditionSystemPrompt =
      'You are evaluating a boolean branch condition inside a Flow. Respond ONLY with JSON: {"branch":"yes"|"no","reason":"..."}.';
    const subPrepared: PreparedRun = {
      ...execution.prepared,
      messages: [
        {
          role: 'system',
          content: conditionSystemPrompt,
        },
        conditionUserMessage,
      ],
      systemSegments: createSystemSegments({
        stable: [promptBlock('flow:condition', 'anchor', conditionSystemPrompt)],
      }),
      tools: [],
      metadata: {
        ...execution.prepared.metadata,
        allowWebSearch: false,
        hasImages: stepAttachments.hasImages,
        dagStepKind: 'condition',
        activeDagStepId: step.id,
        activeDagIteration: iteration,
      },
    };
    const subExec = makeSubExecution(execution, subPrepared, step.id, iteration, streamHooks);
    const res = await runInWorkBranch(() => executeModelStep(subExec));
    onDirectModelUsage(extractUsageFromResult(res.data));
    if (execution.signal.aborted) {
      return { status: 'cancelled' };
    }
    if ((res.status && res.status !== 'succeeded') || isCancellationCode(res.error)) {
      return { status: 'failed', error: res.error ?? 'STEP_EXECUTION_FAILED' };
    }
    const rawText = (res.text ?? subExec.getCapturedText() ?? '').trim();
    const parsed = extractLastJsonObject(rawText);
    const rawBranch = typeof parsed?.branch === 'string' ? parsed.branch.trim().toLowerCase() : '';
    const branch: FlowBranch | null =
      rawBranch === 'yes' || rawBranch === 'true'
        ? 'yes'
        : rawBranch === 'no' || rawBranch === 'false'
          ? 'no'
          : /\byes\b/i.test(rawText) && !/\bno\b/i.test(rawText)
            ? 'yes'
            : /\bno\b/i.test(rawText)
              ? 'no'
              : null;
    if (!branch) {
      return { status: 'failed', error: 'FLOW_CONDITION_INVALID_OUTPUT' };
    }
    return {
      status: 'succeeded',
      branch,
      output:
        typeof parsed?.reason === 'string' && parsed.reason.trim() ? `${branch}: ${parsed.reason.trim()}` : branch,
    };
  }

  // -------------------------------------------------------------------------
  // 2. Human Approval Checkpoint Step (`yes` on allow, `no` on deny)
  // -------------------------------------------------------------------------
  if (step.kind === 'approval') {
    const rawPrompt = step.approvalPrompt?.trim() || renderedInstruction.text;
    const renderedPrompt = renderFlowTemplate(rawPrompt, values, { strict: true });
    if (renderedPrompt.missing.length > 0) {
      return {
        status: 'failed',
        error: `FLOW_TEMPLATE_MISSING_FIELD: ${renderedPrompt.missing.join(', ')}`,
      };
    }
    onWaitingApproval();
    const response = await execution.ask('approval', {
      type: 'flow_approval',
      toolName: 'flow_request_approval',
      toolLabel: step.title ?? 'Flow approval checkpoint',
      stepId: step.id,
      prompt: renderedPrompt.text,
      question: renderedPrompt.text,
      nonBypassableOnTrustedUpgrade: true,
      ...(upstreamText ? { message: upstreamText.slice(0, 600) } : {}),
    });
    if (execution.signal.aborted) {
      return { status: 'cancelled' };
    }
    const approved = response.decision === 'allow';
    const hasNoBranch = outgoingEdges.some((e) => e.branch === 'no');
    if (!approved && !hasNoBranch) {
      return { status: 'failed', branch: 'no', error: 'TOOL_APPROVAL_DENIED' };
    }
    return {
      status: 'succeeded',
      branch: approved ? 'yes' : 'no',
      output: approved ? 'Approved by user.' : 'Rejected by user (routed to "no" branch).',
    };
  }

  // -------------------------------------------------------------------------
  // 3. BOT Delegation Step (`object_call`) & Sub-Flow Step (`flow_call`)
  // -------------------------------------------------------------------------
  const attemptId = `dag:${execution.run.id}:${step.id}:${iteration}`;
  const answerSpec = parseFlowAnswerSpec(step.answerSpec);
  if (answerSpec.problems.length > 0) {
    return { status: 'failed', error: `INVALID_ANSWER_SPEC: ${answerSpec.problems[0]!.message}` };
  }

  if (step.kind === 'object_call') {
    if (!step.targetBotId) {
      return { status: 'failed', error: 'FLOW_STEP_TARGET_BOT_REQUIRED' };
    }
    const callPrompt = [
      renderedInstruction.text,
      ...(stepAttachments.textSummary ? [stepAttachments.textSummary] : []),
      ...(upstreamText ? [`Upstream input:\n${upstreamText}`] : []),
      ...(answerSpec.fields.length > 0
        ? [
            `Return a JSON object containing these exact typed fields:\n${formatFlowAnswerInstructions(answerSpec.fields)}`,
          ]
        : []),
    ].join('\n\n');
    const invoked = (await execution.callTool(attemptId, `dag-bot-${step.id}-${iteration}`, 'invoke_bot', {
      botId: step.targetBotId,
      stepId: step.id,
      request: callPrompt,
    })) as { status?: string; result?: string; error?: string };
    const childRunId = findLatestChildRunId(store, execution.run.id, step.id);
    if (execution.signal.aborted) {
      return { status: 'cancelled', ...(childRunId ? { childRunId } : {}) };
    }
    if (invoked.status === 'cancelled' || isCancellationCode(invoked.error)) {
      return {
        status: 'failed',
        error: invoked.error && !isCancellationCode(invoked.error) ? invoked.error : 'CHILD_BOT_CANCELLED',
        ...(childRunId ? { childRunId } : {}),
      };
    }
    if (invoked.status && invoked.status !== 'succeeded') {
      return {
        status: 'failed',
        error: invoked.error ?? 'CHILD_BOT_FAILED',
        ...(childRunId ? { childRunId } : {}),
      };
    }
    const textOut = String(invoked.result ?? '').trim();
    if (answerSpec.fields.length > 0) {
      const jsonObj = extractLastJsonObject(textOut);
      const checked = validateFlowAnswer(answerSpec, jsonObj);
      if (!checked.ok) {
        return {
          status: 'failed',
          error: `FLOW_ANSWER_INVALID: ${checked.errors.join('; ')}`,
          ...(childRunId ? { childRunId } : {}),
        };
      }
      return {
        status: 'succeeded',
        output: textOut,
        typedAnswer: checked.value,
        ...(childRunId ? { childRunId } : {}),
      };
    }
    return { status: 'succeeded', output: textOut, ...(childRunId ? { childRunId } : {}) };
  }

  if (step.kind === 'flow_call') {
    if (!step.targetFlowId) {
      return { status: 'failed', error: 'FLOW_STEP_TARGET_FLOW_REQUIRED' };
    }
    const invoked = (await execution.callTool(attemptId, `dag-flow-${step.id}-${iteration}`, 'invoke_flow', {
      flowId: step.targetFlowId,
      stepId: step.id,
      input: values,
    })) as { status?: string; result?: string; error?: string };
    const childRunId = findLatestChildRunId(store, execution.run.id, step.id);
    if (execution.signal.aborted) {
      return { status: 'cancelled', ...(childRunId ? { childRunId } : {}) };
    }
    if (invoked.status === 'cancelled' || isCancellationCode(invoked.error)) {
      return {
        status: 'failed',
        error: invoked.error && !isCancellationCode(invoked.error) ? invoked.error : 'CHILD_FLOW_CANCELLED',
        ...(childRunId ? { childRunId } : {}),
      };
    }
    if (invoked.status && invoked.status !== 'succeeded') {
      return {
        status: 'failed',
        error: invoked.error ?? 'CHILD_FLOW_FAILED',
        ...(childRunId ? { childRunId } : {}),
      };
    }
    const textOut = String(invoked.result ?? '').trim();
    if (answerSpec.fields.length > 0) {
      const jsonObj = extractLastJsonObject(textOut);
      const checked = validateFlowAnswer(answerSpec, jsonObj);
      if (!checked.ok) {
        return {
          status: 'failed',
          error: `FLOW_ANSWER_INVALID: ${checked.errors.join('; ')}`,
          ...(childRunId ? { childRunId } : {}),
        };
      }
      return {
        status: 'succeeded',
        output: textOut,
        typedAnswer: checked.value,
        ...(childRunId ? { childRunId } : {}),
      };
    }
    return { status: 'succeeded', output: textOut, ...(childRunId ? { childRunId } : {}) };
  }

  // -------------------------------------------------------------------------
  // 4. Instruction / Tool Model Step (with optional Typed Answer validation + 1 retry)
  // -------------------------------------------------------------------------
  const baseSystem = execution.prepared.systemSegments
    ? renderSystemSegments(execution.prepared.systemSegments)
    : execution.prepared.messages
        .filter((m) => m.role === 'system')
        .map((m) => m.content)
        .join('\n\n');
  const watcherEventBlock =
    typeof execution.prepared.metadata?.watcherEventBlock === 'string' &&
    execution.prepared.metadata.watcherEventBlock.trim()
      ? execution.prepared.metadata.watcherEventBlock
      : undefined;
  const stepPromptLines = [
    `Execute Flow step "${step.title || step.id}" (id=${step.id}${iteration > 1 ? `, iteration ${iteration}` : ''}).`,
    `Step instruction:\n${renderedInstruction.text}`,
    ...(step.kind === 'tool' && step.toolName
      ? [`Use tool "${step.toolName}" (or invoke_flow_tool with stepId="${step.id}") as needed.`]
      : []),
    ...(watcherEventBlock ? [watcherEventBlock] : []),
    ...(stepAttachments.textSummary ? [stepAttachments.textSummary] : []),
    ...(upstreamText ? [`Upstream input:\n${upstreamText}`] : []),
    ...(Object.keys(values).length > 0 ? [`Available input & typed fields:\n${formatBoundedFlowValues(values)}`] : []),
    ...(answerSpec.fields.length > 0
      ? [
          `REQUIRED STRUCTURED OUTPUT: End your response with a valid JSON object matching these exact fields:`,
          formatFlowAnswerInstructions(answerSpec.fields),
        ]
      : []),
  ];

  const userText = stepPromptLines.join('\n\n');
  const userMessage: PromptMessage =
    stepAttachments.parts.length > 0
      ? { role: 'user', content: userText, parts: [{ type: 'text', text: userText }, ...stepAttachments.parts] }
      : { role: 'user', content: userText };

  const messages: PreparedRun['messages'] = [{ role: 'system', content: baseSystem }, userMessage];

  return runInWorkBranch(async (): Promise<StepExecutionOutcome> => {
    const requiresAnswerValidation = answerSpec.fields.length > 0;
    const silentWhenNoUpdate = execution.prepared.metadata?.silentWhenNoUpdate === true;
    const shouldBufferInterimNotes = requiresAnswerValidation || silentWhenNoUpdate;
    for (let tryNum = 0; tryNum < 2; tryNum++) {
      const subPrepared: PreparedRun = {
        ...execution.prepared,
        messages: [...messages],
        metadata: {
          ...execution.prepared.metadata,
          hasImages: stepAttachments.hasImages,
          activeDagStepId: step.id,
          activeDagIteration: iteration,
        },
      };
      // Buffer raw streaming deltas and interim step notes during typed-answer validation
      // or silentWhenNoUpdate steps so rejected drafts or [[no-update]] runs never leak.
      const bufferedAttemptEvents: FlowDagStepStreamEvent[] = [];
      const bufferedInterimNotes: string[] = [];
      const flushAcceptedInterimNotes = (outputText: string) => {
        if (!shouldBufferInterimNotes || bufferedInterimNotes.length === 0) return;
        if (
          silentWhenNoUpdate &&
          (/^(?:\s*\[\[no-update\]\]\s*)+$/i.test(outputText) ||
            Boolean(store.get(STORE_TABLES.flow_no_update_stage, execution.run.id)))
        ) {
          return;
        }
        for (const note of bufferedInterimNotes) {
          execution.archiveInterimText?.(note);
        }
      };
      const attemptStreamHooks: FlowDagStreamHooks | undefined =
        requiresAnswerValidation && streamHooks?.onStepDelta
          ? {
              onStepDelta(event) {
                bufferedAttemptEvents.push(event);
              },
              hasStreamedToExecution: streamHooks.hasStreamedToExecution,
            }
          : streamHooks;
      const subExec = makeSubExecution(
        execution,
        subPrepared,
        step.id,
        iteration,
        attemptStreamHooks,
        shouldBufferInterimNotes ? (note) => bufferedInterimNotes.push(note) : undefined,
      );
      const res = await executeModelStep(subExec);
      onDirectModelUsage(extractUsageFromResult(res.data));
      if (execution.signal.aborted) {
        return { status: 'cancelled' };
      }
      if ((res.status && res.status !== 'succeeded') || isCancellationCode(res.error)) {
        return { status: 'failed', error: res.error ?? 'STEP_EXECUTION_FAILED' };
      }
      const textOut = (res.text ?? subExec.getCapturedText() ?? '').trim();

      if (!requiresAnswerValidation) {
        flushAcceptedInterimNotes(textOut);
        return { status: 'succeeded', output: textOut };
      }

      const parsedJson = extractLastJsonObject(textOut);
      const validated = validateFlowAnswer(answerSpec, parsedJson);
      if (validated.ok) {
        if (streamHooks?.onStepDelta) {
          for (const ev of bufferedAttemptEvents) streamHooks.onStepDelta(ev);
        }
        const finalOutput = textOut || JSON.stringify(validated.value);
        flushAcceptedInterimNotes(finalOutput);
        return {
          status: 'succeeded',
          output: finalOutput,
          typedAnswer: validated.value,
        };
      }

      if (execution.signal.aborted) {
        return { status: 'cancelled' };
      }
      if (tryNum === 0) {
        messages.push({ role: 'assistant', content: textOut || '(empty)' });
        messages.push({
          role: 'user',
          content: `Your JSON output did not match the declared typed fields:\n- ${validated.errors.join('\n- ')}\nPlease reply with ONLY a corrected JSON object.`,
        });
        continue;
      }
      return { status: 'failed', error: `FLOW_ANSWER_INVALID: ${validated.errors.join('; ')}` };
    }

    return { status: 'failed', error: 'FLOW_STEP_FAILED' };
  });
}
