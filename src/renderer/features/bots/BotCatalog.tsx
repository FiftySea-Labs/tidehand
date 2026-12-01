import { createSignal, For, Show } from 'solid-js';
import { href } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, Empty, PageHead } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { Avatar } from './Avatar';
import type { ExampleBot } from './examples';

export function BotCatalog(props: { bots: readonly ExampleBot[]; onNew: () => void }) {
  const { t } = usePreferences();
  const [view, setView] = createSignal<'active' | 'archived'>('active');
  return (
    <section class="page">
      <PageHead
        title={t('desktop.base.bots')}
        actions={
          <Action primary icon="plus" onClick={props.onNew}>
            {t('desktop.base.newBot')}
          </Action>
        }
      />
      <ChoiceGroup
        label={t('desktop.base.bots')}
        items={[
          { value: 'active', label: t('desktop.base.active') },
          { value: 'archived', label: t('desktop.base.archived') },
        ]}
        value={view()}
        onChange={setView}
      />
      <Show
        when={view() === 'active' && props.bots.length}
        fallback={
          <Empty icon="chat" label={t(view() === 'archived' ? 'desktop.base.noArchivedBots' : 'desktop.base.noBots')} />
        }
      >
        <div class="entry-list">
          <For each={props.bots}>
            {(bot) => (
              <a class="entry" href={href(`bots/${bot.id}`)}>
                <Avatar bot={bot} />
                <span class="entry-copy">
                  <strong>{t(bot.name)}</strong>
                  <span>{t(bot.role)}</span>
                </span>
                <Icon name="next" />
              </a>
            )}
          </For>
        </div>
      </Show>
    </section>
  );
}
