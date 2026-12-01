import { createSignal, Show, Switch, Match } from 'solid-js';
import { href } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, Empty, Field, Modal, PreviewForm } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { ScheduleLinks } from '../operations/ScheduleLinks';
import type { ExampleSchedule } from '../operations/examples';
import { Avatar } from './Avatar';
import { BotForm } from './BotForm';
import type { ExampleBot } from './examples';

export function BotDetails(props: { bot: ExampleBot; schedules: readonly ExampleSchedule[] }) {
  const { t } = usePreferences();
  const [tab, setTab] = createSignal<'overview' | 'memory' | 'activity'>('overview');
  const [dialog, setDialog] = createSignal<'edit' | 'memory'>();
  const schedules = () => props.schedules.filter((item) => item.mode === 'botMode' && item.executor === props.bot.name);

  return (
    <>
      <div class="inspector-identity">
        <Avatar bot={props.bot} size="large" />
        <h2>{t(props.bot.name)}</h2>
      </div>
      <ChoiceGroup
        label={t('details')}
        items={[
          { value: 'overview', label: t('overview') },
          { value: 'memory', label: t('memory') },
          { value: 'activity', label: t('activity') },
        ]}
        value={tab()}
        onChange={setTab}
      />
      <Switch>
        <Match when={tab() === 'overview'}>
          <section class="detail-section">
            <h3>{t('schedules')}</h3>
            <ScheduleLinks schedules={schedules()} />
          </section>
          <section class="detail-section">
            <button type="button" class="detail-row" onClick={() => setDialog('edit')}>
              <Icon name="sparkles" />
              <span class="entry-copy">
                <strong>{t('model')}</strong>
                <span>{t('workspaceDefault')}</span>
              </span>
              <Icon name="next" />
            </button>
            <a class="detail-row" href={href('settings/skills')}>
              <Icon name="layers" />
              <span class="entry-copy">
                <strong>{t('capabilities')}</strong>
                <span>{t('noCapabilities')}</span>
              </span>
              <Icon name="next" />
            </a>
          </section>
        </Match>
        <Match when={tab() === 'memory'}>
          <Empty icon="layers" compact label={t('noMemory')}>
            <Action icon="plus" onClick={() => setDialog('memory')}>
              {t('addMemory')}
            </Action>
          </Empty>
          <section class="detail-section">
            <h3>{t('memoryCandidates')}</h3>
            <p class="muted">{t('noSuggestions')}</p>
          </section>
        </Match>
        <Match when={tab() === 'activity'}>
          <Empty icon="clock" compact label={t('noActivity')} />
          <section class="detail-section">
            <h3>{t('followUps')}</h3>
            <a class="text-link" href={href('inbox')}>
              {t('inbox')}
              <Icon name="next" />
            </a>
          </section>
        </Match>
      </Switch>
      <Show when={dialog() === 'edit'}>
        <Modal title={t('configure')} onClose={() => setDialog(undefined)}>
          <BotForm bot={props.bot} />
        </Modal>
      </Show>
      <Show when={dialog() === 'memory'}>
        <Modal title={t('newMemory')} onClose={() => setDialog(undefined)}>
          <PreviewForm>
            <Field label={t('memory')} multiline />
          </PreviewForm>
        </Modal>
      </Show>
    </>
  );
}
