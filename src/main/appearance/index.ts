/**
 * Authoritative desktop appearance service, local custom theme repository integration,
 * font catalog, and lightweight pre-window snapshot store.
 *
 * Persistence split:
 * - `<workspaceRoot>/appearance.json`: authoritative versioned preference record.
 * - `<workspaceRoot>/themes/*.json`: user-installed 14-anchor CustomThemeDocumentV1 files.
 * - `<userDataDir>/appearance-snapshot.json`: tiny (<4 KB) mirror read synchronously
 *   before BrowserWindow creation so cold launches never flash the wrong color scheme.
 */

import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  type AppearanceBootstrapSnapshot,
  type AppearancePreference,
  type AppearanceSnapshot,
  type AppearanceUpdatePatch,
  DEFAULT_APPEARANCE_PREFERENCE,
  exportThemeAsDocument,
  isAccentPresetId,
  isAppIconId,
  isAppearanceMode,
  isBuiltinThemePresetId,
  isChatStylePreset,
  isChatWidthPreset,
  isContrastMode,
  isDensityPreset,
  isFontSizePreset,
  isMotionMode,
  isSafeFontFamily,
  isThemeId,
  listAllThemeSummaries,
  normalizeAppearancePreference,
  resolveAppearanceTokens,
  resolveSidebarBackgroundHex,
  type SystemAppearanceState,
  type ThemeId,
} from '../../shared/appearance';
import {
  autoFixCustomThemeDocument,
  type CustomThemeDocumentV1,
  customThemeIdFromSlug,
  parseAndValidateCustomThemeJson,
  slugFromCustomThemeId,
  type ThemeValidationIssue,
} from '../../shared/custom-theme';
import { convertVsCodeThemeJson, isVsCodeThemeObject, stripJsoncComments } from '../../shared/vscode-theme';
import { HostError, type Data, type Handlers } from '../../shared/host';
import {
  deleteCustomThemeSync,
  ensureCustomThemesDir,
  readCustomThemesSync,
  saveCustomThemeSync,
  watchCustomThemes,
} from './custom-themes';
import { listInstalledFonts } from './fonts';

const SNAPSHOT_FILE = 'appearance-snapshot.json';
const PREFERENCE_FILE = 'appearance.json';
const MAX_APPEARANCE_FILE_BYTES = 32 * 1024;

interface PreWindowSnapshotFile {
  schemaVersion: 1;
  preference: AppearancePreference;
  lightSidebarBg: string;
  darkSidebarBg: string;
  activeCustomTheme?: CustomThemeDocumentV1;
}

export interface ImportThemeResult {
  status: 'canceled' | 'imported' | 'needs_fix' | 'invalid';
  themeId?: ThemeId;
  name?: string;
  issues?: ThemeValidationIssue[];
  strippedProtectedKeys?: string[];
  rawJson?: string;
  error?: string;
  snapshot?: AppearanceSnapshot;
}

function writeJsonAtomicSync(filePath: string, payload: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const content = `${JSON.stringify(payload, null, 2)}\n`;
  try {
    writeFileSync(tempPath, content, { encoding: 'utf8', mode: 0o600 });
    renameSync(tempPath, filePath);
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch {
      // Ignore temporary cleanup failure.
    }
    throw error;
  }
}

function readJsonBoundedSync(filePath: string): unknown {
  const raw = readFileSync(filePath, 'utf8');
  if (Buffer.byteLength(raw, 'utf8') > MAX_APPEARANCE_FILE_BYTES) {
    throw new Error('Appearance file exceeds size limit.');
  }
  return JSON.parse(raw);
}

/**
 * Reads the lightweight pre-window snapshot synchronously before BrowserWindow creation.
 * Never throws: falls back to safe defaults when missing or corrupted.
 */
