/**
 * Host-driven DAG step execution engine for visual & typed Flows.
 *
 * Features:
 * - Parallel fan-out of independent ready steps (`Promise.all`)
 * - Multi-edge Join aggregation (combining upstream text + typed fields + optional error notes)
 * - Controlled loop back-edges with bounded `maxIterations` (default 5, hard cap 10)
 * - Zero-token deterministic `condition` evaluation via `parseFlowCheck` / `evaluateFlowCheck`
 * - Native `approval` checkpoint branching (`yes` / `no`) via `execution.ask('approval', ...)`
 * - Typed `answerSpec` fail-closed validation with 1 automatic self-correction retry
 * - Input-fingerprint upstream answer caching for `fromStepId` partial reruns and `onlyStepId` solo runs
 * - Live step status persistence onto `runs` so the SolidJS visual canvas highlights nodes in real time
 */

import { createSystemSegments, promptBlock, renderSystemSegments } from '../context/segments';
import { redactInlineSecrets } from '../policy/redact';
import {
  FLOW_DEFAULT_LOOP_ITERATIONS,
  FLOW_MAX_LOOP_ITERATIONS,
  detectLoopEdges,
  evaluateFlowCheck,
  extractLastJsonObject,
  formatFlowAnswerInstructions,
  parseFlowAnswerSpec,
  parseFlowCheck,
  renderFlowTemplate,
  resolveFlowGraph,
  validateFlowAnswer,
  type FlowAnswerRecord,
  type FlowBranch,
  type FlowEdge,
  type FlowGraphStep,
  type FlowStepExecutionState,
} from '../../shared/flow-graph';
import {
  HostError,
  type Data,
  type Execution,
  type ExecutionResult,
  type PreparedRun,
  type Run,
  type Runs,
  type Store,
} from '../../shared/host';
import { digest, terminal } from './common';

export type ModelStepExecutor = (execution: Execution) => Promise<ExecutionResult>;

interface StepRuntimeEntry {
  state: FlowStepExecutionState;
  seq: number;
  iterations: number;
}

const MAX_DAG_TICKS = 120;
const MAX_STEP_OUTPUT_CHARS = 32_000;

function redactErrorText(raw: string | undefined): string {
  if (!raw) return 'Step failed';
  return redactInlineSecrets(raw, '[REDACTED]').slice(0, 300);
}

function isStepDone(status: FlowStepExecutionState['status'] | undefined): boolean {
  return status === 'succeeded' || status === 'cached';
}

function isEdgeActive(edge: FlowEdge, source: FlowStepExecutionState | undefined): boolean {
  if (!source || !isStepDone(source.status)) return false;
  if (edge.branch) return source.branch === edge.branch;
  return true;
}

function computeStepFingerprint(
  step: FlowGraphStep,
  incomingEdges: readonly FlowEdge[],
  entries: ReadonlyMap<string, StepRuntimeEntry>,
  flowInput: Data,
): string {
  return digest([
    step.id,
    step.kind,
    step.instruction,
    step.conditionExpr ?? null,
    step.approvalPrompt ?? null,
    step.answerSpec ?? null,
    step.targetBotId ?? null,
    step.targetFlowId ?? null,
    step.toolName ?? null,
    incomingEdges.map((e) => [e.from, e.branch ?? null, entries.get(e.from)?.state.fingerprint ?? null]).sort(),
    flowInput,
  ]);
}

function loadLatestPriorStepResults(
  store: Store,
  flowId: string,
  currentRunId: string,
): Record<string, FlowStepExecutionState> {
  const candidates = store
    .list<Run>('runs')
    .filter(
      (r) =>
        r.id !== currentRunId &&
        r.request.executor.kind === 'flow' &&
        r.request.executor.id === flowId &&
        terminal.has(r.status) &&
        r.result?.stepResults &&
        typeof r.result.stepResults === 'object',
    )
    .sort((a, b) => (b.endedAt ?? b.createdAt) - (a.endedAt ?? a.createdAt));

  const merged: Record<string, FlowStepExecutionState> = {};
  // Walk newest-first and pick the most recent succeeded/cached record for each step ID.
  for (const run of candidates.slice(0, 10)) {
    const raw = run.result?.stepResults as Record<string, FlowStepExecutionState> | undefined;
    if (!raw) continue;
    for (const [stepId, state] of Object.entries(raw)) {
      if (merged[stepId]) continue;
      if (state && (state.status === 'succeeded' || state.status === 'cached')) {
        merged[stepId] = state;
      }
    }
  }
  return merged;
}

