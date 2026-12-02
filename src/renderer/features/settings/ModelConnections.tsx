import { modelProtocols, type ModelProtocol } from '../../../shared/provider-presets';
import { createSignal, For, Show } from 'solid-js';
import { createHostQuery, HostFailure, invoke } from '../../app/host';
import { RemoteLockBox, useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { LocalPathField } from '../../ui/LocalPathField';
import { Action, Empty, Field, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { CheckField, ErrorNotice, LiveForm, Loading, SelectField } from '../../ui/live';
import { ModelSettingsHeader } from './ModelSectionTabs';
import { ProviderDetail } from './ProviderDetail';
import { ProviderImport } from './ProviderImport';
import { ProviderWizard } from './ProviderWizard';
import { createRuntimePreparation, RuntimeProgress } from './RuntimePreparation';
import type { ModelConnection, ModelDirectory } from './model-types';

/**
 * Master-detail view for managing model provider connections, accounts, and catalogues.
 * Supports pointer drag-and-drop reordering for active connections alongside keyboard
 * Move Up / Move Down actions in the detail menu.
 */
export function ModelConnections(_props: { page?: string }) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const catalog = createHostQuery<ModelDirectory>('models.list', undefined, true);
  const [editor, setEditor] = createSignal<ModelConnection>();
  const [adding, setAdding] = createSignal(false);
  const [manual, setManual] = createSignal<ModelConnection>();
  const [query, setQuery] = createSignal('');
  const [active, setActive] = createSignal<string>();
  const [importMode, setImportMode] = createSignal<'local' | 'file' | null>(null);
  const [localServersOpen, setLocalServersOpen] = createSignal(false);
  const [showPaused, setShowPaused] = createSignal(true);
  const [draggingId, setDraggingId] = createSignal<string>();
  const [dropTargetId, setDropTargetId] = createSignal<string>();

  const visible = () =>
    (catalog.data()?.connections ?? []).filter(
      (row) =>
        !row.removed &&
        (row.name + ' ' + (row.presetId ?? row.kind)).toLocaleLowerCase().includes(query().trim().toLocaleLowerCase()),
    );

  const activeRows = () => visible().filter((row) => row.enabled && !row.disconnected);
  const inactiveRows = () => visible().filter((row) => !row.enabled || row.disconnected);
  const selected = () => visible().find((row) => row.id === active()) ?? activeRows()[0] ?? inactiveRows()[0];

  const modelCount = (connectionId: string) =>
    (catalog.data()?.models ?? []).filter((model) => model.connectionId === connectionId && model.available !== false)
      .length;

  function beginDrag(event: PointerEvent, sourceId: string) {
    if (event.button !== 0 || activeRows().length < 2) return;
    event.preventDefault();
    event.stopPropagation();
    const listEl = (event.currentTarget as HTMLElement).closest('.provider-nav-list');
    if (!listEl) return;
    setDraggingId(sourceId);
    setDropTargetId(sourceId);

    const resolveTarget = (clientY: number) => {
      const items = [...listEl.querySelectorAll<HTMLElement>('[data-drag-connection-id]')];
      let target = sourceId;
      for (const item of items) {
        const rect = item.getBoundingClientRect();
        if (clientY >= rect.top && clientY <= rect.bottom) {
          target = item.dataset.dragConnectionId ?? target;
          break;
        }
        if (clientY < rect.top) {
          target = item.dataset.dragConnectionId ?? target;
          break;
        }
        target = item.dataset.dragConnectionId ?? target;
      }
      return target;
    };

    const onMove = (moveEvent: PointerEvent) => {
      setDropTargetId(resolveTarget(moveEvent.clientY));
    };

    const onUp = (upEvent: PointerEvent) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      const targetId = resolveTarget(upEvent.clientY);
      setDraggingId(undefined);
      setDropTargetId(undefined);
      if (!targetId || targetId === sourceId) return;
      const all = (catalog.data()?.connections ?? []).filter((row) => !row.removed).map((row) => row.id);
      const from = all.indexOf(sourceId);
      const to = all.indexOf(targetId);
      if (from < 0 || to < 0 || from === to) return;
      const next = [...all];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      void invoke('models.reorderConnections', { connectionIds: next }).then(
        () => catalog.refresh(),
        () => {},
      );
    };

    const onCancel = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      setDraggingId(undefined);
      setDropTargetId(undefined);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
  }

  const renderConnectionRow = (row: ModelConnection, draggable: boolean) => {
    const count = modelCount(row.id);
    const tone = row.disconnected ? 'warn' : row.enabled ? 'active' : 'paused';
    const isDragging = () => draggingId() === row.id;
    const isDropTarget = () => dropTargetId() === row.id && draggingId() !== undefined && draggingId() !== row.id;
    return (
      <div
        class={['provider-nav-item', { 'is-dragging': isDragging(), 'is-drop-target': isDropTarget() }]}
        data-drag-connection-id={draggable ? row.id : undefined}
      >
        <Show when={!remote.isRemote() && draggable && activeRows().length > 1}>
          <span
            class="drag-handle row-secondary"
            role="presentation"
            title={t('desktop.settingsModels.dragToReorder')}
            aria-label={t('desktop.settingsModels.dragToReorder') + ' · ' + row.name}
            onPointerDown={(event) => beginDrag(event, row.id)}
          >
            <Icon name="menu" />
          </span>
        </Show>
        <button
          class="provider-management-link"
          type="button"
          aria-pressed={selected()?.id === row.id ? 'true' : 'false'}
          onClick={() => setActive(row.id)}
        >
          <span class="provider-link-name">
            <i class={`status-dot ${tone}`} aria-hidden="true" />
            <span>{row.name}</span>
          </span>
          <small class="provider-link-meta">
            <Show
              when={row.enabled && !row.disconnected}
              fallback={row.disconnected ? t('desktop.settingsModels.disconnected') : t('desktop.base.paused')}
            >
              {count}
            </Show>
          </small>
        </button>
      </div>
    );
  };

  return (
    <>
      <ModelSettingsHeader
        active="models"
        actions={
          <RemoteLockBox inline>
            <Action icon="cpu" onClick={() => setLocalServersOpen(true)}>
              {t('desktop.settingsModels.localServers')}
            </Action>
            <Action icon="upload" onClick={() => setImportMode('local')}>
              {t('desktop.settingsModels.import')}
            </Action>
            <Action primary icon="plus" onClick={() => setAdding(true)}>
              {t('desktop.base.addConnection')}
            </Action>
          </RemoteLockBox>
        }
      />
      <Loading active={catalog.loading()} />
      <ErrorNotice error={catalog.error()} onRetry={catalog.refresh} />
      <Show
        when={catalog.data()?.connections.some((row) => !row.removed)}
        fallback={
          <Show when={!catalog.loading()}>
            <Empty icon="link" compact label={t('desktop.base.noConnections')} />
          </Show>
        }
      >
        <div class="provider-management">
          <aside class="provider-management-nav">
            <label class="search-field compact-search">
              <Icon name="search" />
              <input
                type="search"
                aria-label={t('desktop.settingsModels.searchConnections')}
                placeholder={t('common.action.search')}
                value={query()}
                onInput={(event) => setQuery(event.currentTarget.value)}
              />
            </label>
            <div class="provider-nav-list" role="group" aria-label={t('desktop.base.providers')}>
              <Show
                when={visible().length > 0}
                fallback={<p class="muted">{t('desktop.settingsModels.noMatchingConnections')}</p>}
              >
                <For each={activeRows()}>{(row) => renderConnectionRow(row, true)}</For>
                <Show when={inactiveRows().length > 0}>
                  <button
                    type="button"
                    class="provider-nav-group-toggle"
                    aria-expanded={showPaused() ? 'true' : 'false'}
                    onClick={() => setShowPaused(!showPaused())}
                  >
                    <Icon name={showPaused() ? 'down' : 'next'} />
                    <span>
                      {t('desktop.settingsModels.paused')} · {inactiveRows().length}
                    </span>
                  </button>
                  <Show when={showPaused()}>
                    <For each={inactiveRows()}>{(row) => renderConnectionRow(row, false)}</For>
                  </Show>
                </Show>
              </Show>
            </div>
          </aside>
          <Show when={selected()?.id} keyed>
            {(id) => {
              const connection = () => catalog.data()?.connections.find((row) => row.id === id && !row.removed);
              return (
                <Show when={connection()}>
                  {(conn) => (
                    <ProviderDetail
                      connection={conn()}
                      catalog={catalog.data()!}
                      onEdit={() => setEditor(conn())}
                      onAddModel={() => setManual(conn())}
                    />
                  )}
                </Show>
              );
            }}
          </Show>
        </div>
      </Show>
      <Show when={importMode()}>
        {(mode) => <ProviderImport initialMode={mode()} onClose={() => setImportMode(null)} />}
      </Show>
      <Show when={localServersOpen()}>
        <LocalServersModal onClose={() => setLocalServersOpen(false)} onConnected={() => catalog.refresh()} />
      </Show>
      <Show when={adding()}>
        <ProviderWizard onClose={() => setAdding(false)} />
      </Show>
      <Show when={editor()} keyed>
        {(item) => <ConnectionEditor connection={item} onClose={() => setEditor(undefined)} />}
      </Show>
      <Show when={manual()} keyed>
        {(item) => <ManualModelEditor connection={item} onClose={() => setManual(undefined)} />}
      </Show>
    </>
  );
}

