import { resolve } from 'node:path';

/**
 * Strips legacy `.woff` and `.ttf` `@font-face` fallbacks from KaTeX CSS.
 * Electron (Chromium 134+) has 100% native `.woff2` support, eliminating 40 dead
 * font assets (~817 KiB) while preserving every KaTeX font face via `.woff2`.
 */
export function stripLegacyKatexFontsPlugin() {
  return {
    name: 'tidehand-strip-legacy-katex-fonts',
    enforce: 'pre',
    transform(code, id) {
      if (!/(?:^|[\\/])katex(?:\.min)?\.css(?:$|\?)/.test(id)) return null;
      const transformed = code.replace(/,\s*url\(["']?[^)"']+\.(?:woff|ttf)["']?\)\s*format\(["'][^"']+["']\)/g, '');
      if (transformed === code) return null;
      return { code: transformed, map: null };
    },
  };
}

/**
 * Deduplicates KaTeX across the workspace root and nested dependencies (such as mermaid's
 * bundled `katex@0.18.x`) so Vite/Rolldown emits a single shared KaTeX module.
 */
export function createRendererResolveOptions(rootDir) {
  return {
    dedupe: ['katex'],
    alias: [
      {
        find: /^katex$/,
        replacement: resolve(rootDir, 'node_modules/katex/dist/katex.mjs'),
      },
    ],
  };
}

/**
 * Shared Rolldown code-splitting options keeping KaTeX in one deduplicated shared chunk.
 */
export function createRendererRolldownOptions() {
  return {
    output: {
      codeSplitting: {
        groups: [
          {
            name: 'katex',
            test: /node_modules[\\/].*katex[\\/]/,
          },
        ],
      },
    },
  };
}
