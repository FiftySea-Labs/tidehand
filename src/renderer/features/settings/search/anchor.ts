import { createEffect, createSignal } from 'solid-js';
import type { SettingsNavigationTarget } from '../../../../shared/settings-overview';
import { findSettingsPlace, isSettingsPlaceId, splitSettingsRoutePath } from '../../../../shared/settings-places';
import { go } from '../../../app/navigation';

export interface ActiveSettingsTarget {
  target: SettingsNavigationTarget;
  nonce: number;
}

const [activeTarget, setActiveTarget] = createSignal<ActiveSettingsTarget | null>(null);
let nextNonce = 1;

const SAFE_ANCHOR_ID_RE = /^[A-Za-z0-9._-]{1,96}$/;
const SAFE_FOCUS_ID_RE = /^[A-Za-z0-9._:-]{1,96}$/;

function sanitizeAnchorId(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  return SAFE_ANCHOR_ID_RE.test(value) ? value : undefined;
}

function sanitizeFocusId(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  return SAFE_FOCUS_ID_RE.test(value) ? value : undefined;
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined') return true;
  if (document.documentElement.dataset.motion === 'reduced') return true;
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
}

function escapeAttrValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, '\\$&');
}

function resolveRoutePath(target: SettingsNavigationTarget): string {
  if (target.placeId === 'mcp' && target.subTab === 'local') {
    return 'settings/mcp/local';
  }
  if (target.placeId === 'mcp' && target.subTab === 'connected') {
    return 'settings/mcp/connected';
  }
  if (target.placeId === 'permissions' && target.subTab === 'system') {
    return 'settings/permissions/system';
  }
  if (target.placeId === 'permissions' && target.subTab === 'grants') {
    return 'settings/permissions/grants';
  }
  return findSettingsPlace(target.placeId).path;
}

/**
 * Navigates to a Settings page and publishes a one-shot target reveal request
 * so the destination page can focus an entity, expand a collapsed section,
 * scroll to the exact setting row, and highlight it.
 */
export function navigateToSetting(target: SettingsNavigationTarget): void {
  const path = resolveRoutePath(target);
  setActiveTarget({ target, nonce: ++nextNonce });
  go(path);
}

/**
 * Hydrates a settings navigation target from URL hash query parameters
 * (e.g. `#/settings/general?target=general.keepRunningInBackground`) so
 * external deep links and AI settings links share the same anchor pipeline.
 */
