import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import { usePreferences } from '../../i18n/preferences';
import { AnchoredMenuPortal } from '../../ui/AnchoredMenuPortal';
import { Icon } from '../../ui/icons';

export interface RouteCandidateOption {
  value: string;
  label: string;
  group: string;
  sublabel?: string;
  searchText: string;
}

/**
 * Searchable, connection-grouped popover selector for adding available sources
 * or picking a preview model in a Smart Route without scrolling through an unsearchable flat dropdown.
 */
export function RouteCandidatePicker(props: {
  id?: string;
  ariaLabel: string;
  placeholder: string;
  disabled?: boolean;
  options: readonly RouteCandidateOption[];
  onSelect: (value: string) => void;
}) {
  const { t } = usePreferences();
  const [open, setOpen] = createSignal(false);
  const [query, setQuery] = createSignal('');
  const [activeIdx, setActiveIdx] = createSignal(0);
  let triggerRef: HTMLButtonElement | undefined;
  let inputRef: HTMLInputElement | undefined;
  let listRef: HTMLDivElement | undefined;

  const filtered = createMemo(() => {
    const term = query().trim().toLocaleLowerCase();
    if (!term) return props.options;
    const tokens = term.split(/\s+/).filter(Boolean);
    return props.options.filter((opt) => {
      const hay = opt.searchText.toLocaleLowerCase();
      return tokens.every((tok) => hay.includes(tok));
    });
  });

  const grouped = createMemo(() => {
    const map = new Map<string, RouteCandidateOption[]>();
    for (const opt of filtered()) {
      const list = map.get(opt.group) ?? [];
      list.push(opt);
      map.set(opt.group, list);
    }
    return [...map.entries()].map(([group, items]) => ({ group, items }));
  });

  // Visual-order flat array matching grouped sections so keyboard navigation never jumps between groups.
  const orderedItems = createMemo(() => grouped().flatMap((section) => section.items));
  const indexByValue = createMemo(() => new Map(orderedItems().map((item, idx) => [item.value, idx])));

  createEffect(open, (isOpen) => {
    if (isOpen) {
      setQuery('');
      setActiveIdx(0);
      queueMicrotask(() => inputRef?.focus());
    }
  });

  createEffect(
    () => orderedItems().length,
    (len) => {
      setActiveIdx((cur) => (len === 0 ? 0 : Math.min(cur, len - 1)));
    },
  );

  createEffect(
    () => ({ isOpen: open(), idx: activeIdx() }),
    ({ isOpen, idx }) => {
      if (!isOpen || !listRef) return;
      const el = listRef.querySelector<HTMLElement>(`[data-candidate-idx="${idx}"]`);
      el?.scrollIntoView({ block: 'nearest' });
    },
  );

  function closeAndReturnFocus() {
    setOpen(false);
    triggerRef?.focus();
  }

  function pick(value: string) {
    props.onSelect(value);
    closeAndReturnFocus();
  }

  return (
    <div class="route-candidate-picker">
      <button
        ref={triggerRef}
        id={props.id}
        type="button"
        class="route-candidate-trigger"
        aria-haspopup="listbox"
        aria-expanded={open() ? 'true' : 'false'}
        aria-label={props.ariaLabel}
        disabled={props.disabled}
        onClick={() => setOpen((v) => !v)}
      >
        <span class="route-candidate-trigger-label">{props.placeholder}</span>
        <Icon name="down" size="xs" />
      </button>

      <AnchoredMenuPortal
        open={open()}
        anchorEl={triggerRef}
        align="start"
        minWidth={320}
        maxHeight={360}
        role="dialog"
        ariaLabel={props.ariaLabel}
        class="route-candidate-popover"
        onClose={() => setOpen(false)}
      >
        <div class="route-candidate-search">
          <Icon name="search" size="sm" />
          <input
            ref={inputRef}
            type="text"
            class="route-candidate-search-input"
            placeholder={t('desktop.settingsModels.searchModels')}
            aria-label={t('desktop.settingsModels.searchModels')}
            value={query()}
            onInput={(e) => {
              setQuery(e.currentTarget.value);
              setActiveIdx(0);
            }}
            onKeyDown={(e) => {
              if (e.isComposing || e.keyCode === 229) return;
              if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                closeAndReturnFocus();
                return;
              }
              const items = orderedItems();
              if (e.key === 'ArrowDown' && items.length > 0) {
                e.preventDefault();
                setActiveIdx((cur) => (cur + 1) % items.length);
              } else if (e.key === 'ArrowUp' && items.length > 0) {
                e.preventDefault();
                setActiveIdx((cur) => (cur - 1 + items.length) % items.length);
              } else if (e.key === 'Enter' && items.length > 0) {
                e.preventDefault();
                const hit = items[activeIdx()] ?? items[0];
                if (hit) pick(hit.value);
              }
            }}
          />
          <Show when={query()}>
            <button
              type="button"
              class="route-candidate-search-clear"
              aria-label={t('common.action.clear')}
              onClick={() => {
                setQuery('');
                setActiveIdx(0);
                inputRef?.focus();
              }}
            >
              <Icon name="close" size="xs" />
            </button>
          </Show>
        </div>

        <div ref={listRef} class="route-candidate-list" role="listbox" aria-label={props.ariaLabel}>
          <Show
            when={orderedItems().length > 0}
            fallback={<p class="muted route-candidate-empty">{t('desktop.settingsModels.noMatchingModels')}</p>}
          >
            <For each={grouped()}>
              {(section) => (
                <div class="route-candidate-group">
                  <Show when={section.group}>
                    <div class="route-candidate-group-label">{section.group}</div>
                  </Show>
                  <For each={section.items}>
                    {(opt) => {
                      const flatIndex = () => indexByValue().get(opt.value) ?? -1;
                      const isActive = () => flatIndex() === activeIdx();
                      return (
                        <button
                          type="button"
                          role="option"
                          data-candidate-idx={flatIndex()}
                          aria-selected={isActive() ? 'true' : 'false'}
                          class={['route-candidate-option', { 'is-active': isActive() }]}
                          onMouseEnter={() => {
                            const idx = flatIndex();
                            if (idx >= 0) setActiveIdx(idx);
                          }}
                          onClick={() => pick(opt.value)}
                        >
                          <span class="route-candidate-option-name">{opt.label}</span>
                          <Show when={opt.sublabel}>
                            {(sub) => <span class="route-candidate-option-sub">{sub()}</span>}
                          </Show>
                        </button>
                      );
                    }}
                  </For>
                </div>
              )}
            </For>
          </Show>
        </div>
      </AnchoredMenuPortal>
    </div>
  );
}
