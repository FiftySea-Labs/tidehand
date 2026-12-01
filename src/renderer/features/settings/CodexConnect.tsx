import { createSignal, Match, onCleanup, Show, Switch } from 'solid-js';
import { createHostAction, createHostQuery, HostFailure, invoke, refreshHostViews } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { ErrorNotice } from '../../ui/live';
import type { ModelConnection } from './model-types';
import { createRuntimePreparation, RuntimeProgress } from './RuntimePreparation';
import { SubscriptionPlacementPicker, type SubscriptionPoolMode } from './SubscriptionPlacementPicker';

type LocalCodexInfo = { available: boolean; hasExistingPoolPeers?: boolean; existingPoolName?: string };
type PendingSubscriptionAction = 'local' | 'browser';

/**
 * OpenAI connection method selector presenting clear full-width option rows for
 * reusing an existing local Codex login, signing in with a ChatGPT subscription
 * in the browser, or connecting with an OpenAI Platform API key.
 * When another OpenAI subscription already exists, prompts for multi-account
 * placement as a dedicated second step only for subscription methods.
 */
export function CodexConnect(props: { onClose: () => void; onApi: () => void }) {
  const { i18nT } = usePreferences();
  const local = createHostQuery<LocalCodexInfo>('models.localCodex');
  const action = createHostAction();
  const runtime = createRuntimePreparation('codex');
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
    if (draft) void invoke('models.cancelCodexLogin', { connectionId: draft.id }).catch(() => {});
  });

  function useLocal() {
    setStatus('');
    void action.execute(async () => {
      try {
        const account = await invoke<LocalCodexInfo>('models.localCodex');
        if (!account.available) throw new HostFailure('MODEL_LOCAL_ACCOUNT_MISSING');
        await runtime.prepare();
        return await invoke('models.connectLocalCodex', { poolMode: poolMode() });
      } finally {
        local.refresh();
      }
    }, props.onClose);
  }

  function checkLogin(id: string, attempt: number, remaining: number) {
    if (generation !== attempt) return;
    void invoke<{ ready: boolean }>('models.completeCodexLogin', { connectionId: id, poolMode: poolMode() })
      .then((result) => {
        if (generation !== attempt) return;
        if (result.ready) {
          refreshHostViews();
          props.onClose();
        } else if (remaining > 0) {
          retry = setTimeout(() => checkLogin(id, attempt, remaining - 1), 2_000);
        } else {
          setWaiting(undefined);
          setStatus(
            i18nT('desktop.settingsModels.signInHasNotFinished2'),
          );
        }
      })
      .catch((error) => {
        if (generation !== attempt) return;
        setWaiting(undefined);
        if (error instanceof HostFailure && error.code === 'MODEL_AUTH_FAILED') {
          setStatus(
            i18nT('desktop.settingsModels.browserSignInDidNot'),
          );
        } else {
          setStatus(i18nT('desktop.settingsModels.couldNotVerifyTheSigned'));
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
        draft = await invoke<ModelConnection>('models.prepareCodexLogin', { poolMode: poolMode() });
        if (generation !== attempt) return;
        setConnection(draft);
      }
      const login = await invoke<{ authUrl: string }>('models.login', { connectionId: draft.id });
      if (generation !== attempt) return;
      setPendingAction(undefined);
      setWaiting(login.authUrl);
      checkLogin(draft.id, attempt, 145);
      await invoke('links.open', { url: login.authUrl });
    });
  }

  function cancelSignIn() {
    generation++;
    clearTimeout(retry);
    setWaiting(undefined);
    setStatus('');
    const draft = connection();
    if (draft) void invoke('models.cancelCodexLogin', { connectionId: draft.id }).catch(() => {});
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
                {i18nT('desktop.settingsModels.openedTheOfficialOpenaiSign')}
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
                <Action disabled={action.pending()} onClick={cancelSignIn}>
                  {i18nT('common.action.cancel')}
                </Action>
              </div>
            </div>
          )}
        </Match>

        <Match when={pendingAction()}>
          {(kind) => (
            <SubscriptionPlacementPicker
              vendor={local.data()?.existingPoolName ?? 'OpenAI'}
              value={poolMode()}
              onChange={setPoolMode}
              pending={action.pending() || runtime.pending()}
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
                  {i18nT('desktop.settingsModels.reuseLocalCodexAccount')}
                  <Show when={localReady()}>
                    <span class="status-chip picked">{i18nT('desktop.settingsModels.detected')}</span>
                  </Show>
                </strong>
                <span class="muted">
                  {localReady()
                    ? i18nT('desktop.settingsModels.useTheChatgptSubscriptionAlready')
                    : i18nT('desktop.settingsModels.noLocalCodexSignIn')}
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
                    ? i18nT('desktop.settingsModels.signInWithAnotherChatgpt')
                    : i18nT('desktop.settingsModels.signInWithChatgptSubscription')}
                </strong>
                <span class="muted">
                  {i18nT('desktop.settingsModels.useYourChatgptPlusPro')}
                </span>
              </span>
              <Icon name="next" />
            </button>

            <button type="button" class="connect-option" disabled={action.pending()} onClick={props.onApi}>
              <span class="item-mark">
                <Icon name="key" />
              </span>
              <span class="connect-option-copy">
                <strong>{i18nT('desktop.settingsModels.useAnOpenaiApiKey')}</strong>
                <span class="muted">
                  {i18nT('desktop.settingsModels.connectWithAnOpenaiPlatform')}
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
      <Show when={runtime.pending()}>
        <RuntimeProgress status={runtime.status()} onCancel={runtime.cancel} />
      </Show>
      <ErrorNotice error={action.error()} showCode={false} />
    </div>
  );
}
