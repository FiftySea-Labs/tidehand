import { Portal } from '@solidjs/web';
import { createEffect, createSignal, For, Show } from 'solid-js';
import { usePreferences } from '../../i18n/preferences';
import { Icon, type IconName } from '../icons';
import {
  pauseAllToastTimers,
  resolveToastViewportPosition,
  resumeAllToastTimers,
  toast,
  useActiveToasts,
  type ToastAction,
  type ToastRecord,
  type ToastTone,
} from './toast-store';
import './toast.css';

const TONE_DEFAULT_ICON: Record<ToastTone, IconName> = {
  neutral: 'check',
  info: 'alertCircle',
  success: 'checkCircle',
  warning: 'alertCircle',
  error: 'closeCircle',
};

function ToastPill(props: { item: ToastRecord }) {
  const { t } = usePreferences();
  const [multiline, setMultiline] = createSignal(false);
  let msgEl: HTMLSpanElement | undefined;
  let hovering = false;
  let focused = false;

  const iconName = () => props.item.icon ?? TONE_DEFAULT_ICON[props.item.tone];
  const hasActions = () => Boolean(props.item.action || props.item.secondaryAction);
  const hasTrailing = () => hasActions() || props.item.dismissible;
  const role = () => (props.item.tone === 'error' ? 'alert' : 'status');
  const ariaLive = () => (props.item.tone === 'error' ? 'assertive' : 'polite');

  const resumeIfIdle = () => {
    if (!hovering && !focused) {
      toast.resume(props.item.id);
    }
  };

  createEffect(
    () => props.item.message,
    (msg) => {
      const node = msgEl;
      if (!node) return;
      const measure = () => {
        const style = typeof getComputedStyle === 'function' ? getComputedStyle(node) : undefined;
        const lineHeight = style ? Number.parseFloat(style.lineHeight) : Number.NaN;
        const rect = node.getBoundingClientRect();
        if (Number.isFinite(lineHeight) && lineHeight > 0 && rect.height > 0) {
          setMultiline(rect.height > lineHeight + 2);
        } else {
          setMultiline(msg.includes('\n'));
        }
      };
      measure();
      if (typeof ResizeObserver === 'undefined') return;
      const observer = new ResizeObserver(measure);
      observer.observe(node);
      return () => observer.disconnect();
    },
  );

  function triggerAction(action: ToastAction) {
    try {
      action.onClick();
    } finally {
      if (!action.keepOpen) {
        toast.dismiss(props.item.id);
      }
    }
  }

  return (
    <div
      class={[
        'th-toast-pill',
        {
          'has-trailing': hasTrailing(),
          'is-multiline': multiline(),
        },
      ]}
      role={role()}
      aria-live={ariaLive()}
      data-toast-id={props.item.id}
      data-tone={props.item.tone}
      data-state={props.item.exiting ? 'exiting' : 'entering'}
      data-testid={props.item.testId ?? 'th-toast'}
      onMouseEnter={() => {
        hovering = true;
        toast.pause(props.item.id);
      }}
      onMouseLeave={() => {
        hovering = false;
        resumeIfIdle();
      }}
      onFocusIn={() => {
        focused = true;
        toast.pause(props.item.id);
      }}
      onFocusOut={(event) => {
        if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) {
          return;
        }
        focused = false;
        resumeIfIdle();
      }}
    >
      <span class="th-toast-icon" aria-hidden="true">
        <Icon name={iconName()} size="sm" />
      </span>
      <span ref={msgEl} class="th-toast-message">
        {props.item.message}
      </span>

      <Show when={hasActions()}>
        <span class="th-toast-divider" aria-hidden="true" />
        <span class="th-toast-actions">
          <Show when={props.item.secondaryAction}>
            {(sec) => (
              <button
                type="button"
                class={['th-toast-action-btn', { 'is-accent': Boolean(sec().accent) }]}
                onClick={() => triggerAction(sec())}
              >
                <Show when={sec().icon}>{(ic) => <Icon name={ic()} size="xs" />}</Show>
                <span>{sec().label}</span>
                <Show when={sec().shortcut}>{(sc) => <span class="th-toast-shortcut">{sc()}</span>}</Show>
              </button>
            )}
          </Show>
          <Show when={props.item.action}>
            {(act) => (
              <button
                type="button"
                class={['th-toast-action-btn', { 'is-accent': Boolean(act().accent) }]}
                onClick={() => triggerAction(act())}
              >
                <Show when={act().icon}>{(ic) => <Icon name={ic()} size="xs" />}</Show>
                <span>{act().label}</span>
                <Show when={act().shortcut}>{(sc) => <span class="th-toast-shortcut">{sc()}</span>}</Show>
              </button>
            )}
          </Show>
        </span>
      </Show>

      <Show when={props.item.dismissible}>
        <button
          type="button"
          class="th-toast-close-btn"
          aria-label={t('common.action.close')}
          onClick={() => toast.dismiss(props.item.id)}
        >
          <Icon name="close" size="xs" />
        </button>
      </Show>
    </div>
  );
}

/**
 * Global Desktop Toast host. Renders in a top-level `document.body` Portal
 * (`z-index: 160`) so transient toasts never collide with composer fade masks
 * or cause transcript layout shifts. Pass `inline` in isolated component tests.
 */
export function ToastHost(props: { inline?: boolean } = {}) {
  const items = useActiveToasts();

  createEffect(
    () => true,
    () => {
      if (typeof document === 'undefined') return;
      const onVisibility = () => {
        if (document.visibilityState === 'hidden') {
          pauseAllToastTimers();
        } else {
          resumeAllToastTimers();
        }
      };
      document.addEventListener('visibilitychange', onVisibility);
      return () => document.removeEventListener('visibilitychange', onVisibility);
    },
  );

  const renderRegion = () => (
    <div
      class="th-toast-region"
      data-toast-region="bottom-center"
      style={{
        '--toast-bottom-offset': `${resolveToastViewportPosition().bottomPx}px`,
        '--toast-center-x': resolveToastViewportPosition().leftCss,
      }}
    >
      <For each={items()}>{(item) => <ToastPill item={item} />}</For>
    </div>
  );

  return (
    <Show when={items().length > 0}>
      <Show when={!props.inline && typeof document !== 'undefined' && document.body} fallback={renderRegion()}>
        <Portal mount={document.body}>{renderRegion()}</Portal>
      </Show>
    </Show>
  );
}
