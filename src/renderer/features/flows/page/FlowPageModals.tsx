import { Show } from 'solid-js';
import type { Run } from '../../../../shared/host';
import { refreshHostViews } from '../../../app/host';
import { go } from '../../../app/navigation';
import { usePreferences } from '../../../i18n/preferences';
import { Action, Field, Modal } from '../../../ui/components';
import { CommandButton, ErrorNotice } from '../../../ui/live';
import { FlowEditor } from '../FlowEditor';
import { FlowHandoffModal } from '../FlowHandoffModal';
import { FlowStartModal } from '../FlowStartModal';
import type { Flow } from '../live-types';

export interface FlowPageModalsProps {
  flow: Flow;
  flowPath: string;
  surface: 'canvas' | 'runs';
  quickActionPending: boolean;
  importing: boolean;
  importText: string;
  onImportTextChange: (value: string) => void;
  onCloseImport: () => void;
  onSubmitImport: () => void;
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
  archiveConfirm: boolean;
  archiveError: unknown;
  onSetArchiveError: (error: unknown) => void;
  onCloseArchiveConfirm: () => void;
}

export function FlowPageModals(props: FlowPageModalsProps) {
  const { t } = usePreferences();

  return (
    <>
      <Show when={props.importing}>
        <Modal title={t('desktop.flows.importFlowFlowJson')} onClose={props.onCloseImport}>
          <div class="live-stack">
            <Field
              label={t('desktop.flows.pasteExportedFlowJson')}
              multiline
              value={props.importText}
              onInput={props.onImportTextChange}
            />
            <div class="dialog-footer-actions">
              <Action onClick={props.onCloseImport}>{t('desktop.base.cancel')}</Action>
              <Action
                primary
                disabled={!props.importText.trim() || props.quickActionPending}
                onClick={props.onSubmitImport}
              >
                {t('desktop.flows.importPaused')}
              </Action>
            </div>
          </div>
        </Modal>
      </Show>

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
        <Modal title={t('desktop.flows.editBasics')} onClose={props.onCloseEdit}>
          <FlowEditor
            flow={props.flow}
            onSave={() => {
              props.onCloseEdit();
              refreshHostViews();
            }}
          />
        </Modal>
      </Show>

      <Show when={props.archiveConfirm}>
        <Modal
          title={props.flow.archived ? t('desktop.flows.restoreFlow') : t('desktop.flows.archiveFlow')}
          onClose={props.onCloseArchiveConfirm}
        >
          <div class="live-stack">
            <p>
              {props.flow.archived
                ? t('desktop.flows.restoreThisFlowToActive')
                : t('desktop.flows.archiveThisFlowAndStop')}
            </p>
            <ErrorNotice error={props.archiveError} />
            <div class="dialog-footer-actions">
              <Action
                onClick={() => {
                  props.onSetArchiveError(undefined);
                  props.onCloseArchiveConfirm();
                }}
              >
                {t('desktop.base.cancel')}
              </Action>
              <CommandButton
                primary
                suppressInlineError
                onError={props.onSetArchiveError}
                action={props.flow.archived ? 'flows.restore' : 'flows.archive'}
                label={props.flow.archived ? t('desktop.flows.restoreFlow') : t('desktop.flows.archiveFlow')}
                input={() => ({ id: props.flow.id, expectedVersion: props.flow.version })}
                onSuccess={() => {
                  props.onCloseArchiveConfirm();
                  if (props.flow.archived) go('flows/archived');
                }}
              />
            </div>
          </div>
        </Modal>
      </Show>
    </>
  );
}
