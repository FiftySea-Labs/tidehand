import { createSignal, For, Show, onCleanup, untrack } from 'solid-js';
import {
  isNonChatModelId,
  pickPreferredChatModel,
  type ColdStartModelCandidate,
  type FirstIntent,
  type FirstTaskModel,
  type OnboardingReadinessSnapshot,
} from '../../../shared/onboarding';
import { invoke, refreshHostViews } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { ErrorNotice } from '../../ui/live';
import { createRuntimePreparation, RuntimeProgress } from '../settings/RuntimePreparation';
import { connectLocalCandidate, QuickModelConnectBar } from './QuickModelConnectBar';
import { FirstApiKey } from './FirstApiKey';

type PrimaryTarget = 'free' | ColdStartModelCandidate;

function localServerModelSummary(candidate: ColdStartModelCandidate | undefined) {
  if (candidate?.kind !== 'local_server' || !Array.isArray(candidate.detail?.models)) return undefined;
  const raw = candidate.detail.models as Array<{ modelId?: unknown; name?: unknown }>;
  const valid = raw.filter(
    (m): m is { modelId: string; name?: string } => typeof m?.modelId === 'string' && m.modelId.trim().length > 0,
  );
  if (valid.length === 0) return undefined;
  const sorted = [...valid].sort((a, b) => a.modelId.localeCompare(b.modelId, 'en'));
  const picked = pickPreferredChatModel(sorted);
  if (!picked) return undefined;
  const chatCount = sorted.filter((m) => !isNonChatModelId(m.modelId)).length;
  return {
    modelName: typeof picked.name === 'string' && picked.name.trim() ? picked.name : picked.modelId,
    chatCount: chatCount > 0 ? chatCount : sorted.length,
  };
}

function candidateTitle(candidate: ColdStartModelCandidate) {
  const summary = localServerModelSummary(candidate);
  return summary ? `${candidate.label} · ${summary.modelName}` : candidate.label;
}

