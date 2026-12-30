import { normalizeLocale, SUPPORTED_LOCALES } from '@tidehand/i18n';
import { createEffect, createSignal, createMemo, Show, Switch, Match, onCleanup, untrack } from 'solid-js';
import { localizeBotTemplates } from '../../../shared/bot-templates';
import {
  buildHeuristicBlueprint,
  firstIntent,
  type FirstIntent,
  isWeeklyReport,
  type FirstTaskModel,
  type FirstTaskReceipt,
  type OnboardingBlueprint,
  type OnboardingPlanResult,
  type OnboardingReadinessSnapshot,
} from '../../../shared/onboarding';
import { ClaspTideMark } from '../../app/HostSwitcher';
import { createHostQuery, HostFailure, invoke, refreshHostViews } from '../../app/host';
import { go } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { ErrorNotice } from '../../ui/live';
import { AnchoredMenuPortal } from '../../ui/AnchoredMenuPortal';
import { SelectMenu } from '../../ui/SelectMenu';
import { toast } from '../../ui/toast';
import { BlueprintPreviewCard } from './BlueprintPreviewCard';
import { Coast } from './Coast';
import { FirstModelPanel } from './FirstModelPanel';
import {
  initialDraft,
  saveDraft,
  savedDraft,
  savedDraftIntent,
  rememberWindowDraft,
  finishIntro,
  beginFirstConversation,
} from './first-visit';
import { clearParkedOnboardingDraft, parkOnboardingDraft } from './onboarding-draft-store';
import { commitReviewedBlueprint, reviewBlueprint } from './review-blueprint';
import './first-visit.css';

