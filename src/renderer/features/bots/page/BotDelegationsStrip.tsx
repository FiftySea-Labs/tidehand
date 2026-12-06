import { For, Show } from 'solid-js';
import { href } from '../../../app/navigation';
import { usePreferences } from '../../../i18n/preferences';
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
              {(task) => (
                <li class="queue-item">
                  <span class="queue-item-text">
                    <strong>{task.targetBotName}</strong> · {formatInlinePreviewText(task.requestSummary)}
                  </span>
                  <div class="queue-item-actions">
                    <a
                      class="mini-icon-btn"
                      href={href(`runs/${task.childRunId}`)}
                      title={t('desktop.bots.viewDetails')}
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
              )}
            </For>
          </ul>
        </Show>
      </div>
    </Show>
  );
}
