/**
 * Flow-scoped AI Flow Builder service.
 *
 * Provides lightweight, owner-only RPC handlers (`getState`, `send`, `clear`)
 * backed by per-Flow persisted messages (`flow_builder_messages`, capped at 30)
 * without creating any hidden BOT entity.
 */

import {
  computeFlowBuilderStepDiff,
  type FlowBuilderStepDiffItem,
  type FlowDefinition,
} from '../../shared/flow-builder-diff';
import {
  type Data,
  type Handlers,
  HostError,
  type Item,
  type PreparedRun,
  type Run,
  type Store,
} from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { isOwnerPolicy, OWNER_PRINCIPAL_ID, type RemoteAclStore } from '../remote/acl';
import { id, optionalText, read, text } from './common';
import { GET_FLOW_RUN_SPEC, LIST_FLOW_RUNS_SPEC, UPDATE_FLOW_SPEC } from './flow-lifecycle-tools';
import type { Flow, FlowStep } from './flows/types';
import { GET_FLOW_SPEC } from './object-calls';
import { toToolDefinition } from './tool-registry';

export const FLOW_BUILDER_MESSAGES_TABLE = 'flow_builder_messages';
export const FLOW_BUILDER_MAX_MESSAGES = 30;
export const FLOW_BUILDER_MAX_TEXT_CHARS = 8_000;
export const FLOW_BUILDER_ALLOWED_TOOLS = ['get_flow', 'update_flow', 'list_flow_runs', 'get_flow_run'] as const;

const MAX_PROMPT_HISTORY_TURNS = 10;
const MAX_PROMPT_HISTORY_ENTRY_CHARS = 800;

export interface FlowBuilderMessage extends Item {
  id: string;
  flowId: string;
  role: 'user' | 'assistant';
  text: string;
  selectedStepId?: string;
  beforeVersion?: number;
  afterVersion?: number;
  stepDiff?: FlowBuilderStepDiffItem[];
  error?: string;
  requestId?: string;
  seq?: number;
  createdAt: number;
}

export interface FlowBuilderStateResponse {
  flowId: string;
  messages: FlowBuilderMessage[];
  activeRunId?: string;
}

export interface FlowBuilderSendResponse {
  ok: true;
  message: FlowBuilderMessage;
  flowVersion: number;
  stepDiff: FlowBuilderStepDiffItem[];
}

export interface FlowBuilderClearResponse {
  ok: true;
  flowId: string;
  cleared: number;
}

export interface FlowBuilderTurnInput {
  flow: Flow;
  text: string;
  selectedStepId?: string;
  history: FlowBuilderMessage[];
  promptContext: string;
  allowedTools: readonly string[];
  signal: AbortSignal;
}

export interface FlowBuilderTurnResult {
  text: string;
  runId?: string;
  error?: string;
  mutatedFlow?: boolean;
}

export interface FlowBuilderServiceDeps {
  store: Store;
  aclStore?: RemoteAclStore;
  runBuilderTurn: (input: FlowBuilderTurnInput) => Promise<FlowBuilderTurnResult>;
  onFlowUpdated?: (flowId: string) => void;
  now?: () => number;
}

export interface FlowBuilderService {
  getState: (input: Data) => FlowBuilderStateResponse;
  send: (input: Data) => Promise<FlowBuilderSendResponse>;
  clear: (input: Data) => FlowBuilderClearResponse;
  handlers: Handlers;
  dispose: () => void;
}

type FlowWithOptionalDefinition = Flow & { definition?: FlowDefinition };

