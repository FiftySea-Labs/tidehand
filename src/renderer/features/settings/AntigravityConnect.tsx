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
  const { t, i18nT } = usePreferences();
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
            i18nT('desktop.settingsModels.signInHasNotFinished'),
          );
        }
      })
      .catch(() => {
        if (generation === attempt) {
          setWaiting(undefined);
          setStatus(i18nT('desktop.settingsModels.couldNotVerifyAntigravitySign'));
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
              {i18nT('desktop.settingsModels.geminiApiKeyAntigravityAcp')}
            </span>
            <p class="muted">
              {i18nT('desktop.settingsModels.yourGeminiApiKeyIs')}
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
              {i18nT('desktop.settingsModels.otherAntigravitySignInOptions')}
            </Action>
          </div>
        </div>
      }
    >
      <div class="provider-connect">
        <Show when={local.data()?.hasExistingPoolPeers}>
          <div class="pool-placement-bar">
            <div class="setting-label">
              <span>{i18nT('desktop.settingsModels.accountPlacement')}</span>
              <small class="muted">
                {i18nT('desktop.settingsModels.chooseWhetherThisAccountJoins')}
              </small>
            </div>
            <ChoiceGroup
              label={i18nT('desktop.settingsModels.accountPlacement')}
              value={poolMode()}
              items={[
                { value: 'pooled', label: i18nT('desktop.settingsModels.joinAccountPool') },
                { value: 'standalone', label: i18nT('desktop.settingsModels.standaloneConnection') },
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
                {i18nT('desktop.settingsModels.useExistingAntigravitySignIn')}
                <Show when={localReady()}>
                  <span class="status-chip picked">{i18nT('desktop.settingsModels.detected')}</span>
                </Show>
              </strong>
              <span class="muted">
                {localReady()
                  ? local.data()?.label
                    ? `${i18nT('desktop.settingsModels.reuse')} · ${local.data()?.label}`
                    : i18nT('desktop.settingsModels.reuseTheAntigravityGoogleLogin')
                  : i18nT('desktop.settingsModels.autoDetectLocalAntigravityCli')}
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
                  ? i18nT('desktop.settingsModels.restartGoogleSignIn')
                  : i18nT('desktop.settingsModels.signInWithGoogle')}
              </strong>
              <span class="muted">
                {i18nT('desktop.settingsModels.signInWithGoogleIn')}
              </span>
            </span>
            <Icon name="next" />
          </button>

          <button type="button" class="connect-option" disabled={action.pending()} onClick={() => setApiKeyMode(true)}>
            <span class="item-mark">
              <Icon name="key" />
            </span>
            <span class="connect-option-copy">
              <strong>{i18nT('desktop.settingsModels.useAGeminiApiKey')}</strong>
              <span class="muted">
                {i18nT('desktop.settingsModels.connectAntigravityAcpWithYour')}
              </span>
            </span>
            <Icon name="next" />
          </button>
        </div>

        <Show when={waiting()}>
          {(url) => (
            <div class="provider-login" role="status">
              <p>{i18nT('desktop.settingsModels.finishGoogleAuthorizationInYour')}</p>
              <div class="actions">
                <Action onClick={() => void action.execute(() => invoke('links.open', { url: url() }))}>
                  {i18nT('desktop.settingsModels.openSignInPage')}
                </Action>
                <Action onClick={cancelLogin}>{i18nT('common.action.cancel')}</Action>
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
