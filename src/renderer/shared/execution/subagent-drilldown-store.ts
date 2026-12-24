import { createSignal } from 'solid-js';

export interface SubagentDrilldownTarget {
  readonly childRunId: string;
  readonly role: string;
  readonly harnessKind?: string;
  readonly modelId?: string;
}

export interface SubagentMergeAssistRequest {
  readonly id: number;
  readonly prompt: string;
}

const [target, setTarget] = createSignal<SubagentDrilldownTarget | undefined>(undefined);
const [mergeAssist, setMergeAssist] = createSignal<SubagentMergeAssistRequest | undefined>(undefined);
let nextMergeAssistId = 1;

export function subagentDrilldownTarget(): SubagentDrilldownTarget | undefined {
  return target();
}

export function openSubagentDrilldown(next: SubagentDrilldownTarget): void {
  if (!next.childRunId.trim()) return;
  setTarget(next);
}

export function closeSubagentDrilldown(): void {
  setTarget(undefined);
}

export function pendingSubagentMergeAssist(): SubagentMergeAssistRequest | undefined {
  return mergeAssist();
}

export function requestSubagentMergeAssist(prompt: string): void {
  const trimmed = prompt.trim();
  if (!trimmed) return;
  const id = nextMergeAssistId;
  nextMergeAssistId += 1;
  setMergeAssist({ id, prompt: trimmed });
}

export function consumeSubagentMergeAssist(id: number): void {
  setMergeAssist((prev) => (prev && prev.id === id ? undefined : prev));
}
