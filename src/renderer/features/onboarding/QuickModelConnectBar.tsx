import { createSignal, For, Show } from 'solid-js';
import type { ColdStartModelCandidate } from '../../../shared/onboarding';
import { invoke, refreshHostViews } from '../../app/host';
import { go } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Action, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { ErrorNotice } from '../../ui/live';
import { refreshCatalogBounded } from '../settings/catalog-refresh';
import { ProviderImport } from '../settings/ProviderImport';
import { ProviderWizard } from '../settings/ProviderWizard';
import { ChatGptConnect } from './ChatGptConnect';

export async function connectLocalCandidate(candidate: ColdStartModelCandidate, preparePi?: () => Promise<void>) {
  if (candidate.kind === 'local_cli_reuse') {
    if (candidate.runtimeKind === 'codex') {
      return invoke<{ id: string }>('models.connectLocalCodex', { poolMode: 'pooled' });
    } else if (candidate.runtimeKind === 'claude') {
      return invoke<{ id: string }>('models.connectLocalClaude', { poolMode: 'pooled' });
    } else if (candidate.runtimeKind === 'antigravity') {
      return invoke<{ id: string }>('models.connectLocalAntigravity', { poolMode: 'pooled' });
    }
  } else if (candidate.kind === 'local_server' && candidate.detail) {
    const baseUrl = String(candidate.detail.baseUrl ?? '');
    const protocol = String(candidate.detail.protocol ?? 'openai-chat');
    const models = Array.isArray(candidate.detail.models)
      ? (candidate.detail.models as Array<{
          modelId: string;
          name: string;
          thinking?: boolean;
          vision?: boolean;
          tools?: boolean;
          efforts?: string[];
          images?: boolean;
          contextWindow?: number;
          maxOutput?: number;
          price?: unknown;
          supplierLabel?: string;
          opaqueRoute?: boolean;
        }>)
      : [];
    const maxInitialModels = candidate.serverId === 'magpie' ? 50 : 20;
    if (preparePi) await preparePi();
    else await invoke('models.prepareRuntime', { kind: 'pi', requestId: crypto.randomUUID() });
    const saved = await invoke<{ id: string }>('models.saveConnection', {
      name: candidate.label,
      kind: 'pi',
      presetId: candidate.serverId,
      baseUrl,
      protocol,
      configuredModels: models.length > 0,
      models: models.slice(0, maxInitialModels).map((m) => ({
        ...m,
        modelId: m.modelId,
        name: m.name || m.modelId,
      })),
    });
    if (saved?.id && models.length === 0) {
      await refreshCatalogBounded(saved.id);
    }
    return saved;
  }
  throw new Error('MODEL_SELECTION_REQUIRED');
}

