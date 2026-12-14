import { normalizeLocale, resolveCatalogDisplayName } from '@tidehand/i18n';
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import type { ModelPrice } from '../../../shared/model-routing';
import {
  adaptMagpieUrlForProtocol,
  MAGPIE_ROUTING_GROUP_SUPPLIER,
  MODEL_PROTOCOL_LABELS,
  modelProtocols,
  type ModelProtocol,
  type ProviderPreset,
} from '../../../shared/provider-presets';
import { createHostAction, HostFailure, invoke } from '../../app/host';
import { useI18n, usePreferences } from '../../i18n/preferences';
import { Action, Field } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { CheckField, ErrorNotice, LiveForm, SelectField } from '../../ui/live';
import { createRuntimePreparation, RuntimeProgress } from './RuntimePreparation';

type Suggested = {
  modelId: string;
  name: string;
  contextWindow?: number;
  maxOutput?: number;
  efforts?: string[];
  images?: boolean;
  tools?: boolean;
  price?: ModelPrice;
  supplierLabel?: string;
  opaqueRoute?: boolean;
};

const MAGPIE_PROTOCOLS: readonly ModelProtocol[] = ['openai-chat', 'openai-responses', 'anthropic-messages'];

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

type LocalServiceEntry = { reachable: boolean; baseUrl: string; version?: string };

type LocalGuidanceInfo = {
  awsCredentialsDetected?: boolean;
  gcpAdcDetected?: boolean;
  localServices?: {
    magpie?: LocalServiceEntry;
    ollama: LocalServiceEntry;
    lmstudio: LocalServiceEntry;
    vllm: LocalServiceEntry;
  };
};

/**
 * Two-step endpoint and model selection form for API presets, local services, and custom providers.
 */