function ConnectionEditor(props: { connection: ModelConnection; onClose: () => void }) {
  const { t } = usePreferences();
  const kind = () => props.connection.kind;
  const [name, setName] = createSignal(props.connection?.name ?? '');
  const [baseUrl, setBaseUrl] = createSignal(props.connection?.baseUrl ?? '');
  const [executable, setExecutable] = createSignal(props.connection?.executable ?? '');
  const [key, setKey] = createSignal('');
  const [headers, setHeaders] = createSignal('');
  const [protocol, setProtocol] = createSignal<ModelProtocol>(props.connection.protocol ?? 'openai-chat');
  const [clear, setClear] = createSignal(false);
  const [savedVersion, setSavedVersion] = createSignal(props.connection.version);
  const withEndpoint = () => kind() === 'pi' || kind() === 'opencode';
  const productChangesDestination = () =>
    !!props.connection &&
    (props.connection.kind !== kind() ||
      (props.connection.baseUrl ?? '') !== baseUrl().trim() ||
      (props.connection.executable ?? '') !== executable().trim() ||
      (props.connection.protocol ?? 'openai-chat') !== protocol());
  const needsConfirm = () =>
    productChangesDestination() && !!props.connection?.hasCredential && !key() && !headers() && !clear();

  return (
    <Modal title={t('desktop.base.edit') + ' · ' + props.connection.name} onClose={props.onClose}>
      <LiveForm
        disabled={!name().trim() || (kind() === 'pi' && !baseUrl().trim()) || needsConfirm()}
        onSubmit={async () => {
          let headersValue: Record<string, string> | undefined;
          if (kind() !== 'codex' && headers().trim() && !clear()) {
            try {
              const value = JSON.parse(headers()) as unknown;
              if (
                !value ||
                typeof value !== 'object' ||
                Array.isArray(value) ||
                Object.values(value).some((entry) => typeof entry !== 'string')
              ) {
                throw new Error();
              }
              headersValue = value as Record<string, string>;
            } catch {
              throw new HostFailure('INVALID_INPUT');
            }
          }
          const saved = await invoke<ModelConnection>('models.saveConnection', {
            id: props.connection?.id,
            expectedVersion: savedVersion(),
            kind: kind(),
            name: name().trim(),
            baseUrl: withEndpoint() ? baseUrl().trim() || undefined : undefined,
            protocol: kind() === 'pi' ? protocol() : undefined,
            executable: executable().trim(),
            ...(kind() !== 'codex' && key() && !clear() ? { apiKey: key() } : {}),
            ...(headersValue ? { headers: headersValue } : {}),
            clearCredentials: clear(),
          });
          setSavedVersion(saved.version);
          if (kind() === 'opencode' && (key() || clear())) {
            await invoke('models.refreshCatalog', { connectionId: saved.id });
          }
          return saved;
        }}
        onSuccess={props.onClose}
      >
        <Field label={t('desktop.base.name')} required value={name()} onInput={setName} />
        <Show when={kind() === 'pi' || (kind() === 'opencode' && !!props.connection.baseUrl)}>
          <Field
            label={t('desktop.base.endpoint')}
            type="url"
            required={kind() === 'pi'}
            value={baseUrl()}
            onInput={setBaseUrl}
          />
        </Show>
        <Show when={kind() === 'pi'}>
          <SelectField
            label={t('desktop.settingsModels.apiFormat')}
            value={protocol()}
            items={modelProtocols.map((value) => ({ value, label: value }))}
            onChange={(value) => setProtocol(value as ModelProtocol)}
          />
        </Show>
        <Show
          when={
            kind() !== 'codex' &&
            kind() !== 'acp-plugin' &&
            !(kind() === 'antigravity' && props.connection.authMode !== 'api-key')
          }
        >
          <Field
            label={kind() === 'antigravity' ? 'Gemini API key' : kind() === 'opencode' ? 'OpenCode API key' : 'API key'}
            type="password"
            value={key()}
            onInput={setKey}
          />
          <Show when={kind() !== 'antigravity' && !(kind() === 'opencode' && !props.connection.baseUrl)}>
            <Field
              label={t('desktop.settingsModels.replacementRequestHeadersJson')}
              type="password"
              value={headers()}
              onInput={setHeaders}
            />
          </Show>
          <Show when={props.connection?.hasCredential}>
            <CheckField
              label={t('desktop.settingsModels.clearStoredCredentials')}
              checked={clear()}
              onChange={setClear}
            />
          </Show>
        </Show>
        <Show
          when={
            kind() === 'codex' ||
            kind() === 'claude' ||
            kind() === 'antigravity' ||
            kind() === 'opencode' ||
            kind() === 'pi' ||
            !!props.connection.executable
          }
        >
          <details class="live-disclosure">
            <summary>{t('desktop.settingsModels.advanced')}</summary>
            <Show when={kind() === 'opencode' && !props.connection.baseUrl}>
              <Field label={t('desktop.base.endpoint')} type="url" value={baseUrl()} onInput={setBaseUrl} />
              <Field
                label={t('desktop.settingsModels.replacementRequestHeadersJson')}
                type="password"
                value={headers()}
                onInput={setHeaders}
              />
            </Show>
            <LocalPathField
              label={t('desktop.settingsModels.runtimeOverride')}
              value={executable()}
              onChange={setExecutable}
              choices={['file']}
            />
          </details>
        </Show>
        <Show when={needsConfirm()}>
          <p class="muted">{t('desktop.settingsModels.enterCredentialsForTheNew')}</p>
        </Show>
      </LiveForm>
    </Modal>
  );
}

