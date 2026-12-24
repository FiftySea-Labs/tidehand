/**
 * Lazy font loader and metrics table for the 12 core KaTeX `.ttf` fonts bundled for
 * Tier 1 zero-WebView React Native math typography. Loaded on demand on the first math
 * render instead of blocking cold app startup in `apps/mobile/app/_layout.tsx`.
 */

export type KatexFontFamily =
  | 'KaTeX_Main-Regular'
  | 'KaTeX_Main-Bold'
  | 'KaTeX_Main-Italic'
  | 'KaTeX_Main-BoldItalic'
  | 'KaTeX_Math-Italic'
  | 'KaTeX_Math-BoldItalic'
  | 'KaTeX_AMS-Regular'
  | 'KaTeX_Size1-Regular'
  | 'KaTeX_Size2-Regular'
  | 'KaTeX_Size3-Regular'
  | 'KaTeX_Size4-Regular'
  | 'KaTeX_Typewriter-Regular';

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

function resolveKatexFontAssets(): Record<KatexFontFamily, number> {
  return {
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
  };
}

export type KatexFontLoader = () => Promise<void>;

async function defaultKatexFontLoader(): Promise<void> {
  const Font = require('expo-font') as typeof import('expo-font');
  await Font.loadAsync(resolveKatexFontAssets());
}

let katexFontsLoaded = false;
let inflightKatexFontLoad: Promise<boolean> | null = null;
let customFontLoader: KatexFontLoader | null = null;
const katexFontListeners = new Set<() => void>();

/**
 * Notifies mounted `MobileKatexMath` instances when bundled KaTeX `.ttf` assets
 * finish loading so rendered math formulas upgrade cleanly to KaTeX typography.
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

/**
 * Idempotently loads the 12 bundled KaTeX `.ttf` fonts on first math render.
 * Deduplicates concurrent callers and resets in-flight state on transient error
 * so subsequent math renders retry automatically.
 */
export function ensureKatexFontsLoaded(): Promise<boolean> {
  if (katexFontsLoaded) return Promise.resolve(true);
  if (inflightKatexFontLoad) return inflightKatexFontLoad;

  const loader = customFontLoader ?? defaultKatexFontLoader;
  const promise = Promise.resolve()
    .then(() => loader())
    .then(() => {
      markKatexFontsLoaded(true);
      return true;
    })
    .catch(() => {
      // Transient native font load failure; allow subsequent renders to retry.
      return false;
    })
    .finally(() => {
      if (inflightKatexFontLoad === promise) {
        inflightKatexFontLoad = null;
      }
    });

  inflightKatexFontLoad = promise;
  return promise;
}

/** Test-only hook to override the font loader and reset module state cleanly. */
export function resetKatexFontsForTest(loader: KatexFontLoader | null = null): void {
  customFontLoader = loader;
  inflightKatexFontLoad = null;
  katexFontsLoaded = false;
  katexFontListeners.clear();
}
