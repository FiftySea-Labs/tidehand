import { createSignal, For, Show, untrack } from 'solid-js';
import { href } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, Empty, Field, KeyValues, Modal, PageHead, PreviewForm } from '../../ui/components';
import { Icon } from '../../ui/icons';
import type { ExampleSchedule } from './examples';

export function ScheduleList(props: { schedules: readonly ExampleSchedule[]; onNew: () => void }) {
  const { t } = usePreferences();
  const [filter, setFilter] = createSignal<'all' | 'botMode' | 'flowMode'>('all');
  const schedules = () => props.schedules.filter((item) => filter() === 'all' || item.mode === filter());
  return (
    <section class="page">
      <PageHead
        title={t('schedules')}
        actions={
          <Action primary icon="plus" onClick={props.onNew}>
            {t('newSchedule')}
          </Action>
        }
      />
      <ChoiceGroup
        label={t('mode')}
        items={[
          { value: 'all', label: t('all') },
          { value: 'botMode', label: t('botMode') },
          { value: 'flowMode', label: t('flowMode') },
        ]}
        value={filter()}
        onChange={setFilter}
      />
      <Show when={schedules().length} fallback={<Empty icon="calendar" label={t('noSchedules')} />}>
        <div class="entry-list">
          <For each={schedules()}>
            {(item) => (
              <a class="entry" href={href(`schedules/${item.id}`)}>
                <span class="item-mark">
                  <Icon name="calendar" />
                </span>
                <span class="entry-copy">
                  <strong>{t(item.name)}</strong>
                  <span>
                    {t(item.executor)} · {t(item.when)}
                  </span>
                </span>
                <span class="entry-trailing">{t(item.enabled ? 'enabled' : 'paused')}</span>
                <Icon name="next" />
              </a>
            )}
          </For>
        </div>
      </Show>
    </section>
  );
}

export function ScheduleDetail(props: { schedule: ExampleSchedule }) {
  const { t } = usePreferences();
  const [editing, setEditing] = createSignal(false);
  const schedule = () => props.schedule;

  return (
    <section class="page">
      <a class="breadcrumb" href={href('schedules')}>
        <Icon name="back" />
        {t('schedules')}
      </a>
      <PageHead title={t(schedule().name)} actions={<Action onClick={() => setEditing(true)}>{t('edit')}</Action>} />
      <div class="page-sections">
        <section>
          <KeyValues
            items={[
              [t('status'), t(schedule().enabled ? 'enabled' : 'paused')],
              [t('mode'), t(schedule().mode)],
              [
                t('executor'),
                <a class="text-link" href={href(schedule().mode === 'botMode' ? 'bots/harbor' : 'flows/weekly')}>
                  {t(schedule().executor)}
                  <Icon name="next" />
                </a>,
              ],
              [t('nextRun'), schedule().enabled ? t(schedule().next) : '—'],
              [t('timezone'), schedule().timezone],
              [t('modelOverride'), t('noOverride')],
            ]}
          />
        </section>
        <Show
          when={schedule().mode === 'botMode'}
          fallback={
            <section>
              <KeyValues items={[[t('inputs'), t('weeklyInput')]]} />
            </section>
          }
        >
          <section>
            <KeyValues
              items={[
                [t('session'), t('dedicatedSession')],
                [t('historyScope'), t('selectedHistory')],
                [t('instructions'), t('mondayInstructions')],
              ]}
            />
          </section>
        </Show>
        <section>
          <h2>{t('previousRun')}</h2>
          <Show when={schedule().mode === 'flowMode'} fallback={<p class="muted">{t('noRecentRun')}</p>}>
            <a class="text-link" href={href('runs/brief-01')}>
              {t('runPreview')}
              <Icon name="next" />
            </a>
          </Show>
        </section>
      </div>
      <Show when={editing()}>
        <Modal title={t('scheduleDetails')} onClose={() => setEditing(false)}>
          <ScheduleForm schedule={schedule()} examples />
        </Modal>
      </Show>
    </section>
  );
}

export function ScheduleForm(props: { schedule?: ExampleSchedule; examples: boolean }) {
  const { t } = usePreferences();
  const initialSchedule = untrack(() => props.schedule);
  const [mode, setMode] = createSignal<'botMode' | 'flowMode'>(initialSchedule?.mode ?? 'botMode');
  const [session, setSession] = createSignal<'dedicatedSession' | 'existingSession'>('dedicatedSession');
  const [frequency, setFrequency] = createSignal<'once' | 'daily' | 'weekly'>(initialSchedule ? 'weekly' : 'once');
  const weekdays = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'] as const;
  return (
    <PreviewForm>
      <Field label={t('name')} value={props.schedule && t(props.schedule.name)} />
      <div class="field">
        <span>{t('mode')}</span>
        <ChoiceGroup
          label={t('mode')}
          items={[
            { value: 'botMode', label: t('botMode') },
            { value: 'flowMode', label: t('flowMode') },
          ]}
          value={mode()}
          onChange={setMode}
        />
      </div>
      <label class="field">
        <span>{t('executor')}</span>
        <select>
          <Show when={props.examples} fallback={<option>—</option>}>
            <option>{t(mode() === 'botMode' ? 'harbor' : 'weeklyFlow')}</option>
          </Show>
        </select>
      </label>
      <Show when={mode() === 'botMode'} fallback={<Field label={t('inputs')} multiline />}>
        <div class="field">
          <span>{t('session')}</span>
          <ChoiceGroup
            label={t('session')}
            items={[
              { value: 'dedicatedSession', label: t('dedicatedSession') },
              { value: 'existingSession', label: t('existingSession') },
            ]}
            value={session()}
            onChange={setSession}
          />
        </div>
        <Show when={session() === 'existingSession'}>
          <label class="field">
            <span>{t('conversations')}</span>
            <select>
              <option>{props.examples ? t('harborPreview') : '—'}</option>
            </select>
          </label>
        </Show>
        <KeyValues
          items={[[t('historyScope'), t(session() === 'existingSession' ? 'selectedHistory' : 'dedicatedSession')]]}
        />
        <Field
          label={t('instructions')}
          multiline
          value={props.schedule?.mode === 'botMode' ? t('mondayInstructions') : undefined}
        />
      </Show>
      <div class="field">
        <span>{t('frequency')}</span>
        <ChoiceGroup
          label={t('frequency')}
          items={[
            { value: 'once', label: t('once') },
            { value: 'daily', label: t('daily') },
            { value: 'weekly', label: t('weekly') },
          ]}
          value={frequency()}
          onChange={setFrequency}
        />
      </div>
      <div class="field-grid">
        <Show when={frequency() === 'once'}>
          <Field label={t('date')} type="date" />
        </Show>
        <Show when={frequency() === 'weekly'}>
          <label class="field">
            <span>{t('weekday')}</span>
            <select>
              <For each={weekdays}>{(day) => <option selected={day === initialSchedule?.id}>{t(day)}</option>}</For>
            </select>
          </label>
        </Show>
        <Field label={t('time')} type="time" value={props.schedule?.id === 'friday' ? '16:00' : '09:00'} />
        <Field
          label={t('timezone')}
          value={props.schedule?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone}
        />
      </div>
      <label class="field">
        <span>{t('modelOverride')}</span>
        <select>
          <option>{t('noOverride')}</option>
        </select>
      </label>
    </PreviewForm>
  );
}