export function FirstModelPanel(props: {
  probe?: OnboardingReadinessSnapshot;
  probeError?: unknown;
  models: FirstTaskModel[];
  prompt?: string;
  intent: FirstIntent;
  sendInfo: string;
  onSelect: (model: FirstTaskModel, submit: boolean) => void;
  onBack: () => void;
  onRefresh: () => void;
  onSave: () => void;
  onBeforeDetourToSettings?: () => void;
}) {
  const { t } = usePreferences();
  const [section, setSection] = createSignal<'accounts' | 'other'>();
  const [pending, setPending] = createSignal(false);
  const [error, setError] = createSignal<unknown>();
  const [preferred, setPreferred] = createSignal<string>();
  const [attempt, setAttempt] = createSignal<PrimaryTarget>();
  const runtime = createRuntimePreparation('opencode');
  const pi = createRuntimePreparation('pi');
  const candidates = () => props.probe?.candidates ?? [];
  const local = () => candidates().filter((c) => c.tier === 'ready_local' && c.actionType === 'one_click_connect');
  const probePending = () => props.probe === undefined && !props.probeError;
  const primaryTarget = (): PrimaryTarget | undefined => {
    if (pending()) return attempt() ?? 'free';
    const pref = preferred();
    if (pref === 'free') return 'free';
    if (pref !== undefined) {
      const matched = local().find((c) => c.id === pref);
      if (matched) return matched;
    }
    if (probePending()) return undefined;
    const ready = local();
    if (ready.length === 1) return ready[0];
    if (ready.length === 0) return 'free';
    return undefined;
  };
  const before = untrack(() => new Set(props.models.map((m) => m.connectionId)));
  let active = true;
  onCleanup(() => {
    active = false;
  });
  async function connected(id?: string, submit = false) {
    if (!active) return;
    try {
      const available = await invoke<FirstTaskModel[]>('onboarding.taskModels', {});
      if (!active) return;
      refreshHostViews();
      const matches = available.filter((m) => (id ? m.connectionId === id : !before.has(m.connectionId)));
      const model = matches.length === 1 ? matches[0] : undefined;
      if (!model) {
        if (id) setError('no-models');
        else setSection(undefined);
        return;
      }
      props.onSelect(model, submit && Boolean(id));
    } catch (err) {
      if (active) setError(err);
    }
  }
  function shouldAutoSubmit(target: PrimaryTarget): boolean {
    if (!props.prompt) return false;
    if (target !== 'free') {
      const summary = localServerModelSummary(target);
      if (summary && summary.chatCount > 1) return false;
    }
    return true;
  }
  async function enable(target: PrimaryTarget) {
    if (pending()) return;
    const candidate = target === 'free' ? undefined : target;
    setAttempt(target);
    setPending(true);
    setError(undefined);
    const submit = shouldAutoSubmit(target);
    try {
      if (!candidate) await runtime.prepare();
      if (!active) return;
      const saved = candidate
        ? await connectLocalCandidate(candidate, pi.prepare)
        : await invoke<{ id: string }>('models.connectFreeOpenCode', {});
      if (active) await connected(saved.id, submit);
    } catch (err) {
      if (active) setError(err);
    } finally {
      if (active) setPending(false);
    }
  }
  const actionLabel = (target: PrimaryTarget) => {
    if (pending()) return t('desktop.onboarding.connecting');
    const autoSend = shouldAutoSubmit(target);
    if (target !== 'free')
      return !autoSend
        ? t('desktop.onboarding.connectBtn')
        : props.intent === 'once'
          ? t('desktop.onboarding.firstUseSend')
          : t('desktop.onboarding.firstUsePlan');
    return !autoSend
      ? t('desktop.onboarding.firstConsentConnect')
      : props.intent === 'once'
        ? t('desktop.onboarding.firstConsentSend')
        : t('desktop.onboarding.firstConsentPlan');
  };
  function back() {
    if (section()) {
      setSection(undefined);
      setError(undefined);
    } else props.onBack();
  }
  return (
    <div class="first-model first-step">
      <div class="first-row">
        <button type="button" class="first-link" onClick={back}>
          <Icon name="back" size="sm" />
          {t('common.action.back')}
        </button>
        <button
          type="button"
          class="first-link"
          disabled={pending()}
          aria-label={t('desktop.onboarding.firstRefresh')}
          title={t('desktop.onboarding.firstRefresh')}
          onClick={() => {
            setError(undefined);
            props.onRefresh();
          }}
        >
          <Icon name="refresh" size="sm" />
        </button>
      </div>
      <h2>
        {section() === 'accounts'
          ? t('desktop.onboarding.firstSubscriptions')
          : section() === 'other'
            ? t('desktop.onboarding.firstKey')
            : t('desktop.onboarding.firstModelTitle')}
      </h2>
      <Show when={props.prompt}>
        <p class="first-excerpt">{props.prompt}</p>
      </Show>
      <Show when={error() === 'no-models'} fallback={<ErrorNotice error={error() ?? props.probeError} />}>
        <p role="alert">{t('desktop.onboarding.firstNoModels')}</p>
      </Show>
      <Show
        when={section()}
        fallback={
          <>
            <For each={props.models}>
              {(model) => (
                <button
                  class="first-option"
                  type="button"
                  disabled={pending()}
                  onClick={() => props.onSelect(model, false)}
                >
                  <Icon name="plug" size="sm" />
                  <span>{model.label}</span>
                  <Show when={model.unverified}>
                    <small>{t('desktop.onboarding.firstUnverified')}</small>
                  </Show>
                  <Icon name="next" size="sm" />
                </button>
              )}
            </For>
            <Show
              when={primaryTarget()}
              fallback={
                <Show
                  when={!probePending()}
                  fallback={
                    <p role="status" class="first-detect-status">
                      {t('desktop.onboarding.firstDetect')}
                    </p>
                  }
                >
                  <Show when={local().length > 1}>
                    <p role="status" class="first-detect-status">
                      {t('desktop.onboarding.firstPickLocal')}
                    </p>
                  </Show>
                </Show>
              }
            >
              {(target) => {
                const chosen = () => target();
                const candidate = () => {
                  const current = chosen();
                  return current === 'free' ? undefined : current;
                };
                return (
                  <div class="first-recommended">
                    <div class="first-row">
                      <strong>{candidate() ? candidateTitle(candidate()!) : t('desktop.onboarding.firstFree')}</strong>
                      <button
                        class="first-primary"
                        aria-busy={pending() ? 'true' : 'false'}
                        type="button"
                        disabled={pending()}
                        onClick={() => {
                          const snapshot = chosen();
                          void enable(snapshot);
                        }}
                      >
                        {actionLabel(chosen())}
                      </button>
                    </div>
                    <p>
                      {candidate()
                        ? candidate()!.kind === 'local_server'
                          ? t('desktop.onboarding.firstLocal')
                          : t('desktop.onboarding.firstCloud')
                        : t('desktop.onboarding.freeData')}
                    </p>
                    <Show when={shouldAutoSubmit(chosen()) && props.intent === 'once'}>
                      <p>{props.sendInfo}</p>
                    </Show>
                    <Show when={pi.pending()}>
                      <RuntimeProgress status={pi.status()} onCancel={props.onBack} />
                    </Show>
                    <Show when={runtime.pending()}>
                      <RuntimeProgress status={runtime.status()} onCancel={props.onBack} />
                    </Show>
                  </div>
                );
              }}
            </Show>
            <For
              each={local().filter((c) => {
                const current = primaryTarget();
                return current === 'free' || current?.id !== c.id;
              })}
            >
              {(item) => (
                <button
                  class="first-option"
                  type="button"
                  disabled={pending()}
                  onClick={() => {
                    setError(undefined);
                    setPreferred(item.id);
                  }}
                >
                  <Icon name="plug" size="sm" />
                  <span>{candidateTitle(item)}</span>
                  <Icon name="next" size="sm" />
                </button>
              )}
            </For>
            <Show when={primaryTarget() !== 'free'}>
              <button
                class="first-option"
                type="button"
                disabled={pending()}
                onClick={() => {
                  setError(undefined);
                  setPreferred('free');
                }}
              >
                <Icon name="plug" size="sm" />
                <span>{t('desktop.onboarding.firstTrial')}</span>
                <Icon name="next" size="sm" />
              </button>
            </Show>
            <button type="button" class="first-option" disabled={pending()} onClick={() => setSection('accounts')}>
              <Icon name="user" size="sm" />
              <span>{t('desktop.onboarding.firstSubscriptions')}</span>
              <Icon name="next" size="sm" />
            </button>
            <button type="button" class="first-option" disabled={pending()} onClick={() => setSection('other')}>
              <Icon name="key" size="sm" />
              <span>{t('desktop.onboarding.firstKeys')}</span>
              <Icon name="next" size="sm" />
            </button>
            <Show when={props.prompt}>
              <button type="button" class="first-link first-save" disabled={pending()} onClick={props.onSave}>
                {props.intent === 'once' ? t('desktop.onboarding.firstSave') : t('desktop.onboarding.firstPrep')}
              </button>
            </Show>
          </>
        }
      >
        {(current) => (
          <div class="first-choices">
            <Show when={current() === 'other'}>
              <FirstApiKey onConnected={(id) => void connected(id)} />
            </Show>
            <QuickModelConnectBar
              candidates={candidates()}
              section={current()}
              localImportCount={props.probe?.localImportCount ?? 0}
              localImportSources={props.probe?.localImportSources ?? []}
              onBeforeDetourToSettings={props.onBeforeDetourToSettings}
              onConnected={(id) => void connected(id)}
            />
          </div>
        )}
      </Show>
    </div>
  );
}
