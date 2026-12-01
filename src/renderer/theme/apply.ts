/**
 * Synchronous DOM theme application and zero-lag transition suppression.
 */

import {
  type AppearanceBootstrapSnapshot,
  type AppearancePreference,
  DEFAULT_APPEARANCE_PREFERENCE,
  isAppearanceMode,
  normalizeAppearancePreference,
  resolveAppearanceTokens,
  serializeAppearanceCssVars,
  type SystemAppearanceState,
} from '../../shared/appearance';
import type { CustomThemeDocumentV1 } from '../../shared/custom-theme';

const THEME_STYLE_ID = 'tidehand-theme-vars';
const APPEARANCE_CACHE_KEY = 'tidehand.appearance';
const LEGACY_PREFERENCE_KEY = 'tidehand.preferences';

let lastAppliedSignature = '';

export function readBrowserSystemAppearance(): SystemAppearanceState {
  const match = (query: string): boolean =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(query).matches
      : false;
  return {
    dark: match('(prefers-color-scheme: dark)'),
    highContrast: match('(prefers-contrast: more)'),
    reducedMotion: match('(prefers-reduced-motion: reduce)'),
  };
}

export function readCachedAppearancePreference(): AppearancePreference | null {
  try {
    const raw = localStorage.getItem(APPEARANCE_CACHE_KEY);
    if (!raw) return null;
    return normalizeAppearancePreference(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function writeCachedAppearancePreference(preference: AppearancePreference): void {
  try {
    localStorage.setItem(APPEARANCE_CACHE_KEY, JSON.stringify(preference));
  } catch {
    // Ignore storage quota or sandbox errors.
  }
}

export function readLegacyThemeMode(): AppearancePreference['mode'] | null {
  try {
    const raw = localStorage.getItem(LEGACY_PREFERENCE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    return isAppearanceMode(parsed?.theme) ? parsed.theme : null;
  } catch {
    return null;
  }
}

function disableTransitionsTemporarily(): void {
  if (typeof document === 'undefined') return;
  const style = document.createElement('style');
  style.textContent = '*,*::before,*::after{transition:none !important}';
  document.head.appendChild(style);
  void window.getComputedStyle(document.documentElement).opacity;
  requestAnimationFrame(() => {
    style.remove();
  });
}

function getOrCreateThemeStyle(): HTMLStyleElement {
  const existing = document.getElementById(THEME_STYLE_ID);
  if (existing instanceof HTMLStyleElement) return existing;
  const style = document.createElement('style');
  style.id = THEME_STYLE_ID;
  document.head.appendChild(style);
  return style;
}

export function computeThemeSignature(snapshot: AppearanceBootstrapSnapshot): string {
  const { preference, resolvedScheme, resolvedHighContrast, resolvedReducedMotion } = snapshot;
  return [
    resolvedScheme,
    preference.themeId,
    preference.accent,
    preference.fontSize,
    preference.density,
    preference.interfaceFont ?? '',
    preference.codeFont ?? '',
    preference.chatWidth,
    preference.chatStyle,
    preference.sidebarVibrancy ? 'vib' : 'solid',
    resolvedHighContrast ? 'hc' : 'std',
    resolvedReducedMotion ? 'rm' : 'nm',
    snapshot.tokens['--surface'] ?? '',
    snapshot.tokens['--action'] ?? '',
  ].join(':');
}

export function applyAppearanceToDom(
  snapshot: AppearanceBootstrapSnapshot,
  options: { suppressTransitions?: boolean } = {},
): void {
  if (typeof document === 'undefined') return;
  const signature = computeThemeSignature(snapshot);
  if (signature === lastAppliedSignature) return;

  const shouldSuppress = options.suppressTransitions && lastAppliedSignature !== '';
  if (shouldSuppress) disableTransitionsTemporarily();

  const style = getOrCreateThemeStyle();
  style.textContent = serializeAppearanceCssVars(snapshot.tokens, snapshot.resolvedScheme);

  const root = document.documentElement;
  root.dataset.theme = snapshot.resolvedScheme;
  root.dataset.preset = snapshot.preference.themeId;
  root.dataset.accent = snapshot.preference.accent;
  root.dataset.fontSize = snapshot.preference.fontSize;
  root.dataset.density = snapshot.preference.density;
  root.dataset.contrast = snapshot.resolvedHighContrast ? 'high' : 'standard';
  root.dataset.motion = snapshot.resolvedReducedMotion ? 'reduce' : 'normal';
  root.dataset.chatWidth = snapshot.preference.chatWidth;
  root.dataset.chatStyle = snapshot.preference.chatStyle;
  root.dataset.vibrancy = snapshot.preference.sidebarVibrancy ? 'true' : 'false';
  root.style.colorScheme = snapshot.resolvedScheme;

  lastAppliedSignature = signature;
}

export function bootstrapAppearanceSync(): AppearanceBootstrapSnapshot {
  const browserSystem = readBrowserSystemAppearance();
  const hostBootstrap = window.tidehand?.getAppearanceBootstrap?.();
  if (hostBootstrap) {
    const mergedSystem: SystemAppearanceState = {
      dark: hostBootstrap.preference.mode === 'auto' ? hostBootstrap.system.dark : browserSystem.dark,
      highContrast: hostBootstrap.system.highContrast || browserSystem.highContrast,
      reducedMotion: browserSystem.reducedMotion,
    };
    const customThemes: CustomThemeDocumentV1[] = hostBootstrap.customThemes ?? [];
    const resolved = resolveAppearanceTokens(hostBootstrap.preference, mergedSystem, customThemes);
    applyAppearanceToDom(resolved);
    writeCachedAppearancePreference(resolved.preference);
    return resolved;
  }

  const cached = readCachedAppearancePreference();
  const legacyMode = readLegacyThemeMode();
  const initialPref: AppearancePreference = cached ?? {
    ...DEFAULT_APPEARANCE_PREFERENCE,
    ...(legacyMode ? { mode: legacyMode } : {}),
  };
  const resolved = resolveAppearanceTokens(initialPref, browserSystem);
  applyAppearanceToDom(resolved);
  return resolved;
}
