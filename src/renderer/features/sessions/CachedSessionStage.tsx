import { For } from 'solid-js';
import type { SessionPreview } from '@tidehand/remote-protocol';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';

export function CachedSessionStage(props: { data: SessionPreview & { title: string }; onClose: () => void }) {
  const { t } = usePreferences();
  return (
    <section class="sessions-cache-stage" aria-label={props.data.title}>
      <header>
        <strong>{props.data.title}</strong>
        <button type="button" class="icon-button" aria-label={t('desktop.base.close')} onClick={props.onClose}>
          <Icon name="close" />
        </button>
      </header>
      <small>{t('desktop.sessions.cachePreview')}</small>
      <For each={props.data.messages}>
        {(m) => (
          <article>
            <small>{m.label === 'user' ? t('desktop.sessions.cacheMe') : m.label}</small>
            <div>{m.text}</div>
          </article>
        )}
      </For>
    </section>
  );
}
