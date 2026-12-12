import { type AvatarEntityKind, groupedAvatarPresets, presetAvatar } from '@tidehand/avatar-kit';
import { createEffect, For } from 'solid-js';
import { usePreferences } from '../../i18n/preferences';
import { EntityAvatar } from './EntityAvatar';

export function PresetBrowser(props: {
  entity: AvatarEntityKind;
  selected?: string;
  disabled?: boolean;
  onPick: (id: string) => void;
}) {
  const { t } = usePreferences();
  let list!: HTMLDivElement;
  // Move only this list. Scrolling the entire editor would displace its header.
  createEffect(
    () => props.selected,
    (id) => {
      if (!id) return;
      const reveal = () => {
        const button = list.querySelector<HTMLElement>('[aria-pressed="true"]');
        if (!button) return;
        const bounds = list.getBoundingClientRect();
        const rect = button.getBoundingClientRect();
        if (rect.top >= bounds.top && rect.bottom <= bounds.bottom) return;
        const section = button.closest('section')?.getBoundingClientRect();
        list.scrollTop +=
          section && section.height <= bounds.height
            ? section.top - bounds.top
            : rect.top - bounds.top - (bounds.height - rect.height) / 2;
      };
      const raf = requestAnimationFrame(reveal);
      return () => cancelAnimationFrame(raf);
    },
  );

  return (
    <div class="avatar-picker-library" ref={list}>
      <For each={groupedAvatarPresets(props.entity)}>
        {({ title: key, items }) => (
          <section aria-label={t(key)}>
            <h4>{t(key)}</h4>
            <div class="avatar-picker-grid">
              <For each={items}>
                {(item) => (
                  <button
                    type="button"
                    class="avatar-picker-cell"
                    title={t(item.nameKey)}
                    aria-label={t(item.nameKey)}
                    aria-pressed={props.selected === item.id ? 'true' : 'false'}
                    disabled={props.disabled}
                    onClick={() => props.onPick(item.id)}
                  >
                    <EntityAvatar entity={props.entity} config={presetAvatar(item.id)} size="md" />
                  </button>
                )}
              </For>
            </div>
          </section>
        )}
      </For>
    </div>
  );
}