function ManualModelEditor(props: { connection: ModelConnection; onClose: () => void }) {
  const { t } = usePreferences();
  const [modelId, setModelId] = createSignal('');
  const [name, setName] = createSignal('');
  return (
    <Modal title={t('desktop.settingsModels.addModelId')} onClose={props.onClose}>
      <LiveForm
        disabled={!modelId().trim()}
        onSubmit={() =>
          invoke('models.saveManualModel', {
            connectionId: props.connection.id,
            modelId: modelId().trim(),
            name: name().trim() || undefined,
          })
        }
        onSuccess={props.onClose}
      >
        <Field label={t('desktop.base.modelId')} required value={modelId()} onInput={setModelId} />
        <Field label={t('desktop.base.name')} value={name()} onInput={setName} />
      </LiveForm>
    </Modal>
  );
}

interface LocalServerEntry {
  id: 'ollama' | 'lmstudio';
  name: string;
  baseUrl: string;
  protocol: 'openai-chat';
  reachable: boolean;
  models: Array<{ modelId: string; name: string }>;
  alreadyConnected: boolean;
  connectionId?: string;
}

function LocalServersModal(props: { onClose: () => void; onConnected: () => void }) {
  const { t } = usePreferences();
  const discovery = createHostQuery<{ servers: LocalServerEntry[] }>('models.discoverLocalServers', undefined, false);
  const runtime = createRuntimePreparation('pi');
  const [busyId, setBusyId] = createSignal<string>();
  const [error, setError] = createSignal<unknown>();

  async function connectServer(server: LocalServerEntry) {
    setBusyId(server.id);
    setError(undefined);
    try {
      await runtime.prepare();
      const initialModels = server.models.slice(0, 20);
      const saved = await invoke<ModelConnection>('models.saveConnection', {
        kind: 'pi',
        presetId: server.id,
        name: server.name,
        baseUrl: server.baseUrl,
        protocol: server.protocol,
        ...(initialModels.length > 0 ? { configuredModels: true, models: initialModels } : {}),
      });
      if (saved?.id && initialModels.length === 0) {
        void invoke('models.refreshCatalog', { connectionId: saved.id }).catch(() => {});
      }
      props.onConnected();
      discovery.refresh();
    } catch (err) {
      setError(err);
    } finally {
      setBusyId(undefined);
    }
  }

  return (
    <Modal title={t('desktop.settingsModels.localModelServers')} onClose={props.onClose}>
      <div class="live-stack">
        <Loading active={discovery.loading()} />
        <Show when={runtime.pending()}>
          <RuntimeProgress status={runtime.status()} onCancel={runtime.cancel} />
        </Show>
        <ErrorNotice error={discovery.error() ?? error()} onRetry={discovery.refresh} />
        <div class="local-server-list">
          <For each={discovery.data()?.servers ?? []}>
            {(server) => (
              <div class="local-server-row">
                <div class="local-server-copy">
                  <div class="local-server-title">
                    <i class={`status-dot ${server.reachable ? 'active' : 'paused'}`} aria-hidden="true" />
                    <strong>{server.name}</strong>
                    <span class="local-server-status">
                      {server.reachable
                        ? t('desktop.settingsModels.models', { count: server.models.length })
                        : t('desktop.settingsModels.notRunning')}
                    </span>
                  </div>
                  <small class="muted local-server-url">{server.baseUrl}</small>
                  <Show when={server.models.length > 0}>
                    <div class="local-server-models">
                      <For each={server.models.slice(0, 5)}>
                        {(item) => <span class="local-server-chip">{item.modelId}</span>}
                      </For>
                      <Show when={server.models.length > 5}>
                        <span class="local-server-chip">+{server.models.length - 5}</span>
                      </Show>
                    </div>
                  </Show>
                </div>
                <div class="local-server-action">
                  <Show
                    when={!server.alreadyConnected}
                    fallback={<span class="live-status">{t('desktop.settingsCapabilities.connected')}</span>}
                  >
                    <Action
                      primary={server.reachable}
                      disabled={!server.reachable || busyId() === server.id}
                      onClick={() => void connectServer(server)}
                    >
                      {busyId() === server.id
                        ? t('desktop.settingsModels.connecting')
                        : t('desktop.settingsModels.connect')}
                    </Action>
                  </Show>
                </div>
              </div>
            )}
          </For>
        </div>
        <div class="live-actions">
          <Action icon="refresh" onClick={discovery.refresh}>
            {t('desktop.settingsModels.rescan')}
          </Action>
        </div>
      </div>
    </Modal>
  );
}