export function readAppearanceSnapshotSync(userDataDir: string): AppearancePreference {
  try {
    const parsed = readJsonBoundedSync(join(userDataDir, SNAPSHOT_FILE));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && 'preference' in parsed) {
      return normalizeAppearancePreference((parsed as PreWindowSnapshotFile).preference);
    }
    return normalizeAppearancePreference(parsed);
  } catch {
    return { ...DEFAULT_APPEARANCE_PREFERENCE };
  }
}

export function writeAppearanceSnapshotSync(
  userDataDir: string,
  preference: AppearancePreference,
  customThemes: readonly CustomThemeDocumentV1[] = [],
): void {
  const activeSlug = slugFromCustomThemeId(preference.themeId);
  const activeCustomTheme = activeSlug ? customThemes.find((item) => item.id === activeSlug) : undefined;
  const snapshot: PreWindowSnapshotFile = {
    schemaVersion: 1,
    preference,
    lightSidebarBg: resolveSidebarBackgroundHex(preference, false, customThemes),
    darkSidebarBg: resolveSidebarBackgroundHex(preference, true, customThemes),
    ...(activeCustomTheme ? { activeCustomTheme } : {}),
  };
  writeJsonAtomicSync(join(userDataDir, SNAPSHOT_FILE), snapshot);
}

function readAuthoritativePreferenceSync(workspaceRoot: string, userDataDir: string): AppearancePreference {
  const authoritativePath = join(workspaceRoot, PREFERENCE_FILE);
  try {
    const parsed = readJsonBoundedSync(authoritativePath);
    return normalizeAppearancePreference(parsed);
  } catch {
    return readAppearanceSnapshotSync(userDataDir);
  }
}

function validatePatch(raw: unknown, customThemes: readonly CustomThemeDocumentV1[]): AppearanceUpdatePatch {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HostError('INVALID_INPUT');
  }
  const input = raw as Record<string, unknown>;
  const patch: AppearanceUpdatePatch = {};
  const allowed = new Set([
    'mode',
    'themeId',
    'accent',
    'appIcon',
    'fontSize',
    'density',
    'contrast',
    'motion',
    'interfaceFont',
    'codeFont',
    'chatWidth',
    'chatStyle',
    'sidebarVibrancy',
  ]);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) throw new HostError('INVALID_FIELD', { field: key });
  }
  if (input.mode !== undefined) {
    if (!isAppearanceMode(input.mode)) throw new HostError('INVALID_FIELD', { field: 'mode' });
    patch.mode = input.mode;
  }
  if (input.themeId !== undefined) {
    if (!isThemeId(input.themeId)) throw new HostError('INVALID_FIELD', { field: 'themeId' });
    if (!isBuiltinThemePresetId(input.themeId)) {
      const slug = slugFromCustomThemeId(input.themeId);
      if (!slug || !customThemes.some((item) => item.id === slug)) {
        throw new HostError('THEME_NOT_FOUND', { themeId: input.themeId });
      }
    }
    patch.themeId = input.themeId;
  }
  if (input.accent !== undefined) {
    if (!isAccentPresetId(input.accent)) throw new HostError('INVALID_FIELD', { field: 'accent' });
    patch.accent = input.accent;
  }
  if (input.appIcon !== undefined) {
    if (!isAppIconId(input.appIcon)) throw new HostError('INVALID_FIELD', { field: 'appIcon' });
    patch.appIcon = input.appIcon;
  }
  if (input.fontSize !== undefined) {
    if (!isFontSizePreset(input.fontSize)) throw new HostError('INVALID_FIELD', { field: 'fontSize' });
    patch.fontSize = input.fontSize;
  }
  if (input.density !== undefined) {
    if (!isDensityPreset(input.density)) throw new HostError('INVALID_FIELD', { field: 'density' });
    patch.density = input.density;
  }
  if (input.contrast !== undefined) {
    if (!isContrastMode(input.contrast)) throw new HostError('INVALID_FIELD', { field: 'contrast' });
    patch.contrast = input.contrast;
  }
  if (input.motion !== undefined) {
    if (!isMotionMode(input.motion)) throw new HostError('INVALID_FIELD', { field: 'motion' });
    patch.motion = input.motion;
  }
  if (input.interfaceFont !== undefined) {
    if (input.interfaceFont !== null && !isSafeFontFamily(input.interfaceFont)) {
      throw new HostError('INVALID_FIELD', { field: 'interfaceFont' });
    }
    patch.interfaceFont = input.interfaceFont;
  }
  if (input.codeFont !== undefined) {
    if (input.codeFont !== null && !isSafeFontFamily(input.codeFont)) {
      throw new HostError('INVALID_FIELD', { field: 'codeFont' });
    }
    patch.codeFont = input.codeFont;
  }
  if (input.chatWidth !== undefined) {
    if (!isChatWidthPreset(input.chatWidth)) throw new HostError('INVALID_FIELD', { field: 'chatWidth' });
    patch.chatWidth = input.chatWidth;
  }
  if (input.chatStyle !== undefined) {
    if (!isChatStylePreset(input.chatStyle)) throw new HostError('INVALID_FIELD', { field: 'chatStyle' });
    patch.chatStyle = input.chatStyle;
  }
  if (input.sidebarVibrancy !== undefined) {
    if (typeof input.sidebarVibrancy !== 'boolean') throw new HostError('INVALID_FIELD', { field: 'sidebarVibrancy' });
    patch.sidebarVibrancy = input.sidebarVibrancy;
  }
  return patch;
}

