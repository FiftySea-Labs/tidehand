import { createEffect, createSignal, For, Show, untrack } from 'solid-js';
import type { BrowserDockState } from '../../../shared/browser';
import { desktopBridge, invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { IconButton } from '../../ui/components';
import { Icon } from '../../ui/icons';
import {
  BROWSER_DOCK_DEFAULT_PCT,
  clampBrowserDockWidthPx,
  closeBrowserDock,
  detachBrowserDock,
  refreshBrowserDockState,
  resetBrowserDockWidth,
  setBrowserDockWidthPct,
  syncBrowserDockState,
  useBrowserDockOpen,
  useBrowserDockRequest,
  useBrowserDockState,
  useBrowserDockWidthPct,
} from './browser-dock-store';
import { createBrowserOcclusionGuard, domRectToDockBounds, waitForElementAnimations } from './browser-occlusion';
import './browser-dock.css';

export function BrowserDockPane(props: { activeHostId: string; containerRef?: () => HTMLElement | undefined }) {
  const { t } = usePreferences();
  const open = useBrowserDockOpen();
  const state = useBrowserDockState();
  const { request, seq } = useBrowserDockRequest();
  const widthPct = useBrowserDockWidthPct();

  const [urlInput, setUrlInput] = createSignal('');
  const [editingUrl, setEditingUrl] = createSignal(false);
  const [resizing, setResizing] = createSignal(false);
  const [snapshotUrl, setSnapshotUrl] = createSignal<string | null>(null);
  const [occluded, setOccluded] = createSignal(false);

  let paneEl: HTMLElement | undefined;
  let surfaceEl: HTMLDivElement | undefined;
  let urlEl: HTMLInputElement | undefined;

  const isLocalHost = () => props.activeHostId === 'local';
  const visiblePane = () => open() && isLocalHost();

  // Remote Host guard: immediately hide/close local native WebContentsView when viewing a remote host.
  createEffect(
    () => ({ hostId: props.activeHostId, isOpen: open() }),
    ({ hostId, isOpen }) => {
      if (hostId !== 'local' && desktopBridge()) {
        void invoke('browser.setDockVisible', { visible: false }).catch(() => {
          // Ignore if remote host rejected or local controller is inactive.
        });
        if (isOpen) {
          void closeBrowserDock();
        }
      }
    },
  );

  // Sync URL bar input whenever active tab URL changes (unless user is actively typing).
  createEffect(
    () => ({ url: state()?.url ?? '', editing: editingUrl() }),
    ({ url: nextUrl, editing }) => {
      if (!editing) {
        setUrlInput(nextUrl && nextUrl !== 'about:blank' ? nextUrl : '');
      }
    },
  );

  function readSurfaceBounds() {
    if (!surfaceEl) return undefined;
    const rect = surfaceEl.getBoundingClientRect();
    return domRectToDockBounds(rect);
  }

  async function syncBoundsNow() {
    if (!visiblePane() || !desktopBridge()) return;
    const bounds = readSurfaceBounds();
    if (!bounds || bounds.width <= 0 || bounds.height <= 0) return;
    try {
      const next = await invoke<BrowserDockState>('browser.updateDockBounds', { bounds });
      syncBrowserDockState(next);
    } catch {
      // Ignore transient bounds errors during window transitions.
    }
  }

  // Attach native WebContentsView when pane opens or a new open request arrives.
  // Occlusion changes are driven exclusively by BrowserOcclusionGuard (`browser.setDockVisible`)
  // so opening/closing a modal or popover never re-invokes `browser.attachDock` or reloads the URL.
  createEffect(
    () => ({ isOpen: visiblePane(), reqSeq: seq(), req: request() }),
    ({ isOpen, req }) => {
      if (!isOpen || !desktopBridge()) return;
      let cancelled = false;
      void (async () => {
        await waitForElementAnimations(paneEl ?? null);
        if (cancelled) return;
        const bounds = readSurfaceBounds();
        try {
          const next = await invoke<BrowserDockState>('browser.attachDock', {
            ...(req?.profileKey ? { profileKey: req.profileKey } : {}),
            ...(req?.executor ? { executor: req.executor } : {}),
            ...(req?.url ? { url: req.url } : {}),
            ...(bounds ? { bounds } : {}),
            visible: !untrack(occluded),
          });
          if (!cancelled) syncBrowserDockState(next);
        } catch {
          // Fallback to reading state if attach failed.
          if (!cancelled) void refreshBrowserDockState();
        }
      })();
      return () => {
        cancelled = true;
      };
    },
  );

  // Subscribe to host change broadcasts so tabs, title, loading, and takeover stay live.
  createEffect(visiblePane, (isOpen) => {
    if (!isOpen) return;
    const bridge = desktopBridge();
    if (!bridge) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsub = bridge.subscribe((event) => {
      if (event.runtime) return;
      if (
        event.scopes &&
        event.scopes.length > 0 &&
        !event.scopes.some(
          (s) => s === 'browser' || s === 'browser:dock' || s === 'browser_profiles' || s === 'browser_settings',
        )
      ) {
        return;
      }
      if (timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        void refreshBrowserDockState();
      }, 80);
    });
    return () => {
      clearTimeout(timer);
      unsub();
    };
  });

  // ResizeObserver + window resize + animation-settle bounds sync & Occlusion Guard.
  createEffect(visiblePane, (isOpen) => {
    if (!isOpen || !desktopBridge()) return;

    let rafId: number | undefined;
    const scheduleBounds = () => {
      if (rafId !== undefined) return;
      rafId = requestAnimationFrame(() => {
        rafId = undefined;
        void syncBoundsNow();
      });
    };

    const resizeObserver =
      typeof ResizeObserver !== 'undefined' && surfaceEl ? new ResizeObserver(() => scheduleBounds()) : undefined;
    if (surfaceEl) resizeObserver?.observe(surfaceEl);
    window.addEventListener('resize', scheduleBounds);

    const guard = createBrowserOcclusionGuard({
      getSurfaceElement: () => surfaceEl ?? null,
      getDockRootElement: () => paneEl ?? null,
      captureSnapshot: async () => {
        try {
          const res = await invoke<{ dataUrl: string | null }>('browser.captureDockSnapshot', {});
          return res?.dataUrl ?? null;
        } catch {
          return null;
        }
      },
      setNativeVisible: async (visible) => {
        try {
          const next = await invoke<BrowserDockState>('browser.setDockVisible', { visible });
          syncBrowserDockState(next);
        } catch {
          // Ignore visibility update errors when dock is closing.
        }
      },
      syncBounds: syncBoundsNow,
      onSnapshotChange: setSnapshotUrl,
      onOccludedChange: setOccluded,
    });

    return () => {
      if (rafId !== undefined) cancelAnimationFrame(rafId);
      resizeObserver?.disconnect();
      window.removeEventListener('resize', scheduleBounds);
      guard.dispose();
      setSnapshotUrl(null);
      setOccluded(false);
    };
  });

  function startResize(event: PointerEvent) {
    if (event.button !== 0 || !paneEl) return;
    event.preventDefault();
    const target = event.currentTarget as HTMLElement;
    const startX = event.clientX;
    const startWidth = paneEl.getBoundingClientRect().width;
    const containerWidth =
      props.containerRef?.()?.getBoundingClientRect().width ??
      paneEl.parentElement?.getBoundingClientRect().width ??
      window.innerWidth;
    target.setPointerCapture(event.pointerId);
    setResizing(true);

    const onMove = (moveEvent: PointerEvent) => {
      const nextPx = clampBrowserDockWidthPx(startWidth + (startX - moveEvent.clientX), containerWidth);
      const nextPct = containerWidth > 0 ? (nextPx / containerWidth) * 100 : BROWSER_DOCK_DEFAULT_PCT;
      setBrowserDockWidthPct(nextPct);
      void syncBoundsNow();
    };
    const finish = () => {
      setResizing(false);
      target.removeEventListener('pointermove', onMove);
      target.removeEventListener('pointerup', finish);
      target.removeEventListener('pointercancel', finish);
      void syncBoundsNow();
    };
    target.addEventListener('pointermove', onMove);
    target.addEventListener('pointerup', finish);
    target.addEventListener('pointercancel', finish);
  }

  async function navigate(action: 'url' | 'back' | 'forward' | 'reload' | 'newTab', url?: string) {
    if (!desktopBridge()) return;
    try {
      const next = await invoke<BrowserDockState>('browser.dockNavigate', {
        action,
        ...(url ? { url } : {}),
      });
      syncBrowserDockState(next);
    } catch {
      // Ignore navigation errors from invalid URLs.
    }
  }

  async function selectTab(tabId: string) {
    if (!desktopBridge()) return;
    try {
      const next = await invoke<BrowserDockState>('browser.dockSelectTab', { tabId });
      syncBrowserDockState(next);
    } catch {
      // Ignore tab selection errors.
    }
  }

  async function closeTab(tabId: string) {
    if (!desktopBridge()) return;
    try {
      const next = await invoke<BrowserDockState>('browser.dockCloseTab', { tabId });
      syncBrowserDockState(next);
    } catch {
      // Ignore tab close errors.
    }
  }

  async function toggleTakeover() {
    if (!desktopBridge()) return;
    const active = Boolean(state()?.takeover?.active);
    try {
      const next = await invoke<BrowserDockState>('browser.dockSetTakeover', {
        active: !active,
        ...(state()?.profileKey ? { profileKey: state()!.profileKey } : {}),
      });
      syncBrowserDockState(next);
    } catch {
      // Ignore takeover toggle errors.
    }
  }

  function submitUrl(event: Event) {
    event.preventDefault();
    const val = urlInput().trim();
    if (!val) return;
    setEditingUrl(false);
    urlEl?.blur();
    void navigate('url', val);
  }

  const tabs = () => state()?.tabs ?? [];
  const takeoverActive = () => Boolean(state()?.takeover?.active);

  return (
    <Show when={visiblePane()}>
      <aside
        ref={paneEl}
        class={['browser-dock-pane', { 'is-resizing': resizing() }]}
        style={{ width: `${widthPct()}%` }}
        aria-label={t('desktop.bots.browserDockOpen')}
      >
        <div
          class="browser-dock-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label={t('desktop.bots.browserDockResize')}
          tabindex={0}
          onPointerDown={startResize}
          onDblClick={() => {
            resetBrowserDockWidth();
            void syncBoundsNow();
          }}
        />
        <header class="browser-dock-header">
          <div class="browser-dock-nav">
            <IconButton
              class="browser-dock-icon-btn"
              icon="back"
              label={t('desktop.bots.browserDockBack')}
              disabled={!state()?.canGoBack}
              onClick={() => void navigate('back')}
            />
            <IconButton
              class="browser-dock-icon-btn"
              icon="next"
              label={t('desktop.bots.browserDockForward')}
              disabled={!state()?.canGoForward}
              onClick={() => void navigate('forward')}
            />
            <IconButton
              class="browser-dock-icon-btn"
              icon="refresh"
              label={t('desktop.bots.browserDockReload')}
              onClick={() => void navigate('reload')}
            />
          </div>

          <Show when={tabs().length > 1}>
            <div class="browser-dock-tabs" role="tablist">
              <For each={tabs()}>
                {(tab) => (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab.active ? 'true' : 'false'}
                    class={['browser-dock-tab', { 'is-active': tab.active }]}
                    title={tab.title || tab.url}
                    onClick={() => void selectTab(tab.tabId)}
                  >
                    <span class="browser-dock-tab-title">
                      {tab.title ||
                        (tab.url && tab.url !== 'about:blank'
                          ? tab.url.replace(/^https?:\/\//i, '')
                          : t('desktop.bots.browserDockNewTab'))}
                    </span>
                    <span
                      class="browser-dock-tab-close"
                      role="button"
                      tabindex={-1}
                      aria-label={t('desktop.bots.browserDockCloseTab')}
                      onClick={(e) => {
                        e.stopPropagation();
                        void closeTab(tab.tabId);
                      }}
                    >
                      ×
                    </span>
                  </button>
                )}
              </For>
            </div>
          </Show>

          <form class="browser-dock-url-form" onSubmit={submitUrl}>
            <input
              ref={urlEl}
              type="text"
              class="browser-dock-url-input"
              value={urlInput()}
              placeholder={t('desktop.bots.browserDockUrlPlaceholder')}
              aria-label={t('desktop.bots.browserDockUrlPlaceholder')}
              onFocus={() => setEditingUrl(true)}
              onBlur={() => setEditingUrl(false)}
              onInput={(e) => setUrlInput(e.currentTarget.value)}
            />
          </form>

          <div class="browser-dock-actions">
            <IconButton
              class="browser-dock-icon-btn"
              icon="plus"
              label={t('desktop.bots.browserDockNewTab')}
              onClick={() => void navigate('newTab')}
            />
            <button
              type="button"
              class={['browser-dock-takeover-btn', { 'is-active': takeoverActive() }]}
              onClick={() => void toggleTakeover()}
            >
              <span class={['browser-dock-takeover-dot', { 'is-active': takeoverActive() }]} aria-hidden="true" />
              <span>
                {takeoverActive() ? t('desktop.bots.browserDockResume') : t('desktop.bots.browserDockTakeover')}
              </span>
            </button>
            <IconButton
              class="browser-dock-icon-btn"
              icon="arrowUpRight"
              label={t('desktop.bots.browserDockDetach')}
              onClick={() => void detachBrowserDock()}
            />
            <IconButton
              class="browser-dock-icon-btn"
              icon="close"
              label={t('desktop.bots.browserDockClose')}
              onClick={() => void closeBrowserDock()}
            />
          </div>
        </header>

        <div ref={surfaceEl} class="browser-dock-surface" data-testid="browser-dock-surface">
          <Show when={snapshotUrl()}>
            {(src) => <img class="browser-dock-snapshot" src={src()} alt="" aria-hidden="true" draggable={false} />}
          </Show>
          <Show when={!desktopBridge()}>
            <div class="browser-dock-placeholder">
              <Icon name="globe" />
              <span>{t('desktop.bots.browserDockUnavailable')}</span>
            </div>
          </Show>
        </div>
      </aside>
    </Show>
  );
}
