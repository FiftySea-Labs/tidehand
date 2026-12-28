import { Show } from 'solid-js';
import type { Run } from '../../../../shared/host';
import { refreshHostViews } from '../../../app/host';
import { go } from '../../../app/navigation';
import { usePreferences } from '../../../i18n/preferences';
import { Modal } from '../../../ui/components';
import { FlowEditor } from '../FlowEditor';
import { FlowHandoffModal } from '../FlowHandoffModal';
import { FlowStartModal } from '../FlowStartModal';
import type { Flow } from '../live-types';

export interface FlowPageModalsProps {
  flow: Flow;
  flowPath: string;
  surface: 'canvas' | 'runs';
  starting: boolean;
  startStepOptions: { fromStepId?: string; onlyStepId?: string } | undefined;
  initialShowOverride: boolean;
  onCloseStart: () => void;
  onFocusRun: (runId: string, switchToRuns: boolean) => void;
  rerunTarget: Run | undefined;
  onCloseRerun: () => void;
  reuseRunId: string | undefined;
  priorRun: Run | undefined;
  ownsPriorRun: boolean;
  handoffTarget: Run | undefined;
  onCloseHandoff: () => void;
  editing: boolean;
  onCloseEdit: () => void;
}

export function FlowPageModals(props: FlowPageModalsProps) {
  const { t } = usePreferences();

  return (
    <>
      <Show when={props.starting}>
        <FlowStartModal
          flow={props.flow}
          fromStepId={props.startStepOptions?.fromStepId}
          onlyStepId={props.startStepOptions?.onlyStepId}
          initialShowOverride={props.initialShowOverride}
          onClose={props.onCloseStart}
          onStart={(runId) => props.onFocusRun(runId, props.surface === 'runs')}
        />
      </Show>

      <Show when={props.rerunTarget}>
        {(target) => (
          <FlowStartModal
            flow={props.flow}
            previousRunId={target().id}
            previousInput={target().request.input}
            onClose={props.onCloseRerun}
            onStart={(runId) => props.onFocusRun(runId, true)}
          />
        )}
      </Show>

      <Show when={props.reuseRunId && !props.flow.archived && props.ownsPriorRun}>
        <FlowStartModal
          flow={props.flow}
          previousRunId={props.reuseRunId}
          previousInput={props.priorRun?.request.input}
          onClose={() => go(props.flowPath)}
          onStart={(runId) => props.onFocusRun(runId, true)}
        />
      </Show>

      <Show when={props.handoffTarget}>
        {(target) => <FlowHandoffModal flow={props.flow} run={target()} onClose={props.onCloseHandoff} />}
      </Show>

      <Show when={props.editing}>
        <Modal title={t('desktop.flows.editBasics')} class="modal-wide" onClose={props.onCloseEdit}>
          <FlowEditor
            flow={props.flow}
            onSave={() => {
              props.onCloseEdit();
              refreshHostViews();
            }}
          />
        </Modal>
      </Show>
    </>
  );
}
