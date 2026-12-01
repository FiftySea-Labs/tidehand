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
export function RemoteImageGate(props: {
  src: string;
  alt?: string;
  class?: string;
}) {
  const { tr, remoteChatContentEnabled } = usePreferences();
  const [loaded, setLoaded] = createSignal(false);
  const needsGate = () => isExternalRemoteImageUrl(props.src) && !remoteChatContentEnabled() && !loaded();

  return (
    <Show
      when={!needsGate()}
      fallback={
        <div class="remote-image-gate" role="group" aria-label={tr('External image blocked', '外部图片已拦截')}>
          <div class="remote-image-gate-meta">
            <Icon name="eye" />
            <span class="remote-image-gate-title">
              {props.alt?.trim() || tr('External image', '外部图片')}
            </span>
            <span class="remote-image-gate-host">{extractRemoteImageHost(props.src)}</span>
          </div>
          <button
            type="button"
            class="md-code-copy remote-image-gate-btn"
            onClick={() => setLoaded(true)}
          >
            {tr('Load image', '加载图片')}
          </button>
        </div>
      }
    >
      <img class={props.class ?? 'a2ui-image'} src={props.src} alt={props.alt ?? ''} loading="lazy" />
    </Show>
  );
}
