import { createSignal, For, Show, untrack } from 'solid-js';
import { href } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, Empty, Field, KeyValues, Modal, PageHead, PreviewForm } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { SelectMenu } from '../../ui/SelectMenu';
import type { ExampleSchedule } from './examples';

export function ScheduleList(props: { schedules: readonly ExampleSchedule[]; onNew: () => void }) {
  const { t } = usePreferences();
  const [filter, setFilter] = createSignal<'all' | 'botMode' | 'flowMode'>('all');
  const schedules = () => props.schedules.filter((item) => filter() === 'all' || item.mode === filter());
  return (
    <section class="page">
      <PageHead
        title={t('desktop.base.schedules')}
        actions={
          <Action primary icon="plus" onClick={props.onNew}>
            {t('desktop.base.newSchedule')}
          </Action>
        }
      />
      <ChoiceGroup
        label={t('desktop.base.mode')}
        items={[
          { value: 'all', label: t('desktop.base.all') },
          { value: 'botMode', label: t('desktop.base.botMode') },
          { value: 'flowMode', label: t('desktop.base.flowMode') },
        ]}
        value={filter()}
        onChange={setFilter}
      />
      <Show when={schedules().length} fallback={<Empty icon="calendar" label={t('desktop.base.noSchedules')} />}>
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
                <span class="entry-trailing">{t(item.enabled ? 'desktop.base.enabled' : 'desktop.base.paused')}</span>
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
        {t('desktop.base.schedules')}
      </a>
      <PageHead
        title={t(schedule().name)}
        actions={<Action onClick={() => setEditing(true)}>{t('desktop.base.edit')}</Action>}
      />
      <div class="page-sections">
        <section>
          <KeyValues
            items={[
              [t('desktop.base.status'), t(schedule().enabled ? 'desktop.base.enabled' : 'desktop.base.paused')],
              [t('desktop.base.mode'), t(`desktop.base.${schedule().mode}`)],
              [
                t('desktop.base.executor'),
                <a class="text-link" href={href(schedule().mode === 'botMode' ? 'bots/harbor' : 'flows/weekly')}>
                  {t(schedule().executor)}
                  <Icon name="next" />
                </a>,
              ],
              [t('desktop.base.nextRun'), schedule().enabled ? t(schedule().next) : '—'],
              [t('desktop.base.timezone'), schedule().timezone],
              [t('desktop.base.modelOverride'), t('desktop.base.noOverride')],
            ]}
          />
        </section>
        <Show
          when={schedule().mode === 'botMode'}
          fallback={
            <section>
              <KeyValues items={[[t('desktop.base.inputs'), t('desktop.base.weeklyInput')]]} />
            </section>
          }
        >
          <section>
            <KeyValues
              items={[
                [t('desktop.base.session'), t('desktop.base.dedicatedSession')],
                [t('desktop.base.historyScope'), t('desktop.base.selectedHistory')],
                [t('desktop.base.instructions'), t('desktop.base.mondayInstructions')],
              ]}
            />
          </section>
        </Show>
        <section>
          <h2>{t('desktop.base.previousRun')}</h2>
          <Show when={schedule().mode === 'flowMode'} fallback={<p class="muted">{t('desktop.base.noRecentRun')}</p>}>
            <a class="text-link" href={href('runs/brief-01')}>
              {t('desktop.base.runPreview')}
              <Icon name="next" />
            </a>
          </Show>
        </section>
      </div>
      <Show when={editing()}>
        <Modal title={t('desktop.base.scheduleDetails')} onClose={() => setEditing(false)}>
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
      <Field label={t('desktop.base.name')} value={props.schedule && t(props.schedule.name)} />
      <div class="field">
        <span>{t('desktop.base.mode')}</span>
        <ChoiceGroup
          label={t('desktop.base.mode')}
          items={[
            { value: 'botMode', label: t('desktop.base.botMode') },
            { value: 'flowMode', label: t('desktop.base.flowMode') },
          ]}
          value={mode()}
          onChange={setMode}
        />
      </div>
      <div class="field">
        <span>{t('desktop.base.executor')}</span>
        <SelectMenu
          value="default"
          onChange={() => {}}
          options={[
            {
              value: 'default',
              label: props.examples ? t(mode() === 'botMode' ? 'desktop.base.harbor' : 'desktop.base.weeklyFlow') : '—',
            },
          ]}
          ariaLabel={t('desktop.base.executor')}
        />
      </div>
      <Show when={mode() === 'botMode'} fallback={<Field label={t('desktop.base.inputs')} multiline />}>
        <div class="field">
          <span>{t('desktop.base.session')}</span>
          <ChoiceGroup
            label={t('desktop.base.session')}
            items={[
              { value: 'dedicatedSession', label: t('desktop.base.dedicatedSession') },
              { value: 'existingSession', label: t('desktop.base.existingSession') },
            ]}
            value={session()}
            onChange={setSession}
          />
        </div>
        <Show when={session() === 'existingSession'}>
          <div class="field">
            <span>{t('desktop.base.conversations')}</span>
            <SelectMenu
              value="default"
              onChange={() => {}}
              options={[{ value: 'default', label: props.examples ? t('desktop.base.harborPreview') : '—' }]}
              ariaLabel={t('desktop.base.conversations')}
            />
          </div>
        </Show>
        <KeyValues
          items={[
            [
              t('desktop.base.historyScope'),
              t(session() === 'existingSession' ? 'desktop.base.selectedHistory' : 'desktop.base.dedicatedSession'),
            ],
          ]}
        />
        <Field
          label={t('desktop.base.instructions')}
          multiline
          value={props.schedule?.mode === 'botMode' ? t('desktop.base.mondayInstructions') : undefined}
        />
      </Show>
      <div class="field">
        <span>{t('desktop.base.frequency')}</span>
        <ChoiceGroup
          label={t('desktop.base.frequency')}
          items={[
            { value: 'once', label: t('desktop.base.once') },
            { value: 'daily', label: t('desktop.base.daily') },
            { value: 'weekly', label: t('desktop.base.weekly') },
          ]}
          value={frequency()}
          onChange={setFrequency}
        />
      </div>
      <div class="field-grid">
        <Show when={frequency() === 'once'}>
          <Field label={t('desktop.base.date')} type="date" />
        </Show>
        <Show when={frequency() === 'weekly'}>
          <div class="field">
            <span>{t('desktop.base.weekday')}</span>
            <SelectMenu
              value={initialSchedule?.id ?? weekdays[0]}
              onChange={() => {}}
              options={weekdays.map((day) => ({ value: day, label: t(`desktop.base.${day}`) }))}
              ariaLabel={t('desktop.base.weekday')}
            />
          </div>
        </Show>
        <Field label={t('desktop.base.time')} type="time" value={props.schedule?.id === 'friday' ? '16:00' : '09:00'} />
        <Field
          label={t('desktop.base.timezone')}
          value={props.schedule?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone}
        />
      </div>
      <div class="field">
        <span>{t('desktop.base.modelOverride')}</span>
        <SelectMenu
          value="none"
          onChange={() => {}}
          options={[{ value: 'none', label: t('desktop.base.noOverride') }]}
          ariaLabel={t('desktop.base.modelOverride')}
        />
      </div>
    </PreviewForm>
  );
}
