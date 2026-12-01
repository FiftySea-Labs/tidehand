/**
 * Desktop Appearance App Icon radio picker.
 *
 * Uses Vite-bundled 128px squircle previews derived from `design/brand/icons/`
 * so every selectable variant renders instantaneously with keyboard support.
 */

import { For } from 'solid-js';
import { APP_ICON_CATALOG, APP_ICON_IDS, type AppIconId } from '../../../shared/app-icons';
import { useI18n, usePreferences } from '../../i18n/preferences';

const PREVIEW_URLS = import.meta.glob<string>('../../assets/app-icons/*.png', {
  eager: true,
  query: '?url',
  import: 'default',
});

function previewUrl(iconId: AppIconId): string {
  return PREVIEW_URLS[`../../assets/app-icons/${iconId}.png`] ?? '';
}

export interface AppIconPickerProps {
  value: AppIconId;
  onChange: (iconId: AppIconId) => void;
}

export function AppIconPicker(props: AppIconPickerProps) {
  const { i18nT } = usePreferences();
  const { t: ti } = useI18n();

  function handleKeyDown(event: KeyboardEvent, currentIndex: number) {
    const step =
      event.key === 'ArrowRight' || event.key === 'ArrowDown'
        ? 1
        : event.key === 'ArrowLeft' || event.key === 'ArrowUp'
          ? -1
          : 0;
    if (!step) return;
    event.preventDefault();
    const nextIndex = (currentIndex + step + APP_ICON_IDS.length) % APP_ICON_IDS.length;
    const nextId = APP_ICON_IDS[nextIndex];
    props.onChange(nextId);
    const parent = (event.currentTarget as HTMLElement | null)?.parentElement;
    (parent?.children[nextIndex] as HTMLElement | undefined)?.focus();
  }

  return (
    <div class="app-icon-picker" role="radiogroup" aria-label={i18nT('desktop.settingsGeneral.appIcon')}>
      <For each={APP_ICON_CATALOG}>
        {(item, index) => {
          const selected = () => props.value === item.id;
          const label = () => ti(item.labelKey);
          return (
            <button
              type="button"
              role="radio"
              class="app-icon-tile"
              data-app-icon-id={item.id}
              aria-checked={selected() ? 'true' : 'false'}
              aria-label={label()}
              title={label()}
              tabindex={selected() ? 0 : -1}
              onClick={() => props.onChange(item.id)}
              onKeyDown={(e) => handleKeyDown(e, index())}
            >
              <span class="app-icon-frame">
                <img class="app-icon-img" src={previewUrl(item.id)} alt="" draggable={false} />
              </span>
              <span class="app-icon-label">{label()}</span>
            </button>
          );
        }}
      </For>
    </div>
  );
}
