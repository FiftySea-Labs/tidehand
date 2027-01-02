import {
  AVATAR_POKE_DURATION_SECONDS,
  avatarFrame,
  avatarPhaseOffset,
  isAnimatedAvatarState,
  type AvatarLayer,
  type AvatarLiveState,
} from '@tidehand/avatar-kit';
import { createEffect, createMemo, createUniqueId, untrack } from 'solid-js';
import { useAppearance } from '../../theme/context';
import { isAmbientMotionPaused, subscribeAmbientMotionPaused } from '../../ui/motion/ambient-gate';
import { isIdleMotionPausedByInactivity, subscribeIdleMotionActivity } from './idle-activity';

const SVG_NS = 'http://www.w3.org/2000/svg';

// Shared singleton IntersectionObserver + single rAF animation scheduler across all active
// PresetAvatar instances to eliminate per-avatar rAF loops and duplicate document listeners.
interface ScheduledAvatarEntry {
  isActive: (now: number) => boolean;
  step: (now: number) => boolean;
  resetClock: () => void;
}

const activeAvatarEntries = new Set<ScheduledAvatarEntry>();
let sharedAvatarRafId: number | undefined;
let inSharedAvatarFrame = false;
let sharedAvatarVisibilityBound = false;
let unbindSharedAmbientGate: (() => void) | undefined;

let sharedAvatarObserver: IntersectionObserver | undefined;
let sharedAvatarObserverCtor: typeof IntersectionObserver | undefined;
const avatarVisibilityListeners = new Map<Element, (visible: boolean) => void>();

function stopSharedAvatarRaf(): void {
  if (sharedAvatarRafId !== undefined) {
    cancelAnimationFrame(sharedAvatarRafId);
    sharedAvatarRafId = undefined;
  }
}

function hasAnyActiveAvatar(now: number): boolean {
  if (typeof document !== 'undefined' && (document.hidden || isAmbientMotionPaused())) return false;
  for (const entry of activeAvatarEntries) {
    if (entry.isActive(now)) return true;
  }
  return false;
}

function runSharedAvatarFrame(now: number): void {
  sharedAvatarRafId = undefined;
  if (typeof document !== 'undefined' && (document.hidden || isAmbientMotionPaused())) return;
  inSharedAvatarFrame = true;
  try {
    const snapshot = [...activeAvatarEntries];
    for (let i = 0; i < snapshot.length; i += 1) {
      const entry = snapshot[i]!;
      if (!activeAvatarEntries.has(entry)) continue;
      if (!entry.isActive(now)) continue;
      const keepRunning = entry.step(now);
      if (!keepRunning) {
        activeAvatarEntries.delete(entry);
      }
    }
  } finally {
    inSharedAvatarFrame = false;
  }
  if (activeAvatarEntries.size === 0) {
    stopSharedAvatarRaf();
    unbindSharedAvatarVisibility();
    return;
  }
  if (sharedAvatarRafId === undefined && hasAnyActiveAvatar(now)) {
    sharedAvatarRafId = requestAnimationFrame(runSharedAvatarFrame);
  }
}

function syncSharedAvatarScheduler(): void {
  const now = performance.now();
  if (activeAvatarEntries.size === 0 || !hasAnyActiveAvatar(now)) {
    stopSharedAvatarRaf();
    if (activeAvatarEntries.size === 0) unbindSharedAvatarVisibility();
    return;
  }
  if (!inSharedAvatarFrame && sharedAvatarRafId === undefined) {
    sharedAvatarRafId = requestAnimationFrame(runSharedAvatarFrame);
  }
}

function handleSharedAvatarVisibilityChange(): void {
  for (const entry of activeAvatarEntries) {
    entry.resetClock();
  }
  syncSharedAvatarScheduler();
}

function bindSharedAvatarVisibility(): void {
  if (sharedAvatarVisibilityBound || typeof document === 'undefined') return;
  sharedAvatarVisibilityBound = true;
  document.addEventListener('visibilitychange', handleSharedAvatarVisibilityChange);
  unbindSharedAmbientGate = subscribeAmbientMotionPaused(() => handleSharedAvatarVisibilityChange());
}

