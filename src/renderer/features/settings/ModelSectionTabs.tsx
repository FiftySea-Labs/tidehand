import { Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { href } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';

/**
 * Shared top bar for the unified Models & Providers settings area.
 * Renders the semantic section heading, a neutral segmented switcher between
 * Providers, Smart routing, and Runtimes, and right-aligned section actions.
 */
export function ModelSettingsHeader(props: {
  active: 'models' | 'routes' | 'runtimes';
  title?: string;
  updatesCount?: number;
  actions?: JSX.Element;
}) {
  const { t } = usePreferences();
  const defaultTitle = () => {
    if (props.active === 'routes') return t('desktop.base.routes');
    if (props.active === 'runtimes') return t('desktop.settingsModels.runtimesTitle');
    return t('desktop.base.models');
  };
  return (
    <header class="model-settings-header">
      <div class="model-settings-top">
        <h2>{props.title ?? defaultTitle()}</h2>
        <nav class="model-settings-tabs" aria-label={t('desktop.base.models')}>
          <a href={href('settings/models')} aria-current={props.active === 'models' ? 'page' : undefined}>
            {t('desktop.base.providers')}
          </a>
          <a href={href('settings/models/routes')} aria-current={props.active === 'routes' ? 'page' : undefined}>
            {t('desktop.base.routes')}
          </a>
          <a href={href('settings/models/runtimes')} aria-current={props.active === 'runtimes' ? 'page' : undefined}>
            <span>{t('desktop.base.runtimes')}</span>
            <Show when={(props.updatesCount ?? 0) > 0}>
              <span class="model-tab-badge">{props.updatesCount}</span>
            </Show>
          </a>
        </nav>
      </div>
      <Show when={props.actions}>
        <div class="actions model-settings-actions">{props.actions}</div>
      </Show>
    </header>
  );
}
