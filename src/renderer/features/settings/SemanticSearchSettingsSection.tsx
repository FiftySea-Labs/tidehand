import { formatCompactBytes } from '@tidehand/i18n';
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import type {
  EmbeddingDiscoveredProvider,
  EmbeddingProtocol,
  EmbeddingProviderMode,
  EmbeddingStatusSnapshot,
  EmbeddingTestResult,
} from '../../../shared/embeddings';
import { createHostAction, createHostQuery, invoke } from '../../app/host';
import { RemoteLockBox, useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Action } from '../../ui/components';
import { CommandButton, ErrorNotice, Loading } from '../../ui/live';
import { SelectMenu } from '../../ui/SelectMenu';
import type { ModelConnection } from './model-types';

const LOCAL_EMBEDDING_PRESET_IDS = new Set(['ollama', 'lmstudio', 'lm-studio', 'magpie', 'llamacpp', 'vllm']);

function isLoopbackUrlDraft(raw?: string): boolean {
  if (!raw?.trim()) return false;
  try {
    const parsed = new URL(raw.trim());
    const host = parsed.hostname.replace(/^\[|\]$/gu, '').toLowerCase();
    return host === 'localhost' || host === '::1' || host.startsWith('127.');
  } catch {
    return false;
  }
}

/**
 * Flat settings section for configuring local hybrid semantic retrieval
 * (SQLite FTS5 + local Int8 vector search across Projects, Memories, and History).
 */
