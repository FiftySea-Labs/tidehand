import { Easing } from 'react-native-reanimated';
import { useMobileTheme } from './ThemeProvider';

/** Semantic motion durations aligned with Desktop `tokens.css` (AGENTS.md §1). */
export const MOBILE_MOTION = {
  instant: 80,
  fast: 150,
  base: 220,
  enter: 260,
  exit: 140,
  streamReveal: 150,
  streamBlock: 180,
} as const;

export const MOBILE_EASE_OUT = Easing.bezier(0.22, 1, 0.36, 1);
export const MOBILE_EASE_IN = Easing.bezier(0.4, 0, 1, 1);

export const MOBILE_SPRING_SNAPPY = {
  damping: 24,
  stiffness: 320,
  mass: 0.75,
} as const;

export const MOBILE_SPRING_SHEET = {
  damping: 26,
  stiffness: 280,
  mass: 0.85,
} as const;

export function useMotionConfig() {
  const { theme } = useMobileTheme();
  return {
    reduceMotion: theme.reduceMotion,
    duration: (ms: number) => (theme.reduceMotion ? 0 : ms),
  };
}
