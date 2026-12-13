import { fnv1aHash } from './schema';

/** Macro cycle (seconds) for natural non-uniform idle blinking with occasional double-blinks. */
export const AVATAR_IDLE_CYCLE_SECONDS = 19.6;

/** Shared ambient breathing cycle (milliseconds) for pinned BOT/Flow dock tiles across Desktop and Mobile. */
export const AVATAR_AMBIENT_BREATH_MS = 4800;

/** Duration (seconds) of the one-shot click/tap poke greeting bounce on focused BOT/Flow avatars. */
export const AVATAR_POKE_DURATION_SECONDS = 0.56;

/** Maximum number of idle pinned BOT/Flow tiles that run zero-repaint GPU ambient breathing concurrently. */
export const AVATAR_PINNED_AMBIENT_LIMIT = 6;

const IDLE_BLINK_BEATS = [2.3, 6.9, 7.18, 12.6, 17.2] as const;
const IDLE_BLINK_HALF_WINDOW = 0.095;

/**
 * Deterministic per-entity phase offset (seconds) in [0, AVATAR_IDLE_CYCLE_SECONDS)
 * so concurrent focused or pinned avatars never blink or breathe in mechanical unison.
 */
export function avatarPhaseOffset(seed: string): number {
  if (!seed) return 0;
  const normalized = fnv1aHash(seed) / 0x100000000;
  return Math.round(normalized * AVATAR_IDLE_CYCLE_SECONDS * 1000) / 1000;
}

/**
 * Deterministic stagger offset (milliseconds) in [0, AVATAR_AMBIENT_BREATH_MS)
 * for GPU-composited ambient breathing in pinned docks.
 */
export function avatarAmbientDelayMs(seed: string): number {
  if (!seed) return 0;
  return Math.floor((fnv1aHash(`ambient:${seed}`) / 0x100000000) * AVATAR_AMBIENT_BREATH_MS);
}

/**
 * Samples a natural non-uniform blink envelope in [0, 1] for idle avatars.
 * Includes varied intervals (3.5s–5.7s) plus one playful double-blink per macro cycle.
 */
export function sampleIdleBlink(t: number): number {
  const cycle = ((t % AVATAR_IDLE_CYCLE_SECONDS) + AVATAR_IDLE_CYCLE_SECONDS) % AVATAR_IDLE_CYCLE_SECONDS;
  let peak = 0;
  for (const beat of IDLE_BLINK_BEATS) {
    const dist = Math.abs(cycle - beat);
    if (dist < IDLE_BLINK_HALF_WINDOW) {
      const value = Math.cos((dist / IDLE_BLINK_HALF_WINDOW) * (Math.PI / 2));
      if (value > peak) peak = value;
    }
  }
  return peak;
}
