import { createSignal, For, onCleanup, Show } from 'solid-js';
import type { SystemPermissionId, SystemPermissionStatus } from '../../../shared/system-permissions';
import { HostFailure, invoke } from '../../app/host';
import { useI18n, usePreferences } from '../../i18n/preferences';
import { Action, Field, Modal } from '../../ui/components';
import { ErrorNotice } from '../../ui/live';
import type { AppCatalogViewEntry, McpServer } from './capability-types';

const OAUTH_POLL_INTERVAL_MS = 1200;
const OAUTH_FLOW_TIMEOUT_MS = 10 * 60_000;

/**
 * Guided single-click connection modal for curated apps in the static catalog.
 * Handles OAuth browser flows, API key / PAT entry, and macOS Apple Apps setup.
 */
export function AppCatalogConnectModal(props: {
  entry: AppCatalogViewEntry;
  runtimes: Record<'npx' | 'uvx' | 'node', string | null>;
  onConnected: () => void;
  onClose: () => void;
}) {
  const { t } = usePreferences();
  const { t: ti } = useI18n();
  const displayName = () => ti(props.entry.nameKey);
  const existingCount = () => props.entry.installedServers.length;
  const [accountLabel, setAccountLabel] = createSignal(
    existingCount() > 0 ? t('desktop.settingsCapabilities.account', { p0: existingCount() + 1 }) : '',
  );
  const [credential, setCredential] = createSignal('');
  const [clientId, setClientId] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [waitingOAuth, setWaitingOAuth] = createSignal(false);
  const [authorizeUrl, setAuthorizeUrl] = createSignal('');
  const [copiedLink, setCopiedLink] = createSignal(false);
  const [activeServerId, setActiveServerId] = createSignal('');
  const [signedInServerId, setSignedInServerId] = createSignal('');
  const [permBusyId, setPermBusyId] = createSignal<SystemPermissionId | null>(null);
  const [permStatusById, setPermStatusById] = createSignal<Partial<Record<SystemPermissionId, SystemPermissionStatus>>>(
    {},
  );
  const [error, setError] = createSignal<unknown>();
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  let checkingStatus = false;
  let draftServerId = '';
  let focusHandler: (() => void) | undefined;

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = undefined;
    }
    if (timeoutTimer) {
      clearTimeout(timeoutTimer);
      timeoutTimer = undefined;
    }
    if (focusHandler) {
      window.removeEventListener('focus', focusHandler);
      focusHandler = undefined;
    }
  }

  async function deleteDraftIfUnfinished(serverId: string) {
    if (!serverId) return;
    try {
      const list = await invoke<McpServer[]>('tools.list');
      const found = list.find((item) => item.id === serverId);
      if (found && found.oauthStatus !== 'signed_in') {
        await invoke('tools.delete', { id: found.id, expectedVersion: found.version });
      }
    } catch {
      // Best-effort orphan cleanup.
    }
  }

  onCleanup(() => {
    stopPolling();
    if (draftServerId) {
      const idToClean = draftServerId;
      draftServerId = '';
      void invoke('tools.oauthCancel', { serverId: idToClean })
        .catch(() => {})
        .finally(() => {
          void deleteDraftIfUnfinished(idToClean);
        });
    }
  });

  async function openExternalUrl(targetUrl: string) {
    try {
      await invoke('links.open', { url: targetUrl });
    } catch (err) {
      setError(err);
    }
  }

  function copyAuthorizeLink() {
    const url = authorizeUrl();
    if (!url) return;
    void navigator.clipboard?.writeText(url).catch(() => {});
    setCopiedLink(true);
    setTimeout(() => setCopiedLink(false), 1500);
  }

  async function verifySignedInConnection(serverId: string) {
    setBusy(true);
    setError(undefined);
    try {
      const latest = (await invoke<McpServer[]>('tools.list')).find((item) => item.id === serverId);
      if (latest) {
        await invoke('tools.testConnection', { serverId: latest.id, expectedVersion: latest.version });
      }
      props.onConnected();
      props.onClose();
    } catch (err) {
      setSignedInServerId(serverId);
      setError(err);
      props.onConnected();
    } finally {
      setBusy(false);
    }
  }

  async function checkOAuthStatus(serverId: string) {
    if (checkingStatus) return;
    checkingStatus = true;
    try {
      const status = await invoke<{ oauthStatus: string; oauthLastError?: string }>('tools.oauthStatus', {
        serverId,
      });
      if (status.oauthStatus === 'signed_in') {
        stopPolling();
        draftServerId = '';
        setWaitingOAuth(false);
        await verifySignedInConnection(serverId);
      } else if (status.oauthStatus === 'error') {
        stopPolling();
        setWaitingOAuth(false);
        const failedDraft = draftServerId;
        draftServerId = '';
        await deleteDraftIfUnfinished(failedDraft);
        setActiveServerId('');
        setError(new HostFailure(status.oauthLastError ?? 'MCP_OAUTH_TOKEN_FAILED'));
      }
    } catch {
      // Keep polling until flow settles or user cancels.
    } finally {
      checkingStatus = false;
    }
  }

  async function handleConnect() {
    setError(undefined);
    setSignedInServerId('');
    setBusy(true);
    let newlyCreatedId = '';
    try {
      const label = accountLabel().trim();
      const serverName = label ? `${displayName()} · ${label}` : displayName();
      let saved: McpServer;

      if (props.entry.transport === 'stdio') {
        saved = await invoke<McpServer>('tools.save', {
          transport: 'stdio',
          catalogId: props.entry.id,
          name: serverName,
          command: props.entry.command,
          args: [...(props.entry.args ?? [])],
        });
        newlyCreatedId = saved.id;
        await invoke('tools.testConnection', { serverId: saved.id, expectedVersion: saved.version });
        props.onConnected();
        props.onClose();
        return;
      }

      const secretHeaders: Record<string, string> = {};
      if (props.entry.authKind === 'headers' && props.entry.credentialField) {
        const raw = credential().trim();
        if (!raw) throw new HostFailure('INVALID_INPUT');
        const prefix = props.entry.credentialField.prefix ?? '';
        secretHeaders[props.entry.credentialField.key] = prefix && !raw.startsWith(prefix) ? `${prefix}${raw}` : raw;
      }

      saved = await invoke<McpServer>('tools.save', {
        transport: 'http',
        catalogId: props.entry.id,
        accountLabel: label || undefined,
        name: serverName,
        url: props.entry.url,
        authKind: props.entry.authKind,
        oauthClientId: props.entry.authKind === 'oauth' ? clientId().trim() || undefined : undefined,
        ...(Object.keys(secretHeaders).length ? { secretHeaders } : {}),
      });
      newlyCreatedId = saved.id;

      if (props.entry.authKind === 'oauth') {
        draftServerId = saved.id;
        const flow = await invoke<{ authorizeUrl: string }>('tools.oauthStart', {
          serverId: saved.id,
          expectedVersion: saved.version,
          clientId: clientId().trim() || undefined,
        });
        setActiveServerId(saved.id);
        setAuthorizeUrl(flow.authorizeUrl);
        setWaitingOAuth(true);
        setBusy(false);
        await openExternalUrl(flow.authorizeUrl);

        stopPolling();
        focusHandler = () => {
          void checkOAuthStatus(saved.id);
        };
        window.addEventListener('focus', focusHandler);
        pollTimer = setInterval(() => {
          void checkOAuthStatus(saved.id);
        }, OAUTH_POLL_INTERVAL_MS);
        timeoutTimer = setTimeout(() => {
          void cancelOAuth('MCP_OAUTH_TIMEOUT');
        }, OAUTH_FLOW_TIMEOUT_MS);
        return;
      }

      const ready = await invoke('tools.testConnection', { serverId: saved.id, expectedVersion: saved.version });
      void ready;
      draftServerId = '';
      props.onConnected();
      props.onClose();
    } catch (err) {
      if (newlyCreatedId) {
        draftServerId = '';
        await deleteDraftIfUnfinished(newlyCreatedId);
      }
      setError(err);
      setBusy(false);
    }
  }

  async function cancelOAuth(timeoutCode?: string) {
    stopPolling();
    const idToCancel = activeServerId() || draftServerId;
    draftServerId = '';
    setWaitingOAuth(false);
    setActiveServerId('');
    if (idToCancel) {
      await invoke('tools.oauthCancel', { serverId: idToCancel }).catch(() => {});
      await deleteDraftIfUnfinished(idToCancel);
    }
    if (timeoutCode) {
      setError(new HostFailure(timeoutCode));
    }
  }

  async function handleQuickPermission(id: SystemPermissionId) {
    if (permBusyId()) return;
    setPermBusyId(id);
    setError(undefined);
    try {
      const res = await invoke<{ status?: SystemPermissionStatus }>('systemPermissions.request', { id });
      if (res?.status) {
        setPermStatusById((prev) => ({ ...prev, [id]: res.status }));
      }
    } catch (err) {
      setError(err);
    } finally {
      setPermBusyId(null);
    }
  }

  function quickPermLabel(id: SystemPermissionId, label: string): string {
    const status = permStatusById()[id];
    if (status === 'granted') return `${label} · ${t('desktop.settingsGeneral.sysPerm.status.granted')}`;
    if (status === 'denied') return `${label} · ${t('desktop.settingsGeneral.sysPerm.status.denied')}`;
    return label;
  }

  const appleQuickPermItems = () =>
    [
      { id: 'calendar' as const, label: t('desktop.settingsGeneral.sysPerm.item.calendar') },
      { id: 'reminders' as const, label: t('desktop.settingsGeneral.sysPerm.item.reminders') },
      { id: 'contacts' as const, label: t('desktop.settingsGeneral.sysPerm.item.contacts') },
      { id: 'automationNotes' as const, label: t('desktop.settingsGeneral.sysPerm.item.automationNotes') },
      { id: 'automationMail' as const, label: t('desktop.settingsGeneral.sysPerm.item.automationMail') },
    ] as const;

  return (
    <Modal
      title={t('desktop.settingsCapabilities.connect', { p0: displayName() })}
      onClose={() => {
        void cancelOAuth();
        props.onClose();
      }}
    >
      <div class="app-connect-body">
        <p class="muted">{ti(props.entry.taglineKey)}</p>

        <Show when={!signedInServerId()}>
          <Show when={props.entry.multiAccount}>
            <Field
              label={t('desktop.settingsCapabilities.accountLabelOptional')}
              value={accountLabel()}
              onInput={setAccountLabel}
              placeholder={t('desktop.settingsCapabilities.eGWorkOrPersonal')}
            />
          </Show>

          <Show when={props.entry.authKind === 'headers' && props.entry.credentialField}>
            {(field) => (
              <Field
                label={ti(field().labelKey)}
                type="password"
                required
                value={credential()}
                onInput={setCredential}
                placeholder={field().placeholder}
              />
            )}
          </Show>

          <Show when={props.entry.authKind === 'oauth'}>
            <details class="live-disclosure">
              <summary>{t('desktop.settingsCapabilities.customOauthAppOptional')}</summary>
              <Field
                label={t('desktop.settingsCapabilities.clientId')}
                value={clientId()}
                onInput={setClientId}
                placeholder={t('desktop.settingsCapabilities.leaveEmptyWhenServerSupports')}
              />
              <p class="muted">{t('desktop.settingsCapabilities.callbackUrlHttp1270')}</p>
            </details>
          </Show>

          <Show when={props.entry.macAutomation?.length}>
            <div class="app-connect-note">
              <p class="muted">
                {props.runtimes.npx
                  ? t('desktop.settingsCapabilities.localRuntimeReady', { npx: props.runtimes.npx })
                  : t('desktop.settingsCapabilities.requiresNodeJsNpxInstalled')}
              </p>
              <div class="sysperm-quick-chips">
                <For each={appleQuickPermItems()}>
                  {(chip) => (
                    <Action disabled={permBusyId() !== null} onClick={() => void handleQuickPermission(chip.id)}>
                      {quickPermLabel(chip.id, chip.label)}
                    </Action>
                  )}
                </For>
                <Action disabled={permBusyId() !== null} onClick={() => void invoke('apps.openMacAutomation')}>
                  {t('desktop.settingsCapabilities.openMacosAutomationSettings')}
                </Action>
              </div>
            </div>
          </Show>
        </Show>

        <Show when={waitingOAuth()}>
          <div class="app-connect-note">
            <p>{t('desktop.settingsCapabilities.finishSigningInWithYour')}</p>
            <div class="live-actions">
              <Action onClick={() => void openExternalUrl(authorizeUrl())}>
                {t('desktop.settingsCapabilities.openSignInPageAgain')}
              </Action>
              <Action onClick={copyAuthorizeLink}>
                {copiedLink() ? t('common.action.copied') : t('desktop.settingsCapabilities.copySignInLink')}
              </Action>
              <Action onClick={() => void cancelOAuth()}>{t('common.action.cancel')}</Action>
            </div>
          </div>
        </Show>

        <Show when={signedInServerId()}>
          <div class="app-connect-note">
            <p>{t('desktop.settingsCapabilities.signedInButConnectionTestFailed')}</p>
          </div>
        </Show>

        <ErrorNotice error={error()} showCode={false} />

        <div class="dialog-footer-actions">
          <Show when={props.entry.docsUrl}>
            <Action onClick={() => void invoke('apps.openDocs', { id: props.entry.id })}>
              {t('desktop.settingsCapabilities.docs')}
            </Action>
          </Show>
          <Show
            when={signedInServerId()}
            fallback={
              <Show when={!waitingOAuth()}>
                <Action
                  primary
                  disabled={
                    busy() ||
                    (props.entry.authKind === 'headers' && !credential().trim()) ||
                    (props.entry.command === 'npx' && !props.runtimes.npx)
                  }
                  onClick={() => void handleConnect()}
                >
                  {busy()
                    ? t('desktop.settingsCapabilities.connecting')
                    : props.entry.authKind === 'oauth'
                      ? t('desktop.settingsCapabilities.signInInBrowser')
                      : t('desktop.nav.connect')}
                </Action>
              </Show>
            }
          >
            <Action onClick={props.onClose}>{t('common.action.done')}</Action>
            <Action primary disabled={busy()} onClick={() => void verifySignedInConnection(signedInServerId())}>
              {busy() ? t('desktop.settingsCapabilities.working') : t('common.action.retry')}
            </Action>
          </Show>
        </div>
      </div>
    </Modal>
  );
}
