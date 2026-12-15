import { createEffect, createSignal, For, Show } from 'solid-js';
import {
  ELEVENLABS_SPEECH_MODELS,
  ELEVENLABS_SPEECH_VOICES,
  KOKORO_SPEAKER_PRESETS,
  OPENAI_SPEECH_MODELS,
  OPENAI_SPEECH_VOICES,
  type SpeechCloudProvider,
  type SpeechCloudSource,
  type SpeechDownloadStage,
  type SpeechEngineMode,
  type SpeechLocalModelId,
  type SpeechSettingsSnapshot,
  type SpeechSynthesizeResult,
} from '../../../shared/speech';
import { createHostAction, createHostQuery, HostFailure, invoke, refreshHostViews } from '../../app/host';
import { href } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { ErrorNotice, Loading } from '../../ui/live';
import { SelectMenu } from '../../ui/SelectMenu';
import { playSynthesizedAudioPreview, toggleSpeakMessage, updateCachedSpeechTtsConfig } from '../bots/useSpeechTts';

const SPEED_OPTIONS: readonly number[] = [0.75, 1.0, 1.25, 1.5, 2.0];

function formatMb(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  if (mb >= 1000) return `${(mb / 1024).toFixed(1)} GB`;
  if (mb >= 10) return `${Math.round(mb)} MB`;
  return `${Math.max(0.1, mb).toFixed(1)} MB`;
}

/**
 * Pluggable Read Aloud (TTS) settings section rendered inside Settings → Voice.
 * Supports zero-setup System speech, on-demand local neural TTS (`sherpa-onnx-offline-tts`
 * with Kokoro v1.1 / Matcha ZH+EN), and BYOK Cloud TTS (OpenAI-compatible & ElevenLabs).
 */