export function ProviderEndpointForm(props: {
  preset?: ProviderPreset;
  localGuidance?: LocalGuidanceInfo;
  onConnected?: (connectionId: string) => void;
  onClose: () => void;
}) {
  const { t, language } = usePreferences();
  const { t: ti } = useI18n();
  const runtime = createRuntimePreparation('pi');
  const localServiceState = () => {
    const id = props.preset?.id;
    const services = props.localGuidance?.localServices;
    if (!id || !services) return undefined;
    if (id === 'magpie') return services.magpie;
    if (id === 'ollama') return services.ollama;
    if (id === 'lmstudio') return services.lmstudio;
    if (id === 'vllm') return services.vllm;
    return undefined;
  };
  const isMagpie = props.preset?.id === 'magpie';
  const isBedrock = props.preset?.guidance?.kind === 'aws-bedrock';
  const isVertex = props.preset?.guidance?.kind === 'google-vertex';
  const defaultAwsRegion = props.preset?.id === 'amazon-bedrock-eu-central-1' ? 'eu-central-1' : 'us-east-1';
  const [awsRegion, setAwsRegion] = createSignal(defaultAwsRegion);
  const [awsAuthMethod, setAwsAuthMethod] = createSignal<'profile' | 'access-key' | 'api-key'>('profile');
  const [awsProfile, setAwsProfile] = createSignal('');
  const [awsAccessKeyId, setAwsAccessKeyId] = createSignal('');
  const [awsSecretAccessKey, setAwsSecretAccessKey] = createSignal('');
  const [awsSessionToken, setAwsSessionToken] = createSignal('');
  const [gcpProject, setGcpProject] = createSignal('');
  const [gcpLocation, setGcpLocation] = createSignal('us-central1');
  const [gcpAuthMethod, setGcpAuthMethod] = createSignal<'adc' | 'service-account' | 'api-key'>('adc');
  const [gcpCredentialsPath, setGcpCredentialsPath] = createSignal('');
  const [step, setStep] = createSignal<'connection' | 'models'>('connection');
  const [headers, setHeaders] = createSignal<{ id: number; name: string; value: string }[]>([]);
  let nextHeader = 0;
  const [name, setName] = createSignal(props.preset ? presetLabel(props.preset, language()) : '');
  const [baseUrl, setBaseUrl] = createSignal(props.preset?.baseUrl ?? '');
  const [urlTouched, setUrlTouched] = createSignal(false);
  const [protocol, setProtocol] = createSignal<ModelProtocol>(props.preset?.protocol ?? 'openai-chat');
  const [key, setKey] = createSignal('');

  createEffect(
    () => (isMagpie && !urlTouched() ? localServiceState()?.baseUrl : undefined),
    (detected) => {
      if (detected) {
        setBaseUrl(adaptMagpieUrlForProtocol(detected, protocol()));
      }
    },
  );
  const [manualId, setManualId] = createSignal('');
  const [found, setFound] = createSignal<{ url: string; protocol: ModelProtocol; models: Suggested[] }>();
  const [selected, setSelected] = createSignal(
    new Set(props.preset?.models.filter((item) => item.recommended).map((item) => item.modelId)),
  );
  const [selectionTouched, setSelectionTouched] = createSignal(false);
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
    return catalogue().filter((item) =>
      [item.name, item.modelId, item.supplierLabel ?? ''].join(' ').toLocaleLowerCase().includes(term),
    );
  };

  const requiresKey = () => {
    if (!props.preset || props.preset.local) return false;
    if (isBedrock) return awsAuthMethod() === 'api-key';
    if (isVertex) return gcpAuthMethod() === 'api-key';
    return true;
  };
  const cloudAuthReady = () => {
    if (isBedrock) {
      if (!awsRegion().trim()) return false;
      if (awsAuthMethod() === 'access-key') return Boolean(awsAccessKeyId().trim() && awsSecretAccessKey().trim());
      if (awsAuthMethod() === 'api-key') return Boolean(key().trim());
      return true;
    }
    if (isVertex) {
      if (!gcpLocation().trim()) return false;
      if (gcpAuthMethod() === 'api-key') return Boolean(key().trim());
      if (!gcpProject().trim()) return false;
      if (gcpAuthMethod() === 'service-account') return Boolean(gcpCredentialsPath().trim());
      return true;
    }
    return true;
  };
  const ready = () => validBase(baseUrl()) && (!requiresKey() || !!key().trim()) && cloudAuthReady();
  const buildCloudEnvVars = (): Array<{ key: string; value: string }> | undefined => {
    const entries: Array<{ key: string; value: string }> = [];
    if (isBedrock) {
      if (awsRegion().trim()) entries.push({ key: 'AWS_REGION', value: awsRegion().trim() });
      if (awsAuthMethod() === 'profile' && awsProfile().trim()) {
        entries.push({ key: 'AWS_PROFILE', value: awsProfile().trim() });
      }
      if (awsAuthMethod() === 'access-key') {
        if (awsAccessKeyId().trim()) entries.push({ key: 'AWS_ACCESS_KEY_ID', value: awsAccessKeyId().trim() });
        if (awsSecretAccessKey().trim())
          entries.push({ key: 'AWS_SECRET_ACCESS_KEY', value: awsSecretAccessKey().trim() });
        if (awsSessionToken().trim()) entries.push({ key: 'AWS_SESSION_TOKEN', value: awsSessionToken().trim() });
      }
    } else if (isVertex) {
      if (gcpProject().trim()) entries.push({ key: 'GOOGLE_CLOUD_PROJECT', value: gcpProject().trim() });
      if (gcpLocation().trim()) entries.push({ key: 'GOOGLE_CLOUD_LOCATION', value: gcpLocation().trim() });
      if (gcpAuthMethod() === 'service-account' && gcpCredentialsPath().trim()) {
        entries.push({ key: 'GOOGLE_APPLICATION_CREDENTIALS', value: gcpCredentialsPath().trim() });
      }
    }
    return entries.length > 0 ? entries : undefined;
  };
  const suppliedHeaders = () => {
    const entries = headers().map((item) => [item.name.trim(), item.value]);
    const cleaned = entries.filter(([key, value]) => key && value);
    if (cleaned.length !== new Set(cleaned.map(([key]) => key.toLowerCase())).size)
      throw new HostFailure('INVALID_MODEL_HEADER');
    return cleaned.length ? Object.fromEntries(cleaned) : undefined;
  };
  const requested = () => {
    const envVars = buildCloudEnvVars();
    return {
      baseUrl: baseUrl().trim(),
      protocol: protocol(),
      presetId: props.preset?.id,
      ...(key().trim() ? { apiKey: key().trim() } : {}),
      ...(envVars ? { envVars } : {}),
      headers: suppliedHeaders(),
    };
  };
  const picked = () => catalogue().filter((item) => selected().has(item.modelId));

  function discover() {
    const draft = baseUrl();
    const currentProtocol = protocol();
    void verify.execute(
      () => invoke<Suggested[]>('models.catalogPreview', requested()),
      (models) => {
        if (draft !== baseUrl() || currentProtocol !== protocol() || step() !== 'models') return;
        setFound({ url: draft, protocol: currentProtocol, models });
        if (!selectionTouched() && models.length > 0) {
          if (isMagpie) {
            setSelected(new Set(models.slice(0, 50).map((item) => item.modelId)));
          } else if (models.length <= 20) {
            setSelected(new Set(models.map((item) => item.modelId)));
          } else {
            const presetRecommended = new Set(
              (props.preset?.models ?? []).filter((item) => item.recommended).map((item) => item.modelId),
            );
            const matchedRecommended = models
              .filter((item) => presetRecommended.has(item.modelId))
              .map((item) => item.modelId);
            setSelected(
              new Set(
                matchedRecommended.length > 0 ? matchedRecommended : models.slice(0, 6).map((item) => item.modelId),
              ),
            );
          }
        }
      },
    );
  }

  function choose(id: string, checked: boolean) {
    setSelectionTouched(true);
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  function selectAllVisible(checked: boolean) {
    setSelectionTouched(true);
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
    if (
      !id ||
      /[^\S ]|[\r\n\t\u0000-\u001f\u007f]/u.test(id) ||
      props.preset?.models.some((item) => item.modelId === id && !item.available)
    )
      return;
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
          1 · {t('desktop.settingsModels.connection')}
        </span>
        <Icon name="next" />
        <span class={['wizard-step', { 'is-active': step() === 'models' }]}>
          2 · {t('desktop.settingsModels.selectModels')}
        </span>
      </div>

      <Show
        when={step() === 'models'}
        fallback={
          <div class="live-form">
            <Show when={props.preset?.guidance}>
              <div class="guidance-note">
                <Show when={localServiceState()}>
                  {(state) => (
                    <span class={`status-chip ${state().reachable ? 'passed' : 'muted'}`}>
                      {state().reachable
                        ? isMagpie && state().version
                          ? t('desktop.settingsModels.magpieLocalReachable', { version: state().version! })
                          : t('desktop.settingsModels.localServerReachable')
                        : t('desktop.settingsModels.startLocalServerBeforeTesting')}
                    </span>
                  )}
                </Show>
                <Show when={isBedrock}>
                  <span class={`status-chip ${props.localGuidance?.awsCredentialsDetected ? 'passed' : 'muted'}`}>
                    {props.localGuidance?.awsCredentialsDetected
                      ? t('desktop.settingsModels.localAwsCredentialsDetected')
                      : t('desktop.settingsModels.noLocalAwsCredentialsDetected')}
                  </span>
                </Show>
                <Show when={isVertex}>
                  <span class={`status-chip ${props.localGuidance?.gcpAdcDetected ? 'passed' : 'muted'}`}>
                    {props.localGuidance?.gcpAdcDetected
                      ? t('desktop.settingsModels.localGcpAdcDetected')
                      : t('desktop.settingsModels.noLocalGcpAdcDetected')}
                  </span>
                </Show>
                <p class="muted">{props.preset?.guidance ? ti(props.preset.guidance.summaryKey) : ''}</p>
              </div>
            </Show>
            <Show when={isBedrock}>
              <Field
                label={t('desktop.settingsModels.awsRegion')}
                required
                value={awsRegion()}
                placeholder="us-east-1"
                onInput={(value) => {
                  setAwsRegion(value);
                  const clean = value.trim();
                  if (clean) setBaseUrl(`https://bedrock-runtime.${clean}.amazonaws.com`);
                }}
              />
              <SelectField
                label={t('desktop.settingsModels.awsAuthMethod')}
                value={awsAuthMethod()}
                onChange={(value) => setAwsAuthMethod(value as 'profile' | 'access-key' | 'api-key')}
                items={[
                  { value: 'profile', label: t('desktop.settingsModels.awsAuthProfile') },
                  { value: 'access-key', label: t('desktop.settingsModels.awsAuthAccessKey') },
                  { value: 'api-key', label: t('desktop.settingsModels.awsAuthApiKey') },
                ]}
              />
              <Show when={awsAuthMethod() === 'profile'}>
                <Field
                  label={t('desktop.settingsModels.awsProfileOptional')}
                  value={awsProfile()}
                  placeholder="default"
                  onInput={setAwsProfile}
                />
              </Show>
              <Show when={awsAuthMethod() === 'access-key'}>
                <Field
                  label={t('desktop.settingsModels.awsAccessKeyId')}
                  required
                  value={awsAccessKeyId()}
                  placeholder="AKIA..."
                  onInput={setAwsAccessKeyId}
                />
                <Field
                  label={t('desktop.settingsModels.awsSecretAccessKey')}
                  type="password"
                  required
                  value={awsSecretAccessKey()}
                  onInput={setAwsSecretAccessKey}
                />
                <Field
                  label={t('desktop.settingsModels.awsSessionTokenOptional')}
                  type="password"
                  value={awsSessionToken()}
                  onInput={setAwsSessionToken}
                />
              </Show>
            </Show>
            <Show when={isVertex}>
              <Field
                label={t('desktop.settingsModels.gcpProjectId')}
                required={gcpAuthMethod() !== 'api-key'}
                value={gcpProject()}
                placeholder="my-gcp-project"
                onInput={setGcpProject}
              />
              <Field
                label={t('desktop.settingsModels.gcpLocation')}
                required
                value={gcpLocation()}
                placeholder="us-central1"
                onInput={(value) => {
                  setGcpLocation(value);
                  const clean = value.trim();
                  if (clean) setBaseUrl(`https://${clean}-aiplatform.googleapis.com`);
                }}
              />
              <SelectField
                label={t('desktop.settingsModels.gcpAuthMethod')}
                value={gcpAuthMethod()}
                onChange={(value) => setGcpAuthMethod(value as 'adc' | 'service-account' | 'api-key')}
                items={[
                  { value: 'adc', label: t('desktop.settingsModels.gcpAuthAdc') },
                  { value: 'service-account', label: t('desktop.settingsModels.gcpAuthServiceAccount') },
                  { value: 'api-key', label: t('desktop.settingsModels.gcpAuthApiKey') },
                ]}
              />
              <Show when={gcpAuthMethod() === 'service-account'}>
                <Field
                  label={t('desktop.settingsModels.gcpCredentialsPath')}
                  required
                  value={gcpCredentialsPath()}
                  placeholder="/path/to/service-account.json"
                  onInput={setGcpCredentialsPath}
                />
              </Show>
            </Show>
            <Show when={!props.preset || props.preset.editable}>
              <Field
                label={t('desktop.base.endpoint')}
                type="url"
                required
                value={baseUrl()}
                placeholder="https://api.example.com/v1"
                onInput={(value) => {
                  setUrlTouched(true);
                  setBaseUrl(value);
                  setFound(undefined);
                  verify.clearError();
                }}
              />
            </Show>
            <Show when={isMagpie}>
              <SelectField
                label={t('desktop.settingsModels.apiFormat2')}
                value={protocol()}
                onChange={(value) => {
                  const next = value as ModelProtocol;
                  setProtocol(next);
                  setBaseUrl((current) => adaptMagpieUrlForProtocol(current, next));
                  setFound(undefined);
                  verify.clearError();
                }}
                items={MAGPIE_PROTOCOLS.map((value) => ({
                  value,
                  label: MODEL_PROTOCOL_LABELS[value],
                }))}
              />
              <div class="field">
                <div class="field-label-bar">
                  <span>{t('desktop.settingsModels.magpieApiKeyOptional')}</span>
                  <Show when={props.preset?.docsUrl}>
                    <button
                      type="button"
                      class="text-link"
                      onClick={() =>
                        void links.execute(() => invoke('models.openProviderDocs', { id: props.preset?.id }))
                      }
                    >
                      {t('desktop.settingsModels.providerDocumentation')}
                    </button>
                  </Show>
                </div>
                <input
                  type="password"
                  aria-label={t('desktop.settingsModels.magpieApiKeyOptional')}
                  value={key()}
                  onInput={(event) => {
                    setKey(event.currentTarget.value);
                    setFound(undefined);
                    verify.clearError();
                  }}
                />
                <p class="muted">{t('desktop.settingsModels.magpieApiKeyHint')}</p>
              </div>
            </Show>
            <Show when={!props.preset}>
              <Field
                label={t('desktop.base.name')}
                required
                value={name()}
                placeholder={t('desktop.settingsModels.myAiProvider')}
                onInput={setName}
              />
              <SelectField
                label={t('desktop.settingsModels.apiFormat2')}
                value={protocol()}
                onChange={(value) => setProtocol(value as ModelProtocol)}
                items={modelProtocols.map((value) => ({
                  value,
                  label: MODEL_PROTOCOL_LABELS[value],
                }))}
              />
            </Show>
            <Show
              when={
                !props.preset?.local &&
                (!isBedrock || awsAuthMethod() === 'api-key') &&
                (!isVertex || gcpAuthMethod() === 'api-key')
              }
            >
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
                      {t('desktop.settingsModels.getAnApiKey')}
                    </button>
                  </Show>
                </div>
                <input
                  type="password"
                  aria-label="API Key"
                  required={requiresKey()}
                  value={key()}
                  onInput={(event) => {
                    setKey(event.currentTarget.value);
                    setFound(undefined);
                    verify.clearError();
                  }}
                />
              </div>
            </Show>
            <details class="live-disclosure">
              <summary>{t('desktop.settingsModels.advanced')}</summary>
              <For each={headers().map((item) => item.id)}>
                {(id) => {
                  const header = () => headers().find((item) => item.id === id);
                  return (
                    <div class="provider-headers">
                      <Field
                        label={t('desktop.settingsModels.headerName')}
                        value={header()?.name ?? ''}
                        onInput={(name) => updateHeader(id, { name })}
                      />
                      <Field
                        label={t('desktop.settingsCapabilities.headerValue')}
                        type="password"
                        value={header()?.value ?? ''}
                        onInput={(value) => updateHeader(id, { value })}
                      />
                      <Action onClick={() => setHeaders((items) => items.filter((item) => item.id !== id))}>
                        {t('common.action.remove')}
                      </Action>
                    </div>
                  );
                }}
              </For>
              <Action onClick={() => setHeaders((items) => [...items, { id: nextHeader++, name: '', value: '' }])}>
                {t('desktop.settingsModels.addRequestHeader')}
              </Action>
            </details>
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
                {t('common.action.continue')}
              </Action>
            </footer>
          </div>
        }
      >
        <LiveForm
          disabled={
            !ready() ||
            !name().trim() ||
            (!picked().length && !(isMagpie && found() && !verify.error() && catalogue().length === 0))
          }
          onSubmit={async () => {
            const allowEmptyMagpie = isMagpie && Boolean(found()) && !verify.error() && catalogue().length === 0;
            if (!ready() || (!picked().length && !allowEmptyMagpie)) throw new HostFailure('INVALID_MODEL_INPUT');
            const chosenModels = picked();
            const connection = {
              ...requested(),
              kind: 'pi',
              name: name().trim(),
              configuredModels: chosenModels.length > 0 || isMagpie,
              models: chosenModels,
            };
            await runtime.prepare();
            return invoke<{ id?: string }>('models.saveConnection', connection);
          }}
          onSuccess={(saved) => {
            const id =
              saved && typeof saved === 'object' && 'id' in saved && typeof (saved as { id?: unknown }).id === 'string'
                ? (saved as { id: string }).id
                : undefined;
            if (id) props.onConnected?.(id);
            props.onClose();
          }}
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
              {t('desktop.settingsModels.editConnection')}
            </Action>
            <Action icon="refresh" disabled={!ready() || verify.pending()} onClick={discover}>
              {verify.pending()
                ? t('desktop.settingsModels.findingModels')
                : t('desktop.settingsModels.findAvailableModels')}
            </Action>
          </div>
          <Show when={runtime.pending()}>
            <RuntimeProgress status={runtime.status()} onCancel={runtime.cancel} />
          </Show>
          <ErrorNotice error={verify.error() ?? links.error()} showCode={false} />
          <Show when={isMagpie && !verify.pending() && !verify.error() && found() && catalogue().length === 0}>
            <div class="guidance-note">
              <p class="muted">{t('desktop.settingsModels.magpieEmptyCatalogNotice')}</p>
            </div>
          </Show>
          <Show when={catalogue().length > 0}>
            <fieldset class="provider-model-list">
              <div class="provider-model-list-head">
                <legend>
                  {t('desktop.settingsModels.modelsToAdd')} ({picked().length}/{catalogue().length})
                </legend>
                <Show when={visible().length > 1}>
                  <div class="live-actions">
                    <button type="button" class="text-link" onClick={() => selectAllVisible(true)}>
                      {t('common.action.selectAll')}
                    </button>
                    <button type="button" class="text-link" onClick={() => selectAllVisible(false)}>
                      {t('common.action.clear')}
                    </button>
                  </div>
                </Show>
              </div>
              <Show when={catalogue().length > 8}>
                <label class="search-field compact-search">
                  <Icon name="search" />
                  <input
                    type="search"
                    aria-label={t('desktop.settingsModels.searchModels')}
                    placeholder={t('desktop.settingsModels.searchModels')}
                    value={query()}
                    onInput={(event) => setQuery(event.currentTarget.value)}
                  />
                </label>
              </Show>
              <div class="provider-model-options">
                <For each={visible()}>
                  {(item) => {
                    const displaySupplier =
                      item.supplierLabel === MAGPIE_ROUTING_GROUP_SUPPLIER
                        ? t('desktop.settingsModels.magpieRoutingGroup')
                        : item.supplierLabel;
                    const labelParts = [item.name];
                    if (displaySupplier && displaySupplier !== item.name) labelParts.push(displaySupplier);
                    if (item.name !== item.modelId) labelParts.push(item.modelId);
                    return (
                      <CheckField
                        label={labelParts.join(' · ')}
                        checked={selected().has(item.modelId)}
                        onChange={(checked) => choose(item.modelId, checked)}
                      />
                    );
                  }}
                </For>
              </div>
            </fieldset>
          </Show>
          <div class="provider-manual-model">
            <Field
              label={t('desktop.base.modelId')}
              value={manualId()}
              placeholder={t('desktop.settingsModels.enterExactModelId')}
              onInput={setManualId}
            />
            <Action disabled={!manualId().trim()} onClick={addManual}>
              {t('desktop.settingsModels.addModel')}
            </Action>
          </div>
        </LiveForm>
      </Show>
    </>
  );
}
