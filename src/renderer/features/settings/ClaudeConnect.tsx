import { createSignal, Match, onCleanup, Show, Switch } from 'solid-js';
import { createHostAction, createHostQuery, HostFailure, invoke, refreshHostViews } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { ErrorNotice } from '../../ui/live';
import type { ModelConnection } from './model-types';
import { createRuntimePreparation, RuntimeProgress } from './RuntimePreparation';
import { SubscriptionPlacementPicker, type SubscriptionPoolMode } from './SubscriptionPlacementPicker';

type LocalClaudeInfo = {
  available: boolean;
  executable?: string;
  label?: string;
  detail?: string;
  hasExistingPoolPeers?: boolean;
  existingPoolName?: string;
};

type PendingSubscriptionAction = 'local' | 'browser';

/**
 * Anthropic connection method selector presenting clear full-width options for
 * reusing an existing local Claude Code subscription, signing into a Claude
 * subscription in the browser, or connecting with an Anthropic API key.
 * Mirrors CodexConnect's two-step multi-account placement flow for consistency.
 */
export function ClaudeConnect(props: {
  onClose: () => void;
  onApi: () => void;
  onConnected?: (connectionId: string) => void;
}) {
  const { t } = usePreferences();
  const local = createHostQuery<LocalClaudeInfo>('models.localClaude');
  const runtime = createRuntimePreparation('claude');
  const action = createHostAction();
  const [connection, setConnection] = createSignal<ModelConnection>();
  const [waiting, setWaiting] = createSignal<string>();
  const [poolMode, setPoolMode] = createSignal<SubscriptionPoolMode>('pooled');
  const [pendingAction, setPendingAction] = createSignal<PendingSubscriptionAction>();
  const [status, setStatus] = createSignal('');
  const [showSetupToken, setShowSetupToken] = createSignal(false);
  const [setupToken, setSetupToken] = createSignal('');
  const [copiedCmd, setCopiedCmd] = createSignal(false);
  let generation = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;

  onCleanup(() => {
    generation++;
    clearTimeout(retry);
    const draft = connection();
    if (draft) void invoke('models.cancelClaudeLogin', { connectionId: draft.id }).catch(() => {});
  });

  function useLocal() {
    setStatus('');
    void action.execute(
      async () => {
        try {
          const info = await invoke<LocalClaudeInfo>('models.localClaude');
          if (!info.available)
            throw new HostFailure(info.executable ? 'MODEL_LOCAL_ACCOUNT_REAUTHORIZE' : 'MODEL_RUNTIME_MISSING');
          const saved = await invoke<ModelConnection>('models.connectLocalClaude', { poolMode: poolMode() });
          return saved;
        } finally {
          local.refresh();
        }
      },
      (saved) => {
        if (saved?.id) props.onConnected?.(saved.id);
        props.onClose();
      },
    );
  }

  function pollLogin(id: string, attempt: number, remaining: number) {
    if (generation !== attempt) return;
    void invoke<{ ready: boolean }>('models.completeClaudeLogin', { connectionId: id, poolMode: poolMode() })
      .then((result) => {
        if (generation !== attempt) return;
        if (result.ready) {
          refreshHostViews();
          props.onConnected?.(id);
          props.onClose();
        } else if (remaining > 0) {
          retry = setTimeout(() => pollLogin(id, attempt, remaining - 1), 2_000);
        } else {
          setWaiting(undefined);
          setStatus(t('desktop.settingsModels.signInHasNotFinished2'));
        }
      })
      .catch(() => {
        if (generation === attempt) {
          setWaiting(undefined);
          setStatus(t('desktop.settingsModels.couldNotVerifyClaudeCode'));
        }
      });
  }

  function signIn() {
    clearTimeout(retry);
    setStatus('');
    setWaiting(undefined);
    const attempt = ++generation;
    void action.execute(async () => {
      await runtime.prepare();
      if (generation !== attempt) return;
      let draft = connection();
      if (!draft) {
        draft = await invoke<ModelConnection>('models.prepareClaudeLogin', { poolMode: poolMode() });
        if (generation !== attempt) return;
        setConnection(draft);
      }
      const login = await invoke<{ authUrl?: string }>('models.login', { connectionId: draft.id });
      if (generation !== attempt) return;
      const url = login.authUrl ?? 'https://claude.ai/login';
      setPendingAction(undefined);
      setWaiting(url);
      pollLogin(draft.id, attempt, 145);
      if (login.authUrl) {
        await invoke('links.open', { url: login.authUrl });
      }
    });
  }

  function cancelLogin() {
    generation++;
    clearTimeout(retry);
    setWaiting(undefined);
    setStatus('');
    const draft = connection();
    if (draft) void invoke('models.cancelClaudeLogin', { connectionId: draft.id }).catch(() => {});
  }

  function chooseSubscription(kind: PendingSubscriptionAction) {
    setStatus('');
    if (local.data()?.hasExistingPoolPeers) {
      setPendingAction(kind);
      return;
    }
    if (kind === 'local') useLocal();
    else signIn();
  }

  function confirmPlacement() {
    const kind = pendingAction();
    if (kind === 'local') useLocal();
    else if (kind === 'browser') signIn();
  }

  function connectWithSetupToken(event: Event) {
    event.preventDefault();
    const raw = setupToken().trim();
    if (!raw || action.pending()) return;
    setStatus('');
    void action.execute(async () => {
      const saved = await invoke<ModelConnection>('models.connectClaudeSetupToken', {
        token: raw,
        poolMode: poolMode(),
      });
      setSetupToken('');
      refreshHostViews();
      if (saved?.id) props.onConnected?.(saved.id);
      props.onClose();
    });
  }

  const localReady = () => local.data()?.available === true;
  const hasPeers = () => local.data()?.hasExistingPoolPeers === true;

  return (
    <div class="provider-connect">
      <Switch>
        <Match when={waiting()}>
          {(url) => (
            <div class="provider-login-panel" role="status">
              <div class="provider-login-head">
                <strong>{t('desktop.settingsModels.waitingForBrowserSignIn')}</strong>
                <span class="status-chip picked">{t('desktop.flows.inProgress')}</span>
              </div>
              <p class="muted">{t('desktop.settingsModels.openedTheOfficialClaudeCode')}</p>
              <div class="actions">
                <Action
                  primary
                  disabled={action.pending()}
                  onClick={() => void action.execute(() => invoke('links.open', { url: url() }))}
                >
                  {t('desktop.settingsModels.reopenSignInPage')}
                </Action>
                <Action disabled={action.pending()} onClick={signIn}>
                  {t('desktop.settingsModels.startANewSignIn')}
                </Action>
                <Action disabled={action.pending()} onClick={cancelLogin}>
                  {t('common.action.cancel')}
                </Action>
              </div>
            </div>
          )}
        </Match>

        <Match when={pendingAction()}>
          {(kind) => (
            <SubscriptionPlacementPicker
              vendor={local.data()?.existingPoolName ?? 'Anthropic'}
              value={poolMode()}
              onChange={setPoolMode}
              pending={action.pending()}
              confirmLabel={
                kind() === 'local'
                  ? t('desktop.settingsModels.connectLocalAccount')
                  : t('desktop.settingsModels.continueToBrowserSignIn')
              }
              onBack={() => {
                setPendingAction(undefined);
                setStatus('');
              }}
              onConfirm={confirmPlacement}
            />
          )}
        </Match>

        <Match when={true}>
          <div class="connect-options">
            <button
              type="button"
              class={['connect-option', { 'is-recommended': localReady() }]}
              disabled={action.pending()}
              onClick={() => chooseSubscription('local')}
            >
              <span class="item-mark">
                <Icon name="user" />
              </span>
              <span class="connect-option-copy">
                <strong>
                  {t('desktop.settingsModels.reuseLocalClaudeCodeAccount')}
                  <Show when={localReady()}>
                    <span class="status-chip picked">{t('desktop.settingsModels.detected')}</span>
                  </Show>
                </strong>
                <span class="muted">
                  {localReady()
                    ? local.data()?.label
                      ? t('desktop.settingsModels.useTheClaudeSubscriptionAlready', {
                          label: local.data()?.label ?? '',
                        })
                      : t('desktop.settingsModels.useTheClaudeSubscriptionAlready2')
                    : t('desktop.settingsModels.noLocalClaudeCodeSign')}
                </span>
              </span>
              <Icon name="next" />
            </button>

            <button
              type="button"
              class={['connect-option', { 'is-recommended': !local.loading() && !localReady() }]}
              disabled={action.pending()}
              onClick={() => chooseSubscription('browser')}
            >
              <span class="item-mark">
                <Icon name="globe" />
              </span>
              <span class="connect-option-copy">
                <strong>
                  {hasPeers()
                    ? t('desktop.settingsModels.signInWithAnotherClaude')
                    : t('desktop.settingsModels.signInWithClaudeSubscription')}
                </strong>
                <span class="muted">{t('desktop.settingsModels.useYourClaudeProOr')}</span>
              </span>
              <Icon name="next" />
            </button>

            <button type="button" class="connect-option" disabled={action.pending()} onClick={props.onApi}>
              <span class="item-mark">
                <Icon name="key" />
              </span>
              <span class="connect-option-copy">
                <strong>{t('desktop.settingsModels.useAnAnthropicApiKey')}</strong>
                <span class="muted">{t('desktop.settingsModels.connectWithAnAnthropicConsole')}</span>
              </span>
              <Icon name="next" />
            </button>
          </div>

          <div class="oauth-callback-fallback">
            <button
              type="button"
              class="onboarding-advanced-toggle"
              onClick={() => setShowSetupToken(!showSetupToken())}
            >
              <Icon name={showSetupToken() ? 'down' : 'next'} size="xs" />
              <span>{t('desktop.onboarding.claudeSetupTokenToggle')}</span>
            </button>
            <Show when={showSetupToken()}>
              <form class="oauth-callback-form" onSubmit={(e) => connectWithSetupToken(e)}>
                <p class="muted">{t('desktop.onboarding.claudeSetupTokenHint')}</p>
                <div class="oauth-callback-row">
                  <code class="onboarding-code-pill">claude setup-token</code>
                  <Action
                    icon="copy"
                    onClick={() => {
                      void navigator.clipboard.writeText('claude setup-token').then(
                        () => setCopiedCmd(true),
                        () => {},
                      );
                    }}
                  >
                    {copiedCmd() ? t('common.action.copied') : t('desktop.onboarding.claudeSetupTokenCopyCmd')}
                  </Action>
                </div>
                <div class="oauth-callback-row">
                  <input
                    type="password"
                    class="onboarding-refine-input"
                    autocomplete="off"
                    value={setupToken()}
                    placeholder={t('desktop.onboarding.claudeSetupTokenPlaceholder')}
                    onInput={(e) => setSetupToken(e.currentTarget.value)}
                  />
                  <Action
                    primary
                    disabled={setupToken().trim().length < 16 || action.pending()}
                    onClick={(e) => connectWithSetupToken(e)}
                  >
                    {t('desktop.onboarding.claudeSetupTokenConnectBtn')}
                  </Action>
                </div>
              </form>
            </Show>
          </div>
        </Match>
      </Switch>

      <Show when={status()}>
        <p class="muted" role="status">
          {status()}
        </p>
      </Show>
      <Show when={runtime.pending()}>
        <RuntimeProgress status={runtime.status()} onCancel={runtime.cancel} />
      </Show>
      <ErrorNotice error={action.error()} showCode={false} />
    </div>
  );
}
