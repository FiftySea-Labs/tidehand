/**
 * Local custom theme file repository (`<workspaceRoot>/themes/*.json`) with bounded reads,
 * atomic writes, safe deletion, and debounced directory hot-watching.
 */

import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  watch,
  writeFileSync,
  type FSWatcher,
} from 'node:fs';
import { join } from 'node:path';
import {
  CUSTOM_THEME_SLUG_PATTERN,
  type CustomThemeDocumentV1,
  MAX_CUSTOM_THEME_BYTES,
  MAX_CUSTOM_THEME_FILES,
  parseAndValidateCustomThemeJson,
} from '../../shared/custom-theme';

export const CUSTOM_THEMES_SUBDIR = 'themes';

export interface CustomThemeDiagnostic {
  file: string;
  error: string;
}

export interface CustomThemeDirectoryScan {
  themes: CustomThemeDocumentV1[];
  diagnostics: CustomThemeDiagnostic[];
}

export function customThemesDir(workspaceRoot: string): string {
  return join(workspaceRoot, CUSTOM_THEMES_SUBDIR);
}

export function ensureCustomThemesDir(workspaceRoot: string): string {
  const dir = customThemesDir(workspaceRoot);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function readCustomThemesSync(workspaceRoot: string): CustomThemeDirectoryScan {
  const dir = customThemesDir(workspaceRoot);
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return { themes: [], diagnostics: [] };
  }

  const jsonFiles = entries
    .filter((name) => name.endsWith('.json'))
    .sort()
    .slice(0, MAX_CUSTOM_THEME_FILES);

  const themes: CustomThemeDocumentV1[] = [];
  const seenIds = new Set<string>();
  const diagnostics: CustomThemeDiagnostic[] = [];

  for (const file of jsonFiles) {
    const filePath = join(dir, file);
    try {
      const info = statSync(filePath);
      if (!info.isFile()) continue;
      if (info.size > MAX_CUSTOM_THEME_BYTES) {
        diagnostics.push({ file, error: 'Theme file exceeds 64 KB limit.' });
        continue;
      }
      const raw = readFileSync(filePath, 'utf8');
      const parsed = parseAndValidateCustomThemeJson(raw);
      if (!parsed.ok) {
        diagnostics.push({ file, error: parsed.message });
        continue;
      }
      const hardErrors = parsed.issues.filter((issue) => issue.severity === 'error');
      if (hardErrors.length > 0) {
        diagnostics.push({
          file,
          error: `WCAG validation failed (${hardErrors.map((i) => `${i.variant}:${i.pair}`).join(', ')}).`,
        });
        continue;
      }
      if (seenIds.has(parsed.document.id)) {
        diagnostics.push({ file, error: `Duplicate theme id '${parsed.document.id}'.` });
        continue;
      }
      seenIds.add(parsed.document.id);
      themes.push(parsed.document);
    } catch {
      diagnostics.push({ file, error: 'Failed to read theme file.' });
    }
  }

  return { themes, diagnostics };
}

export function saveCustomThemeSync(workspaceRoot: string, document: CustomThemeDocumentV1): string {
  if (!CUSTOM_THEME_SLUG_PATTERN.test(document.id)) {
    throw new Error(`Invalid custom theme id '${document.id}'.`);
  }
  const dir = ensureCustomThemesDir(workspaceRoot);
  const target = join(dir, `${document.id}.json`);
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
  const content = `${JSON.stringify(document, null, 2)}\n`;
  try {
    writeFileSync(temp, content, { encoding: 'utf8', mode: 0o600 });
    renameSync(temp, target);
    return target;
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      // Ignore temporary cleanup failure.
    }
    throw error;
  }
}

export function deleteCustomThemeSync(workspaceRoot: string, slug: string): boolean {
  if (!CUSTOM_THEME_SLUG_PATTERN.test(slug)) return false;
  const dir = customThemesDir(workspaceRoot);
  const direct = join(dir, `${slug}.json`);
  try {
    unlinkSync(direct);
    return true;
  } catch {
    // Also check if another filename declared this id.
  }
  try {
    for (const file of readdirSync(dir)) {
      if (!file.endsWith('.json')) continue;
      const full = join(dir, file);
      const parsed = parseAndValidateCustomThemeJson(readFileSync(full, 'utf8'));
      if (parsed.ok && parsed.document.id === slug) {
        unlinkSync(full);
        return true;
      }
    }
  } catch {
    // Ignore scan failure.
  }
  return false;
}

export function watchCustomThemes(workspaceRoot: string, onChange: () => void): () => void {
  let watcher: FSWatcher | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const dir = ensureCustomThemesDir(workspaceRoot);
    watcher = watch(dir, { persistent: false }, () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        onChange();
      }, 120);
    });
    watcher.on('error', () => {
      watcher?.close();
    });
  } catch {
    // Directory watching is optional; manual actions still refresh immediately.
  }
  return () => {
    if (timer) clearTimeout(timer);
    watcher?.close();
  };
}
