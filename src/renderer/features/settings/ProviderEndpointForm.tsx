import { normalizeLocale, resolveCatalogDisplayName } from '@tidehand/i18n';
import { createMemo, createSignal, For, Show } from 'solid-js';
import { modelProtocols, type ModelProtocol, type ProviderPreset } from '../../../shared/provider-presets';
import { createHostAction, HostFailure, invoke } from '../../app/host';
import { useI18n, usePreferences } from '../../i18n/preferences';
import { Action, Field } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { CheckField, ErrorNotice, LiveForm, SelectField } from '../../ui/live';
import { createRuntimePreparation, RuntimeProgress } from './RuntimePreparation';

type Suggested = { modelId: string; name: string };

export function presetLabel(preset: ProviderPreset, language: string) {
  return resolveCatalogDisplayName(normalizeLocale(language), preset.name, preset.englishName);
}

function validBase(value: string) {
  try {
    const url = new URL(value);
    return !value.includes('{') && (url.protocol === 'https:' || url.protocol === 'http:');
  } catch {
    return false;
  }
}

type LocalGuidanceInfo = {
  localServices?: {
    ollama: { reachable: boolean; baseUrl: string };
    lmstudio: { reachable: boolean; baseUrl: string };
    vllm: { reachable: boolean; baseUrl: string };
  };
};

/**
 * Two-step endpoint and model selection form for API presets, local services, and custom providers.
 */