function escapeXmlAttr(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function truncateInline(value: string, maxChars: number): string {
  const compact = value.replace(/\s+/g, ' ').trim();
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, Math.max(0, maxChars - 1))}…`;
}

function extractFlowDefinition(flow: FlowWithOptionalDefinition | undefined): FlowDefinition | undefined {
  if (!flow) return undefined;
  if (flow.definition && Array.isArray(flow.definition.steps)) {
    return {
      steps: flow.definition.steps,
      ...(Array.isArray(flow.definition.edges) ? { edges: flow.definition.edges } : {}),
    };
  }
  return {
    steps: Array.isArray(flow.steps) ? flow.steps : [],
    ...(Array.isArray(flow.edges) ? { edges: flow.edges } : {}),
  };
}

function assertOwnerCaller(input: Data, aclStore?: RemoteAclStore): void {
  const origin =
    input.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
      ? (input.origin as Data)
      : undefined;
  const principalId =
    typeof origin?.principalId === 'string' && origin.principalId.trim()
      ? origin.principalId.trim()
      : typeof input.principalId === 'string' && input.principalId.trim()
        ? input.principalId.trim()
        : OWNER_PRINCIPAL_ID;

  if (principalId !== OWNER_PRINCIPAL_ID) {
    throw new HostError('ACL_FORBIDDEN', {
      principalId,
      reason: 'Flow Builder is restricted to the host owner.',
    });
  }

  const policy = aclStore?.resolvePolicy(principalId);
  if (policy && !isOwnerPolicy(policy)) {
    throw new HostError('ACL_FORBIDDEN', {
      principalId,
      reason: 'Flow Builder is restricted to the host owner.',
    });
  }
}

function sortMessagesChronologically(messages: FlowBuilderMessage[]): FlowBuilderMessage[] {
  return [...messages].sort((a, b) => {
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
    const seqA = typeof a.seq === 'number' ? a.seq : 0;
    const seqB = typeof b.seq === 'number' ? b.seq : 0;
    if (seqA !== seqB) return seqA - seqB;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

function formatStepSummaryLine(step: FlowStep, index: number): string {
  const label = step.title?.trim() || step.id;
  const kind = step.kind ?? 'instruction';
  return `${index + 1}. [${step.id}] ${label} (${kind})`;
}

/**
 * Builds the concise prompt context injected into each Flow-scoped AI Builder turn.
 */
export function buildFlowBuilderPromptContext(
  flow: Flow,
  selectedStepId?: string,
  history?: readonly FlowBuilderMessage[],
): string {
  const attrs = [
    `flowId="${escapeXmlAttr(flow.id)}"`,
    `version="${escapeXmlAttr(String(flow.version))}"`,
    ...(selectedStepId ? [`selectedStepId="${escapeXmlAttr(selectedStepId)}"`] : []),
  ];
  const edges = Array.isArray(flow.edges) ? flow.edges : [];
  const executionMode = flow.executionMode ?? (edges.length > 0 ? 'dag' : 'single_turn');
  const lines: string[] = [
    `<flow-builder-context ${attrs.join(' ')} />`,
    `Flow: ${flow.name} (id=${flow.id}, version=${flow.version})`,
    `Execution mode: ${executionMode}`,
  ];

  if (flow.goal?.trim()) {
    lines.push(`Goal: ${truncateInline(flow.goal, 400)}`);
  }

  const steps = Array.isArray(flow.steps) ? flow.steps : [];
  if (steps.length > 0) {
    lines.push('Steps:');
    for (let i = 0; i < steps.length; i += 1) {
      lines.push(`  ${formatStepSummaryLine(steps[i]!, i)}`);
    }
  }

  if (edges.length > 0) {
    lines.push('Edges:');
    for (const edge of edges) {
      const branchSuffix = edge.branch ? ` [${edge.branch}]` : '';
      lines.push(`  - ${edge.from} -> ${edge.to}${branchSuffix}`);
    }
  }

  if (selectedStepId) {
    const selectedIndex = steps.findIndex((step) => step.id === selectedStepId);
    const selectedStep = selectedIndex >= 0 ? steps[selectedIndex] : undefined;
    if (selectedStep) {
      lines.push(
        `Selected step (#${selectedIndex + 1}): id=${selectedStep.id}, title="${selectedStep.title?.trim() || selectedStep.id}", kind=${selectedStep.kind ?? 'instruction'}`,
      );
      if (selectedStep.instruction?.trim()) {
        lines.push(`  instruction: ${truncateInline(selectedStep.instruction, 400)}`);
      }
      if (selectedStep.conditionExpr?.trim()) {
        lines.push(`  conditionExpr: ${truncateInline(selectedStep.conditionExpr, 240)}`);
      }
    }
  }

  lines.push(
    `Scope: Only inspect or update this Flow using ${FLOW_BUILDER_ALLOWED_TOOLS.join(', ')}. Do not run shell commands or modify files outside the Flow definition.`,
  );

  const recentHistory = (history ?? []).slice(-MAX_PROMPT_HISTORY_TURNS);
  if (recentHistory.length > 0) {
    lines.push('Recent builder conversation:');
    for (const msg of recentHistory) {
      const roleLabel = msg.role === 'user' ? 'User' : 'Assistant';
      const body = msg.text.trim()
        ? truncateInline(msg.text, MAX_PROMPT_HISTORY_ENTRY_CHARS)
        : msg.error
          ? `[error: ${truncateInline(msg.error, 200)}]`
          : '';
      if (body) {
        lines.push(`  ${roleLabel}: ${body}`);
      }
    }
  }

  return lines.join('\n');
}

