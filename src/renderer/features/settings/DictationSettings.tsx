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
  const { tr } = usePreferences();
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
        flashSaved(tr('Voice settings saved', '语音设置已保存'));
      },
    );
  }

  function clearCustomKey() {
    void saveAction.execute(
      () => invoke('dictation.saveConfig', { customApiKey: '' }),
      () => {
        state.refresh();
        flashSaved(tr('Custom API key removed', '已清除独立语音密钥'));
      },
    );
  }

  function installModel(modelId: DictationLocalModelId) {
    setLastRequestedModel(modelId);
    void installAction.execute(
      () => invoke('dictation.installLocal', { modelId }),
      () => {
        state.refresh();
        flashSaved(tr('Offline speech model ready', '离线语音模型已就绪'));
      },
    );
  }

  function cancelInstall() {
    void invoke('dictation.cancelInstall')
      .then(() => {
        installAction.clearError();
        state.refresh();
        flashSaved(tr('Download cancelled', '已取消下载'));
      })
      .catch(() => {});
  }

  function removeModel(modelId?: DictationLocalModelId) {
    installAction.clearError();
    void installAction.execute(
      () => invoke('dictation.removeLocal', modelId ? { modelId } : {}),
      () => {
        state.refresh();
        flashSaved(tr('Removed local speech files', '已移除本机语音文件'));
      },
    );
  }

  function stageLabel(stage: DictationDownloadStage): string {
    switch (stage) {
      case 'runtime':
        return tr('Downloading offline runtime…', '正在下载运行环境…');
      case 'extracting':
        return tr('Unpacking offline runtime…', '正在解压运行环境…');
      case 'model':
        return tr('Downloading speech model…', '正在下载语音模型…');
      case 'verifying':
        return tr('Verifying integrity…', '正在校验完整性…');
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
        <h2>{tr('Voice input', '语音输入')}</h2>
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
                <span>{tr('Recognition engine', '识别引擎')}</span>
                <ChoiceGroup<DictationMode>
                  label={tr('Recognition engine', '识别引擎')}
                  value={cfg().mode}
                  items={[
                    { value: 'cloud', label: tr('Cloud API', '云端 API') },
                    { value: 'local', label: tr('Local offline', '本机离线') },
                  ]}
                  onChange={(mode) => updateConfig({ mode })}
                />
              </div>

              <div class="setting-row">
                <span>{tr('Language', '听写语种')}</span>
                <ChoiceGroup<DictationLanguage>
                  label={tr('Language', '听写语种')}
                  value={cfg().language}
                  items={[
                    { value: 'auto', label: tr('Auto (Zh/En)', '自动（中英混说）') },
                    { value: 'zh', label: tr('Chinese', '中文') },
                    { value: 'en', label: 'English' },
                  ]}
                  onChange={(language) => updateConfig({ language })}
                />
              </div>

              <div class="setting-row">
                <div class="dictation-row-copy">
                  <span>{tr('Clean up punctuation & filler words', '自动修正标点与口语')}</span>
                  <small class="muted">
                    {tr(
                      'Optional post-pass using your default text model; never answers or expands.',
                      '默认关闭；开启后仅整理标点与明显错别字，绝不回答或扩写。',
                    )}
                  </small>
                </div>
                <button
                  type="button"
                  class="toggle"
                  role="switch"
                  aria-label={tr('Clean up punctuation & filler words', '自动修正标点与口语')}
                  aria-checked={cfg().polishEnabled ? 'true' : 'false'}
                  onClick={() => updateConfig({ polishEnabled: !cfg().polishEnabled })}
                />
              </div>

              <div class="setting-row">
                <div class="dictation-row-copy">
                  <span>{tr('Custom hotwords', '自定义热词')}</span>
                  <small class="muted">
                    {tr(
                      'Comma-separated terms, names, or acronyms to boost recognition accuracy.',
                      '用逗号分隔专业术语、人名或项目名，提升语音转写准确率。',
                    )}
                  </small>
                </div>
                <div class="live-actions setting-inline-control">
                  <input
                    type="text"
                    class="setting-input"
                    value={hotwordsText()}
                    placeholder={tr('TideHand, Codex, MCP…', 'TideHand, 搭把手, MCP…')}
                    aria-label={tr('Custom hotwords', '自定义热词')}
                    onInput={(e) => setHotwordsText(e.currentTarget.value)}
                  />
                  <Action
                    disabled={saveAction.pending()}
                    onClick={() => updateConfig({ hotwords: hotwordsText() }, tr('Hotwords saved', '热词已保存'))}
                  >
                    {tr('Save', '保存')}
                  </Action>
                </div>
              </div>

              <div class="setting-row">
                <div class="dictation-row-copy">
                  <span>{tr('Microphone access', '麦克风权限')}</span>
                  <small class="muted">
                    {data().micPermission === 'granted'
                      ? tr('Granted on this Mac', '已授权使用麦克风')
                      : data().micPermission === 'denied'
                        ? tr('Denied in macOS Privacy settings', '系统隐私设置中已拒绝')
                        : tr('Will request permission when you start dictating', '首次点击听写时向系统请求授权')}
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
                      {tr('Request access', '请求权限')}
                    </Action>
                  </Show>
                  <Action onClick={() => void invoke('apps.openMacPrivacy', { area: 'microphone' }).catch(() => {})}>
                    {tr('System Settings', '系统隐私设置')}
                  </Action>
                </div>
              </div>

              <Show when={cfg().mode === 'cloud'}>
                <div class="dictation-panel">
                  <h3>{tr('OpenAI-compatible transcription API', 'OpenAI 兼容语音转写 API')}</h3>
                  <div class="setting-row">
                    <span>{tr('Credentials source', '凭据来源')}</span>
                    <ChoiceGroup<DictationCloudSource>
                      label={tr('Credentials source', '凭据来源')}
                      value={cfg().cloudSource}
                      items={[
                        { value: 'reuse_provider', label: tr('Reuse provider', '复用已配供应商') },
                        { value: 'custom', label: tr('Custom endpoint', '独立语音端点') },
                      ]}
                      onChange={(cloudSource) => updateConfig({ cloudSource })}
                    />
                  </div>

                  <Show when={cfg().cloudSource === 'reuse_provider'}>
                    <Show
                      when={data().reusableConnections.length > 0}
                      fallback={
                        <p class="muted dictation-note">
                          {tr(
                            'No OpenAI-compatible provider found yet. ',
                            '尚未发现可复用的 OpenAI 兼容供应商，可先在 ',
                          )}
                          <a class="text-link" href={href('settings/models')}>
                            {tr('Add one in Models & providers', '模型供应商')}
                          </a>
                          {tr(' or switch to Custom endpoint.', ' 添加或切换至「独立语音端点」。')}
                        </p>
                      }
                    >
                      <div class="setting-row">
                        <span>{tr('Provider connection', '复用连接')}</span>
                        <select
                          class="dictation-select"
                          aria-label={tr('Provider connection', '复用连接')}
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
                        <span>{tr('Base URL', '端点 Base URL')}</span>
                        <input
                          type="url"
                          placeholder="https://api.openai.com/v1"
                          value={cloudBaseUrl()}
                          onInput={(e) => setCloudBaseUrl(e.currentTarget.value)}
                        />
                      </label>
                      <label class="field">
                        <span>{tr('API Key (stored in macOS Keychain)', 'API Key（加密存系统钥匙串）')}</span>
                        <div class="dictation-key-row">
                          <input
                            type="password"
                            placeholder={
                              cfg().hasCustomApiKey
                                ? tr('Saved in Keychain — enter to replace', '已加密保存，输入新密钥可替换')
                                : 'sk-…'
                            }
                            value={customApiKey()}
                            onInput={(e) => setCustomApiKey(e.currentTarget.value)}
                          />
                          <Show when={cfg().hasCustomApiKey}>
                            <Action onClick={clearCustomKey}>{tr('Clear key', '清除')}</Action>
                          </Show>
                        </div>
                      </label>
                    </Show>
                    <label class="field">
                      <span>{tr('Transcription model', '转写模型 ID')}</span>
                      <input
                        type="text"
                        placeholder="gpt-4o-mini-transcribe / whisper-large-v3-turbo"
                        value={cloudModel()}
                        onInput={(e) => setCloudModel(e.currentTarget.value)}
                      />
                    </label>
                    <div class="dictation-form-actions">
                      <Action primary disabled={saveAction.pending()} onClick={saveCloudFields}>
                        {tr('Save cloud settings', '保存云端语音配置')}
                      </Action>
                    </div>
                  </form>
                </div>
              </Show>

              <Show when={cfg().mode === 'local'}>
                <div class="dictation-panel">
                  <div class="dictation-panel-head">
                    <div>
                      <h3>{tr('Local offline engine (sherpa-onnx)', '本机离线引擎（sherpa-onnx · 按需下载）')}</h3>
                      <small class="muted">
                        {tr(
                          `0 MB app bundle overhead. Runtime (~${runtimeSizeLabel()}) and model weights download on demand into local data and unload automatically after 60s idle.`,
                          `主安装包 0 MB 膨胀；运行环境（约 ${runtimeSizeLabel()}）与模型均按需下载至本地数据目录，推理隔离子进程空闲 60 秒自动释放内存。`,
                        )}
                      </small>
                    </div>
                    <Show when={rt().runtimeInstalled || rt().installedModels.length > 0}>
                      <Action
                        disabled={installAction.pending() || Boolean(rt().downloading)}
                        onClick={() => removeModel(undefined)}
                      >
                        {tr('Remove all local files', '清理全部本机语音文件')}
                      </Action>
                    </Show>
                  </div>

                  <div class="dictation-runtime-meta">
                    <span class={['dictation-status-pill', { 'is-ready': rt().runtimeInstalled }]}>
                      {rt().runtimeInstalled
                        ? tr('Runtime installed', '运行时已安装')
                        : tr('Runtime not downloaded', '运行时未下载')}
                    </span>
                    <span class="dictation-status-pill">
                      {rt().workerRunning
                        ? tr('Worker active', '推理进程活跃中')
                        : tr('Worker idle (0 MB RAM)', '空闲休眠（0 内存占用）')}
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
                                  <span class="dictation-rec-badge">{tr('Recommended', '推荐')}</span>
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
                                        {tr('Download', '按需下载')}
                                      </Action>
                                    }
                                  >
                                    <Action
                                      primary={selected()}
                                      onClick={() =>
                                        updateConfig(
                                          { localModelId: model.id },
                                          tr('Active offline model updated', '已切换离线语音模型'),
                                        )
                                      }
                                    >
                                      {selected() ? tr('Selected', '当前使用') : tr('Use model', '启用')}
                                    </Action>
                                    <Action
                                      disabled={installAction.pending() || Boolean(rt().downloading)}
                                      onClick={() => removeModel(model.id)}
                                    >
                                      {tr('Remove', '删除')}
                                    </Action>
                                  </Show>
                                }
                              >
                                <Action onClick={cancelInstall}>{tr('Cancel', '取消')}</Action>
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
