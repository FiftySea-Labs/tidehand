import { createSignal, onCleanup, Show } from 'solid-js';
import type { OAuthSessionStatus, ProviderOAuthDescriptor } from '../../../shared/provider-oauth';
import type { ProviderPreset } from '../../../shared/provider-presets';
import { createHostAction, invoke, refreshHostViews } from '../../app/host';
import { useI18n, usePreferences } from '../../i18n/preferences';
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
  autoStart?: boolean;
  onConnected?: (id: string) => void;
  preset: ProviderPreset;
  descriptor: ProviderOAuthDescriptor;
  connectionId?: string;
  onClose: () => void;
  onApi?: () => void;
}) {
  const { t } = usePreferences();
  const action = createHostAction();
  const commitAction = createHostAction();
  const callbackAction = createHostAction();
  const [session, setSession] = createSignal<OAuthSessionStatus>();
  const [poolMode, setPoolMode] = createSignal<SubscriptionPoolMode>('pooled');
  const [copied, setCopied] = createSignal(false);
  const [copiedLink, setCopiedLink] = createSignal(false);
  const [showFallback, setShowFallback] = createSignal(false);
  const [callbackUrl, setCallbackUrl] = createSignal('');
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let active = true;
  let autoOpenedSessionId: string | undefined;

  function maybeAutoOpenAuthUrl(next: OAuthSessionStatus) {
    const targetUrl = next.verificationUrl ?? next.authUrl;
    if (!targetUrl || autoOpenedSessionId === next.sessionId) return;
    if (next.phase === 'device-code' || (next.phase === 'pending' && next.flow !== 'device-code')) {
      autoOpenedSessionId = next.sessionId;
      void invoke('links.open', { url: targetUrl }).catch(() => {});
    }
  }

  function stopPolling() {
    clearTimeout(pollTimer);
    pollTimer = undefined;
  }

  function checkOnce(sessionId: string) {
    if (!active) return;
    void invoke<OAuthSessionStatus>('models.oauthStatus', { sessionId })
      .then((next) => {
        if (!active) return;
        setSession(next);
        maybeAutoOpenAuthUrl(next);
        if (next.phase === 'pending' || next.phase === 'device-code') {
          poll(sessionId);
        } else if (next.phase === 'authorized' && !next.hasExistingPoolPeers && !props.connectionId) {
          finishConnection(next.sessionId);
        }
      })
      .catch(() => {
        if (active) stopPolling();
      });
  }

  const handleWindowFocus = () => {
    const current = session();
    if (!active || !current) return;
    if (current.phase === 'pending' || current.phase === 'device-code') {
      stopPolling();
      checkOnce(current.sessionId);
    }
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('focus', handleWindowFocus);
  }

  onCleanup(() => {
    active = false;
    stopPolling();
    if (typeof window !== 'undefined') {
      window.removeEventListener('focus', handleWindowFocus);
    }
    const current = session();
    if (current && current.phase !== 'authorized' && current.phase !== 'cancelled') {
      void invoke('models.cancelOAuth', { sessionId: current.sessionId }).catch(() => {});
    }
  });

  function poll(sessionId: string) {
    stopPolling();
    pollTimer = setTimeout(() => {
      checkOnce(sessionId);
    }, 1_000);
  }

  async function submitManualCallback(event: Event) {
    event.preventDefault();
    const current = session();
    const url = callbackUrl().trim();
    if (!current || !url || callbackAction.pending()) return;
    await callbackAction.execute(async () => {
      const next = await invoke<OAuthSessionStatus>('models.submitOAuthCallbackUrl', {
        sessionId: current.sessionId,
        callbackUrl: url,
      });
      if (!active) return;
      setSession(next);
      setCallbackUrl('');
      if (next.phase === 'authorized' && !next.hasExistingPoolPeers && !props.connectionId) {
        finishConnection(next.sessionId);
      } else if (next.phase === 'pending' || next.phase === 'device-code') {
        poll(next.sessionId);
      }
    });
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
      if (!active) {
        if (started?.sessionId) {
          void invoke('models.cancelOAuth', { sessionId: started.sessionId }).catch(() => {});
        }
        return;
      }
      setSession(started);
      maybeAutoOpenAuthUrl(started);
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

  function finishConnection(explicitSessionId?: string) {
    const id = explicitSessionId ?? (session()?.phase === 'authorized' ? session()?.sessionId : undefined);
    if (!id || commitAction.pending()) return;
    void commitAction.execute(
      () => invoke<{ id: string }>('models.commitOAuthConnection', { sessionId: id, poolMode: poolMode() }),
      (saved) => {
        if (!active) return;
        refreshHostViews();
        if (saved?.id) props.onConnected?.(saved.id);
        props.onClose();
      },
    );
  }

  if (props.autoStart) {
    queueMicrotask(() => {
      if (active) startFlow();
    });
  }
  const { t: ti } = useI18n();
  const label = () => ti(props.descriptor.labelKey);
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
                  ? t('desktop.settingsModels.retrySignIn')
                  : label()}
              </strong>
              <span class="muted">
                {isDeviceFlow()
                  ? t('desktop.settingsModels.authorizeWithAOneTime')
                  : t('desktop.settingsModels.authorizeViaOfficialBrowserOauth')}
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
                <strong>{t('desktop.settingsModels.useAnApiKey')}</strong>
                <span class="muted">{t('desktop.settingsModels.connectWithAStaticApi')}</span>
              </span>
              <Icon name="next" />
            </button>
          </Show>
        </div>
      </Show>

      <Show when={session()?.phase === 'device-code'}>
        <div class="oauth-device-panel" role="status">
          <div class="oauth-device-header">
            <strong>{t('desktop.settingsModels.enterThisVerificationCode')}</strong>
            <span class="muted">{t('desktop.settingsModels.waitingForBrowserAuthorization')}</span>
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
              {copied() ? t('common.action.copied') : t('desktop.settingsModels.copyCode')}
            </Action>
          </div>
          <div class="actions">
            <Show when={session()?.verificationUrl}>
              {(url) => (
                <Action primary onClick={() => void action.execute(() => invoke('links.open', { url: url() }))}>
                  {t('desktop.settingsModels.openVerificationPage')}
                </Action>
              )}
            </Show>
            <Action onClick={cancelFlow}>{t('common.action.cancel')}</Action>
          </div>
        </div>
      </Show>

      <Show when={session()?.phase === 'pending'}>
        <div class="provider-login" role="status">
          <p>{t('desktop.settingsModels.finishSigningInInYour')}</p>
          <div class="actions">
            <Show when={session()?.authUrl}>
              {(url) => (
                <>
                  <Action primary onClick={() => void action.execute(() => invoke('links.open', { url: url() }))}>
                    {t('desktop.settingsModels.openSignInPage')}
                  </Action>
                  <Action
                    icon="copy"
                    onClick={() => {
                      void navigator.clipboard.writeText(url()).then(
                        () => setCopiedLink(true),
                        () => {},
                      );
                    }}
                  >
                    {copiedLink() ? t('common.action.copied') : t('desktop.onboarding.chatgptCopyLink')}
                  </Action>
                </>
              )}
            </Show>
            <Action onClick={cancelFlow}>{t('common.action.cancel')}</Action>
          </div>

          <div class="oauth-callback-fallback">
            <button type="button" class="onboarding-advanced-toggle" onClick={() => setShowFallback(!showFallback())}>
              <Icon name={showFallback() ? 'down' : 'next'} size="xs" />
              <span>{t('desktop.onboarding.callbackFallbackToggle')}</span>
            </button>
            <Show when={showFallback()}>
              <form class="oauth-callback-form" onSubmit={(e) => void submitManualCallback(e)}>
                <p class="muted">{t('desktop.onboarding.callbackFallbackHint')}</p>
                <div class="oauth-callback-row">
                  <input
                    type="text"
                    class="onboarding-refine-input"
                    value={callbackUrl()}
                    placeholder={t('desktop.onboarding.callbackUrlPlaceholder')}
                    onInput={(e) => setCallbackUrl(e.currentTarget.value)}
                  />
                  <Action
                    primary
                    disabled={!callbackUrl().trim() || callbackAction.pending()}
                    onClick={(e) => void submitManualCallback(e)}
                  >
                    {t('desktop.onboarding.callbackSubmitBtn')}
                  </Action>
                </div>
              </form>
            </Show>
          </div>
        </div>
      </Show>

      <Show when={session()?.phase === 'authorized'}>
        <div class="provider-connect" role="status">
          <div class="oauth-authorized-head">
            <span class="status-chip passed">{t('desktop.settingsModels.authorized')}</span>
            <strong>{session()?.accountLabel ?? props.preset.name}</strong>
          </div>
          <Show
            when={!props.connectionId && session()?.hasExistingPoolPeers}
            fallback={
              <div class="dialog-footer-actions">
                <Action onClick={props.onClose}>{t('common.action.cancel')}</Action>
                <Action primary disabled={commitAction.pending()} onClick={() => finishConnection()}>
                  {commitAction.pending() ? t('common.action.saving') : t('desktop.settingsModels.saveConnection')}
                </Action>
              </div>
            }
          >
            <SubscriptionPlacementPicker
              vendor={session()?.existingPoolName ?? props.preset.name}
              value={poolMode()}
              onChange={setPoolMode}
              pending={commitAction.pending()}
              backLabel={t('common.action.cancel')}
              confirmLabel={
                commitAction.pending() ? t('common.action.saving') : t('desktop.settingsModels.saveConnection')
              }
              onBack={props.onClose}
              onConfirm={() => finishConnection()}
            />
          </Show>
        </div>
      </Show>

      <ErrorNotice
        error={
          action.error() ??
          commitAction.error() ??
          callbackAction.error() ??
          (session()?.phase === 'failed' ? session()?.error : undefined)
        }
        showCode={false}
      />
    </div>
  );
}
