import type { MobileTheme } from './tokens';

// Illustration inks are independent of user-selectable action and status colors.
const inks = {
  navy: '#142c40',
  deep: '#102437',
  mid: '#264960',
  ivory: '#fff9e9',
  shell: '#e0dfcf',
  orange: '#ef5736',
  rust: '#b83725',
  peach: '#fb7956',
  gold: '#ffc78f',
  hatch: '#8f9b96',
};
const water = {
  light: { air: '#e6e7de', sky: '#c6d6d5', foam: '#e5f0e9', sea: '#47758a', far: '#8eacb7', sun: '#f26142' },
  dark: { air: '#304251', sky: '#3e5364', foam: '#b3cecd', sea: '#345a71', far: '#274153', sun: '#f27250' },
};
export function voyagePalette(theme: MobileTheme) {
  return { ...inks, ...water[theme.scheme], paper: theme.colors.background, text: theme.colors.text };
}
export type VoyagePalette = ReturnType<typeof voyagePalette>;
