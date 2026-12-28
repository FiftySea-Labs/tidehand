import { createSignal, For, Show } from 'solid-js';
import type { Data, ModelSelection } from '../../../shared/host';
import { invoke, requestId } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { canSelectFlowRunModelForHost } from '../../app/remote-privilege-gates';
import { usePreferences } from '../../i18n/preferences';
import { Modal } from '../../ui/components';
import { LiveForm } from '../../ui/live';
import { ModelPicker } from '../settings/ModelPicker';
import { FlowInputFields, encodeInput, gatherInputs } from './FlowEditor';
import type { Flow, FlowInputPreset } from './live-types';

/**
 * Parameterized Flow launch and rerun modal with quick input presets,
 * rich field pickers (attachments/folders/choices), and optional per-run model override.
 */
export function FlowStartModal(props: {
  flow: Flow;
  previousRunId?: string;
  previousInput?: Data;
  fromStepId?: string;
  onlyStepId?: string;
  initialShowOverride?: boolean;
  onClose: () => void;
  onStart: (runId: string) => void;
}) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const canSelectModel = () => canSelectFlowRunModelForHost(remote.activeHost(), props.flow.id);
  const [values, setValues] = createSignal<Record<string, string>>(
    Object.fromEntries(Object.entries(props.previousInput ?? {}).map(([key, value]) => [key, encodeInput(value)])),
  );
  const [activePreset, setActivePreset] = createSignal<string>();
  const [showOverride, setShowOverride] = createSignal(Boolean(props.initialShowOverride));
  const [modelOverride, setModelOverride] = createSignal<ModelSelection | undefined>();

  function applyPreset(preset: FlowInputPreset) {
    setActivePreset(preset.id);
    const next = Object.fromEntries(Object.entries(preset.values).map(([k, v]) => [k, encodeInput(v)]));
    setValues((old) => ({ ...old, ...next }));
  }

  const stepOptions = () => ({
    ...(props.fromStepId ? { fromStepId: props.fromStepId } : {}),
    ...(props.onlyStepId ? { onlyStepId: props.onlyStepId } : {}),
  });

  return (
    <Modal
      title={props.previousRunId ? t('desktop.flows.runAgain2') : t('desktop.base.run')}
      class={showOverride() ? 'modal-wide' : undefined}
      onClose={props.onClose}
    >
      <LiveForm
        label={t('desktop.base.run')}
        onSubmit={() => {
          const input = gatherInputs(props.flow.inputFields, values());
          const override = canSelectModel() ? modelOverride() : undefined;
          return props.previousRunId
            ? invoke<{ runId: string }>('flows.rerun', {
                runId: props.previousRunId,
                requestId: requestId(),
                input,
                ...stepOptions(),
                ...(override ? { modelOverride: override } : {}),
              })
            : invoke<{ runId: string }>('flows.start', {
                flowId: props.flow.id,
                requestId: requestId(),
                input,
                ...stepOptions(),
                ...(override ? { modelOverride: override } : {}),
              });
        }}
        onSuccess={(result) => props.onStart((result as { runId: string }).runId)}
      >
        <Show when={props.fromStepId || props.onlyStepId}>
          <p class="muted">
            {props.onlyStepId
              ? t('desktop.flows.soloTestStep', { onlyStepId: props.onlyStepId })
              : t('desktop.flows.startFromStep', { fromStepId: props.fromStepId ?? '' })}
          </p>
        </Show>
        <Show when={props.previousInput}>
          <p class="muted">{t('desktop.flows.reviewOrTweakThePrevious')}</p>
        </Show>
        <Show when={(props.flow.inputPresets?.length ?? 0) > 0}>
          <div class="flow-preset-bar">
            <span class="muted">{t('desktop.flows.presets')}</span>
            <div class="flow-preset-chips">
              <For each={props.flow.inputPresets}>
                {(preset) => (
                  <button
                    type="button"
                    class={['flow-preset-chip', { 'is-selected': activePreset() === preset.id }]}
                    onClick={() => applyPreset(preset)}
                  >
                    {preset.name}
                  </button>
                )}
              </For>
            </div>
          </div>
        </Show>
        <FlowInputFields
          flowId={props.flow.id}
          fields={props.flow.inputFields}
          values={values()}
          onChange={(key, value) => {
            setActivePreset(undefined);
            setValues((old) => ({ ...old, [key]: value }));
          }}
        />
        <Show when={!props.flow.inputFields.length}>
          <p class="live-wrap">{props.flow.goal}</p>
        </Show>
        <Show when={canSelectModel()}>
          <div class="flow-start-override">
            <button type="button" class="text-link" onClick={() => setShowOverride((v) => !v)}>
              {showOverride() ? t('desktop.flows.hideModelOverride') : t('desktop.flows.overrideModelForThisRun')}
            </button>
            <Show when={showOverride()}>
              <ModelPicker
                label={t('desktop.base.modelOverride')}
                emptyLabel={t('desktop.base.inheritDefault')}
                excludeOptInEfforts
                selection={modelOverride()}
                onChange={setModelOverride}
              />
            </Show>
          </div>
        </Show>
      </LiveForm>
    </Modal>
  );
}
