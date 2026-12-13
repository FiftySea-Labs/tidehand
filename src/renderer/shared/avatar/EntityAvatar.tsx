import {
  type AvatarEntityKind,
  type AvatarLiveState,
  type EntityAvatarConfig,
  avatarAmbientDelayMs,
  entityInitial,
  isAnimatedAvatarState as active,
  resolveBotAvatar,
  resolveFlowAvatar,
} from '@tidehand/avatar-kit';
import { createEffect, createMemo, createSignal, Match, Show, Switch, untrack } from 'solid-js';
import { useAppearance } from '../../theme/context';
import { useAvatarImageSrc } from './avatar-image-cache';
import { subscribeIdleMotionActivity } from './idle-activity';
import { PresetAvatar } from './PresetAvatar';
import './avatar.css';

const avatarSizes = { mini: 14, xs: 24, sm: 28, small: 28, md: 38, medium: 38, lg: 48, xl: 68, large: 68 };
export type EntityAvatarSize = keyof typeof avatarSizes;

const HOVER_TARGET_SELECTOR =
  '[data-avatar-hover], .sidebar-row-wrap, .sidebar-pinned-tile, .entity-title, .avatar-popover-trigger';

/** Ignore brief run phases, but never postpone an actionable or settled state. */
export function createAvatarState(getState: () => AvatarLiveState | undefined) {
  const requested = createMemo(() => getState() ?? 'idle');
  const initial = untrack(requested);
  const [state, setState] = createSignal<AvatarLiveState>(active(initial) ? 'idle' : initial);
  createEffect(requested, (next) => {
    if (!active(next)) {
      setState(next);
      return;
    }
    setState((current) => (active(current) ? current : 'idle'));
    const timer = window.setTimeout(() => setState(next), 250);
    return () => window.clearTimeout(timer);
  });
  return state;
}

export function AvatarBadge(props: { state: AvatarLiveState; includeActivity?: boolean }) {
  const visible = () =>
    props.state === 'waiting' ||
    props.state === 'done' ||
    props.state === 'error' ||
    (props.includeActivity && active(props.state));
  return (
    <Show when={visible()}>
      <span class="entity-avatar-badge" aria-hidden="true" />
    </Show>
  );
}

export function EntityAvatar(props: {
  entity: AvatarEntityKind;
  config: EntityAvatarConfig;
  name?: string;
  size?: EntityAvatarSize;
  state?: AvatarLiveState;
  alive?: boolean;
  /** Stable entity ID used to stagger concurrent idle breathing and blink phases. */
  seed?: string;
  /** Enable zero-repaint GPU ambient breathing on idle pinned BOT/Flow tiles. */
  ambientBreath?: boolean;
  /** Wake an idle BOT/Flow avatar with a friendly greeting when hovering its row/container. */
  hoverWake?: boolean;
  /** Allow click-to-poke bounce feedback on non-navigation focused BOT/Flow avatars. */
  pokeable?: boolean;
  imageSrc?: string;
  class?: string;
}) {
  const appearance = useAppearance();
  const reduced = createMemo(() => appearance.resolved().resolvedReducedMotion || appearance.system().reducedMotion);
  const config = createMemo(() =>
    props.entity === 'bot'
      ? resolveBotAvatar({ id: '', avatar: props.config })
      : resolveFlowAvatar({ id: '', avatar: props.config }),
  );
  const size = () => props.size ?? 'md';
  const state = createAvatarState(() => props.state);
  const presetId = createMemo(() => {
    const value = config();
    return value.kind === 'preset' ? value.id : undefined;
  });
  const emoji = () => {
    const value = config();
    return value.kind === 'emoji' ? value.emoji : undefined;
  };
  const cachedImage = useAvatarImageSrc(() => {
    const value = config();
    return value.kind === 'image' ? value.assetId : undefined;
  });
  const image = () => props.imageSrc ?? cachedImage();
  const [failed, setFailed] = createSignal<string>();
  const [hovered, setHovered] = createSignal(false);
  const [pokeToken, setPokeToken] = createSignal(0);
  let rootEl: HTMLSpanElement | undefined;

  const canHoverWake = () => Boolean(props.hoverWake && presetId() && !reduced());
  const canPoke = () => Boolean(props.pokeable && presetId() && !reduced());
  const ambientActive = () =>
    Boolean(props.ambientBreath && !props.alive && !hovered() && state() === 'idle' && !reduced());
  const ambientDelay = createMemo(() => `-${avatarAmbientDelayMs(props.seed ?? presetId() ?? props.name ?? '')}ms`);

  createEffect(
    () => ambientActive(),
    (activeAmbient) => {
      if (!activeAmbient) return;
      return subscribeIdleMotionActivity(() => {});
    },
  );

  createEffect(
    () => canHoverWake(),
    (enabled) => {
      if (!enabled || !rootEl) {
        setHovered(false);
        return;
      }
      const target = rootEl.closest<HTMLElement>(HOVER_TARGET_SELECTOR) ?? rootEl;
      const onEnter = () => setHovered(true);
      const onLeave = () => setHovered(false);
      const onFocusIn = (event: FocusEvent) => {
        if (event.target instanceof Element && event.target.matches(':focus-visible')) {
          setHovered(true);
        }
      };
      const onFocusOut = (event: FocusEvent) => {
        if (!(event.relatedTarget instanceof Node) || !target.contains(event.relatedTarget)) {
          setHovered(false);
        }
      };
      target.addEventListener('pointerenter', onEnter);
      target.addEventListener('pointerleave', onLeave);
      target.addEventListener('focusin', onFocusIn);
      target.addEventListener('focusout', onFocusOut);
      return () => {
        target.removeEventListener('pointerenter', onEnter);
        target.removeEventListener('pointerleave', onLeave);
        target.removeEventListener('focusin', onFocusIn);
        target.removeEventListener('focusout', onFocusOut);
      };
    },
  );

  function handlePoke() {
    if (!canPoke() || state() !== 'idle') return;
    setPokeToken((count) => count + 1);
  }

  return (
    <span
      ref={rootEl}
      class={[
        'entity-avatar',
        `entity-avatar-${props.entity}`,
        `entity-avatar-${size()}`,
        {
          'entity-avatar-ambient-breath': ambientActive(),
          'entity-avatar-pokeable': canPoke() && state() === 'idle',
        },
        props.class,
      ]}
      style={ambientActive() ? { '--av-ambient-delay': ambientDelay() } : undefined}
      data-state={state()}
      data-hovered={hovered() && state() === 'idle' ? 'true' : undefined}
      onClick={handlePoke}
      aria-hidden="true"
    >
      <span class="entity-avatar-core">
        <Switch fallback={<span class="entity-avatar-initial">{entityInitial(props.name)}</span>}>
          <Match when={presetId()}>
            {(id) => (
              <PresetAvatar
                id={id()}
                size={avatarSizes[size()]}
                state={state()}
                hero={Boolean(props.alive)}
                still={reduced()}
                seed={props.seed}
                hovered={hovered() && canHoverWake()}
                pokeToken={pokeToken()}
              />
            )}
          </Match>
          <Match when={emoji()}>{(label) => <span class="entity-avatar-emoji">{label()}</span>}</Match>
          <Match when={config().kind === 'image' && image() && image() !== failed()}>
            <img
              class="entity-avatar-photo"
              src={image()}
              alt=""
              draggable={false}
              onError={() => setFailed(image())}
            />
          </Match>
        </Switch>
      </span>
      <AvatarBadge state={state()} includeActivity={!presetId() || (props.entity === 'bot' && reduced())} />
    </span>
  );
}
