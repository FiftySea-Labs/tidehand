import { createEffect, createSignal, createUniqueId, onCleanup, Show, untrack, type ParentProps } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { usePreferences } from '../../i18n/preferences';
import { IconButton } from '../../ui/components';
import { createPresence } from '../../ui/motion/createPresence';
import { isReducedMotion } from '../../ui/motion/reduced-motion';
import {
  clampInspectorWidth,
  INSPECTOR_DEFAULT_WIDTH,
  INSPECTOR_MAX_WIDTH,
  INSPECTOR_MIN_WIDTH,
} from './useWorkspacePanels';
import './workspace.css';

export type WorkspacePanel = {
  open: boolean;
  overlay: boolean;
  width?: number;
  setWidth?: (next: number | null) => void;
  toggle: () => void;
};

/**
 * Shared center + collapsible, resizable Quiet Inspector layout for BOT, Group, and Flow workspaces.
 * Features a centered floating entity pill, sticky compact inspector identity header,
 * left-edge drag resizer (280–480px with double-click reset), and fluid open/close motion.
 */
export function WorkspaceLayout(
  props: ParentProps<{
    panel: WorkspacePanel;
    forceInspectorOverlay?: boolean;
    splitBody?: boolean;
    fullBleed?: boolean;
    mainRef?: (element: HTMLElement) => void;
    name: string;
    inspectorLabel: string;
    inspectorTitle?: string;
    inspectorSubtitle?: string;
    inspectorMark?: JSX.Element;
    inspectorLeading?: JSX.Element;
    onEditInspectorIdentity?: () => void;
    mark: JSX.Element;
    headerLeading?: JSX.Element;
    headerCenter?: JSX.Element;
    actions?: JSX.Element;
    inspectorActions?: JSX.Element;
    scrollRef?: (element: HTMLDivElement) => void;
    scrollStageRef?: (element: HTMLDivElement) => void;
    scrollOverlay?: JSX.Element;
    inspector: JSX.Element;
    footer?: JSX.Element;
    centeredEmptyStage?: boolean;
    /** Scope key (`botId:sessionId`) so empty-stage FLIP glide plays only on in-place send, never on cross-session switches. */
    emptyStageScopeKey?: string;
    emptyTail?: JSX.Element;
  }>,
) {
  const { t } = usePreferences();
  const inspectorId = createUniqueId();
  const [resizing, setResizing] = createSignal(false);
  const effectiveOverlay = () => Boolean(props.forceInspectorOverlay || props.panel.overlay);
  const dockedOpen = () => props.panel.open && !effectiveOverlay();
  const overlayOpen = () => effectiveOverlay() && props.panel.open;
  const scrimPresence = createPresence(overlayOpen, { exitMs: 140 });
  const inspectorWidth = () => clampInspectorWidth(props.panel.width ?? INSPECTOR_DEFAULT_WIDTH);
  const canResize = () => dockedOpen() && typeof props.panel.setWidth === 'function';

  let titleButton!: HTMLButtonElement;
  let closeButton!: HTMLButtonElement;
  let mainEl: HTMLElement | undefined;
  let footerEl: HTMLDivElement | undefined;
  let wasCenteredEmpty = untrack(() => Boolean(props.centeredEmptyStage));
  let lastCenteredScopeKey = untrack(() => (props.centeredEmptyStage ? props.emptyStageScopeKey : undefined));
  let lastCenteredFooterTop: number | undefined;
  let footerGlideAnim: Animation | undefined;
  let centeredResizeObserver: ResizeObserver | undefined;

  function stopCenteredMeasure() {
    centeredResizeObserver?.disconnect();
    centeredResizeObserver = undefined;
  }

  function sampleCenteredFooterTop() {
    if (!wasCenteredEmpty || !footerEl) return;
    const top = footerEl.getBoundingClientRect().top;
    if (Number.isFinite(top) && top > 0) lastCenteredFooterTop = top;
  }

  onCleanup(() => {
    stopCenteredMeasure();
    footerGlideAnim?.cancel();
    footerGlideAnim = undefined;
  });

  // Compositor-only FLIP glide when leaving the centered empty launchpad stage in place
  // (e.g. first message send): layout snaps in a single frame without animating `flex-grow`,
  // eliminating 320ms Flexbox reflows and ResizeObserver storms while keeping the composer
  // smoothly gliding down to the bottom dock. Skips when switching across sessions/BOTs.
  createEffect(
    () => ({ centered: Boolean(props.centeredEmptyStage), scopeKey: props.emptyStageScopeKey }),
    ({ centered, scopeKey }) => {
      const prevCentered = wasCenteredEmpty;
      const prevScopeKey = lastCenteredScopeKey;
      wasCenteredEmpty = centered;
      if (!footerEl) return;
      if (centered) {
        footerGlideAnim?.cancel();
        footerGlideAnim = undefined;
        lastCenteredScopeKey = scopeKey;
        stopCenteredMeasure();
        queueMicrotask(sampleCenteredFooterTop);
        if (typeof ResizeObserver === 'function') {
          centeredResizeObserver = new ResizeObserver(sampleCenteredFooterTop);
          centeredResizeObserver.observe(footerEl);
          if (mainEl) centeredResizeObserver.observe(mainEl);
        }
        return;
      }
      stopCenteredMeasure();
      const fromTop = lastCenteredFooterTop;
      lastCenteredFooterTop = undefined;
      lastCenteredScopeKey = undefined;
      if (!prevCentered) return;
      if (scopeKey !== undefined && prevScopeKey !== undefined && scopeKey !== prevScopeKey) return;
      if (
        fromTop === undefined ||
        isReducedMotion() ||
        typeof footerEl.animate !== 'function' ||
        (typeof navigator !== 'undefined' && /\bjsdom\b/i.test(navigator.userAgent || ''))
      ) {
        return;
      }
      const nextTop = footerEl.getBoundingClientRect().top;
      const deltaY = fromTop - nextTop;
      if (!Number.isFinite(deltaY) || Math.abs(deltaY) < 4) return;
      footerGlideAnim?.cancel();
      try {
        footerGlideAnim = footerEl.animate(
          [{ transform: `translate3d(0, ${deltaY}px, 0)` }, { transform: 'translate3d(0, 0, 0)' }],
          { duration: 320, easing: 'cubic-bezier(0.19, 1, 0.22, 1)' },
        );
      } catch {
        // Ignore WAAPI failures in constrained environments.
      }
    },
  );

  createEffect(overlayOpen, (open) => {
    if (open) closeButton.focus({ preventScroll: true });
  });

  function closeInspector() {
    props.panel.toggle();
    queueMicrotask(() => titleButton.focus({ preventScroll: true }));
  }

  function startInspectorResize(event: PointerEvent) {
    if (!canResize() || event.button !== 0) return;
    event.preventDefault();
    const target = event.currentTarget as HTMLElement;
    const startX = event.clientX;
    const startWidth = inspectorWidth();
    target.setPointerCapture(event.pointerId);
    setResizing(true);

    const onMove = (moveEvent: PointerEvent) => {
      props.panel.setWidth?.(clampInspectorWidth(startWidth + (startX - moveEvent.clientX)));
    };
    const finish = () => {
      setResizing(false);
      target.removeEventListener('pointermove', onMove);
      target.removeEventListener('pointerup', finish);
      target.removeEventListener('pointercancel', finish);
    };
    target.addEventListener('pointermove', onMove);
    target.addEventListener('pointerup', finish);
    target.addEventListener('pointercancel', finish);
  }

  function handleResizerKeyDown(event: KeyboardEvent) {
    if (!canResize()) return;
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      props.panel.setWidth?.(clampInspectorWidth(inspectorWidth() + 16));
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      props.panel.setWidth?.(clampInspectorWidth(inspectorWidth() - 16));
    } else if (event.key === 'Home' || event.key === 'Enter') {
      event.preventDefault();
      props.panel.setWidth?.(null);
    }
  }

  const headerTitle = () => props.inspectorTitle ?? props.name;
  const headerMark = () => props.inspectorMark ?? props.mark;

  return (
    <div
      class={[
        'entity-workspace',
        {
          'has-inspector': dockedOpen(),
          'is-resizing-inspector': resizing(),
        },
      ]}
      style={{ '--inspector-width': `${inspectorWidth()}px` }}
    >
      <main
        ref={(el) => {
          mainEl = el;
          props.mainRef?.(el);
        }}
        class={[
          'entity-main',
          {
            'has-empty-stage-shell': Boolean(props.emptyTail !== undefined),
            'is-centered-empty-stage': Boolean(props.centeredEmptyStage),
          },
        ]}
        id="main-content"
        tabindex={-1}
        inert={overlayOpen()}
      >
        <header class={['entity-header', { 'is-full-bleed': Boolean(props.fullBleed) }]}>
          <div class="entity-header-leading" aria-hidden={props.headerLeading ? undefined : 'true'}>
            {props.headerLeading}
          </div>
          <h1>
            <Show
              when={props.headerCenter}
              fallback={
                <button
                  ref={titleButton}
                  class="entity-title"
                  type="button"
                  aria-expanded={props.panel.open ? 'true' : 'false'}
                  aria-controls={inspectorId}
                  title={t(props.panel.open ? 'desktop.base.hideDetails' : 'desktop.base.showDetails')}
                  onClick={props.panel.toggle}
                >
                  {props.mark}
                  <span>{props.name}</span>
                </button>
              }
            >
              {props.headerCenter}
            </Show>
          </h1>
          <div class="entity-actions">
            {props.actions}
            <IconButton
              class={['header-utility-btn', { 'is-active': props.panel.open }].filter(Boolean).join(' ')}
              icon="sidebarRight"
              label={t(props.panel.open ? 'desktop.base.hideDetails' : 'desktop.base.showDetails')}
              onClick={props.panel.toggle}
            />
          </div>
        </header>
        <Show
          when={props.splitBody}
          fallback={
            <div
              class={['entity-scroll-stage', { 'has-top-scroll-fade': !props.fullBleed }]}
              ref={props.scrollStageRef}
            >
              <div class={['entity-scroll', { 'is-full-bleed': Boolean(props.fullBleed) }]} ref={props.scrollRef}>
                {props.children}
              </div>
              {props.scrollOverlay}
            </div>
          }
        >
          <div class="entity-split-body">{props.children}</div>
        </Show>
        <Show when={props.footer}>
          <div ref={footerEl} class="entity-footer">
            {props.footer}
          </div>
        </Show>
        <Show when={props.emptyTail !== undefined}>
          <div
            class="entity-empty-tail"
            inert={!props.centeredEmptyStage ? true : undefined}
            aria-hidden={!props.centeredEmptyStage ? 'true' : undefined}
          >
            {props.emptyTail}
          </div>
        </Show>
      </main>

      <Show when={scrimPresence.mounted()}>
        <button
          type="button"
          class="inspector-scrim"
          data-state={scrimPresence.state()}
          tabindex={-1}
          aria-label={t('desktop.base.hideDetails')}
          onAnimationEnd={scrimPresence.onAnimationEnd}
          onTransitionEnd={scrimPresence.onTransitionEnd}
          onClick={closeInspector}
        />
      </Show>

      <aside
        id={inspectorId}
        class={[
          'workspace-inspector',
          {
            'inspector-overlay': effectiveOverlay(),
            'is-open': props.panel.open,
            'is-closed': !props.panel.open,
          },
        ]}
        inert={!props.panel.open}
        aria-hidden={!props.panel.open ? 'true' : undefined}
        aria-label={props.inspectorLabel}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && overlayOpen() && !document.querySelector('dialog[open], :popover-open')) {
            event.preventDefault();
            closeInspector();
          }
        }}
      >
        <Show when={canResize()}>
          <div
            class="inspector-resizer"
            role="separator"
            aria-orientation="vertical"
            aria-label={t('desktop.nav.resizeInspector')}
            aria-valuemin={INSPECTOR_MIN_WIDTH}
            aria-valuemax={INSPECTOR_MAX_WIDTH}
            aria-valuenow={inspectorWidth()}
            title={t('desktop.nav.dragToResizeInspector')}
            tabindex={0}
            onPointerDown={startInspectorResize}
            onDblClick={() => props.panel.setWidth?.(null)}
            onKeyDown={handleResizerKeyDown}
          />
        </Show>
        <div class="inspector-inner">
          <div class="inspector-header">
            <div class="inspector-header-leading">
              <Show
                when={props.inspectorLeading}
                fallback={
                  <div class="inspector-header-identity">
                    <span class="inspector-header-mark">{headerMark()}</span>
                    <Show
                      when={props.onEditInspectorIdentity}
                      fallback={
                        <div class="inspector-header-copy">
                          <strong>{headerTitle()}</strong>
                          <Show when={props.inspectorSubtitle}>
                            <span>{props.inspectorSubtitle}</span>
                          </Show>
                        </div>
                      }
                    >
                      <button
                        type="button"
                        class="inspector-header-copy is-editable"
                        title={t('desktop.base.edit')}
                        onClick={() => props.onEditInspectorIdentity?.()}
                      >
                        <strong>{headerTitle()}</strong>
                        <Show when={props.inspectorSubtitle}>
                          <span>{props.inspectorSubtitle}</span>
                        </Show>
                      </button>
                    </Show>
                  </div>
                }
              >
                {(leading) => leading()}
              </Show>
            </div>
            <div class="inspector-header-actions">
              {props.inspectorActions}
              <IconButton
                class="inspector-chrome-btn"
                elementRef={(button) => {
                  closeButton = button;
                }}
                icon="close"
                label={t('desktop.base.close')}
                onClick={closeInspector}
              />
            </div>
          </div>
          <div class="inspector-scroll">{props.inspector}</div>
        </div>
      </aside>
    </div>
  );
}
