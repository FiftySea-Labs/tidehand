import { Show } from 'solid-js';
import { usePreferences } from '../../../i18n/preferences';

export function ProjectSettingsDirtyBar(props: {
  visible: boolean;
  saving?: boolean;
  disabled?: boolean;
  saveLabel?: string;
  onDiscard: () => void;
  onSave: () => void;
}) {
  const { t } = usePreferences();

  const isMac = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform || navigator.userAgent || '');

  return (
    <Show when={props.visible}>
      <div class="ps-dirty-bar-wrap" role="region" aria-live="polite">
        <div class="ps-dirty-bar">
          <span class="ps-dirty-bar-text">{t('desktop.projects.settingsUnsavedChanges')}</span>
          <div class="ps-dirty-bar-actions">
            <button type="button" class="project-ghost-btn" disabled={props.saving} onClick={props.onDiscard}>
              {t('desktop.projects.settingsDiscardChanges')}
            </button>
            <button
              type="button"
              class="project-neutral-cta"
              disabled={props.saving || props.disabled}
              onClick={props.onSave}
            >
              <span>
                {props.saving
                  ? t('desktop.projects.saving')
                  : (props.saveLabel ?? t('desktop.projects.settingsSaveChanges'))}
              </span>
              <kbd class="ps-dirty-kbd">{isMac ? '⌘S' : 'Ctrl+S'}</kbd>
            </button>
          </div>
        </div>
      </div>
    </Show>
  );
}
