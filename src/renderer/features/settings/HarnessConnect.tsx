import { createSignal, Match, Show, Switch } from 'solid-js';
import { createHostAction, createHostQuery, invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action, Field } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { CheckField, ErrorNotice, LiveForm, SelectField } from '../../ui/live';
import type { ModelConnection } from './model-types';
import { createRuntimePreparation, RuntimeProgress } from './RuntimePreparation';

type LocalOpenCodeInfo = { available: boolean; executable?: string; detail?: string };
type OpenCodeSetupView = 'picker' | 'api-key' | 'advanced';

/**
 * OpenCode (ACP) connection selector offering opt-in zero-account free models
 * (via official signed OpenCode CLI + Zen anonymous lane), OpenCode API key
 * setup for Zen/Go, and advanced compatible/direct profile configuration.
 */
export function OpenCodeConnect(props: { onClose: () => void; onConnected?: (connectionId: string) => void }) {
  const { t } = usePreferences();
  const local = createHostQuery<LocalOpenCodeInfo>('models.localOpenCode');
  const action = createHostAction();
  const runtime = createRuntimePreparation('opencode');
  const [view, setView] = createSignal<OpenCodeSetupView>('picker');

  // OpenCode Zen / Go API key form state.
  const [keyName, setKeyName] = createSignal('OpenCode · Zen / Go');
  const [openCodeKey, setOpenCodeKey] = createSignal('');
  const [savedKeyConn, setSavedKeyConn] = createSignal<{ id: string; version: number }>();

  // Advanced compatible endpoint / custom profile state.
  const [name, setName] = createSignal('OpenCode (ACP)');
  const [mode, setMode] = createSignal<'compatible' | 'direct'>('compatible');
  const [baseUrl, setBaseUrl] = createSignal('https://api.openai.com/v1');
  const [apiKey, setApiKey] = createSignal('');
  const [modelId, setModelId] = createSignal('gpt-5.5');

  const localReady = () => local.data()?.available === true;
  const advancedReady = () =>
    !!name().trim() && !!modelId().trim() && (mode() === 'direct' ? !!apiKey().trim() : !!baseUrl().trim());

  function connectFree() {
    void action.execute(
      async () => {
        await runtime.prepare();
        return await invoke<ModelConnection>('models.connectFreeOpenCode');
      },
      (saved) => {
        if (saved?.id) props.onConnected?.(saved.id);
        props.onClose();
      },
    );
  }

  return (
    <Switch>
      <Match when={view() === 'picker'}>
        <div class="provider-connect">
          <div class="connect-options">
            <button
              type="button"
              class="connect-option is-recommended"
              disabled={action.pending() || runtime.pending()}
              onClick={connectFree}
            >
              <span class="item-mark">
                <Icon name="sparkles" />
              </span>
              <span class="connect-option-copy">
                <strong>
                  {t('desktop.settingsModels.useFreeModelsNoAccount')}
                  <span class="status-chip picked">{t('desktop.settingsModels.free')}</span>
                  <Show when={localReady()}>
                    <span class="status-chip passed">{t('desktop.settingsModels.cliDetected')}</span>
                  </Show>
                </strong>
                <span class="muted">
                  {localReady()
                    ? t('desktop.settingsModels.startImmediatelyUsingYourLocal')
                    : t('desktop.settingsModels.downloadsTheOfficialSignedOpencode')}
                </span>
              </span>
              <Icon name="next" />
            </button>

            <button
              type="button"
              class="connect-option"
              disabled={action.pending() || runtime.pending()}
              onClick={() => setView('api-key')}
            >
              <span class="item-mark">
                <Icon name="key" />
              </span>
              <span class="connect-option-copy">
                <strong>{t('desktop.settingsModels.useAnOpencodeApiKey')}</strong>
                <span class="muted">{t('desktop.settingsModels.unlockOpencodeGoSubscriptionsAnd')}</span>
              </span>
              <Icon name="next" />
            </button>

            <button
              type="button"
              class="connect-option"
              disabled={action.pending() || runtime.pending()}
              onClick={() => setView('advanced')}
            >
              <span class="item-mark">
                <Icon name="terminal" />
              </span>
              <span class="connect-option-copy">
                <strong>{t('desktop.settingsModels.customEndpointOrProviderProfile')}</strong>
                <span class="muted">{t('desktop.settingsModels.routeOpencodeAcpThroughA')}</span>
              </span>
              <Icon name="next" />
            </button>
          </div>

          <div class="guidance-note">
            <span class="status-chip warn">{t('desktop.settingsModels.freeTierNotice')}</span>
            <p class="muted">{t('desktop.settingsModels.freeModelsAreServedBy')}</p>
          </div>

          <Show when={runtime.pending()}>
            <RuntimeProgress status={runtime.status()} onCancel={runtime.cancel} />
          </Show>
          <ErrorNotice error={action.error()} showCode={false} />
        </div>
      </Match>

      <Match when={view() === 'api-key'}>
        <div class="provider-connect">
          <div class="guidance-note">
            <span class="status-chip">{t('desktop.settingsModels.opencodeZenGoKeychain')}</span>
            <p class="muted">{t('desktop.settingsModels.yourOpencodeApiKeyIs')}</p>
          </div>
          <LiveForm
            disabled={!keyName().trim() || !openCodeKey().trim() || runtime.pending()}
            onSubmit={async () => {
              await runtime.prepare();
              const existing = savedKeyConn();
              const saved = await invoke<ModelConnection>('models.saveConnection', {
                ...(existing ? { id: existing.id, expectedVersion: existing.version } : {}),
                kind: 'opencode',
                presetId: 'opencode',
                name: keyName().trim(),
                apiKey: openCodeKey().trim(),
              });
              setSavedKeyConn({ id: saved.id, version: saved.version });
              await invoke('models.refreshCatalog', { connectionId: saved.id });
              return saved;
            }}
            onSuccess={(saved) => {
              const id = (saved as ModelConnection | undefined)?.id;
              if (id) props.onConnected?.(id);
              props.onClose();
            }}
          >
            <Field label={t('desktop.base.name')} required value={keyName()} onInput={setKeyName} />
            <Field
              label="OpenCode API Key"
              type="password"
              required
              value={openCodeKey()}
              placeholder="sk-..."
              onInput={setOpenCodeKey}
            />
          </LiveForm>
          <Show when={runtime.pending()}>
            <RuntimeProgress status={runtime.status()} onCancel={runtime.cancel} />
          </Show>
          <div class="actions">
            <Action onClick={() => setView('picker')}>{t('desktop.settingsModels.otherOpencodeOptions')}</Action>
          </div>
        </div>
      </Match>

      <Match when={view() === 'advanced'}>
        <div class="provider-connect">
          <LiveForm
            disabled={!advancedReady() || runtime.pending()}
            onSubmit={async () => {
              await runtime.prepare();
              return await invoke('models.saveConnection', {
                kind: 'opencode',
                name: name().trim(),
                ...(mode() === 'compatible' ? { baseUrl: baseUrl().trim() } : {}),
                ...(apiKey().trim() ? { apiKey: apiKey().trim() } : {}),
                configuredModels: true,
                models: [{ modelId: modelId().trim(), name: modelId().trim() }],
              });
            }}
            onSuccess={(saved) => {
              const id = (saved as ModelConnection | undefined)?.id;
              if (id) props.onConnected?.(id);
              props.onClose();
            }}
          >
            <div class="guidance-note">
              <span class={`status-chip ${localReady() ? 'passed' : 'muted'}`}>
                {localReady()
                  ? t('desktop.settingsModels.opencodeCliDetected')
                  : t('desktop.settingsModels.opencodeCliPreparedOnDemand')}
              </span>
              <p class="muted">{t('desktop.settingsModels.tidehandIsolatesOpencodeWorkspacesDisables')}</p>
            </div>
            <Field label={t('desktop.base.name')} required value={name()} onInput={setName} />
            <SelectField
              label={t('desktop.settingsModels.connectionMode')}
              value={mode()}
              items={[
                { value: 'compatible', label: t('desktop.settingsModels.tidehandManagedCompatibleEndpoint') },
                {
                  value: 'direct',
                  label: t('desktop.settingsModels.opencodeBuiltInProviderProvider'),
                },
              ]}
              onChange={(value) => {
                setMode(value as 'compatible' | 'direct');
                if (value === 'direct' && !modelId().includes('/')) setModelId('openai/gpt-5.5');
              }}
            />
            <Show when={mode() === 'compatible'}>
              <Field
                label={t('desktop.base.endpoint')}
                type="url"
                required
                value={baseUrl()}
                placeholder="https://api.openai.com/v1"
                onInput={setBaseUrl}
              />
            </Show>
            <Field
              label="API Key"
              type="password"
              required={mode() === 'direct'}
              value={apiKey()}
              onInput={setApiKey}
            />
            <Field
              label={t('desktop.base.modelId')}
              required
              value={modelId()}
              placeholder={mode() === 'direct' ? 'openai/gpt-5.5' : 'gpt-5.5'}
              onInput={setModelId}
            />
          </LiveForm>
          <Show when={runtime.pending()}>
            <RuntimeProgress status={runtime.status()} onCancel={runtime.cancel} />
          </Show>
          <div class="actions">
            <Action onClick={() => setView('picker')}>{t('desktop.settingsModels.otherOpencodeOptions')}</Action>
          </div>
        </div>
      </Match>
    </Switch>
  );
}

