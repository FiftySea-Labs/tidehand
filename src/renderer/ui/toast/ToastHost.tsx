import { Portal } from '@solidjs/web';
import { createEffect, createMemo, createSignal, For, Show, type Accessor } from 'solid-js';
import { usePreferences } from '../../i18n/preferences';
import { Icon, type IconName } from '../icons';
import { captureVerticalPositions, playVerticalFlip } from '../motion/flip';
import {
  pauseAllToastTimers,
  resolveToastViewportPosition,
  resumeAllToastTimers,
  toast,
  useActiveToasts,
  useToastTopLayerSeq,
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

function ToastPill(props: { item: Accessor<ToastRecord> }) {
  const { t } = usePreferences();
  const [multiline, setMultiline] = createSignal(false);
  let msgEl: HTMLSpanElement | undefined;

  const iconName = () => props.item().icon ?? TONE_DEFAULT_ICON[props.item().tone];
  const hasActions = () => Boolean(props.item().action || props.item().secondaryAction);
  const hasTrailing = () => hasActions() || props.item().dismissible;
  const role = () => (props.item().tone === 'error' ? 'alert' : 'status');
  const ariaLive = () => (props.item().tone === 'error' ? 'assertive' : 'polite');

  createEffect(
    () => props.item().message,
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
        toast.dismiss(props.item().id);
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
      data-toast-id={props.item().id}
      data-tone={props.item().tone}
      data-state={props.item().exiting ? 'exiting' : 'entering'}
      data-testid={props.item().testId ?? 'th-toast'}
      onMouseEnter={() => {
        toast.pause(props.item().id, 'hover');
      }}
      onMouseLeave={() => {
        toast.resume(props.item().id, 'hover');
      }}
      onFocusIn={() => {
        toast.pause(props.item().id, 'focus');
      }}
      onFocusOut={(event) => {
        if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) {
          return;
        }
        toast.resume(props.item().id, 'focus');
      }}
    >
      <span class="th-toast-icon" aria-hidden="true">
        <Icon name={iconName()} size="sm" />
      </span>
      <span ref={msgEl} class="th-toast-message">
        {props.item().message}
      </span>

      <Show when={hasActions()}>
        <span class="th-toast-divider" aria-hidden="true" />
        <span class="th-toast-actions">
          <Show when={props.item().secondaryAction}>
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
          <Show when={props.item().action}>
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

      <Show when={props.item().dismissible}>
        <button
          type="button"
          class="th-toast-close-btn"
          aria-label={t('common.action.close')}
          onClick={() => toast.dismiss(props.item().id)}
        >
          <Icon name="close" size="xs" />
        </button>
      </Show>
    </div>
  );
}

/**
 * Global Desktop Toast host. Renders in a top-level `document.body` Portal
 * promoted into the browser Top Layer (`popover="manual"`) so transient toasts
 * stay visible and interactive above both composer fade curtains and open
 * native `<dialog>` modals. Pass `inline` in isolated component tests.
 */
export function ToastHost(props: { inline?: boolean } = {}) {
  const items = useActiveToasts();
  const topLayerSeq = useToastTopLayerSeq();
  const position = createMemo(() => resolveToastViewportPosition());
  const [regionEl, setRegionEl] = createSignal<HTMLDivElement>();
  let prevToastTops = new Map<string, number>();

  createEffect(
    () => ({
      ids: items()
        .map((item) => item.id)
        .join('|'),
      host: regionEl(),
    }),
    ({ host }) => {
      if (host && prevToastTops.size > 0) {
        playVerticalFlip(host, '.th-toast-pill', 'data-toast-id', prevToastTops, 200);
      }
      prevToastTops = captureVerticalPositions(host, '.th-toast-pill', 'data-toast-id');
    },
  );

  createEffect(
    () => true,
    () => {
      if (typeof document === 'undefined') return;
      const onVisibility = () => {
        if (document.visibilityState === 'hidden') {
          pauseAllToastTimers('hidden');
        } else {
          resumeAllToastTimers('hidden');
        }
      };
      document.addEventListener('visibilitychange', onVisibility);
      return () => document.removeEventListener('visibilitychange', onVisibility);
    },
  );

  // Resolve portal mount target: when a native `<dialog>.showModal()` is open,
  // mounting inside the topmost open dialog prevents HTML modal inertness from
  // blocking pointer events on toast actions/close buttons, while `popover="manual"`
  // still lifts the region into the browser Top Layer above the dialog & backdrop.
  const portalMount = createMemo<HTMLElement | undefined>(() => {
    void topLayerSeq();
    void items().length;
    if (typeof document === 'undefined') return undefined;
    const openDialogs = document.querySelectorAll<HTMLDialogElement>('dialog[open]');
    if (openDialogs.length > 0) {
      return openDialogs[openDialogs.length - 1];
    }
    return document.body ?? undefined;
  });

  // Promote the toast region to the top of the browser Top Layer when mounted or
  // when a modal `<dialog[open]>` is active (avoiding redundant hide/show cycles
  // on normal stacked toasts so already-visible pills never replay enter motion).
  createEffect(
    () => ({
      el: regionEl(),
      mount: portalMount(),
      seq: topLayerSeq(),
      count: items().length,
      inline: Boolean(props.inline),
    }),
    ({ el, mount, count, inline }) => {
      if (inline || !el || count === 0) return;
      if (typeof el.showPopover !== 'function') return;
      try {
        const isOpen = typeof el.matches === 'function' && el.matches(':popover-open');
        const insideModal = mount?.tagName === 'DIALOG';
        if (isOpen && insideModal && typeof el.hidePopover === 'function') {
          el.hidePopover();
          el.showPopover();
        } else if (!isOpen) {
          el.showPopover();
        }
      } catch {
        // Ignore if environment does not support manual popovers.
      }
      return () => {
        if (typeof el.hidePopover === 'function') {
          try {
            if (typeof el.matches !== 'function' || el.matches(':popover-open')) {
              el.hidePopover();
            }
          } catch {
            // Already closed or disconnected.
          }
        }
      };
    },
  );

  const renderRegion = () => (
    <div
      ref={setRegionEl}
      popover={props.inline ? undefined : 'manual'}
      class="th-toast-region"
      data-toast-region="bottom-center"
      style={{
        '--toast-bottom-offset': `${position().bottomPx}px`,
        '--toast-center-x': position().leftCss,
      }}
    >
      <For each={items()} keyed={(item) => item.id}>
        {(item) => <ToastPill item={item} />}
      </For>
    </div>
  );

  return (
    <Show when={items().length > 0}>
      <Show when={!props.inline && portalMount()} fallback={renderRegion()}>
        {(mount) => <Portal mount={mount()}>{renderRegion()}</Portal>}
      </Show>
    </Show>
  );
}
