import { createSignal, Show } from 'solid-js';
import { EXTENDED_CONTEXT_SOFT_CAP } from '../../../shared/context';
import { createHostAction, invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, Field, Modal } from '../../ui/components';
import { CommandButton, ErrorNotice, LiveForm, SwitchField } from '../../ui/live';
import type { ModelChoice } from './model-types';

/**
 * Unified model settings dialog combining display metadata, visibility/availability switches,
 * default reasoning effort, context/output limits, pricing, and verification tests.
 */
export function ModelDetailModal(props: { model: ModelChoice; connectionEnabled: boolean; onClose: () => void }) {
  const { t } = usePreferences();
  const [name, setName] = createSignal(props.model.name);
  const [shownInPicker, setShownInPicker] = createSignal(!props.model.hidden);
  const [enabledToRun, setEnabledToRun] = createSignal(!props.model.disabled);
  const [contextWindow, setContextWindow] = createSignal(String(props.model.contextWindow ?? ''));
  const [maxOutput, setMaxOutput] = createSignal(String(props.model.maxOutput ?? ''));
  const [effort, setEffort] = createSignal(props.model.defaultEffort ?? '');
  const [images, setImages] = createSignal(props.model.images === true);
  const [inputPrice, setInputPrice] = createSignal(props.model.price?.input.toString() ?? '');
  const [outputPrice, setOutputPrice] = createSignal(props.model.price?.output.toString() ?? '');
  const [cacheReadPrice, setCacheReadPrice] = createSignal(props.model.price?.cacheRead?.toString() ?? '');
  const [cacheWritePrice, setCacheWritePrice] = createSignal(props.model.price?.cacheWrite?.toString() ?? '');
  const [currency, setCurrency] = createSignal<'USD' | 'CNY'>(props.model.price?.currency ?? 'USD');
  const [testStatus, setTestStatus] = createSignal('');
  const testAction = createHostAction();

  const validInt = (value: string) =>
    !value || (/^\d+$/u.test(value) && Number(value) > 0 && Number(value) <= 100_000_000);
  const validPrice = (value: string) => !value || (Number.isFinite(Number(value)) && Number(value) >= 0);
  const pricePairValid = () =>
    !!inputPrice().trim() === !!outputPrice().trim() &&
    validPrice(inputPrice().trim()) &&
    validPrice(outputPrice().trim()) &&
    validPrice(cacheReadPrice().trim()) &&
    validPrice(cacheWritePrice().trim());

  const priceChanged = () => {
    const prevIn = props.model.price?.input.toString() ?? '';
    const prevOut = props.model.price?.output.toString() ?? '';
    const prevCr = props.model.price?.cacheRead?.toString() ?? '';
    const prevCw = props.model.price?.cacheWrite?.toString() ?? '';
    const prevCur = props.model.price?.currency ?? 'USD';
    return (
      inputPrice().trim() !== prevIn ||
      outputPrice().trim() !== prevOut ||
      cacheReadPrice().trim() !== prevCr ||
      cacheWritePrice().trim() !== prevCw ||
      currency() !== prevCur
    );
  };

  const identity = () => ({ connectionId: props.model.connectionId, modelId: props.model.id });

  const checkLabel = (passed?: boolean) =>
    passed ? t('desktop.settingsModels.verified') : t('desktop.settingsModels.notYetVerified');

  function runTest(verifyTools: boolean) {
    setTestStatus('');
    void testAction.execute(
      () => invoke('models.test', { ...identity(), ...(verifyTools ? { verifyTools: true } : {}) }),
      () =>
        setTestStatus(
          verifyTools ? t('desktop.settingsModels.toolTestPassed') : t('desktop.settingsModels.inferenceTestPassed'),
        ),
    );
  }

  return (
    <Modal title={t('desktop.settingsModels.modelDetails')} onClose={props.onClose} class="model-detail-modal">
      <LiveForm
        disabled={!name().trim() || !validInt(contextWindow()) || !validInt(maxOutput()) || !pricePairValid()}
        onSubmit={async () => {
          const payload: Record<string, unknown> = { ...identity() };
          let hasEdit = false;
          if (name().trim() !== props.model.name) {
            payload.name = name().trim();
            hasEdit = true;
          }
          if (shownInPicker() !== !props.model.hidden) {
            payload.hidden = !shownInPicker();
            hasEdit = true;
          }
          if (enabledToRun() !== !props.model.disabled) {
            payload.disabled = !enabledToRun();
            hasEdit = true;
          }
          if (contextWindow() !== String(props.model.contextWindow ?? '')) {
            payload.contextWindow = contextWindow() ? Number(contextWindow()) : null;
            hasEdit = true;
          }
          if (maxOutput() !== String(props.model.maxOutput ?? '')) {
            payload.maxOutput = maxOutput() ? Number(maxOutput()) : null;
            hasEdit = true;
          }
          if (effort() !== (props.model.defaultEffort ?? '')) {
            payload.defaultEffort = effort() || null;
            hasEdit = true;
          }
          if (images() !== (props.model.images === true)) {
            payload.images = images();
            hasEdit = true;
          }
          if (hasEdit) await invoke('models.editModel', payload);
          if (priceChanged()) {
            await invoke('models.setPrice', {
              ...identity(),
              price:
                inputPrice().trim() && outputPrice().trim()
                  ? {
                      input: Number(inputPrice().trim()),
                      output: Number(outputPrice().trim()),
                      ...(cacheReadPrice().trim() ? { cacheRead: Number(cacheReadPrice().trim()) } : {}),
                      ...(cacheWritePrice().trim() ? { cacheWrite: Number(cacheWritePrice().trim()) } : {}),
                      currency: currency(),
                    }
                  : null,
            });
          }
        }}
        onSuccess={props.onClose}
      >
        <div class="model-detail-id">
          <span class="muted">{t('desktop.base.modelId')}</span>
          <code>{props.model.id}</code>
          <Show when={props.model.fast}>
            <span class="status-chip">{t('desktop.settingsModels.fast')}</span>
          </Show>
        </div>

        <div class="model-detail-grid">
          <section class="model-detail-col">
            <Field label={t('desktop.base.name')} required value={name()} onInput={setName} />
            <div class="field-grid">
              <Field
                label={t('desktop.settingsModels.contextWindow')}
                value={contextWindow()}
                placeholder="128000"
                onInput={setContextWindow}
              />
              <Field
                label={t('desktop.settingsModels.maximumOutput')}
                value={maxOutput()}
                placeholder="16384"
                onInput={setMaxOutput}
              />
            </div>
            <Show when={(Number(contextWindow()) || props.model.contextWindow || 0) > EXTENDED_CONTEXT_SOFT_CAP}>
              <p class="muted model-detail-hint">{t('desktop.settingsModels.softCapDefaultHint')}</p>
            </Show>
            <Show when={props.model.efforts?.length}>
              <div class="field">
                <span>{t('desktop.settingsModels.defaultReasoningEffort')}</span>
                <ChoiceGroup
                  label={t('desktop.settingsModels.defaultReasoningEffort')}
                  value={effort()}
                  items={[
                    { value: '', label: t('common.state.default') },
                    ...(props.model.efforts ?? []).map((value) => ({ value, label: value })),
                  ]}
                  onChange={setEffort}
                />
              </div>
            </Show>
            <div class="model-detail-switches">
              <SwitchField
                label={t('desktop.settingsModels.showInModelPicker')}
                checked={shownInPicker()}
                onChange={setShownInPicker}
              />
              <SwitchField
                label={t('desktop.settingsModels.allowThisModelToRun')}
                checked={enabledToRun()}
                onChange={setEnabledToRun}
              />
              <SwitchField label={t('desktop.settingsModels.acceptsImages')} checked={images()} onChange={setImages} />
            </div>
          </section>

          <section class="model-detail-col">
            <div class="model-detail-group">
              <h3>{t('desktop.settingsModels.modelPrices')}</h3>
              <p class="muted model-detail-hint">{t('desktop.settingsModels.perMillionTokensUsedFor')}</p>
              <div class="field-grid">
                <Field
                  label={t('desktop.settingsModels.input')}
                  value={inputPrice()}
                  placeholder="0.00"
                  onInput={setInputPrice}
                />
                <Field
                  label={t('desktop.settingsModels.output')}
                  value={outputPrice()}
                  placeholder="0.00"
                  onInput={setOutputPrice}
                />
                <Field
                  label={t('desktop.settingsModels.cacheRead')}
                  value={cacheReadPrice()}
                  placeholder={t('domain.appearance.auto')}
                  onInput={setCacheReadPrice}
                />
                <Field
                  label={t('desktop.settingsModels.cacheWrite')}
                  value={cacheWritePrice()}
                  placeholder={t('domain.appearance.auto')}
                  onInput={setCacheWritePrice}
                />
              </div>
              <div class="field">
                <span>{t('desktop.settingsModels.currency')}</span>
                <ChoiceGroup
                  label={t('desktop.settingsModels.currency')}
                  value={currency()}
                  items={[
                    { value: 'USD', label: 'USD ($)' },
                    { value: 'CNY', label: 'CNY (¥)' },
                  ]}
                  onChange={setCurrency}
                />
              </div>
            </div>

            <div class="model-detail-group">
              <h3>{t('desktop.settingsModels.verification')}</h3>
              <div class="model-verify-rows">
                <div class="model-verify-row">
                  <div>
                    <strong>{t('desktop.settingsModels.inference')}</strong>
                    <span class={props.model.verified ? 'status-chip passed' : 'status-chip'}>
                      {checkLabel(props.model.verified)}
                    </span>
                  </div>
                  <Action disabled={testAction.pending() || !props.connectionEnabled} onClick={() => runTest(false)}>
                    {t('desktop.settingsModels.testInference')}
                  </Action>
                </div>
                <div class="model-verify-row">
                  <div>
                    <strong>{t('desktop.settingsModels.tools')}</strong>
                    <span class={props.model.tools ? 'status-chip passed' : 'status-chip'}>
                      {checkLabel(props.model.tools)}
                    </span>
                  </div>
                  <Action disabled={testAction.pending() || !props.connectionEnabled} onClick={() => runTest(true)}>
                    {t('desktop.settingsModels.testTools')}
                  </Action>
                </div>
              </div>
              <Show when={testStatus()}>
                <p class="muted" role="status">
                  {testStatus()}
                </p>
              </Show>
              <ErrorNotice error={testAction.error()} showCode={false} />
            </div>

            <div class="model-detail-reset">
              <CommandButton
                action="models.editModel"
                label={t('desktop.settingsModels.restoreCatalogueValues')}
                input={() => ({ ...identity(), reset: true })}
                onSuccess={props.onClose}
              />
            </div>
          </section>
        </div>
      </LiveForm>
    </Modal>
  );
}
