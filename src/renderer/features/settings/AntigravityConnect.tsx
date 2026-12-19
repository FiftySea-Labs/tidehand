import { createSignal, Match, onCleanup, Show, Switch } from 'solid-js';
import { createHostAction, createHostQuery, HostFailure, invoke, refreshHostViews } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action, Field } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { ErrorNotice, LiveForm } from '../../ui/live';
import type { ModelConnection } from './model-types';
import { createRuntimePreparation, RuntimeProgress } from './RuntimePreparation';
import { SubscriptionPlacementPicker, type SubscriptionPoolMode } from './SubscriptionPlacementPicker';

type LocalAntigravityInfo = {
  available: boolean;
  executable?: string;
  label?: string;
  detail?: string;
  hasExistingPoolPeers?: boolean;
  existingPoolName?: string;
};

type AntigravityCompleteResult = {
  ready: boolean;
  phase?: 'starting' | 'waiting_browser' | 'waiting_code' | 'verifying' | 'completed' | 'failed' | 'cancelled';
  authUrl?: string;
  error?: string;
  detail?: string;
  validationUrl?: string;
};

type PendingSubscriptionAction = 'local' | 'browser';
type WaitingMode = 'browser' | 'code';

const DEFAULT_API_KEY_MODELS = [
  { modelId: 'gemini-3-pro-high', name: 'Gemini 3 Pro (High)' },
  { modelId: 'gemini-3-flash', name: 'Gemini 3 Flash' },
  { modelId: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
];

/**
 * Antigravity connection method selector presenting clear full-width options for
 * reusing an existing local Antigravity Google sign-in, signing into an isolated
 * Google account via ACP browser OAuth (with headless paste-code fallback), or
 * connecting with a Gemini API key.
 */
export function AntigravityConnect(props: { onClose: () => void; onConnected?: (connectionId: string) => void }) {
  const { t } = usePreferences();
  const local = createHostQuery<LocalAntigravityInfo>('models.localAntigravity');
  const action = createHostAction();
  const codeAction = createHostAction();
  const runtime = createRuntimePreparation('antigravity');
  const [connection, setConnection] = createSignal<ModelConnection>();
  const [waiting, setWaiting] = createSignal<{ url: string; mode: WaitingMode; verifying?: boolean }>();
  const [authCode, setAuthCode] = createSignal('');
  const [copied, setCopied] = createSignal(false);
  const [apiKeyMode, setApiKeyMode] = createSignal(false);
  const [apiName, setApiName] = createSignal('Google · Antigravity (API Key)');
  const [apiKey, setApiKey] = createSignal('');
  const [poolMode, setPoolMode] = createSignal<SubscriptionPoolMode>('pooled');
  const [pendingAction, setPendingAction] = createSignal<PendingSubscriptionAction>();
  const [status, setStatus] = createSignal('');
  const [validationUrl, setValidationUrl] = createSignal<string>();
  const [loginError, setLoginError] = createSignal<unknown>();
  let generation = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let pollingInFlight = false;
  let activeAttempt = 0;

  onCleanup(() => {
    generation++;
    clearTimeout(retry);
    const draft = connection();
    if (draft) void invoke('models.cancelAntigravityLogin', { connectionId: draft.id }).catch(() => {});
  });

  const onWindowFocus = () => {
    const draft = connection();
    if (draft && waiting() && !pollingInFlight) {
      clearTimeout(retry);
      pollLogin(draft.id, activeAttempt, 60);
    }
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('focus', onWindowFocus);
    onCleanup(() => window.removeEventListener('focus', onWindowFocus));
  }

  function useLocal() {
    setStatus('');
    setLoginError(undefined);
    setValidationUrl(undefined);
    void action.execute(
      async () => {
        try {
          const info = await invoke<LocalAntigravityInfo>('models.localAntigravity');
          if (!info.available) throw new HostFailure('MODEL_LOCAL_ACCOUNT_MISSING');
          await runtime.prepare();
          return await invoke<ModelConnection>('models.connectLocalAntigravity', { poolMode: poolMode() });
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
    if (generation !== attempt || pollingInFlight) return;
    pollingInFlight = true;
    void invoke<AntigravityCompleteResult>('models.completeAntigravityLogin', {
      connectionId: id,
      poolMode: poolMode(),
    })
      .then((result) => {
        pollingInFlight = false;
        if (generation !== attempt) return;
        if (result.ready) {
          refreshHostViews();
          props.onConnected?.(id);
          props.onClose();
          return;
        }
        if (result.phase === 'failed') {
          setWaiting(undefined);
          setValidationUrl(result.validationUrl);
          setLoginError(result.error ? new HostFailure(result.error) : undefined);
          setStatus(result.detail || t('desktop.settingsModels.couldNotVerifyAntigravitySign'));
          return;
        }
        if (result.phase === 'cancelled') {
          setWaiting(undefined);
          return;
        }
        if (result.phase === 'verifying') {
          setWaiting((prev) => (prev ? { ...prev, verifying: true } : prev));
        }
        if (remaining > 0) {
          retry = setTimeout(() => pollLogin(id, attempt, remaining - 1), 1_500);
        } else {
          setWaiting(undefined);
          setStatus(t('desktop.settingsModels.signInHasNotFinished'));
        }
      })
      .catch((err) => {
        pollingInFlight = false;
        if (generation === attempt) {
          setWaiting(undefined);
          setLoginError(err);
          setStatus(t('desktop.settingsModels.couldNotVerifyAntigravitySign'));
        }
      });
  }

  function signIn(mode: WaitingMode = 'browser') {
    clearTimeout(retry);
    pollingInFlight = false;
    setStatus('');
    setLoginError(undefined);
    setValidationUrl(undefined);
    setAuthCode('');
    setCopied(false);
    setWaiting(undefined);
    const attempt = ++generation;
    activeAttempt = attempt;
    void action.execute(async () => {
      await runtime.prepare();
      if (generation !== attempt) return;
      let draft = connection();
      if (!draft) {
        draft = await invoke<ModelConnection>('models.prepareAntigravityLogin', { poolMode: poolMode() });
        if (generation !== attempt) return;
        setConnection(draft);
      }
      const login = await invoke<{ authUrl?: string; completed?: boolean; mode?: WaitingMode }>('models.login', {
        connectionId: draft.id,
        mode,
      });
      if (generation !== attempt) return;
      setPendingAction(undefined);
      if (login.completed) {
        pollLogin(draft.id, attempt, 5);
        return;
      }
      if (login.authUrl) {
        const effectiveMode: WaitingMode = login.mode === 'code' || mode === 'code' ? 'code' : 'browser';
        setWaiting({ url: login.authUrl, mode: effectiveMode });
        pollLogin(draft.id, attempt, 180);
        await invoke('links.open', { url: login.authUrl });
      } else {
        pollLogin(draft.id, attempt, 180);
      }
    });
  }

  function submitCode() {
    const draft = connection();
    const trimmed = authCode().trim();
    if (!draft || !trimmed) return;
    setStatus('');
    setLoginError(undefined);
    void codeAction.execute(
      () => invoke('models.submitAntigravityCode', { connectionId: draft.id, code: trimmed }),
      () => {
        setWaiting((prev) => (prev ? { ...prev, verifying: true } : prev));
        clearTimeout(retry);
        pollLogin(draft.id, activeAttempt, 60);
      },
    );
  }

  function cancelLogin() {
    generation++;
    clearTimeout(retry);
    pollingInFlight = false;
    setWaiting(undefined);
    setAuthCode('');
    setStatus('');
    setLoginError(undefined);
    setValidationUrl(undefined);
    const draft = connection();
    if (draft) void invoke('models.cancelAntigravityLogin', { connectionId: draft.id }).catch(() => {});
  }

  function chooseSubscription(kind: PendingSubscriptionAction) {
    setStatus('');
    setLoginError(undefined);
    setValidationUrl(undefined);
    if (local.data()?.hasExistingPoolPeers) {
      setPendingAction(kind);
      return;
    }
    if (kind === 'local') useLocal();
    else signIn('browser');
  }

  function confirmPlacement() {
    const kind = pendingAction();
    if (kind === 'local') useLocal();
    else if (kind === 'browser') signIn('browser');
  }

  const localReady = () => local.data()?.available === true;

  return (
    <Show
      when={!apiKeyMode()}
      fallback={
        <div class="provider-connect">
          <div class="guidance-note">
            <span class="status-chip">{t('desktop.settingsModels.geminiApiKeyAntigravityAcp')}</span>
            <p class="muted">{t('desktop.settingsModels.yourGeminiApiKeyIs')}</p>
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
            onSuccess={(saved) => {
              const id = (saved as ModelConnection | undefined)?.id;
              if (id) props.onConnected?.(id);
              props.onClose();
            }}
          >
            <Field label={t('desktop.base.name')} required value={apiName()} onInput={setApiName} />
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
              {t('desktop.settingsModels.otherAntigravitySignInOptions')}
            </Action>
          </div>
        </div>
      }
    >
      <div class="provider-connect">
        <Switch>
          <Match when={waiting()}>
            {(state) => (
              <div class="provider-login-panel" role="status">
                <div class="provider-login-head">
                  <strong>
                    {state().verifying
                      ? t('desktop.settingsModels.antigravityVerifyingSignIn')
                      : t('desktop.settingsModels.waitingForBrowserSignIn')}
                  </strong>
                  <span class="status-chip picked">{t('desktop.flows.inProgress')}</span>
                </div>
                <p class="muted">
                  {state().mode === 'code'
                    ? t('desktop.settingsModels.antigravityPasteCodeHint')
                    : t('desktop.settingsModels.finishGoogleAuthorizationInYour')}
                </p>
                <Show when={state().mode === 'code'}>
                  <div class="provider-code-entry">
                    <Field
                      label={t('desktop.settingsModels.antigravityAuthCodeLabel')}
                      value={authCode()}
                      placeholder="4/0A..."
                      onInput={setAuthCode}
                    />
                    <Action primary disabled={!authCode().trim() || codeAction.pending()} onClick={submitCode}>
                      {t('desktop.settingsModels.antigravitySubmitCode')}
                    </Action>
                  </div>
                </Show>
                <div class="actions">
                  <Action
                    primary={state().mode !== 'code'}
                    disabled={action.pending()}
                    onClick={() => void action.execute(() => invoke('links.open', { url: state().url }))}
                  >
                    {t('desktop.settingsModels.reopenSignInPage')}
                  </Action>
                  <Action
                    icon="copy"
                    disabled={action.pending()}
                    onClick={() =>
                      void navigator.clipboard.writeText(state().url).then(
                        () => setCopied(true),
                        () => {},
                      )
                    }
                  >
                    {copied() ? t('common.action.copied') : t('desktop.settingsModels.copyLoginLink')}
                  </Action>
                  <Show when={state().mode === 'browser'}>
                    <Action disabled={action.pending()} onClick={() => signIn('code')}>
                      {t('desktop.settingsModels.antigravityPasteCodeOption')}
                    </Action>
                  </Show>
                  <Action disabled={action.pending()} onClick={() => signIn(state().mode)}>
                    {t('desktop.settingsModels.startANewSignIn')}
                  </Action>
                  <Action disabled={action.pending()} onClick={cancelLogin}>
                    {t('common.action.cancel')}
                  </Action>
                </div>
                <ErrorNotice error={codeAction.error()} showCode={false} />
              </div>
            )}
          </Match>

          <Match when={pendingAction()}>
            {(kind) => (
              <SubscriptionPlacementPicker
                vendor={local.data()?.existingPoolName ?? 'Antigravity'}
                value={poolMode()}
                onChange={setPoolMode}
                pending={action.pending() || runtime.pending()}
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
                    {t('desktop.settingsModels.useExistingAntigravitySignIn')}
                    <Show when={localReady()}>
                      <span class="status-chip picked">{t('desktop.settingsModels.detected')}</span>
                    </Show>
                  </strong>
                  <span class="muted">
                    {localReady()
                      ? local.data()?.label
                        ? `${t('desktop.settingsModels.reuse')} · ${local.data()?.label}`
                        : t('desktop.settingsModels.reuseTheAntigravityGoogleLogin')
                      : t('desktop.settingsModels.autoDetectLocalAntigravityCli')}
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
                  <strong>{t('desktop.settingsModels.signInWithGoogle')}</strong>
                  <span class="muted">{t('desktop.settingsModels.signInWithGoogleIn')}</span>
                </span>
                <Icon name="next" />
              </button>

              <button
                type="button"
                class="connect-option"
                disabled={action.pending()}
                onClick={() => setApiKeyMode(true)}
              >
                <span class="item-mark">
                  <Icon name="key" />
                </span>
                <span class="connect-option-copy">
                  <strong>{t('desktop.settingsModels.useAGeminiApiKey')}</strong>
                  <span class="muted">{t('desktop.settingsModels.connectAntigravityAcpWithYour')}</span>
                </span>
                <Icon name="next" />
              </button>
            </div>
          </Match>
        </Switch>

        <Show when={validationUrl()}>
          {(url) => (
            <div class="actions">
              <Action primary onClick={() => void action.execute(() => invoke('links.open', { url: url() }))}>
                {t('desktop.settingsModels.antigravityOpenVerification')}
              </Action>
            </div>
          )}
        </Show>

        <Show when={status()}>
          <p class="muted" role="status">
            {status()}
          </p>
        </Show>
        <Show when={runtime.pending()}>
          <RuntimeProgress status={runtime.status()} onCancel={runtime.cancel} />
        </Show>
        <ErrorNotice error={action.error() ?? loginError()} showCode={false} />
      </div>
    </Show>
  );
}
