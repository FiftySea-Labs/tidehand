import { createEffect, createSignal, For, Show } from 'solid-js';
import type {
  DictationCloudSource,
  DictationDownloadStage,
  DictationLanguage,
  DictationLocalModelId,
  DictationMode,
  DictationStateSnapshot,
} from '../../../shared/dictation';
import { createHostAction, createHostQuery, HostFailure, invoke, refreshHostViews } from '../../app/host';
import { href } from '../../app/navigation';
import { useI18n, usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { ErrorNotice, Loading } from '../../ui/live';

function formatMb(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  if (mb >= 1000) return `${(mb / 1024).toFixed(1)} GB`;
  if (mb >= 10) return `${Math.round(mb)} MB`;
  return `${Math.max(0.1, mb).toFixed(1)} MB`;
}

/**
 * Dual-track zero-bundle-bloat Voice Input settings:
 * - Cloud API (OpenAI-compatible `/v1/audio/transcriptions`, reusing F04 provider credentials or custom key)
 * - Local Offline (`sherpa-onnx` + `SenseVoiceSmall-int8` downloaded on demand into userData; 0 MB DMG bloat)
 */
export function DictationSettings() {
  const { i18nT } = usePreferences();
  const { t: ti } = useI18n();
  const state = createHostQuery<DictationStateSnapshot>('dictation.getState', () => ({}), true);
  const saveAction = createHostAction();
  const installAction = createHostAction();
  const permAction = createHostAction();

  const [cloudBaseUrl, setCloudBaseUrl] = createSignal('');
  const [cloudModel, setCloudModel] = createSignal('gpt-4o-mini-transcribe');
  const [customApiKey, setCustomApiKey] = createSignal('');
  const [hotwordsText, setHotwordsText] = createSignal('');
  const [savedNotice, setSavedNotice] = createSignal<string>();
  const [lastRequestedModel, setLastRequestedModel] = createSignal<DictationLocalModelId>();

  createEffect(
    () => state.data(),
    (snap) => {
      if (!snap) return;
      setCloudBaseUrl(snap.config.cloudBaseUrl ?? '');
      setCloudModel(snap.config.cloudModel ?? 'gpt-4o-mini-transcribe');
      setHotwordsText((snap.config.hotwords ?? []).join(', '));
    },
  );

  function flashSaved(msg: string) {
    setSavedNotice(msg);
    setTimeout(() => {
      if (savedNotice() === msg) setSavedNotice(undefined);
    }, 2600);
  }

  function updateConfig(patch: Record<string, unknown>, message?: string) {
    void saveAction.execute(
      () => invoke('dictation.saveConfig', patch),
      () => {
        state.refresh();
        refreshHostViews();
        if (message) flashSaved(message);
      },
    );
  }

  function saveCloudFields(event: Event) {
    event.preventDefault();
    const patch: Record<string, unknown> = {
      cloudBaseUrl: cloudBaseUrl().trim() || undefined,
      cloudModel: cloudModel().trim() || 'gpt-4o-mini-transcribe',
    };
    if (customApiKey().trim()) {
      patch.customApiKey = customApiKey().trim();
    }
    void saveAction.execute(
      () => invoke('dictation.saveConfig', patch),
      () => {
        setCustomApiKey('');
        state.refresh();
        flashSaved(i18nT('desktop.settingsGeneral.voiceSettingsSaved'));
      },
    );
  }

  function clearCustomKey() {
    void saveAction.execute(
      () => invoke('dictation.saveConfig', { customApiKey: '' }),
      () => {
        state.refresh();
        flashSaved(i18nT('desktop.settingsGeneral.customApiKeyRemoved'));
      },
    );
  }

  function installModel(modelId: DictationLocalModelId) {
    setLastRequestedModel(modelId);
    void installAction.execute(
      () => invoke('dictation.installLocal', { modelId }),
      () => {
        state.refresh();
        flashSaved(i18nT('desktop.settingsGeneral.offlineSpeechModelReady'));
      },
    );
  }

  function cancelInstall() {
    void invoke('dictation.cancelInstall')
      .then(() => {
        installAction.clearError();
        state.refresh();
        flashSaved(i18nT('desktop.settingsGeneral.downloadCancelled'));
      })
      .catch(() => {});
  }

  function removeModel(modelId?: DictationLocalModelId) {
    installAction.clearError();
    void installAction.execute(
      () => invoke('dictation.removeLocal', modelId ? { modelId } : {}),
      () => {
        state.refresh();
        flashSaved(i18nT('desktop.settingsGeneral.removedLocalSpeechFiles'));
      },
    );
  }

  function stageLabel(stage: DictationDownloadStage): string {
    switch (stage) {
      case 'runtime':
        return i18nT('desktop.settingsGeneral.downloadingOfflineRuntime');
      case 'extracting':
        return i18nT('desktop.settingsGeneral.unpackingOfflineRuntime');
      case 'model':
        return i18nT('desktop.settingsGeneral.downloadingSpeechModel');
      case 'verifying':
        return i18nT('desktop.settingsGeneral.verifyingIntegrity');
    }
  }

  const snap = () => state.data();

  const displayedError = () => {
    const installErr = installAction.error();
    if (installErr instanceof HostFailure && installErr.code === 'DICTATION_DOWNLOAD_CANCELLED') {
      return undefined;
    }
    return state.error() ?? saveAction.error() ?? installErr ?? permAction.error();
  };

  function handleRetryError() {
    const installErr = installAction.error();
    const retryModel = lastRequestedModel();
    if (installErr && retryModel) {
      installAction.clearError();
      installModel(retryModel);
      return;
    }
    saveAction.clearError();
    installAction.clearError();
    permAction.clearError();
    state.refresh();
  }

  return (
    <div class="dictation-settings">
      <header class="settings-section-head">
        <h2>{i18nT('desktop.settingsGeneral.voiceInput')}</h2>
        <Show when={savedNotice()}>{(msg) => <span class="dictation-saved-pill">{msg()}</span>}</Show>
      </header>

      <Loading active={state.loading()} />
      <ErrorNotice error={displayedError()} showCode={false} onRetry={handleRetryError} />

      <Show when={snap()}>
        {(data) => {
          const cfg = () => data().config;
          const rt = () => data().runtime;
          const runtimeSizeLabel = () => formatMb(rt().runtimeBytes);
          return (
            <div class="settings-rows dictation-stack">
              <div class="setting-row">
                <span>{i18nT('desktop.settingsGeneral.recognitionEngine')}</span>
                <ChoiceGroup<DictationMode>
                  label={i18nT('desktop.settingsGeneral.recognitionEngine')}
                  value={cfg().mode}
                  items={[
                    { value: 'cloud', label: i18nT('desktop.settingsGeneral.cloudApi') },
                    { value: 'local', label: i18nT('desktop.settingsGeneral.localOffline') },
                  ]}
                  onChange={(mode) => updateConfig({ mode })}
                />
              </div>

              <div class="setting-row">
                <span>{i18nT('desktop.settingsGeneral.language')}</span>
                <ChoiceGroup<DictationLanguage>
                  label={i18nT('desktop.settingsGeneral.language')}
                  value={cfg().language}
                  items={[
                    { value: 'auto', label: i18nT('desktop.settingsGeneral.autoZhEn') },
                    { value: 'zh', label: i18nT('desktop.settingsGeneral.chinese') },
                    { value: 'en', label: 'English' },
                  ]}
                  onChange={(language) => updateConfig({ language })}
                />
              </div>

              <div class="setting-row">
                <div class="dictation-row-copy">
                  <span>{i18nT('desktop.settingsGeneral.cleanUpPunctuationFillerWords')}</span>
                  <small class="muted">
                    {i18nT('desktop.settingsGeneral.optionalPostPassUsingYour')}
                  </small>
                </div>
                <button
                  type="button"
                  class="toggle"
                  role="switch"
                  aria-label={i18nT('desktop.settingsGeneral.cleanUpPunctuationFillerWords')}
                  aria-checked={cfg().polishEnabled ? 'true' : 'false'}
                  onClick={() => updateConfig({ polishEnabled: !cfg().polishEnabled })}
                />
              </div>

              <div class="setting-row">
                <div class="dictation-row-copy">
                  <span>{i18nT('desktop.settingsGeneral.customHotwords')}</span>
                  <small class="muted">
                    {i18nT('desktop.settingsGeneral.commaSeparatedTermsNamesOr')}
                  </small>
                </div>
                <div class="live-actions setting-inline-control">
                  <input
                    type="text"
                    class="setting-input"
                    value={hotwordsText()}
                    placeholder={i18nT('desktop.settingsGeneral.tidehandCodexMcp')}
                    aria-label={i18nT('desktop.settingsGeneral.customHotwords')}
                    onInput={(e) => setHotwordsText(e.currentTarget.value)}
                  />
                  <Action
                    disabled={saveAction.pending()}
                    onClick={() => updateConfig({ hotwords: hotwordsText() }, i18nT('desktop.settingsGeneral.hotwordsSaved'))}
                  >
                    {i18nT('common.action.save')}
                  </Action>
                </div>
              </div>

              <div class="setting-row">
                <div class="dictation-row-copy">
                  <span>{i18nT('desktop.settingsGeneral.microphoneAccess')}</span>
                  <small class="muted">
                    {data().micPermission === 'granted'
                      ? i18nT('desktop.settingsGeneral.grantedOnThisMac')
                      : data().micPermission === 'denied'
                        ? i18nT('desktop.settingsGeneral.deniedInMacosPrivacySettings')
                        : i18nT('desktop.settingsGeneral.willRequestPermissionWhenYou')}
                  </small>
                </div>
                <div class="dictation-row-actions">
                  <Show when={data().micPermission !== 'granted'}>
                    <Action
                      disabled={permAction.pending()}
                      onClick={() =>
                        void permAction.execute(
                          () => invoke('dictation.requestMicPermission'),
                          () => state.refresh(),
                        )
                      }
                    >
                      {i18nT('desktop.settingsGeneral.requestAccess')}
                    </Action>
                  </Show>
                  <Action onClick={() => void invoke('apps.openMacPrivacy', { area: 'microphone' }).catch(() => {})}>
                    {i18nT('desktop.settingsGeneral.systemSettings')}
                  </Action>
                </div>
              </div>

              <Show when={cfg().mode === 'cloud'}>
                <div class="dictation-panel">
                  <h3>{i18nT('desktop.settingsGeneral.openaiCompatibleTranscriptionApi')}</h3>
                  <div class="setting-row">
                    <span>{i18nT('desktop.settingsGeneral.credentialsSource')}</span>
                    <ChoiceGroup<DictationCloudSource>
                      label={i18nT('desktop.settingsGeneral.credentialsSource')}
                      value={cfg().cloudSource}
                      items={[
                        { value: 'reuse_provider', label: i18nT('desktop.settingsGeneral.reuseProvider') },
                        { value: 'custom', label: i18nT('desktop.settingsGeneral.customEndpoint') },
                      ]}
                      onChange={(cloudSource) => updateConfig({ cloudSource })}
                    />
                  </div>

                  <Show when={cfg().cloudSource === 'reuse_provider'}>
                    <Show
                      when={data().reusableConnections.length > 0}
                      fallback={
                        <p class="muted dictation-note">
                          {i18nT('desktop.settingsGeneral.noOpenaiCompatibleProviderFound')}
                          <a class="text-link" href={href('settings/models')}>
                            {i18nT('desktop.settingsGeneral.addOneInModelsProviders')}
                          </a>
                          {i18nT('desktop.settingsGeneral.orSwitchToCustomEndpoint')}
                        </p>
                      }
                    >
                      <div class="setting-row">
                        <span>{i18nT('desktop.settingsGeneral.providerConnection')}</span>
                        <select
                          class="dictation-select"
                          aria-label={i18nT('desktop.settingsGeneral.providerConnection')}
                          value={cfg().cloudConnectionId ?? ''}
                          onChange={(e) => updateConfig({ cloudConnectionId: e.currentTarget.value })}
                        >
                          <For each={data().reusableConnections}>
                            {(conn) => (
                              <option value={conn.id}>
                                {conn.name} ({conn.baseUrl})
                              </option>
                            )}
                          </For>
                        </select>
                      </div>
                    </Show>
                  </Show>

                  <form class="dictation-form" onSubmit={saveCloudFields}>
                    <Show when={cfg().cloudSource === 'custom'}>
                      <label class="field">
                        <span>{i18nT('desktop.settingsGeneral.baseUrl')}</span>
                        <input
                          type="url"
                          placeholder="https://api.openai.com/v1"
                          value={cloudBaseUrl()}
                          onInput={(e) => setCloudBaseUrl(e.currentTarget.value)}
                        />
                      </label>
                      <label class="field">
                        <span>{i18nT('desktop.settingsGeneral.apiKeyStoredInMacos')}</span>
                        <div class="dictation-key-row">
                          <input
                            type="password"
                            placeholder={
                              cfg().hasCustomApiKey
                                ? i18nT('desktop.settingsGeneral.savedInKeychainEnterTo')
                                : 'sk-…'
                            }
                            value={customApiKey()}
                            onInput={(e) => setCustomApiKey(e.currentTarget.value)}
                          />
                          <Show when={cfg().hasCustomApiKey}>
                            <Action onClick={clearCustomKey}>{i18nT('desktop.settingsGeneral.clearKey')}</Action>
                          </Show>
                        </div>
                      </label>
                    </Show>
                    <label class="field">
                      <span>{i18nT('desktop.settingsGeneral.transcriptionModel')}</span>
                      <input
                        type="text"
                        placeholder="gpt-4o-mini-transcribe / whisper-large-v3-turbo"
                        value={cloudModel()}
                        onInput={(e) => setCloudModel(e.currentTarget.value)}
                      />
                    </label>
                    <div class="dictation-form-actions">
                      <Action primary disabled={saveAction.pending()} onClick={saveCloudFields}>
                        {i18nT('desktop.settingsGeneral.saveCloudSettings')}
                      </Action>
                    </div>
                  </form>
                </div>
              </Show>

              <Show when={cfg().mode === 'local'}>
                <div class="dictation-panel">
                  <div class="dictation-panel-head">
                    <div>
                      <h3>{i18nT('desktop.settingsGeneral.localOfflineEngineSherpaOnnx')}</h3>
                      <small class="muted">
                        {i18nT('desktop.settingsGeneral.0MbAppBundleOverhead', { p0: runtimeSizeLabel() })}
                      </small>
                    </div>
                    <Show when={rt().runtimeInstalled || rt().installedModels.length > 0}>
                      <Action
                        disabled={installAction.pending() || Boolean(rt().downloading)}
                        onClick={() => removeModel(undefined)}
                      >
                        {i18nT('desktop.settingsGeneral.removeAllLocalFiles')}
                      </Action>
                    </Show>
                  </div>

                  <div class="dictation-runtime-meta">
                    <span class={['dictation-status-pill', { 'is-ready': rt().runtimeInstalled }]}>
                      {rt().runtimeInstalled
                        ? i18nT('desktop.settingsGeneral.runtimeInstalled')
                        : i18nT('desktop.settingsGeneral.runtimeNotDownloaded')}
                    </span>
                    <span class="dictation-status-pill">
                      {rt().workerRunning
                        ? i18nT('desktop.settingsGeneral.workerActive')
                        : i18nT('desktop.settingsGeneral.workerIdle0MbRam')}
                    </span>
                  </div>

                  <div class="dictation-model-list">
                    <For each={data().models}>
                      {(model) => {
                        const installed = () => rt().installedModels.includes(model.id);
                        const selected = () => cfg().localModelId === model.id;
                        const activeDownload = () => {
                          const progress = rt().downloading;
                          return progress && progress.target === model.id ? progress : undefined;
                        };
                        const percent = () => {
                          const p = activeDownload();
                          return p ? Math.max(1, Math.min(100, Math.round(p.progress * 100))) : 0;
                        };
                        return (
                          <div class={['dictation-model-row', { 'is-selected': selected() }]}>
                            <div class="dictation-model-copy">
                              <div class="dictation-model-title">
                                <strong>{model.name}</strong>
                                <Show when={model.recommended}>
                                  <span class="dictation-rec-badge">{i18nT('desktop.settingsGeneral.recommended')}</span>
                                </Show>
                                <span class="muted">
                                  {formatMb(model.downloadBytes)} · {ti(model.languagesKey)}
                                </span>
                              </div>
                              <small class="muted">{ti(model.summaryKey)}</small>
                              <Show when={activeDownload()}>
                                {(progress) => (
                                  <div class="dictation-progress-block" role="status" aria-live="polite">
                                    <div class="dictation-progress-head">
                                      <span>{stageLabel(progress().stage)}</span>
                                      <span class="muted">
                                        {percent()}% · {formatMb(progress().receivedBytes)} /{' '}
                                        {formatMb(Math.max(progress().totalBytes, progress().receivedBytes, 1))}
                                      </span>
                                    </div>
                                    <progress class="dictation-progress-bar" max={100} value={percent()} />
                                  </div>
                                )}
                              </Show>
                            </div>
                            <div class="dictation-model-actions">
                              <Show
                                when={activeDownload()}
                                fallback={
                                  <Show
                                    when={installed()}
                                    fallback={
                                      <Action
                                        primary={model.recommended}
                                        disabled={installAction.pending() || Boolean(rt().downloading)}
                                        onClick={() => installModel(model.id)}
                                      >
                                        <Icon name="cloud" />
                                        {i18nT('desktop.settingsGeneral.download2')}
                                      </Action>
                                    }
                                  >
                                    <Action
                                      primary={selected()}
                                      onClick={() =>
                                        updateConfig(
                                          { localModelId: model.id },
                                          i18nT('desktop.settingsGeneral.activeOfflineModelUpdated'),
                                        )
                                      }
                                    >
                                      {selected() ? i18nT('desktop.settingsGeneral.selected') : i18nT('desktop.settingsGeneral.useModel')}
                                    </Action>
                                    <Action
                                      disabled={installAction.pending() || Boolean(rt().downloading)}
                                      onClick={() => removeModel(model.id)}
                                    >
                                      {i18nT('desktop.settingsGeneral.remove2')}
                                    </Action>
                                  </Show>
                                }
                              >
                                <Action onClick={cancelInstall}>{i18nT('common.action.cancel')}</Action>
                              </Show>
                            </div>
                          </div>
                        );
                      }}
                    </For>
                  </div>
                </div>
              </Show>
            </div>
          );
        }}
      </Show>
    </div>
  );
}