export function FirstVisit(props: {
  onNew: (kind: 'newGuided' | 'newBot' | 'newFlow') => void;
  onConnectHost?: () => void;
  resumeSaved?: boolean;
  onFinish?: () => void;
}) {
  const { language, setLanguage, t } = usePreferences();
  const lang = () => normalizeLocale(language());
  const [probeRefresh, reprobe] = createSignal(0);
  const probe = createHostQuery<OnboardingReadinessSnapshot>('onboarding.probe', () => ({
    language: lang(),
    refresh: probeRefresh() > 0,
    generation: probeRefresh(),
  }));
  const models = createHostQuery<FirstTaskModel[]>('onboarding.taskModels', () => ({}), true);
  const [selected, setSelected] = createSignal<FirstTaskModel>();
  const [selectedSeenInList, setSelectedSeenInList] = createSignal(false);
  createEffect(
    () => ({ picked: selected(), list: models.data() }),
    ({ picked, list }) => {
      if (!picked) {
        setSelectedSeenInList(false);
        return;
      }
      if (!list) return;
      const exact = list.find(
        (m) =>
          m.connectionId === picked.connectionId &&
          m.modelId === picked.modelId &&
          m.identityEpoch === picked.identityEpoch,
      );
      if (exact) {
        setSelectedSeenInList(true);
      } else if (untrack(selectedSeenInList) || list.some((m) => m.connectionId === picked.connectionId)) {
        setSelected(undefined);
        setSelectedSeenInList(false);
      }
    },
  );
  const model = createMemo(() => {
    const list = models.data();
    const picked = selected();
    if (picked) {
      if (!list) return picked;
      const exact = list.find(
        (m) =>
          m.connectionId === picked.connectionId &&
          m.modelId === picked.modelId &&
          m.identityEpoch === picked.identityEpoch,
      );
      if (exact) return exact;
      if (selectedSeenInList() || list.some((m) => m.connectionId === picked.connectionId)) {
        return list.find((m) => m.isDefault);
      }
      return picked;
    }
    return list?.find((m) => m.isDefault);
  });
  const draftText = props.resumeSaved ? savedDraft() : initialDraft();
  const [prompt, setPrompt] = createSignal(draftText);
  const [stored, setStored] = createSignal(savedDraft());
  const [manual, setManual] = createSignal<FirstIntent | undefined>(
    draftText && draftText === savedDraft() ? savedDraftIntent() : undefined,
  );
  const intent = createMemo(() => manual() ?? firstIntent(prompt()));
  const [screen, changeScreen] = createSignal<'entry' | 'sample' | 'connect' | 'submit' | 'preview'>('entry');
  const [busy, setBusy] = createSignal<'sending' | 'planning' | 'saving'>();
  const [error, setError] = createSignal<unknown>();
  const [blueprint, setBlueprint] = createSignal<OnboardingBlueprint>();
  const [reason, setReason] = createSignal<OnboardingPlanResult['fallbackReason']>();
  const [quiet, setQuiet] = createSignal(Boolean(draftText));
  const [addMenuOpen, setAddMenuOpen] = createSignal(false);
  let addTriggerRef: HTMLButtonElement | undefined;
  const sendInfo = () =>
    t('desktop.onboarding.firstSendInfo', {
      name: localizeBotTemplates(lang()).find((item) => item.id === 'general-partner')!.name,
    });
  let stage!: HTMLDivElement;
  let move: Animation | undefined;
  function setScreen(next: ReturnType<typeof screen>) {
    const coast = stage.querySelector<HTMLElement>('.first-coast');
    const before = coast?.getBoundingClientRect();
    move?.cancel();
    changeScreen(next);
    requestAnimationFrame(() => {
      if (!active || screen() !== next) return;
      if (next !== 'entry') {
        stage.closest('.page-scroll')?.scrollTo(0, 0);
        stage
          .querySelector<HTMLButtonElement>('.first-step button,.onboarding-back-link')
          ?.focus({ preventScroll: true });
      }
      if (
        !coast ||
        !before?.width ||
        document.documentElement.dataset.motion === 'reduce' ||
        matchMedia('(prefers-reduced-motion: reduce)').matches
      )
        return;
      const after = coast.getBoundingClientRect();
      if (!after.width) return;
      const styles = getComputedStyle(coast);
      move = coast.animate(
        [
          {
            transformOrigin: 'center top',
            transform: `translateY(${before.top - after.top}px) scale(${before.width / after.width})`,
          },
          { transformOrigin: 'center top', transform: 'none' },
        ],
        {
          duration: parseFloat(styles.getPropertyValue('--motion-base')),
          easing: styles.getPropertyValue('--ease-move').trim() || 'ease-out',
        },
      );
    });
  }
  let input: HTMLTextAreaElement | undefined;
  let receiptKey = crypto.randomUUID();
  let planGen = 0;
  let active = true;
  onCleanup(() => {
    active = false;
    planGen++;
    move?.cancel();
  });
  function update(value: string) {
    if (value !== prompt()) receiptKey = crypto.randomUUID();
    move?.cancel();
    setPrompt(value);
    rememberWindowDraft(value);
    setQuiet(true);
    if (!value) setManual(undefined);
    setError(undefined);
  }
  function back() {
    setScreen('entry');
    setBlueprint(undefined);
    setError(undefined);
    requestAnimationFrame(() => {
      if (active) input?.focus({ preventScroll: true });
    });
  }
  function store(value: string) {
    if (!saveDraft(value, intent())) {
      toast.error(t('desktop.onboarding.firstSaveError'));
      return;
    }
    if (!value) rememberWindowDraft(undefined);
    setStored(value);
    if (value) toast.info(t('desktop.onboarding.firstSaved'));
    back();
  }
  function preview(result: OnboardingPlanResult) {
    setReason(result.fallbackReason);
    setBlueprint(reviewBlueprint(result.blueprint));
    setScreen('preview');
  }
  function saveOffline() {
    const kind = intent();
    if (kind === 'once') store(prompt());
    else
      preview({
        blueprint: buildHeuristicBlueprint(prompt().trim(), lang(), kind),
        fallbackReason: 'no_model',
        durationMs: 0,
      });
  }
  function open(route: string, committedPrompt?: string) {
    if (!active) {
      refreshHostViews();
      return;
    }
    if (stored() && committedPrompt && stored().trim() === committedPrompt.trim() && savedDraft() === stored()) {
      if (saveDraft('')) setStored('');
      else toast.error(t('desktop.onboarding.firstSaveError'));
    }
    clearParkedOnboardingDraft();
    rememberWindowDraft(undefined);
    finishIntro();
    go(route);
    props.onFinish?.();
    refreshHostViews();
  }
  function cancelPlanning() {
    if (busy() !== 'planning') return;
    planGen++;
    setBusy(undefined);
    setError(undefined);
    requestAnimationFrame(() => {
      if (active) input?.focus({ preventScroll: true });
    });
  }
  async function submit(source?: FirstTaskModel, instruction?: string) {
    const text = prompt().trim();
    if (!text || busy() || !active) return;
    setError(undefined);
    if (!source) {
      setScreen('submit');
      return;
    }
    const { connectionId, modelId, identityEpoch } = source;
    const selection = { connectionId, modelId, identityEpoch };
    const kind = blueprint()?.recommendedKind ?? intent();
    const gen = kind === 'once' ? planGen : ++planGen;
    setSelected(source);
    setBusy(kind === 'once' ? 'sending' : 'planning');
    try {
      if (kind === 'once') {
        const receipt = await invoke<FirstTaskReceipt>('onboarding.startTask', {
          prompt: text,
          ...selection,
          language: lang(),
          requestId: receiptKey,
        });
        if (!active) {
          refreshHostViews();
          return;
        }
        beginFirstConversation(receipt, isWeeklyReport(text));
        open('bots/' + receipt.botId + '/' + receipt.sessionId, text);
      } else {
        const result = await invoke<OnboardingPlanResult>('onboarding.planBlueprint', {
          prompt: text,
          preferredKind: kind,
          ...selection,
          language: lang(),
          ...(instruction ? { instruction, refineFrom: blueprint() } : {}),
        });
        if (active && gen === planGen) preview(result);
      }
    } catch (err) {
      if (active && (kind === 'once' || gen === planGen)) {
        setError(err);
        if (err instanceof HostFailure && err.code === 'MODEL_SELECTION_REQUIRED') {
          setSelected(undefined);
          setSelectedSeenInList(false);
        }
        models.refresh();
      }
    } finally {
      if (active && (kind === 'once' || gen === planGen)) setBusy(undefined);
    }
  }
  async function commit(run: boolean) {
    const draft = blueprint();
    if (!draft || busy()) return;
    setBusy('saving');
    setError(undefined);
    try {
      const result = await commitReviewedBlueprint(draft, run, reason() === 'no_model' || !model(), t, model());
      if (!active) {
        refreshHostViews();
        return;
      }
      open(result.targetRoute, prompt().trim());
    } catch (err) {
      if (active) {
        setError(err);
        if (err instanceof HostFailure && err.code === 'MODEL_SELECTION_REQUIRED') {
          setSelected(undefined);
          setSelectedSeenInList(false);
        }
        models.refresh();
      }
    } finally {
      if (active) setBusy(undefined);
    }
  }
  function pick(choice: FirstTaskModel, send: boolean) {
    if (!active || busy()) return;
    if (model()?.connectionId !== choice.connectionId || model()?.modelId !== choice.modelId)
      receiptKey = crypto.randomUUID();
    setSelectedSeenInList(false);
    setSelected(choice);
    back();
    if (send) void submit(choice);
  }
  function onKey(event: KeyboardEvent) {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      if (!event.repeat) void submit(model());
    }
  }
  return (
    <section
      class={['first-visit first-opening', { 'first-quiet': quiet(), 'first-coast-small': screen() !== 'entry' }]}
    >
      <header class="first-header">
        <span class="first-brand">
          <ClaspTideMark />
          {t('desktop.base.app')}
        </span>
        <button
          type="button"
          class="first-link"
          onClick={() => setLanguage(SUPPORTED_LOCALES.find((l) => l !== lang()) ?? lang())}
          disabled={Boolean(busy())}
        >
          <Icon name="globe" size="sm" />
          {t('desktop.onboarding.firstLanguage')}
        </button>
        <button type="button" class="first-link" disabled={Boolean(busy())} onClick={props.onConnectHost}>
          <Icon name="monitor" size="sm" />
          {t('desktop.onboarding.firstHost')}
        </button>
      </header>
      <div class="first-stage" ref={stage}>
        <Coast />
        <div class="first-content">
          <Switch>
            <Match when={screen() === 'sample'}>
              <div class="first-sample first-step">
                <button type="button" class="first-link" onClick={back}>
                  <Icon name="back" size="sm" />
                  {t('common.action.back')}
                </button>
                <h2>{t('desktop.onboarding.sampleTitle')}</h2>
                <p>{t('desktop.onboarding.sampleNotes')}</p>
                <div class="first-report">
                  <strong>{t('desktop.onboarding.sampleWeek')}</strong>
                  <div>{t('desktop.onboarding.sampleDone')}</div>
                  <strong>{t('desktop.onboarding.sampleNext')}</strong>
                  <div>{t('desktop.onboarding.samplePlan')}</div>
                </div>
                <div class="first-row">
                  <small>{t('desktop.onboarding.sampleLocal')}</small>
                  <button type="button" class="first-link" onClick={back}>
                    {t('desktop.onboarding.sampleEdit')}
                  </button>
                  <button
                    type="button"
                    class="first-primary"
                    onClick={() => {
                      update(t('desktop.onboarding.samplePrompt'));
                      setManual('once');
                      back();
                    }}
                  >
                    {t('desktop.onboarding.sampleTry')}
                  </button>
                </div>
              </div>
            </Match>
            <Match when={screen() === 'connect' || screen() === 'submit'}>
              <FirstModelPanel
                probe={probe.data()}
                probeError={probe.error() ?? models.error()}
                models={models.data() ?? []}
                intent={intent()}
                prompt={screen() === 'submit' ? prompt().trim() : undefined}
                sendInfo={sendInfo()}
                onRefresh={() => {
                  models.refresh();
                  reprobe((v) => v + 1);
                }}
                onBeforeDetourToSettings={() => {
                  const text = prompt().trim();
                  const currentIntent = intent();
                  if (text)
                    parkOnboardingDraft({
                      prompt: text,
                      preferredKind: currentIntent === 'once' ? 'auto' : currentIntent,
                    });
                }}
                onSelect={pick}
                onBack={back}
                onSave={saveOffline}
              />
            </Match>
            <Match when={screen() === 'preview' && blueprint()}>
              {(draft) => (
                <BlueprintPreviewCard
                  blueprint={draft()}
                  fallbackReason={reason()}
                  hasModel={Boolean(model()) && reason() !== 'no_model'}
                  error={error()}
                  refining={busy() === 'planning'}
                  committing={busy() === 'saving'}
                  onChange={setBlueprint}
                  onCommit={(run) => void commit(run)}
                  onRefine={(instruction) => void submit(model(), instruction)}
                  onBack={back}
                />
              )}
            </Match>
            <Match when={screen() === 'entry'}>
              <h1>{t('desktop.onboarding.firstTitle')}</h1>
              <div class="first-dock">
                <textarea
                  ref={(el) => {
                    input = el;
                    requestAnimationFrame(() => {
                      if (active && el.isConnected && !document.querySelector('dialog[open]'))
                        el.focus({ preventScroll: true });
                    });
                  }}
                  aria-label={t('desktop.onboarding.firstTitle')}
                  rows={2}
                  maxlength={2000}
                  value={prompt()}
                  readonly={Boolean(busy())}
                  placeholder={t('desktop.onboarding.firstPlaceholder')}
                  onInput={(e) => update(e.currentTarget.value)}
                  onKeyDown={onKey}
                />
                <div class="first-row">
                  <div class="first-tools">
                    <button
                      ref={addTriggerRef}
                      type="button"
                      class="first-add"
                      aria-label={t('desktop.onboarding.firstOther')}
                      aria-haspopup="menu"
                      aria-expanded={addMenuOpen() ? 'true' : 'false'}
                      title={t('desktop.onboarding.firstOther')}
                      disabled={Boolean(busy())}
                      onClick={() => setAddMenuOpen((open) => !open)}
                    >
                      <Icon name="plus" size="sm" />
                    </button>
                    <AnchoredMenuPortal
                      open={addMenuOpen()}
                      anchorEl={addTriggerRef}
                      class="select-menu-popover first-add-menu"
                      role="menu"
                      ariaLabel={t('desktop.onboarding.firstOther')}
                      onClose={() => setAddMenuOpen(false)}
                    >
                      {(
                        [
                          ['once', t('desktop.onboarding.firstOnce')],
                          ['bot', t('desktop.onboarding.firstMakeBot')],
                          ['flow', t('desktop.onboarding.firstMakeFlow')],
                          ['newGuided', t('desktop.onboarding.templatePickerLabel')],
                          ['newBot', t('desktop.onboarding.manualNewBot')],
                          ['newFlow', t('desktop.onboarding.manualNewFlow')],
                        ] as const
                      ).map(([action, label]) => (
                        <button
                          type="button"
                          role="menuitem"
                          class="select-menu-option"
                          onClick={() => {
                            setAddMenuOpen(false);
                            if (action === 'newGuided' || action === 'newBot' || action === 'newFlow')
                              props.onNew(action);
                            else setManual(action);
                          }}
                        >
                          <span class="select-menu-option-label">{label}</span>
                        </button>
                      ))}
                    </AnchoredMenuPortal>
                    <button
                      type="button"
                      class="first-link first-picker"
                      disabled={Boolean(busy())}
                      onClick={() => setScreen('connect')}
                    >
                      <span>{model()?.label ?? t('desktop.onboarding.firstConnect')}</span>
                      <Icon name="down" size="xs" />
                    </button>
                    <Show when={manual() || intent() !== 'once'}>
                      <SelectMenu
                        variant="ghost"
                        class="first-intent"
                        ariaLabel={t('desktop.onboarding.firstOther')}
                        disabled={Boolean(busy())}
                        value={intent()}
                        options={[
                          { value: 'once', label: t('desktop.onboarding.firstOnce') },
                          { value: 'bot', label: t('desktop.onboarding.firstMakeBot') },
                          { value: 'flow', label: t('desktop.onboarding.firstMakeFlow') },
                        ]}
                        onChange={(value) => setManual(value as FirstIntent)}
                      />
                    </Show>
                  </div>
                  <Show when={busy() === 'planning'}>
                    <button type="button" class="first-link" onClick={cancelPlanning}>
                      {t('common.action.cancel')}
                    </button>
                  </Show>
                  <button
                    aria-busy={busy() ? 'true' : 'false'}
                    class="first-primary"
                    type="button"
                    disabled={!prompt().trim() || Boolean(busy())}
                    onClick={() => void submit(model())}
                  >
                    {busy() === 'planning'
                      ? t('desktop.onboarding.planning')
                      : busy() === 'sending'
                        ? t('desktop.onboarding.firstSending')
                        : !model()
                          ? t('common.action.continue')
                          : intent() === 'once'
                            ? t('desktop.onboarding.firstSend')
                            : t('desktop.onboarding.generatePlan')}
                  </button>
                </div>
              </div>
              <ErrorNotice error={error()} />
              <Show when={model()?.unverified}>
                <p class="first-hint">{t('desktop.onboarding.firstUnverified')}</p>
              </Show>
              <Show when={model() && intent() === 'once' && prompt().trim()}>
                <p class="first-hint">{sendInfo()}</p>
              </Show>
              <div class="first-extras">
                <button type="button" class="first-link" disabled={Boolean(busy())} onClick={() => setScreen('sample')}>
                  {t('desktop.onboarding.firstExample')}
                  <Icon name="next" size="xs" />
                </button>
                <Show when={model() && prompt().trim() && prompt() !== stored()}>
                  <button type="button" class="first-link" disabled={Boolean(busy())} onClick={() => store(prompt())}>
                    {t('desktop.onboarding.firstSave')}
                  </button>
                </Show>
                <Show when={stored() && prompt().trim() !== stored().trim()}>
                  <button
                    type="button"
                    class="first-link"
                    disabled={Boolean(busy())}
                    onClick={() => {
                      setManual(savedDraftIntent());
                      update(stored());
                    }}
                  >
                    {t('desktop.onboarding.firstRestore')}
                  </button>
                </Show>
                <Show when={stored()}>
                  <button type="button" class="first-link" disabled={Boolean(busy())} onClick={() => store('')}>
                    {t('desktop.onboarding.firstClear')}
                  </button>
                </Show>
              </div>
            </Match>
          </Switch>
        </div>
      </div>
    </section>
  );
}
