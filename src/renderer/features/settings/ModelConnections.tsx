import { CHATGPT_SIWC_PRESET_ID } from '../../../shared/chatgpt-siwc';
import type { ModelSelection } from '../../../shared/host';
import type { RuntimesInventoryResponse, ToolRuntimeSnapshot } from '../../../shared/model-runtimes';
import {
  adaptMagpieUrlForProtocol,
  MODEL_PROTOCOL_LABELS,
  modelProtocols,
  type ModelProtocol,
} from '../../../shared/provider-presets';
import { isWizardRuntimeKind, WIZARD_RUNTIME_KINDS, type WizardRuntimeKind } from '../../../shared/runtime-descriptors';
import { createEffect, createSignal, For, lazy, Loading as SolidLoading, Show } from 'solid-js';
import { createHostAction, createHostQuery, HostFailure, invoke, refreshHostViews } from '../../app/host';
import { href } from '../../app/navigation';
import { RemoteLockBox, useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { LocalPathField } from '../../ui/LocalPathField';
import { Action, Empty, Field, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { CheckField, ErrorNotice, LiveForm, Loading, SelectField } from '../../ui/live';
import { refreshCatalogBounded } from './catalog-refresh';
import { ModelPicker, modelLabel } from './ModelPicker';
import { ModelSettingsHeader } from './ModelSectionTabs';
import { RuntimeProgress, createRuntimePreparation } from './RuntimePreparation';
import { SemanticSearchSettingsSection } from './SemanticSearchSettingsSection';
import type { ModelConnection, ModelDirectory } from './model-types';
import { clearActiveSettingsTarget, useActiveSettingsTarget } from './search/anchor';

const ProviderDetail = lazy(() => import('./ProviderDetail'), { export: 'ProviderDetail' });
const ProviderImport = lazy(() => import('./ProviderImport'), { export: 'ProviderImport' });
const ProviderWizard = lazy(() => import('./ProviderWizard'), { export: 'ProviderWizard' });

/**
 * Master-detail view for managing model provider connections, accounts, and catalogues.
 * Supports pointer drag-and-drop reordering for active connections alongside keyboard
 * Move Up / Move Down actions in the detail menu.
 */
export function ModelConnections(_props: { page?: string }) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const catalog = createHostQuery<ModelDirectory>('models.list', undefined, true);
  const runtimes = createHostQuery<RuntimesInventoryResponse>(
    'models.runtimesInventory',
    () => (remote.isRemote() ? undefined : { checkUpdates: false, ids: [...WIZARD_RUNTIME_KINDS] }),
    true,
  );
  const defaultAction = createHostAction();
  const [pickingDefault, setPickingDefault] = createSignal(false);
  const [editor, setEditor] = createSignal<ModelConnection>();
  const [editorFocusCredential, setEditorFocusCredential] = createSignal(false);
  const [adding, setAdding] = createSignal(false);
  const [addingKind, setAddingKind] = createSignal<WizardRuntimeKind | undefined>();
  const [manual, setManual] = createSignal<ModelConnection>();
  const [query, setQuery] = createSignal('');
  const [active, setActive] = createSignal<string>();
  const [importMode, setImportMode] = createSignal<'local' | 'file' | null>(null);
  const [localServersOpen, setLocalServersOpen] = createSignal(false);
  const [showPaused, setShowPaused] = createSignal(true);
  const [draggingId, setDraggingId] = createSignal<string>();
  const [dropTargetId, setDropTargetId] = createSignal<string>();
  const activeSettingsTarget = useActiveSettingsTarget();
  let lastHandledTargetNonce = 0;

  createEffect(
    () => ({ req: activeSettingsTarget(), conns: catalog.data()?.connections }),
    ({ req, conns }) => {
      if (!req || req.target.placeId !== 'models' || req.nonce === lastHandledTargetNonce) return;
      if (req.target.action === 'add' && !remote.isRemote()) {
        lastHandledTargetNonce = req.nonce;
        setAddingKind(undefined);
        setAdding(true);
        clearActiveSettingsTarget();
        return;
      }
      if (req.target.focusEntityId && conns) {
        lastHandledTargetNonce = req.nonce;
        const match = conns.find((item) => item.id === req.target.focusEntityId && !item.removed);
        if (match) {
          setActive(match.id);
          if (req.target.action === 'focus_credential' && !remote.isRemote()) {
            setEditorFocusCredential(true);
            setEditor(match);
          }
        }
        clearActiveSettingsTarget();
      }
    },
  );

  const visible = () =>
    (catalog.data()?.connections ?? []).filter(
      (row) =>
        !row.removed &&
        (row.name + ' ' + (row.presetId ?? row.kind)).toLocaleLowerCase().includes(query().trim().toLocaleLowerCase()),
    );

  const activeRows = () => visible().filter((row) => row.enabled && !row.disconnected);
  const inactiveRows = () => visible().filter((row) => !row.enabled || row.disconnected);
  const selected = () => visible().find((row) => row.id === active()) ?? activeRows()[0] ?? inactiveRows()[0];
  const defaultModelName = () => modelLabel(catalog.data(), catalog.data()?.selection);
  const detectedSuggestions = (): ToolRuntimeSnapshot[] => {
    const tools = runtimes.data()?.tools ?? [];
    const connectedKinds = new Set(
      (catalog.data()?.connections ?? [])
        .filter((row) => !row.removed && !row.disconnected && row.enabled)
        .map((row) => row.kind),
    );
    return tools.filter(
      (tool) => isWizardRuntimeKind(tool.id) && tool.source !== 'missing' && !connectedKinds.has(tool.id),
    );
  };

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
    <div data-setting-target="models.providers">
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
            <Action
              primary
              icon="plus"
              onClick={() => {
                setAddingKind(undefined);
                setAdding(true);
              }}
            >
              {t('desktop.base.addConnection')}
            </Action>
          </RemoteLockBox>
        }
      />
      <Loading active={catalog.loading()} />
      <ErrorNotice error={catalog.error()} onRetry={catalog.refresh} />
      <Show when={catalog.data()}>
        <div class="default-model-bar" data-setting-target="models.defaultModel">
          <div class="default-model-bar-label">
            <span>{t('desktop.base.defaultModel')}</span>
            <a class="text-link" href={href('settings/models/routes')}>
              {t('desktop.settingsModels.manageAllDefaults')}
            </a>
          </div>
          <RemoteLockBox inline>
            <button
              type="button"
              class={['model-value-button', { 'is-placeholder': !defaultModelName() }]}
              onClick={() => setPickingDefault(true)}
            >
              <span>{defaultModelName() || t('desktop.base.noModel')}</span>
              <Icon name="down" />
            </button>
          </RemoteLockBox>
        </div>
      </Show>
      <Show
        when={catalog.data()?.connections.some((row) => !row.removed)}
        fallback={
          <Show when={!catalog.loading()}>
            <Empty icon="link" compact label={t('desktop.base.noConnections')} />
            <Show when={detectedSuggestions().length > 0}>
              <div class="detected-cli-section detected-cli-standalone">
                <div class="detected-cli-head">{t('desktop.settingsModels.detectedLocalClis')}</div>
                <For each={detectedSuggestions()}>
                  {(tool) => (
                    <div class="detected-cli-row">
                      <div class="detected-cli-info">
                        <strong>{tool.displayName}</strong>
                        <Show when={tool.installedVersion}>
                          <span class="runtime-version-mono">v{tool.installedVersion}</span>
                        </Show>
                      </div>
                      <Action
                        onClick={() => {
                          if (isWizardRuntimeKind(tool.id)) setAddingKind(tool.id);
                          setAdding(true);
                        }}
                      >
                        {t('desktop.settingsModels.quickConnect')}
                      </Action>
                    </div>
                  )}
                </For>
              </div>
            </Show>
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
            <Show when={!remote.isRemote() && detectedSuggestions().length > 0}>
              <div class="detected-cli-section">
                <div class="detected-cli-head">{t('desktop.settingsModels.detectedLocalClis')}</div>
                <For each={detectedSuggestions()}>
                  {(tool) => (
                    <button
                      type="button"
                      class="detected-cli-nav-row"
                      onClick={() => {
                        if (isWizardRuntimeKind(tool.id)) setAddingKind(tool.id);
                        setAdding(true);
                      }}
                    >
                      <span class="detected-cli-info">
                        <span>{tool.displayName}</span>
                        <Show when={tool.installedVersion}>
                          <small class="runtime-version-mono">v{tool.installedVersion}</small>
                        </Show>
                      </span>
                      <span class="detected-cli-action">{t('desktop.settingsModels.quickConnect')}</span>
                    </button>
                  )}
                </For>
              </div>
            </Show>
          </aside>
          <Show when={selected()?.id} keyed>
            {(id) => {
              const connection = () => catalog.data()?.connections.find((row) => row.id === id && !row.removed);
              return (
                <Show when={connection()}>
                  {(conn) => (
                    <SolidLoading fallback={<Loading active />}>
                      <ProviderDetail
                        connection={conn()}
                        catalog={catalog.data()!}
                        onEdit={() => {
                          setEditorFocusCredential(false);
                          setEditor(conn());
                        }}
                        onAddModel={() => setManual(conn())}
                      />
                    </SolidLoading>
                  )}
                </Show>
              );
            }}
          </Show>
        </div>
      </Show>
      <Show when={importMode()}>
        {(mode) => (
          <SolidLoading>
            <ProviderImport
              initialMode={mode()}
              onImported={() => {
                refreshHostViews();
                void catalog.refresh();
              }}
              onClose={() => setImportMode(null)}
            />
          </SolidLoading>
        )}
      </Show>
      <Show when={localServersOpen()}>
        <LocalServersModal onClose={() => setLocalServersOpen(false)} onConnected={() => catalog.refresh()} />
      </Show>
      <Show when={catalog.data()}>
        <SemanticSearchSettingsSection connections={catalog.data()?.connections ?? []} />
      </Show>
      <Show when={adding()}>
        <SolidLoading>
          <ProviderWizard
            initialKind={addingKind()}
            onConnected={(connectionId) => {
              setActive(connectionId);
              void catalog.refresh();
            }}
            onClose={() => {
              setAdding(false);
              setAddingKind(undefined);
            }}
          />
        </SolidLoading>
      </Show>
      <Show when={editor()} keyed>
        {(item) => (
          <ConnectionEditor
            connection={item}
            hasModels={modelCount(item.id) > 0}
            focusCredential={editorFocusCredential()}
            onClose={() => {
              setEditor(undefined);
              setEditorFocusCredential(false);
            }}
          />
        )}
      </Show>
      <Show when={manual()} keyed>
        {(item) => <ManualModelEditor connection={item} onClose={() => setManual(undefined)} />}
      </Show>
      <Show when={pickingDefault() && catalog.data()}>
        <Modal title={t('desktop.base.defaultModel')} class="modal-wide" onClose={() => setPickingDefault(false)}>
          <div class="live-stack">
            <ModelPicker
              label={t('desktop.base.defaultModel')}
              emptyLabel={t('desktop.base.noModel')}
              selection={catalog.data()?.selection}
              autoOpen
              onChange={(selection?: ModelSelection) => {
                void defaultAction.execute(
                  () => invoke('models.setDefault', { scope: 'flow', selection: selection ?? null }),
                  () => {
                    refreshHostViews();
                    setPickingDefault(false);
                  },
                );
              }}
            />
            <ErrorNotice error={defaultAction.error()} />
          </div>
        </Modal>
      </Show>
    </div>
  );
}

