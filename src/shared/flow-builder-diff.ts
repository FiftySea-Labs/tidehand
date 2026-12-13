/**
 * Pure deterministic step-level diff utility for Flow definitions.
 *
 * Intentionally zero DOM/Node dependencies so both the main-process Flow Builder
 * service and the desktop renderer drawer share a single source of truth.
 */

import type { FlowEdge, FlowStepKindShared } from './flow-graph';

export type FlowBuilderStepChangeKind = 'added' | 'changed' | 'removed' | 'linked';

export interface FlowBuilderStepDiffItem {
  stepId: string;
  title: string;
  kind: string;
  change: FlowBuilderStepChangeKind;
}

export interface FlowBuilderStepLike {
  id: string;
  title?: string;
  kind?: FlowStepKindShared | string;
  instruction?: string;
  required?: boolean;
  targetBotId?: string;
  targetFlowId?: string;
  toolName?: string;
  conditionExpr?: string;
  onTrueStepId?: string;
  onFalseStepId?: string;
  nextStepId?: string;
  trueStepId?: string;
  falseStepId?: string;
  branches?: unknown;
  approvalPrompt?: string;
  answerSpec?: string;
  maxIterations?: number;
  repeatable?: boolean;
  position?: { x: number; y: number };
  [key: string]: unknown;
}

export interface FlowDefinition {
  steps?: readonly FlowBuilderStepLike[];
  edges?: readonly FlowEdge[];
}

const NON_CONTENT_STEP_KEYS = new Set([
  'position',
  'onTrueStepId',
  'onFalseStepId',
  'nextStepId',
  'trueStepId',
  'falseStepId',
  'branches',
  'approvedTargetPolicyRank',
]);

function canonicalValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalValue);
  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    const entry = record[key];
    if (entry !== undefined) {
      sorted[key] = canonicalValue(entry);
    }
  }
  return sorted;
}

function canonicalSerialize(value: unknown): string {
  return JSON.stringify(canonicalValue(value));
}

function stepContentSignature(step: FlowBuilderStepLike): string {
  const normalized: Record<string, unknown> = {
    kind: step.kind ?? 'instruction',
  };
  for (const key of Object.keys(step).sort()) {
    if (NON_CONTENT_STEP_KEYS.has(key)) continue;
    const entry = step[key];
    if (entry === undefined) continue;
    if (key === 'kind') continue;
    normalized[key] = canonicalValue(entry);
  }
  return canonicalSerialize(normalized);
}

function normalizedTarget(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function stepLinkSignature(step: FlowBuilderStepLike, edges: readonly FlowEdge[] | undefined): string {
  const outgoingEdges: string[] = [];
  if (Array.isArray(edges)) {
    for (const edge of edges) {
      if (edge && edge.from === step.id && typeof edge.to === 'string') {
        outgoingEdges.push(`${edge.branch ?? 'default'}->${edge.to}`);
      }
    }
  }
  outgoingEdges.sort();
  const uniqueEdges = [...new Set(outgoingEdges)];

  const linkState: Record<string, unknown> = {
    edges: uniqueEdges,
  };
  const nextStepId = normalizedTarget(step.nextStepId);
  if (nextStepId) linkState.nextStepId = nextStepId;
  const trueTarget = normalizedTarget(step.onTrueStepId ?? step.trueStepId);
  if (trueTarget) linkState.trueTarget = trueTarget;
  const falseTarget = normalizedTarget(step.onFalseStepId ?? step.falseStepId);
  if (falseTarget) linkState.falseTarget = falseTarget;
  if (step.branches !== undefined) linkState.branches = canonicalValue(step.branches);

  return canonicalSerialize(linkState);
}

function stepTitle(step: FlowBuilderStepLike): string {
  if (typeof step.title === 'string' && step.title.trim()) {
    return step.title.trim();
  }
  return step.id;
}

function stepKind(step: FlowBuilderStepLike): string {
  return typeof step.kind === 'string' && step.kind.trim() ? step.kind.trim() : 'instruction';
}

/**
 * Computes deterministic step-level differences between two Flow definitions:
 * - New step id -> `'added'`
 * - Deleted step id -> `'removed'`
 * - Same step id with modified title/kind/instruction/config -> `'changed'`
 * - Same step id with only edge/link topology changes -> `'linked'`
 */
export function computeFlowBuilderStepDiff(
  before: FlowDefinition | undefined,
  after: FlowDefinition | undefined,
): FlowBuilderStepDiffItem[] {
  const beforeSteps = Array.isArray(before?.steps) ? before.steps : [];
  const afterSteps = Array.isArray(after?.steps) ? after.steps : [];
  const beforeEdges = Array.isArray(before?.edges) ? before.edges : undefined;
  const afterEdges = Array.isArray(after?.edges) ? after.edges : undefined;

  const beforeMap = new Map<string, FlowBuilderStepLike>();
  for (const step of beforeSteps) {
    if (step && typeof step.id === 'string' && step.id) {
      beforeMap.set(step.id, step);
    }
  }

  const afterMap = new Map<string, FlowBuilderStepLike>();
  for (const step of afterSteps) {
    if (step && typeof step.id === 'string' && step.id) {
      afterMap.set(step.id, step);
    }
  }

  const diff: FlowBuilderStepDiffItem[] = [];

  for (const nextStep of afterSteps) {
    if (!nextStep || typeof nextStep.id !== 'string' || !nextStep.id) continue;
    const prevStep = beforeMap.get(nextStep.id);
    if (!prevStep) {
      diff.push({
        stepId: nextStep.id,
        title: stepTitle(nextStep),
        kind: stepKind(nextStep),
        change: 'added',
      });
      continue;
    }

    if (stepContentSignature(prevStep) !== stepContentSignature(nextStep)) {
      diff.push({
        stepId: nextStep.id,
        title: stepTitle(nextStep),
        kind: stepKind(nextStep),
        change: 'changed',
      });
      continue;
    }

    if (stepLinkSignature(prevStep, beforeEdges) !== stepLinkSignature(nextStep, afterEdges)) {
      diff.push({
        stepId: nextStep.id,
        title: stepTitle(nextStep),
        kind: stepKind(nextStep),
        change: 'linked',
      });
    }
  }

  for (const prevStep of beforeSteps) {
    if (!prevStep || typeof prevStep.id !== 'string' || !prevStep.id) continue;
    if (!afterMap.has(prevStep.id)) {
      diff.push({
        stepId: prevStep.id,
        title: stepTitle(prevStep),
        kind: stepKind(prevStep),
        change: 'removed',
      });
    }
  }

  return diff;
}
