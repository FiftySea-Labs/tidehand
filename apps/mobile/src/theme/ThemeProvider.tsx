import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { AccessibilityInfo, Platform, useColorScheme } from 'react-native';
import { getSharedMobilePrefsStorage } from '../transport/persistentStorage';
import {
  resolveMobileTheme,
  type MobileAccentId,
  type MobileAppearanceMode,
  type MobileDensityPreset,
  type MobileFontSizePreset,
  type MobileTheme,
  type MobileThemePresetId,
} from './tokens';

const THEME_PREFS_KEY = 'tidehand.mobile.themePrefs.v1';
const prefsStorage = getSharedMobilePrefsStorage();

function readInitialThemePrefsSync(): Partial<PersistedThemePrefs> {
  try {
    const raw = prefsStorage.getItemSync(THEME_PREFS_KEY);
    if (!raw) return {};
    return JSON.parse(raw) as Partial<PersistedThemePrefs>;
  } catch {
    return {};
  }
}

interface PersistedThemePrefs {
  mode: MobileAppearanceMode;
  presetId: MobileThemePresetId;
  accent: MobileAccentId;
  fontSize: MobileFontSizePreset;
  density: MobileDensityPreset;
  highContrastBoost: boolean;
  reduceMotion: boolean;
}

interface MobileThemeContextValue {
  theme: MobileTheme;
  mode: MobileAppearanceMode;
  presetId: MobileThemePresetId;
  accent: MobileAccentId;
  fontSize: MobileFontSizePreset;
  density: MobileDensityPreset;
  highContrastBoost: boolean;
  reduceMotion: boolean;
  setMode: (mode: MobileAppearanceMode) => void;
  setPresetId: (preset: MobileThemePresetId) => void;
  setAccent: (accent: MobileAccentId) => void;
  setFontSize: (size: MobileFontSizePreset) => void;
  setDensity: (density: MobileDensityPreset) => void;
  setHighContrastBoost: (enabled: boolean) => void;
  setReduceMotion: (enabled: boolean) => void;
}

const ThemeContext = createContext<MobileThemeContextValue | null>(null);

const VALID_MODES = new Set<MobileAppearanceMode>(['auto', 'light', 'dark']);
const VALID_PRESETS = new Set<MobileThemePresetId>(['stone', 'paper', 'slate', 'sage', 'high-contrast']);
const VALID_ACCENTS = new Set<MobileAccentId>(['theme', 'coral', 'cobalt', 'forest', 'amber', 'violet', 'graphite']);
const VALID_FONTS = new Set<MobileFontSizePreset>(['small', 'default', 'large', 'xlarge']);
const VALID_DENSITIES = new Set<MobileDensityPreset>(['compact', 'standard', 'spacious']);