export function SemanticSearchSettingsSection(props: { connections: readonly ModelConnection[] }) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const localOnly = () => (remote.isRemote() ? undefined : {});
  const statusQuery = createHostQuery<EmbeddingStatusSnapshot>('embeddings.getStatus', localOnly, true);
  const saveAction = createHostAction();
  const clearKeyAction = createHostAction();
  const testAction = createHostAction();
  const discoverAction = createHostAction();
  const rebuildAction = createHostAction();

  const [mode, setMode] = createSignal<EmbeddingProviderMode>('disabled');
  const [connectionId, setConnectionId] = createSignal('');
  const [protocol, setProtocol] = createSignal<EmbeddingProtocol>('openai-embeddings');
  const [baseUrl, setBaseUrl] = createSignal('');
  const [apiKey, setApiKey] = createSignal('');
  const [modelId, setModelId] = createSignal('');
  const [dirty, setDirty] = createSignal(false);
  const [savedNotice, setSavedNotice] = createSignal('');
  const [testResult, setTestResult] = createSignal<EmbeddingTestResult | null>(null);
  const [discovered, setDiscovered] = createSignal<EmbeddingDiscoveredProvider[]>([]);
  const [discoverNotice, setDiscoverNotice] = createSignal('');

  const availableConnections = createMemo(() =>
    props.connections.filter(
      (conn) =>
        !conn.removed &&
        !conn.disconnected &&
        conn.enabled &&
        conn.authMode !== 'oauth' &&
        conn.protocol !== 'anthropic-messages' &&
        conn.presetId !== 'anthropic' &&
        conn.presetId !== 'anthropic-api',
    ),
  );

  // Reset transient draft state whenever switching between local and remote host scopes.
  createEffect(
    () => remote.isRemote(),
    () => {
      setDirty(false);
      setApiKey('');
      setSavedNotice('');
      setTestResult(null);
      setDiscovered([]);
      setDiscoverNotice('');
    },
  );

  createEffect(
    () => statusQuery.data()?.settings,
    (settings) => {
      if (!settings || dirty()) return;
      setMode(settings.mode);
      setConnectionId(settings.connectionId ?? '');
      setProtocol(settings.protocol);
      setBaseUrl(settings.baseUrl ?? '');
      setModelId(settings.modelId ?? '');
    },
  );

  // Poll index progress every 2s whenever indexing is active or dirty items are queued on the local host.
  const isIndexing = createMemo(
    () => !remote.isRemote() && (statusQuery.data()?.indexing === true || (statusQuery.data()?.queueDepth ?? 0) > 0),
  );
  createEffect(isIndexing, (active) => {
    if (!active) return undefined;
    const timer = setInterval(() => {
      statusQuery.refresh();
    }, 2_000);
    return () => clearInterval(timer);
  });

  const canSave = createMemo(() => {
    const m = mode();
    if (m === 'disabled') return true;
    if (!modelId().trim()) return false;
    if (m === 'connection') return Boolean(connectionId());
    return Boolean(baseUrl().trim());
  });

  const draftIsCloud = createMemo(() => {
    const m = mode();
    if (m === 'disabled') return false;
    if (m === 'custom') {
      const raw = baseUrl().trim();
      if (!raw) return false;
      return !isLoopbackUrlDraft(raw);
    }
    const cid = connectionId();
    if (!cid) return false;
    const conn = availableConnections().find((c) => c.id === cid);
    if (!conn) return false;
    if (conn.baseUrl?.trim()) return !isLoopbackUrlDraft(conn.baseUrl);
    if (
      conn.id === statusQuery.data()?.settings?.connectionId &&
      statusQuery.data()?.settings?.isLoopback !== undefined
    ) {
      return statusQuery.data()!.settings.isLoopback === false;
    }
    return !conn.presetId || !LOCAL_EMBEDDING_PRESET_IDS.has(conn.presetId);
  });

  function applyDiscoveredProvider(provider: EmbeddingDiscoveredProvider) {
    setDirty(true);
    setSavedNotice('');
    setTestResult(null);
    if (provider.connectionId) {
      setMode('connection');
      setConnectionId(provider.connectionId);
    } else {
      setMode('custom');
      setProtocol(provider.protocol);
      setBaseUrl(provider.baseUrl);
    }
    if (provider.models[0]?.modelId) {
      setModelId(provider.models[0].modelId);
    }
  }

  function handleDiscover() {
    setDiscoverNotice('');
    void discoverAction.execute(
      () => invoke<{ providers: EmbeddingDiscoveredProvider[] }>('embeddings.discoverProviders', {}),
      (res) => {
        const reachableLocal = (res.providers ?? []).filter((p) => p.kind === 'local' && p.reachable);
        setDiscovered(reachableLocal);
        if (reachableLocal.length === 0) {
          setDiscoverNotice(t('desktop.settingsModels.semanticSearchNoProvidersFound'));
        }
      },
    );
  }

  function handleTest() {
    setTestResult(null);
    setSavedNotice('');
    void testAction.execute(
      () =>
        invoke<EmbeddingTestResult>('embeddings.testConnection', {
          mode: mode(),
          ...(mode() === 'connection' ? { connectionId: connectionId() } : {}),
          ...(mode() === 'custom'
            ? {
                protocol: protocol(),
                baseUrl: baseUrl().trim(),
                ...(apiKey().trim() ? { apiKey: apiKey().trim() } : {}),
              }
            : {}),
          modelId: modelId().trim(),
        }),
      (res) => {
        setTestResult(res);
        statusQuery.refresh();
      },
    );
  }

  function handleSave() {
    setSavedNotice('');
    setTestResult(null);
    void saveAction.execute(
      () =>
        invoke('embeddings.saveSettings', {
          enabled: mode() !== 'disabled',
          mode: mode(),
          ...(mode() === 'connection' ? { connectionId: connectionId() } : {}),
          ...(mode() === 'custom'
            ? {
                protocol: protocol(),
                baseUrl: baseUrl().trim(),
                ...(apiKey().trim() ? { apiKey: apiKey().trim() } : {}),
              }
            : {}),
          modelId: modelId().trim(),
        }),
      () => {
        setDirty(false);
        setApiKey('');
        setSavedNotice(t('desktop.settingsModels.semanticSearchSaved'));
        statusQuery.refresh();
      },
    );
  }

  function handleClearApiKey() {
    setSavedNotice('');
    setTestResult(null);
    const current = activeSettings();
    void clearKeyAction.execute(
      () =>
        invoke('embeddings.saveSettings', {
          enabled: current?.enabled ?? false,
          mode: current?.mode ?? 'custom',
          clearApiKey: true,
        }),
      () => {
        setApiKey('');
        setSavedNotice(t('desktop.settingsModels.semanticSearchSaved'));
        statusQuery.refresh();
      },
    );
  }

  function handleRebuild() {
    void rebuildAction.execute(
      () => invoke('embeddings.rebuildIndex', {}),
      () => statusQuery.refresh(),
    );
  }

  const stats = () => statusQuery.data()?.stats;
  const activeSettings = () => statusQuery.data()?.settings;

  return (
    <section class="settings-rows semantic-search-section" data-setting-target="models.semanticSearch">
      <header class="settings-section-head settings-subsection-head">
        <h3>{t('desktop.settingsModels.semanticSearchTitle')}</h3>
        <Show when={!remote.isRemote()}>
          <div class="live-actions">
            <Action disabled={discoverAction.pending()} onClick={handleDiscover}>
              {t('desktop.settingsModels.semanticSearchDiscoverLocal')}
            </Action>
          </div>
        </Show>
      </header>

      <RemoteLockBox>
        <Loading active={statusQuery.loading()} />
        <ErrorNotice
          error={
            statusQuery.error() ??
            saveAction.error() ??
            clearKeyAction.error() ??
            testAction.error() ??
            discoverAction.error() ??
            rebuildAction.error()
          }
          onRetry={statusQuery.refresh}
        />

        <div class="setting-row">
          <span>{t('desktop.settingsModels.semanticSearchProvider')}</span>
          <SelectMenu
            variant="compact"
            align="end"
            class="setting-select"
            ariaLabel={t('desktop.settingsModels.semanticSearchProvider')}
            value={mode()}
            options={[
              { value: 'disabled', label: t('desktop.settingsModels.semanticSearchModeOff') },
              { value: 'connection', label: t('desktop.settingsModels.semanticSearchModeConnection') },
              { value: 'custom', label: t('desktop.settingsModels.semanticSearchModeCustom') },
            ]}
            onChange={(next) => {
              setMode(next as EmbeddingProviderMode);
              setDirty(true);
              setSavedNotice('');
              setTestResult(null);
            }}
          />
        </div>

        <Show when={discovered().length > 0}>
          <div class="setting-row">
            <span>{t('desktop.settingsModels.semanticSearchPickDetected')}</span>
            <div class="live-actions setting-inline-control">
              <For each={discovered()}>
                {(provider) => (
                  <Action onClick={() => applyDiscoveredProvider(provider)}>
                    {provider.name}
                    {provider.models[0] ? ` · ${provider.models[0].modelId}` : ''}
                  </Action>
                )}
              </For>
            </div>
          </div>
        </Show>
        <Show when={discoverNotice()}>{(msg) => <p class="muted">{msg()}</p>}</Show>

        <Show when={mode() === 'connection'}>
          <div class="setting-row">
            <span>{t('desktop.settingsModels.semanticSearchConnection')}</span>
            <SelectMenu
              variant="compact"
              align="end"
              class="setting-select"
              ariaLabel={t('desktop.settingsModels.semanticSearchConnection')}
              value={connectionId()}
              options={[
                { value: '', label: t('desktop.settingsGeneral.chooseItem') },
                ...availableConnections().map((conn) => ({
                  value: conn.id,
                  label: conn.name,
                })),
              ]}
              onChange={(next) => {
                setConnectionId(next);
                setDirty(true);
                setSavedNotice('');
              }}
            />
          </div>
        </Show>

        <Show when={mode() === 'custom'}>
          <div class="setting-row">
            <span>{t('desktop.settingsModels.semanticSearchProtocol')}</span>
            <SelectMenu
              variant="compact"
              align="end"
              class="setting-select"
              ariaLabel={t('desktop.settingsModels.semanticSearchProtocol')}
              value={protocol()}
              options={[
                { value: 'openai-embeddings', label: t('desktop.settingsModels.semanticSearchProtocolOpenAi') },
                { value: 'gemini-embeddings', label: t('desktop.settingsModels.semanticSearchProtocolGemini') },
              ]}
              onChange={(next) => {
                setProtocol(next as EmbeddingProtocol);
                setDirty(true);
              }}
            />
          </div>
          <div class="setting-row">
            <span>{t('desktop.settingsModels.semanticSearchBaseUrl')}</span>
            <input
              type="url"
              class="setting-text-input"
              aria-label={t('desktop.settingsModels.semanticSearchBaseUrl')}
              placeholder={t('desktop.settingsModels.semanticSearchBaseUrlPlaceholder')}
              value={baseUrl()}
              onInput={(e) => {
                setBaseUrl(e.currentTarget.value);
                setDirty(true);
              }}
            />
          </div>
          <div class="setting-row">
            <span>{t('desktop.settingsModels.semanticSearchApiKey')}</span>
            <div class="semantic-search-api-key-control">
              <input
                type="password"
                class="setting-text-input"
                aria-label={t('desktop.settingsModels.semanticSearchApiKey')}
                placeholder={
                  activeSettings()?.hasApiKey
                    ? t('desktop.settingsModels.semanticSearchApiKeySaved')
                    : t('desktop.settingsModels.semanticSearchApiKeyOptional')
                }
                value={apiKey()}
                onInput={(e) => {
                  setApiKey(e.currentTarget.value);
                  setDirty(true);
                }}
              />
              <Show when={activeSettings()?.hasApiKey}>
                <Action disabled={clearKeyAction.pending()} onClick={handleClearApiKey}>
                  {t('desktop.settingsModels.semanticSearchClearApiKey')}
                </Action>
              </Show>
            </div>
          </div>
        </Show>

        <Show when={mode() !== 'disabled'}>
          <div class="setting-row">
            <span>{t('desktop.settingsModels.semanticSearchModelId')}</span>
            <input
              type="text"
              class="setting-text-input"
              aria-label={t('desktop.settingsModels.semanticSearchModelId')}
              placeholder={t('desktop.settingsModels.semanticSearchModelPlaceholder')}
              value={modelId()}
              onInput={(e) => {
                setModelId(e.currentTarget.value);
                setDirty(true);
              }}
            />
          </div>
        </Show>

        <div class="setting-row">
          <div class="setting-label">
            <Show when={testResult()}>
              {(res) => (
                <small class={res().ok ? 'muted' : 'error-text'}>
                  {res().ok
                    ? t('desktop.settingsModels.semanticSearchTestPassed', {
                        dims: res().dims ?? 0,
                        ms: res().latencyMs,
                      })
                    : (res().error ?? t('desktop.settingsModels.semanticSearchTestFailed'))}
                </small>
              )}
            </Show>
            <Show when={!testResult() && savedNotice()}>{(msg) => <small class="muted">{msg()}</small>}</Show>
            <Show when={!testResult() && !savedNotice() && draftIsCloud()}>
              <small class="muted">{t('desktop.settingsModels.semanticSearchCloudPrivacyNote')}</small>
            </Show>
          </div>
          <div class="live-actions setting-inline-control">
            <Show when={mode() !== 'disabled'}>
              <Action disabled={!canSave() || testAction.pending()} onClick={handleTest}>
                {t('desktop.settingsModels.semanticSearchTest')}
              </Action>
            </Show>
            <Action primary disabled={!canSave() || saveAction.pending()} onClick={handleSave}>
              {t('desktop.settingsModels.semanticSearchSave')}
            </Action>
          </div>
        </div>

        <Show when={stats()}>
          {(s) => (
            <div class="setting-row">
              <div class="setting-label">
                <span>{t('desktop.settingsModels.semanticSearchStatusIndex')}</span>
                <small class="muted">
                  {isIndexing()
                    ? t('desktop.settingsModels.semanticSearchIndexing', {
                        count: statusQuery.data()?.queueDepth ?? 0,
                      })
                    : t('desktop.settingsModels.semanticSearchStatusSummary', {
                        total: s().totalVectors,
                        projects: s().projectChunkCount,
                        memories: s().memoryCount,
                        messages: s().messageCount,
                        size: formatCompactBytes(s().estimatedBytes, { mbDecimals: 2 }),
                      })}
                </small>
                <Show when={statusQuery.data()?.lastError}>{(err) => <small class="error-text">{err()}</small>}</Show>
              </div>
              <div class="live-actions setting-inline-control">
                <Show when={activeSettings()?.enabled}>
                  <Action disabled={rebuildAction.pending()} onClick={handleRebuild}>
                    {t('desktop.settingsModels.semanticSearchRebuild')}
                  </Action>
                </Show>
                <Show when={s().totalVectors > 0}>
                  <CommandButton
                    action="embeddings.clearIndex"
                    label={t('desktop.settingsModels.semanticSearchClear')}
                    confirm={t('desktop.settingsModels.semanticSearchClearConfirm')}
                    onSuccess={() => statusQuery.refresh()}
                    input={() => ({})}
                  />
                </Show>
              </div>
            </div>
          )}
        </Show>
      </RemoteLockBox>
    </section>
  );
}
