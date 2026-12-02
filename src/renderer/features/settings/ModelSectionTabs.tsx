import { Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { href } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';

/**
 * Shared top bar for the unified Models & Providers settings area.
 * Renders the semantic section heading, a neutral segmented switcher between
 * Providers and Smart routing, and right-aligned section actions.
 */
export function ModelSettingsHeader(props: { active: 'models' | 'routes'; title?: string; actions?: JSX.Element }) {
  const { t } = usePreferences();
  return (
    <header class="model-settings-header">
      <div class="model-settings-top">
        <h2>{props.title ?? (props.active === 'routes' ? t('desktop.base.routes') : t('desktop.base.models'))}</h2>
        <nav class="model-settings-tabs" aria-label={t('desktop.base.models')}>
          <a href={href('settings/models')} aria-current={props.active === 'models' ? 'page' : undefined}>
            {t('desktop.base.providers')}
          </a>
          <a href={href('settings/models/routes')} aria-current={props.active === 'routes' ? 'page' : undefined}>
            {t('desktop.base.routes')}
          </a>
        </nav>
      </div>
      <Show when={props.actions}>
        <div class="actions model-settings-actions">{props.actions}</div>
      </Show>
    </header>
  );
}
