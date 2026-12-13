import {
  AVATAR_POKE_DURATION_SECONDS,
  avatarFrame,
  avatarPhaseOffset,
  isAnimatedAvatarState,
  type AvatarLayer,
  type AvatarLiveState,
} from '@tidehand/avatar-kit';
import { createEffect, createMemo, createUniqueId } from 'solid-js';
import { useAppearance } from '../../theme/context';
import { isIdleMotionPausedByInactivity, subscribeIdleMotionActivity } from './idle-activity';

const SVG_NS = 'http://www.w3.org/2000/svg';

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
  let lastPokeToken = 0;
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
      if (prior?.id !== id) elapsed = 0;
      prior = { id, state };

      const pokeTriggered = !options.still && state === 'idle' && pokeToken > lastPokeToken;
      lastPokeToken = pokeToken;

      const busy = isAnimatedAvatarState(state);
      const idleMotion = state === 'idle' && (hero || hovered);
      const animate = busy || idleMotion;
      const oneShot = state === 'waiting' || state === 'done' || state === 'error';
      let age = changed && !options.still && (animate || oneShot) ? 0 : 100;
      let pokeAge: number | undefined = pokeTriggered ? 0 : undefined;

      function paint() {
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
      }
      paint();

      const needsLoop = animate || (oneShot && changed) || pokeTriggered;
      if (options.still || !needsLoop) return;

      let disposed = false;
      let visible = typeof IntersectionObserver === 'undefined';
      let request: number | undefined;
      let last: number | undefined;

      function shouldPauseIdle() {
        return !busy && !oneShot && !hovered && pokeAge === undefined && isIdleMotionPausedByInactivity();
      }

      function currentInterval() {
        if (busy || (oneShot && age < 0.8) || pokeAge !== undefined) {
          return 1000 / (hero ? 30 : 24);
        }
        return 1000 / 18;
      }

      function tick(now: number) {
        request = undefined;
        if (!visible || document.hidden || shouldPauseIdle()) return;
        if (last === undefined) last = now;
        const interval = currentInterval();
        if (now - last >= interval - 1) {
          const dt = (now - last) / 1000;
          last = now;
          elapsed += dt;
          age += dt;
          if (pokeAge !== undefined) {
            pokeAge += dt;
            if (pokeAge >= AVATAR_POKE_DURATION_SECONDS) pokeAge = undefined;
          }
          paint();
        }
        if (animate || age < 0.8 || pokeAge !== undefined) {
          request = requestAnimationFrame(tick);
        } else {
          dispose();
        }
      }

      function sync() {
        if (disposed) return;
        if (request !== undefined) {
          cancelAnimationFrame(request);
          request = undefined;
        }
        last = undefined;
        if (visible && !document.hidden && !shouldPauseIdle()) {
          request = requestAnimationFrame(tick);
        }
      }

      const observer =
        typeof IntersectionObserver === 'undefined'
          ? undefined
          : new IntersectionObserver((entries) => {
              visible = entries.at(-1)?.isIntersecting ?? false;
              sync();
            });
      const unsubscribeIdle = idleMotion && !busy ? subscribeIdleMotionActivity(sync) : undefined;

      function dispose() {
        disposed = true;
        visible = false;
        observer?.disconnect();
        unsubscribeIdle?.();
        document.removeEventListener('visibilitychange', sync);
        if (request !== undefined) {
          cancelAnimationFrame(request);
          request = undefined;
        }
      }
      observer?.observe(svg);
      document.addEventListener('visibilitychange', sync);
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