export function prepareFlowBuilderRun(store: Store, run: Run): PreparedRun {
  const flowId = run.request.executor.id;
  const flow = read<Flow>(store, STORE_TABLES.flows, flowId, 'FLOW_NOT_FOUND');
  if (flow.archived) throw new HostError('FLOW_ARCHIVED', { flowId });
  const promptContext = typeof run.request.input?.promptContext === 'string' ? run.request.input.promptContext : '';
  const userText = typeof run.request.input?.text === 'string' ? run.request.input.text : '';
  const builderSpecs = [GET_FLOW_SPEC, UPDATE_FLOW_SPEC, LIST_FLOW_RUNS_SPEC, GET_FLOW_RUN_SPEC];
  return {
    messages: [
      {
        role: 'system',
        content: [
          `You are editing the TideHand Flow "${flow.name}" (id: ${flow.id}, v${flow.version}).`,
          'Make minimal, precise edits using only `get_flow`, `update_flow`, `list_flow_runs`, and `get_flow_run`.',
          'Prefer incremental `update_flow` ops over rewriting unrelated steps, and summarize what changed concisely.',
        ].join('\n'),
      },
      {
        role: 'user',
        content: promptContext ? `${promptContext}\n\nUser request:\n${userText}` : userText,
      },
    ],
    tools: builderSpecs.map((spec) => toToolDefinition(spec)),
    sessionMode: 'new_ephemeral',
    selection: flow.selection,
    contextFingerprint: `flow-builder:${flow.id}:v${flow.version}`,
    metadata: {
      definitionVersion: flow.version,
      flowBuilder: true,
    },
  };
}

