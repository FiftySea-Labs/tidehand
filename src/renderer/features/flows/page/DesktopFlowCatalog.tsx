import { createSignal, For, Show } from 'solid-js';
import { href } from '../../../app/navigation';
import { usePreferences } from '../../../i18n/preferences';
import { Action, ChoiceGroup, Empty, PageHead } from '../../../ui/components';
import { Icon } from '../../../ui/icons';
import { FlowAvatar } from '../FlowAvatar';
import type { Flow } from '../live-types';

export function DesktopFlowCatalog(props: { flows: Flow[]; onNew: () => void; initial?: 'active' | 'archived' }) {
  const { t } = usePreferences();
  const [view, setView] = createSignal<'active' | 'archived'>(props.initial ?? 'active');
  const visible = () => props.flows.filter((flow) => flow.archived === (view() === 'archived'));
  return (
    <section class="page">
      <PageHead
        title={t('desktop.base.flows')}
        actions={
          <Action primary icon="plus" onClick={props.onNew}>
            {t('desktop.base.newFlow')}
          </Action>
        }
      />
      <ChoiceGroup
        label={t('desktop.base.flows')}
        items={[
          { value: 'active', label: t('desktop.base.active') },
          { value: 'archived', label: t('desktop.base.archived') },
        ]}
        value={view()}
        onChange={setView}
      />
      <Show
        when={visible().length}
        fallback={
          <Empty
            icon="checklist"
            label={t(view() === 'archived' ? 'desktop.base.noArchivedFlows' : 'desktop.base.noFlows')}
          />
        }
      >
        <div class="entry-list">
          <For each={visible()}>
            {(flow) => (
              <a class="entry" href={href(`flows/${flow.id}`)}>
                <FlowAvatar flow={flow} size="medium" state={flow.paused ? 'offline' : 'idle'} />
                <span class="entry-copy">
                  <strong>{flow.name}</strong>
                  <span>{flow.goal}</span>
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