function ConnectionEditor(props: {
  connection: ModelConnection;
  hasModels: boolean;
  focusCredential?: boolean;
  onClose: () => void;
}) {
  const { t } = usePreferences();
  const kind = () => props.connection.kind;
  let credentialFieldContainer: HTMLDivElement | undefined;

  createEffect(
    () => props.focusCredential,
    (shouldFocus) => {
      if (!shouldFocus) return;
      // Wait for Modal's onSettled -> dialog.showModal() to complete before moving focus
      // onto the password input so native dialog open focus never overrides it.
      const rafId = requestAnimationFrame(() => {
        const input = credentialFieldContainer?.querySelector<HTMLInputElement>('input');
        input?.focus();
      });
      return () => cancelAnimationFrame(rafId);
    },
  );
  const [name, setName] = createSignal(props.connection?.name ?? '');
  const [baseUrl, setBaseUrl] = createSignal(props.connection?.baseUrl ?? '');
  const [executable, setExecutable] = createSignal(props.connection?.executable ?? '');
  const [key, setKey] = createSignal('');
  const [headers, setHeaders] = createSignal('');
  const [protocol, setProtocol] = createSignal<ModelProtocol>(props.connection.protocol ?? 'openai-chat');
  const [executionHarness, setExecutionHarness] = createSignal<'pi' | 'claude' | 'codex'>(
    props.connection.executionHarness ?? 'pi',
  );
  const [clear, setClear] = createSignal(false);
  const [savedVersion, setSavedVersion] = createSignal(props.connection.version);
  const [envRows, setEnvRows] = createSignal<Array<{ id: number; key: string; value: string; persisted: boolean }>>(
    (props.connection.customEnvKeys ?? []).map((envKey, index) => ({
      id: index + 1,
      key: envKey,
      value: '',
      persisted: true,
    })),
  );
  const [removedEnvKeys, setRemovedEnvKeys] = createSignal<string[]>([]);
  const [envTouched, setEnvTouched] = createSignal(false);
  let nextEnvRowId = (props.connection.customEnvKeys?.length ?? 0) + 1;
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
          const envPatch: Array<{ key: string; value?: string; remove?: boolean }> = [];
          if (envTouched()) {
            const activeKeys = new Set<string>();
            for (const row of envRows()) {
              const trimmedKey = row.key.trim();
              if (!trimmedKey && !row.value) continue;
              if (!trimmedKey || (!row.persisted && row.value.length === 0) || activeKeys.has(trimmedKey)) {
                throw new HostFailure('INVALID_MODEL_ENV_VAR');
              }
              activeKeys.add(trimmedKey);
              if (row.value.length > 0) {
                envPatch.push({ key: trimmedKey, value: row.value });
              } else if (row.persisted) {
                envPatch.push({ key: trimmedKey });
              }
            }
            for (const removedKey of removedEnvKeys()) {
              if (!activeKeys.has(removedKey)) {
                envPatch.push({ key: removedKey, remove: true });
              }
            }
          }
          const saved = await invoke<ModelConnection>('models.saveConnection', {
            id: props.connection?.id,
            expectedVersion: savedVersion(),
            kind: kind(),
            name: name().trim(),
            baseUrl: withEndpoint() ? baseUrl().trim() || undefined : undefined,
            protocol: kind() === 'pi' ? protocol() : undefined,
            ...(kind() === 'pi' ? { executionHarness: executionHarness() } : {}),
            executable: executable().trim(),
            ...(kind() !== 'codex' && key() && !clear() ? { apiKey: key() } : {}),
            ...(headersValue ? { headers: headersValue } : {}),
            ...(envTouched() ? { envVars: envPatch } : {}),
            clearCredentials: clear(),
          });
          setSavedVersion(saved.version);
          if (kind() === 'opencode' && (key() || clear())) {
            await invoke('models.refreshCatalog', { connectionId: saved.id });
          } else if (
            saved.enabled &&
            (productChangesDestination() ||
              Boolean(key()) ||
              Boolean(headersValue) ||
              clear() ||
              envTouched() ||
              !props.hasModels)
          ) {
            await refreshCatalogBounded(saved.id);
          }
          refreshHostViews();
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
            items={modelProtocols.map((value) => ({ value, label: MODEL_PROTOCOL_LABELS[value] }))}
            onChange={(value) => {
              const nextProto = value as ModelProtocol;
              setProtocol(nextProto);
              if (props.connection.presetId === 'magpie') {
                setBaseUrl((current) => adaptMagpieUrlForProtocol(current, nextProto));
              }
              if (nextProto === 'bedrock-converse-stream' || nextProto === 'google-vertex') {
                setExecutionHarness('pi');
              } else if (nextProto === 'google-generative-ai' && executionHarness() === 'codex') {
                setExecutionHarness('pi');
              }
            }}
          />
          <Show when={protocol() !== 'bedrock-converse-stream' && protocol() !== 'google-vertex'}>
            <SelectField
              label={t('desktop.settingsModels.executionHarness')}
              value={executionHarness()}
              items={[
                { value: 'pi', label: t('desktop.settingsModels.executionHarnessPi') },
                { value: 'claude', label: t('desktop.settingsModels.executionHarnessClaude') },
                ...(protocol() !== 'google-generative-ai'
                  ? [{ value: 'codex', label: t('desktop.settingsModels.executionHarnessCodex') }]
                  : []),
              ]}
              onChange={(value) => setExecutionHarness(value as 'pi' | 'claude' | 'codex')}
            />
          </Show>
        </Show>
        <Show
          when={
            kind() !== 'codex' &&
            kind() !== 'acp-plugin' &&
            props.connection.authMode !== 'oauth' &&
            props.connection.presetId !== CHATGPT_SIWC_PRESET_ID &&
            !(kind() === 'antigravity' && props.connection.authMode !== 'api-key')
          }
        >
          <div ref={credentialFieldContainer}>
            <Field
              label={
                kind() === 'antigravity' ? 'Gemini API key' : kind() === 'opencode' ? 'OpenCode API key' : 'API key'
              }
              type="password"
              value={key()}
              onInput={setKey}
            />
          </div>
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
            <div class="env-var-editor">
              <div class="env-var-editor-head">
                <span>{t('desktop.settingsModels.customEnvVars')}</span>
                <button
                  type="button"
                  class="text-link"
                  onClick={() => {
                    setEnvTouched(true);
                    setEnvRows((prev) => [...prev, { id: nextEnvRowId++, key: '', value: '', persisted: false }]);
                  }}
                >
                  {t('desktop.settingsModels.addEnvVar')}
                </button>
              </div>
              <For each={envRows()}>
                {(row) => (
                  <div class="env-var-row">
                    <input
                      type="text"
                      class="env-var-key"
                      aria-label={t('desktop.settingsModels.envVarKey')}
                      placeholder="CUSTOM_ENV_KEY"
                      value={row.key}
                      disabled={row.persisted}
                      onInput={(event) => {
                        const nextVal = event.currentTarget.value.toUpperCase();
                        setEnvTouched(true);
                        setEnvRows((prev) =>
                          prev.map((item) => (item.id === row.id ? { ...item, key: nextVal } : item)),
                        );
                      }}
                    />
                    <input
                      type="password"
                      class="env-var-val"
                      aria-label={t('desktop.settingsModels.envVarValue')}
                      placeholder={
                        row.persisted
                          ? t('desktop.settingsModels.envVarSavedPlaceholder')
                          : t('desktop.settingsModels.envVarValue')
                      }
                      value={row.value}
                      onInput={(event) => {
                        const nextVal = event.currentTarget.value;
                        setEnvTouched(true);
                        setEnvRows((prev) =>
                          prev.map((item) => (item.id === row.id ? { ...item, value: nextVal } : item)),
                        );
                      }}
                    />
                    <button
                      type="button"
                      class="icon-button"
                      aria-label={t('desktop.settingsModels.removeEnvVar')}
                      onClick={() => {
                        setEnvTouched(true);
                        if (row.persisted && row.key.trim()) {
                          setRemovedEnvKeys((prev) => [...new Set([...prev, row.key.trim()])]);
                        }
                        setEnvRows((prev) => prev.filter((item) => item.id !== row.id));
                      }}
                    >
                      <Icon name="close" />
                    </button>
                  </div>
                )}
              </For>
            </div>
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
  id: 'magpie' | 'ollama' | 'lmstudio' | 'vllm' | 'llamacpp';
  name: string;
  baseUrl: string;
  protocol: 'openai-chat';
  reachable: boolean;
  models: Array<{
    modelId: string;
    name: string;
    thinking?: boolean;
    vision?: boolean;
    tools?: boolean;
    contextWindow?: number;
  }>;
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
      const initialModels = server.models.slice(0, server.id === 'magpie' ? 50 : 20);
      const saved = await invoke<ModelConnection>('models.saveConnection', {
        kind: 'pi',
        presetId: server.id,
        name: server.name,
        baseUrl: server.baseUrl,
        protocol: server.protocol,
        ...(initialModels.length > 0 ? { configuredModels: true, models: initialModels } : {}),
      });
      if (saved?.id && initialModels.length === 0) {
        await refreshCatalogBounded(saved.id);
      }
      refreshHostViews();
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
