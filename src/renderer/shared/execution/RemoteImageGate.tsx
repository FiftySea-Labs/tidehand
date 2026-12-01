import { createSignal, Show } from 'solid-js';
import { extractRemoteImageHost, isExternalRemoteImageUrl } from '../../../shared/remote-content-gate';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';

export { extractRemoteImageHost, isExternalRemoteImageUrl };

/**
 * Click-to-load gate for external images inside chats and A2UI cards.
 * Only mounts the `<img>` element when `remoteChatContentEnabled` is on,
 * the image is local (`data:`/`blob:`), or the user explicitly clicks Load.
 */
export function RemoteImageGate(props: { src: string; alt?: string; class?: string }) {
  const { remoteChatContentEnabled, t } = usePreferences();
  const [loaded, setLoaded] = createSignal(false);
  const needsGate = () => isExternalRemoteImageUrl(props.src) && !remoteChatContentEnabled() && !loaded();

  return (
    <Show
      when={!needsGate()}
      fallback={
        <div class="remote-image-gate" role="group" aria-label={t('desktop.execution.externalImageBlocked')}>
          <div class="remote-image-gate-meta">
            <Icon name="eye" />
            <span class="remote-image-gate-title">{props.alt?.trim() || t('desktop.execution.externalImage')}</span>
            <span class="remote-image-gate-host">{extractRemoteImageHost(props.src)}</span>
          </div>
          <button type="button" class="md-code-copy remote-image-gate-btn" onClick={() => setLoaded(true)}>
            {t('desktop.execution.loadImage')}
          </button>
        </div>
      }
    >
      <img class={props.class ?? 'a2ui-image'} src={props.src} alt={props.alt ?? ''} loading="lazy" />
    </Show>
  );
}
