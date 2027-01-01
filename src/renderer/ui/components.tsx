import type { DesktopStaticKey } from '@tidehand/i18n/desktop';
import type { JSX } from '@solidjs/web';
import {
  createEffect,
  createSignal,
  createUniqueId,
  For,
  onCleanup,
  onSettled,
  Show,
  type ParentProps,
} from 'solid-js';
import { usePreferences } from '../i18n/preferences';
import { Icon, type IconName } from './icons';
import { isReducedMotion } from './motion/reduced-motion';

export function IconButton(props: {
  icon: IconName;
  label: string;
  onClick?: (event: MouseEvent) => void;
  active?: boolean;
  expanded?: boolean;
  disabled?: boolean;
  class?: string;
  elementRef?: (element: HTMLButtonElement) => void;
}) {
  return (
    <button
      ref={props.elementRef}
      type="button"
      class={`icon-button ${props.class ?? ''}`}
      aria-label={props.label}
      title={props.label}
      aria-pressed={props.active === undefined ? undefined : props.active ? 'true' : 'false'}
      aria-expanded={props.expanded === undefined ? undefined : props.expanded ? 'true' : 'false'}
      disabled={props.disabled}
      onClick={props.onClick}
    >
      <Icon name={props.icon} />
    </button>
  );
}

export function Action(
  props: ParentProps<{
    icon?: IconName;
    primary?: boolean;
    neutral?: boolean;
    danger?: boolean;
    disabled?: boolean;
    autoFocus?: boolean;
    'data-testid'?: string;
    onClick?: (event: MouseEvent) => void;
  }>,
) {
  return (
    <button
      type="button"
      class={
        props.danger ? 'action danger' : props.neutral ? 'action neutral' : props.primary ? 'action primary' : 'action'
      }
      disabled={props.disabled}
      autofocus={props.autoFocus}
      data-testid={props['data-testid']}
      onClick={props.onClick}
    >
      <Show when={props.icon}>{(icon) => <Icon name={icon()} />}</Show>
      {props.children}
    </button>
  );
}

export function PageHead(props: { title: string; actions?: JSX.Element }) {
  return (
    <header class="page-head">
      <h1>{props.title}</h1>
      <Show when={props.actions}>
        <div class="actions">{props.actions}</div>
      </Show>
    </header>
  );
}

export function Empty(props: ParentProps<{ icon: IconName; label: string; compact?: boolean }>) {
  return (
    <div class={props.compact ? 'empty compact' : 'empty'}>
      <span class="empty-mark">
        <Icon name={props.icon} />
      </span>
      <p>{props.label}</p>
      {props.children}
    </div>
  );
}

