import type { InboxNavBadgeState } from '@tidehand/remote-protocol';
import { createEffect, createMemo, createSignal, createUniqueId, For, onCleanup, Show, untrack } from 'solid-js';
import type { RemoteHostPublicEntry } from '../features/remote/remote-clients-types';
import { SidebarUpdateBadge } from '../features/updates/SidebarUpdateBadge';
import { usePreferences } from '../i18n/preferences';
import { AnchoredMenuPortal } from '../ui/AnchoredMenuPortal';
import { Icon, type IconName } from '../ui/icons';
import { isReducedMotion } from '../ui/motion/reduced-motion';
import { type RailTooltipContent, RailTooltipProvider, useRailTooltip } from '../ui/RailTooltip';
import {
  isCustomizableRailDomain,
  isDefaultRailLayout,
  resolveActiveRailDomain,
  resolveRailIconOpticalScale,
  resolveRailOverflowDomains,
  type CustomizableRailDomain,
  type RailDomain,
} from './activity-rail-config';
import { HostSwitcher } from './HostSwitcher';
import { go, href, type EntityKind } from './navigation';
import { formatShortcutDisplay, resolveShortcutChord, useShortcutOverrides } from './shortcuts';

const DOMAIN_ICONS: Record<RailDomain, IconName> = {
  sessions: 'chat',
  bots: 'bot',
  flows: 'flow',
  projects: 'folder',
  schedules: 'clock',
  inbox: 'inbox',
  runs: 'history',
  library: 'library',
  settings: 'settings',
};

const RAIL_DND_MIME = 'application/x-tidehand-rail-domain';

const SETTINGS_QUICK_LINKS: readonly { key: 'models' | 'appearance' | 'remote' | 'usage'; icon: IconName }[] = [
  { key: 'models', icon: 'link' },
  { key: 'appearance', icon: 'palette' },
  { key: 'remote', icon: 'devices' },
  { key: 'usage', icon: 'chart' },
];

export interface ActivityRailProps {
  page: string;
  activeKind: EntityKind;
  desktop: boolean;
  examples: boolean;
  activeHostId: string | 'local';
  remoteHosts: readonly RemoteHostPublicEntry[];
  inboxBadge: InboxNavBadgeState;
  inboxAriaLabel: string;
  sessionsHasSignal?: boolean;
  botsHasSignal: boolean;
  visibleDomains: readonly CustomizableRailDomain[];
  listOpen: boolean;
  listSupported: boolean;
  sidebarToggleLabel: string;
  onSelectHost?: (hostId: string | 'local') => void;
  onConnectRemoteHost?: () => void;
  onSelectEntityDomain: (kind: EntityKind) => void;
  onToggleInbox: () => void;
  onReorderDomain: (
    dragged: CustomizableRailDomain,
    target: CustomizableRailDomain,
    position: 'before' | 'after',
  ) => void;
  onMoveDomainToOverflow: (domain: CustomizableRailDomain) => void;
  onMoveDomainToVisible: (domain: CustomizableRailDomain, insertAtIndex?: number) => void;
  onResetRailLayout: () => void;
  onToggleList: () => void;
  onNewWindow?: () => void;
  onToggleExamples: () => void;
  onNavigate: () => void;
}

function RailBotFilledGlyph() {
  const maskId = `rail-bot-eyes-${createUniqueId()}`;
  return (
    <span class="icon icon--xl" aria-hidden="true">
      <svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24" fill="none">
        <defs>
          <mask id={maskId}>
            <rect width="24" height="24" fill="white" />
            <circle class="bot-eye" cx="8.9" cy="13.75" r="1.35" fill="black" />
            <circle class="bot-eye" cx="15.1" cy="13.75" r="1.35" fill="black" />
          </mask>
        </defs>
        <path d="M12 3v3.5" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" />
        <rect x="2" y="6" width="20" height="15.5" rx="4.75" fill="currentColor" mask={`url(#${maskId})`} />
      </svg>
    </span>
  );
}

function RailGlyph(props: { name: IconName; filled?: boolean }) {
  return (
    <span class="rail-item-glyph" aria-hidden="true">
      <span
        class="rail-item-glyph-scale"
        style={{ '--rail-glyph-scale': String(resolveRailIconOpticalScale(props.name)) }}
      >
        <Show
          when={props.name === 'bot' && props.filled}
          fallback={<Icon name={props.name} size="xl" filled={props.filled} />}
        >
          <RailBotFilledGlyph />
        </Show>
      </span>
    </span>
  );
}

