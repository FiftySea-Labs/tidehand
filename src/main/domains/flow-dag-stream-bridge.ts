import { executeDagFlow } from './flow-dag-runner';

type DagFlowArgs = Parameters<typeof executeDagFlow>[0];

/**
 * Builds the streaming adapter between `executeDagFlow` and `RunExecution`,
 * injecting step headings when multiple streamable steps emit text and routing
 * reasoning deltas without mixing them into assistant output.
 */
export function executeDagFlowWithStreamBridge(params: {
  store: DagFlowArgs['store'];
  runs: DagFlowArgs['runs'];
  execution: DagFlowArgs['execution'];
  executeModelStep: DagFlowArgs['executeModelStep'];
  aclStore?: DagFlowArgs['aclStore'];
  dataRoot?: DagFlowArgs['dataRoot'];
}): ReturnType<typeof executeDagFlow> {
  const { store, runs, execution, executeModelStep, aclStore, dataRoot } = params;
  const rawSteps = (
    Array.isArray(execution.prepared.metadata?.allSteps)
      ? execution.prepared.metadata.allSteps
      : Array.isArray(execution.prepared.metadata?.steps)
        ? execution.prepared.metadata.steps
        : []
  ) as Array<{ id?: string; title?: string; kind?: string }>;
  const stepTitles = new Map(
    rawSteps
      .filter((s): s is { id: string; title?: string; kind?: string } => typeof s?.id === 'string')
      .map((s) => [s.id, typeof s.title === 'string' && s.title.trim() ? s.title.trim() : s.id]),
  );
  const conditionStepIds = new Set(
    rawSteps
      .filter((s): s is { id: string; kind?: string } => typeof s?.id === 'string' && s.kind === 'condition')
      .map((s) => s.id),
  );
  const onlyStepId =
    typeof execution.prepared.metadata?.onlyStepId === 'string' && execution.prepared.metadata.onlyStepId
      ? execution.prepared.metadata.onlyStepId
      : undefined;
  const streamableStepCount = onlyStepId ? 1 : rawSteps.filter((s) => s?.kind !== 'condition').length;
  let activeStreamKey: string | undefined;
  let hasStreamedText = false;
  const streamedStepIds = new Set<string>();
  return executeDagFlow({
    store,
    runs,
    execution,
    executeModelStep,
    aclStore,
    dataRoot,
    streamHooks: {
      hasStreamedToExecution: (stepId?: string) => (stepId ? streamedStepIds.has(stepId) : hasStreamedText),
      onStepDelta: (event) => {
        if (!event.chunk || conditionStepIds.has(event.stepId)) return;
        if (event.kind === 'reasoning_delta') {
          execution.reasoningDelta?.(event.chunk);
          return;
        }
        const streamKey = `${event.stepId}:${event.iteration}`;
        if (activeStreamKey !== streamKey) {
          if (streamableStepCount > 1 || hasStreamedText) {
            const label = stepTitles.get(event.stepId) ?? event.stepId;
            execution.delta(`${hasStreamedText ? '\n\n' : ''}### ${label}\n\n`);
          }
          activeStreamKey = streamKey;
        }
        hasStreamedText = true;
        streamedStepIds.add(event.stepId);
        execution.delta(event.chunk);
      },
    },
  });
}
