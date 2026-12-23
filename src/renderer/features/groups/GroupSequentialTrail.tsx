import { createMemo, For, Show } from 'solid-js';
import type { Run } from '../../../shared/host';
import { usePreferences } from '../../i18n/preferences';
import type { Bot } from '../bots/live-types';
import type { GroupRound } from './live-types';

/**
 * Quiet L1 inline step trail rendered while a sequential handoff round is active
 * (`Bot A ✓ → Bot B … → Bot C` + Stop). Uses a frameless left rail with zero nested boxes.
 */
export function GroupSequentialTrail(props: {
  round?: GroupRound;
  activeRuns: readonly Run[];
  botsById: ReadonlyMap<string, Bot>;
  readOnly?: boolean;
  onStop: () => void;
}) {
  const { t } = usePreferences();

  const activeBotIds = createMemo(() => new Set(props.activeRuns.map((r) => r.request.executor.id)));

  const visible = createMemo(() => {
    const round = props.round;
    if (!round || round.status !== 'running' || round.cancelled) return false;
    return round.dispatchMode === 'sequential' || (round.pendingBotIds?.length ?? 0) > 0 || (round.hopCount ?? 0) > 1;
  });

  const steps = createMemo(() => {
    const round = props.round;
    if (!round) return [] as Array<{ botId: string; name: string; state: 'done' | 'active' | 'pending' }>;
    const activeSet = activeBotIds();
    const visited = round.visitedBotIds ?? [];
    const pending = round.pendingBotIds ?? [];
    const ordered: string[] = [];
    const seen = new Set<string>();
    for (const id of [...visited, ...pending]) {
      if (seen.has(id)) continue;
      seen.add(id);
      ordered.push(id);
    }
    const visitedSet = new Set(visited);
    return ordered.map((botId) => {
      const name = props.botsById.get(botId)?.name ?? botId;
      const state: 'done' | 'active' | 'pending' = activeSet.has(botId)
        ? 'active'
        : visitedSet.has(botId)
          ? 'done'
          : 'pending';
      return { botId, name, state };
    });
  });

  return (
    <Show when={visible() && steps().length > 0}>
      <div class="group-sequential-trail" role="status" aria-live="polite">
        <div class="group-sequential-steps">
          <For each={steps()}>
            {(step, idx) => (
              <>
                <Show when={idx() > 0}>
                  <span class="group-sequential-arrow" aria-hidden="true">
                    →
                  </span>
                </Show>
                <span class={['group-sequential-step', `is-${step.state}`]}>
                  <span>{step.name}</span>
                  <Show when={step.state === 'done'}>
                    <span class="group-sequential-mark" aria-hidden="true">
                      ✓
                    </span>
                  </Show>
                  <Show when={step.state === 'active'}>
                    <span class="group-sequential-mark" aria-hidden="true">
                      …
                    </span>
                  </Show>
                </span>
              </>
            )}
          </For>
        </div>
        <Show when={!props.readOnly}>
          <button type="button" class="group-sequential-stop" onClick={() => props.onStop()}>
            {t('desktop.nav.sequentialStop')}
          </button>
        </Show>
      </div>
    </Show>
  );
}