export function QuickModelConnectBar(props: {
  candidates: readonly ColdStartModelCandidate[];
  localImportCount: number;
  localImportSources: readonly string[];
  section?: 'accounts' | 'other';
  onConnected: (id?: string) => void;
  onBack?: () => void;
  onStartFree?: () => void;
  onBeforeDetourToSettings?: () => void;
}) {
  const { t } = usePreferences();
  const [busyId, setBusyId] = createSignal<string | null>(null);
  const [error, setError] = createSignal<unknown>(null);
  const [wizardKind, setWizardKind] = createSignal<'codex' | 'claude' | 'antigravity' | 'opencode' | undefined>(
    undefined,
  );
  const [wizardPresetId, setWizardPresetId] = createSignal<string | undefined>(undefined);
  const [wizardOpen, setWizardOpen] = createSignal(false);
  const [wizardAutoStart, setWizardAutoStart] = createSignal(false);
  const [importOpen, setImportOpen] = createSignal(false);
  const [chatgptOpen, setChatgptOpen] = createSignal(false);
  const [confirmEnvKey, setConfirmEnvKey] = createSignal<{
    envVar: string;
    providerName: string;
    maskedTail: string;
  } | null>(null);
  const [importingEnv, setImportingEnv] = createSignal(false);

  const readyLocal = () =>
    props.candidates.filter(
      (c) =>
        c.tier === 'ready_local' &&
        props.section !== 'accounts' &&
        (!props.section || c.actionType !== 'one_click_connect'),
    );
  const directProviders = () =>
    props.candidates.filter(
      (c) =>
        c.tier === 'direct_signin' && (!props.section || (props.section === 'other') === (c.id === 'direct:deepseek')),
    );
  const envKeys = () => props.candidates.filter((c) => c.kind === 'env_api_key' && props.section !== 'accounts');

  async function handleCandidateClick(candidate: ColdStartModelCandidate) {
    if (busyId()) return;
    setError(null);

    if (candidate.actionType === 'start_chatgpt_siwc') {
      setChatgptOpen(true);
      return;
    }

    if (candidate.actionType === 'import_env_key' && candidate.detail) {
      setConfirmEnvKey({
        envVar: String(candidate.detail.envVar ?? ''),
        providerName: String(candidate.detail.providerName ?? candidate.label),
        maskedTail: String(candidate.detail.maskedTail ?? '…****'),
      });
      return;
    }

    if (candidate.actionType === 'open_wizard') {
      const kind =
        candidate.runtimeKind === 'codex' ||
        candidate.runtimeKind === 'claude' ||
        candidate.runtimeKind === 'antigravity' ||
        candidate.runtimeKind === 'opencode'
          ? candidate.runtimeKind
          : undefined;
      setWizardKind(kind);
      setWizardPresetId(
        candidate.presetId ?? (candidate.runtimeKind === 'deepseek-harness' ? 'deepseek-harness' : undefined),
      );
      setWizardAutoStart(false);
      setWizardOpen(true);
      return;
    }

    if (candidate.actionType === 'start_oauth') {
      setWizardKind(undefined);
      setWizardPresetId(candidate.presetId);
      setWizardAutoStart(props.section === 'accounts');
      setWizardOpen(true);
      return;
    }

    if (candidate.actionType === 'open_import_preview') {
      setImportOpen(true);
      return;
    }

    // One-click connect for signed-in local CLIs or running local model servers.
    setBusyId(candidate.id);
    try {
      const saved = await connectLocalCandidate(candidate);
      refreshHostViews();
      props.onConnected(saved.id);
    } catch (err) {
      setError(err);
    } finally {
      setBusyId(null);
    }
  }

  async function handleConfirmEnvImport() {
    const target = confirmEnvKey();
    if (!target || importingEnv()) return;
    setImportingEnv(true);
    setError(null);
    try {
      const imported = await invoke<{ connection?: { id: string } }>('models.importEnvApiKey', {
        envVar: target.envVar,
        confirm: true,
      });
      setConfirmEnvKey(null);
      refreshHostViews();
      props.onConnected(imported.connection?.id);
    } catch (err) {
      setError(err);
    } finally {
      setImportingEnv(false);
    }
  }

  function openAllSettingsModels() {
    props.onBeforeDetourToSettings?.();
    go('settings/models');
  }

  return (
    <div class="onboarding-connect-panel">
      <div class="onboarding-connect-head">
        <Show when={props.onBack}>
          <button type="button" class="onboarding-back-link" onClick={props.onBack}>
            <Icon name="back" size="sm" />
            <span>{t('desktop.onboarding.backToChoice')}</span>
          </button>
        </Show>
        <Show when={props.onStartFree}>
          <button type="button" class="onboarding-text-link" onClick={props.onStartFree}>
            <Icon name="sparkles" size="sm" />
            <span>{t('desktop.onboarding.switchToFree')}</span>
          </button>
        </Show>
      </div>

      <ErrorNotice error={error()} />

      <Show when={readyLocal().length > 0}>
        <div class="onboarding-connect-group">
          <div class="onboarding-section-label">{t('desktop.onboarding.localDetectedSection')}</div>
          <div class="onboarding-connect-list">
            <For each={readyLocal()}>
              {(item) => (
                <button
                  type="button"
                  class="onboarding-connect-row is-ready"
                  disabled={busyId() !== null}
                  onClick={() => void handleCandidateClick(item)}
                >
                  <span class="onboarding-status-dot is-ready" aria-hidden="true" />
                  <span class="onboarding-connect-row-copy">
                    <span class="onboarding-connect-row-title">{item.label}</span>
                    <Show when={item.subtitle}>
                      <span class="onboarding-connect-row-sub">{item.subtitle}</span>
                    </Show>
                  </span>
                  <Show when={item.badge}>
                    <span class="onboarding-badge">{item.badge}</span>
                  </Show>
                  <span class="onboarding-connect-cta">
                    {busyId() === item.id ? t('desktop.onboarding.connecting') : t('desktop.onboarding.connectBtn')}
                  </span>
                </button>
              )}
            </For>
          </div>
        </div>
      </Show>

      <Show when={directProviders().length}>
        <div class="onboarding-connect-group">
          <div class="onboarding-section-label">{t('desktop.onboarding.directSignInSection')}</div>
          <div class="onboarding-connect-list">
            <For each={directProviders()}>
              {(item) => (
                <button
                  type="button"
                  class="onboarding-connect-row"
                  disabled={busyId() !== null}
                  onClick={() => void handleCandidateClick(item)}
                >
                  <Icon name="plug" size="sm" />
                  <span class="onboarding-connect-row-copy">
                    <span class="onboarding-connect-row-title">{item.label}</span>
                    <Show when={item.subtitle}>
                      <span class="onboarding-connect-row-sub">{item.subtitle}</span>
                    </Show>
                  </span>
                  <Show when={item.badge}>
                    <span class="onboarding-badge">{item.badge}</span>
                  </Show>
                  <Icon name="next" size="sm" />
                </button>
              )}
            </For>
          </div>
        </div>
      </Show>
      <Show when={envKeys().length > 0}>
        <div class="onboarding-connect-group">
          <div class="onboarding-section-label">{t('desktop.onboarding.envKeysSection')}</div>
          <div class="onboarding-connect-list">
            <For each={envKeys()}>
              {(item) => (
                <button
                  type="button"
                  class="onboarding-connect-row"
                  disabled={busyId() !== null}
                  onClick={() => void handleCandidateClick(item)}
                >
                  <Icon name="key" size="sm" />
                  <span class="onboarding-connect-row-copy">
                    <span class="onboarding-connect-row-title">{item.label}</span>
                    <Show when={item.subtitle}>
                      <span class="onboarding-connect-row-sub">{item.subtitle}</span>
                    </Show>
                  </span>
                  <Show when={item.badge}>
                    <span class="onboarding-badge">{item.badge}</span>
                  </Show>
                  <Icon name="next" size="sm" />
                </button>
              )}
            </For>
          </div>
        </div>
      </Show>

      <Show
        when={props.section !== 'accounts'}
        fallback={
          <div class="onboarding-connect-footer">
            <Action
              onClick={() => {
                setWizardKind(undefined);
                setWizardPresetId(undefined);
                setWizardAutoStart(false);
                setWizardOpen(true);
              }}
            >
              {t('desktop.onboarding.firstMoreSubscriptions')}
            </Action>
          </div>
        }
      >
        <div class="onboarding-connect-footer">
          <Show when={props.localImportCount > 0}>
            <button type="button" class="onboarding-text-link" onClick={() => setImportOpen(true)}>
              <Icon name="download" size="sm" />
              <span>
                {t('desktop.onboarding.previewImportLink', { count: props.localImportCount })}
                {props.localImportSources.length > 0 ? ` (${props.localImportSources.join(' · ')})` : ''}
              </span>
            </button>
          </Show>
          <Action onClick={openAllSettingsModels}>{t('desktop.onboarding.moreProviders')}</Action>
        </div>
      </Show>
      <Show when={chatgptOpen()}>
        <Modal title={t('desktop.onboarding.chatgptTitle')} onClose={() => setChatgptOpen(false)}>
          <ChatGptConnect
            autoStart={Boolean(props.section)}
            onClose={() => setChatgptOpen(false)}
            onConnected={(id) => {
              setChatgptOpen(false);
              refreshHostViews();
              props.onConnected(id);
            }}
          />
        </Modal>
      </Show>

      <Show when={confirmEnvKey()}>
        {(target) => (
          <Modal
            title={t('desktop.onboarding.envImportConfirmTitle', { envVar: target().envVar })}
            onClose={() => setConfirmEnvKey(null)}
          >
            <div class="onboarding-free-confirm">
              <p class="onboarding-free-confirm-body">
                {t('desktop.onboarding.envImportConfirmBody', {
                  envVar: target().envVar,
                  tail: target().maskedTail,
                  provider: target().providerName,
                })}
              </p>
              <div class="onboarding-free-confirm-actions">
                <Action onClick={() => setConfirmEnvKey(null)} disabled={importingEnv()}>
                  {t('common.action.cancel')}
                </Action>
                <Action primary onClick={() => void handleConfirmEnvImport()} disabled={importingEnv()}>
                  {importingEnv() ? t('desktop.onboarding.envImporting') : t('desktop.onboarding.envImportConfirmBtn')}
                </Action>
              </div>
            </div>
          </Modal>
        )}
      </Show>

      <Show when={wizardOpen()}>
        <ProviderWizard
          initialKind={wizardKind()}
          initialPresetId={wizardPresetId()}
          autoStartOAuth={wizardAutoStart()}
          onClose={() => {
            setWizardOpen(false);
            setWizardAutoStart(false);
          }}
          onConnected={(id) => {
            setWizardOpen(false);
            setWizardAutoStart(false);
            refreshHostViews();
            props.onConnected(id);
          }}
        />
      </Show>

      <Show when={importOpen()}>
        <ProviderImport
          initialMode="local"
          onImported={() => {
            refreshHostViews();
            props.onConnected();
          }}
          onClose={() => {
            setImportOpen(false);
          }}
        />
      </Show>
    </div>
  );
}
