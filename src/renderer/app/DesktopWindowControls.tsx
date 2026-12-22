import { Show } from 'solid-js';
import { usePreferences } from '../i18n/preferences';
import { Icon } from '../ui/icons';
import { invoke } from './host';

/**
 * Custom frameless window controls rendered on Windows/Linux desktops.
 */
export function DesktopWindowControls(props: { visible?: boolean }) {
  const { t } = usePreferences();

  return (
    <Show when={props.visible}>
      <div class="desktop-window-controls" role="group" aria-label={t('desktop.nav.windowControls')}>
        <button
          type="button"
          class="desktop-win-btn"
          aria-label={t('desktop.nav.minimize')}
          onClick={() => void invoke('window.control', { op: 'minimize' })}
        >
          <span aria-hidden="true">&#x2212;</span>
        </button>
        <button
          type="button"
          class="desktop-win-btn"
          aria-label={t('desktop.nav.maximize')}
          onClick={() => void invoke('window.control', { op: 'toggleMaximize' })}
        >
          <span aria-hidden="true">&#x25A1;</span>
        </button>
        <button
          type="button"
          class="desktop-win-btn is-close"
          aria-label={t('common.action.close')}
          onClick={() => void invoke('window.control', { op: 'close' })}
        >
          <Icon name="close" />
        </button>
      </div>
    </Show>
  );
}
