import { createSignal, onCleanup, Show } from 'solid-js';
import { createHostAction, createHostQuery, HostFailure, invoke, refreshHostViews } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, Field } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { ErrorNotice, LiveForm } from '../../ui/live';
import type { ModelConnection } from './model-types';
import { createRuntimePreparation, RuntimeProgress } from './RuntimePreparation';

type LocalAntigravityInfo = {
  available: boolean;
  executable?: string;
  label?: string;
  detail?: string;
  hasExistingPoolPeers?: boolean;
  existingPoolName?: string;
};

const DEFAULT_API_KEY_MODELS = [
  { modelId: 'gemini-3-pro-high', name: 'Gemini 3 Pro (High)' },
  { modelId: 'gemini-3-flash', name: 'Gemini 3 Flash' },
  { modelId: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
];

/**
 * Antigravity connection method selector presenting clear full-width options for
 * reusing an existing local Antigravity Google sign-in, signing into an isolated
 * Google account via ACP browser OAuth, or connecting with a Gemini API key.
 */
export function AntigravityConnect(props: { onClose: () => void }) {
  const { t, tr } = usePreferences();
  const local = createHostQuery<LocalAntigravityInfo>('models.localAntigravity');
  const action = createHostAction();
  const runtime = createRuntimePreparation('antigravity');
  const [connection, setConnection] = createSignal<ModelConnection>();
  const [waiting, setWaiting] = createSignal<string>();
  const [apiKeyMode, setApiKeyMode] = createSignal(false);
  const [apiName, setApiName] = createSignal('Google · Antigravity (API Key)');
  const [apiKey, setApiKey] = createSignal('');
  const [poolMode, setPoolMode] = createSignal<'pooled' | 'standalone'>('pooled');
  const [status, setStatus] = createSignal('');
  let generation = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;

  onCleanup(() => {
    generation++;
    clearTimeout(retry);
    const draft = connection();
    if (draft) void invoke('models.cancelAntigravityLogin', { connectionId: draft.id }).catch(() => {});
  });

  function useLocal() {
    setStatus('');
    void action.execute(async () => {
      try {
        const info = await invoke<LocalAntigravityInfo>('models.localAntigravity');
        if (!info.available) throw new HostFailure('MODEL_LOCAL_ACCOUNT_MISSING');
        await runtime.prepare();
        return await invoke('models.connectLocalAntigravity', { poolMode: poolMode() });
      } finally {
        local.refresh();
      }
    }, props.onClose);
  }

  function pollLogin(id: string, attempt: number, remaining: number) {
    if (generation !== attempt) return;
    void invoke<{ ready: boolean }>('models.completeAntigravityLogin', { connectionId: id, poolMode: poolMode() })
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
            tr(
              'Sign-in has not finished. Retry to launch Google sign-in again.',
              '登录尚未完成，请重试以再次打开 Google 登录页。',
            ),
          );
        }
      })
      .catch(() => {
        if (generation === attempt) {
          setWaiting(undefined);
          setStatus(tr('Could not verify Antigravity sign-in. Try again.', '无法核验 Antigravity 登录态，请重试。'));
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
        draft = await invoke<ModelConnection>('models.prepareAntigravityLogin', { poolMode: poolMode() });
        if (generation !== attempt) return;
        setConnection(draft);
      }
      const login = await invoke<{ authUrl?: string; completed?: boolean }>('models.login', { connectionId: draft.id });
      if (generation !== attempt) return;
      if (login.completed) {
        pollLogin(draft.id, attempt, 5);
        return;
      }
      if (login.authUrl) {
        setWaiting(login.authUrl);
        pollLogin(draft.id, attempt, 58);
        await invoke('links.open', { url: login.authUrl });
      } else {
        pollLogin(draft.id, attempt, 58);
      }
    });
  }

  function cancelLogin() {
    generation++;
    clearTimeout(retry);
    setWaiting(undefined);
    const draft = connection();
    if (draft) void invoke('models.cancelAntigravityLogin', { connectionId: draft.id }).catch(() => {});
  }

  const localReady = () => local.data()?.available === true;

  return (
    <Show
      when={!apiKeyMode()}
      fallback={
        <div class="provider-connect">
          <div class="guidance-note">
            <span class="status-chip">
              {tr('Gemini API Key · Antigravity ACP', 'Gemini API Key · Antigravity ACP')}
            </span>
            <p class="muted">
              {tr(
                'Your Gemini API key is stored in macOS Keychain and injected only into the isolated Antigravity process.',
                '你的 Gemini API Key 仅保存在 macOS 钥匙串中，只在隔离的 Antigravity 子进程内按需注入。',
              )}
            </p>
          </div>
          <LiveForm
            disabled={!apiName().trim() || !apiKey().trim()}
            onSubmit={async () => {
              await runtime.prepare();
              const saved = await invoke<ModelConnection>('models.saveConnection', {
                kind: 'antigravity',
                name: apiName().trim(),
                apiKey: apiKey().trim(),
                configuredModels: true,
                models: DEFAULT_API_KEY_MODELS,
              });
              void invoke('models.refreshCatalog', { connectionId: saved.id }).catch(() => {});
              return saved;
            }}
            onSuccess={props.onClose}
          >
            <Field label={t('name')} required value={apiName()} onInput={setApiName} />
            <Field
              label="Gemini API Key"
              type="password"
              required
              value={apiKey()}
              placeholder="AIza..."
              onInput={setApiKey}
            />
          </LiveForm>
          <Show when={runtime.pending()}>
            <RuntimeProgress status={runtime.status()} onCancel={runtime.cancel} />
          </Show>
          <div class="actions">
            <Action onClick={() => setApiKeyMode(false)}>
              {tr('Other Antigravity sign-in options', '返回其他 Antigravity 登录方式')}
            </Action>
          </div>
        </div>
      }
    >
      <div class="provider-connect">
        <Show when={local.data()?.hasExistingPoolPeers}>
          <div class="pool-placement-bar">
            <div class="setting-label">
              <span>{tr('Account placement', '账号归属方式')}</span>
              <small class="muted">
                {tr(
                  'Choose whether this account joins your Antigravity account pool or stays standalone.',
                  '选择该账号加入 Antigravity 账号池，或作为独立连接保留。',
                )}
              </small>
            </div>
            <ChoiceGroup
              label={tr('Account placement', '账号归属方式')}
              value={poolMode()}
              items={[
                { value: 'pooled', label: tr('Join account pool', '加入账号池') },
                { value: 'standalone', label: tr('Standalone connection', '作为独立连接') },
              ]}
              onChange={setPoolMode}
            />
          </div>
        </Show>

        <div class="connect-options">
          <button
            type="button"
            class={['connect-option', { 'is-recommended': localReady() }]}
            disabled={action.pending() || !!waiting()}
            onClick={useLocal}
          >
            <span class="item-mark">
              <Icon name="user" />
            </span>
            <span class="connect-option-copy">
              <strong>
                {tr('Use existing Antigravity sign-in', '复用本机已有 Antigravity 登录')}
                <Show when={localReady()}>
                  <span class="status-chip picked">{tr('Detected', '已检测到')}</span>
                </Show>
              </strong>
              <span class="muted">
                {localReady()
                  ? local.data()?.label
                    ? `${tr('Reuse', '复用')} · ${local.data()?.label}`
                    : tr(
                        'Reuse the Antigravity Google login already active on this Mac.',
                        '自动复用这台 Mac 上已登录的 Antigravity 账号。',
                      )
                  : tr(
                      'Auto-detect local Antigravity CLI login without entering paths.',
                      '自动探测本机 Antigravity CLI 登录态，无需手填路径。',
                    )}
              </span>
            </span>
            <Icon name="next" />
          </button>

          <button
            type="button"
            class={['connect-option', { 'is-recommended': !local.loading() && !localReady() }]}
            disabled={action.pending()}
            onClick={signIn}
          >
            <span class="item-mark">
              <Icon name="globe" />
            </span>
            <span class="connect-option-copy">
              <strong>
                {waiting()
                  ? tr('Restart Google sign-in', '重新登录 Google')
                  : tr('Sign in with Google', '使用 Google 账号登录')}
              </strong>
              <span class="muted">
                {tr(
                  'Sign in with Google in an isolated Antigravity profile on this Mac (runtime prepared on demand).',
                  '在本机隔离目录中通过浏览器登录 Google Antigravity 账号（运行时按需自动准备）。',
                )}
              </span>
            </span>
            <Icon name="next" />
          </button>

          <button type="button" class="connect-option" disabled={action.pending()} onClick={() => setApiKeyMode(true)}>
            <span class="item-mark">
              <Icon name="key" />
            </span>
            <span class="connect-option-copy">
              <strong>{tr('Use a Gemini API key', '使用 Gemini API Key')}</strong>
              <span class="muted">
                {tr(
                  'Connect Antigravity ACP with your own Gemini API key.',
                  '使用个人 Gemini API Key 接入 Antigravity 引擎。',
                )}
              </span>
            </span>
            <Icon name="next" />
          </button>
        </div>

        <Show when={waiting()}>
          {(url) => (
            <div class="provider-login" role="status">
              <p>{tr('Finish Google authorization in your browser.', '请在浏览器中完成 Google 账号授权登录。')}</p>
              <div class="actions">
                <Action onClick={() => void action.execute(() => invoke('links.open', { url: url() }))}>
                  {tr('Open sign-in page', '打开登录页')}
                </Action>
                <Action onClick={cancelLogin}>{tr('Cancel', '取消')}</Action>
              </div>
            </div>
          )}
        </Show>

        <Show when={status()}>
          <p role="status">{status()}</p>
        </Show>
        <Show when={runtime.pending()}>
          <RuntimeProgress status={runtime.status()} onCancel={runtime.cancel} />
        </Show>
        <ErrorNotice error={action.error()} showCode={false} />
      </div>
    </Show>
  );
}
