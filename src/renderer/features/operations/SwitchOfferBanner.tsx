import { For, Show } from 'solid-js';
import type { Run } from '../../../shared/host';
import { createHostAction, invoke, requestId } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action } from '../../ui/components';
import { ErrorNotice } from '../../ui/live';

/**
 * Displays a readable one-time switch suggestion when a route candidate fails
 * without unverified external writes (either because `autoFallback` is off or
 * because a mid-turn read-only failure prevented automatic silent fallback).
 * Preserves TideHand's data authorization boundary (cross-connection handoff
 * still prompts) and never renders when `run.needsVerification` is true.
 */
export function SwitchOfferBanner(props: { run: Run; onSwitched?: (runId: string) => void }) {
  const { t } = usePreferences();
  const action = createHostAction();

  const offer = () => (!props.run.needsVerification ? props.run.switchOffer : undefined);

  function switchOnce(candidateIndex: number) {
    void action.execute(
      () =>
        invoke<{ runId?: string; id?: string }>('runs.respondSwitchOffer', {
          runId: props.run.id,
          accept: true,
          requestId: requestId(),
          candidateIndex,
        }),
      (result) => {
        const nextRunId = result?.runId ?? result?.id;
        if (nextRunId) props.onSwitched?.(nextRunId);
      },
    );
  }

  const leadMessage = (current: NonNullable<ReturnType<typeof offer>>) => {
    if (!current.autoFallbackEnabled) {
      return t('desktop.operations.autoFallbackIsOffNext', { routeName: current.routeName });
    }
    if (current.autoFallbackBlockedReason === 'handoff_policy') {
      return t('desktop.operations.handoffPolicyBlockedAutoFallbackNext', { routeName: current.routeName });
    }
    if (current.autoFallbackBlockedReason === 'mid_turn_output') {
      return t('desktop.operations.midTurnOutputBlockedAutoFallbackNext', { routeName: current.routeName });
    }
    return t('desktop.operations.midTurnAutoFallbackNext', { routeName: current.routeName });
  };

  return (
    <Show when={offer()}>
      {(current) => (
        <div class="switch-offer-banner" role="region" aria-label={t('desktop.operations.oneTimeSwitchSuggestion')}>
          <div class="switch-offer-copy">
            <span class="switch-offer-lead">{leadMessage(current())}</span>
            <strong class="switch-offer-target">
              {current().candidate.modelName} · {current().candidate.connectionName}
            </strong>
            <small class="muted">
              {current().candidate.requiresHandoff
                ? t('desktop.operations.switchingOnceWillKeepYour')
                : t('desktop.operations.switchingOnceRetriesOnlyThis')}
            </small>
          </div>
          <div class="actions">
            <Action primary disabled={action.pending()} onClick={() => switchOnce(0)}>
              {action.pending() ? t('desktop.operations.switching') : t('desktop.operations.switchThisTimeOnly')}
            </Action>
            <For each={current().alternatives ?? []}>
              {(alt, index) => (
                <Action disabled={action.pending()} onClick={() => switchOnce(index() + 1)}>
                  {alt.modelName} · {alt.connectionName}
                </Action>
              )}
            </For>
          </div>
          <ErrorNotice error={action.error()} />
        </div>
      )}
    </Show>
  );
}
