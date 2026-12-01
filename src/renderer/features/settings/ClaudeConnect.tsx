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
  const { tr } = usePreferences();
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
            tr('Sign-in has not finished yet. Start sign-in again to retry.', '登录尚未完成，请重新发起登录后重试。'),
          );
        }
      })
      .catch(() => {
        if (generation === attempt) {
          setWaiting(undefined);
          setStatus(
            tr('Could not verify Claude Code sign-in. Please try again.', '无法核验 Claude Code 登录态，请重试。'),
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
                <strong>{tr('Waiting for browser sign-in', '等待浏览器完成登录')}</strong>
                <span class="status-chip picked">{tr('In progress', '进行中')}</span>
              </div>
              <p class="muted">
                {tr(
                  'Opened the official Claude Code authorization page in your browser. Once you finish signing in, TideHand will save the account automatically.',
                  '已在浏览器中打开 Claude Code 官方授权页。完成登录后，搭把手会自动保存账号并返回。',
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
                <Action disabled={action.pending()} onClick={cancelLogin}>
                  {tr('Cancel', '取消')}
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
                  {tr('Reuse local Claude Code account', '复用本机已登录的 Claude Code 账号')}
                  <Show when={localReady()}>
                    <span class="status-chip picked">{tr('Detected', '已检测到')}</span>
                  </Show>
                </strong>
                <span class="muted">
                  {localReady()
                    ? local.data()?.label
                      ? tr(
                          `Use the Claude subscription already signed in on this Mac (${local.data()?.label}) without signing in again.`,
                          `直接使用这台 Mac 上已登录的 Claude 订阅账号（${local.data()?.label}），无需重新登录。`,
                        )
                      : tr(
                          'Use the Claude subscription already signed in on this Mac without signing in again.',
                          '直接使用这台 Mac 上已登录的 Claude 订阅账号，无需重新登录。',
                        )
                    : tr(
                        'No local Claude Code sign-in detected on this Mac. Sign in via browser below instead.',
                        '未在本机检测到已登录的 Claude Code 账号；可直接在下方浏览器登录。',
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
                    ? tr('Sign in with another Claude account', '登录另一个 Claude 订阅账号')
                    : tr('Sign in with Claude subscription', '用浏览器登录 Claude 订阅账号')}
                </strong>
                <span class="muted">
                  {tr(
                    'Use your Claude Pro or Max plan. Saved in an isolated TideHand profile without affecting local CLI login.',
                    '使用 Claude Pro / Max 订阅额度，凭据独立保存在搭把手中，不影响本机原有登录。',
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
                <strong>{tr('Use an Anthropic API key', '使用 Anthropic API Key')}</strong>
                <span class="muted">
                  {tr(
                    'Connect with an Anthropic Console key billed by usage instead of a Claude subscription.',
                    '填写 Anthropic Console 密钥，按调用量计费（不消耗 Claude 订阅额度）。',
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
      <ErrorNotice error={action.error()} showCode={false} />
    </div>
  );
}
