import {
  type AvatarEntityKind,
  type AvatarLiveState,
  type AvatarSvgPrimitive,
  type EntityAvatarConfig,
  entityInitial,
  FLOW_SYMBOLS,
  isAnimatedAvatarState,
  PIXEL_SHAPES,
  TIDEKIN_SHAPES,
} from '@tidehand/avatar-kit';
import { createEffect, createSignal, For, Match, Show, Switch } from 'solid-js';
import { useAvatarImageSrc } from './avatar-image-cache';
import './avatar.css';

export type EntityAvatarSize = 'xs' | 'sm' | 'md' | 'lg' | 'xl' | 'small' | 'medium' | 'large';

function SvgPrimitiveNode(props: { item: AvatarSvgPrimitive; mode: 'filled' | 'stroked' }) {
  const fill = () =>
    ('fill' in props.item ? props.item.fill : undefined) ?? (props.mode === 'filled' ? 'currentColor' : 'none');
  const stroke = () =>
    ('stroke' in props.item ? props.item.stroke : undefined) ?? (props.mode === 'stroked' ? 'currentColor' : undefined);

  return (
    <Switch>
      <Match when={props.item.tag === 'path'}>
        <path
          d={(props.item as Extract<AvatarSvgPrimitive, { tag: 'path' }>).d}
          fill={fill()}
          stroke={stroke()}
          stroke-width={props.item.strokeWidth}
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      </Match>
      <Match when={props.item.tag === 'circle'}>
        <circle
          cx={(props.item as Extract<AvatarSvgPrimitive, { tag: 'circle' }>).cx}
          cy={(props.item as Extract<AvatarSvgPrimitive, { tag: 'circle' }>).cy}
          r={(props.item as Extract<AvatarSvgPrimitive, { tag: 'circle' }>).r}
          fill={fill()}
          stroke={stroke()}
          stroke-width={props.item.strokeWidth}
        />
      </Match>
      <Match when={props.item.tag === 'rect'}>
        <rect
          x={(props.item as Extract<AvatarSvgPrimitive, { tag: 'rect' }>).x}
          y={(props.item as Extract<AvatarSvgPrimitive, { tag: 'rect' }>).y}
          width={(props.item as Extract<AvatarSvgPrimitive, { tag: 'rect' }>).width}
          height={(props.item as Extract<AvatarSvgPrimitive, { tag: 'rect' }>).height}
          rx={(props.item as Extract<AvatarSvgPrimitive, { tag: 'rect' }>).rx}
          fill={fill()}
          stroke={stroke()}
          stroke-width={props.item.strokeWidth}
        />
      </Match>
      <Match when={props.item.tag === 'line'}>
        <line
          x1={(props.item as Extract<AvatarSvgPrimitive, { tag: 'line' }>).x1}
          y1={(props.item as Extract<AvatarSvgPrimitive, { tag: 'line' }>).y1}
          x2={(props.item as Extract<AvatarSvgPrimitive, { tag: 'line' }>).x2}
          y2={(props.item as Extract<AvatarSvgPrimitive, { tag: 'line' }>).y2}
          stroke="currentColor"
          stroke-width={(props.item as Extract<AvatarSvgPrimitive, { tag: 'line' }>).strokeWidth ?? 2.4}
          stroke-linecap="round"
        />
      </Match>
      <Match when={props.item.tag === 'ellipse'}>
        <ellipse
          cx={(props.item as Extract<AvatarSvgPrimitive, { tag: 'ellipse' }>).cx}
          cy={(props.item as Extract<AvatarSvgPrimitive, { tag: 'ellipse' }>).cy}
          rx={(props.item as Extract<AvatarSvgPrimitive, { tag: 'ellipse' }>).rx}
          ry={(props.item as Extract<AvatarSvgPrimitive, { tag: 'ellipse' }>).ry}
          fill={fill()}
          stroke={stroke()}
          stroke-width={props.item.strokeWidth}
        />
      </Match>
    </Switch>
  );
}

function TidekinEyes(props: { eyeY: number }) {
  const y = () => props.eyeY;
  return (
    <g class="tk-eyes">
      <g class="tk-eye-normal" fill="var(--av-eye)">
        <rect x="16.4" y={y() - 2.6} width="3.8" height="5.6" rx="1.9" />
        <rect x="27.8" y={y() - 2.6} width="3.8" height="5.6" rx="1.9" />
      </g>
      <g class="tk-eye-focus" fill="var(--av-eye)">
        <rect x="16" y={y() - 1.1} width="4.6" height="2.8" rx="1.4" />
        <rect x="27.4" y={y() - 1.1} width="4.6" height="2.8" rx="1.4" />
      </g>
      <g class="tk-eye-happy" fill="none" stroke="var(--av-eye)" stroke-width="2.5" stroke-linecap="round">
        <path d={`M15.8 ${y() + 1.2} Q18.3 ${y() - 2.6} 20.8 ${y() + 1.2}`} />
        <path d={`M27.2 ${y() + 1.2} Q29.7 ${y() - 2.6} 32.2 ${y() + 1.2}`} />
      </g>
      <g class="tk-eye-error" fill="none" stroke="var(--av-eye)" stroke-width="2.3" stroke-linecap="round">
        <path d={`M16.2 ${y() - 2} L20.4 ${y() + 2.2} M20.4 ${y() - 2} L16.2 ${y() + 2.2}`} />
        <path d={`M27.6 ${y() - 2} L31.8 ${y() + 2.2} M31.8 ${y() - 2} L27.6 ${y() + 2.2}`} />
      </g>
      <g class="tk-eye-sleep" fill="none" stroke="var(--av-eye)" stroke-width="2.3" stroke-linecap="round">
        <path d={`M16 ${y() + 0.5} H20.6 M27.4 ${y() + 0.5} H32`} />
      </g>
    </g>
  );
}

