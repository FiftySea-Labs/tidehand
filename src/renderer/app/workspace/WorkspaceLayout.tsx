import { createEffect, createUniqueId, Show, type ParentProps } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { usePreferences } from '../../i18n/preferences';
import { IconButton } from '../../ui/components';
import './workspace.css';

export type WorkspacePanel = {
  open: boolean;
  overlay: boolean;
  toggle: () => void;
};

/**
 * Shared center + collapsible right inspector layout for BOT and Flow workspaces.
 * Features a centered floating entity pill and clean inspector header actions.
 */
export function WorkspaceLayout(
  props: ParentProps<{
    panel: WorkspacePanel;
    forceInspectorOverlay?: boolean;
    splitBody?: boolean;
    mainRef?: (element: HTMLElement) => void;
    name: string;
    inspectorLabel: string;
    mark: JSX.Element;
    actions?: JSX.Element;
    inspectorActions?: JSX.Element;
    scrollRef?: (element: HTMLDivElement) => void;
    inspector: JSX.Element;
    footer?: JSX.Element;
  }>,
) {
  const { t } = usePreferences();
  const inspectorId = createUniqueId();
  const effectiveOverlay = () => Boolean(props.forceInspectorOverlay || props.panel.overlay);
  const overlayOpen = () => effectiveOverlay() && props.panel.open;
  let titleButton!: HTMLButtonElement;
  let closeButton!: HTMLButtonElement;

  createEffect(overlayOpen, (open) => {
    if (open) closeButton.focus({ preventScroll: true });
  });

  function closeInspector() {
    props.panel.toggle();
    queueMicrotask(() => titleButton.focus({ preventScroll: true }));
  }

  return (
    <div class={['entity-workspace', { 'has-inspector': props.panel.open && !effectiveOverlay() }]}>
      <main ref={props.mainRef} class="entity-main" id="main-content" tabindex={-1} inert={overlayOpen()}>
        <header class="entity-header">
          <div class="entity-header-spacer" aria-hidden="true" />
          <h1>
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
          </h1>
          <div class="entity-actions">
            {props.actions}
            <Show when={!props.panel.open}>
              <IconButton
                class="outlined"
                icon="sidebarRight"
                label={t('desktop.base.showDetails')}
                onClick={props.panel.toggle}
              />
            </Show>
          </div>
        </header>
        <Show
          when={props.splitBody}
          fallback={
            <div class="entity-scroll" ref={props.scrollRef}>
              {props.children}
            </div>
          }
        >
          <div class="entity-split-body">{props.children}</div>
        </Show>
        {props.footer}
      </main>
      <Show when={overlayOpen()}>
        <button
          type="button"
          class="inspector-scrim"
          tabindex={-1}
          aria-label={t('desktop.base.hideDetails')}
          onClick={closeInspector}
        />
      </Show>
      <aside
        id={inspectorId}
        class={['workspace-inspector', { 'inspector-overlay': effectiveOverlay() }]}
        hidden={!props.panel.open}
        aria-label={props.inspectorLabel}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && overlayOpen() && !document.querySelector('dialog[open], :popover-open')) {
            event.preventDefault();
            closeInspector();
          }
        }}
      >
        <div class="inspector-header">
          <div class="inspector-header-actions">
            {props.inspectorActions}
            <IconButton
              class="outlined"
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
      </aside>
    </div>
  );
}