/**
 * Permanent leftmost Desktop primary navigation rail (72px on macOS, 60px on Windows/Linux).
 * Default order: BOTs -> Flows -> Projects -> Sessions -> Schedules -> Inbox, plus `···` overflow.
 * Supports vertical drag-and-drop reordering, moving any item in or out of `···`,
 * optically calibrated 22px icons, warm-group right-anchored hover tooltips,
 * a shared spring-gliding active backdrop pill, and single-shot per-icon click micro-animations.
 */
export function ActivityRail(props: ActivityRailProps) {
  const [suppressed, setSuppressed] = createSignal(false);
  return (
    <RailTooltipProvider suppressed={suppressed()}>
      <ActivityRailInner {...props} onSuppressedChange={setSuppressed} />
    </RailTooltipProvider>
  );
}

function ActivityRailInner(props: ActivityRailProps & { onSuppressedChange: (suppressed: boolean) => void }) {
  const { t } = usePreferences();
  const shortcutOverrides = useShortcutOverrides();
  const railTip = useRailTooltip();

  const activeDomain = createMemo(() => resolveActiveRailDomain(props.page));
  const overflowDomains = createMemo(() => resolveRailOverflowDomains(props.visibleDomains));
  const activeInOverflow = createMemo(() => overflowDomains().includes(activeDomain() as CustomizableRailDomain));
  const inboxInOverflow = createMemo(() => overflowDomains().includes('inbox'));
  const isCustomized = createMemo(() => !isDefaultRailLayout(props.visibleDomains));
  const canRemoveFromRail = () => props.visibleDomains.length > 1;

  let navEl: HTMLElement | undefined;
  let moreBtnEl: HTMLButtonElement | undefined;
  const [moreOpen, setMoreOpen] = createSignal(false);
  const [itemContextMenu, setItemContextMenu] = createSignal<{
    domain: CustomizableRailDomain;
    x: number;
    y: number;
  }>();
  const [settingsMenu, setSettingsMenu] = createSignal<{ x: number; y: number }>();

  // Drag-and-drop state for reordering & moving items between the primary rail and `···` overflow.
  // Keep a synchronous ref alongside the reactive signal so same-tick drag sequences stay exact.
  let activeDragDomain: CustomizableRailDomain | undefined;
  const [draggingDomain, setDraggingDomainSignal] = createSignal<CustomizableRailDomain>();
  function setDraggingDomain(next: CustomizableRailDomain | undefined) {
    activeDragDomain = next;
    setDraggingDomainSignal(next);
  }
  let activeDropIndicator: { target: CustomizableRailDomain; position: 'before' | 'after' } | undefined;
  const [dropIndicator, setDropIndicatorSignal] = createSignal<{
    target: CustomizableRailDomain;
    position: 'before' | 'after';
  }>();
  function setDropIndicator(next: { target: CustomizableRailDomain; position: 'before' | 'after' } | undefined) {
    activeDropIndicator = next;
    setDropIndicatorSignal(next);
  }
  const [moreDropActive, setMoreDropActive] = createSignal(false);
  const [tailDropActive, setTailDropActive] = createSignal(false);

  // Suppress floating tooltips whenever any rail menu is open or drag-and-drop is active.
  createEffect(
    () => moreOpen() || Boolean(itemContextMenu()) || Boolean(settingsMenu()) || Boolean(draggingDomain()),
    (isBlocked) => {
      props.onSuppressedChange(isBlocked);
    },
  );

  // Shared spring-gliding active backdrop pill inside `.rail-nav`.
  const [pillState, setPillState] = createSignal<{
    x: number;
    y: number;
    w: number;
    h: number;
    ready: boolean;
    visible: boolean;
    instant: boolean;
  }>({ x: 0, y: 0, w: 42, h: 42, ready: false, visible: false, instant: true });
  let hasMeasuredPill = false;

  function measureActivePill(forceInstant = false): void {
    const nav = navEl;
    if (!nav) return;
    const target = nav.querySelector<HTMLElement>('.rail-item.is-active');
    if (!target) {
      setPillState((prev) => (prev.visible ? { ...prev, visible: false } : prev));
      return;
    }
    if (target.offsetHeight <= 0 || target.offsetWidth <= 0) {
      setPillState((prev) => (prev.ready ? { ...prev, ready: false, visible: false } : prev));
      return;
    }
    const prev = untrack(pillState);
    const instant =
      forceInstant || !hasMeasuredPill || !prev.visible || Boolean(untrack(draggingDomain)) || isReducedMotion();
    hasMeasuredPill = true;
    setPillState({
      x: target.offsetLeft,
      y: target.offsetTop,
      w: target.offsetWidth,
      h: target.offsetHeight,
      ready: true,
      visible: true,
      instant,
    });
  }

  let prevVisibleOrderKey = untrack(() => props.visibleDomains.join(','));

  createEffect(
    () => [activeDomain(), props.visibleDomains.join(','), activeInOverflow(), Boolean(draggingDomain())] as const,
    ([, visibleOrderKey]) => {
      const orderChanged = visibleOrderKey !== prevVisibleOrderKey;
      prevVisibleOrderKey = visibleOrderKey;
      if (orderChanged) railTip?.pruneDisconnected();
      measureActivePill(orderChanged);
      const raf =
        typeof requestAnimationFrame === 'function'
          ? requestAnimationFrame(() => measureActivePill(orderChanged))
          : undefined;
      return () => {
        if (raf !== undefined) cancelAnimationFrame(raf);
      };
    },
  );

  createEffect(
    () => props.visibleDomains.length,
    () => {
      const nav = navEl;
      if (!nav || typeof ResizeObserver === 'undefined') return;
      const ro = new ResizeObserver(() => measureActivePill(true));
      ro.observe(nav);
      return () => ro.disconnect();
    },
  );

  // Single-shot per-icon click/activation micro-animation state (auto-clears after 420ms, zero idle cost).
  const [animState, setAnimState] = createSignal<{ key: string; kind: string; seq: number }>();
  let animSeq = 0;
  let animTimer: ReturnType<typeof setTimeout> | undefined;
  let animRaf: number | undefined;
  let lastClickActivation: { domain: RailDomain; at: number } | undefined;
  let prevActiveDomain: RailDomain = untrack(activeDomain);

  function clearAnimTimers(): void {
    if (animTimer !== undefined) {
      clearTimeout(animTimer);
      animTimer = undefined;
    }
    if (animRaf !== undefined) {
      cancelAnimationFrame(animRaf);
      animRaf = undefined;
    }
  }

  function triggerIconAnim(key: string, kind: string): void {
    if (isReducedMotion()) return;
    clearAnimTimers();
    const current = untrack(animState);
    const nextSeq = (animSeq += 1);
    const apply = () => {
      setAnimState({ key, kind, seq: nextSeq });
      animTimer = setTimeout(() => {
        animTimer = undefined;
        setAnimState((cur) => (cur?.seq === nextSeq ? undefined : cur));
      }, 420);
    };
    if (current?.key === key && typeof requestAnimationFrame === 'function') {
      setAnimState(undefined);
      animRaf = requestAnimationFrame(() => {
        animRaf = undefined;
        apply();
      });
      return;
    }
    apply();
  }

  // Also animate when route switches via keyboard shortcut (e.g. Cmd+Shift+I or Cmd+,) or programmatic nav.
  createEffect(
    () => activeDomain(),
    (next) => {
      if (next === prevActiveDomain) return;
      prevActiveDomain = next;
      const recentClick =
        lastClickActivation && lastClickActivation.domain === next && Date.now() - lastClickActivation.at < 140;
      if (recentClick) return;
      if (untrack(overflowDomains).includes(next as CustomizableRailDomain)) {
        triggerIconAnim('more', 'pulse');
      } else {
        triggerIconAnim(next, next);
      }
    },
  );

  onCleanup(() => {
    clearAnimTimers();
  });

  function animFor(key: string): string | undefined {
    const cur = animState();
    return cur?.key === key ? cur.kind : undefined;
  }

  function clearDragState() {
    setDraggingDomain(undefined);
    setDropIndicator(undefined);
    setMoreDropActive(false);
    setTailDropActive(false);
  }

  function readDraggedDomain(event: DragEvent): CustomizableRailDomain | undefined {
    if (activeDragDomain) return activeDragDomain;
    const inMemory = draggingDomain();
    if (inMemory) return inMemory;
    const raw =
      event.dataTransfer?.getData(RAIL_DND_MIME) ||
      event.dataTransfer?.getData('text/plain')?.replace(/^rail-domain:/, '');
    return isCustomizableRailDomain(raw) ? raw : undefined;
  }

  function domainLabel(domain: RailDomain): string {
    switch (domain) {
      case 'sessions':
        return t('desktop.base.sessions');
      case 'bots':
        return t('desktop.base.bots');
      case 'inbox':
        return t('desktop.base.inbox');
      case 'flows':
        return t('desktop.base.flows');
      case 'projects':
        return t('desktop.base.projects');
      case 'schedules':
        return t('desktop.base.schedules');
      case 'runs':
        return t('desktop.base.runs');
      case 'library':
        return t('desktop.base.library');
      case 'settings':
        return t('desktop.base.settings');
    }
  }

  function domainTooltip(domain: RailDomain): RailTooltipContent {
    const label = domainLabel(domain);
    if (domain === 'inbox') {
      const chord = resolveShortcutChord('openInbox', shortcutOverrides());
      const shortcut = chord ? formatShortcutDisplay(chord, t) : undefined;
      return {
        label: props.inboxBadge.count || props.inboxBadge.dot ? props.inboxAriaLabel : label,
        shortcut,
      };
    }
    if (domain === 'settings') {
      const chord = resolveShortcutChord('openSettings', shortcutOverrides());
      return {
        label,
        shortcut: chord ? formatShortcutDisplay(chord, t) : undefined,
      };
    }
    return { label };
  }

  const sidebarToggleTooltip = (): RailTooltipContent => {
    const chord = resolveShortcutChord('toggleSidebar', shortcutOverrides());
    return {
      label: props.sidebarToggleLabel,
      shortcut: chord ? formatShortcutDisplay(chord, t) : undefined,
    };
  };

  const moreTooltip = (): RailTooltipContent => {
    const base = t('desktop.nav.moreDestinations');
    if (inboxInOverflow() && (props.inboxBadge.count || props.inboxBadge.dot)) {
      return { label: base, meta: props.inboxAriaLabel };
    }
    return { label: base };
  };

  const moreAriaLabel = createMemo(() => {
    const base = t('desktop.nav.moreDestinations');
    if (inboxInOverflow() && (props.inboxBadge.count || props.inboxBadge.dot)) {
      return `${base} · ${props.inboxAriaLabel}`;
    }
    return base;
  });

  function handleDomainClick(domain: CustomizableRailDomain) {
    railTip?.dismiss(true);
    setMoreOpen(false);
    setItemContextMenu(undefined);
    setSettingsMenu(undefined);
    const inOverflow = overflowDomains().includes(domain);
    if (inOverflow) {
      lastClickActivation = { domain, at: Date.now() };
      triggerIconAnim('more', 'pulse');
    } else if (activeDomain() === domain) {
      triggerIconAnim(domain, 'pulse');
    } else {
      lastClickActivation = { domain, at: Date.now() };
      triggerIconAnim(domain, domain);
    }
    if (domain === 'sessions' || domain === 'bots' || domain === 'flows' || domain === 'projects') {
      props.onSelectEntityDomain(domain);
      return;
    }
    if (domain === 'inbox') {
      props.onToggleInbox();
      return;
    }
    go(domain);
    props.onNavigate();
  }

  function handleRailKeyDown(event: KeyboardEvent) {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const nav = event.currentTarget as HTMLElement;
    const items = Array.from(nav.querySelectorAll<HTMLElement>('[data-rail-focusable="true"]:not(:disabled)'));
    if (items.length === 0) return;
    const currentIdx = items.indexOf(document.activeElement as HTMLElement);
    if (currentIdx < 0) return;
    event.preventDefault();
    const delta = event.key === 'ArrowDown' ? 1 : -1;
    const next = items[(currentIdx + delta + items.length) % items.length];
    next?.focus();
  }

  return (
    <aside class="activity-rail" onKeyDown={handleRailKeyDown}>
      <div class="rail-drag-zone" aria-hidden="true" />

      <div class="rail-top">
        <HostSwitcher
          variant="rail-icon"
          activeHostId={props.activeHostId}
          remoteHosts={props.remoteHosts}
          onSelectHost={props.onSelectHost}
          onConnectRemoteHost={props.onConnectRemoteHost}
          onNavigate={props.onNavigate}
        />
      </div>

      <div class="rail-divider" role="separator" />

      <nav
        ref={navEl}
        class={[
          'rail-nav',
          {
            'has-active-pill': pillState().ready,
            'is-dragging': Boolean(draggingDomain()),
            'is-tail-drop': tailDropActive(),
          },
        ]}
        aria-label={t('desktop.nav.primaryNavigation')}
        onScroll={() => railTip?.dismiss(true)}
        onDragOver={(event) => {
          const dragged = readDraggedDomain(event);
          if (!dragged) return;
          event.preventDefault();
          if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
          if (!props.visibleDomains.includes(dragged)) {
            setTailDropActive(true);
          }
        }}
        onDragLeave={(event) => {
          if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
          setTailDropActive(false);
        }}
        onDrop={(event) => {
          const dragged = readDraggedDomain(event);
          if (!dragged) return;
          // Dropping onto blank nav area appends overflow items to the end of the rail.
          if (!props.visibleDomains.includes(dragged)) {
            event.preventDefault();
            props.onMoveDomainToVisible(dragged);
          }
          clearDragState();
        }}
      >
        <Show when={pillState().ready}>
          <span
            class={['rail-active-pill', { 'is-hidden': !pillState().visible }]}
            data-testid="rail-active-pill"
            data-instant={pillState().instant ? 'true' : undefined}
            aria-hidden="true"
            style={{
              width: `${pillState().w}px`,
              height: `${pillState().h}px`,
              translate: `${pillState().x}px ${pillState().y}px`,
            }}
          />
        </Show>

        <For each={props.visibleDomains}>
          {(domain) => {
            const isActive = () => activeDomain() === domain;
            const isInbox = () => domain === 'inbox';
            const isBots = () => domain === 'bots';
            const isSessions = () => domain === 'sessions';
            const isDragging = () => draggingDomain() === domain;
            const isDropBefore = () => dropIndicator()?.target === domain && dropIndicator()?.position === 'before';
            const isDropAfter = () => dropIndicator()?.target === domain && dropIndicator()?.position === 'after';
            const tipKey = `domain:${domain}`;

            return (
              <button
                type="button"
                id={isInbox() ? 'workspace-inbox' : undefined}
                class={[
                  'rail-item',
                  {
                    'is-active': isActive(),
                    'sidebar-inbox-btn': isInbox(),
                    'is-dragging': isDragging(),
                    'is-drop-before': isDropBefore(),
                    'is-drop-after': isDropAfter(),
                  },
                ]}
                draggable="true"
                data-rail-domain={domain}
                data-rail-focusable="true"
                data-rail-anim={animFor(domain)}
                aria-label={isInbox() ? props.inboxAriaLabel : domainLabel(domain)}
                aria-describedby={railTip?.activeKey() === tipKey ? railTip.tooltipId : undefined}
                aria-current={isActive() ? 'page' : undefined}
                aria-keyshortcuts={isInbox() ? 'Meta+Shift+I Control+Shift+I' : undefined}
                onPointerEnter={(event) =>
                  railTip?.onTriggerPointerEnter(tipKey, event.currentTarget, () => domainTooltip(domain), event)
                }
                onPointerLeave={() => railTip?.onTriggerPointerLeave(tipKey)}
                onPointerDown={() => railTip?.onTriggerPointerDown()}
                onFocus={(event) => railTip?.onTriggerFocus(tipKey, event.currentTarget, () => domainTooltip(domain))}
                onBlur={() => railTip?.onTriggerBlur(tipKey)}
                onClick={() => handleDomainClick(domain)}
                onDragStart={(event) => {
                  railTip?.dismiss(true);
                  setMoreOpen(false);
                  setItemContextMenu(undefined);
                  setSettingsMenu(undefined);
                  setDraggingDomain(domain);
                  event.dataTransfer?.setData(RAIL_DND_MIME, domain);
                  event.dataTransfer?.setData('text/plain', `rail-domain:${domain}`);
                  if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
                }}
                onDragOver={(event) => {
                  const dragged = readDraggedDomain(event);
                  if (!dragged || dragged === domain) return;
                  event.preventDefault();
                  event.stopPropagation();
                  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
                  const rect = event.currentTarget.getBoundingClientRect();
                  const position = event.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
                  setMoreDropActive(false);
                  setTailDropActive(false);
                  setDropIndicator({ target: domain, position });
                }}
                onDragLeave={(event) => {
                  if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
                  if (dropIndicator()?.target === domain) setDropIndicator(undefined);
                }}
                onDrop={(event) => {
                  const dragged = readDraggedDomain(event);
                  if (!dragged) return;
                  event.preventDefault();
                  event.stopPropagation();
                  const indicator = activeDropIndicator ?? dropIndicator();
                  const position = indicator && indicator.target === domain ? indicator.position : 'before';
                  if (dragged !== domain) {
                    props.onReorderDomain(dragged, domain, position);
                  }
                  clearDragState();
                }}
                onDragEnd={clearDragState}
                onContextMenu={(event) => {
                  event.preventDefault();
                  railTip?.dismiss(true);
                  setMoreOpen(false);
                  setSettingsMenu(undefined);
                  setItemContextMenu({
                    domain,
                    x: event.clientX,
                    y: event.clientY,
                  });
                }}
              >
                <RailGlyph name={DOMAIN_ICONS[domain]} filled={isActive()} />
                <Show when={isInbox()}>
                  <Show
                    when={props.inboxBadge.count}
                    fallback={
                      <Show when={props.inboxBadge.dot}>
                        <span class="sidebar-inbox-dot rail-inbox-dot" aria-hidden="true" />
                      </Show>
                    }
                  >
                    {(count) => (
                      <span class="sidebar-inbox-badge rail-inbox-badge" aria-hidden="true">
                        {count() > 99 ? '99+' : count()}
                      </span>
                    )}
                  </Show>
                </Show>
                <Show
                  when={
                    (isBots() && !isActive() && props.botsHasSignal) ||
                    (isSessions() && !isActive() && props.sessionsHasSignal)
                  }
                >
                  <span class="rail-signal-dot" aria-hidden="true" />
                </Show>
              </button>
            );
          }}
        </For>

        <button
          ref={moreBtnEl}
          type="button"
          class={[
            'rail-item',
            'rail-more-btn',
            {
              'is-active': activeInOverflow(),
              'is-open': moreOpen(),
              'is-drop-target': moreDropActive(),
            },
          ]}
          data-testid="rail-more-trigger"
          data-rail-focusable="true"
          data-rail-anim={animFor('more')}
          aria-label={moreAriaLabel()}
          aria-describedby={railTip?.activeKey() === 'more' ? railTip.tooltipId : undefined}
          aria-haspopup="menu"
          aria-expanded={moreOpen() ? 'true' : 'false'}
          aria-current={activeInOverflow() ? 'page' : undefined}
          onPointerEnter={(event) => railTip?.onTriggerPointerEnter('more', event.currentTarget, moreTooltip, event)}
          onPointerLeave={() => railTip?.onTriggerPointerLeave('more')}
          onPointerDown={() => railTip?.onTriggerPointerDown()}
          onFocus={(event) => railTip?.onTriggerFocus('more', event.currentTarget, moreTooltip)}
          onBlur={() => railTip?.onTriggerBlur('more')}
          onClick={() => {
            railTip?.dismiss(true);
            triggerIconAnim('more', 'pulse');
            setItemContextMenu(undefined);
            setSettingsMenu(undefined);
            setMoreOpen((open) => !open);
          }}
          onDragOver={(event) => {
            const dragged = readDraggedDomain(event);
            if (!dragged || !props.visibleDomains.includes(dragged) || !canRemoveFromRail()) return;
            event.preventDefault();
            event.stopPropagation();
            if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
            setDropIndicator(undefined);
            setMoreDropActive(true);
          }}
          onDragLeave={() => setMoreDropActive(false)}
          onDrop={(event) => {
            const dragged = readDraggedDomain(event);
            if (!dragged) return;
            event.preventDefault();
            event.stopPropagation();
            if (props.visibleDomains.includes(dragged) && canRemoveFromRail()) {
              props.onMoveDomainToOverflow(dragged);
            }
            clearDragState();
          }}
        >
          <RailGlyph name="more" filled={activeInOverflow()} />
          <Show when={inboxInOverflow()}>
            <Show
              when={props.inboxBadge.count}
              fallback={
                <Show when={props.inboxBadge.dot}>
                  <span class="sidebar-inbox-dot rail-inbox-dot" aria-hidden="true" />
                </Show>
              }
            >
              {(count) => (
                <span class="sidebar-inbox-badge rail-inbox-badge" aria-hidden="true">
                  {count() > 99 ? '99+' : count()}
                </span>
              )}
            </Show>
          </Show>
        </button>
      </nav>

      <div class="rail-bottom">
        <SidebarUpdateBadge desktop={props.desktop} variant="rail" />

        <button
          type="button"
          class={[
            'rail-item',
            'workspace-sidebar-toggle',
            { 'is-list-open': props.listOpen, 'is-list-muted': !props.listSupported },
          ]}
          data-rail-focusable="true"
          data-rail-anim={animFor('sidebarToggle')}
          aria-label={props.sidebarToggleLabel}
          aria-describedby={railTip?.activeKey() === 'sidebarToggle' ? railTip.tooltipId : undefined}
          aria-controls="workspace-navigation"
          aria-expanded={props.listOpen ? 'true' : 'false'}
          aria-keyshortcuts="Meta+\ Control+\"
          onPointerEnter={(event) =>
            railTip?.onTriggerPointerEnter('sidebarToggle', event.currentTarget, sidebarToggleTooltip, event)
          }
          onPointerLeave={() => railTip?.onTriggerPointerLeave('sidebarToggle')}
          onPointerDown={() => railTip?.onTriggerPointerDown()}
          onFocus={(event) => railTip?.onTriggerFocus('sidebarToggle', event.currentTarget, sidebarToggleTooltip)}
          onBlur={() => railTip?.onTriggerBlur('sidebarToggle')}
          onClick={() => {
            railTip?.dismiss(true);
            triggerIconAnim('sidebarToggle', props.listOpen ? 'toggle-left' : 'toggle-right');
            props.onToggleList();
          }}
        >
          <RailGlyph name="sidebarLeft" />
        </button>

        <a
          class={['rail-item', 'sidebar-settings-btn', { 'is-active': activeDomain() === 'settings' }]}
          href={href('settings/overview')}
          data-rail-domain="settings"
          data-rail-focusable="true"
          data-rail-anim={animFor('settings')}
          aria-label={t('desktop.base.settings')}
          aria-describedby={railTip?.activeKey() === 'settings' ? railTip.tooltipId : undefined}
          aria-current={activeDomain() === 'settings' ? 'page' : undefined}
          onPointerEnter={(event) =>
            railTip?.onTriggerPointerEnter('settings', event.currentTarget, () => domainTooltip('settings'), event)
          }
          onPointerLeave={() => railTip?.onTriggerPointerLeave('settings')}
          onPointerDown={() => railTip?.onTriggerPointerDown()}
          onFocus={(event) => railTip?.onTriggerFocus('settings', event.currentTarget, () => domainTooltip('settings'))}
          onBlur={() => railTip?.onTriggerBlur('settings')}
          onClick={(event) => {
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
            event.preventDefault();
            railTip?.dismiss(true);
            if (activeDomain() === 'settings') {
              triggerIconAnim('settings', 'pulse');
            } else {
              lastClickActivation = { domain: 'settings', at: Date.now() };
              triggerIconAnim('settings', 'settings');
            }
            setMoreOpen(false);
            setItemContextMenu(undefined);
            setSettingsMenu(undefined);
            go('settings/overview');
            props.onNavigate();
          }}
          onContextMenu={(event) => {
            event.preventDefault();
            railTip?.dismiss(true);
            setMoreOpen(false);
            setItemContextMenu(undefined);
            setSettingsMenu({ x: event.clientX, y: event.clientY });
          }}
        >
          <RailGlyph name="settings" filled={activeDomain() === 'settings'} />
        </a>
      </div>

      {/* Overflow menu (`···`): opens cleanly to the right of the Activity Rail so every rail slot stays exposed as a drop target */}
      <AnchoredMenuPortal
        open={moreOpen()}
        anchorEl={moreBtnEl}
        side="right"
        align="start"
        minWidth={224}
        class="rail-overflow-menu"
        onClose={() => setMoreOpen(false)}
      >
        <Show when={overflowDomains().length > 0}>
          <For each={overflowDomains()}>
            {(extra) => {
              const active = () => activeDomain() === extra;
              const isInbox = () => extra === 'inbox';
              return (
                <div
                  class="rail-overflow-row"
                  draggable="true"
                  data-testid={`rail-overflow-item-${extra}`}
                  onDragStart={(event) => {
                    setDraggingDomain(extra);
                    event.dataTransfer?.setData(RAIL_DND_MIME, extra);
                    event.dataTransfer?.setData('text/plain', `rail-domain:${extra}`);
                    if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
                  }}
                  onDragEnd={clearDragState}
                >
                  <a
                    id={isInbox() ? 'workspace-inbox' : undefined}
                    class="nav-link rail-overflow-link"
                    href={href(extra)}
                    draggable="false"
                    aria-current={active() ? 'page' : undefined}
                    onClick={(event) => {
                      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0)
                        return;
                      event.preventDefault();
                      handleDomainClick(extra);
                    }}
                  >
                    <Icon name={DOMAIN_ICONS[extra]} size="sm" />
                    <span>{domainLabel(extra)}</span>
                    <Show
                      when={isInbox() && props.inboxBadge.count}
                      fallback={
                        <Show when={isInbox() && props.inboxBadge.dot}>
                          <span class="nav-unread-dot" aria-hidden="true" />
                        </Show>
                      }
                    >
                      {(count) => <span class="nav-count">{count() > 99 ? '99+' : count()}</span>}
                    </Show>
                  </a>
                  <button
                    type="button"
                    class="rail-overflow-pin-btn"
                    data-testid={`rail-move-in-${extra}`}
                    aria-label={t('desktop.nav.pinToRail')}
                    title={t('desktop.nav.pinToRail')}
                    onClick={(event) => {
                      event.stopPropagation();
                      props.onMoveDomainToVisible(extra);
                    }}
                  >
                    <Icon name="pin" size="xs" />
                  </button>
                </div>
              );
            }}
          </For>
        </Show>

        <Show when={isCustomized()}>
          <Show when={overflowDomains().length > 0}>
            <div class="popover-divider" role="separator" />
          </Show>
          <button
            type="button"
            class="nav-link"
            data-testid="rail-reset-layout"
            onClick={() => {
              props.onResetRailLayout();
              setMoreOpen(false);
            }}
          >
            <Icon name="restore" size="sm" />
            <span>{t('desktop.nav.resetRailLayout')}</span>
          </button>
        </Show>

        <Show when={props.desktop && props.onNewWindow}>
          <div class="popover-divider" role="separator" />
          <button
            type="button"
            class="nav-link"
            onClick={() => {
              setMoreOpen(false);
              props.onNewWindow?.();
            }}
          >
            <Icon name="split" size="sm" />
            <span>{t('desktop.nav.newWindow')}</span>
          </button>
        </Show>

        <Show when={!props.desktop}>
          <div class="popover-divider" role="separator" />
          <button
            type="button"
            class="nav-link"
            onClick={() => {
              setMoreOpen(false);
              props.onToggleExamples();
            }}
          >
            <Icon name={props.examples ? 'eyeOff' : 'eye'} size="sm" />
            <span>{t(props.examples ? 'desktop.base.hideExamples' : 'desktop.base.showExamples')}</span>
          </button>
        </Show>
      </AnchoredMenuPortal>

      {/* Right-click context menu on any visible rail icon: move out to More / reset */}
      <AnchoredMenuPortal
        open={Boolean(itemContextMenu())}
        anchorPoint={itemContextMenu() ? { x: itemContextMenu()!.x, y: itemContextMenu()!.y } : undefined}
        minWidth={192}
        class="rail-pin-context-menu"
        onClose={() => setItemContextMenu(undefined)}
      >
        <Show when={itemContextMenu()}>
          {(ctx) => (
            <>
              <button
                type="button"
                class="nav-link"
                data-testid={`rail-move-out-${ctx().domain}`}
                disabled={!canRemoveFromRail()}
                onClick={() => {
                  props.onMoveDomainToOverflow(ctx().domain);
                  setItemContextMenu(undefined);
                }}
              >
                <Icon name="more" size="sm" />
                <span>{t('desktop.nav.unpinFromRail')}</span>
              </button>
              <Show when={isCustomized()}>
                <div class="popover-divider" role="separator" />
                <button
                  type="button"
                  class="nav-link"
                  onClick={() => {
                    props.onResetRailLayout();
                    setItemContextMenu(undefined);
                  }}
                >
                  <Icon name="restore" size="sm" />
                  <span>{t('desktop.nav.resetRailLayout')}</span>
                </button>
              </Show>
            </>
          )}
        </Show>
      </AnchoredMenuPortal>

      {/* Right-click quick settings destinations */}
      <AnchoredMenuPortal
        open={Boolean(settingsMenu())}
        anchorPoint={settingsMenu() ? { x: settingsMenu()!.x, y: settingsMenu()!.y } : undefined}
        minWidth={192}
        class="rail-settings-context-menu"
        onClose={() => setSettingsMenu(undefined)}
      >
        <For each={SETTINGS_QUICK_LINKS}>
          {(item) => (
            <button
              type="button"
              class="nav-link"
              onClick={() => {
                setSettingsMenu(undefined);
                go(`settings/${item.key}`);
                props.onNavigate();
              }}
            >
              <Icon name={item.icon} size="sm" />
              <span>{t(`desktop.base.${item.key}`)}</span>
            </button>
          )}
        </For>
      </AnchoredMenuPortal>
    </aside>
  );
}
