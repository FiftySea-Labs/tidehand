import { avatarFrame, type AvatarLiveState } from '@tidehand/avatar-kit';
import { memo, useEffect, useId, useRef, useState } from 'react';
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

function useAvatarPose({ state: pose, hero, reduceMotion }: ArtProps) {
  const [frame, setFrame] = useState({ state: pose, previous: pose, t: 0, age: AVATAR_SETTLED_AGE });
  const visible = useAvatarVisible(!reduceMotion && (pose === 'idle' ? hero : pose !== 'offline'));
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
      const dt = (performance.now() - start) / 1000;
      const age = dt + offset;
      time.current = elapsed + dt;
      setFrame({ state: pose, previous, t: time.current, age });
      const delay = visible ? avatarFrameDelay(pose, age, hero) : undefined;
      if (delay !== undefined) timer = setTimeout(tick, delay);
    }
    if (frame.state !== pose || visible || frame.age < 1.2) tick();
    return () => clearTimeout(timer);
  }, [pose, visible, hero]);
  return frame;
}

/** Re-render only the small vector tree when a frame changes. Resting list icons have no timer. */
export const AvatarArt = memo(function AvatarArt(props: ArtProps) {
  const frame = useAvatarPose(props);
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '');
  const layers = avatarFrame(props.id, {
    ...frame,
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
