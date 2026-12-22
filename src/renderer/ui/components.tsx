import type { DesktopStaticKey } from '@tidehand/i18n/desktop';
import type { JSX } from '@solidjs/web';
import { createUniqueId, For, onSettled, Show, type ParentProps } from 'solid-js';
import { usePreferences } from '../i18n/preferences';
import { Icon, type IconName } from './icons';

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
  return (
    <div class="choices" role="group" aria-label={props.label} aria-disabled={props.disabled ? 'true' : undefined}>
      <For each={props.items}>
        {(item) => (
          <button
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

export function Modal(props: ParentProps<{ title: string; onClose: () => void; class?: string }>) {
  const { t } = usePreferences();
  let dialog!: HTMLDialogElement;
  const title = createUniqueId();
  const opener = document.activeElement;
  onSettled(() => dialog.showModal());

  function restoreFocus() {
    props.onClose();
    if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
  }

  return (
    <dialog
      ref={dialog}
      class={`dialog ${props.class ?? ''}`}
      aria-labelledby={title}
      onClose={restoreFocus}
      onClick={(event) => {
        if (event.target === dialog) dialog.close();
      }}
    >
      <div class="dialog-body">
        <header>
          <h2 id={title}>{props.title}</h2>
          <IconButton icon="close" label={t('desktop.base.close')} onClick={() => dialog.close()} />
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