export function ChoiceGroup<T extends string>(props: {
  label: string;
  items: readonly { value: T; label: string; icon?: IconName }[];
  value: T;
  disabled?: boolean;
  onChange: (value: T) => void;
}) {
  let trackRef: HTMLDivElement | undefined;
  const buttonRefs = new Map<T, HTMLButtonElement>();
  const [pill, setPill] = createSignal<{ x: number; w: number; ready: boolean }>({ x: 0, w: 0, ready: false });

  function measure(val: T) {
    const track = trackRef;
    const activeBtn = buttonRefs.get(val);
    if (!track || !activeBtn) {
      setPill((prev) => (prev.ready ? { x: 0, w: 0, ready: false } : prev));
      return;
    }
    // Only render the gliding pill when all options sit on a single horizontal row.
    const buttons = [...buttonRefs.values()].filter((b) => b.isConnected);
    const firstTop = buttons[0]?.offsetTop ?? activeBtn.offsetTop;
    const singleRow = buttons.every((b) => Math.abs(b.offsetTop - firstTop) <= 2);
    if (!singleRow || activeBtn.offsetWidth <= 0) {
      setPill((prev) => (prev.ready ? { x: 0, w: 0, ready: false } : prev));
      return;
    }
    setPill({ x: activeBtn.offsetLeft, w: activeBtn.offsetWidth, ready: true });
  }

  createEffect(
    () => [props.value, props.items.map((item) => `${item.value}:${item.label}`).join('|')] as const,
    ([val]) => {
      for (const [key, el] of buttonRefs) {
        if (!el.isConnected) buttonRefs.delete(key);
      }
      measure(val);
      const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(() => measure(val)) : undefined;
      const track = trackRef;
      let ro: ResizeObserver | undefined;
      if (track && typeof ResizeObserver !== 'undefined') {
        ro = new ResizeObserver(() => measure(val));
        ro.observe(track);
        for (const btn of buttonRefs.values()) {
          if (btn.isConnected) ro.observe(btn);
        }
      }
      return () => {
        if (raf !== undefined) cancelAnimationFrame(raf);
        ro?.disconnect();
      };
    },
  );

  return (
    <div
      ref={trackRef}
      class={['choices', { 'has-sliding-pill': pill().ready }]}
      role="group"
      aria-label={props.label}
      aria-disabled={props.disabled ? 'true' : undefined}
    >
      <Show when={pill().ready}>
        <span
          class="choices-sliding-pill"
          aria-hidden="true"
          style={{
            width: `${pill().w}px`,
            transform: `translate3d(${pill().x}px, 0, 0)`,
          }}
        />
      </Show>
      <For each={props.items}>
        {(item) => (
          <button
            ref={(el) => {
              buttonRefs.set(item.value, el);
            }}
            type="button"
            disabled={props.disabled}
            aria-pressed={item.value === props.value ? 'true' : 'false'}
            onClick={() => {
              if (!props.disabled) props.onChange(item.value);
            }}
          >
            <Show when={item.icon}>{(icon) => <Icon name={icon()} />}</Show>
            {item.label}
          </button>
        )}
      </For>
    </div>
  );
}

export function KeyValues(props: { items: readonly (readonly [string, JSX.Element])[] }) {
  return (
    <dl class="key-values">
      <For each={props.items}>
        {([label, value]) => (
          <div>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        )}
      </For>
    </dl>
  );
}

const MODAL_EXIT_FALLBACK_MS = 180;

function canAnimateDialogExit(el: HTMLDialogElement | undefined): boolean {
  if (!el || isReducedMotion()) return false;
  if (typeof navigator !== 'undefined' && /\bjsdom\b/i.test(navigator.userAgent || '')) return false;
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return false;
  const duration = window.getComputedStyle(el).transitionDuration;
  return Boolean(duration && duration !== '0s' && duration !== '0ms');
}

