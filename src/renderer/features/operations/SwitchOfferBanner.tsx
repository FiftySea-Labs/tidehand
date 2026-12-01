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
  const { tr } = usePreferences();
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
        <div class="switch-offer-banner" role="region" aria-label={tr('One-time switch suggestion', '单次切换建议')}>
          <div class="switch-offer-copy">
            <strong>
              {tr(
                `Auto-fallback is off. Next available source in “${current().routeName}”: `,
                `自动接替已关闭，「${current().routeName}」中的下一个可用来源：`,
              )}
              {current().candidate.modelName} · {current().candidate.connectionName}
            </strong>
            <small class="muted">
              {current().candidate.requiresHandoff
                ? tr(
                    'Switching once will keep your saved route unchanged and ask for data handoff approval before sending.',
                    '只换这一次不会改动已保存的路由；跨连接发送前仍会请您确认数据授权。',
                  )
                : tr(
                    'Switching once retries only this run without changing your saved route.',
                    '只换这一次仅用于本次重试，不会修改已保存的路由配置。',
                  )}
            </small>
          </div>
          <div class="actions">
            <Action primary disabled={action.pending()} onClick={() => switchOnce(current().candidate)}>
              {action.pending() ? tr('Switching…', '正在切换…') : tr('Switch this time only', '只换这一次')}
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
