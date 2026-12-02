/**
 * Unified dual-mode semantic avatar tone definitions shared across
 * TideHand Desktop, Host, and Mobile.
 */

export const AVATAR_TONE_IDS = ['coral', 'cobalt', 'sage', 'amber', 'violet', 'teal', 'rose', 'ink'] as const;
export type AvatarToneId = (typeof AVATAR_TONE_IDS)[number];

export interface AvatarTonePalette {
  bg: string;
  fg: string;
  eye: string;
  swatch: string;
}

const AVATAR_TONE_SET = new Set<string>(AVATAR_TONE_IDS);

/**
 * Maps legacy tone identifiers from earlier desktop (`slate`) and mobile
 * (`forest`, `graphite`) builds onto the unified 8-tone vocabulary.
 */
const LEGACY_TONE_ALIASES: Readonly<Record<string, AvatarToneId>> = {
  slate: 'cobalt',
  forest: 'sage',
  graphite: 'ink',
};

export function isAvatarToneId(value: unknown): value is AvatarToneId {
  return typeof value === 'string' && AVATAR_TONE_SET.has(value);
}

/**
 * Normalizes a raw tone string (including legacy aliases) into a canonical `AvatarToneId`.
 * Returns `undefined` when the input is not a recognized tone identifier.
 */
export function normalizeAvatarTone(value: unknown): AvatarToneId | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return undefined;
  if (isAvatarToneId(trimmed)) return trimmed;
  return LEGACY_TONE_ALIASES[trimmed];
}

/**
 * Authoritative dual-mode color tokens for the 8 unified avatar tones.
 * Consumed by `src/shared/appearance.ts` (CSS variables) and `apps/mobile/src/theme/tokens.ts`.
 */
export const AVATAR_TONE_PALETTES: Readonly<
  Record<'light' | 'dark', Readonly<Record<AvatarToneId, AvatarTonePalette>>>
> = {
  light: {
    coral: { bg: '#fae6e2', fg: '#c94630', eye: '#ffffff', swatch: '#d8553e' },
    cobalt: { bg: '#e5eefb', fg: '#2558b8', eye: '#ffffff', swatch: '#2d68d4' },
    sage: { bg: '#e4f2ea', fg: '#1f7349', eye: '#ffffff', swatch: '#238654' },
    amber: { bg: '#f9efdc', fg: '#b4690e', eye: '#ffffff', swatch: '#c47616' },
    violet: { bg: '#eeeafc', fg: '#6649c9', eye: '#ffffff', swatch: '#7052d4' },
    teal: { bg: '#e2f2f3', fg: '#117582', eye: '#ffffff', swatch: '#158796' },
    rose: { bg: '#fae7ef', fg: '#ba3668', eye: '#ffffff', swatch: '#c84275' },
    ink: { bg: '#eceae6', fg: '#2c2a28', eye: '#faf9f7', swatch: '#3a3836' },
  },
  dark: {
    coral: { bg: '#36201c', fg: '#e86a53', eye: '#1c1b1a', swatch: '#e8664e' },
    cobalt: { bg: '#1b283d', fg: '#6ba8ff', eye: '#151413', swatch: '#5b9bff' },
    sage: { bg: '#192f24', fg: '#54c98b', eye: '#151413', swatch: '#38a86c' },
    amber: { bg: '#342714', fg: '#ebb154', eye: '#151413', swatch: '#e09f3e' },
    violet: { bg: '#27213d', fg: '#a78bfa', eye: '#151413', swatch: '#9b7ef7' },
    teal: { bg: '#162e33', fg: '#4dc4d2', eye: '#151413', swatch: '#3db8c7' },
    rose: { bg: '#361d29', fg: '#eb739f', eye: '#151413', swatch: '#e26391' },
    ink: { bg: '#2a2826', fg: '#d9d5cf', eye: '#1c1b1a', swatch: '#d4d4dc' },
  },
};
