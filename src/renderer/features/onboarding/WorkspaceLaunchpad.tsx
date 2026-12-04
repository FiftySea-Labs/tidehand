import { normalizeLocale, translateForShared, type SupportedLocale } from '@tidehand/i18n';
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import { localizeBotTemplates, type LocalizedBotTemplate } from '../../../shared/bot-templates';
import {
  blueprintFromBotTemplate,
  buildHeuristicBlueprint,
  type OnboardingBlueprint,
  type OnboardingCommitResult,
  type OnboardingEntityKind,
  type OnboardingPlanResult,
  type OnboardingReadinessSnapshot,
} from '../../../shared/onboarding';
import { createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { go } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Action, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { ErrorNotice } from '../../ui/live';
import { BlueprintPreviewCard } from './BlueprintPreviewCard';
import { clearParkedOnboardingDraft, getParkedOnboardingDraft, parkOnboardingDraft } from './onboarding-draft-store';
import { QuickModelConnectBar } from './QuickModelConnectBar';
import './onboarding.css';

interface LocalizedFlowTemplate {
  id: string;
  category: string;
  name: string;
  description: string;
  goal: string;
  steps: Array<{ id: string; instruction: string; required: boolean; kind: 'instruction' }>;
  inputFields?: Array<{
    name: string;
    type: 'text' | 'textarea' | 'select' | 'number' | 'boolean' | 'directory';
    required: boolean;
    placeholder?: string;
    options?: string[];
  }>;
  output: string;
  outputMode: 'markdown' | 'json' | 'table';
  completion: string;
  silentWhenNoUpdate?: boolean;
  suggestedCron?: string;
}

type Stage = 'loading' | 'choice' | 'connect_panel' | 'composer' | 'planning' | 'preview';

export function WorkspaceLaunchpad(props: {
  desktop: boolean;
  remoteActive?: boolean;
  modalMode?: boolean;
  onNewManualBot: () => void;
  onNewManualFlow: () => void;
  onConnectRemoteHost?: () => void;
  onDone?: () => void;
}) {
  const { t, language } = usePreferences();
  const lang = (): SupportedLocale => normalizeLocale(language());

  const probe = createHostQuery<OnboardingReadinessSnapshot>(
    'onboarding.probe',
    () => (props.desktop ? { language: lang() } : undefined),
    true,
  );
  const flowTemplatesQuery = createHostQuery<{ bots: LocalizedBotTemplate[]; flows: LocalizedFlowTemplate[] }>(
    'onboarding.templates',
    () => (props.desktop ? { language: lang() } : undefined),
    true,
  );

  const botTemplates = createMemo(() => flowTemplatesQuery.data()?.bots ?? localizeBotTemplates(lang()));
  const featuredFlows = createMemo(() => (flowTemplatesQuery.data()?.flows ?? []).slice(0, 2));

  const readyCount = () => probe.data()?.modelReadiness.readyCount ?? 0;
  const hasModel = () => readyCount() > 0;
  const detectedLocalReadyCount = () => probe.data()?.modelReadiness.detectedLocalReadyCount ?? 0;

  const [prompt, setPrompt] = createSignal('');
  const [preferredKind, setPreferredKind] = createSignal<'auto' | OnboardingEntityKind>('auto');
  const [expandedConnect, setExpandedConnect] = createSignal(false);
  const [confirmFreeOpen, setConfirmFreeOpen] = createSignal(false);
  const [activatingFree, setActivatingFree] = createSignal(false);
  const [planning, setPlanning] = createSignal(false);
  const [refining, setRefining] = createSignal(false);
  const [committing, setCommitting] = createSignal(false);
  const [error, setError] = createSignal<unknown>(null);
  const [blueprint, setBlueprint] = createSignal<OnboardingBlueprint | null>(null);
  const [fallbackReason, setFallbackReason] = createSignal<OnboardingPlanResult['fallbackReason']>(undefined);
  const [autoResumeConsumed, setAutoResumeConsumed] = createSignal(false);

  const stage = createMemo<Stage>(() => {
    if (blueprint()) return 'preview';
    if (planning()) return 'planning';
    if (expandedConnect()) return 'connect_panel';
    if (!props.modalMode && !props.remoteActive && props.desktop && !probe.data()) {
      return 'loading';
    }
    if (!props.modalMode && !props.remoteActive && props.desktop && probe.data() && !hasModel()) {
      return 'choice';
    }
    return 'composer';
  });

  // Restore parked draft on initial mount and auto-resume once a model becomes ready.
  const initialParked = getParkedOnboardingDraft();
  if (initialParked) {
    setPrompt(initialParked.prompt);
    setPreferredKind(initialParked.preferredKind);
  }

  createEffect(
    () => ({ ready: hasModel(), expanded: expandedConnect() }),
    ({ ready, expanded }) => {
      if (ready && expanded) {
        setExpandedConnect(false);
      }
    },
  );

  createEffect(
    () => ({
      consumed: autoResumeConsumed(),
      parked: getParkedOnboardingDraft(),
      ready: hasModel(),
      hasBlueprint: Boolean(blueprint()),
      isPlanning: planning(),
    }),
    ({ consumed, parked, ready, hasBlueprint, isPlanning }) => {
      if (consumed || !parked || !ready || hasBlueprint || isPlanning) return;
      setAutoResumeConsumed(true);
      clearParkedOnboardingDraft();
      setPrompt(parked.prompt);
      setPreferredKind(parked.preferredKind);
      void runPlan(parked.prompt, parked.preferredKind);
    },
  );

  async function runPlan(textInput: string, kindChoice: 'auto' | OnboardingEntityKind) {
    const trimmed = textInput.trim();
    if (!trimmed) return;
    setError(null);

    if (!props.desktop) {
      setBlueprint(buildHeuristicBlueprint(trimmed, lang(), kindChoice));
      setFallbackReason('no_model');
      return;
    }

    setPlanning(true);
    try {
      const res = await invoke<OnboardingPlanResult>('onboarding.planBlueprint', {
        prompt: trimmed,
        preferredKind: kindChoice,
        language: lang(),
      });
      setBlueprint(res.blueprint);
      setFallbackReason(res.fallbackReason);
    } catch (err) {
      setBlueprint(buildHeuristicBlueprint(trimmed, lang(), kindChoice));
      setFallbackReason('model_error');
      setError(err);
    } finally {
      setPlanning(false);
    }
  }

  async function handleSubmitPrompt(event?: Event) {
    event?.preventDefault();
    const trimmed = prompt().trim();
    if (!trimmed || planning()) return;
    if (!hasModel() && !props.remoteActive && props.desktop) {
      parkOnboardingDraft({
        prompt: trimmed,
        preferredKind: preferredKind(),
        returnToModal: props.modalMode === true,
      });
      setExpandedConnect(true);
      return;
    }
    clearParkedOnboardingDraft();
    await runPlan(trimmed, preferredKind());
  }

  async function handleConfirmFreeStart() {
    if (activatingFree()) return;
    setActivatingFree(true);
    setError(null);
    try {
      await invoke('models.connectFreeOpenCode', {});
      setConfirmFreeOpen(false);
      setExpandedConnect(false);
      refreshHostViews();
      await probe.refresh();
      const pendingText = prompt().trim();
      if (pendingText) {
        clearParkedOnboardingDraft();
        await runPlan(pendingText, preferredKind());
      }
    } catch (err) {
      setError(err);
      setConfirmFreeOpen(false);
    } finally {
      setActivatingFree(false);
    }
  }

  async function handleModelConnected() {
    setExpandedConnect(false);
    await probe.refresh();
    const pendingText = prompt().trim();
    if (pendingText) {
      clearParkedOnboardingDraft();
      await runPlan(pendingText, preferredKind());
    }
  }

  function handleSelectBotTemplate(tpl: LocalizedBotTemplate) {
    setError(null);
    setFallbackReason(undefined);
    setBlueprint(blueprintFromBotTemplate(tpl, lang()));
  }

  function handleSelectFlowTemplate(tpl: LocalizedFlowTemplate) {
    setError(null);
    setFallbackReason(undefined);
    const tShared = translateForShared(lang());
    setBlueprint({
      recommendedKind: 'flow',
      kindReason: tShared('onboarding.heuristic.flowKindReason'),
      confidence: 'high',
      source: 'template',
      bot: {
        name: tpl.name,
        summary: tpl.description,
        role: tpl.goal,
        starterPrompts: [],
        permissionPolicy: 'workspace_auto',
        allowShell: false,
      },
      flow: {
        name: tpl.name,
        goal: tpl.goal,
        steps: tpl.steps.map((s, idx) => ({
          id: s.id || `s${idx + 1}`,
          title: tShared('onboarding.heuristic.stepLabel', { index: idx + 1 }),
          instruction: s.instruction,
          kind: 'instruction',
          required: s.required,
        })),
        inputFields: tpl.inputFields,
        output: tpl.output,
        outputMode: tpl.outputMode,
        completion: tpl.completion,
        silentWhenNoUpdate: tpl.silentWhenNoUpdate,
        ...(tpl.suggestedCron
          ? {
              optionalSchedule: {
                enabled: false,
                label: tpl.suggestedCron,
                cron: tpl.suggestedCron,
              },
            }
          : {}),
      },
    });
  }

  async function handleRefine(instruction: string) {
    const current = blueprint();
    if (!current || refining()) return;
    setRefining(true);
    setError(null);
    try {
      const res = await invoke<OnboardingPlanResult>('onboarding.planBlueprint', {
        prompt: prompt().trim() || current.bot.summary || current.bot.name,
        preferredKind: 'auto',
        refineFrom: current,
        instruction,
        language: lang(),
      });
      setBlueprint(res.blueprint);
      setFallbackReason(res.fallbackReason);
    } catch (err) {
      setError(err);
    } finally {
      setRefining(false);
    }
  }

  async function handleCommit(runInitialTask: boolean) {
    const current = blueprint();
    if (!current || committing()) return;
    setCommitting(true);
    setError(null);
    try {
      const result = await invoke<OnboardingCommitResult>('onboarding.commitBlueprint', {
        blueprint: current,
        runInitialTask,
      });
      clearParkedOnboardingDraft();
      if (result.kind === 'bot' && result.initialPrompt) {
        try {
          await invoke('conversations.send', {
            botId: result.id,
            text: result.initialPrompt,
            requestId: crypto.randomUUID(),
          });
        } catch (sendErr) {
          console.warn('[onboarding] Failed to send initial task prompt after BOT creation', sendErr);
        }
      }
      refreshHostViews();
      props.onDone?.();
      go(result.targetRoute);
    } catch (err) {
      setError(err);
    } finally {
      setCommitting(false);
    }
  }

  function parkBeforeDetour() {
    const trimmed = prompt().trim();
    if (trimmed) {
      parkOnboardingDraft({
        prompt: trimmed,
        preferredKind: preferredKind(),
        returnToModal: props.modalMode === true,
      });
    }
    props.onDone?.();
  }

  return (
    <section
      class={['onboarding-launchpad', { 'is-modal': props.modalMode === true }]}
      aria-label={t('desktop.onboarding.welcomeTitle')}
    >
      <div class="onboarding-inner">
        <Show when={!props.modalMode && hasModel() && probe.data()?.modelReadiness.defaultModelLabel}>
          <div class="onboarding-readiness-pill">
            <span class="onboarding-status-dot is-ready" aria-hidden="true" />
            <span class="onboarding-readiness-label">
              {t('desktop.onboarding.defaultModelLabel', {
                label: probe.data()!.modelReadiness.defaultModelLabel!,
              })}
            </span>
            <Show
              when={probe.data()?.modelReadiness.isFreeDefault}
              fallback={
                <button type="button" class="onboarding-pill-link" onClick={() => go('settings/models')}>
                  {t('desktop.onboarding.switchModel')}
                </button>
              }
            >
              <button type="button" class="onboarding-pill-link is-accent" onClick={() => setExpandedConnect(true)}>
                {t('desktop.onboarding.upgradeOwnModel')}
              </button>
            </Show>
          </div>
        </Show>

        <Show when={stage() !== 'preview' && stage() !== 'loading'}>
          <div class="onboarding-hero">
            <Show when={!props.modalMode}>
              <span class="onboarding-brand-mark" aria-hidden="true">
                <svg class="brand-emblem-mark" viewBox="220 220 584 584" fill="none">
                  <path
                    class="brand-emblem-arm-accent"
                    d="M 272 592 L 272 432 A 160 160 0 0 1 592 432 L 592 592"
                    stroke-width="84"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                  />
                  <path
                    class="brand-emblem-arm-ink"
                    d="M 752 432 L 752 592 A 160 160 0 0 1 432 592 L 432 432"
                    stroke-width="84"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                  />
                </svg>
              </span>
            </Show>
            <h1 class="onboarding-title">
              {stage() === 'choice'
                ? t('desktop.onboarding.welcomeTitle')
                : stage() === 'connect_panel'
                  ? t('desktop.onboarding.connectOwnTitle')
                  : t('desktop.onboarding.whatCanWeBuild')}
            </h1>
          </div>
        </Show>

        <ErrorNotice error={error()} />

        {/* Stage: 0-Model C-Position Dual-Track Choice (D4=B) */}
        <Show when={stage() === 'choice'}>
          <div class="onboarding-dual-choice" role="group" aria-label={t('desktop.onboarding.welcomeTitle')}>
            <button
              type="button"
              class="onboarding-choice-option is-primary-track"
              onClick={() => setConfirmFreeOpen(true)}
            >
              <div class="onboarding-choice-head">
                <Icon name="sparkles" size="md" />
                <strong>{t('desktop.onboarding.startFreeTitle')}</strong>
              </div>
              <span class="onboarding-choice-detail">{t('desktop.onboarding.startFreeDetail')}</span>
              <span class="onboarding-choice-cta is-accent">
                {t('desktop.onboarding.startFreeAction')}
                <Icon name="next" size="xs" />
              </span>
            </button>

            <button type="button" class="onboarding-choice-option" onClick={() => setExpandedConnect(true)}>
              <div class="onboarding-choice-head">
                <Icon name="plug" size="md" />
                <strong>{t('desktop.onboarding.connectOwnTitle')}</strong>
              </div>
              <Show when={detectedLocalReadyCount() > 0}>
                <span class="onboarding-badge is-ready">
                  {t('desktop.onboarding.detectedReadyBadge', { count: detectedLocalReadyCount() })}
                </span>
              </Show>
              <span class="onboarding-choice-detail">{t('desktop.onboarding.connectOwnDetail')}</span>
              <span class="onboarding-choice-cta">
                {t('desktop.onboarding.connectOwnAction')}
                <Icon name="next" size="xs" />
              </span>
            </button>
          </div>
          <p class="onboarding-footnote">{t('desktop.onboarding.freeFootnote')}</p>
        </Show>

        {/* Stage: Expanded Quick Model Connect Panel */}
        <Show when={stage() === 'connect_panel'}>
          <QuickModelConnectBar
            candidates={probe.data()?.candidates ?? []}
            localImportCount={probe.data()?.localImportCount ?? 0}
            localImportSources={probe.data()?.localImportSources ?? []}
            onConnected={() => void handleModelConnected()}
            onBack={() => setExpandedConnect(false)}
            onStartFree={!hasModel() ? () => setConfirmFreeOpen(true) : undefined}
            onBeforeDetourToSettings={parkBeforeDetour}
          />
          <Show when={prompt().trim().length > 0 && !hasModel()}>
            <div class="onboarding-draft-escape">
              <button
                type="button"
                class="onboarding-text-link"
                onClick={() => {
                  setExpandedConnect(false);
                  setBlueprint(buildHeuristicBlueprint(prompt().trim(), lang(), preferredKind()));
                  setFallbackReason('no_model');
                }}
              >
                {t('desktop.onboarding.createDraftAnyway')}
              </button>
            </div>
          </Show>
        </Show>

        {/* Stage: One-Sentence Composer (shown both in ready state AND as Intent-First under choice) */}
        <Show when={stage() === 'composer' || stage() === 'choice' || stage() === 'planning'}>
          <Show when={stage() === 'choice'}>
            <div class="onboarding-divider-label">{t('desktop.onboarding.orTypeFirst')}</div>
          </Show>
          <form class="onboarding-composer" onSubmit={(e) => void handleSubmitPrompt(e)}>
            <textarea
              class="onboarding-textarea"
              rows={stage() === 'choice' ? 2 : 3}
              value={prompt()}
              disabled={planning()}
              placeholder={t('desktop.onboarding.describePlaceholder')}
              onInput={(e) => setPrompt(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
                  e.preventDefault();
                  void handleSubmitPrompt();
                }
              }}
            />
            <div class="onboarding-composer-bar">
              <div class="onboarding-mode-pills" role="radiogroup" aria-label={t('desktop.onboarding.modeAuto')}>
                {(
                  [
                    { id: 'auto', label: t('desktop.onboarding.modeAuto') },
                    { id: 'bot', label: t('desktop.onboarding.modeBot') },
                    { id: 'flow', label: t('desktop.onboarding.modeFlow') },
                  ] as const
                ).map((mode) => (
                  <button
                    type="button"
                    role="radio"
                    aria-checked={preferredKind() === mode.id ? 'true' : 'false'}
                    class={['onboarding-mode-pill', { 'is-active': preferredKind() === mode.id }]}
                    onClick={() => setPreferredKind(mode.id)}
                  >
                    {mode.label}
                  </button>
                ))}
              </div>
              <button type="submit" class="onboarding-submit-btn" disabled={!prompt().trim() || planning()}>
                <Icon name="sparkles" size="sm" />
                <span>{planning() ? t('desktop.onboarding.planning') : t('desktop.onboarding.generatePlan')}</span>
              </button>
            </div>
          </form>
        </Show>

        {/* Quick-Start Zero-Token Templates (visible when model is ready or in modal mode) */}
        <Show when={stage() === 'composer'}>
          <div class="onboarding-templates">
            <div class="onboarding-section-label">{t('desktop.onboarding.quickStartTemplates')}</div>
            <div class="onboarding-template-chips">
              <For each={botTemplates()}>
                {(tpl) => (
                  <button type="button" class="onboarding-template-chip" onClick={() => handleSelectBotTemplate(tpl)}>
                    <span class="onboarding-chip-dot" aria-hidden="true" />
                    <span>{tpl.name}</span>
                  </button>
                )}
              </For>
              <For each={featuredFlows()}>
                {(tpl) => (
                  <button
                    type="button"
                    class="onboarding-template-chip is-flow"
                    onClick={() => handleSelectFlowTemplate(tpl)}
                  >
                    <span class="onboarding-chip-square" aria-hidden="true" />
                    <span>{tpl.name}</span>
                    <span class="onboarding-chip-tag">{t('desktop.onboarding.flowTag')}</span>
                  </button>
                )}
              </For>
            </div>
          </div>
        </Show>

        {/* Stage: Editable Blueprint Preview & Commit */}
        <Show when={stage() === 'preview' && blueprint()}>
          {(current) => (
            <BlueprintPreviewCard
              blueprint={current()}
              fallbackReason={fallbackReason()}
              hasModel={hasModel()}
              refining={refining()}
              committing={committing()}
              error={error()}
              onChange={(next) => setBlueprint(next)}
              onRefine={(instruction) => void handleRefine(instruction)}
              onCommit={(runTask) => void handleCommit(runTask)}
              onBack={() => {
                setBlueprint(null);
                setFallbackReason(undefined);
              }}
            />
          )}
        </Show>

        {/* Quiet Footer Escape Hatches */}
        <Show when={!props.modalMode && !props.remoteActive && stage() !== 'preview'}>
          <div class="onboarding-footer-links">
            <button type="button" class="onboarding-text-link" onClick={props.onNewManualBot}>
              {t('desktop.onboarding.manualNewBot')}
            </button>
            <span class="onboarding-dot-sep" aria-hidden="true">
              ·
            </span>
            <button type="button" class="onboarding-text-link" onClick={props.onNewManualFlow}>
              {t('desktop.onboarding.manualNewFlow')}
            </button>
            <Show when={props.onConnectRemoteHost}>
              <span class="onboarding-dot-sep" aria-hidden="true">
                ·
              </span>
              <button type="button" class="onboarding-text-link" onClick={() => props.onConnectRemoteHost?.()}>
                {t('desktop.onboarding.connectRemoteHost')}
              </button>
            </Show>
          </div>
        </Show>
      </div>

      {/* Transparent Disclosure Confirmation for OpenCode Free Tier */}
      <Show when={confirmFreeOpen()}>
        <Modal title={t('desktop.onboarding.startFreeConfirmTitle')} onClose={() => setConfirmFreeOpen(false)}>
          <div class="live-stack">
            <p class="onboarding-disclosure-text">{t('desktop.onboarding.startFreeConfirmBody')}</p>
            <div class="dialog-footer-actions">
              <Action disabled={activatingFree()} onClick={() => setConfirmFreeOpen(false)}>
                {t('desktop.base.cancel')}
              </Action>
              <Action primary disabled={activatingFree()} onClick={() => void handleConfirmFreeStart()}>
                {activatingFree() ? t('desktop.onboarding.connecting') : t('desktop.onboarding.startFreeConfirmBtn')}
              </Action>
            </div>
          </div>
        </Modal>
      </Show>
    </section>
  );
}
