import { createSignal, onCleanup, Show } from 'solid-js';
import type { OAuthSessionStatus, ProviderOAuthDescriptor } from '../../../shared/provider-oauth';
import type { ProviderPreset } from '../../../shared/provider-presets';
import { createHostAction, invoke, refreshHostViews } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { ErrorNotice } from '../../ui/live';
import { SubscriptionPlacementPicker, type SubscriptionPoolMode } from './SubscriptionPlacementPicker';

/**
 * Unified OAuth (PKCE / SuperGrok OIDC) and RFC 8628 Device Code onboarding panel.
 * Supports start, device-code display & copy, cancel, retry, and explicit
 * standalone vs account-pool placement after authorization completes.
 */
export function OAuthConnect(props: {
  preset: ProviderPreset;
  descriptor: ProviderOAuthDescriptor;
  connectionId?: string;
  onClose: () => void;
  onApi?: () => void;
}) {
  const { tr, language } = usePreferences();
  const action = createHostAction();
  const commitAction = createHostAction();
  const [session, setSession] = createSignal<OAuthSessionStatus>();
  const [poolMode, setPoolMode] = createSignal<SubscriptionPoolMode>('pooled');
  const [copied, setCopied] = createSignal(false);
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let active = true;

  function stopPolling() {
    clearTimeout(pollTimer);
    pollTimer = undefined;
  }

  onCleanup(() => {
    active = false;
    stopPolling();
    const current = session();
    if (current && current.phase !== 'authorized' && current.phase !== 'cancelled') {
      void invoke('models.cancelOAuth', { sessionId: current.sessionId }).catch(() => {});
    }
  });

  function poll(sessionId: string) {
    stopPolling();
    pollTimer = setTimeout(() => {
      if (!active) return;
      void invoke<OAuthSessionStatus>('models.oauthStatus', { sessionId })
        .then((next) => {
          if (!active) return;
          setSession(next);
          if (next.phase === 'pending' || next.phase === 'device-code') {
            poll(sessionId);
          } else if (next.phase === 'authorized' && !next.hasExistingPoolPeers && !props.connectionId) {
            // Single account for this vendor: commit immediately unless pool peers exist or user wants explicit choice.
          }
        })
        .catch(() => {
          if (active) stopPolling();
        });
    }, 1_000);
  }

  function startFlow() {
    stopPolling();
    setCopied(false);
    const previous = session();
    if (previous && previous.phase !== 'authorized') {
      void invoke('models.cancelOAuth', { sessionId: previous.sessionId }).catch(() => {});
    }
    void action.execute(async () => {
      const started = await invoke<OAuthSessionStatus>('models.startOAuth', {
        presetId: props.preset.id,
        ...(props.connectionId ? { connectionId: props.connectionId } : {}),
      });
      if (!active) return;
      setSession(started);
      if (started.authUrl && started.flow !== 'device-code') {
        void invoke('links.open', { url: started.authUrl }).catch(() => {});
      }
      if (started.phase === 'pending' || started.phase === 'device-code') {
        poll(started.sessionId);
      }
    });
  }

  function cancelFlow() {
    stopPolling();
    const current = session();
    if (!current) return;
    void action.execute(
      () => invoke('models.cancelOAuth', { sessionId: current.sessionId }),
      () => {
        setSession((prev) => (prev ? { ...prev, phase: 'cancelled', error: 'MODEL_LOGIN_CANCELLED' } : undefined));
      },
    );
  }

  function finishConnection() {
    const current = session();
    if (!current || current.phase !== 'authorized') return;
    void commitAction.execute(
      () => invoke('models.commitOAuthConnection', { sessionId: current.sessionId, poolMode: poolMode() }),
      () => {
        refreshHostViews();
        props.onClose();
      },
    );
  }

  const label = () => (language() === 'zh-CN' ? props.descriptor.labelZh : props.descriptor.label);
  const isDeviceFlow = () => props.descriptor.flow === 'device-code';

  return (
    <div class="provider-connect">
      <Show when={!session() || session()?.phase === 'cancelled' || session()?.phase === 'failed'}>
        <div class="connect-options">
          <button type="button" class="connect-option is-recommended" disabled={action.pending()} onClick={startFlow}>
            <span class="item-mark">
              <Icon name={isDeviceFlow() ? 'key' : 'globe'} />
            </span>
            <span class="connect-option-copy">
              <strong>
                {session()?.phase === 'failed' || session()?.phase === 'cancelled'
                  ? tr('Retry sign-in', '重试登录')
                  : label()}
              </strong>
              <span class="muted">
                {isDeviceFlow()
                  ? tr(
                      'Authorize with a one-time device code in your browser.',
                      '获取一次性设备验证码并在浏览器中完成授权。',
                    )
                  : tr(
                      'Authorize via official browser OAuth without copying API keys.',
                      '通过官方浏览器 OAuth 授权，无需手动复制 API Key。',
                    )}
              </span>
            </span>
            <Icon name="next" />
          </button>

          <Show when={props.onApi && !props.connectionId}>
            <button type="button" class="connect-option" disabled={action.pending()} onClick={props.onApi}>
              <span class="item-mark">
                <Icon name="key" />
              </span>
              <span class="connect-option-copy">
                <strong>{tr('Use an API key', '使用 API Key')}</strong>
                <span class="muted">
                  {tr('Connect with a static API key billed by usage.', '填写该供应商的 API 密钥，按调用量计费。')}
                </span>
              </span>
              <Icon name="next" />
            </button>
          </Show>
        </div>
      </Show>

      <Show when={session()?.phase === 'device-code'}>
        <div class="oauth-device-panel" role="status">
          <div class="oauth-device-header">
            <strong>{tr('Enter this verification code', '请在授权页面输入下方设备码')}</strong>
            <span class="muted">{tr('Waiting for browser authorization…', '等待浏览器完成授权…')}</span>
          </div>
          <div class="oauth-code-row">
            <code class="oauth-user-code">{session()?.userCode}</code>
            <Action
              icon="copy"
              onClick={() => {
                const code = session()?.userCode;
                if (!code) return;
                void navigator.clipboard.writeText(code).then(
                  () => setCopied(true),
                  () => {},
                );
              }}
            >
              {copied() ? tr('Copied', '已复制') : tr('Copy code', '复制验证码')}
            </Action>
          </div>
          <div class="actions">
            <Show when={session()?.verificationUrl}>
              {(url) => (
                <Action primary onClick={() => void action.execute(() => invoke('links.open', { url: url() }))}>
                  {tr('Open verification page', '打开验证页面')}
                </Action>
              )}
            </Show>
            <Action onClick={cancelFlow}>{tr('Cancel', '取消')}</Action>
          </div>
        </div>
      </Show>

      <Show when={session()?.phase === 'pending'}>
        <div class="provider-login" role="status">
          <p>{tr('Finish signing in in your browser. Waiting for callback…', '请在浏览器中完成登录，等待回调确认…')}</p>
          <div class="actions">
            <Show when={session()?.authUrl}>
              {(url) => (
                <Action primary onClick={() => void action.execute(() => invoke('links.open', { url: url() }))}>
                  {tr('Open sign-in page', '打开登录页')}
                </Action>
              )}
            </Show>
            <Action onClick={cancelFlow}>{tr('Cancel', '取消')}</Action>
          </div>
        </div>
      </Show>

      <Show when={session()?.phase === 'authorized'}>
        <div class="provider-connect" role="status">
          <div class="oauth-authorized-head">
            <span class="status-chip passed">{tr('Authorized', '已授权')}</span>
            <strong>{session()?.accountLabel ?? props.preset.name}</strong>
          </div>
          <Show
            when={!props.connectionId && session()?.hasExistingPoolPeers}
            fallback={
              <div class="dialog-footer-actions">
                <Action onClick={props.onClose}>{tr('Cancel', '取消')}</Action>
                <Action primary disabled={commitAction.pending()} onClick={finishConnection}>
                  {commitAction.pending() ? tr('Saving…', '正在保存…') : tr('Save connection', '保存连接')}
                </Action>
              </div>
            }
          >
            <SubscriptionPlacementPicker
              vendor={session()?.existingPoolName ?? props.preset.name}
              value={poolMode()}
              onChange={setPoolMode}
              pending={commitAction.pending()}
              backLabel={tr('Cancel', '取消')}
              confirmLabel={commitAction.pending() ? tr('Saving…', '正在保存…') : tr('Save connection', '保存连接')}
              onBack={props.onClose}
              onConfirm={finishConnection}
            />
          </Show>
        </div>
      </Show>

      <ErrorNotice
        error={action.error() ?? commitAction.error() ?? (session()?.phase === 'failed' ? session()?.error : undefined)}
        showCode={false}
      />
    </div>
  );
}
