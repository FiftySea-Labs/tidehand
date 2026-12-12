import { type AvatarLiveState, isAnimatedAvatarState as isAvatarBusy } from '@tidehand/avatar-kit';

export const AVATAR_START_DELAY_MS = 250;
export const AVATAR_SETTLED_AGE = 60;

export { isAvatarBusy };

/** Use the same deadlines for the last one-shot pose and the next scheduled frame. */
export function avatarFrameDelay(state: AvatarLiveState, age: number, hero: boolean): number | undefined {
  if (state === 'offline' || (state === 'idle' && !hero)) return;
  if (isAvatarBusy(state) || age < 1.2) return hero ? 40 : 66;
  if (hero && state === 'idle') return 66;
}
