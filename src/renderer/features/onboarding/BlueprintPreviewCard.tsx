import { resolveBotAvatar, resolveFlowAvatar } from '@tidehand/avatar-kit';
import { createSignal, For, Show } from 'solid-js';
import { createKeyedEffect } from '../../ui/reactivity';
import type { OnboardingBlueprint, OnboardingEntityKind } from '../../../shared/onboarding';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { ErrorNotice } from '../../ui/live';
import { EntityAvatar } from '../../shared/avatar/EntityAvatar';

export function BlueprintPreviewCard(props: {
  blueprint: OnboardingBlueprint;
  fallbackReason?: 'no_model' | 'timeout' | 'parse_failed' | 'model_error';
  hasModel: boolean;
  refining: boolean;
  committing: boolean;
  error?: unknown;
  onChange: (next: OnboardingBlueprint) => void;
  onRefine: (instruction: string) => void;
  onCommit: (runInitialTask: boolean) => void;
  onBack: () => void;
}) {
  const { t } = usePreferences();
  const [showAdvanced, setShowAdvanced] = createSignal(false);
  const [runInitialTask, setRunInitialTask] = createSignal(Boolean(props.blueprint.detectedInitialTask));
  const [refineInput, setRefineInput] = createSignal('');

  createKeyedEffect(
    () => props.blueprint.detectedInitialTask,
    (detected) => {
      setRunInitialTask(Boolean(detected));
    },
  );

  const kind = () => props.blueprint.recommendedKind;
  const flowDraft = () => props.blueprint.flow;

  function setKind(nextKind: OnboardingEntityKind) {
    if (nextKind === 'flow' && !props.blueprint.flow) {
      props.onChange({
        ...props.blueprint,
        recommendedKind: 'flow',
        flow: {
          name: props.blueprint.bot.name,
          goal: props.blueprint.bot.summary || props.blueprint.bot.role.slice(0, 200),
          steps: [
            {
              id: 's1',
              title: props.blueprint.bot.name,
              instruction: props.blueprint.bot.role.slice(0, 800),
              kind: 'instruction',
              required: true,
            },
          ],
          output: 'Structured Markdown summary',
          outputMode: 'markdown',
          completion: 'Clear, complete result',
        },
      });
      return;
    }
    props.onChange({ ...props.blueprint, recommendedKind: nextKind });
  }

  function updateBotField<K extends keyof OnboardingBlueprint['bot']>(key: K, value: OnboardingBlueprint['bot'][K]) {
    props.onChange({
      ...props.blueprint,
      bot: { ...props.blueprint.bot, [key]: value },
    });
  }

  function updateFlowField<K extends keyof NonNullable<OnboardingBlueprint['flow']>>(
    key: K,
    value: NonNullable<OnboardingBlueprint['flow']>[K],
  ) {
    const current = props.blueprint.flow;
    if (!current) return;
    props.onChange({
      ...props.blueprint,
      flow: { ...current, [key]: value },
    });
  }

  function toggleSchedule(enabled: boolean) {
    if (kind() === 'bot' && props.blueprint.bot.optionalSchedule) {
      updateBotField('optionalSchedule', { ...props.blueprint.bot.optionalSchedule, enabled });
    } else if (kind() === 'flow' && props.blueprint.flow?.optionalSchedule) {
      updateFlowField('optionalSchedule', { ...props.blueprint.flow.optionalSchedule, enabled });
    }
  }

  function submitRefine(event: Event) {
    event.preventDefault();
    const text = refineInput().trim();
    if (!text || props.refining) return;
    setRefineInput('');
    props.onRefine(text);
  }

  const scheduleDraft = () =>
    kind() === 'bot' ? props.blueprint.bot.optionalSchedule : props.blueprint.flow?.optionalSchedule;

  const canCommit = () =>
    !props.committing &&
    !props.refining &&
    (kind() === 'bot'
      ? props.blueprint.bot.name.trim().length > 0 && props.blueprint.bot.role.trim().length > 0
      : Boolean(props.blueprint.flow?.name.trim() && props.blueprint.flow?.goal.trim()));

  return (
    <section class="onboarding-preview" aria-label={t('desktop.onboarding.previewTitle')}>
      <div class="onboarding-preview-top">
        <button type="button" class="onboarding-back-link" onClick={props.onBack} disabled={props.committing}>
          <Icon name="back" size="sm" />
          <span>{t('desktop.onboarding.editAgain')}</span>
        </button>
        <ChoiceGroup<OnboardingEntityKind>
          label={t('desktop.onboarding.previewTitle')}
          value={kind()}
          items={[
            { value: 'bot', label: t('desktop.onboarding.kindSwitchBot') },
            { value: 'flow', label: t('desktop.onboarding.kindSwitchFlow') },
          ]}
          onChange={setKind}
        />
      </div>

      <Show when={props.fallbackReason === 'no_model'}>
        <p class="onboarding-subtle-note">{t('desktop.onboarding.noModelDraftHint')}</p>
      </Show>
      <Show when={props.fallbackReason && props.fallbackReason !== 'no_model'}>
        <p class="onboarding-subtle-note">{t('desktop.onboarding.fallbackHint')}</p>
      </Show>

      <ErrorNotice error={props.error} />

      <div class="onboarding-preview-identity">
        <EntityAvatar
          entity={kind()}
          name={kind() === 'bot' ? props.blueprint.bot.name : (flowDraft()?.name ?? '')}
          config={
            kind() === 'bot'
              ? resolveBotAvatar({ id: 'onboarding-preview', avatar: props.blueprint.bot.avatar })
              : resolveFlowAvatar({ id: 'onboarding-preview' })
          }
          size="md"
        />
        <div class="onboarding-preview-identity-fields">
          <input
            type="text"
            class="onboarding-name-input"
            maxlength={80}
            value={kind() === 'bot' ? props.blueprint.bot.name : (flowDraft()?.name ?? '')}
            onInput={(e) => {
              if (kind() === 'bot') updateBotField('name', e.currentTarget.value);
              else updateFlowField('name', e.currentTarget.value);
            }}
          />
          <p class="onboarding-kind-reason">{props.blueprint.kindReason}</p>
        </div>
      </div>

      <Show
        when={kind() === 'bot'}
        fallback={
          <Show when={flowDraft()}>
            {(flow) => (
              <div class="onboarding-preview-body">
                <label class="onboarding-field">
                  <span>{t('desktop.onboarding.goalLabel')}</span>
                  <textarea
                    rows={2}
                    value={flow().goal}
                    onInput={(e) => updateFlowField('goal', e.currentTarget.value)}
                  />
                </label>

                <div class="onboarding-field">
                  <span>{t('desktop.onboarding.stepsLabel', { count: flow().steps.length })}</span>
                  <ol class="onboarding-step-strip">
                    <For each={flow().steps}>
                      {(step, idx) => (
                        <li class="onboarding-step-pill">
                          <span class="onboarding-step-num">{idx() + 1}</span>
                          <span class="onboarding-step-title">{step.title}</span>
                        </li>
                      )}
                    </For>
                  </ol>
                </div>
              </div>
            )}
          </Show>
        }
      >
        <div class="onboarding-preview-body">
          <label class="onboarding-field">
            <span>{t('desktop.onboarding.instructionsLabel')}</span>
            <textarea
              rows={4}
              value={props.blueprint.bot.role}
              onInput={(e) => updateBotField('role', e.currentTarget.value)}
            />
          </label>

          <Show when={props.blueprint.bot.starterPrompts.length > 0}>
            <div class="onboarding-field">
              <span>{t('desktop.onboarding.starterPromptsLabel')}</span>
              <div class="onboarding-starter-chips">
                <For each={props.blueprint.bot.starterPrompts}>
                  {(chip) => <span class="onboarding-static-chip">{chip}</span>}
                </For>
              </div>
            </div>
          </Show>

          <Show when={props.blueprint.bot.suggestedWorkspaceHint}>
            <p class="onboarding-subtle-note">
              {t('desktop.onboarding.workspaceHint', { hint: props.blueprint.bot.suggestedWorkspaceHint! })}
            </p>
          </Show>
        </div>
      </Show>

      <Show when={scheduleDraft()}>
        {(sched) => (
          <label class="onboarding-check-row">
            <input
              type="checkbox"
              checked={sched().enabled}
              onChange={(e) => toggleSchedule(e.currentTarget.checked)}
            />
            <span>{t('desktop.onboarding.scheduleToggle', { label: sched().label })}</span>
          </label>
        )}
      </Show>

      <Show when={kind() === 'bot'}>
        <div class="onboarding-advanced">
          <button
            type="button"
            class="onboarding-text-link"
            aria-expanded={showAdvanced() ? 'true' : 'false'}
            onClick={() => setShowAdvanced((v) => !v)}
          >
            <Icon name={showAdvanced() ? 'up' : 'down'} size="xs" />
            <span>{t('desktop.onboarding.advancedOptions')}</span>
          </button>
          <Show when={showAdvanced()}>
            <div class="onboarding-advanced-body">
              <label class="onboarding-check-row">
                <input
                  type="checkbox"
                  checked={props.blueprint.bot.allowWebSearch === true}
                  onChange={(e) => updateBotField('allowWebSearch', e.currentTarget.checked)}
                />
                <span>{t('desktop.onboarding.allowWebSearchToggle')}</span>
              </label>
              <label class="onboarding-check-row">
                <input
                  type="checkbox"
                  checked={props.blueprint.bot.allowShell === true}
                  onChange={(e) => updateBotField('allowShell', e.currentTarget.checked)}
                />
                <span>{t('desktop.onboarding.allowShellToggle')}</span>
              </label>
            </div>
          </Show>
        </div>
      </Show>

      <Show when={props.hasModel}>
        <form class="onboarding-refine-bar" onSubmit={submitRefine}>
          <input
            type="text"
            value={refineInput()}
            placeholder={t('desktop.onboarding.refinePlaceholder')}
            disabled={props.refining || props.committing}
            onInput={(e) => setRefineInput(e.currentTarget.value)}
          />
          <button
            type="submit"
            class="onboarding-refine-btn"
            disabled={!refineInput().trim() || props.refining || props.committing}
          >
            {props.refining ? t('desktop.onboarding.planning') : t('desktop.onboarding.refineBtn')}
          </button>
        </form>
      </Show>

      <div class="onboarding-preview-footer">
        <Show when={kind() === 'bot' && props.blueprint.detectedInitialTask && props.hasModel}>
          <label class="onboarding-check-row">
            <input
              type="checkbox"
              checked={runInitialTask()}
              onChange={(e) => setRunInitialTask(e.currentTarget.checked)}
            />
            <span>{t('desktop.onboarding.runInitialTask')}</span>
          </label>
        </Show>
        <div class="onboarding-preview-actions">
          <Action primary disabled={!canCommit()} onClick={() => props.onCommit(runInitialTask())}>
            {props.committing ? t('desktop.onboarding.creating') : t('desktop.onboarding.createAndOpen')}
          </Action>
        </div>
      </div>
    </section>
  );
}