function unbindSharedAvatarVisibility(): void {
  if (!sharedAvatarVisibilityBound || typeof document === 'undefined') return;
  sharedAvatarVisibilityBound = false;
  document.removeEventListener('visibilitychange', handleSharedAvatarVisibilityChange);
  unbindSharedAmbientGate?.();
  unbindSharedAmbientGate = undefined;
}

function observeAvatarVisibility(el: Element, onVisible: (visible: boolean) => void): () => void {
  if (typeof IntersectionObserver === 'undefined') return () => {};
  if (!sharedAvatarObserver || sharedAvatarObserverCtor !== IntersectionObserver) {
    sharedAvatarObserver?.disconnect();
    sharedAvatarObserverCtor = IntersectionObserver;
    sharedAvatarObserver = new IntersectionObserver((entries) => {
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i]!;
        if (entry.target) {
          avatarVisibilityListeners.get(entry.target)?.(entry.isIntersecting);
        } else {
          // Support simplified test stubs that emit `{ isIntersecting }` without a `target` field.
          for (const listener of avatarVisibilityListeners.values()) {
            listener(entry.isIntersecting);
          }
        }
      }
    });
  }
  const observer = sharedAvatarObserver;
  avatarVisibilityListeners.set(el, onVisible);
  observer.observe(el);
  return () => {
    avatarVisibilityListeners.delete(el);
    observer.unobserve?.(el);
    if (avatarVisibilityListeners.size === 0 && sharedAvatarObserver === observer) {
      observer.disconnect();
      sharedAvatarObserver = undefined;
    }
  };
}

function svgPath() {
  return document.createElementNS(SVG_NS, 'path');
}

function attribute(node: SVGElement, key: string, value: string | number) {
  const text = String(value);
  if (node.getAttribute(key) !== text) node.setAttribute(key, text);
}

// Preserve the paths between frames. Clipping belongs to the outer coordinate
// space, so only clipped paths need an extra group.
function createLayer(svg: SVGSVGElement, clipId: string) {
  const path = svgPath();
  svg.append(path);
  let mask: SVGPathElement | undefined;
  let group: SVGGElement | undefined;
  return {
    update(layer: AvatarLayer) {
      if (layer.clip && !mask) {
        const clip = document.createElementNS(SVG_NS, 'clipPath');
        clip.id = clipId;
        mask = svgPath();
        clip.append(mask);
        group = document.createElementNS(SVG_NS, 'g');
        path.replaceWith(group);
        group.append(clip, path);
      }
      if (layer.clip && mask && group) {
        attribute(mask, 'd', layer.clip.d);
        attribute(mask, 'transform', layer.clip.transform);
        attribute(group, 'clip-path', `url(#${clipId})`);
      } else group?.removeAttribute('clip-path');
      attribute(path, 'd', layer.d);
      attribute(path, 'transform', layer.transform);
      attribute(path, 'fill', layer.fill || 'none');
      attribute(path, 'stroke', layer.stroke || 'none');
      attribute(path, 'stroke-width', layer.strokeWidth);
      attribute(path, 'opacity', layer.opacity);
    },
    remove: () => (group ?? path).remove(),
  };
}

