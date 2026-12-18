import {
  type AvatarEntityKind,
  type AvatarStyleId,
  avatarStylePacks,
  groupedAvatarPresets,
  presetAvatar,
} from '@tidehand/avatar-kit';
import { createEffect, For, Show } from 'solid-js';
import { usePreferences } from '../../i18n/preferences';
import { EntityAvatar } from './EntityAvatar';

export function PresetBrowser(props: {
  entity: AvatarEntityKind;
  style: AvatarStyleId;
  onStyleChange: (next: AvatarStyleId) => void;
  selected?: string;
  disabled?: boolean;
  onPick: (id: string) => void;
}) {
  const { t } = usePreferences();
  let list!: HTMLDivElement;
  let styleBar: HTMLDivElement | undefined;
  const packs = () => avatarStylePacks(props.entity);
  const sections = () => groupedAvatarPresets(props.entity, props.style);

  createEffect(
    () => props.style,
    () => {
      const revealPill = () => {
        const active = styleBar?.querySelector<HTMLElement>('[aria-pressed="true"]');
        active?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
      };
      const raf = requestAnimationFrame(revealPill);
      return () => cancelAnimationFrame(raf);
    },
  );

  // Move only this list. Scrolling the entire editor would displace its header.
  createEffect(
    () => ({ id: props.selected, style: props.style }),
    ({ id }) => {
      const reveal = () => {
        if (!id) {
          list.scrollTop = 0;
          return;
        }
        const button = list.querySelector<HTMLElement>('[aria-pressed="true"]');
        if (!button) {
          list.scrollTop = 0;
          return;
        }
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
    <div class="avatar-picker-presets">
      <Show when={packs().length > 1}>
        <div
          ref={styleBar}
          class="avatar-picker-style-bar"
          role="group"
          aria-label={t('common.avatar.styleLabel')}
          onWheel={(e) => {
            const el = e.currentTarget;
            if (el.scrollWidth <= el.clientWidth) return;
            if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
              el.scrollLeft += e.deltaY;
              e.preventDefault();
            }
          }}
        >
          <For each={packs()}>
            {(pack) => (
              <button
                type="button"
                class={['avatar-picker-style-pill', { 'is-active': props.style === pack.id }]}
                aria-pressed={props.style === pack.id ? 'true' : 'false'}
                data-avatar-style={pack.id}
                onClick={() => props.onStyleChange(pack.id)}
              >
                {t(pack.title)}
              </button>
            )}
          </For>
        </div>
      </Show>
      <div class="avatar-picker-library" ref={list}>
        <For each={sections()}>
          {({ title: key, items }) => (
            <section aria-label={t(key)}>
              <h4>{t(key)}</h4>
              <div class="avatar-picker-grid">
                <For each={items}>
                  {(item) => (
                    <button
                      type="button"
                      class="avatar-picker-cell"
                      data-avatar-hover={item.style !== 'default' ? '' : undefined}
                      title={t(item.nameKey)}
                      aria-label={t(item.nameKey)}
                      aria-pressed={props.selected === item.id ? 'true' : 'false'}
                      disabled={props.disabled}
                      onClick={() => props.onPick(item.id)}
                    >
                      <EntityAvatar
                        entity={props.entity}
                        config={presetAvatar(item.id)}
                        size="md"
                        hoverWake={item.style !== 'default' && !props.disabled}
                      />
                    </button>
                  )}
                </For>
              </div>
            </section>
          )}
        </For>
      </div>
    </div>
  );
}