export function MobileThemeProvider(props: { children: React.ReactNode }) {
  const system = useColorScheme() === 'dark' ? 'dark' : 'light';
  const [initialPrefs] = useState<Partial<PersistedThemePrefs>>(() => readInitialThemePrefsSync());
  const [mode, setModeState] = useState<MobileAppearanceMode>(() =>
    initialPrefs.mode && VALID_MODES.has(initialPrefs.mode) ? initialPrefs.mode : 'auto',
  );
  const [presetId, setPresetIdState] = useState<MobileThemePresetId>(() =>
    initialPrefs.presetId && VALID_PRESETS.has(initialPrefs.presetId) ? initialPrefs.presetId : 'stone',
  );
  const [accent, setAccentState] = useState<MobileAccentId>(() =>
    initialPrefs.accent && VALID_ACCENTS.has(initialPrefs.accent) ? initialPrefs.accent : 'theme',
  );
  const [fontSize, setFontSizeState] = useState<MobileFontSizePreset>(() =>
    initialPrefs.fontSize && VALID_FONTS.has(initialPrefs.fontSize) ? initialPrefs.fontSize : 'default',
  );
  const [density, setDensityState] = useState<MobileDensityPreset>(() =>
    initialPrefs.density && VALID_DENSITIES.has(initialPrefs.density) ? initialPrefs.density : 'standard',
  );
  const [highContrastBoost, setHighContrastBoostState] = useState<boolean>(() =>
    typeof initialPrefs.highContrastBoost === 'boolean' ? initialPrefs.highContrastBoost : false,
  );
  const [reduceMotion, setReduceMotionState] = useState<boolean>(() =>
    typeof initialPrefs.reduceMotion === 'boolean' ? initialPrefs.reduceMotion : false,
  );
  const [systemReduceMotion, setSystemReduceMotion] = useState<boolean>(false);

  const persist = useCallback((next: PersistedThemePrefs) => {
    void Promise.resolve(prefsStorage.setItem(THEME_PREFS_KEY, JSON.stringify(next))).catch(() => {});
  }, []);

  useEffect(() => {
    let active = true;
    void Promise.resolve(prefsStorage.getItem(THEME_PREFS_KEY))
      .then((raw) => {
        if (!active || !raw) return;
        const parsed = JSON.parse(raw) as Partial<PersistedThemePrefs>;
        if (parsed.mode && VALID_MODES.has(parsed.mode)) setModeState(parsed.mode);
        if (parsed.presetId && VALID_PRESETS.has(parsed.presetId)) setPresetIdState(parsed.presetId);
        if (parsed.accent && VALID_ACCENTS.has(parsed.accent)) setAccentState(parsed.accent);
        if (parsed.fontSize && VALID_FONTS.has(parsed.fontSize)) setFontSizeState(parsed.fontSize);
        if (parsed.density && VALID_DENSITIES.has(parsed.density)) setDensityState(parsed.density);
        if (typeof parsed.highContrastBoost === 'boolean') setHighContrastBoostState(parsed.highContrastBoost);
        if (typeof parsed.reduceMotion === 'boolean') setReduceMotionState(parsed.reduceMotion);
      })
      .catch(() => {});

    void AccessibilityInfo.isReduceMotionEnabled?.()
      .then((enabled) => {
        if (active) setSystemReduceMotion(Boolean(enabled));
      })
      .catch(() => {});
    const sub = AccessibilityInfo.addEventListener?.('reduceMotionChanged', (enabled) => {
      setSystemReduceMotion(Boolean(enabled));
    });

    return () => {
      active = false;
      sub?.remove?.();
    };
  }, []);

  const currentPrefs = useCallback(
    (overrides: Partial<PersistedThemePrefs>): PersistedThemePrefs => ({
      mode,
      presetId,
      accent,
      fontSize,
      density,
      highContrastBoost,
      reduceMotion,
      ...overrides,
    }),
    [accent, density, fontSize, highContrastBoost, mode, presetId, reduceMotion],
  );

  const setMode = useCallback(
    (next: MobileAppearanceMode) => {
      setModeState(next);
      persist(currentPrefs({ mode: next }));
    },
    [currentPrefs, persist],
  );

  const setPresetId = useCallback(
    (next: MobileThemePresetId) => {
      setPresetIdState(next);
      persist(currentPrefs({ presetId: next }));
    },
    [currentPrefs, persist],
  );

  const setAccent = useCallback(
    (next: MobileAccentId) => {
      setAccentState(next);
      persist(currentPrefs({ accent: next }));
    },
    [currentPrefs, persist],
  );

  const setFontSize = useCallback(
    (next: MobileFontSizePreset) => {
      setFontSizeState(next);
      persist(currentPrefs({ fontSize: next }));
    },
    [currentPrefs, persist],
  );

  const setDensity = useCallback(
    (next: MobileDensityPreset) => {
      setDensityState(next);
      persist(currentPrefs({ density: next }));
    },
    [currentPrefs, persist],
  );

  const setHighContrastBoost = useCallback(
    (next: boolean) => {
      setHighContrastBoostState(next);
      persist(currentPrefs({ highContrastBoost: next }));
    },
    [currentPrefs, persist],
  );

  const setReduceMotion = useCallback(
    (next: boolean) => {
      setReduceMotionState(next);
      persist(currentPrefs({ reduceMotion: next }));
    },
    [currentPrefs, persist],
  );

  const platform: 'ios' | 'android' | 'web' =
    Platform.OS === 'android' ? 'android' : Platform.OS === 'web' ? 'web' : 'ios';

  const effectiveReduceMotion = reduceMotion || systemReduceMotion;

  const theme = useMemo(
    () =>
      resolveMobileTheme({
        mode,
        systemScheme: system,
        presetId,
        accent,
        fontSize,
        density,
        highContrastBoost,
        reduceMotion: effectiveReduceMotion,
        platform,
      }),
    [mode, system, presetId, accent, fontSize, density, highContrastBoost, effectiveReduceMotion, platform],
  );

  const value = useMemo(
    () => ({
      theme,
      mode,
      presetId,
      accent,
      fontSize,
      density,
      highContrastBoost,
      reduceMotion: effectiveReduceMotion,
      setMode,
      setPresetId,
      setAccent,
      setFontSize,
      setDensity,
      setHighContrastBoost,
      setReduceMotion,
    }),
    [
      theme,
      mode,
      presetId,
      accent,
      fontSize,
      density,
      highContrastBoost,
      effectiveReduceMotion,
      setMode,
      setPresetId,
      setAccent,
      setFontSize,
      setDensity,
      setHighContrastBoost,
      setReduceMotion,
    ],
  );

  return <ThemeContext.Provider value={value}>{props.children}</ThemeContext.Provider>;
}

export function useMobileTheme(): MobileThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) throw new Error('useMobileTheme must be called inside MobileThemeProvider');
  return ctx;
}
