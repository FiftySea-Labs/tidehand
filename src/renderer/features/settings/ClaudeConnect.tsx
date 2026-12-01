import { createSignal, Match, onCleanup, Show, Switch } from 'solid-js';
import { createHostAction, createHostQuery, HostFailure, invoke, refreshHostViews } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { ErrorNotice } from '../../ui/live';
import type { ModelConnection } from './model-types';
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
export function ClaudeConnect(props: { onClose: () => void; onApi: () => void }) {
  const { i18nT } = usePreferences();
  const local = createHostQuery<LocalClaudeInfo>('models.localClaude');
  const action = createHostAction();
  const [connection, setConnection] = createSignal<ModelConnection>();
  const [waiting, setWaiting] = createSignal<string>();
  const [poolMode, setPoolMode] = createSignal<SubscriptionPoolMode>('pooled');
  const [pendingAction, setPendingAction] = createSignal<PendingSubscriptionAction>();
  const [status, setStatus] = createSignal('');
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
    void action.execute(async () => {
      try {
        const info = await invoke<LocalClaudeInfo>('models.localClaude');
        if (!info.available)
          throw new HostFailure(info.executable ? 'MODEL_LOCAL_ACCOUNT_REAUTHORIZE' : 'MODEL_RUNTIME_MISSING');
        return await invoke('models.connectLocalClaude', { poolMode: poolMode() });
      } finally {
        local.refresh();
      }
    }, props.onClose);
  }

  function pollLogin(id: string, attempt: number, remaining: number) {
    if (generation !== attempt) return;
    void invoke<{ ready: boolean }>('models.completeClaudeLogin', { connectionId: id, poolMode: poolMode() })
      .then((result) => {
        if (generation !== attempt) return;
        if (result.ready) {
          refreshHostViews();
          props.onClose();
        } else if (remaining > 0) {
          retry = setTimeout(() => pollLogin(id, attempt, remaining - 1), 2_000);
        } else {
          setWaiting(undefined);
          setStatus(
            i18nT('desktop.settingsModels.signInHasNotFinished2'),
          );
        }
      })
      .catch(() => {
        if (generation === attempt) {
          setWaiting(undefined);
          setStatus(
            i18nT('desktop.settingsModels.couldNotVerifyClaudeCode'),
          );
        }
      });
  }

  function signIn() {
    clearTimeout(retry);
    setStatus('');
    setWaiting(undefined);
    const attempt = ++generation;
    void action.execute(async () => {
      let draft = connection();
      if (!draft) {
        draft = await invoke<ModelConnection>('models.prepareClaudeLogin', { poolMode: poolMode() });
        if (generation !== attempt) return;
        setConnection(draft);
      }
      const login = await invoke<{ authUrl?: string }>('models.login', { connectionId: draft.id });
      if (generation !== attempt) return;
      setPendingAction(undefined);
      setWaiting(login.authUrl ?? 'https://claude.ai/login');
      pollLogin(draft.id, attempt, 145);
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

  const localReady = () => local.data()?.available === true;
  const hasPeers = () => local.data()?.hasExistingPoolPeers === true;

  return (
    <div class="provider-connect">
      <Switch>
        <Match when={waiting()}>
          {(url) => (
            <div class="provider-login-panel" role="status">
              <div class="provider-login-head">
                <strong>{i18nT('desktop.settingsModels.waitingForBrowserSignIn')}</strong>
                <span class="status-chip picked">{i18nT('desktop.flows.inProgress')}</span>
              </div>
              <p class="muted">
                {i18nT('desktop.settingsModels.openedTheOfficialClaudeCode')}
              </p>
              <div class="actions">
                <Action
                  primary
                  disabled={action.pending()}
                  onClick={() => void action.execute(() => invoke('links.open', { url: url() }))}
                >
                  {i18nT('desktop.settingsModels.reopenSignInPage')}
                </Action>
                <Action disabled={action.pending()} onClick={signIn}>
                  {i18nT('desktop.settingsModels.startANewSignIn')}
                </Action>
                <Action disabled={action.pending()} onClick={cancelLogin}>
                  {i18nT('common.action.cancel')}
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
                  ? i18nT('desktop.settingsModels.connectLocalAccount')
                  : i18nT('desktop.settingsModels.continueToBrowserSignIn')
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
                  {i18nT('desktop.settingsModels.reuseLocalClaudeCodeAccount')}
                  <Show when={localReady()}>
                    <span class="status-chip picked">{i18nT('desktop.settingsModels.detected')}</span>
                  </Show>
                </strong>
                <span class="muted">
                  {localReady()
                    ? local.data()?.label
                      ? i18nT('desktop.settingsModels.useTheClaudeSubscriptionAlready', { label: local.data()?.label ?? '' })
                      : i18nT('desktop.settingsModels.useTheClaudeSubscriptionAlready2')
                    : i18nT('desktop.settingsModels.noLocalClaudeCodeSign')}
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
                    ? i18nT('desktop.settingsModels.signInWithAnotherClaude')
                    : i18nT('desktop.settingsModels.signInWithClaudeSubscription')}
                </strong>
                <span class="muted">
                  {i18nT('desktop.settingsModels.useYourClaudeProOr')}
                </span>
              </span>
              <Icon name="next" />
            </button>

            <button type="button" class="connect-option" disabled={action.pending()} onClick={props.onApi}>
              <span class="item-mark">
                <Icon name="key" />
              </span>
              <span class="connect-option-copy">
                <strong>{i18nT('desktop.settingsModels.useAnAnthropicApiKey')}</strong>
                <span class="muted">
                  {i18nT('desktop.settingsModels.connectWithAnAnthropicConsole')}
                </span>
              </span>
              <Icon name="next" />
            </button>
          </div>
        </Match>
      </Switch>

      <Show when={status()}>
        <p class="muted" role="status">
          {status()}
        </p>
      </Show>
      <ErrorNotice error={action.error()} showCode={false} />
    </div>
  );
}
