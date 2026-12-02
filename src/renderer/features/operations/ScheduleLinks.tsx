import { For, Show } from 'solid-js';
import { href } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import type { ExampleSchedule } from './examples';

export function ScheduleLinks(props: { schedules: readonly ExampleSchedule[] }) {
  const { t } = usePreferences();

  return (
    <Show when={props.schedules.length} fallback={<p class="muted">{t('desktop.base.noSchedules')}</p>}>
      <For each={props.schedules}>
        {(schedule) => (
          <a class="detail-row" href={href(`schedules/${schedule.id}`)}>
            <Icon name="calendar" />
            <span class="entry-copy">
              <strong>{t(schedule.name)}</strong>
              <span>{t(schedule.when)}</span>
            </span>
            <span class="schedule-status" title={t(schedule.enabled ? 'desktop.base.enabled' : 'desktop.base.paused')}>
              <span class={['indicator', { 'indicator-on': schedule.enabled }]} />
              <span class="sr-only">{t(schedule.enabled ? 'desktop.base.enabled' : 'desktop.base.paused')}</span>
            </span>
          </a>
        )}
      </For>
    </Show>
  );
}
