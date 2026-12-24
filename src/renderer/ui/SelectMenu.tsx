import { Portal } from '@solidjs/web';
import { createEffect, createMemo, createSignal, createUniqueId, For, Show } from 'solid-js';
import { Icon } from './icons';
import { createPresence } from './motion/createPresence';
import {
  computeSelectMenuPosition,
  SELECT_MENU_DEFAULT_MAX_HEIGHT,
  type SelectMenuCoords,
} from './select-menu-position';

export { computeSelectMenuPosition, type SelectMenuCoords };

export interface SelectMenuOption {
  value: string;
  label: string;
  description?: string;
  disabled?: boolean;
}

/**
 * Unified, accessible custom dropdown menu replacing native HTML `<select>` controls.
 * Renders its popup inside the nearest ancestor `<dialog>` (Top Layer safe) or `document.body`,
 * with Scheme 1 row grammar (transparent active row + 6px coral dot, single light `--quiet` hover).
 */
export function SelectMenu(props: {
  value: string;
  options: readonly SelectMenuOption[];
  onChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  ariaLabel?: string;
  title?: string;
  variant?: 'field' | 'compact' | 'ghost';
  align?: 'start' | 'end';
  class?: string;
  id?: string;
}) {
  const listboxId = createUniqueId();
  const [open, setOpen] = createSignal(false);
  const [highlightIndex, setHighlightIndex] = createSignal(-1);
  const [coords, setCoords] = createSignal<SelectMenuCoords>({
    top: 0,
    left: 0,
    minWidth: 180,
    maxHeight: SELECT_MENU_DEFAULT_MAX_HEIGHT,
    openUpward: false,
  });

  let triggerRef: HTMLButtonElement | undefined;
  let menuRef: HTMLDivElement | undefined;
  const presence = createPresence(open, { exitMs: 140, element: () => menuRef });

  const selectedOption = createMemo(() => props.options.find((item) => item.value === props.value));
  const displayLabel = () => selectedOption()?.label ?? props.placeholder ?? props.value;
  const variant = () => props.variant ?? 'field';

  function portalMount(): Element {
    const dialog = triggerRef?.closest('dialog');
    return dialog ?? document.body;
  }

  function updatePosition() {
    if (!triggerRef) return;
    const rect = triggerRef.getBoundingClientRect();
    const estHeight = Math.min(SELECT_MENU_DEFAULT_MAX_HEIGHT, Math.max(44, props.options.length * 36 + 12));
    const computed = computeSelectMenuPosition(
      { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width },
      { width: window.innerWidth, height: window.innerHeight },
      props.align ?? 'start',
      estHeight,
    );
    // Defensive containing-block compensation: if an ancestor <dialog> still has an active transform
    // (e.g., opened within its entrance transition), convert viewport coords to the dialog's local box.
    const dialog = triggerRef.closest('dialog');
    if (dialog && getComputedStyle(dialog).transform !== 'none') {
      const dr = dialog.getBoundingClientRect();
      setCoords({
        ...computed,
        top: Math.round(computed.top - dr.top),
        left: Math.round(computed.left - dr.left),
      });
      return;
    }
    setCoords(computed);
  }

  function openMenu(fromKeyboard = false) {
    if (props.disabled || props.options.length === 0) return;
    updatePosition();
    if (fromKeyboard) {
      const currentIdx = props.options.findIndex((o) => o.value === props.value && !o.disabled);
      const firstEnabled = props.options.findIndex((o) => !o.disabled);
      setHighlightIndex(currentIdx >= 0 ? currentIdx : firstEnabled);
    } else {
      setHighlightIndex(-1);
    }
    setOpen(true);
  }

  function closeMenu(restoreFocus = false) {
    setOpen(false);
    setHighlightIndex(-1);
    if (restoreFocus) triggerRef?.focus();
  }

  function chooseOption(option: SelectMenuOption) {
    if (option.disabled) return;
    if (option.value !== props.value) {
      props.onChange(option.value);
    }
    closeMenu(true);
  }

  function moveHighlight(step: 1 | -1) {
    const list = props.options;
    if (!list.length) return;
    let idx = highlightIndex();
    if (idx < 0) {
      const currentIdx = list.findIndex((o) => o.value === props.value && !o.disabled);
      idx = currentIdx >= 0 ? currentIdx : step > 0 ? -1 : 0;
    }
    for (let i = 0; i < list.length; i++) {
      idx = (idx + step + list.length) % list.length;
      if (!list[idx]?.disabled) {
        setHighlightIndex(idx);
        return;
      }
    }
  }

  function handleTriggerKeyDown(event: KeyboardEvent) {
    if (props.disabled) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open()) {
        openMenu(true);
      } else {
        moveHighlight(event.key === 'ArrowDown' ? 1 : -1);
      }
    } else if (event.key === 'Home' && open()) {
      event.preventDefault();
      const first = props.options.findIndex((o) => !o.disabled);
      if (first >= 0) setHighlightIndex(first);
    } else if (event.key === 'End' && open()) {
      event.preventDefault();
      for (let i = props.options.length - 1; i >= 0; i--) {
        if (!props.options[i]?.disabled) {
          setHighlightIndex(i);
          break;
        }
      }
    } else if ((event.key === 'Enter' || event.key === ' ') && open()) {
      event.preventDefault();
      const opt = props.options[highlightIndex()];
      if (opt && !opt.disabled) chooseOption(opt);
    } else if (event.key === 'Escape' && open()) {
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
    } else if (event.key === 'Tab' && open()) {
      closeMenu(false);
    }
  }

  createEffect(
    () => open(),
    (isOpen) => {
      if (!isOpen) return;
      const onPointerDown = (event: PointerEvent) => {
        const target = event.target as Node | null;
        if (!target) return;
        if (triggerRef?.contains(target) || menuRef?.contains(target)) return;
        closeMenu(false);
      };
      const onScroll = (event: Event) => {
        if (menuRef && event.target instanceof Node && menuRef.contains(event.target)) return;
        updatePosition();
      };
      const onResize = () => updatePosition();
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          closeMenu(true);
        }
      };

      document.addEventListener('pointerdown', onPointerDown, true);
      window.addEventListener('scroll', onScroll, true);
      window.addEventListener('resize', onResize);
      document.addEventListener('keydown', onKeyDown, true);
      return () => {
        document.removeEventListener('pointerdown', onPointerDown, true);
        window.removeEventListener('scroll', onScroll, true);
        window.removeEventListener('resize', onResize);
        document.removeEventListener('keydown', onKeyDown, true);
      };
    },
  );

  // Scroll highlighted option into view when navigating via keyboard.
  createEffect(
    () => (open() ? highlightIndex() : -1),
    (idx) => {
      if (idx < 0 || !menuRef) return;
      const node = menuRef.querySelector<HTMLElement>(`[data-option-index="${idx}"]`);
      node?.scrollIntoView({ block: 'nearest' });
    },
  );

  const triggerClass = () =>
    [
      'select-menu-trigger',
      `is-${variant()}`,
      open() ? 'is-open' : '',
      !selectedOption() && props.placeholder ? 'is-placeholder' : '',
      props.class ?? '',
    ]
      .filter(Boolean)
      .join(' ');

  return (
    <>
      <button
        ref={triggerRef}
        id={props.id}
        type="button"
        role="combobox"
        class={triggerClass()}
        aria-label={props.ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open() ? 'true' : 'false'}
        aria-controls={open() ? listboxId : undefined}
        title={props.title ?? displayLabel()}
        disabled={props.disabled}
        onClick={(event) => {
          event.stopPropagation();
          if (open()) closeMenu(false);
          else openMenu();
        }}
        onKeyDown={handleTriggerKeyDown}
      >
        <span class="select-menu-value">{displayLabel()}</span>
        <span class="select-menu-caret" aria-hidden="true">
          <Icon name="down" />
        </span>
      </button>

      <Show when={presence.mounted()}>
        <Portal mount={portalMount()}>
          <div
            ref={menuRef}
            id={listboxId}
            role="listbox"
            aria-label={props.ariaLabel}
            data-state={presence.state()}
            class={coords().openUpward ? 'select-menu-popover is-upward' : 'select-menu-popover'}
            style={{
              top: `${coords().top}px`,
              left: `${coords().left}px`,
              'min-width': `${coords().minWidth}px`,
              'max-height': `${coords().maxHeight}px`,
            }}
            onAnimationEnd={presence.onAnimationEnd}
            onTransitionEnd={presence.onTransitionEnd}
            onPointerDown={(event) => event.stopPropagation()}
            onPointerLeave={() => setHighlightIndex(-1)}
          >
            <For each={props.options} keyed={(item) => item.value}>
              {(item, index) => {
                const isSelected = () => item().value === props.value;
                const isHighlighted = () => index() === highlightIndex();
                const optionClass = () =>
                  ['select-menu-option', isSelected() ? 'is-selected' : '', isHighlighted() ? 'is-highlighted' : '']
                    .filter(Boolean)
                    .join(' ');
                return (
                  <button
                    type="button"
                    role="option"
                    data-option-index={index()}
                    data-value={item().value}
                    aria-selected={isSelected() ? 'true' : 'false'}
                    disabled={item().disabled}
                    class={optionClass()}
                    onPointerEnter={() => {
                      if (!item().disabled) setHighlightIndex(index());
                    }}
                    onClick={(event) => {
                      event.stopPropagation();
                      chooseOption(item());
                    }}
                  >
                    <span class="select-menu-option-main">
                      <Show when={isSelected()}>
                        <span class="select-menu-dot" aria-hidden="true" />
                      </Show>
                      <span class="select-menu-option-copy">
                        <span class="select-menu-option-label">{item().label}</span>
                        <Show when={item().description}>
                          {(desc) => <small class="select-menu-option-desc">{desc()}</small>}
                        </Show>
                      </span>
                    </span>
                  </button>
                );
              }}
            </For>
          </div>
        </Portal>
      </Show>
    </>
  );
}
