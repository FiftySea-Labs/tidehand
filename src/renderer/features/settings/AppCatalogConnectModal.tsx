import { createSignal, onCleanup, Show } from 'solid-js';
import { invoke } from '../../app/host';
import { useI18n, usePreferences } from '../../i18n/preferences';
import { Action, Field, Modal } from '../../ui/components';
import { ErrorNotice } from '../../ui/live';
import type { AppCatalogViewEntry, McpServer } from './capability-types';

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
  const { i18nT } = usePreferences();
  const { t: ti } = useI18n();
  const displayName = () => ti(props.entry.nameKey);
  const existingCount = () => props.entry.installedServers.length;
  const [accountLabel, setAccountLabel] = createSignal(
    existingCount() > 0 ? i18nT('desktop.settingsCapabilities.account', { p0: existingCount() + 1 }) : '',
  );
  const [credential, setCredential] = createSignal('');
  const [clientId, setClientId] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [waitingOAuth, setWaitingOAuth] = createSignal(false);
  const [authorizeUrl, setAuthorizeUrl] = createSignal('');
  const [activeServerId, setActiveServerId] = createSignal('');
  const [error, setError] = createSignal<unknown>();
  let pollTimer: ReturnType<typeof setInterval> | undefined;

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = undefined;
    }
  }
  onCleanup(stopPolling);

  async function openExternalUrl(targetUrl: string) {
    try {
      await invoke('links.open', { url: targetUrl });
    } catch (err) {
      setError(err);
    }
  }

  async function handleConnect() {
    setError(undefined);
    setBusy(true);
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
        await invoke('tools.testConnection', { serverId: saved.id, expectedVersion: saved.version });
        props.onConnected();
        props.onClose();
        return;
      }

      const secretHeaders: Record<string, string> = {};
      if (props.entry.authKind === 'headers' && props.entry.credentialField) {
        const raw = credential().trim();
        if (!raw) throw new Error('INVALID_INPUT');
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

      if (props.entry.authKind === 'oauth') {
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
        pollTimer = setInterval(async () => {
          try {
            const status = await invoke<{ oauthStatus: string; oauthLastError?: string }>('tools.oauthStatus', {
              serverId: saved.id,
            });
            if (status.oauthStatus === 'signed_in') {
              stopPolling();
              const latest = (await invoke<McpServer[]>('tools.list')).find((item) => item.id === saved.id);
              if (latest) {
                await invoke('tools.testConnection', { serverId: latest.id, expectedVersion: latest.version }).catch(
                  () => {},
                );
              }
              setWaitingOAuth(false);
              props.onConnected();
              props.onClose();
            } else if (status.oauthStatus === 'error') {
              stopPolling();
              setWaitingOAuth(false);
              setError(status.oauthLastError ?? 'MCP_OAUTH_TOKEN_FAILED');
            }
          } catch {
            // Keep polling until flow settles or user cancels.
          }
        }, 1200);
        return;
      }

      await invoke('tools.testConnection', { serverId: saved.id, expectedVersion: saved.version });
      props.onConnected();
      props.onClose();
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  }

  async function cancelOAuth() {
    stopPolling();
    if (activeServerId()) {
      await invoke('tools.oauthCancel', { serverId: activeServerId() }).catch(() => {});
    }
    setWaitingOAuth(false);
  }

  return (
    <Modal
      title={i18nT('desktop.settingsCapabilities.connect', { p0: displayName() })}
      onClose={() => {
        void cancelOAuth();
        props.onClose();
      }}
    >
      <div class="app-connect-body">
        <p class="muted">{ti(props.entry.taglineKey)}</p>

        <Show when={props.entry.multiAccount}>
          <Field
            label={i18nT('desktop.settingsCapabilities.accountLabelOptional')}
            value={accountLabel()}
            onInput={setAccountLabel}
            placeholder={i18nT('desktop.settingsCapabilities.eGWorkOrPersonal')}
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
            <summary>{i18nT('desktop.settingsCapabilities.customOauthAppOptional')}</summary>
            <Field
              label={i18nT('desktop.settingsCapabilities.clientId')}
              value={clientId()}
              onInput={setClientId}
              placeholder={i18nT('desktop.settingsCapabilities.leaveEmptyWhenServerSupports')}
            />
            <p class="muted">
              {i18nT('desktop.settingsCapabilities.callbackUrlHttp1270')}
            </p>
          </details>
        </Show>

        <Show when={props.entry.macAutomation?.length}>
          <div class="app-connect-note">
            <p class="muted">
              {props.runtimes.npx
                ? i18nT('desktop.settingsCapabilities.localRuntimeReady', { npx: props.runtimes.npx })
                : i18nT('desktop.settingsCapabilities.requiresNodeJsNpxInstalled')}
            </p>
            <Action onClick={() => void invoke('apps.openMacAutomation')}>
              {i18nT('desktop.settingsCapabilities.openMacosAutomationSettings')}
            </Action>
          </div>
        </Show>

        <Show when={waitingOAuth()}>
          <div class="app-connect-note">
            <p>
              {i18nT('desktop.settingsCapabilities.finishSigningInWithYour')}
            </p>
            <div class="live-actions">
              <Action onClick={() => void openExternalUrl(authorizeUrl())}>
                {i18nT('desktop.settingsCapabilities.openSignInPageAgain')}
              </Action>
              <Action onClick={() => void cancelOAuth()}>{i18nT('common.action.cancel')}</Action>
            </div>
          </div>
        </Show>

        <ErrorNotice error={error()} showCode={false} />

        <div class="dialog-footer-actions">
          <Show when={props.entry.docsUrl}>
            <Action onClick={() => void invoke('apps.openDocs', { id: props.entry.id })}>{i18nT('desktop.settingsCapabilities.docs')}</Action>
          </Show>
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
                ? i18nT('desktop.settingsCapabilities.connecting')
                : props.entry.authKind === 'oauth'
                  ? i18nT('desktop.settingsCapabilities.signInInBrowser')
                  : i18nT('desktop.nav.connect')}
            </Action>
          </Show>
        </div>
      </div>
    </Modal>
  );
}