function reachableFrom(startId: string, outgoing: ReadonlyMap<string, readonly FlowEdge[]>): Set<string> {
  const seen = new Set<string>([startId]);
  const stack = [startId];
  while (stack.length > 0) {
    const id = stack.pop()!;
    for (const edge of outgoing.get(id) ?? []) {
      if (!seen.has(edge.to)) {
        seen.add(edge.to);
        stack.push(edge.to);
      }
    }
  }
  return seen;
}

function ancestorsOf(targetId: string, incoming: ReadonlyMap<string, readonly FlowEdge[]>): Set<string> {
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

function persistLiveStepResults(
  store: Store,
  runs: Runs,
  execution: Execution,
  entries: ReadonlyMap<string, StepRuntimeEntry>,
) {
  const stepResults: Record<string, FlowStepExecutionState> = {};
  for (const [stepId, entry] of entries.entries()) {
    stepResults[stepId] = entry.state;
  }
  execution.prepared.metadata = {
    ...execution.prepared.metadata,
    stepResults,
  };
  if (execution.recordDagSteps) {
    execution.recordDagSteps(stepResults);
    return;
  }
  const liveRun = runs.get(execution.run.id);
  if (liveRun && !terminal.has(liveRun.status)) {
    store.put<Run>('runs', {
      ...liveRun,
      result: {
        ...liveRun.result,
        stepResults,
      },
    });
  }
}

function buildStepContext(
  step: FlowGraphStep,
  incomingEdges: readonly FlowEdge[],
  incomingAll: ReadonlyMap<string, readonly FlowEdge[]>,
  loopEdgeIds: ReadonlySet<string>,
  entries: ReadonlyMap<string, StepRuntimeEntry>,
  flowInput: Data,
): { values: Record<string, unknown>; upstreamText: string } {
  const values: Record<string, unknown> = { ...flowInput };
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

  const upstreamText = parts.join('\n\n').slice(0, MAX_STEP_OUTPUT_CHARS);
  return { values, upstreamText };
}

function makeSubExecution(parent: Execution, subPrepared: PreparedRun): Execution {
  let stepText = '';
  return {
    ...parent,
    prepared: subPrepared,
    delta: (chunk: string) => {
      stepText += chunk;
    },
    // Preserve tool calls, approvals, steps, and abort signal on the parent run.
    callTool: parent.callTool,
    ask: parent.ask,
    recordStep: parent.recordStep,
    recordUiBlock: parent.recordUiBlock,
    phase: parent.phase,
    signal: parent.signal,
    getCapturedText: () => stepText,
  } as Execution & { getCapturedText(): string };
}

async function executeStepNode(params: {
  step: FlowGraphStep;
  iteration: number;
  incomingEdges: readonly FlowEdge[];
  incomingAll: ReadonlyMap<string, readonly FlowEdge[]>;
  outgoingEdges: readonly FlowEdge[];
  loopEdgeIds: ReadonlySet<string>;
  entries: ReadonlyMap<string, StepRuntimeEntry>;
  flowInput: Data;
  execution: Execution;
  executeModelStep: ModelStepExecutor;
  onWaitingApproval: () => void;
}): Promise<{
  status: 'succeeded' | 'failed';
  output?: string;
  typedAnswer?: FlowAnswerRecord;
  branch?: FlowBranch;
  error?: string;
}> {
  const {
    step,
    iteration,
    incomingEdges,
    incomingAll,
    outgoingEdges,
    loopEdgeIds,
    entries,
    flowInput,
    execution,
    executeModelStep,
    onWaitingApproval,
  } = params;

  const { values, upstreamText } = buildStepContext(step, incomingEdges, incomingAll, loopEdgeIds, entries, flowInput);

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
      ...(upstreamText ? [`Upstream context:\n${upstreamText}`] : []),
      ...(Object.keys(values).length > 0 ? [`Structured fields:\n${JSON.stringify(values, null, 2)}`] : []),
    ].join('\n\n');

    const conditionSystemPrompt =
      'You are evaluating a boolean branch condition inside a Flow. Respond ONLY with JSON: {"branch":"yes"|"no","reason":"..."}.';
    const subPrepared: PreparedRun = {
      ...execution.prepared,
      messages: [
        {
          role: 'system',
          content: conditionSystemPrompt,
        },
        { role: 'user', content: rulePrompt },
      ],
      systemSegments: createSystemSegments({
        stable: [promptBlock('flow:condition', 'anchor', conditionSystemPrompt)],
      }),
      tools: [],
      metadata: {
        ...execution.prepared.metadata,
        dagStepKind: 'condition',
        activeDagStepId: step.id,
        activeDagIteration: iteration,
      },
    };
    const subExec = makeSubExecution(execution, subPrepared);
    const res = await executeModelStep(subExec);
    const rawText = (res.text ?? (subExec as Execution & { getCapturedText(): string }).getCapturedText() ?? '').trim();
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
      ...(upstreamText ? { message: upstreamText.slice(0, 600) } : {}),
    });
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
    if (invoked.status && invoked.status !== 'succeeded') {
      return { status: 'failed', error: invoked.error ?? 'CHILD_BOT_FAILED' };
    }
    const textOut = String(invoked.result ?? '').trim();
    if (answerSpec.fields.length > 0) {
      const jsonObj = extractLastJsonObject(textOut);
      const checked = validateFlowAnswer(answerSpec, jsonObj);
      if (!checked.ok) {
        return { status: 'failed', error: `FLOW_ANSWER_INVALID: ${checked.errors.join('; ')}` };
      }
      return { status: 'succeeded', output: textOut, typedAnswer: checked.value };
    }
    return { status: 'succeeded', output: textOut };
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
    if (invoked.status && invoked.status !== 'succeeded') {
      return { status: 'failed', error: invoked.error ?? 'CHILD_FLOW_FAILED' };
    }
    const textOut = String(invoked.result ?? '').trim();
    if (answerSpec.fields.length > 0) {
      const jsonObj = extractLastJsonObject(textOut);
      const checked = validateFlowAnswer(answerSpec, jsonObj);
      if (!checked.ok) {
        return { status: 'failed', error: `FLOW_ANSWER_INVALID: ${checked.errors.join('; ')}` };
      }
      return { status: 'succeeded', output: textOut, typedAnswer: checked.value };
    }
    return { status: 'succeeded', output: textOut };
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
  const stepPromptLines = [
    `Execute Flow step "${step.title || step.id}" (id=${step.id}${iteration > 1 ? `, iteration ${iteration}` : ''}).`,
    `Step instruction:\n${renderedInstruction.text}`,
    ...(step.kind === 'tool' && step.toolName
      ? [`Use tool "${step.toolName}" (or invoke_flow_tool with stepId="${step.id}") as needed.`]
      : []),
    ...(upstreamText ? [`Upstream input:\n${upstreamText}`] : []),
    ...(Object.keys(values).length > 0 ? [`Available input & typed fields:\n${JSON.stringify(values, null, 2)}`] : []),
    ...(answerSpec.fields.length > 0
      ? [
          `REQUIRED STRUCTURED OUTPUT: End your response with a valid JSON object matching these exact fields:`,
          formatFlowAnswerInstructions(answerSpec.fields),
        ]
      : []),
  ];

  const messages: PreparedRun['messages'] = [
    { role: 'system', content: baseSystem },
    { role: 'user', content: stepPromptLines.join('\n\n') },
  ];

  for (let tryNum = 0; tryNum < 2; tryNum++) {
    const subPrepared: PreparedRun = {
      ...execution.prepared,
      messages: [...messages],
      metadata: {
        ...execution.prepared.metadata,
        activeDagStepId: step.id,
        activeDagIteration: iteration,
      },
    };
    const subExec = makeSubExecution(execution, subPrepared);
    const res = await executeModelStep(subExec);
    if (res.status && res.status !== 'succeeded') {
      return { status: 'failed', error: res.error ?? 'STEP_EXECUTION_FAILED' };
    }
    const textOut = (res.text ?? (subExec as Execution & { getCapturedText(): string }).getCapturedText() ?? '').trim();

    if (answerSpec.fields.length === 0) {
      return { status: 'succeeded', output: textOut };
    }

    const parsedJson = extractLastJsonObject(textOut);
    const validated = validateFlowAnswer(answerSpec, parsedJson);
    if (validated.ok) {
      return {
        status: 'succeeded',
        output: textOut || JSON.stringify(validated.value),
        typedAnswer: validated.value,
      };
    }

    if (tryNum === 0 && !execution.signal.aborted) {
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
}

/**
 * Executes a DAG-mode Flow step by step on the host with parallel fan-out,
 * multi-edge Join, controlled loop back-edges, deterministic checks, and
 * input-fingerprint answer caching.
 */
export async function executeDagFlow(params: {
  store: Store;
  runs: Runs;
  execution: Execution;
  executeModelStep: ModelStepExecutor;
}): Promise<ExecutionResult> {
  const { store, runs, execution, executeModelStep } = params;
  const meta = execution.prepared.metadata ?? {};
  const rawSteps = (
    Array.isArray(meta.allSteps) ? meta.allSteps : Array.isArray(meta.steps) ? meta.steps : []
  ) as FlowGraphStep[];
  const explicitEdges = Array.isArray(meta.edges) ? (meta.edges as FlowEdge[]) : undefined;
  const resolved = resolveFlowGraph(rawSteps, explicitEdges);
  const steps = resolved.steps;
  const edges = resolved.edges;
  const loopEdgeIds = detectLoopEdges(steps, edges);

  const flowId = typeof meta.flowId === 'string' ? meta.flowId : execution.run.request.executor.id;
  const flowInput = execution.run.request.input ?? {};
  const fromStepId = typeof meta.fromStepId === 'string' ? meta.fromStepId : undefined;
  const onlyStepId = typeof meta.onlyStepId === 'string' ? meta.onlyStepId : undefined;

  const stepMap = new Map(steps.map((s) => [s.id, s]));
  const incomingAll = new Map<string, FlowEdge[]>();
  const outgoingAll = new Map<string, FlowEdge[]>();
  const forwardIn = new Map<string, FlowEdge[]>();
  const forwardOut = new Map<string, FlowEdge[]>();
  const loopIn = new Map<string, FlowEdge[]>();
  for (const s of steps) {
    incomingAll.set(s.id, []);
    outgoingAll.set(s.id, []);
    forwardIn.set(s.id, []);
    forwardOut.set(s.id, []);
    loopIn.set(s.id, []);
  }
  for (const e of edges) {
    if (!stepMap.has(e.from) || !stepMap.has(e.to)) continue;
    incomingAll.get(e.to)!.push(e);
    outgoingAll.get(e.from)!.push(e);
    if (loopEdgeIds.has(e.id)) {
      loopIn.get(e.to)!.push(e);
    } else {
      forwardIn.get(e.to)!.push(e);
      forwardOut.get(e.from)!.push(e);
    }
  }

  // Determine active execution scope + cached ancestors for `onlyStepId` or `fromStepId`.
  const scope = new Set<string>();
  const reusableUpstream = new Set<string>();
  if (onlyStepId && stepMap.has(onlyStepId)) {
    scope.add(onlyStepId);
    for (const anc of ancestorsOf(onlyStepId, incomingAll)) {
      scope.add(anc);
      reusableUpstream.add(anc);
    }
  } else if (fromStepId && stepMap.has(fromStepId)) {
    const downstream = reachableFrom(fromStepId, outgoingAll);
    for (const id of downstream) scope.add(id);
    // Include upstream predecessors needed by downstream nodes and mark them cache-eligible.
    for (const id of [...downstream]) {
      for (const anc of ancestorsOf(id, forwardIn)) {
        if (!downstream.has(anc)) {
          scope.add(anc);
          reusableUpstream.add(anc);
        }
      }
    }
  } else {
    for (const s of steps) scope.add(s.id);
  }

  const priorResults = reusableUpstream.size > 0 ? loadLatestPriorStepResults(store, flowId, execution.run.id) : {};

  let seq = 0;
  const entries = new Map<string, StepRuntimeEntry>();
  for (const s of steps) {
    entries.set(s.id, {
      state: { status: scope.has(s.id) ? 'pending' : 'skipped', required: s.required },
      seq: 0,
      iterations: 0,
    });
  }

  // Topological sort of forward edges inside scope to evaluate cache reuse cleanly.
  const inDeg = new Map<string, number>();
  for (const id of scope) {
    inDeg.set(id, (forwardIn.get(id) ?? []).filter((e) => scope.has(e.from)).length);
  }
  const topoOrder: string[] = [];
  const readyQueue = [...scope].filter((id) => (inDeg.get(id) ?? 0) === 0);
  while (readyQueue.length > 0) {
    const id = readyQueue.shift()!;
    topoOrder.push(id);
    for (const edge of forwardOut.get(id) ?? []) {
      if (!scope.has(edge.to)) continue;
      const rem = (inDeg.get(edge.to) ?? 1) - 1;
      inDeg.set(edge.to, rem);
      if (rem === 0) readyQueue.push(edge.to);
    }
  }
  for (const id of scope) {
    if (!topoOrder.includes(id)) topoOrder.push(id);
  }

  // Hydrate reusable upstream ancestors from prior runs when input fingerprints still match.
  for (const id of topoOrder) {
    if (!reusableUpstream.has(id)) continue;
    const step = stepMap.get(id)!;
    const prior = priorResults[id];
    if (!prior) continue;
    const expectedFp = computeStepFingerprint(step, incomingAll.get(id) ?? [], entries, flowInput);
    const fingerprintMatches = !prior.fingerprint || prior.fingerprint === expectedFp;
    if (onlyStepId || fingerprintMatches) {
      seq += 1;
      entries.set(id, {
        state: {
          ...prior,
          status: 'cached',
          cached: true,
          fingerprint: expectedFp,
        },
        seq,
        iterations: 1,
      });
    }
  }

  persistLiveStepResults(store, runs, execution, entries);

  // Main DAG Walker Loop
  let fatalRequiredFailure: { stepId: string; error: string } | undefined;

  for (let tick = 0; tick < MAX_DAG_TICKS; tick++) {
    if (execution.signal.aborted) {
      throw new HostError('RUN_CANCELLED');
    }

    // 1. Detect loop back-edge re-triggers: if a loop source completed AFTER its target's last seq,
    //    and its edge is active, reset target and its forward-reachable loop body for another iteration!
    for (const id of topoOrder) {
      if (onlyStepId && id !== onlyStepId) continue;
      const step = stepMap.get(id)!;
      const targetEntry = entries.get(id)!;
      if (targetEntry.state.status === 'pending' || targetEntry.state.status === 'running') continue;
      const maxIter = Math.min(
        Math.max(1, step.maxIterations ?? FLOW_DEFAULT_LOOP_ITERATIONS),
        FLOW_MAX_LOOP_ITERATIONS,
      );
      if (targetEntry.iterations >= maxIter) continue;

      const backEdges = (loopIn.get(id) ?? []).filter((e) => scope.has(e.from));
      const triggeredBy = backEdges.find((edge) => {
        const src = entries.get(edge.from);
        return src && isEdgeActive(edge, src.state) && src.seq > targetEntry.seq;
      });
      if (!triggeredBy) continue;

      // Reset target + any forward-reachable nodes in the loop body (ancestors of triggeredBy.from) to pending.
      const bodyReach = reachableFrom(id, forwardOut);
      const backAncestors = ancestorsOf(triggeredBy.from, forwardIn);
      backAncestors.add(triggeredBy.from);
      for (const nodeId of bodyReach) {
        if (!scope.has(nodeId)) continue;
        if (nodeId === id || backAncestors.has(nodeId)) {
          const prev = entries.get(nodeId)!;
          entries.set(nodeId, {
            ...prev,
            state: { ...prev.state, status: 'pending', error: undefined },
          });
        }
      }
    }

    // 2. Collect all currently ready pending steps in scope.
    const toRun: FlowGraphStep[] = [];
    let skippedAny = false;

    for (const id of topoOrder) {
      const entry = entries.get(id)!;
      if (entry.state.status !== 'pending') continue;
      if (onlyStepId && id !== onlyStepId) {
        seq += 1;
        entries.set(id, { ...entry, state: { ...entry.state, status: 'skipped' }, seq });
        skippedAny = true;
        continue;
      }

      const fwdEdges = (forwardIn.get(id) ?? []).filter((e) => scope.has(e.from));
      const waitingOnUpstream = fwdEdges.some((e) => {
        const srcStatus = entries.get(e.from)?.state.status;
        return srcStatus === 'pending' || srcStatus === 'running' || srcStatus === 'waiting_approval';
      });
      if (waitingOnUpstream) continue;

      const hasAnyActiveIncoming = fwdEdges.some((e) => isEdgeActive(e, entries.get(e.from)?.state));
      if (fwdEdges.length > 0 && !hasAnyActiveIncoming) {
        seq += 1;
        entries.set(id, {
          ...entry,
          state: { status: 'skipped', required: entry.state.required },
          seq,
        });
        skippedAny = true;
        continue;
      }

      toRun.push(stepMap.get(id)!);
    }

    if (toRun.length === 0) {
      if (skippedAny) {
        persistLiveStepResults(store, runs, execution, entries);
        continue;
      }
      break;
    }

    // 3. Mark batch as running and flush live state so the visual canvas shows parallel activity.
    const batchStart = Date.now();
    for (const step of toRun) {
      const prev = entries.get(step.id)!;
      entries.set(step.id, {
        ...prev,
        state: {
          ...prev.state,
          status: 'running',
          iteration: prev.iterations + 1,
          startedAt: batchStart,
        },
      });
      execution.recordStep?.({
        id: `dag:${step.id}:${prev.iterations + 1}`,
        kind: step.kind === 'object_call' || step.kind === 'flow_call' ? 'child_run' : 'tool',
        name: step.title || step.id,
        label: step.title || step.instruction.slice(0, 60),
        status: 'running',
        startedAt: batchStart,
      });
    }
    persistLiveStepResults(store, runs, execution, entries);

    // 4. Execute all ready steps concurrently (true parallel fan-out!).
    const outcomes = await Promise.all(
      toRun.map(async (step) => {
        const prev = entries.get(step.id)!;
        const iteration = prev.iterations + 1;
        const startedAt = Date.now();
        try {
          const outcome = await executeStepNode({
            step,
            iteration,
            incomingEdges: (incomingAll.get(step.id) ?? []).filter((e) => scope.has(e.from)),
            incomingAll,
            outgoingEdges: outgoingAll.get(step.id) ?? [],
            loopEdgeIds,
            entries,
            flowInput,
            execution,
            executeModelStep,
            onWaitingApproval: () => {
              const cur = entries.get(step.id)!;
              entries.set(step.id, {
                ...cur,
                state: { ...cur.state, status: 'waiting_approval' },
              });
              persistLiveStepResults(store, runs, execution, entries);
            },
          });
          return { step, iteration, startedAt, endedAt: Date.now(), outcome };
        } catch (err) {
          const code = err instanceof HostError ? err.code : 'FLOW_STEP_FAILED';
          return {
            step,
            iteration,
            startedAt,
            endedAt: Date.now(),
            outcome: { status: 'failed' as const, error: code },
          };
        }
      }),
    );

    // 5. Commit outcomes for this batch.
    for (const { step, iteration, startedAt, endedAt, outcome } of outcomes) {
      seq += 1;
      const fp = computeStepFingerprint(step, incomingAll.get(step.id) ?? [], entries, flowInput);
      const nextState: FlowStepExecutionState = {
        status: outcome.status,
        required: step.required,
        ...(outcome.output !== undefined ? { output: outcome.output.slice(0, MAX_STEP_OUTPUT_CHARS) } : {}),
        ...(outcome.typedAnswer ? { typedAnswer: outcome.typedAnswer } : {}),
        ...(outcome.branch ? { branch: outcome.branch } : {}),
        ...(outcome.error ? { error: outcome.error } : {}),
        iteration,
        fingerprint: fp,
        startedAt,
        endedAt,
        durationMs: Math.max(0, endedAt - startedAt),
      };
      entries.set(step.id, { state: nextState, seq, iterations: iteration });

      execution.recordStep?.({
        id: `dag:${step.id}:${iteration}`,
        kind: step.kind === 'object_call' || step.kind === 'flow_call' ? 'child_run' : 'tool',
        name: step.title || step.id,
        label: step.title || step.instruction.slice(0, 60),
        status: outcome.status === 'succeeded' ? 'confirmed' : 'failed',
        startedAt,
        endedAt,
        ...(outcome.error ? { error: outcome.error } : {}),
      });

      if (outcome.status === 'failed' && step.required) {
        fatalRequiredFailure = { stepId: step.id, error: outcome.error ?? 'FLOW_STEP_FAILED' };
      }
    }

    persistLiveStepResults(store, runs, execution, entries);
    if (fatalRequiredFailure) break;
    // Stop advancing downstream DAG waves once a step records a legitimate business early-exit
    // via `flow_report_no_update`, marking remaining pending steps as skipped cleanly.
    if (execution.prepared.metadata?.earlyExitRecorded === true) {
      const earlyReason =
        typeof execution.prepared.metadata.earlyExitReason === 'string'
          ? execution.prepared.metadata.earlyExitReason
          : undefined;
      for (const [id, entry] of entries.entries()) {
        if (entry.state.status === 'pending') {
          seq += 1;
          entries.set(id, {
            ...entry,
            state: {
              status: 'skipped',
              required: entry.state.required,
              ...(earlyReason ? { error: earlyReason } : {}),
            },
            seq,
          });
        }
      }
      persistLiveStepResults(store, runs, execution, entries);
      break;
    }
  }

  // Synthesize final run output from leaf/final executed steps.
  const executedEntries = [...entries.entries()]
    .filter(
      ([id, e]) =>
        (!onlyStepId || id === onlyStepId) &&
        e.state.status === 'succeeded' &&
        (e.state.output ?? '').trim().length > 0,
    )
    .sort((a, b) => a[1].seq - b[1].seq);

  const leafExecuted = executedEntries.filter(([id]) => {
    const fwd = (forwardOut.get(id) ?? []).filter((e) => scope.has(e.to));
    return (
      fwd.length === 0 ||
      fwd.every((e) => {
        const targetStatus = entries.get(e.to)?.state.status;
        return !targetStatus || targetStatus === 'skipped' || targetStatus === 'pending';
      })
    );
  });

  const finalNodes = leafExecuted.length > 0 ? leafExecuted : executedEntries.slice(-1);
  const finalText =
    finalNodes.length === 1
      ? (finalNodes[0]![1].state.output ?? '')
      : finalNodes.map(([id, e]) => `### ${stepMap.get(id)?.title || id}\n\n${e.state.output ?? ''}`).join('\n\n');

  if (finalText) execution.delta(finalText);

  const anyOptionalFailed = [...entries.values()].find((e) => !e.state.required && e.state.status === 'failed');
  const stepOutcome = fatalRequiredFailure
    ? { status: 'failed', error: fatalRequiredFailure.error }
    : anyOptionalFailed
      ? { status: 'partial', error: anyOptionalFailed.state.error ?? 'FLOW_STEP_FAILED' }
      : undefined;

  execution.prepared.metadata = {
    ...execution.prepared.metadata,
    stepOutcome,
  };
  persistLiveStepResults(store, runs, execution, entries);

  return {
    text: finalText,
    ...(stepOutcome?.status === 'failed' ? { status: 'failed', error: stepOutcome.error } : { status: 'succeeded' }),
  };
}