function PixelEyes(props: { eyeY: number }) {
  const y = () => props.eyeY;
  return (
    <g class="tk-eyes">
      <g class="tk-eye-normal" fill="var(--av-eye)">
        <rect x="4" y={y()} width="2" height="3" />
        <rect x="10" y={y()} width="2" height="3" />
      </g>
      <g class="tk-eye-focus" fill="var(--av-eye)">
        <rect x="4" y={y() + 1} width="2" height="1.5" />
        <rect x="10" y={y() + 1} width="2" height="1.5" />
      </g>
      <g class="tk-eye-happy" fill="var(--av-eye)">
        <rect x="4" y={y()} width="2" height="1" />
        <rect x="3" y={y() + 1} width="1" height="1" />
        <rect x="6" y={y() + 1} width="1" height="1" />
        <rect x="10" y={y()} width="2" height="1" />
        <rect x="9" y={y() + 1} width="1" height="1" />
        <rect x="12" y={y() + 1} width="1" height="1" />
      </g>
      <g class="tk-eye-error" fill="var(--av-eye)">
        <rect x="4" y={y()} width="1" height="1" />
        <rect x="6" y={y()} width="1" height="1" />
        <rect x="5" y={y() + 1} width="1" height="1" />
        <rect x="4" y={y() + 2} width="1" height="1" />
        <rect x="6" y={y() + 2} width="1" height="1" />
        <rect x="10" y={y()} width="1" height="1" />
        <rect x="12" y={y()} width="1" height="1" />
        <rect x="11" y={y() + 1} width="1" height="1" />
        <rect x="10" y={y() + 2} width="1" height="1" />
        <rect x="12" y={y() + 2} width="1" height="1" />
      </g>
      <g class="tk-eye-sleep" fill="var(--av-eye)">
        <rect x="4" y={y() + 1} width="2" height="1" />
        <rect x="10" y={y() + 1} width="2" height="1" />
      </g>
    </g>
  );
}

/**
 * Shared three-layer BOT / Flow avatar component for TideHand Desktop.
 *
 * - Layer 1 (Perimeter Ring): glides smoothly along circular (BOT) or rounded-square (Flow)
 *   perimeters using `pathLength="100"` + `stroke-dashoffset`.
 * - Layer 2 (Entity Core): renders Tidekin companion, Pixel sprite, Flow symbol, Emoji,
 *   Initials, or cached image artwork.
 * - Layer 3 (Status Badge): bottom-right semantic dot with cutout border.
 */
