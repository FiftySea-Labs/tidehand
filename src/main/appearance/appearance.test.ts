import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  ACCENT_PALETTES,
  ACCENT_PRESET_IDS,
  BUILTIN_THEME_PRESET_IDS,
  BUILTIN_THEME_PRESETS,
  contrastRatio,
  DEFAULT_APPEARANCE_PREFERENCE,
  resolveAppearanceTokens,
  serializeAppearanceCssVars,
  type ColorScheme,
} from '../../shared/appearance';
import { createAppearanceService, readAppearanceSnapshotSync } from './index';

test('all builtin presets and curated accents pass WCAG 2.1 contrast thresholds', () => {
  const schemes: ColorScheme[] = ['light', 'dark'];
  for (const themeId of BUILTIN_THEME_PRESET_IDS) {
    const preset = BUILTIN_THEME_PRESETS[themeId];
    const minTextContrast = preset.highContrastNative ? 7.0 : 4.5;
    for (const scheme of schemes) {
      const surface = preset.variants[scheme];
      const textOnSurface = contrastRatio(surface.text, surface.surface);
      assert.ok(
        textOnSurface >= minTextContrast,
        `${themeId}/${scheme} text on surface contrast ${textOnSurface.toFixed(2)} < ${minTextContrast}`,
      );
      const textOnSidebar = contrastRatio(surface.text, surface.sidebar);
      assert.ok(
        textOnSidebar >= minTextContrast,
        `${themeId}/${scheme} text on sidebar contrast ${textOnSidebar.toFixed(2)} < ${minTextContrast}`,
      );
      const mutedOnSurface = contrastRatio(surface.muted, surface.surface);
      assert.ok(
        mutedOnSurface >= 4.5,
        `${themeId}/${scheme} muted on surface contrast ${mutedOnSurface.toFixed(2)} < 4.5`,
      );
      const codeTextOnCodeBg = contrastRatio(surface.codeText, surface.codeBg);
      assert.ok(
        codeTextOnCodeBg >= minTextContrast,
        `${themeId}/${scheme} code text on codeBg contrast ${codeTextOnCodeBg.toFixed(2)} < ${minTextContrast}`,
      );

      for (const accentId of ACCENT_PRESET_IDS) {
        const resolved = resolveAppearanceTokens(
          { ...DEFAULT_APPEARANCE_PREFERENCE, mode: scheme, themeId, accent: accentId },
          { dark: scheme === 'dark', highContrast: false, reducedMotion: false },
        );
        const accentOnSurface = contrastRatio(resolved.tokens['--accent'], resolved.tokens['--surface']);
        assert.ok(
          accentOnSurface >= 4.5,
          `${themeId}/${scheme}/${accentId} accent on surface contrast ${accentOnSurface.toFixed(2)} < 4.5`,
        );
        const proseBodyOnSurface = contrastRatio(resolved.tokens['--prose-body'], resolved.tokens['--surface']);
        assert.ok(
          proseBodyOnSurface >= 10.0,
          `${themeId}/${scheme}/${accentId} prose-body on surface contrast ${proseBodyOnSurface.toFixed(2)} < 10.0`,
        );
        if (preset.highContrastNative) {
          assert.equal(resolved.tokens['--prose-body'], resolved.tokens['--text']);
        }
        const onActionOnAction = contrastRatio(resolved.tokens['--on-action'], resolved.tokens['--action']);
        assert.ok(
          onActionOnAction >= 4.5,
          `${themeId}/${scheme}/${accentId} onAction on action contrast ${onActionOnAction.toFixed(2)} < 4.5`,
        );
        // Host-owned status badges must always meet AA contrast regardless of preset or accent.
        const successRatio = contrastRatio(
          resolved.tokens['--status-success-fg'],
          resolved.tokens['--status-success-bg'],
        );
        const warningRatio = contrastRatio(
          resolved.tokens['--status-warning-fg'],
          resolved.tokens['--status-warning-bg'],
        );
        const dangerRatio = contrastRatio(resolved.tokens['--status-danger-fg'], resolved.tokens['--status-danger-bg']);
        assert.ok(successRatio >= 4.5, `${themeId}/${scheme} status-success contrast ${successRatio.toFixed(2)} < 4.5`);
        assert.ok(warningRatio >= 4.5, `${themeId}/${scheme} status-warning contrast ${warningRatio.toFixed(2)} < 4.5`);
        assert.ok(dangerRatio >= 4.5, `${themeId}/${scheme} status-danger contrast ${dangerRatio.toFixed(2)} < 4.5`);
      }
    }
  }
  assert.equal(Object.keys(ACCENT_PALETTES).length, 6);
});

