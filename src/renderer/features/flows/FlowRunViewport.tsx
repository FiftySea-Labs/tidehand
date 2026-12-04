import type { Run } from '../../../shared/host';
import { RunDetailCanvas } from '../../shared/execution/run-detail/RunDetailCanvas';
import type { Flow } from './live-types';

/**
 * Embedded Flow Run viewport inside the Flow Runs split pane.
 * Delegates all rendering, timeline inspection, failure diagnosis, and audit drawers
 * to the shared `RunDetailCanvas` so Flow Runs and standalone Runs stay 100% consistent.
 */
export function FlowRunViewport(props: {
  flow: Flow;
  run: Run;
  onSelectRun: (runId: string) => void;
  onRerun: (run: Run) => void;
  onHandoff: (run: Run) => void;
  onRunFromStep?: (stepId: string) => void;
  onRunSoloStep?: (stepId: string) => void;
  onNotice: (text: string) => void;
  scrollStage?: HTMLElement;
  scrollContainer?: HTMLElement;
}) {
  return (
    <RunDetailCanvas
      run={props.run}
      mode="embedded"
      executorName={props.flow.name}
      flow={props.flow}
      onSelectRun={props.onSelectRun}
      onRerun={props.onRerun}
      onHandoff={props.onHandoff}
      onRunFromStep={props.onRunFromStep}
      onRunSoloStep={props.onRunSoloStep}
      onNotice={props.onNotice}
      scrollStage={props.scrollStage}
      scrollContainer={props.scrollContainer}
    />
  );
}
