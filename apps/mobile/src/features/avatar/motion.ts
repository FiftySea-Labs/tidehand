import {
  AVATAR_POKE_DURATION_SECONDS,
  type AvatarLiveState,
  isAnimatedAvatarState as isAvatarBusy,
} from '@tidehand/avatar-kit';

export const AVATAR_START_DELAY_MS = 250;
export const AVATAR_SETTLED_AGE = 60;

export { isAvatarBusy };

export function isAvatarOneShotState(state: AvatarLiveState): boolean {
  return state === 'waiting' || state === 'done' || state === 'error';
}

/**
 * Computes the starting transition age for a pose update without swallowing one-shot
 * entrance animations when a row is briefly marked non-visible on the transition frame.
 */
export function resolveAvatarTransitionAge(
  lastVisibleState: AvatarLiveState,
  nextState: AvatarLiveState,
  visible: boolean,
): { age: number; nextLastVisibleState: AvatarLiveState } {
  if (nextState === 'idle' || nextState === 'offline') {
    return { age: AVATAR_SETTLED_AGE, nextLastVisibleState: nextState };
  }
  if (!visible) {
    // Keep the previous visible state armed so a pending one-shot transition plays once visible.
    return {
      age: AVATAR_SETTLED_AGE,
      nextLastVisibleState: isAvatarOneShotState(nextState) ? lastVisibleState : nextState,
    };
  }
  const entered = lastVisibleState !== nextState;
  return {
    age: entered ? 0 : AVATAR_SETTLED_AGE,
    nextLastVisibleState: nextState,
  };
}

/** Use the same deadlines for the last one-shot pose and the next scheduled frame. */
export function avatarFrameDelay(
  state: AvatarLiveState,
  age: number,
  hero: boolean,
  pokeAge?: number,
): number | undefined {
  if (state === 'offline') return;
  const poking = state === 'idle' && pokeAge !== undefined && pokeAge >= 0 && pokeAge < AVATAR_POKE_DURATION_SECONDS;
  if (poking) return 40;
  if (state === 'idle' && !hero) return;
  if (isAvatarBusy(state) || age < 1.2) return hero ? 40 : 66;
  if (hero && state === 'idle') return 66;
}