export function createFlowBuilderService(deps: FlowBuilderServiceDeps): FlowBuilderService {
  const { store, aclStore, runBuilderTurn, onFlowUpdated } = deps;
  const clock = () => deps.now?.() ?? Date.now();
  const activeRuns = new Map<string, { runId: string; controller: AbortController }>();
  const clearEpochs = new Map<string, number>();
  let messageSeq = 0;

  function didRunMutateFlow(turnRunId: string | undefined): boolean {
    if (!turnRunId) return false;
    return store
      .list<Item & { runId?: string; toolName?: string; status?: string }>(STORE_TABLES.tool_receipts)
      .some((row) => row.runId === turnRunId && row.toolName === 'update_flow' && row.status === 'confirmed');
  }

  function nextSeq(): number {
    messageSeq += 1;
    return messageSeq;
  }

  function listFlowMessages(flowId: string): FlowBuilderMessage[] {
    const rows = store
      .list<FlowBuilderMessage>(FLOW_BUILDER_MESSAGES_TABLE)
      .filter((row) => row && row.flowId === flowId);
    return sortMessagesChronologically(rows);
  }

  function pruneFlowMessages(flowId: string): FlowBuilderMessage[] {
    const ordered = listFlowMessages(flowId);
    if (ordered.length <= FLOW_BUILDER_MAX_MESSAGES) return ordered;
    const excessCount = ordered.length - FLOW_BUILDER_MAX_MESSAGES;
    const toRemove = ordered.slice(0, excessCount);
    for (const item of toRemove) {
      store.remove(FLOW_BUILDER_MESSAGES_TABLE, item.id);
    }
    return ordered.slice(excessCount);
  }

  function getFlow(flowId: string): Flow {
    return read<Flow>(store, STORE_TABLES.flows, flowId, 'FLOW_NOT_FOUND');
  }

  function getState(input: Data): FlowBuilderStateResponse {
    assertOwnerCaller(input, aclStore);
    const flowId = text(input.flowId ?? input.id, 'flowId', 200);
    getFlow(flowId);
    const messages = listFlowMessages(flowId).slice(-FLOW_BUILDER_MAX_MESSAGES);
    const active = activeRuns.get(flowId);
    return {
      flowId,
      messages,
      ...(active ? { activeRunId: active.runId } : {}),
    };
  }

  async function send(input: Data): Promise<FlowBuilderSendResponse> {
    assertOwnerCaller(input, aclStore);
    const flowId = text(input.flowId ?? input.id, 'flowId', 200);
    const promptText = text(input.text, 'text', FLOW_BUILDER_MAX_TEXT_CHARS);
    const selectedStepId = optionalText(input.selectedStepId, 'selectedStepId', 120);
    const reqId = optionalText(input.requestId, 'requestId', 160);

    const flow = getFlow(flowId) as FlowWithOptionalDefinition;
    if (flow.archived) {
      throw new HostError('FLOW_ARCHIVED', { id: flowId });
    }

    const existingHistory = listFlowMessages(flowId);
    if (reqId) {
      const existingReply = existingHistory.find((msg) => msg.role === 'assistant' && msg.requestId === reqId);
      if (existingReply) {
        return {
          ok: true,
          message: existingReply,
          flowVersion: existingReply.afterVersion ?? flow.version,
          stepDiff: existingReply.stepDiff ?? [],
        };
      }
    }

    if (activeRuns.has(flowId)) {
      throw new HostError('FLOW_BUSY', { id: flowId });
    }

    const beforeVersion = flow.version;
    const beforeDefinition = structuredClone(extractFlowDefinition(flow));
    const capturedClearEpoch = clearEpochs.get(flowId) ?? 0;
    const userMessage: FlowBuilderMessage = {
      id: `fbm_${id()}`,
      flowId,
      role: 'user',
      text: promptText,
      ...(selectedStepId ? { selectedStepId } : {}),
      ...(reqId ? { requestId: reqId } : {}),
      seq: nextSeq(),
      createdAt: clock(),
    };
    store.put<FlowBuilderMessage>(FLOW_BUILDER_MESSAGES_TABLE, userMessage);
    pruneFlowMessages(flowId);

    const controller = new AbortController();
    const runId = `fb_${id()}`;
    activeRuns.set(flowId, { runId, controller });

    const promptContext = buildFlowBuilderPromptContext(flow, selectedStepId, existingHistory);
    let replyText = '';
    let replyError: string | undefined;
    let turnRunId: string | undefined;
    let explicitMutatedFlow: boolean | undefined;

    try {
      const result = await runBuilderTurn({
        flow,
        text: promptText,
        ...(selectedStepId ? { selectedStepId } : {}),
        history: existingHistory,
        promptContext,
        allowedTools: FLOW_BUILDER_ALLOWED_TOOLS,
        signal: controller.signal,
      });
      replyText = typeof result?.text === 'string' ? result.text.trim() : '';
      if (typeof result?.runId === 'string' && result.runId.trim()) {
        turnRunId = result.runId.trim();
      }
      if (typeof result?.mutatedFlow === 'boolean') {
        explicitMutatedFlow = result.mutatedFlow;
      }
      if (typeof result?.error === 'string' && result.error.trim()) {
        replyError = result.error.trim();
      }
    } catch (err) {
      replyError = err instanceof Error ? err.message : String(err);
    } finally {
      activeRuns.delete(flowId);
    }

    const afterFlow = store.get<FlowWithOptionalDefinition>(STORE_TABLES.flows, flowId);
    const flowDeleted = !afterFlow;
    const historyCleared = (clearEpochs.get(flowId) ?? 0) !== capturedClearEpoch;
    const afterVersion = afterFlow?.version ?? beforeVersion;
    const builderMutatedFlow =
      !flowDeleted &&
      (typeof explicitMutatedFlow === 'boolean'
        ? explicitMutatedFlow
        : turnRunId
          ? didRunMutateFlow(turnRunId)
          : !replyError && afterVersion !== beforeVersion);
    const stepDiff = builderMutatedFlow
      ? computeFlowBuilderStepDiff(beforeDefinition, extractFlowDefinition(afterFlow))
      : [];
    const recordVersions = builderMutatedFlow && afterVersion !== beforeVersion;

    const assistantMessage: FlowBuilderMessage = {
      id: `fbm_${id()}`,
      flowId,
      role: 'assistant',
      text: replyText,
      ...(recordVersions ? { beforeVersion, afterVersion } : {}),
      stepDiff,
      ...(replyError ? { error: replyError } : {}),
      ...(reqId ? { requestId: reqId } : {}),
      seq: nextSeq(),
      createdAt: clock(),
    };

    if (flowDeleted) {
      store.remove(FLOW_BUILDER_MESSAGES_TABLE, userMessage.id);
    } else if (!historyCleared) {
      store.put<FlowBuilderMessage>(FLOW_BUILDER_MESSAGES_TABLE, assistantMessage);
      pruneFlowMessages(flowId);
    }

    if (!flowDeleted && recordVersions) {
      onFlowUpdated?.(flowId);
    }

    return {
      ok: true,
      message: assistantMessage,
      flowVersion: afterVersion,
      stepDiff,
    };
  }

  function clear(input: Data): FlowBuilderClearResponse {
    assertOwnerCaller(input, aclStore);
    const flowId = text(input.flowId ?? input.id, 'flowId', 200);
    getFlow(flowId);
    clearEpochs.set(flowId, (clearEpochs.get(flowId) ?? 0) + 1);
    const messages = listFlowMessages(flowId);
    for (const message of messages) {
      store.remove(FLOW_BUILDER_MESSAGES_TABLE, message.id);
    }
    return {
      ok: true,
      flowId,
      cleared: messages.length,
    };
  }

  function dispose(): void {
    for (const active of activeRuns.values()) {
      active.controller.abort();
    }
    activeRuns.clear();
  }

  const handlers: Handlers = {
    'flows.builder.getState': (input) => getState(input),
    'flows.builder.send': (input) => send(input),
    'flows.builder.clear': (input) => clear(input),
  };

  return {
    getState,
    send,
    clear,
    handlers,
    dispose,
  };
}
