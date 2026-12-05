import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ACCENT_PRESET_IDS,
  BUILTIN_THEME_PRESET_IDS,
  contrastRatio,
  DEFAULT_APPEARANCE_PREFERENCE,
  resolveAppearanceTokens,
} from '../src/shared/appearance';
import type { CustomThemeDocumentV1 } from '../src/shared/custom-theme';

test('conversation card tokens resolve across all built-in presets, schemes, and accents with WCAG contrast', () => {
  for (const themeId of BUILTIN_THEME_PRESET_IDS) {
    for (const mode of ['light', 'dark'] as const) {
      const base = resolveAppearanceTokens(
        {
          ...DEFAULT_APPEARANCE_PREFERENCE,
          themeId,
          mode,
          accent: 'theme',
        },
        { dark: mode === 'dark', highContrast: false, reducedMotion: false },
      );

      const cta = base.tokens['--cta-neutral'];
      const ctaHover = base.tokens['--cta-neutral-hover'];
      const onCta = base.tokens['--on-cta-neutral'];
      const surfaceL2 = base.tokens['--surface-l2'];
      const surfaceL3 = base.tokens['--surface-l3'];
      const shadowL3 = base.tokens['--shadow-l3'];
      const dangerBorderSoft = base.tokens['--danger-border-soft'];

      assert.ok(cta && ctaHover && onCta && surfaceL2 && surfaceL3 && shadowL3 && dangerBorderSoft);

      const minRatio = themeId === 'high-contrast' ? 7.0 : 4.5;
      const ratio = contrastRatio(onCta, cta);
      const hoverRatio = contrastRatio(onCta, ctaHover);
      const armedDangerRatio = contrastRatio(base.tokens['--on-status']!, base.tokens['--status-danger']!);
      assert.ok(ratio >= minRatio, `${themeId}/${mode} --cta-neutral contrast ${ratio.toFixed(2)} < ${minRatio}`);
      assert.ok(
        hoverRatio >= minRatio,
        `${themeId}/${mode} --cta-neutral-hover contrast ${hoverRatio.toFixed(2)} < ${minRatio}`,
      );
      assert.ok(
        armedDangerRatio >= 4.5,
        `${themeId}/${mode} armed danger button (--on-status on --status-danger) contrast ${armedDangerRatio.toFixed(2)} < 4.5`,
      );
      if (mode === 'dark') {
        assert.ok(
          armedDangerRatio >= 7.0,
          `${themeId}/dark armed danger button contrast ${armedDangerRatio.toFixed(2)} < 7.0`,
        );
      }

      if (themeId === 'high-contrast') {
        assert.equal(shadowL3, 'none');
        assert.equal(dangerBorderSoft, base.tokens['--status-danger']);
      } else {
        assert.notEqual(shadowL3, 'none');
      }

      // Neutral CTA must stay invariant when user switches accent overrides.
      for (const accent of ACCENT_PRESET_IDS) {
        const withAccent = resolveAppearanceTokens(
          {
            ...DEFAULT_APPEARANCE_PREFERENCE,
            themeId,
            mode,
            accent,
          },
          { dark: mode === 'dark', highContrast: false, reducedMotion: false },
        );
        assert.equal(withAccent.tokens['--cta-neutral'], cta);
        assert.equal(withAccent.tokens['--on-cta-neutral'], onCta);
      }
    }
  }
});

test('conversation card tokens derive cleanly for custom themes and high-contrast boost', () => {
  const customTheme: CustomThemeDocumentV1 = {
    schemaVersion: 1,
    id: 'nordic-test',
    name: 'Nordic Test',
    variants: {
      light: {
        surface: '#fafbfd',
        sidebar: '#eef1f6',
        inspector: '#f4f6fa',
        text: '#161b26',
        muted: '#576275',
        line: '#d6dde8',
        accent: '#2358b8',
        action: '#2358b8',
        onAction: '#ffffff',
      },
      dark: {
        surface: '#11161f',
        sidebar: '#171d28',
        inspector: '#141a24',
        text: '#edf1f8',
        muted: '#93a0b6',
        line: '#2a3445',
        accent: '#7ab0ff',
        action: '#2d68d4',
        onAction: '#ffffff',
      },
    },
  };

  for (const mode of ['light', 'dark'] as const) {
    const resolved = resolveAppearanceTokens(
      {
        ...DEFAULT_APPEARANCE_PREFERENCE,
        themeId: 'custom:nordic-test',
        mode,
        contrast: 'high',
      },
      { dark: mode === 'dark', highContrast: false, reducedMotion: false },
      [customTheme],
    );
    const ratio = contrastRatio(resolved.tokens['--on-cta-neutral']!, resolved.tokens['--cta-neutral']!);
    const hoverRatio = contrastRatio(resolved.tokens['--on-cta-neutral']!, resolved.tokens['--cta-neutral-hover']!);
    assert.ok(ratio >= 7.0, `custom/${mode} neutral CTA contrast ${ratio.toFixed(2)} < 7.0`);
    assert.ok(hoverRatio >= 7.0, `custom/${mode} neutral CTA hover contrast ${hoverRatio.toFixed(2)} < 7.0`);
    assert.equal(resolved.tokens['--shadow-l3'], 'none');
    assert.equal(resolved.tokens['--danger-border-soft'], resolved.tokens['--status-danger']);
  }

  // Regression guard: low-contrast custom light text (#555555) under high-contrast boost
  // must still achieve >= 7.0 on both --cta-neutral and --cta-neutral-hover.
  const softLightCustom: CustomThemeDocumentV1 = {
    ...customTheme,
    id: 'soft-light-test',
    variants: {
      ...customTheme.variants,
      light: {
        ...customTheme.variants.light,
        text: '#555555',
      },
    },
  };
  const softResolved = resolveAppearanceTokens(
    {
      ...DEFAULT_APPEARANCE_PREFERENCE,
      themeId: 'custom:soft-light-test',
      mode: 'light',
      contrast: 'high',
    },
    { dark: false, highContrast: false, reducedMotion: false },
    [softLightCustom],
  );
  const softRestRatio = contrastRatio(softResolved.tokens['--on-cta-neutral']!, softResolved.tokens['--cta-neutral']!);
  const softHoverRatio = contrastRatio(
    softResolved.tokens['--on-cta-neutral']!,
    softResolved.tokens['--cta-neutral-hover']!,
  );
  assert.ok(softRestRatio >= 7.0, `soft custom high-contrast rest ${softRestRatio.toFixed(2)} < 7.0`);
  assert.ok(softHoverRatio >= 7.0, `soft custom high-contrast hover ${softHoverRatio.toFixed(2)} < 7.0`);
});
