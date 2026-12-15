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
import { ErrorNotice, Loading, SwitchControl } from '../../ui/live';
import { SelectMenu } from '../../ui/SelectMenu';
import { SpeechSettingsSection } from './SpeechSettingsSection';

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
  const { t } = usePreferences();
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
        flashSaved(t('desktop.settingsGeneral.voiceSettingsSaved'));
      },
    );
  }

  function clearCustomKey() {
    void saveAction.execute(
      () => invoke('dictation.saveConfig', { customApiKey: '' }),
      () => {
        state.refresh();
        flashSaved(t('desktop.settingsGeneral.customApiKeyRemoved'));
      },
    );
  }

  function installModel(modelId: DictationLocalModelId) {
    setLastRequestedModel(modelId);
    void installAction.execute(
      () => invoke('dictation.installLocal', { modelId }),
      () => {
        state.refresh();
        flashSaved(t('desktop.settingsGeneral.offlineSpeechModelReady'));
      },
    );
  }

  function cancelInstall() {
    void invoke('dictation.cancelInstall')
      .then(() => {
        installAction.clearError();
        state.refresh();
        flashSaved(t('desktop.settingsGeneral.downloadCancelled'));
      })
      .catch(() => {});
  }

  function removeModel(modelId?: DictationLocalModelId) {
    installAction.clearError();
    void installAction.execute(
      () => invoke('dictation.removeLocal', modelId ? { modelId } : {}),
      () => {
        state.refresh();
        flashSaved(t('desktop.settingsGeneral.removedLocalSpeechFiles'));
      },
    );
  }

  function stageLabel(stage: DictationDownloadStage): string {
    switch (stage) {
      case 'runtime':
        return t('desktop.settingsGeneral.downloadingOfflineRuntime');
      case 'extracting':
        return t('desktop.settingsGeneral.unpackingOfflineRuntime');
      case 'model':
        return t('desktop.settingsGeneral.downloadingSpeechModel');
      case 'verifying':
        return t('desktop.settingsGeneral.verifyingIntegrity');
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
    <div class="dictation-settings" data-setting-target="voice.root">
      <header class="settings-section-head">
        <h2>{t('desktop.settingsGeneral.voiceInput')}</h2>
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
              <div class="setting-row" data-setting-target="voice.enabled">
                <div class="dictation-row-copy">
                  <span>{t('desktop.settingsGeneral.enableVoiceInput')}</span>
                  <small class="muted">{t('desktop.settingsGeneral.enableVoiceInputDesc')}</small>
                </div>
                <SwitchControl
                  label={t('desktop.settingsGeneral.enableVoiceInput')}
                  checked={cfg().enabled}
                  disabled={saveAction.pending()}
                  onChange={(enabled) => updateConfig({ enabled })}
                />
              </div>

              <Show when={cfg().enabled}>
                <div class="setting-row">
                  <span>{t('desktop.settingsGeneral.recognitionEngine')}</span>
                  <ChoiceGroup<DictationMode>
                    label={t('desktop.settingsGeneral.recognitionEngine')}
                    value={cfg().mode}
                    items={[
                      { value: 'cloud', label: t('desktop.settingsGeneral.cloudApi') },
                      { value: 'local', label: t('desktop.settingsGeneral.localOffline') },
                    ]}
                    onChange={(mode) => updateConfig({ mode })}
                  />
                </div>

                <div class="setting-row">
                  <span>{t('desktop.settingsGeneral.language')}</span>
                  <ChoiceGroup<DictationLanguage>
                    label={t('desktop.settingsGeneral.language')}
                    value={cfg().language}
                    items={[
                      { value: 'auto', label: t('desktop.settingsGeneral.autoZhEn') },
                      { value: 'zh', label: t('desktop.settingsGeneral.chinese') },
                      { value: 'en', label: 'English' },
                    ]}
                    onChange={(language) => updateConfig({ language })}
                  />
                </div>

                <div class="setting-row">
                  <div class="dictation-row-copy">
                    <span>{t('desktop.settingsGeneral.cleanUpPunctuationFillerWords')}</span>
                    <small class="muted">{t('desktop.settingsGeneral.optionalPostPassUsingYour')}</small>
                  </div>
                  <SwitchControl
                    label={t('desktop.settingsGeneral.cleanUpPunctuationFillerWords')}
                    checked={cfg().polishEnabled}
                    disabled={saveAction.pending()}
                    onChange={(polishEnabled) => updateConfig({ polishEnabled })}
                  />
                </div>

                <div class="setting-row" data-setting-target="voice.hotwords">
                  <div class="dictation-row-copy">
                    <span>{t('desktop.settingsGeneral.customHotwords')}</span>
                    <small class="muted">{t('desktop.settingsGeneral.commaSeparatedTermsNamesOr')}</small>
                  </div>
                  <div class="live-actions setting-inline-control">
                    <input
                      type="text"
                      class="setting-input"
                      value={hotwordsText()}
                      placeholder={t('desktop.settingsGeneral.tidehandCodexMcp')}
                      aria-label={t('desktop.settingsGeneral.customHotwords')}
                      onInput={(e) => setHotwordsText(e.currentTarget.value)}
                    />
                    <Action
                      disabled={saveAction.pending()}
                      onClick={() =>
                        updateConfig({ hotwords: hotwordsText() }, t('desktop.settingsGeneral.hotwordsSaved'))
                      }
                    >
                      {t('common.action.save')}
                    </Action>
                  </div>
                </div>

                <div class="setting-row" data-setting-target="voice.microphone">
                  <div class="dictation-row-copy">
                    <span>{t('desktop.settingsGeneral.microphoneAccess')}</span>
                    <small class="muted">
                      {data().micPermission === 'granted'
                        ? t('desktop.settingsGeneral.grantedOnThisMac')
                        : data().micPermission === 'denied'
                          ? t('desktop.settingsGeneral.deniedInMacosPrivacySettings')
                          : t('desktop.settingsGeneral.willRequestPermissionWhenYou')}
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
                        {t('desktop.settingsGeneral.requestAccess')}
                      </Action>
                    </Show>
                    <Action
                      onClick={() => {
                        location.hash = href('settings/permissions/system');
                      }}
                    >
                      {t('desktop.settingsGeneral.sysPerm.tabSystem')}
                    </Action>
                    <Action onClick={() => void invoke('apps.openMacPrivacy', { area: 'microphone' }).catch(() => {})}>
                      {t('desktop.settingsGeneral.systemSettings')}
                    </Action>
                  </div>
                </div>

                <Show when={cfg().mode === 'cloud'}>
                  <div class="dictation-panel">
                    <h3>{t('desktop.settingsGeneral.openaiCompatibleTranscriptionApi')}</h3>
                    <div class="setting-row">
                      <span>{t('desktop.settingsGeneral.credentialsSource')}</span>
                      <ChoiceGroup<DictationCloudSource>
                        label={t('desktop.settingsGeneral.credentialsSource')}
                        value={cfg().cloudSource}
                        items={[
                          { value: 'reuse_provider', label: t('desktop.settingsGeneral.reuseProvider') },
                          { value: 'custom', label: t('desktop.settingsGeneral.customEndpoint') },
                        ]}
                        onChange={(cloudSource) => updateConfig({ cloudSource })}
                      />
                    </div>

                    <Show when={cfg().cloudSource === 'reuse_provider'}>
                      <Show
                        when={data().reusableConnections.length > 0}
                        fallback={
                          <p class="muted dictation-note">
                            {t('desktop.settingsGeneral.noOpenaiCompatibleProviderFound')}
                            <a class="text-link" href={href('settings/models')}>
                              {t('desktop.settingsGeneral.addOneInModelsProviders')}
                            </a>
                            {t('desktop.settingsGeneral.orSwitchToCustomEndpoint')}
                          </p>
                        }
                      >
                        <div class="setting-row">
                          <span>{t('desktop.settingsGeneral.providerConnection')}</span>
                          <SelectMenu
                            variant="compact"
                            align="end"
                            class="dictation-select"
                            ariaLabel={t('desktop.settingsGeneral.providerConnection')}
                            value={cfg().cloudConnectionId ?? ''}
                            options={data().reusableConnections.map((conn) => ({
                              value: conn.id,
                              label: `${conn.name} (${conn.baseUrl})`,
                            }))}
                            onChange={(next) => updateConfig({ cloudConnectionId: next })}
                          />
                        </div>
                      </Show>
                    </Show>

                    <form class="dictation-form" onSubmit={saveCloudFields}>
                      <Show when={cfg().cloudSource === 'custom'}>
                        <label class="field">
                          <span>{t('desktop.settingsGeneral.baseUrl')}</span>
                          <input
                            type="url"
                            placeholder="https://api.openai.com/v1"
                            value={cloudBaseUrl()}
                            onInput={(e) => setCloudBaseUrl(e.currentTarget.value)}
                          />
                        </label>
                        <label class="field">
                          <span>{t('desktop.settingsGeneral.apiKeyStoredInMacos')}</span>
                          <div class="dictation-key-row">
                            <input
                              type="password"
                              placeholder={
                                cfg().hasCustomApiKey ? t('desktop.settingsGeneral.savedInKeychainEnterTo') : 'sk-…'
                              }
                              value={customApiKey()}
                              onInput={(e) => setCustomApiKey(e.currentTarget.value)}
                            />
                            <Show when={cfg().hasCustomApiKey}>
                              <Action onClick={clearCustomKey}>{t('desktop.settingsGeneral.clearKey')}</Action>
                            </Show>
                          </div>
                        </label>
                      </Show>
                      <label class="field">
                        <span>{t('desktop.settingsGeneral.transcriptionModel')}</span>
                        <input
                          type="text"
                          placeholder="gpt-4o-mini-transcribe / whisper-large-v3-turbo"
                          value={cloudModel()}
                          onInput={(e) => setCloudModel(e.currentTarget.value)}
                        />
                      </label>
                      <div class="dictation-form-actions">
                        <Action primary disabled={saveAction.pending()} onClick={saveCloudFields}>
                          {t('desktop.settingsGeneral.saveCloudSettings')}
                        </Action>
                      </div>
                    </form>
                  </div>
                </Show>

                <Show when={cfg().mode === 'local'}>
                  <div class="dictation-panel">
                    <div class="dictation-panel-head">
                      <div>
                        <h3>{t('desktop.settingsGeneral.localOfflineEngineSherpaOnnx')}</h3>
                        <small class="muted">
                          {t('desktop.settingsGeneral.0MbAppBundleOverhead', { p0: runtimeSizeLabel() })}
                        </small>
                      </div>
                      <Show when={rt().runtimeInstalled || rt().installedModels.length > 0}>
                        <Action
                          disabled={installAction.pending() || Boolean(rt().downloading)}
                          onClick={() => removeModel(undefined)}
                        >
                          {t('desktop.settingsGeneral.removeAllLocalFiles')}
                        </Action>
                      </Show>
                    </div>

                    <div class="dictation-runtime-meta">
                      <span class={['dictation-status-pill', { 'is-ready': rt().runtimeInstalled }]}>
                        {rt().runtimeInstalled
                          ? t('desktop.settingsGeneral.runtimeInstalled')
                          : t('desktop.settingsGeneral.runtimeNotDownloaded')}
                      </span>
                      <span class="dictation-status-pill">
                        {rt().workerRunning
                          ? t('desktop.settingsGeneral.workerActive')
                          : t('desktop.settingsGeneral.workerIdle0MbRam')}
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
                                    <span class="dictation-rec-badge">{t('desktop.settingsGeneral.recommended')}</span>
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
                                          {t('desktop.settingsGeneral.download2')}
                                        </Action>
                                      }
                                    >
                                      <Action
                                        primary={selected()}
                                        onClick={() =>
                                          updateConfig(
                                            { localModelId: model.id },
                                            t('desktop.settingsGeneral.activeOfflineModelUpdated'),
                                          )
                                        }
                                      >
                                        {selected()
                                          ? t('desktop.settingsGeneral.selected')
                                          : t('desktop.settingsGeneral.useModel')}
                                      </Action>
                                      <Action
                                        disabled={installAction.pending() || Boolean(rt().downloading)}
                                        onClick={() => removeModel(model.id)}
                                      >
                                        {t('desktop.settingsGeneral.remove2')}
                                      </Action>
                                    </Show>
                                  }
                                >
                                  <Action onClick={cancelInstall}>{t('common.action.cancel')}</Action>
                                </Show>
                              </div>
                            </div>
                          );
                        }}
                      </For>
                    </div>
                  </div>
                </Show>
              </Show>
            </div>
          );
        }}
      </Show>

      <SpeechSettingsSection />
    </div>
  );
}
