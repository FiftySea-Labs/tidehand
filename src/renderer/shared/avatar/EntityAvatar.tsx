import {
  type AvatarEntityKind,
  type AvatarLiveState,
  type EntityAvatarConfig,
  entityInitial,
  isAnimatedAvatarState as active,
  resolveBotAvatar,
  resolveFlowAvatar,
} from '@tidehand/avatar-kit';
import { createEffect, createMemo, createSignal, Match, Show, Switch, untrack } from 'solid-js';
import { useAppearance } from '../../theme/context';
import { useAvatarImageSrc } from './avatar-image-cache';
import { PresetAvatar } from './PresetAvatar';
import './avatar.css';

const avatarSizes = { mini: 14, xs: 24, sm: 28, small: 28, md: 38, medium: 38, lg: 48, xl: 68, large: 68 };
export type EntityAvatarSize = keyof typeof avatarSizes;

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

  return (
    <span
      class={['entity-avatar', `entity-avatar-${props.entity}`, `entity-avatar-${size()}`, props.class]}
      data-state={state()}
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
