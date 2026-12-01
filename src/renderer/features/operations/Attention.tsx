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
      <PageHead title={t('inbox')} />
      <ChoiceGroup
        label={t('inbox')}
        items={[
          { value: 'pending', label: t('pending') },
          { value: 'resolved', label: t('resolved') },
        ]}
        value={tab()}
        onChange={setTab}
      />
      <Show
        when={props.examples && tab() === 'pending'}
        fallback={<Empty icon="inbox" label={t(tab() === 'resolved' ? 'noResolved' : 'noAttention')} />}
      >
        <div class="entry-list">
          <button type="button" class="entry" onClick={() => setDialog(true)}>
            <span class="item-mark">
              <Icon name="shield" />
            </span>
            <span class="entry-copy">
              <strong>{t('approvalTitle')}</strong>
              <span>{t('request')}</span>
            </span>
            <Icon name="next" />
          </button>
        </div>
      </Show>
      <Show when={dialog()}>
        <Modal title={t('approvalTitle')} onClose={() => setDialog(false)}>
          <KeyValues
            items={[
              [t('request'), t('approvalScope')],
              [t('destination'), t('approvalTarget')],
            ]}
          />
          <a class="text-link" href={href('runs/review-01')}>
            {t('runDetails')}
            <Icon name="next" />
          </a>
          <div class="preview-form">
            <footer>
              <span>{t('unavailable')}</span>
              <div class="actions">
                <Action disabled>{t('deny')}</Action>
                <Action primary disabled>
                  {t('allow')}
                </Action>
              </div>
            </footer>
          </div>
        </Modal>
      </Show>
    </section>
  );
}