export function EntityAvatar(props: {
  entity: AvatarEntityKind;
  config: EntityAvatarConfig;
  name?: string;
  size?: EntityAvatarSize;
  state?: AvatarLiveState;
  /** Enables gentle idle blinking and poke feedback on focused hero avatars. */
  alive?: boolean;
  /** Hides inner eye detail on miniature surfaces (e.g. 24px or group mosaic cells). */
  hideEyes?: boolean;
  imageSrc?: string;
  class?: string;
}) {
  let hostEl: HTMLSpanElement | undefined;
  const [onScreen, setOnScreen] = createSignal(true);
  const [pageHidden, setPageHidden] = createSignal(typeof document !== 'undefined' ? document.hidden : false);
  const [poked, setPoked] = createSignal(false);
  const [entering, setEntering] = createSignal(false);

  const sizeKey = () => props.size ?? 'md';
  const liveState = (): AvatarLiveState => props.state ?? 'idle';
  const hideEyes = () => props.hideEyes === true || sizeKey() === 'xs';
  const shouldObserve = () => isAnimatedAvatarState(liveState()) || props.alive === true;
  const cachedImageSrc = useAvatarImageSrc(() => (props.config.kind === 'image' ? props.config.assetId : undefined));
  const resolvedImageSrc = () => props.imageSrc ?? cachedImageSrc();
  const [imageError, setImageError] = createSignal(false);
  createEffect(
    () => resolvedImageSrc(),
    () => {
      setImageError(false);
    },
  );

  // Pause CSS animations automatically when scrolled offscreen or window is hidden.
  createEffect(
    () => shouldObserve(),
    (active) => {
      if (!active || typeof window === 'undefined') {
        setOnScreen(true);
        return;
      }
      const onVis = () => setPageHidden(document.hidden);
      document.addEventListener('visibilitychange', onVis);
      let io: IntersectionObserver | undefined;
      if (hostEl && typeof IntersectionObserver !== 'undefined') {
        io = new IntersectionObserver(
          (entries) => {
            const last = entries[entries.length - 1];
            if (last) setOnScreen(last.isIntersecting);
          },
          { rootMargin: '80px' },
        );
        io.observe(hostEl);
      }
      return () => {
        document.removeEventListener('visibilitychange', onVis);
        io?.disconnect();
      };
    },
  );

  // Trigger one-shot transition motion only on state entry into `done` or `error`.
  let previousState: AvatarLiveState | undefined;
  createEffect(
    () => liveState(),
    (next) => {
      const prev = previousState;
      previousState = next;
      if (prev !== undefined && prev !== next && (next === 'done' || next === 'error')) {
        setEntering(true);
        const timer = window.setTimeout(() => setEntering(false), 520);
        return () => window.clearTimeout(timer);
      }
      return undefined;
    },
  );

  function handlePoke() {
    if (!props.alive || liveState() !== 'idle') return;
    setPoked(false);
    requestAnimationFrame(() => setPoked(true));
    window.setTimeout(() => setPoked(false), 500);
  }

  const paused = () => !onScreen() || pageHidden();

  return (
    <span
      ref={hostEl}
      class={[
        'entity-avatar',
        `entity-avatar-${props.entity}`,
        `entity-avatar-${sizeKey()}`,
        `entity-avatar-tone-${props.config.tone}`,
        {
          'is-alive': props.alive === true,
          'is-poked': poked(),
          'is-entering': entering(),
          'is-paused': paused(),
        },
        props.class,
      ]}
      data-state={liveState()}
      aria-hidden="true"
      onClick={handlePoke}
    >
      <svg class="entity-avatar-ring" viewBox="0 0 48 48" aria-hidden="true">
        <Show
          when={props.entity === 'flow'}
          fallback={
            <>
              <circle class="entity-avatar-ring-track" cx="24" cy="24" r="22" pathLength="100" />
              <circle class="entity-avatar-ring-arc" cx="24" cy="24" r="22" pathLength="100" />
            </>
          }
        >
          <rect class="entity-avatar-ring-track" x="2" y="2" width="44" height="44" rx="13" pathLength="100" />
          <rect class="entity-avatar-ring-arc" x="2" y="2" width="44" height="44" rx="13" pathLength="100" />
        </Show>
      </svg>

      <span class="entity-avatar-core">
        <Switch fallback={<span class="entity-avatar-initial">{entityInitial(props.name)}</span>}>
          <Match when={props.config.kind === 'tidekin'}>
            {(() => {
              const def = () =>
                TIDEKIN_SHAPES[(props.config as Extract<EntityAvatarConfig, { kind: 'tidekin' }>).shape] ??
                TIDEKIN_SHAPES.pebble;
              return (
                <svg class="entity-avatar-svg" viewBox="0 0 48 48" fill="currentColor" aria-hidden="true">
                  <g class="tk-body">
                    <For each={def().primitives}>{(item) => <SvgPrimitiveNode item={item} mode="filled" />}</For>
                    <Show when={!hideEyes()}>
                      <TidekinEyes eyeY={def().eyeY} />
                    </Show>
                  </g>
                </svg>
              );
            })()}
          </Match>

          <Match when={props.config.kind === 'pixel'}>
            {(() => {
              const def = () =>
                PIXEL_SHAPES[(props.config as Extract<EntityAvatarConfig, { kind: 'pixel' }>).shape] ??
                PIXEL_SHAPES['px-cat'];
              return (
                <svg
                  class="entity-avatar-svg"
                  viewBox="0 0 16 16"
                  shape-rendering="crispEdges"
                  fill="currentColor"
                  aria-hidden="true"
                >
                  <g class="tk-body tk-pixel-body">
                    <path d={def().bodyPath} />
                    <Show when={!hideEyes()}>
                      <PixelEyes eyeY={def().eyeY} />
                    </Show>
                  </g>
                </svg>
              );
            })()}
          </Match>

          <Match when={props.config.kind === 'symbol'}>
            {(() => {
              const def = () =>
                FLOW_SYMBOLS[(props.config as Extract<EntityAvatarConfig, { kind: 'symbol' }>).symbol] ??
                FLOW_SYMBOLS.workflow;
              return (
                <svg
                  class="entity-avatar-svg"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.8"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <For each={def().primitives}>{(item) => <SvgPrimitiveNode item={item} mode="stroked" />}</For>
                </svg>
              );
            })()}
          </Match>

          <Match when={props.config.kind === 'emoji'}>
            <span class="entity-avatar-emoji">
              {(props.config as Extract<EntityAvatarConfig, { kind: 'emoji' }>).emoji}
            </span>
          </Match>

          <Match when={props.config.kind === 'image' && resolvedImageSrc() && !imageError()}>
            <img
              class="entity-avatar-photo"
              src={resolvedImageSrc()}
              alt=""
              draggable={false}
              onError={() => setImageError(true)}
            />
          </Match>
        </Switch>
      </span>

      <span class="entity-avatar-badge">
        <span class="entity-avatar-badge-pulse" />
      </span>
    </span>
  );
}
