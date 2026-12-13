import {
  AVATAR_POKE_DURATION_SECONDS,
  avatarFrame,
  avatarPhaseOffset,
  type AvatarLiveState,
} from '@tidehand/avatar-kit';
import { memo, useEffect, useId, useMemo, useRef, useState } from 'react';
import Svg, { ClipPath, Defs, G, Path } from 'react-native-svg';
import {
  avatarFrameDelay,
  AVATAR_SETTLED_AGE,
  AVATAR_START_DELAY_MS,
  isAvatarBusy,
  resolveAvatarTransitionAge,
} from '../../features/avatar/motion';
import { useAvatarVisible } from './AvatarVisibility';

type ArtProps = {
  id: string;
  size: number;
  dark: boolean;
  hero: boolean;
  reduceMotion: boolean;
  state: AvatarLiveState;
  seed?: string;
  pokeToken?: number;
};

export function useAvatarState(state: AvatarLiveState) {
  const [display, setDisplay] = useState<AvatarLiveState>(isAvatarBusy(state) ? 'idle' : state);
  useEffect(() => {
    if (display === state) return;
    if (!isAvatarBusy(state)) {
      setDisplay(state);
      return;
    }
    const handle = setTimeout(() => setDisplay(state), AVATAR_START_DELAY_MS);
    return () => clearTimeout(handle);
  }, [state, display]);
  // Higher priority decisions, failures and disconnections must interrupt the current pose immediately.
  return isAvatarBusy(state) ? (isAvatarBusy(display) ? display : 'idle') : state;
}

function useAvatarPose({ state: pose, hero, reduceMotion, pokeToken = 0 }: ArtProps) {
  const [frame, setFrame] = useState<{
    state: AvatarLiveState;
    previous: AvatarLiveState;
    t: number;
    age: number;
    pokeAge?: number;
  }>({ state: pose, previous: pose, t: 0, age: AVATAR_SETTLED_AGE });
  const [seenPokeToken, setSeenPokeToken] = useState(pokeToken);
  const [pokeStartedAt, setPokeStartedAt] = useState<number | undefined>(undefined);
  if (pokeToken !== seenPokeToken) {
    setSeenPokeToken(pokeToken);
    if (!reduceMotion && pose === 'idle' && pokeToken > seenPokeToken) {
      setPokeStartedAt(performance.now());
    }
  }
  if (pokeStartedAt !== undefined && (reduceMotion || pose !== 'idle')) {
    setPokeStartedAt(undefined);
  }
  const pokeActive = !reduceMotion && pose === 'idle' && pokeStartedAt !== undefined;
  const visible = useAvatarVisible(!reduceMotion && (pose === 'idle' ? hero || pokeActive : pose !== 'offline'));
  const time = useRef(0);
  const lastVisibleState = useRef<AvatarLiveState>(pose);
  useEffect(() => {
    const start = performance.now();
    const previous = lastVisibleState.current;
    const { age: offset, nextLastVisibleState } = resolveAvatarTransitionAge(previous, pose, visible);
    lastVisibleState.current = nextLastVisibleState;
    const elapsed = time.current;
    let timer: ReturnType<typeof setTimeout> | undefined;
    function tick() {
      const now = performance.now();
      const dt = (now - start) / 1000;
      const age = dt + offset;
      let pokeAge: number | undefined;
      if (pokeStartedAt !== undefined && !reduceMotion && pose === 'idle') {
        const nextPokeAge = Math.max(0, (now - pokeStartedAt) / 1000);
        if (nextPokeAge < AVATAR_POKE_DURATION_SECONDS) {
          pokeAge = nextPokeAge;
        } else {
          setPokeStartedAt(undefined);
        }
      }
      time.current = elapsed + dt;
      setFrame({ state: pose, previous, t: time.current, age, pokeAge });
      const delay = visible ? avatarFrameDelay(pose, age, hero, pokeAge) : undefined;
      if (delay !== undefined) timer = setTimeout(tick, delay);
    }
    if (frame.state !== pose || visible || frame.age < 1.2 || pokeActive) tick();
    return () => clearTimeout(timer);
  }, [pose, visible, hero, pokeStartedAt, pokeActive, reduceMotion]);
  return frame;
}

/** Re-render only the small vector tree when a frame changes. Resting list icons have no timer. */
export const AvatarArt = memo(function AvatarArt(props: ArtProps) {
  const frame = useAvatarPose(props);
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '');
  const phase = useMemo(() => avatarPhaseOffset(props.seed ?? props.id), [props.seed, props.id]);
  const layers = avatarFrame(props.id, {
    ...frame,
    phase,
    dark: props.dark,
    size: props.size,
    hero: props.hero,
    still: props.reduceMotion,
  });
  return (
    <Svg width={props.size} height={props.size} viewBox="0 0 100 100" pointerEvents="none">
      {layers.map((layer, i) => {
        const path = (
          <Path
            key={i}
            d={layer.d}
            transform={layer.transform}
            fill={layer.fill}
            stroke={layer.stroke}
            strokeWidth={layer.strokeWidth}
            opacity={layer.opacity}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        );
        if (!layer.clip) return path;
        const clipId = 'avatar' + uid + '_' + i;
        return (
          <G key={i}>
            <Defs>
              <ClipPath id={clipId}>
                <Path d={layer.clip.d} transform={layer.clip.transform} />
              </ClipPath>
            </Defs>
            <G clipPath={`url(#${clipId})`}>{path}</G>
          </G>
        );
      })}
    </Svg>
  );
});