export interface AppearanceServiceOptions {
  supportsVibrancy?: boolean;
  watchFiles?: boolean;
  onApplied?: (snapshot: AppearanceSnapshot) => void;
  pickImportFile?: () => Promise<string | undefined>;
  pickExportFile?: (defaultFileName: string) => Promise<string | undefined>;
  openThemesDir?: (dirPath: string) => Promise<void> | void;
}

export function createAppearanceService(
  workspaceRoot: string,
  userDataDir: string,
  options: AppearanceServiceOptions = {},
) {
  const supportsVibrancy = options.supportsVibrancy ?? process.platform === 'darwin';
  let customThemes: CustomThemeDocumentV1[] = readCustomThemesSync(workspaceRoot).themes;
  let current = readAuthoritativePreferenceSync(workspaceRoot, userDataDir);

  // If the previously selected custom theme was deleted externally, fall back cleanly to Stone.
  const ensureSelectedThemeExists = () => {
    const slug = slugFromCustomThemeId(current.themeId);
    if (slug && !customThemes.some((item) => item.id === slug)) {
      current = { ...current, themeId: 'stone' };
    }
  };
  ensureSelectedThemeExists();

  const snapshot = (): AppearanceSnapshot => ({
    preference: {
      ...current,
      sidebarVibrancy: supportsVibrancy && current.sidebarVibrancy,
    },
    themes: listAllThemeSummaries(customThemes),
    customThemes: customThemes.map((doc) => ({
      ...doc,
      variants: {
        ...(doc.variants.light ? { light: { ...doc.variants.light } } : {}),
        ...(doc.variants.dark ? { dark: { ...doc.variants.dark } } : {}),
      },
    })),
    supportsVibrancy,
  });

  function persist(next: AppearancePreference): AppearanceSnapshot {
    const normalizedNext: AppearancePreference = {
      ...next,
      sidebarVibrancy: supportsVibrancy && next.sidebarVibrancy,
    };
    const authoritativePath = join(workspaceRoot, PREFERENCE_FILE);
    writeJsonAtomicSync(authoritativePath, normalizedNext);
    try {
      writeAppearanceSnapshotSync(userDataDir, normalizedNext, customThemes);
    } catch {
      // Snapshot write is best-effort for next cold launch; authoritative file is already persisted.
    }
    current = normalizedNext;
    const out = snapshot();
    options.onApplied?.(out);
    return out;
  }

  function refreshCustomThemes(notify = true): void {
    const nextScan = readCustomThemesSync(workspaceRoot);
    const changed = JSON.stringify(nextScan.themes) !== JSON.stringify(customThemes);
    customThemes = nextScan.themes;
    ensureSelectedThemeExists();
    if (changed && notify) {
      try {
        writeAppearanceSnapshotSync(userDataDir, current, customThemes);
      } catch {
        // Ignore best-effort snapshot error.
      }
      options.onApplied?.(snapshot());
    }
  }

  const stopWatching =
    options.watchFiles === false ? () => undefined : watchCustomThemes(workspaceRoot, () => refreshCustomThemes(true));

  function update(input: Data): AppearanceSnapshot {
    const expectedVersion = input.expectedVersion;
    if (expectedVersion !== undefined && expectedVersion !== current.version) {
      throw new HostError('VERSION_CONFLICT', { currentVersion: current.version });
    }
    const patch = validatePatch(input.patch ?? input, customThemes);
    const next: AppearancePreference = {
      ...current,
      ...patch,
      version: current.version + 1,
    };
    return persist(next);
  }

  function reset(input: Data = {}): AppearanceSnapshot {
    const expectedVersion = input.expectedVersion;
    if (expectedVersion !== undefined && expectedVersion !== current.version) {
      throw new HostError('VERSION_CONFLICT', { currentVersion: current.version });
    }
    const next: AppearancePreference = {
      ...DEFAULT_APPEARANCE_PREFERENCE,
      version: current.version + 1,
    };
    return persist(next);
  }

  function migrateLegacyMode(input: Data): AppearanceSnapshot {
    if (current.version > 0 || !isAppearanceMode(input.mode)) {
      return snapshot();
    }
    if (input.mode === current.mode) {
      return snapshot();
    }
    return persist({
      ...current,
      mode: input.mode,
      version: current.version + 1,
    });
  }

  async function importTheme(input: Data = {}): Promise<ImportThemeResult> {
    let rawJson = typeof input.rawJson === 'string' ? input.rawJson : undefined;
    if (!rawJson) {
      let filePath = typeof input.filePath === 'string' ? input.filePath : undefined;
      if (!filePath) {
        if (!options.pickImportFile) throw new HostError('ACTION_UNSUPPORTED');
        filePath = await options.pickImportFile();
      }
      if (!filePath) return { status: 'canceled' };
      try {
        rawJson = readFileSync(filePath, 'utf8');
      } catch {
        return { status: 'invalid', error: 'Failed to read selected theme file.' };
      }
    }

    let normalizedJson = rawJson;
    try {
      const probe = JSON.parse(stripJsoncComments(rawJson));
      if (isVsCodeThemeObject(probe)) {
        const converted = convertVsCodeThemeJson(rawJson);
        if (!converted.ok) {
          return { status: 'invalid', error: converted.message };
        }
        normalizedJson = JSON.stringify(converted.document);
      }
    } catch {
      // Let native parser report standard JSON syntax error below.
    }

    const parsed = parseAndValidateCustomThemeJson(normalizedJson);
    if (!parsed.ok) {
      return { status: 'invalid', error: parsed.message };
    }

    const hardErrors = parsed.issues.filter((issue) => issue.severity === 'error');
    const hasUnfixablePolarityError = hardErrors.some((issue) => !issue.autoFixable);
    if (hasUnfixablePolarityError) {
      return {
        status: 'invalid',
        error: 'Theme surface brightness does not match its declared light/dark polarity.',
        issues: parsed.issues,
        strippedProtectedKeys: parsed.strippedProtectedKeys,
      };
    }

    const autoFix = input.autoFix === true;
    let finalDoc = parsed.document;
    let finalIssues = parsed.issues;

    if (hardErrors.length > 0) {
      if (!autoFix) {
        return {
          status: 'needs_fix',
          name: parsed.document.name,
          issues: parsed.issues,
          strippedProtectedKeys: parsed.strippedProtectedKeys,
          rawJson: normalizedJson,
        };
      }
      finalDoc = autoFixCustomThemeDocument(parsed.document);
      const rechecked = parseAndValidateCustomThemeJson(JSON.stringify(finalDoc));
      if (!rechecked.ok || rechecked.issues.some((issue) => issue.severity === 'error')) {
        return {
          status: 'invalid',
          error: 'Contrast auto-calibration could not satisfy WCAG AA thresholds.',
          issues: rechecked.ok ? rechecked.issues : parsed.issues,
        };
      }
      finalIssues = rechecked.issues;
    }

    saveCustomThemeSync(workspaceRoot, finalDoc);
    refreshCustomThemes(false);
    const themeId = customThemeIdFromSlug(finalDoc.id) as ThemeId;
    const activate = input.activate !== false;
    const nextSnapshot = activate
      ? persist({ ...current, themeId, accent: 'theme', version: current.version + 1 })
      : (() => {
          const out = snapshot();
          options.onApplied?.(out);
          return out;
        })();

    return {
      status: 'imported',
      themeId,
      name: finalDoc.name,
      issues: finalIssues,
      strippedProtectedKeys: parsed.strippedProtectedKeys,
      snapshot: nextSnapshot,
    };
  }

  async function exportTheme(
    input: Data = {},
  ): Promise<{ exported: boolean; path?: string; document: CustomThemeDocumentV1 }> {
    const document = exportThemeAsDocument(current, customThemes);
    let targetPath = typeof input.filePath === 'string' ? input.filePath : undefined;
    if (!targetPath) {
      if (!options.pickExportFile) {
        return { exported: false, document };
      }
      targetPath = await options.pickExportFile(`${document.id}.json`);
    }
    if (!targetPath) return { exported: false, document };
    writeJsonAtomicSync(targetPath, document);
    return { exported: true, path: targetPath, document };
  }

  function deleteCustomTheme(input: Data): AppearanceSnapshot {
    const rawId = typeof input.themeId === 'string' ? input.themeId : '';
    const slug = slugFromCustomThemeId(rawId) ?? rawId;
    if (!slug) throw new HostError('INVALID_INPUT');
    const deleted = deleteCustomThemeSync(workspaceRoot, slug);
    if (!deleted) throw new HostError('THEME_NOT_FOUND');
    refreshCustomThemes(false);
    if (current.themeId === customThemeIdFromSlug(slug)) {
      return persist({ ...current, themeId: 'stone', version: current.version + 1 });
    }
    const out = snapshot();
    options.onApplied?.(out);
    return out;
  }

  async function openThemesDir(): Promise<{ path: string }> {
    const dir = ensureCustomThemesDir(workspaceRoot);
    await options.openThemesDir?.(dir);
    return { path: dir };
  }

  const handlers: Handlers = {
    'appearance.get': () => snapshot(),
    'appearance.update': (input) => update(input),
    'appearance.reset': (input) => reset(input),
    'appearance.migrateLegacy': (input) => migrateLegacyMode(input),
    'appearance.importTheme': (input) => importTheme(input),
    'appearance.exportTheme': (input) => exportTheme(input),
    'appearance.deleteCustomTheme': (input) => deleteCustomTheme(input),
    'appearance.openThemesDir': () => openThemesDir(),
    'appearance.listFonts': () => listInstalledFonts(),
  };

  return {
    handlers,
    getPreference: (): AppearancePreference => ({
      ...current,
      sidebarVibrancy: supportsVibrancy && current.sidebarVibrancy,
    }),
    getSnapshot: snapshot,
    getBootstrapSnapshot: (system: SystemAppearanceState): AppearanceBootstrapSnapshot =>
      resolveAppearanceTokens(
        { ...current, sidebarVibrancy: supportsVibrancy && current.sidebarVibrancy },
        system,
        customThemes,
      ),
    getWindowBackgroundHex: (systemDark: boolean): string =>
      resolveSidebarBackgroundHex(current, systemDark, customThemes),
    update,
    reset,
    importTheme,
    exportTheme,
    deleteCustomTheme,
    refreshCustomThemes,
    close: stopWatching,
  };
}

export type AppearanceService = ReturnType<typeof createAppearanceService>;
