import { createSignal, onCleanup, Show } from 'solid-js';
import type { ChatGptSignInSnapshot } from '../../../shared/chatgpt-siwc';
import { createHostAction, invoke, refreshHostViews } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { ErrorNotice } from '../../ui/live';

/**
 * Official OpenAI Sign in with ChatGPT (SIWC) desktop connect panel.
 * Handles all 7 states (`unsupported`, `signed-out`, `signing-in`, `connected`,
 * `plan-usage-off`, `needs-sign-in`, `temporarily-unavailable`), manual callback URL
 * firewall fallback, and immediate `window.focus` status re-check.
 */
export function ChatGptConnect(props: {
  onClose: () => void;
  onConnected?: (connectionId?: string) => void;
  onUseCodex?: () => void;
  onUseApi?: () => void;
  autoStart?: boolean;
}) {
  const { t } = usePreferences();
  const action = createHostAction();
  const callbackAction = createHostAction();
  const [snapshot, setSnapshot] = createSignal<ChatGptSignInSnapshot | undefined>(undefined);
  const [copiedLink, setCopiedLink] = createSignal(false);
  const [showFallback, setShowFallback] = createSignal(false);
  const [callbackUrl, setCallbackUrl] = createSignal('');
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let active = true;
  let starting = false;

  function stopPolling() {
    clearTimeout(pollTimer);
    pollTimer = undefined;
  }

  async function refreshStatus(notifyOnConnected = false): Promise<ChatGptSignInSnapshot | undefined> {
    try {
      const next = await invoke<ChatGptSignInSnapshot>('models.chatGptSignInStatus', {});
      if (!active) return undefined;
      const prev = snapshot();
      setSnapshot(next);
      if (next.state === 'signing-in') {
        schedulePoll();
      } else {
        stopPolling();
        if (notifyOnConnected && prev?.state === 'signing-in' && next.state === 'connected') {
          refreshHostViews();
          props.onConnected?.(next.connectionId);
        }
      }
      return next;
    } catch {
      return undefined;
    }
  }

  function schedulePoll() {
    stopPolling();
    pollTimer = setTimeout(() => {
      if (!active) return;
      void refreshStatus(true);
    }, 1_000);
  }

  const handleWindowFocus = () => {
    if (!active) return;
    if (snapshot()?.state === 'signing-in') {
      void refreshStatus(true);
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
    if (starting || snapshot()?.state === 'signing-in') {
      void invoke('models.cancelChatGptSignIn', {}).catch(() => {});
    }
  });

  async function startSignIn(consent = false) {
    stopPolling();
    setCopiedLink(false);
    setCallbackUrl('');
    starting = true;
    try {
      await action.execute(async () => {
        const next = await invoke<ChatGptSignInSnapshot>('models.startChatGptSignIn', { consent });
        if (!active) {
          void invoke('models.cancelChatGptSignIn', {}).catch(() => {});
          return;
        }
        setSnapshot(next);
        if (next.state === 'signing-in') {
          schedulePoll();
        }
        if (next.authUrl) {
          await invoke('links.open', { url: next.authUrl });
        }
      });
    } finally {
      starting = false;
    }
  }

  async function cancelSignIn() {
    stopPolling();
    await action.execute(async () => {
      const next = await invoke<ChatGptSignInSnapshot>('models.cancelChatGptSignIn', {});
      if (!active) return;
      setSnapshot(next);
    });
  }

  async function signOut(forgetAccount = false) {
    stopPolling();
    await action.execute(async () => {
      const next = await invoke<ChatGptSignInSnapshot>('models.signOutChatGpt', { forgetAccount });
      if (!active) return;
      setSnapshot(next);
      refreshHostViews();
    });
  }

  async function submitManualCallback(event: Event) {
    event.preventDefault();
    const url = callbackUrl().trim();
    if (!url || callbackAction.pending()) return;
    await callbackAction.execute(async () => {
      const next = await invoke<ChatGptSignInSnapshot>('models.submitChatGptCallbackUrl', { callbackUrl: url });
      if (!active) return;
      setSnapshot(next);
      setCallbackUrl('');
      if (next.state === 'connected') {
        stopPolling();
        refreshHostViews();
        props.onConnected?.(next.connectionId);
      } else if (next.state === 'signing-in') {
        schedulePoll();
      }
    });
  }

  // Initial status hydration (lazy, never triggers OS Keychain prompts on fresh signed-out machines).
  void refreshStatus(false).then((initial) => {
    if (!active) return;
    if (props.autoStart && initial && (initial.state === 'signed-out' || initial.state === 'needs-sign-in')) {
      void startSignIn(false);
    }
  });

  const state = () => snapshot()?.state ?? 'signed-out';

  return (
    <div class="provider-connect chatgpt-siwc-panel">
      <Show when={state() === 'unsupported'}>
        <div class="onboarding-subtle-note" role="alert">
          {t('desktop.onboarding.chatgptUnsupported')}
        </div>
      </Show>

      <Show when={state() === 'signed-out' || state() === 'unsupported'}>
        <div class="connect-options">
          <button
            type="button"
            class="connect-option is-recommended"
            disabled={action.pending() || state() === 'unsupported'}
            onClick={() => void startSignIn(false)}
          >
            <span class="item-mark">
              <Icon name="sparkles" />
            </span>
            <span class="connect-option-copy">
              <strong>{t('desktop.onboarding.chatgptSignInBtn')}</strong>
              <span class="muted">{t('desktop.onboarding.chatgptSubtitle')}</span>
            </span>
            <Icon name="next" />
          </button>

          <Show when={props.onUseCodex}>
            <button type="button" class="connect-option" disabled={action.pending()} onClick={props.onUseCodex}>
              <span class="item-mark">
                <Icon name="terminal" />
              </span>
              <span class="connect-option-copy">
                <strong>{t('desktop.onboarding.chatgptUseCodexOption')}</strong>
                <span class="muted">{t('desktop.onboarding.chatgptUseCodexSubtitle')}</span>
              </span>
              <Icon name="next" />
            </button>
          </Show>

          <Show when={props.onUseApi}>
            <button type="button" class="connect-option" disabled={action.pending()} onClick={props.onUseApi}>
              <span class="item-mark">
                <Icon name="key" />
              </span>
              <span class="connect-option-copy">
                <strong>{t('desktop.onboarding.chatgptUseApiOption')}</strong>
                <span class="muted">{t('desktop.onboarding.chatgptUseApiSubtitle')}</span>
              </span>
              <Icon name="next" />
            </button>
          </Show>
        </div>

        <Show when={snapshot()?.accountEmail}>
          <div class="dialog-footer-actions">
            <Action disabled={action.pending()} onClick={() => void signOut(true)}>
              {t('desktop.onboarding.chatgptSwitchAccountBtn')}
            </Action>
          </div>
        </Show>

        <Show when={snapshot()?.remoteRevocationConfirmed !== undefined}>
          <p class="onboarding-subtle-note">
            {snapshot()?.remoteRevocationConfirmed
              ? t('desktop.onboarding.chatgptSignedOutRevoked')
              : t('desktop.onboarding.chatgptSignedOutLocal')}
          </p>
        </Show>
      </Show>

      <Show when={state() === 'signing-in'}>
        <div class="provider-login" role="status">
          <p>{t('desktop.onboarding.chatgptWaiting')}</p>
          <div class="actions">
            <Show when={snapshot()?.authUrl}>
              {(url) => (
                <>
                  <Action primary onClick={() => void action.execute(() => invoke('links.open', { url: url() }))}>
                    {t('desktop.onboarding.chatgptReopenBrowser')}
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
            <Action onClick={() => void cancelSignIn()}>{t('common.action.cancel')}</Action>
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

      <Show when={state() === 'plan-usage-off'}>
        <div class="provider-login" role="status">
          <strong>{t('desktop.onboarding.chatgptPlanOffTitle')}</strong>
          <Show when={snapshot()?.accountEmail}>
            <span class="muted">{snapshot()?.accountEmail}</span>
          </Show>
          <p class="muted">{t('desktop.onboarding.chatgptPlanOffBody')}</p>
          <div class="actions">
            <Action primary disabled={action.pending()} onClick={() => void startSignIn(true)}>
              {t('desktop.onboarding.chatgptEnablePlanBtn')}
            </Action>
            <Action disabled={action.pending()} onClick={() => void signOut()}>
              {t('desktop.onboarding.chatgptSignOutBtn')}
            </Action>
          </div>
        </div>
      </Show>

      <Show when={state() === 'needs-sign-in'}>
        <div class="provider-login" role="status">
          <strong>{t('desktop.onboarding.chatgptNeedsSignInTitle')}</strong>
          <Show when={snapshot()?.accountEmail}>
            <span class="muted">{snapshot()?.accountEmail}</span>
          </Show>
          <p class="muted">{t('desktop.onboarding.chatgptNeedsSignInBody')}</p>
          <div class="actions">
            <Action primary disabled={action.pending()} onClick={() => void startSignIn(false)}>
              {t('desktop.onboarding.chatgptSignInBtn')}
            </Action>
            <Action disabled={action.pending()} onClick={() => void signOut()}>
              {t('desktop.onboarding.chatgptSignOutBtn')}
            </Action>
          </div>
        </div>
      </Show>

      <Show when={state() === 'temporarily-unavailable'}>
        <div class="provider-login" role="status">
          <strong>{t('desktop.onboarding.chatgptTempUnavailableTitle')}</strong>
          <p class="muted">{t('desktop.onboarding.chatgptTempUnavailableBody')}</p>
          <div class="actions">
            <Action primary disabled={action.pending()} onClick={() => void refreshStatus(true)}>
              {t('desktop.settingsModels.retrySignIn')}
            </Action>
            <Action disabled={action.pending()} onClick={() => void startSignIn(false)}>
              {t('desktop.onboarding.chatgptSignInBtn')}
            </Action>
          </div>
        </div>
      </Show>

      <Show when={state() === 'connected'}>
        <div class="provider-connect" role="status">
          <div class="oauth-authorized-head">
            <span class="status-chip passed">{t('desktop.onboarding.chatgptConnectedTitle')}</span>
            <Show when={snapshot()?.accountEmail}>
              <strong>{snapshot()?.accountEmail}</strong>
            </Show>
          </div>
          <Show when={typeof snapshot()?.modelCount === 'number'}>
            <p class="muted">{t('desktop.onboarding.chatgptModelsReady', { count: snapshot()!.modelCount! })}</p>
          </Show>
          <div class="dialog-footer-actions">
            <Action disabled={action.pending()} onClick={() => void signOut(false)}>
              {t('desktop.onboarding.chatgptSignOutBtn')}
            </Action>
            <Action disabled={action.pending()} onClick={() => void signOut(true)}>
              {t('desktop.onboarding.chatgptSwitchAccountBtn')}
            </Action>
            <Action primary onClick={props.onClose}>
              {t('desktop.base.close')}
            </Action>
          </div>
          <Show when={props.onUseCodex || props.onUseApi}>
            <div class="oauth-callback-fallback">
              <p class="muted">{t('desktop.onboarding.chatgptAlsoConnectPool')}</p>
              <div class="connect-options">
                <Show when={props.onUseCodex}>
                  <button type="button" class="connect-option" disabled={action.pending()} onClick={props.onUseCodex}>
                    <span class="item-mark">
                      <Icon name="terminal" />
                    </span>
                    <span class="connect-option-copy">
                      <strong>{t('desktop.onboarding.chatgptUseCodexOption')}</strong>
                      <span class="muted">{t('desktop.onboarding.chatgptUseCodexSubtitle')}</span>
                    </span>
                    <Icon name="next" />
                  </button>
                </Show>
                <Show when={props.onUseApi}>
                  <button type="button" class="connect-option" disabled={action.pending()} onClick={props.onUseApi}>
                    <span class="item-mark">
                      <Icon name="key" />
                    </span>
                    <span class="connect-option-copy">
                      <strong>{t('desktop.onboarding.chatgptUseApiOption')}</strong>
                      <span class="muted">{t('desktop.onboarding.chatgptUseApiSubtitle')}</span>
                    </span>
                    <Icon name="next" />
                  </button>
                </Show>
              </div>
            </div>
          </Show>
        </div>
      </Show>

      <ErrorNotice error={action.error() ?? callbackAction.error() ?? snapshot()?.error} showCode={false} />
    </div>
  );
}
