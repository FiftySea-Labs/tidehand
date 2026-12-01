import { For, Show } from 'solid-js';
import type { Run, SwitchOfferCandidate } from '../../../shared/host';
import { createHostAction, invoke, requestId } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action } from '../../ui/components';
import { ErrorNotice } from '../../ui/live';

/**
 * Displays a readable one-time switch suggestion when a route has `autoFallback`
 * disabled and the primary source failed without executing. Preserves TideHand's
 * data authorization boundary (cross-connection handoff still prompts) and never
 * renders when `run.needsVerification` is true.
 */
export function SwitchOfferBanner(props: { run: Run; onSwitched?: (runId: string) => void }) {
  const { i18nT } = usePreferences();
  const action = createHostAction();

  const offer = () => (!props.run.needsVerification ? props.run.switchOffer : undefined);

  function switchOnce(candidate: SwitchOfferCandidate) {
    const req = props.run.request;
    if (req.executor.kind === 'bot') {
      void action.execute(
        () =>
          invoke<{ runId: string }>('conversations.retry', {
            botId: req.executor.id,
            runId: props.run.id,
            requestId: requestId(),
            modelOverride: candidate.selection,
          }),
        (result) => props.onSwitched?.(result.runId),
      );
      return;
    }
    void action.execute(
      () =>
        invoke<{ runId: string }>('flows.start', {
          flowId: req.executor.id,
          requestId: requestId(),
          input: req.input ?? {},
          modelOverride: candidate.selection,
        }),
      (result) => props.onSwitched?.(result.runId),
    );
  }

  return (
    <Show when={offer()}>
      {(current) => (
        <div class="switch-offer-banner" role="region" aria-label={i18nT('desktop.operations.oneTimeSwitchSuggestion')}>
          <div class="switch-offer-copy">
            <strong>
              {i18nT('desktop.operations.autoFallbackIsOffNext', { routeName: current().routeName })}
              {current().candidate.modelName} · {current().candidate.connectionName}
            </strong>
            <small class="muted">
              {current().candidate.requiresHandoff
                ? i18nT('desktop.operations.switchingOnceWillKeepYour')
                : i18nT('desktop.operations.switchingOnceRetriesOnlyThis')}
            </small>
          </div>
          <div class="actions">
            <Action primary disabled={action.pending()} onClick={() => switchOnce(current().candidate)}>
              {action.pending() ? i18nT('desktop.operations.switching') : i18nT('desktop.operations.switchThisTimeOnly')}
            </Action>
            <For each={current().alternatives ?? []}>
              {(alt) => (
                <Action disabled={action.pending()} onClick={() => switchOnce(alt)}>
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
