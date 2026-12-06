import { Show } from 'solid-js';
import type { AttachmentMeta, Run, TurnChangeSetSummary } from '../../../../shared/host';
import { FeedbackBundleModal } from '../../../features/diagnostics/FeedbackBundleModal';
import { FlowHandoffModal } from '../../../features/flows/FlowHandoffModal';
import type { Flow } from '../../../features/flows/live-types';
import { AttachmentPreviewModal, type ArtifactPreviewTarget } from '../AttachmentPreviewModal';
import { TurnDiffModal } from '../TurnDiffModal';
import { RunDiagnoseModal } from './RunDiagnoseModal';

export interface RunDetailModalsProps {
  run: Run;
  flow?: Flow;
  isFlowRun: boolean;
  executorId: string;
  previewArtifact?: ArtifactPreviewTarget;
  onClosePreviewArtifact: () => void;
  previewAttachment?: AttachmentMeta;
  onClosePreviewAttachment: () => void;
  inspectDiff?: { changeSet: TurnChangeSetSummary; initialFile?: string };
  onCloseInspectDiff: () => void;
  diagBundleOpen: boolean;
  onCloseDiagBundle: () => void;
  diagnoseModalOpen: boolean;
  diagnosisPrompt: string;
  onCloseDiagnoseModal: () => void;
  handoffModalOpen: boolean;
  onCloseHandoffModal: () => void;
}

export function RunDetailModals(props: RunDetailModalsProps) {
  return (
    <>
      <Show when={props.previewArtifact} keyed>
        {(item) => <AttachmentPreviewModal artifact={item} onClose={props.onClosePreviewArtifact} />}
      </Show>

      <Show when={props.previewAttachment} keyed>
        {(att) => (
          <AttachmentPreviewModal
            owner={props.run.request.executor}
            attachment={att}
            onClose={props.onClosePreviewAttachment}
          />
        )}
      </Show>

      <Show when={props.inspectDiff} keyed>
        {(target) => (
          <TurnDiffModal
            flowId={props.isFlowRun ? props.executorId : undefined}
            botId={!props.isFlowRun ? props.executorId : undefined}
            changeSet={target.changeSet}
            initialFile={target.initialFile}
            onClose={props.onCloseInspectDiff}
          />
        )}
      </Show>

      <Show when={props.diagBundleOpen}>
        <FeedbackBundleModal
          mode="run"
          runId={props.run.id}
          errorRef={props.run.errorDetail?.errRef}
          desktop
          onClose={props.onCloseDiagBundle}
        />
      </Show>

      <Show when={props.diagnoseModalOpen}>
        <RunDiagnoseModal
          defaultBotId={!props.isFlowRun ? props.executorId : undefined}
          prompt={props.diagnosisPrompt}
          onClose={props.onCloseDiagnoseModal}
        />
      </Show>

      <Show when={props.handoffModalOpen && props.flow}>
        {(flow) => <FlowHandoffModal flow={flow()} run={props.run} onClose={props.onCloseHandoffModal} />}
      </Show>
    </>
  );
}
