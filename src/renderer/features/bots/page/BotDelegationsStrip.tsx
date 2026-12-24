import { For, Show } from 'solid-js';
import { href } from '../../../app/navigation';
import { usePreferences } from '../../../i18n/preferences';
import { openSubagentDrilldown } from '../../../shared/execution/subagent-drilldown-store';
import { Icon } from '../../../ui/icons';
import type { AsyncBotTaskItem } from '../live-types';
import { formatInlinePreviewText } from '../queued-run-utils';

export interface BotDelegationsStripProps {
  tasks: AsyncBotTaskItem[];
  open: boolean;
  pending: boolean;
  onToggle: () => void;
  onCancelTask: (taskId: string) => void;
}

export function BotDelegationsStrip(props: BotDelegationsStripProps) {
  const { t } = usePreferences();

  return (
    <Show when={props.tasks.length > 0}>
      <div class="delegations-strip">
        <button
          type="button"
          class="delegations-strip-pill"
          aria-expanded={props.open ? 'true' : 'false'}
          onClick={props.onToggle}
        >
          <span class="delegations-dot" aria-hidden="true" />
          <span>{t('desktop.bots.delegationsRunning', { length0: props.tasks.length })}</span>
          <Icon name={props.open ? 'up' : 'down'} />
        </button>
        <Show when={props.open}>
          <ul class="queue-list delegations-list">
            <For each={props.tasks}>
              {(task) => {
                const kindLabel = () =>
                  task.taskKind === 'subagent'
                    ? t('desktop.bots.taskKind.subagent')
                    : task.taskKind === 'side_task'
                      ? t('desktop.bots.taskKind.sideTask')
                      : t('desktop.bots.taskKind.delegation');
                const title = () => task.subagentRole || task.targetBotName;
                const detail = () => formatInlinePreviewText(task.currentStepSummary || task.requestSummary);
                return (
                  <li class="queue-item">
                    <span class="queue-item-text">
                      <span class="muted">{kindLabel()}</span> · <strong>{title()}</strong> · {detail()}
                    </span>
                    <div class="queue-item-actions">
                      <a
                        class="mini-icon-btn"
                        href={href(`runs/${task.childRunId}`)}
                        title={t('desktop.bots.viewDetails')}
                        onClick={(e) => {
                          if (task.taskKind !== 'subagent') return;
                          if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                          e.preventDefault();
                          openSubagentDrilldown({
                            childRunId: task.childRunId,
                            role: title(),
                          });
                        }}
                      >
                        <Icon name="next" />
                      </a>
                      <button
                        type="button"
                        class="mini-icon-btn danger"
                        disabled={props.pending}
                        title={t('desktop.bots.stopDelegation')}
                        onClick={() => props.onCancelTask(task.id)}
                      >
                        <Icon name="close" />
                      </button>
                    </div>
                  </li>
                );
              }}
            </For>
          </ul>
        </Show>
      </div>
    </Show>
  );
}