export function Modal(
  props: ParentProps<{ title: string; onClose: () => void; class?: string; preventDismiss?: boolean }>,
) {
  const { t } = usePreferences();
  let dialog!: HTMLDialogElement;
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  const [closing, setClosing] = createSignal(false);
  const title = createUniqueId();
  const opener = document.activeElement;
  onSettled(() => dialog.showModal());

  let notifiedClose = false;
  const isDialogOpen = () => Boolean(dialog && (dialog.open || dialog.hasAttribute('open')));

  function clearCloseTimer() {
    if (closeTimer !== undefined) {
      clearTimeout(closeTimer);
      closeTimer = undefined;
    }
  }

  function closeNativeDialog() {
    dialog.close();
    if (!notifiedClose) restoreFocus();
  }

  function finalizeClose() {
    clearCloseTimer();
    if (isDialogOpen()) {
      closeNativeDialog();
    } else {
      restoreFocus();
    }
  }

  function requestClose() {
    if (props.preventDismiss || closing()) return;
    if (!isDialogOpen()) {
      restoreFocus();
      return;
    }
    setClosing(true);
    if (!canAnimateDialogExit(dialog)) {
      closeNativeDialog();
      return;
    }
    closeTimer = setTimeout(finalizeClose, MODAL_EXIT_FALLBACK_MS);
  }

  function restoreFocus() {
    if (notifiedClose) return;
    notifiedClose = true;
    clearCloseTimer();
    props.onClose();
    if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
  }

  onCleanup(clearCloseTimer);

  createEffect(
    () => !props.preventDismiss,
    (dismissible) => {
      if (!dismissible || typeof window === 'undefined') return;
      const onWindowKeyDown = (event: KeyboardEvent) => {
        if (
          event.key !== 'Escape' ||
          event.isComposing ||
          event.keyCode === 229 ||
          event.defaultPrevented ||
          closing() ||
          !isDialogOpen()
        ) {
          return;
        }
        const allOpenDialogs = document.querySelectorAll('dialog[open]');
        if (allOpenDialogs.length > 0 && allOpenDialogs[allOpenDialogs.length - 1] !== dialog) return;
        if (
          document.querySelector(
            '.anchored-menu-portal:not([data-state="exiting"]), .select-menu-popover:not([data-state="exiting"]), .select-menu-portal:not([data-state="exiting"])',
          )
        ) {
          return;
        }
        const inlineDismissBtn = dialog.querySelector<HTMLButtonElement>('[data-escape-dismiss="true"]');
        if (inlineDismissBtn) {
          event.preventDefault();
          inlineDismissBtn.click();
          return;
        }
        event.preventDefault();
        requestClose();
      };
      window.addEventListener('keydown', onWindowKeyDown);
      return () => window.removeEventListener('keydown', onWindowKeyDown);
    },
  );

  return (
    <dialog
      ref={dialog}
      class={`dialog ${props.class ?? ''}`}
      data-closing={closing() ? 'true' : undefined}
      aria-labelledby={title}
      onCancel={(event) => {
        if (props.preventDismiss) {
          event.preventDefault();
          return;
        }
        if (!canAnimateDialogExit(dialog)) return;
        event.preventDefault();
        requestClose();
      }}
      onTransitionEnd={(event) => {
        if (closing() && event.target === dialog && event.propertyName === 'opacity') {
          finalizeClose();
        }
      }}
      onClose={restoreFocus}
      onClick={(event) => {
        if (event.target === dialog) requestClose();
      }}
    >
      <div class="dialog-body">
        <header>
          <h2 id={title}>{props.title}</h2>
          <IconButton
            icon="close"
            label={t('desktop.base.close')}
            disabled={props.preventDismiss}
            onClick={requestClose}
          />
        </header>
        <div class="dialog-content">{props.children}</div>
      </div>
    </dialog>
  );
}

export function PreviewForm(props: ParentProps<{ finish?: DesktopStaticKey }>) {
  const { t } = usePreferences();
  return (
    <div class="preview-form">
      {props.children}
      <footer>
        <span>{t('desktop.base.unavailable')}</span>
        <Action primary disabled>
          {t(props.finish ?? 'desktop.base.save')}
        </Action>
      </footer>
    </div>
  );
}

export function Field(props: {
  label: string;
  value?: string;
  multiline?: boolean;
  type?: 'text' | 'time' | 'url' | 'date' | 'search' | 'password' | 'number' | 'datetime-local';
  required?: boolean;
  disabled?: boolean;
  placeholder?: string;
  rows?: number;
  onInput?: (value: string) => void;
  onBlur?: () => void;
}) {
  return (
    <label class="field">
      <span>{props.label}</span>
      <Show
        when={props.multiline}
        fallback={
          <input
            type={props.type ?? 'text'}
            step={props.type === 'number' ? 'any' : undefined}
            value={props.value ?? ''}
            required={props.required}
            disabled={props.disabled}
            placeholder={props.placeholder}
            onInput={(event) => props.onInput?.(event.currentTarget.value)}
            onBlur={() => props.onBlur?.()}
          />
        }
      >
        <textarea
          rows={props.rows ?? 3}
          value={props.value ?? ''}
          required={props.required}
          disabled={props.disabled}
          placeholder={props.placeholder}
          onInput={(event) => props.onInput?.(event.currentTarget.value)}
          onBlur={() => props.onBlur?.()}
        />
      </Show>
    </label>
  );
}
