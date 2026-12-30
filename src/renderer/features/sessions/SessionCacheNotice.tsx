import { Show } from 'solid-js';
import { formatSessionCacheTime, type CachedOverview } from '@tidehand/remote-protocol';
import { usePreferences } from '../../i18n/preferences';

export function SessionCacheNotice(props: {
  snapshot?: CachedOverview;
  offline?: boolean;
  legacy?: boolean;
  failed?: boolean;
  retry: () => void;
}) {
  const { t } = usePreferences();
  return (
    <>
      <Show when={props.snapshot}>
        {(snap) => (
          <div class="sessions-cache-notice" role="status">
            {t(props.offline ? 'desktop.sessions.cacheOffline' : 'desktop.sessions.cacheTime', {
              time: formatSessionCacheTime(snap().cachedAt),
            })}
            <Show when={snap().partial}> · {t('desktop.sessions.cachePartial')}</Show>
            <Show when={props.failed}>
              <button type="button" class="sessions-empty-action" onClick={props.retry}>
                {t('common.action.retry')}
              </button>
            </Show>
          </div>
        )}
      </Show>
      <Show when={props.legacy}>
        <div class="sessions-legacy-hint" role="status">
          {t('desktop.sessions.legacyHostHint')}
        </div>
      </Show>
    </>
  );
}
