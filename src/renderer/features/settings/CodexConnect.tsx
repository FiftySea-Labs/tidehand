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
  const { tr } = usePreferences();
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
            tr('Sign-in has not finished yet. Start sign-in again to retry.', '登录尚未完成，请重新发起登录后重试。'),
          );
        }
      })
      .catch((error) => {
        if (generation !== attempt) return;
        setWaiting(undefined);
        if (error instanceof HostFailure && error.code === 'MODEL_AUTH_FAILED') {
          setStatus(
            tr(
              'Browser sign-in did not complete. Please try signing in again.',
              '浏览器授权未完成或已失败，请重新发起登录。',
            ),
          );
        } else {
          setStatus(tr('Could not verify the signed-in account. Please try again.', '无法核验已登录账号，请重试。'));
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
                <strong>{tr('Waiting for browser sign-in', '等待浏览器完成登录')}</strong>
                <span class="status-chip picked">{tr('In progress', '进行中')}</span>
              </div>
              <p class="muted">
                {tr(
                  'Opened the official OpenAI sign-in page in your browser. Once you finish signing in, TideHand will save the account automatically.',
                  '已在浏览器中打开 OpenAI 官方登录页。完成授权后，搭把手会自动保存账号并返回。',
                )}
              </p>
              <div class="actions">
                <Action
                  primary
                  disabled={action.pending()}
                  onClick={() => void action.execute(() => invoke('links.open', { url: url() }))}
                >
                  {tr('Reopen sign-in page', '重新打开登录页')}
                </Action>
                <Action disabled={action.pending()} onClick={signIn}>
                  {tr('Start a new sign-in', '重新发起登录')}
                </Action>
                <Action disabled={action.pending()} onClick={cancelSignIn}>
                  {tr('Cancel', '取消')}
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
                  ? tr('Connect local account', '连接本机账号')
                  : tr('Continue to browser sign-in', '前往浏览器登录')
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
                  {tr('Reuse local Codex account', '复用本机已登录的 Codex 账号')}
                  <Show when={localReady()}>
                    <span class="status-chip picked">{tr('Detected', '已检测到')}</span>
                  </Show>
                </strong>
                <span class="muted">
                  {localReady()
                    ? tr(
                        'Use the ChatGPT subscription already signed in on this Mac without signing in again.',
                        '直接使用这台 Mac 上已登录的 ChatGPT 订阅账号，无需重新登录。',
                      )
                    : tr(
                        'No local Codex sign-in detected on this Mac. Sign in via browser below instead.',
                        '未在本机检测到已登录的 Codex 账号；可直接在下方浏览器登录。',
                      )}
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
                    ? tr('Sign in with another ChatGPT account', '登录另一个 ChatGPT 订阅账号')
                    : tr('Sign in with ChatGPT subscription', '用浏览器登录 ChatGPT 订阅账号')}
                </strong>
                <span class="muted">
                  {tr(
                    'Use your ChatGPT Plus, Pro, or Team plan. Saved in an isolated TideHand profile without affecting local CLI login.',
                    '使用 ChatGPT Plus / Pro / Team 订阅额度，凭据独立保存在搭把手中，不影响本机原有登录。',
                  )}
                </span>
              </span>
              <Icon name="next" />
            </button>

            <button type="button" class="connect-option" disabled={action.pending()} onClick={props.onApi}>
              <span class="item-mark">
                <Icon name="key" />
              </span>
              <span class="connect-option-copy">
                <strong>{tr('Use an OpenAI API key', '使用 OpenAI API Key')}</strong>
                <span class="muted">
                  {tr(
                    'Connect with an OpenAI Platform key billed by usage instead of a ChatGPT subscription.',
                    '填写 OpenAI Platform 密钥，按调用量计费（不消耗 ChatGPT 订阅额度）。',
                  )}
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
