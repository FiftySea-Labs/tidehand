import { createSignal, For, Show } from 'solid-js';
import type { Data, ModelSelection } from '../../../shared/host';
import { invoke, requestId } from '../../app/host';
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
  onClose: () => void;
  onStart: (runId: string) => void;
}) {
  const { t, tr } = usePreferences();
  const [values, setValues] = createSignal<Record<string, string>>(
    Object.fromEntries(Object.entries(props.previousInput ?? {}).map(([key, value]) => [key, encodeInput(value)])),
  );
  const [activePreset, setActivePreset] = createSignal<string>();
  const [showOverride, setShowOverride] = createSignal(false);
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
    <Modal title={props.previousRunId ? tr('Run again', '再次运行') : t('run')} onClose={props.onClose}>
      <LiveForm
        label={t('run')}
        onSubmit={() => {
          const input = gatherInputs(props.flow.inputFields, values());
          const override = modelOverride();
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
              ? tr(`Solo test step: ${props.onlyStepId}`, `单步试跑节点：${props.onlyStepId}`)
              : tr(`Start from step: ${props.fromStepId}`, `从节点开始运行：${props.fromStepId}`)}
          </p>
        </Show>
        <Show when={props.previousInput}>
          <p class="muted">
            {tr(
              'Review or tweak the previous inputs before starting a new isolated run.',
              '核对或微调上次输入后，将发起一次全新独立运行。',
            )}
          </p>
        </Show>
        <Show when={(props.flow.inputPresets?.length ?? 0) > 0}>
          <div class="flow-preset-bar">
            <span class="muted">{tr('Presets', '快捷预设')}</span>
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
        <div class="flow-start-override">
          <button type="button" class="text-link" onClick={() => setShowOverride((v) => !v)}>
            {showOverride()
              ? tr('Hide model override', '收起本次模型覆盖')
              : tr('Override model for this run', '仅本次覆盖模型')}
          </button>
          <Show when={showOverride()}>
            <ModelPicker
              label={t('modelOverride')}
              emptyLabel={t('inheritDefault')}
              selection={modelOverride()}
              onChange={setModelOverride}
            />
          </Show>
        </div>
      </LiveForm>
    </Modal>
  );
}
