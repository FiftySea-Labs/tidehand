import { createSignal, For, Show } from 'solid-js';
import type { ColdStartModelCandidate } from '../../../shared/onboarding';
import { invoke, refreshHostViews } from '../../app/host';
import { go } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Action, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { ErrorNotice } from '../../ui/live';
import { ProviderImport } from '../settings/ProviderImport';
import { ProviderWizard } from '../settings/ProviderWizard';
import { ChatGptConnect } from './ChatGptConnect';

export function QuickModelConnectBar(props: {
  candidates: readonly ColdStartModelCandidate[];
  localImportCount: number;
  localImportSources: readonly string[];
  onConnected: () => void;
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
  const [importOpen, setImportOpen] = createSignal(false);
  const [chatgptOpen, setChatgptOpen] = createSignal(false);
  const [confirmEnvKey, setConfirmEnvKey] = createSignal<{
    envVar: string;
    providerName: string;
    maskedTail: string;
  } | null>(null);
  const [importingEnv, setImportingEnv] = createSignal(false);

  const readyLocal = () => props.candidates.filter((c) => c.tier === 'ready_local');
  const directProviders = () => props.candidates.filter((c) => c.tier === 'direct_signin');
  const envKeys = () => props.candidates.filter((c) => c.kind === 'env_api_key');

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
      setWizardOpen(true);
      return;
    }

    if (candidate.actionType === 'start_oauth') {
      setWizardKind(undefined);
      setWizardPresetId(candidate.presetId);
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
      if (candidate.kind === 'local_cli_reuse') {
        if (candidate.runtimeKind === 'codex') {
          await invoke('models.connectLocalCodex', { poolMode: 'pooled' });
        } else if (candidate.runtimeKind === 'claude') {
          await invoke('models.connectLocalClaude', { poolMode: 'pooled' });
        } else if (candidate.runtimeKind === 'antigravity') {
          await invoke('models.connectLocalAntigravity', { poolMode: 'pooled' });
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
        await invoke('models.prepareRuntime', { kind: 'pi', requestId: crypto.randomUUID() }).catch(() => undefined);
        const saved = await invoke<{ id?: string }>('models.saveConnection', {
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
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            const request = invoke('models.refreshCatalog', { connectionId: saved.id }).catch(() => {
              // Best-effort catalog sync when local server probe returned 0 models.
            });
            await Promise.race([
              request,
              new Promise<void>((resolve) => {
                timer = setTimeout(resolve, 6_000);
              }),
            ]);
          } finally {
            if (timer !== undefined) clearTimeout(timer);
          }
        }
      }
      refreshHostViews();
      props.onConnected();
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
      await invoke('models.importEnvApiKey', { envVar: target.envVar, confirm: true });
      setConfirmEnvKey(null);
      refreshHostViews();
      props.onConnected();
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

      <Show when={chatgptOpen()}>
        <Modal title={t('desktop.onboarding.chatgptTitle')} onClose={() => setChatgptOpen(false)}>
          <ChatGptConnect
            onClose={() => setChatgptOpen(false)}
            onConnected={() => {
              setChatgptOpen(false);
              refreshHostViews();
              props.onConnected();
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
          onClose={() => setWizardOpen(false)}
          onConnected={() => {
            setWizardOpen(false);
            refreshHostViews();
            props.onConnected();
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