export function PresetAvatar(props: {
  id: string;
  size: number;
  state: AvatarLiveState;
  hero: boolean;
  still: boolean;
  seed?: string;
  hovered?: boolean;
  pokeToken?: number;
}) {
  const appearance = useAppearance();
  const dark = createMemo(() => appearance.resolved().resolvedScheme === 'dark');
  const id = createMemo(() => props.id);
  const phase = createMemo(() => avatarPhaseOffset(props.seed ?? props.id));
  const prefix = createUniqueId();
  const layers: ReturnType<typeof createLayer>[] = [];
  let svg!: SVGSVGElement;
  let prior: { id: string; state: AvatarLiveState } | undefined;
  let lastPokeToken = untrack(() => props.pokeToken ?? 0);
  let pokeStartedAtMs: number | undefined;
  let elapsed = 0;

  createEffect(
    () => ({
      id: id(),
      size: props.size,
      state: props.state,
      hero: props.hero,
      dark: dark(),
      still: props.still,
      phase: phase(),
      hovered: Boolean(props.hovered),
      pokeToken: props.pokeToken ?? 0,
    }),
    (options) => {
      const { state, hero, id, hovered, pokeToken } = options;
      const changed = prior?.id === id && state !== prior.state;
      const previous = changed ? prior?.state : state;
      if (prior?.id !== id) {
        elapsed = 0;
        pokeStartedAtMs = undefined;
      }
      prior = { id, state };

      const pokeTriggered = !options.still && state === 'idle' && pokeToken > lastPokeToken;
      lastPokeToken = pokeToken;
      if (options.still || state !== 'idle') {
        pokeStartedAtMs = undefined;
      } else if (pokeTriggered) {
        pokeStartedAtMs = performance.now();
      }

      const busy = isAnimatedAvatarState(state);
      const idleMotion = state === 'idle' && (hero || hovered);
      const animate = busy || idleMotion;
      const oneShot = state === 'waiting' || state === 'done' || state === 'error';
      let age = changed && !options.still && (animate || oneShot) ? 0 : 100;

      function currentPokeAge(now: number): number | undefined {
        if (pokeStartedAtMs === undefined || options.still || state !== 'idle') return undefined;
        const next = Math.max(0, (now - pokeStartedAtMs) / 1000);
        if (next >= AVATAR_POKE_DURATION_SECONDS) {
          pokeStartedAtMs = undefined;
          return undefined;
        }
        return next;
      }

      function paint(now = performance.now()) {
        const pokeAge = currentPokeAge(now);
        const frame = avatarFrame(id, {
          ...options,
          previous,
          t: elapsed,
          age,
          phase: options.phase,
          hovered,
          pokeAge,
        });
        for (let i = 0; i < frame.length; i++) {
          const layer = (layers[i] ??= createLayer(svg, `avatar-${prefix}-${i}`));
          layer.update(frame[i]);
        }
        while (layers.length > frame.length) layers.pop()?.remove();
        return pokeAge;
      }
      const initialPokeAge = paint();

      const needsLoop = animate || (oneShot && changed) || initialPokeAge !== undefined;
      if (options.still || !needsLoop) return;

      let disposed = false;
      let visible = typeof IntersectionObserver === 'undefined';
      let last: number | undefined;

      function shouldPauseIdle(now = performance.now()) {
        return !busy && !oneShot && !hovered && currentPokeAge(now) === undefined && isIdleMotionPausedByInactivity();
      }

      function currentInterval(now: number) {
        if (busy || (oneShot && age < 0.8) || currentPokeAge(now) !== undefined) {
          return 1000 / (hero ? 30 : 24);
        }
        return 1000 / 18;
      }

      const scheduledEntry: ScheduledAvatarEntry = {
        isActive(now: number) {
          return !disposed && visible && !shouldPauseIdle(now);
        },
        resetClock() {
          last = undefined;
        },
        step(now: number) {
          if (disposed || !visible || shouldPauseIdle(now)) return true;
          if (last === undefined) last = now;
          const interval = currentInterval(now);
          let activePokeAge = currentPokeAge(now);
          if (now - last >= interval - 1) {
            const dt = (now - last) / 1000;
            last = now;
            elapsed += dt;
            age += dt;
            activePokeAge = paint(now);
          }
          if (animate || age < 0.8 || activePokeAge !== undefined) {
            return true;
          }
          dispose();
          return false;
        },
      };

      function sync() {
        if (disposed) return;
        last = undefined;
        syncSharedAvatarScheduler();
      }

      const stopVisibilityObserver = observeAvatarVisibility(svg, (nextVisible) => {
        visible = nextVisible;
        sync();
      });
      const unsubscribeIdle = idleMotion && !busy ? subscribeIdleMotionActivity(sync) : undefined;

      function dispose() {
        if (disposed) return;
        disposed = true;
        visible = false;
        activeAvatarEntries.delete(scheduledEntry);
        stopVisibilityObserver();
        unsubscribeIdle?.();
        syncSharedAvatarScheduler();
      }

      activeAvatarEntries.add(scheduledEntry);
      bindSharedAvatarVisibility();
      sync();
      return dispose;
    },
  );

  return (
    <svg
      ref={svg}
      class="entity-avatar-svg"
      viewBox="0 0 100 100"
      stroke-linejoin="round"
      stroke-linecap="round"
      data-preset={id()}
      aria-hidden="true"
    />
  );
}