export function syncSettingsTargetFromHash(): void {
  if (typeof window === 'undefined') return;
  const rawHash = window.location.hash.replace(/^#\/?/, '');
  const { basePath, query } = splitSettingsRoutePath(rawHash);
  if (!query || !basePath.startsWith('settings/')) return;
  const segments = basePath.split('/').filter(Boolean);
  const candidatePlace =
    segments[1] === 'models' && (segments[2] === 'routes' || segments[2] === 'runtimes')
      ? segments[2]
      : segments[1] === 'mcp' && segments[2] === 'local'
        ? 'browser'
        : segments[1];
  if (!isSettingsPlaceId(candidatePlace)) return;

  const subTab =
    candidatePlace === 'permissions' && (segments[2] === 'system' || segments[2] === 'grants')
      ? segments[2]
      : candidatePlace === 'mcp' && (segments[2] === 'local' || segments[2] === 'connected')
        ? segments[2]
        : undefined;
  const anchorId = sanitizeAnchorId(query.get('target'));
  const expandSectionId = sanitizeAnchorId(query.get('expand'));
  const focusEntityId = sanitizeFocusId(query.get('focus'));
  const rawAction = query.get('action');
  const action = rawAction === 'add' || rawAction === 'focus_credential' ? rawAction : undefined;
  if (!anchorId && !expandSectionId && !focusEntityId && !action) return;

  setActiveTarget({
    target: {
      placeId: candidatePlace,
      ...(subTab ? { subTab } : {}),
      anchorId,
      expandSectionId,
      focusEntityId,
      action,
    },
    nonce: ++nextNonce,
  });
}

export function useActiveSettingsTarget(): () => ActiveSettingsTarget | null {
  return activeTarget;
}

export function clearActiveSettingsTarget(): void {
  setActiveTarget(null);
}

/**
 * Resiliently tracks and highlights the target setting row inside the Settings
 * scroll container, following async IPC layout shifts briefly while yielding
 * immediately upon any direct user scroll or pointer/keyboard interaction.
 */
export function createSettingsTargetAnchor(getContainer: () => HTMLElement | undefined): void {
  createEffect(
    () => activeTarget(),
    (req) => {
      const container = getContainer();
      const anchorId = req?.target.anchorId;
      if (!req || !anchorId || !container) return;

      const fallbackId = req.target.fallbackAnchorId;
      const reduced = prefersReducedMotion();
      let highlightedEl: HTMLElement | null = null;
      let highlightTimer: ReturnType<typeof setTimeout> | undefined;
      let expiryTimer: ReturnType<typeof setTimeout> | undefined;
      let mutationObserver: MutationObserver | undefined;
      let resizeObserver: ResizeObserver | undefined;
      let stopped = false;
      let lastTop: number | undefined;
      let lastScrollHeight = 0;

      const stopFollowing = () => {
        stopped = true;
        mutationObserver?.disconnect();
        resizeObserver?.disconnect();
        if (expiryTimer !== undefined) clearTimeout(expiryTimer);
      };

      const expandCollapsedAncestors = (el: HTMLElement | null) => {
        if (!el) return;
        let cur: HTMLElement | null = el;
        while (cur && container.contains(cur)) {
          if (cur instanceof HTMLDetailsElement && !cur.open) {
            cur.open = true;
          }
          cur = cur.parentElement;
        }
      };

      const expandRequestedSection = () => {
        const sectionId = req.target.expandSectionId;
        if (!sectionId) return;
        const sectionEl = container.querySelector<HTMLElement>(
          `[data-setting-section="${escapeAttrValue(sectionId)}"]`,
        );
        if (!sectionEl) return;
        if (sectionEl instanceof HTMLDetailsElement && !sectionEl.open) {
          sectionEl.open = true;
          return;
        }
        const toggle = sectionEl.querySelector<HTMLElement>('[aria-expanded="false"]');
        if (toggle) toggle.click();
      };

      const findVisibleElement = (id: string | undefined): HTMLElement | null => {
        if (!id) return null;
        const selector = `[data-setting-target="${escapeAttrValue(id)}"]`;
        const el = container.querySelector<HTMLElement>(selector) ?? document.getElementById(id);
        if (!el || !container.contains(el)) return null;
        expandCollapsedAncestors(el);
        return el.getClientRects().length > 0 ? el : null;
      };

      const reveal = () => {
        if (stopped) return;
        expandRequestedSection();
        const next = findVisibleElement(anchorId) ?? findVisibleElement(fallbackId);
        if (!next) return;

        const changed = next !== highlightedEl;
        if (changed) {
          if (highlightTimer !== undefined) clearTimeout(highlightTimer);
          if (highlightedEl) delete highlightedEl.dataset.settingHighlighted;
        }
        highlightedEl = next;

        const scrollHost = container.closest<HTMLElement>('.page-scroll') ?? container;
        const top = next.getBoundingClientRect().top - scrollHost.getBoundingClientRect().top + scrollHost.scrollTop;
        if (
          !changed &&
          lastTop !== undefined &&
          Math.abs(top - lastTop) < 1 &&
          lastScrollHeight === scrollHost.scrollHeight
        ) {
          return;
        }
        lastTop = top;
        lastScrollHeight = scrollHost.scrollHeight;

        scrollHost.scrollTo({
          top: Math.max(0, top - 24),
          behavior: reduced ? 'auto' : 'smooth',
        });

        if (changed) {
          next.dataset.settingHighlighted = 'true';
          highlightTimer = setTimeout(
            () => {
              if (next.dataset.settingHighlighted) delete next.dataset.settingHighlighted;
            },
            reduced ? 1200 : 1600,
          );
        }
      };

      const frame = window.requestAnimationFrame(() => {
        if (stopped) return;
        reveal();
        mutationObserver = new MutationObserver(reveal);
        mutationObserver.observe(container, { childList: true, subtree: true });
        if (typeof ResizeObserver !== 'undefined') {
          resizeObserver = new ResizeObserver(reveal);
          for (const child of container.children) resizeObserver.observe(child);
        }
        expiryTimer = setTimeout(stopFollowing, 4000);
      });

      const scrollHost = container.closest<HTMLElement>('.page-scroll') ?? container;
      const userEvents = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;
      for (const name of userEvents) {
        scrollHost.addEventListener(name, stopFollowing, { passive: true });
      }

      return () => {
        window.cancelAnimationFrame(frame);
        stopFollowing();
        for (const name of userEvents) {
          scrollHost.removeEventListener(name, stopFollowing);
        }
        if (highlightTimer !== undefined) clearTimeout(highlightTimer);
        if (highlightedEl?.dataset.settingHighlighted) {
          delete highlightedEl.dataset.settingHighlighted;
        }
      };
    },
  );
}
