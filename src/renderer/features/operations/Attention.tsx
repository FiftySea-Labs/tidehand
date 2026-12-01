import { createSignal, Show } from 'solid-js';
import { href } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, Empty, KeyValues, Modal, PageHead } from '../../ui/components';
import { Icon } from '../../ui/icons';

export function Attention(props: { examples: boolean }) {
  const { t } = usePreferences();
  const [tab, setTab] = createSignal<'pending' | 'resolved'>('pending');
  const [dialog, setDialog] = createSignal(false);
  return (
    <section class="page">
      <PageHead title={t('desktop.base.inbox')} />
      <ChoiceGroup
        label={t('desktop.base.inbox')}
        items={[
          { value: 'pending', label: t('desktop.base.pending') },
          { value: 'resolved', label: t('desktop.base.resolved') },
        ]}
        value={tab()}
        onChange={setTab}
      />
      <Show
        when={props.examples && tab() === 'pending'}
        fallback={
          <Empty
            icon="inbox"
            label={t(tab() === 'resolved' ? 'desktop.base.noResolved' : 'desktop.base.noAttention')}
          />
        }
      >
        <div class="entry-list">
          <button type="button" class="entry" onClick={() => setDialog(true)}>
            <span class="item-mark">
              <Icon name="shield" />
            </span>
            <span class="entry-copy">
              <strong>{t('desktop.base.approvalTitle')}</strong>
              <span>{t('desktop.base.request')}</span>
            </span>
            <Icon name="next" />
          </button>
        </div>
      </Show>
      <Show when={dialog()}>
        <Modal title={t('desktop.base.approvalTitle')} onClose={() => setDialog(false)}>
          <KeyValues
            items={[
              [t('desktop.base.request'), t('desktop.base.approvalScope')],
              [t('desktop.base.destination'), t('desktop.base.approvalTarget')],
            ]}
          />
          <a class="text-link" href={href('runs/review-01')}>
            {t('desktop.base.runDetails')}
            <Icon name="next" />
          </a>
          <div class="preview-form">
            <footer>
              <span>{t('desktop.base.unavailable')}</span>
              <div class="actions">
                <Action disabled>{t('desktop.base.deny')}</Action>
                <Action primary disabled>
                  {t('desktop.base.allow')}
                </Action>
              </div>
            </footer>
          </div>
        </Modal>
      </Show>
    </section>
  );
}