test('high contrast boost and reduce motion tokens resolve accurately', () => {
  const boosted = resolveAppearanceTokens(
    {
      ...DEFAULT_APPEARANCE_PREFERENCE,
      mode: 'dark',
      themeId: 'stone',
      contrast: 'high',
      motion: 'reduce',
      fontSize: 'xlarge',
      density: 'compact',
    },
    { dark: false, highContrast: false, reducedMotion: false },
  );
  assert.equal(boosted.resolvedScheme, 'dark');
  assert.equal(boosted.resolvedHighContrast, true);
  assert.equal(boosted.resolvedReducedMotion, true);
  assert.equal(boosted.tokens['--motion-scale'], '0');
  assert.equal(boosted.tokens['--duration-fast'], '0ms');
  assert.equal(boosted.tokens['--text-base'], '16px');
  assert.equal(boosted.tokens['--space-row-min'], '48px');
  assert.equal(boosted.tokens['--prose-body'], boosted.tokens['--text']);
  assert.equal(boosted.tokens['--workspace-measure'], '700px');
  assert.equal(boosted.tokens['--prose-measure'], '100%');

  const wide = resolveAppearanceTokens(
    { ...DEFAULT_APPEARANCE_PREFERENCE, chatWidth: 'wide' },
    { dark: false, highContrast: false, reducedMotion: false },
  );
  assert.equal(wide.tokens['--workspace-measure'], '880px');
  assert.equal(wide.tokens['--prose-measure'], '720px');
  assert.notEqual(wide.tokens['--prose-body'], wide.tokens['--text']);
  const css = serializeAppearanceCssVars(boosted.tokens, boosted.resolvedScheme);
  assert.match(css, /^:root,:root\[data-theme="light"\],:root\[data-theme="dark"\]\{color-scheme:dark;/);
  assert.ok(!css.includes('undefined'));
});

test('authoritative persistence writes pre-window snapshot, enforces expectedVersion, and supports reset & legacy migration', () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-appearance-test-'));
  const workspaceRoot = join(root, 'workspace');
  try {
    const appliedEvents: string[] = [];
    const service = createAppearanceService(workspaceRoot, root, {
      onApplied(snapshot) {
        appliedEvents.push(`${snapshot.preference.version}:${snapshot.preference.themeId}:${snapshot.preference.mode}`);
      },
    });

    assert.deepEqual(service.getPreference(), DEFAULT_APPEARANCE_PREFERENCE);
    assert.equal(service.getWindowBackgroundHex(false), '#f5f3f0');
    assert.equal(service.getWindowBackgroundHex(true), '#1c1b1a');

    // Legacy migration applies once when version === 0
    const migrated = service.handlers['appearance.migrateLegacy']({ mode: 'dark' }) as ReturnType<
      typeof service.getSnapshot
    >;
    assert.equal(migrated.preference.version, 1);
    assert.equal(migrated.preference.mode, 'dark');

    // Second legacy migration call is a no-op once authoritative version > 0
    const ignored = service.handlers['appearance.migrateLegacy']({ mode: 'light' }) as ReturnType<
      typeof service.getSnapshot
    >;
    assert.equal(ignored.preference.version, 1);
    assert.equal(ignored.preference.mode, 'dark');

    // Update theme preset, accent, appIcon, font size, density
    const updated = service.update({
      expectedVersion: 1,
      patch: {
        themeId: 'slate',
        accent: 'cobalt',
        appIcon: 'abyssal',
        fontSize: 'large',
        density: 'compact',
        contrast: 'high',
      },
    });
    assert.equal(updated.preference.version, 2);
    assert.equal(updated.preference.themeId, 'slate');
    assert.equal(updated.preference.appIcon, 'abyssal');
    assert.equal(service.getWindowBackgroundHex(false), '#161b22');

    // Pre-window snapshot file on disk matches immediately for cold relaunch
    const coldSnapshot = readAppearanceSnapshotSync(root);
    assert.equal(coldSnapshot.mode, 'dark');
    assert.equal(coldSnapshot.themeId, 'slate');
    assert.equal(coldSnapshot.accent, 'cobalt');
    assert.equal(coldSnapshot.appIcon, 'abyssal');
    const rawSnapshot = JSON.parse(readFileSync(join(root, 'appearance-snapshot.json'), 'utf8'));
    assert.equal(rawSnapshot.darkSidebarBg, '#161b22');

    // Stale version fails with VERSION_CONFLICT
    assert.throws(
      () => service.update({ expectedVersion: 1, patch: { mode: 'light' } }),
      (error: unknown) => (error as { code?: string })?.code === 'VERSION_CONFLICT',
    );

    // Invalid field values fail with INVALID_FIELD
    assert.throws(
      () => service.update({ expectedVersion: 2, patch: { themeId: 'neon-rainbow' } }),
      (error: unknown) => (error as { code?: string })?.code === 'INVALID_FIELD',
    );
    assert.throws(
      () => service.update({ expectedVersion: 2, patch: { appIcon: 'invalid-icon' } }),
      (error: unknown) => (error as { code?: string })?.code === 'INVALID_FIELD',
    );

    // Fresh service instance reloads persisted state across restart
    const reloaded = createAppearanceService(workspaceRoot, root);
    assert.equal(reloaded.getPreference().themeId, 'slate');
    assert.equal(reloaded.getPreference().mode, 'dark');
    assert.equal(reloaded.getPreference().appIcon, 'abyssal');
    assert.equal(reloaded.getPreference().fontSize, 'large');
    assert.equal(reloaded.getWindowBackgroundHex(false), '#161b22');

    // Reset returns to defaults while incrementing version
    const reset = reloaded.reset({ expectedVersion: 2 });
    assert.equal(reset.preference.version, 3);
    assert.equal(reset.preference.themeId, 'stone');
    assert.equal(reset.preference.mode, 'auto');
    assert.equal(reset.preference.appIcon, 'default');

    // Corrupt snapshot gracefully falls back to defaults
    writeFileSync(join(root, 'appearance-snapshot.json'), '{not-json', 'utf8');
    assert.deepEqual(readAppearanceSnapshotSync(root), DEFAULT_APPEARANCE_PREFERENCE);
    assert.equal(appliedEvents.length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