export function SpeechSettingsSection() {
  const { t, language } = usePreferences();
  const state = createHostQuery<SpeechSettingsSnapshot>('speech.getSettings', () => ({}), true);
  const saveAction = createHostAction();
  const installAction = createHostAction();
  const testAction = createHostAction();

  const [cloudBaseUrl, setCloudBaseUrl] = createSignal('');
  const [cloudModel, setCloudModel] = createSignal('gpt-4o-mini-tts');
  const [cloudVoice, setCloudVoice] = createSignal('alloy');
  const [cloudApiKey, setCloudApiKey] = createSignal('');
  const [elevenlabsModel, setElevenlabsModel] = createSignal('eleven_multilingual_v2');
  const [elevenlabsVoiceId, setElevenlabsVoiceId] = createSignal('EXAVITQu4vr4xnSDxMaL');
  const [elevenlabsApiKey, setElevenlabsApiKey] = createSignal('');
  const [savedNotice, setSavedNotice] = createSignal<string>();
  const [lastRequestedModel, setLastRequestedModel] = createSignal<SpeechLocalModelId>();

  createEffect(
    () => state.data(),
    (snap) => {
      if (!snap) return;
      const cfg = snap.settings;
      setCloudBaseUrl(cfg.cloudBaseUrl ?? '');
      setCloudModel(cfg.cloudModel);
      setCloudVoice(cfg.cloudVoice);
      setElevenlabsModel(cfg.elevenlabsModel);
      setElevenlabsVoiceId(cfg.elevenlabsVoiceId);
      updateCachedSpeechTtsConfig({ mode: cfg.mode, speed: cfg.speed });
    },
  );

  function flashSaved(msg: string) {
    setSavedNotice(msg);
    setTimeout(() => {
      if (savedNotice() === msg) setSavedNotice(undefined);
    }, 2600);
  }

  function updateSettings(patch: Record<string, unknown>, message?: string) {
    void saveAction.execute(
      () => invoke<SpeechSettingsSnapshot>('speech.updateSettings', patch),
      (updated) => {
        updateCachedSpeechTtsConfig({ mode: updated.settings.mode, speed: updated.settings.speed });
        state.refresh();
        refreshHostViews();
        if (message) flashSaved(message);
      },
    );
  }

  function saveCloudFields(event: Event) {
    event.preventDefault();
    const cfg = state.data()?.settings;
    const patch: Record<string, unknown> =
      cfg?.cloudProvider === 'elevenlabs'
        ? {
            elevenlabsModel: elevenlabsModel().trim() || 'eleven_multilingual_v2',
            elevenlabsVoiceId: elevenlabsVoiceId().trim() || 'EXAVITQu4vr4xnSDxMaL',
            ...(elevenlabsApiKey().trim() ? { elevenlabsApiKey: elevenlabsApiKey().trim() } : {}),
          }
        : {
            cloudBaseUrl: cloudBaseUrl().trim() || undefined,
            cloudModel: cloudModel().trim() || 'gpt-4o-mini-tts',
            cloudVoice: cloudVoice().trim() || 'alloy',
            ...(cloudApiKey().trim() ? { cloudApiKey: cloudApiKey().trim() } : {}),
          };

    void saveAction.execute(
      () => invoke<SpeechSettingsSnapshot>('speech.updateSettings', patch),
      (updated) => {
        setCloudApiKey('');
        setElevenlabsApiKey('');
        updateCachedSpeechTtsConfig({ mode: updated.settings.mode, speed: updated.settings.speed });
        state.refresh();
        flashSaved(t('desktop.settingsGeneral.speechSettingsSaved'));
      },
    );
  }

  function clearKey(field: 'cloudApiKey' | 'elevenlabsApiKey') {
    void saveAction.execute(
      () => invoke('speech.updateSettings', { [field]: '' }),
      () => {
        state.refresh();
        flashSaved(t('desktop.settingsGeneral.customApiKeyRemoved'));
      },
    );
  }

  function downloadModel(modelId: SpeechLocalModelId) {
    setLastRequestedModel(modelId);
    void installAction.execute(
      () => invoke('speech.downloadLocalModel', { modelId }),
      () => {
        state.refresh();
        flashSaved(t('desktop.settingsGeneral.speechLocalReady'));
      },
    );
  }

  function cancelDownload() {
    void invoke('speech.cancelDownload')
      .then(() => {
        installAction.clearError();
        state.refresh();
        flashSaved(t('desktop.settingsGeneral.downloadCancelled'));
      })
      .catch(() => {
        // Best-effort cancel.
      });
  }

  function removeModel(modelId?: SpeechLocalModelId) {
    installAction.clearError();
    void installAction.execute(
      () => invoke('speech.removeLocalModel', modelId ? { modelId } : {}),
      () => {
        state.refresh();
        flashSaved(t('desktop.settingsGeneral.speechLocalRemoved'));
      },
    );
  }

  function testCurrentVoice() {
    const snap = state.data();
    if (!snap) return;
    const lang = language().toLowerCase().startsWith('zh') ? 'zh-CN' : 'en-US';
    const sample = t('desktop.settingsGeneral.speechTestSample');
    if (snap.settings.mode === 'system') {
      toggleSpeakMessage(`tts-preview-${Date.now()}`, sample);
      return;
    }
    void testAction.execute(async () => {
      const res = await invoke<SpeechSynthesizeResult>('speech.testVoice', { language: lang, text: sample });
      await playSynthesizedAudioPreview(res, snap.settings.speed);
    });
  }

  function stageLabel(stage: SpeechDownloadStage): string {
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

  const displayedError = () => {
    const installErr = installAction.error();
    if (installErr instanceof HostFailure && installErr.code === 'DICTATION_DOWNLOAD_CANCELLED') {
      return undefined;
    }
    return state.error() ?? saveAction.error() ?? installErr ?? testAction.error();
  };

  function handleRetryError() {
    const installErr = installAction.error();
    const retryModel = lastRequestedModel();
    if (installErr && retryModel) {
      installAction.clearError();
      downloadModel(retryModel);
      return;
    }
    saveAction.clearError();
    installAction.clearError();
    testAction.clearError();
    state.refresh();
  }

  return (
    <div class="dictation-settings speech-settings" data-setting-target="voice.speech">
      <header class="settings-section-head">
        <h2>{t('desktop.settingsGeneral.readAloudTts')}</h2>
        <Show when={savedNotice()}>{(msg) => <span class="dictation-saved-pill">{msg()}</span>}</Show>
      </header>

      <Loading active={state.loading()} />
      <ErrorNotice error={displayedError()} showCode={false} onRetry={handleRetryError} />

      <Show when={state.data()}>
        {(data) => {
          const cfg = () => data().settings;
          const rt = () => data().local;
          const runtimeSizeLabel = () => formatMb(rt().runtimeBytes);
          return (
            <div class="settings-rows dictation-stack">
              <div class="setting-row">
                <span>{t('desktop.settingsGeneral.speechEngine')}</span>
                <ChoiceGroup<SpeechEngineMode>
                  label={t('desktop.settingsGeneral.speechEngine')}
                  value={cfg().mode}
                  items={[
                    { value: 'system', label: t('desktop.settingsGeneral.speechEngineSystem') },
                    { value: 'local', label: t('desktop.settingsGeneral.speechEngineLocal') },
                    { value: 'cloud', label: t('desktop.settingsGeneral.speechEngineCloud') },
                  ]}
                  onChange={(mode) => updateSettings({ mode })}
                />
              </div>

              <div class="setting-row">
                <span>{t('desktop.settingsGeneral.speechSpeed')}</span>
                <div class="dictation-row-actions">
                  <ChoiceGroup<string>
                    label={t('desktop.settingsGeneral.speechSpeed')}
                    value={String(
                      SPEED_OPTIONS.reduce((prev, cur) =>
                        Math.abs(cur - cfg().speed) < Math.abs(prev - cfg().speed) ? cur : prev,
                      ),
                    )}
                    items={SPEED_OPTIONS.map((v) => ({ value: String(v), label: `${v}×` }))}
                    onChange={(speed) => updateSettings({ speed: Number(speed) })}
                  />
                  <Action disabled={testAction.pending()} onClick={testCurrentVoice}>
                    <Icon name="play" size="xs" />
                    {testAction.pending()
                      ? t('desktop.settingsGeneral.speechTestingVoice')
                      : t('desktop.settingsGeneral.speechTestVoice')}
                  </Action>
                </div>
              </div>

              <Show when={cfg().mode === 'local'}>
                <div class="dictation-panel">
                  <div class="dictation-panel-head">
                    <div>
                      <h3>{t('desktop.settingsGeneral.speechLocalTitle')}</h3>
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

                  <Show when={cfg().localModelId === 'kokoro-int8-multi-lang-v1_1'}>
                    <div class="setting-row">
                      <span>{t('desktop.settingsGeneral.speechLocalSpeaker')}</span>
                      <SelectMenu
                        variant="compact"
                        align="end"
                        class="dictation-select"
                        ariaLabel={t('desktop.settingsGeneral.speechLocalSpeaker')}
                        value={String(cfg().localSpeakerId)}
                        options={KOKORO_SPEAKER_PRESETS.map((preset) => ({
                          value: String(preset.id),
                          label: preset.label,
                        }))}
                        onChange={(next) => updateSettings({ localSpeakerId: Number(next) })}
                      />
                    </div>
                  </Show>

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
                                  {formatMb(model.downloadBytes)} · {model.sampleRate / 1000} kHz · ZH / EN
                                </span>
                              </div>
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
                                        onClick={() => downloadModel(model.id)}
                                      >
                                        <Icon name="cloud" />
                                        {t('desktop.settingsGeneral.download2')}
                                      </Action>
                                    }
                                  >
                                    <Action
                                      primary={selected()}
                                      onClick={() =>
                                        updateSettings(
                                          { localModelId: model.id },
                                          t('desktop.settingsGeneral.speechSettingsSaved'),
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
                                <Action onClick={cancelDownload}>{t('common.action.cancel')}</Action>
                              </Show>
                            </div>
                          </div>
                        );
                      }}
                    </For>
                  </div>
                </div>
              </Show>

              <Show when={cfg().mode === 'cloud'}>
                <div class="dictation-panel">
                  <div class="setting-row">
                    <span>{t('desktop.settingsGeneral.speechCloudProvider')}</span>
                    <ChoiceGroup<SpeechCloudProvider>
                      label={t('desktop.settingsGeneral.speechCloudProvider')}
                      value={cfg().cloudProvider}
                      items={[
                        { value: 'openai', label: t('desktop.settingsGeneral.speechCloudProviderOpenAi') },
                        { value: 'elevenlabs', label: t('desktop.settingsGeneral.speechCloudProviderElevenLabs') },
                      ]}
                      onChange={(cloudProvider) => updateSettings({ cloudProvider })}
                    />
                  </div>

                  <Show when={cfg().cloudProvider === 'openai'}>
                    <div class="setting-row">
                      <span>{t('desktop.settingsGeneral.credentialsSource')}</span>
                      <ChoiceGroup<SpeechCloudSource>
                        label={t('desktop.settingsGeneral.credentialsSource')}
                        value={cfg().cloudSource}
                        items={[
                          { value: 'reuse_provider', label: t('desktop.settingsGeneral.reuseProvider') },
                          { value: 'custom', label: t('desktop.settingsGeneral.customEndpoint') },
                        ]}
                        onChange={(cloudSource) => updateSettings({ cloudSource })}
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
                            onChange={(next) => updateSettings({ cloudConnectionId: next })}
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
                                cfg().hasCloudApiKey ? t('desktop.settingsGeneral.savedInKeychainEnterTo') : 'sk-…'
                              }
                              value={cloudApiKey()}
                              onInput={(e) => setCloudApiKey(e.currentTarget.value)}
                            />
                            <Show when={cfg().hasCloudApiKey}>
                              <Action onClick={() => clearKey('cloudApiKey')}>
                                {t('desktop.settingsGeneral.clearKey')}
                              </Action>
                            </Show>
                          </div>
                        </label>
                      </Show>
                      <label class="field">
                        <span>{t('desktop.settingsGeneral.speechCloudModel')}</span>
                        <input
                          type="text"
                          list="speech-openai-models"
                          placeholder="gpt-4o-mini-tts / tts-1"
                          value={cloudModel()}
                          onInput={(e) => setCloudModel(e.currentTarget.value)}
                        />
                        <datalist id="speech-openai-models">
                          <For each={OPENAI_SPEECH_MODELS}>{(m) => <option value={m} />}</For>
                        </datalist>
                      </label>
                      <div class="setting-row">
                        <span>{t('desktop.settingsGeneral.speechCloudVoice')}</span>
                        <SelectMenu
                          variant="compact"
                          align="end"
                          class="dictation-select"
                          ariaLabel={t('desktop.settingsGeneral.speechCloudVoice')}
                          value={cloudVoice()}
                          options={OPENAI_SPEECH_VOICES.map((v) => ({ value: v.id, label: v.label }))}
                          onChange={(next) => {
                            setCloudVoice(next);
                            updateSettings({ cloudVoice: next });
                          }}
                        />
                      </div>
                      <div class="dictation-form-actions">
                        <Action primary disabled={saveAction.pending()} onClick={saveCloudFields}>
                          {t('desktop.settingsGeneral.speechSaveCloudSettings')}
                        </Action>
                      </div>
                    </form>
                  </Show>

                  <Show when={cfg().cloudProvider === 'elevenlabs'}>
                    <form class="dictation-form" onSubmit={saveCloudFields}>
                      <label class="field">
                        <span>{t('desktop.settingsGeneral.speechElevenLabsApiKey')}</span>
                        <div class="dictation-key-row">
                          <input
                            type="password"
                            placeholder={
                              cfg().hasElevenlabsApiKey ? t('desktop.settingsGeneral.savedInKeychainEnterTo') : 'sk_…'
                            }
                            value={elevenlabsApiKey()}
                            onInput={(e) => setElevenlabsApiKey(e.currentTarget.value)}
                          />
                          <Show when={cfg().hasElevenlabsApiKey}>
                            <Action onClick={() => clearKey('elevenlabsApiKey')}>
                              {t('desktop.settingsGeneral.clearKey')}
                            </Action>
                          </Show>
                        </div>
                      </label>
                      <div class="setting-row">
                        <span>{t('desktop.settingsGeneral.speechCloudModel')}</span>
                        <SelectMenu
                          variant="compact"
                          align="end"
                          class="dictation-select"
                          ariaLabel={t('desktop.settingsGeneral.speechCloudModel')}
                          value={elevenlabsModel()}
                          options={ELEVENLABS_SPEECH_MODELS.map((m) => ({ value: m.id, label: m.label }))}
                          onChange={(next) => {
                            setElevenlabsModel(next);
                            updateSettings({ elevenlabsModel: next });
                          }}
                        />
                      </div>
                      <div class="setting-row">
                        <span>{t('desktop.settingsGeneral.speechCloudVoice')}</span>
                        <SelectMenu
                          variant="compact"
                          align="end"
                          class="dictation-select"
                          ariaLabel={t('desktop.settingsGeneral.speechCloudVoice')}
                          value={elevenlabsVoiceId()}
                          options={ELEVENLABS_SPEECH_VOICES.map((v) => ({ value: v.id, label: v.label }))}
                          onChange={(next) => {
                            setElevenlabsVoiceId(next);
                            updateSettings({ elevenlabsVoiceId: next });
                          }}
                        />
                      </div>
                      <label class="field">
                        <span>{t('desktop.settingsGeneral.speechElevenLabsVoiceId')}</span>
                        <input
                          type="text"
                          value={elevenlabsVoiceId()}
                          onInput={(e) => setElevenlabsVoiceId(e.currentTarget.value)}
                        />
                      </label>
                      <div class="dictation-form-actions">
                        <Action primary disabled={saveAction.pending()} onClick={saveCloudFields}>
                          {t('desktop.settingsGeneral.speechSaveCloudSettings')}
                        </Action>
                      </div>
                    </form>
                  </Show>
                </div>
              </Show>
            </div>
          );
        }}
      </Show>
    </div>
  );
}
