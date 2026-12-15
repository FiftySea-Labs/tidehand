/**
 * Static font asset map for the 12 core KaTeX `.ttf` fonts bundled for Tier 1
 * zero-WebView React Native math typography. Loaded once at app startup alongside
 * Geist fonts via `useFonts` in `apps/mobile/app/_layout.tsx`.
 */

export const KATEX_FONT_ASSETS = {
  'KaTeX_Main-Regular': require('../../../assets/fonts/katex/KaTeX_Main-Regular.ttf'),
  'KaTeX_Main-Bold': require('../../../assets/fonts/katex/KaTeX_Main-Bold.ttf'),
  'KaTeX_Main-Italic': require('../../../assets/fonts/katex/KaTeX_Main-Italic.ttf'),
  'KaTeX_Main-BoldItalic': require('../../../assets/fonts/katex/KaTeX_Main-BoldItalic.ttf'),
  'KaTeX_Math-Italic': require('../../../assets/fonts/katex/KaTeX_Math-Italic.ttf'),
  'KaTeX_Math-BoldItalic': require('../../../assets/fonts/katex/KaTeX_Math-BoldItalic.ttf'),
  'KaTeX_AMS-Regular': require('../../../assets/fonts/katex/KaTeX_AMS-Regular.ttf'),
  'KaTeX_Size1-Regular': require('../../../assets/fonts/katex/KaTeX_Size1-Regular.ttf'),
  'KaTeX_Size2-Regular': require('../../../assets/fonts/katex/KaTeX_Size2-Regular.ttf'),
  'KaTeX_Size3-Regular': require('../../../assets/fonts/katex/KaTeX_Size3-Regular.ttf'),
  'KaTeX_Size4-Regular': require('../../../assets/fonts/katex/KaTeX_Size4-Regular.ttf'),
  'KaTeX_Typewriter-Regular': require('../../../assets/fonts/katex/KaTeX_Typewriter-Regular.ttf'),
} as const;

export type KatexFontFamily = keyof typeof KATEX_FONT_ASSETS;

/**
 * Per-font vertical metrics `[ascender, descender, lineGap]` normalized to `1em`
 * so baseline alignment across upright, italic, AMS, and delimiter size fonts stays crisp.
 */
export const KATEX_FONT_METRICS: Record<KatexFontFamily, readonly [number, number, number]> = {
  'KaTeX_Main-Regular': [0.903, 0.272, 0.09],
  'KaTeX_Main-Bold': [0.951, 0.268, 0.09],
  'KaTeX_Main-Italic': [0.75, 0.25, 0.09],
  'KaTeX_Main-BoldItalic': [0.75, 0.25, 0.09],
  'KaTeX_Math-Italic': [0.717, 0.218, 0.09],
  'KaTeX_Math-BoldItalic': [0.725, 0.216, 0.09],
  'KaTeX_AMS-Regular': [1.003, 0.463, 0.09],
  'KaTeX_Size1-Regular': [0.85, 0.35, 0.09],
  'KaTeX_Size2-Regular': [1.36, 0.862, 0.09],
  'KaTeX_Size3-Regular': [1.87, 1.37, 0.09],
  'KaTeX_Size4-Regular': [2.38, 1.88, 0.09],
  'KaTeX_Typewriter-Regular': [0.694, 0.229, 0.09],
};

let katexFontsLoaded = false;
const katexFontListeners = new Set<() => void>();

/**
 * Notifies mounted `MobileKatexMath` instances when `useFonts(APP_FONTS)` finishes
 * loading bundled KaTeX `.ttf` assets so memoized offline initial-screen math
 * re-renders with true KaTeX typography on Android.
 */
export function markKatexFontsLoaded(loaded: boolean): void {
  const next = Boolean(loaded);
  if (katexFontsLoaded === next) return;
  katexFontsLoaded = next;
  for (const listener of katexFontListeners) {
    try {
      listener();
    } catch {
      // Ignore subscriber errors.
    }
  }
}

export function getKatexFontsLoaded(): boolean {
  return katexFontsLoaded;
}

export function subscribeKatexFontsLoaded(listener: () => void): () => void {
  katexFontListeners.add(listener);
  return () => {
    katexFontListeners.delete(listener);
  };
}