export function ProviderEndpointForm(props: {
  preset?: ProviderPreset;
  localGuidance?: LocalGuidanceInfo;
  onClose: () => void;
}) {
  const { t, language, i18nT } = usePreferences();
  const { t: ti } = useI18n();
  const runtime = createRuntimePreparation('pi');
  const localServiceState = () => {
    const id = props.preset?.id;
    const services = props.localGuidance?.localServices;
    if (!id || !services) return undefined;
    if (id === 'ollama') return services.ollama;
    if (id === 'lmstudio') return services.lmstudio;
    if (id === 'vllm') return services.vllm;
    return undefined;
  };
  const [step, setStep] = createSignal<'connection' | 'models'>('connection');
  const [headers, setHeaders] = createSignal<{ id: number; name: string; value: string }[]>([]);
  let nextHeader = 0;
  const [name, setName] = createSignal(props.preset ? presetLabel(props.preset, language()) : '');
  const [baseUrl, setBaseUrl] = createSignal(props.preset?.baseUrl ?? '');
  const [protocol, setProtocol] = createSignal<ModelProtocol>(props.preset?.protocol ?? 'openai-chat');
  const [key, setKey] = createSignal('');
  const [manualId, setManualId] = createSignal('');
  const [found, setFound] = createSignal<{ url: string; protocol: ModelProtocol; models: Suggested[] }>();
  const [selected, setSelected] = createSignal(
    new Set(props.preset?.models.filter((item) => item.recommended).map((item) => item.modelId)),
  );
  const [added, setAdded] = createSignal<Suggested[]>([]);
  const [query, setQuery] = createSignal('');
  const verify = createHostAction();
  const links = createHostAction();

  const catalogue = createMemo(() => {
    const result = found();
    const preset = props.preset;
    const supported = (preset?.models ?? []).filter((item) => item.available);
    const excluded = new Set((preset?.models ?? []).filter((item) => !item.available).map((item) => item.modelId));
    const items = new Map(supported.map((item) => [item.modelId, item as Suggested]));
    if (result?.url === baseUrl() && result.protocol === protocol()) {
      for (const item of result.models) if (!excluded.has(item.modelId)) items.set(item.modelId, item);
    }
    for (const item of added()) items.set(item.modelId, item);
    return [...items.values()];
  });

  const visible = () => {
    const term = query().trim().toLocaleLowerCase();
    return catalogue().filter((item) => (item.name + ' ' + item.modelId).toLocaleLowerCase().includes(term));
  };

  const requiresKey = !!props.preset && !props.preset.local;
  const ready = () => validBase(baseUrl()) && (!requiresKey || !!key().trim());
  const suppliedHeaders = () => {
    const entries = headers().map((item) => [item.name.trim(), item.value]);
    const cleaned = entries.filter(([key, value]) => key && value);
    if (cleaned.length !== new Set(cleaned.map(([key]) => key.toLowerCase())).size)
      throw new HostFailure('INVALID_MODEL_HEADER');
    return cleaned.length ? Object.fromEntries(cleaned) : undefined;
  };
  const requested = () => ({
    baseUrl: baseUrl().trim(),
    protocol: protocol(),
    presetId: props.preset?.id,
    ...(key().trim() ? { apiKey: key().trim() } : {}),
    headers: suppliedHeaders(),
  });
  const picked = () => catalogue().filter((item) => selected().has(item.modelId));

  function discover() {
    const draft = baseUrl();
    const currentProtocol = protocol();
    void verify.execute(
      () => invoke<Suggested[]>('models.catalogPreview', requested()),
      (models) => {
        if (draft !== baseUrl() || currentProtocol !== protocol() || step() !== 'models') return;
        setFound({ url: draft, protocol: currentProtocol, models });
        if (!selected().size && models.length === 1) choose(models[0].modelId, true);
      },
    );
  }

  function choose(id: string, checked: boolean) {
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  function selectAllVisible(checked: boolean) {
    setSelected((current) => {
      const next = new Set(current);
      for (const item of visible()) {
        if (checked) next.add(item.modelId);
        else next.delete(item.modelId);
      }
      return next;
    });
  }

  function addManual() {
    const id = manualId().trim();
    if (!id || /\s/u.test(id) || props.preset?.models.some((item) => item.modelId === id && !item.available)) return;
    if (!catalogue().some((item) => item.modelId === id)) setAdded((items) => [...items, { modelId: id, name: id }]);
    choose(id, true);
    setManualId('');
  }

  function updateHeader(id: number, values: Partial<{ name: string; value: string }>) {
    setHeaders((items) => items.map((item) => (item.id === id ? { ...item, ...values } : item)));
  }

  return (
    <>
      <div class="wizard-steps" aria-hidden="true">
        <span class={['wizard-step', { 'is-active': step() === 'connection', 'is-done': step() === 'models' }]}>
          1 · {i18nT('desktop.settingsModels.connection')}
        </span>
        <Icon name="next" />
        <span class={['wizard-step', { 'is-active': step() === 'models' }]}>2 · {i18nT('desktop.settingsModels.selectModels')}</span>
      </div>

      <Show
        when={step() === 'models'}
        fallback={
          <div class="live-form">
            <Show when={props.preset?.guidance}>
              <div class="guidance-note">
                <Show when={localServiceState()}>
                  <span class={`status-chip ${localServiceState()?.reachable ? 'passed' : 'muted'}`}>
                    {localServiceState()?.reachable
                      ? i18nT('desktop.settingsModels.localServerReachable')
                      : i18nT('desktop.settingsModels.startLocalServerBeforeTesting')}
                  </span>
                </Show>
                <p class="muted">{props.preset?.guidance ? ti(props.preset.guidance.summaryKey) : ''}</p>
              </div>
            </Show>
            <Show when={!props.preset || props.preset.editable}>
              <Field
                label={t('endpoint')}
                type="url"
                required
                value={baseUrl()}
                placeholder="https://api.example.com/v1"
                onInput={(value) => {
                  setBaseUrl(value);
                  setFound(undefined);
                  verify.clearError();
                }}
              />
            </Show>
            <Show when={!props.preset}>
              <Field
                label={t('name')}
                required
                value={name()}
                placeholder={i18nT('desktop.settingsModels.myAiProvider')}
                onInput={setName}
              />
              <SelectField
                label={i18nT('desktop.settingsModels.apiFormat2')}
                value={protocol()}
                onChange={(value) => setProtocol(value as ModelProtocol)}
                items={modelProtocols.map((value, index) => ({
                  value,
                  label: ['OpenAI Chat Completions', 'OpenAI Responses', 'Anthropic Messages'][index],
                }))}
              />
            </Show>
            <Show when={!props.preset?.local}>
              <div class="field">
                <div class="field-label-bar">
                  <span>API Key</span>
                  <Show when={props.preset?.docsUrl && !props.preset?.local}>
                    <button
                      type="button"
                      class="text-link"
                      onClick={() =>
                        void links.execute(() => invoke('models.openProviderDocs', { id: props.preset?.id }))
                      }
                    >
                      {i18nT('desktop.settingsModels.getAnApiKey')}
                    </button>
                  </Show>
                </div>
                <input
                  type="password"
                  aria-label="API Key"
                  required={requiresKey}
                  value={key()}
                  onInput={(event) => {
                    setKey(event.currentTarget.value);
                    setFound(undefined);
                    verify.clearError();
                  }}
                />
              </div>
            </Show>
            <Show when={!props.preset}>
              <details class="live-disclosure">
                <summary>{i18nT('desktop.settingsModels.advanced')}</summary>
                <For each={headers().map((item) => item.id)}>
                  {(id) => {
                    const header = () => headers().find((item) => item.id === id);
                    return (
                      <div class="provider-headers">
                        <Field
                          label={i18nT('desktop.settingsModels.headerName')}
                          value={header()?.name ?? ''}
                          onInput={(name) => updateHeader(id, { name })}
                        />
                        <Field
                          label={i18nT('desktop.settingsCapabilities.headerValue')}
                          type="password"
                          value={header()?.value ?? ''}
                          onInput={(value) => updateHeader(id, { value })}
                        />
                        <Action onClick={() => setHeaders((items) => items.filter((item) => item.id !== id))}>
                          {i18nT('common.action.remove')}
                        </Action>
                      </div>
                    );
                  }}
                </For>
                <Action onClick={() => setHeaders((items) => [...items, { id: nextHeader++, name: '', value: '' }])}>
                  {i18nT('desktop.settingsModels.addRequestHeader')}
                </Action>
              </details>
            </Show>
            <ErrorNotice error={links.error()} showCode={false} />
            <footer>
              <Action
                primary
                disabled={!ready() || !name().trim()}
                onClick={() => {
                  setStep('models');
                  discover();
                }}
              >
                {i18nT('common.action.continue')}
              </Action>
            </footer>
          </div>
        }
      >
        <LiveForm
          disabled={!ready() || !name().trim() || !picked().length}
          onSubmit={async () => {
            if (!ready() || !picked().length) throw new HostFailure('INVALID_MODEL_INPUT');
            const connection = {
              ...requested(),
              kind: 'pi',
              name: name().trim(),
              configuredModels: true,
              models: picked(),
            };
            await runtime.prepare();
            return invoke('models.saveConnection', connection);
          }}
          onSuccess={props.onClose}
        >
          <div class="live-actions">
            <Action
              disabled={runtime.pending()}
              onClick={() => {
                setStep('connection');
                setFound(undefined);
                verify.clearError();
              }}
            >
              {i18nT('desktop.settingsModels.editConnection')}
            </Action>
            <Action icon="refresh" disabled={!ready() || verify.pending()} onClick={discover}>
              {verify.pending() ? i18nT('desktop.settingsModels.findingModels') : i18nT('desktop.settingsModels.findAvailableModels')}
            </Action>
          </div>
          <Show when={runtime.pending()}>
            <RuntimeProgress status={runtime.status()} onCancel={runtime.cancel} />
          </Show>
          <ErrorNotice error={verify.error() ?? links.error()} showCode={false} />
          <Show when={catalogue().length > 0}>
            <fieldset class="provider-model-list">
              <div class="provider-model-list-head">
                <legend>
                  {i18nT('desktop.settingsModels.modelsToAdd')} ({picked().length}/{catalogue().length})
                </legend>
                <Show when={visible().length > 1}>
                  <div class="live-actions">
                    <button type="button" class="text-link" onClick={() => selectAllVisible(true)}>
                      {i18nT('common.action.selectAll')}
                    </button>
                    <button type="button" class="text-link" onClick={() => selectAllVisible(false)}>
                      {i18nT('common.action.clear')}
                    </button>
                  </div>
                </Show>
              </div>
              <Show when={catalogue().length > 8}>
                <label class="search-field compact-search">
                  <Icon name="search" />
                  <input
                    type="search"
                    aria-label={i18nT('desktop.settingsModels.searchModels')}
                    placeholder={i18nT('desktop.settingsModels.searchModels')}
                    value={query()}
                    onInput={(event) => setQuery(event.currentTarget.value)}
                  />
                </label>
              </Show>
              <div class="provider-model-options">
                <For each={visible()}>
                  {(item) => (
                    <CheckField
                      label={item.name === item.modelId ? item.name : item.name + ' · ' + item.modelId}
                      checked={selected().has(item.modelId)}
                      onChange={(checked) => choose(item.modelId, checked)}
                    />
                  )}
                </For>
              </div>
            </fieldset>
          </Show>
          <div class="provider-manual-model">
            <Field
              label={t('modelId')}
              value={manualId()}
              placeholder={i18nT('desktop.settingsModels.enterExactModelId')}
              onInput={setManualId}
            />
            <Action disabled={!manualId().trim()} onClick={addManual}>
              {i18nT('desktop.settingsModels.addModel')}
            </Action>
          </div>
        </LiveForm>
      </Show>
    </>
  );
}
