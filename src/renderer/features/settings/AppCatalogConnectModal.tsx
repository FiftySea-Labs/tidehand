import { createSignal, onCleanup, Show } from 'solid-js';
import { invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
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
  const { language, tr } = usePreferences();
  const displayName = () => (language() === 'zh-CN' && props.entry.nameZh ? props.entry.nameZh : props.entry.name);
  const existingCount = () => props.entry.installedServers.length;
  const [accountLabel, setAccountLabel] = createSignal(
    existingCount() > 0 ? tr(`Account ${existingCount() + 1}`, `账号 ${existingCount() + 1}`) : '',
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
      title={tr(`Connect ${displayName()}`, `连接 ${displayName()}`)}
      onClose={() => {
        void cancelOAuth();
        props.onClose();
      }}
    >
      <div class="app-connect-body">
        <p class="muted">{language() === 'zh-CN' ? props.entry.taglineZh : props.entry.tagline}</p>

        <Show when={props.entry.multiAccount}>
          <Field
            label={tr('Account label (optional)', '账号标签（可选）')}
            value={accountLabel()}
            onInput={setAccountLabel}
            placeholder={tr('e.g. Work or Personal', '例如：工作 / 个人')}
          />
        </Show>

        <Show when={props.entry.authKind === 'headers' && props.entry.credentialField}>
          {(field) => (
            <Field
              label={language() === 'zh-CN' ? field().labelZh : field().label}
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
            <summary>{tr('Custom OAuth app (optional)', '自定义 OAuth 客户端（可选）')}</summary>
            <Field
              label={tr('Client ID', '客户端 ID')}
              value={clientId()}
              onInput={setClientId}
              placeholder={tr('Leave empty when server supports dynamic registration', '服务端支持自动注册时可留空')}
            />
            <p class="muted">
              {tr('Callback URL: http://127.0.0.1:28417/callback', '回调地址：http://127.0.0.1:28417/callback')}
            </p>
          </details>
        </Show>

        <Show when={props.entry.macAutomation?.length}>
          <div class="app-connect-note">
            <p class="muted">
              {props.runtimes.npx
                ? tr(`Local runtime ready: ${props.runtimes.npx}`, `本机运行时已就绪：${props.runtimes.npx}`)
                : tr('Requires Node.js / npx installed on this Mac.', '需要本机已安装 Node.js / npx。')}
            </p>
            <Action onClick={() => void invoke('apps.openMacAutomation')}>
              {tr('Open macOS Automation Settings', '打开 macOS 自动化权限设置')}
            </Action>
          </div>
        </Show>

        <Show when={waitingOAuth()}>
          <div class="app-connect-note">
            <p>
              {tr(
                'Finish signing in with your browser. TideHand will complete the connection automatically.',
                '请在浏览器中完成登录授权，搭把手会自动完成连接。',
              )}
            </p>
            <div class="live-actions">
              <Action onClick={() => void openExternalUrl(authorizeUrl())}>
                {tr('Open sign-in page again', '重新打开登录页')}
              </Action>
              <Action onClick={() => void cancelOAuth()}>{tr('Cancel', '取消')}</Action>
            </div>
          </div>
        </Show>

        <ErrorNotice error={error()} showCode={false} />

        <div class="dialog-footer-actions">
          <Show when={props.entry.docsUrl}>
            <Action onClick={() => void invoke('apps.openDocs', { id: props.entry.id })}>{tr('Docs', '文档')}</Action>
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
                ? tr('Connecting…', '正在连接…')
                : props.entry.authKind === 'oauth'
                  ? tr('Sign in in browser', '在浏览器中登录')
                  : tr('Connect', '连接')}
            </Action>
          </Show>
        </div>
      </div>
    </Modal>
  );
}