/**
 * Standalone local ACP plugin engine registration form.
 * Declares local manifest metadata and explicit capability boundaries (fail-closed).
 */
export function AcpPluginConnect(props: { onClose: () => void; onConnected?: (connectionId: string) => void }) {
  const { t } = usePreferences();
  const [name, setName] = createSignal('');
  const [pluginId, setPluginId] = createSignal('');
  const [engineId, setEngineId] = createSignal('');
  const [command, setCommand] = createSignal('');
  const [argsText, setArgsText] = createSignal('');
  const [modelsText, setModelsText] = createSignal('');
  const [capTools, setCapTools] = createSignal(true);
  const [capGate, setCapGate] = createSignal(false);
  const [capEfforts, setCapEfforts] = createSignal(false);

  const ready = () => !!name().trim() && !!pluginId().trim() && !!engineId().trim() && !!command().trim();

  return (
    <LiveForm
      disabled={!ready()}
      onSubmit={() => {
        const args = argsText().trim() ? argsText().trim().split(/\s+/u) : [];
        const models = modelsText()
          .split(/[,\n]+/u)
          .map((item) => item.trim())
          .filter(Boolean)
          .map((id) => ({ id, name: id }));
        return invoke('models.registerAcpPlugin', {
          protocol: 'acp',
          name: name().trim(),
          pluginId: pluginId().trim(),
          engineId: engineId().trim(),
          command: command().trim(),
          args,
          capabilities: { tools: capTools(), permissionGate: capGate(), efforts: capEfforts(), models: true },
          models,
        });
      }}
      onSuccess={(saved) => {
        const id = (saved as ModelConnection | undefined)?.id;
        if (id) props.onConnected?.(id);
        props.onClose();
      }}
    >
      <div class="guidance-note">
        <span class="status-chip">{t('desktop.settingsModels.standaloneLocalAcpOnly')}</span>
        <p class="muted">{t('desktop.settingsModels.undeclaredCapabilitiesFailClosedAnd')}</p>
      </div>
      <Field
        label={t('desktop.base.name')}
        required
        value={name()}
        placeholder={t('desktop.settingsModels.eGLocalAcpHarness')}
        onInput={setName}
      />
      <div class="provider-headers">
        <Field
          label={t('desktop.settingsModels.pluginId')}
          required
          value={pluginId()}
          placeholder="my-plugin"
          onInput={setPluginId}
        />
        <Field
          label={t('desktop.settingsModels.engineId')}
          required
          value={engineId()}
          placeholder="default"
          onInput={setEngineId}
        />
      </div>
      <Field
        label={t('desktop.settingsModels.localExecutablePath')}
        required
        value={command()}
        placeholder="/usr/local/bin/my-acp-agent"
        onInput={setCommand}
      />
      <Field
        label={t('desktop.settingsModels.argumentsOptional')}
        value={argsText()}
        placeholder="--acp"
        onInput={setArgsText}
      />
      <Field
        label={t('desktop.settingsModels.initialModelIdsCommaSeparated')}
        value={modelsText()}
        placeholder="agent-default"
        onInput={setModelsText}
      />
      <div class="acp-cap-checks">
        <CheckField
          label={t('desktop.settingsModels.declaresControlledToolsMcp')}
          checked={capTools()}
          onChange={setCapTools}
        />
        <CheckField
          label={t('desktop.settingsModels.declaresPerTurnPermissionGate')}
          checked={capGate()}
          onChange={setCapGate}
        />
        <CheckField
          label={t('desktop.settingsModels.declaresReasoningEfforts')}
          checked={capEfforts()}
          onChange={setCapEfforts}
        />
      </div>
    </LiveForm>
  );
}
