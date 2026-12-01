/**
 * Lightweight local font catalog for interface and code font customization.
 *
 * Combines curated high-legibility presets with locally installed font families
 * discovered from standard macOS font directories (cached in memory, non-blocking).
 */

import { readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isSafeFontFamily } from '../../shared/appearance';

export interface InstalledFontCatalog {
  interfaceFonts: string[];
  codeFonts: string[];
}

const CURATED_INTERFACE_FONTS = [
  'SF Pro Text',
  'Inter',
  'PingFang SC',
  'Segoe UI',
  'Microsoft YaHei',
  'Ubuntu',
  'Noto Sans CJK SC',
  'Helvetica Neue',
  'IBM Plex Sans',
  'Source Han Sans SC',
] as const;

const CURATED_CODE_FONTS = [
  'SF Mono',
  'JetBrains Mono',
  'Fira Code',
  'Menlo',
  'Monaco',
  'Cascadia Code',
  'Consolas',
  'DejaVu Sans Mono',
  'IBM Plex Mono',
] as const;

const MONO_HINT_RE = /\b(mono|code|menlo|monaco|courier|consolas|hack|iosevka|inconsolata)\b/i;
const FONT_EXT_RE = /\.(ttf|otf|ttc)$/i;

let cachedCatalog: InstalledFontCatalog | undefined;

function normalizeFamilyFromFilename(fileName: string): string | null {
  const base = fileName.replace(FONT_EXT_RE, '');
  if (!base || base.startsWith('.') || base.startsWith('_')) return null;
  // Strip common weight/style suffixes (e.g., "JetBrainsMono-Regular", "Inter_Bold").
  const stripped = base
    .replace(/[-_](Regular|Medium|SemiBold|Semibold|Bold|Light|Thin|Black|Heavy|Italic|Oblique|Variable|VF|Book|ExtraLight|ExtraBold|Condensed|Expanded|Display|Text|UI|NerdFont.*)+$/gi, '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (stripped.length < 2 || stripped.length > 64) return null;
  if (!isSafeFontFamily(stripped)) return null;
  return stripped;
}

export function fontDirectoriesForPlatform(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string[] {
  if (platform === 'darwin') {
    return ['/Library/Fonts', join(home, 'Library', 'Fonts'), '/System/Library/Fonts/Supplemental'];
  }
  if (platform === 'win32') {
    const winDir = env.WINDIR ?? 'C:\\Windows';
    const localAppData = env.LOCALAPPDATA ?? join(home, 'AppData', 'Local');
    return [join(winDir, 'Fonts'), join(localAppData, 'Microsoft', 'Windows', 'Fonts')];
  }
  return [
    '/usr/share/fonts',
    '/usr/local/share/fonts',
    join(home, '.local', 'share', 'fonts'),
    join(home, '.fonts'),
  ];
}

function scanFontDirectories(): string[] {
  const dirs = fontDirectoriesForPlatform();
  const discovered = new Set<string>();
  const scanDir = (dir: string, depth: number) => {
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory() && depth < 1) {
          scanDir(join(dir, entry.name), depth + 1);
          continue;
        }
        if (!FONT_EXT_RE.test(entry.name)) continue;
        const family = normalizeFamilyFromFilename(entry.name);
        if (family) discovered.add(family);
      }
    } catch {
      // Directory may not exist or be unreadable; skip silently.
    }
  };
  for (const dir of dirs) {
    scanDir(dir, 0);
  }
  return [...discovered].sort((a, b) => a.localeCompare(b));
}

export function listInstalledFonts(): InstalledFontCatalog {
  if (cachedCatalog) return cachedCatalog;
  const discovered = scanFontDirectories();
  const interfaceSet = new Set<string>(CURATED_INTERFACE_FONTS);
  const codeSet = new Set<string>(CURATED_CODE_FONTS);

  for (const family of discovered) {
    if (MONO_HINT_RE.test(family)) {
      codeSet.add(family);
    } else if (interfaceSet.size < 48) {
      interfaceSet.add(family);
    }
  }

  cachedCatalog = {
    interfaceFonts: [...interfaceSet],
    codeFonts: [...codeSet],
  };
  return cachedCatalog;
}
