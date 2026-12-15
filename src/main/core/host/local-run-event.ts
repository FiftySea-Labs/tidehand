import type { Data, Run } from '../../../shared/host';

export interface LocalRuntimeRunEvent {
  runId: string;
  seq: number;
  type: string;
  payload: Record<string, unknown>;
}

/**
 * Maps internal runtime events into ephemeral `local_run_event` payloads matching
 * the remote topic event schema so Desktop Local Mode streams deltas directly
 * without triggering full `runs.list` IPC refetches.
 */
export function mapLocalRuntimeRunEvent(
  event: { runId: string; seq: number; type: string; payload: Data },
  run: Run,
): LocalRuntimeRunEvent | null {
  const mappedType =
    event.type === 'delta'
      ? 'run.delta'
      : event.type === 'reasoning_delta'
        ? 'run.reasoning'
        : event.type === 'step_note'
          ? 'run.stepNote'
          : event.type === 'step' || event.type === 'tool_start' || event.type === 'tool_end'
            ? 'run.step'
            : event.type === 'dag_steps'
              ? 'run.dagSteps'
              : event.type === 'ui_block'
                ? 'run.uiBlock'
                : event.type === 'steer_injected'
                  ? 'run.steer'
                  : event.type === 'settled'
                    ? 'run.settled'
                    : event.type === 'preparing' ||
                        event.type === 'started' ||
                        event.type === 'waiting' ||
                        event.type === 'resumed' ||
                        event.type === 'cancelling' ||
                        (event.type === 'attempt_phase' && typeof event.payload.runStatus === 'string')
                      ? 'run.status'
                      : null;
  if (!mappedType) return null;
  return {
    runId: event.runId,
    seq: event.seq,
    type: mappedType,
    payload: {
      runId: event.runId,
      rawType: event.type,
      ...event.payload,
      ...(mappedType === 'run.status' && !event.payload.status && !event.payload.runStatus
        ? { status: run.status }
        : {}),
    },
  };
}
