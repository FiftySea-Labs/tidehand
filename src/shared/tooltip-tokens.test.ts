import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveTooltipTokens, type TooltipTokenSurface } from './tooltip-tokens';

const LIGHT_SURFACE: TooltipTokenSurface = {
  text: '#181818',
  textSecondary: '#3d3a37',
  sidebar: '#f5f3f0',
  inspector: '#faf9f7',
  raised: '#ffffff',
};

const DARK_SURFACE: TooltipTokenSurface = {
  text: '#f4f2ef',
  textSecondary: '#d8d3cd',
  sidebar: '#1c1b1a',
  inspector: '#191817',
  raised: '#22201f',
};

function stubMix(baseHex: string, mixHex: string, ratio: number): string {
  return `mix(${baseHex},${mixHex},${ratio})`;
}

test('resolveTooltipTokens emits warm-inverse light tokens and elevated dark tokens', () => {
  const light = resolveTooltipTokens({
    surface: LIGHT_SURFACE,
    scheme: 'light',
    highContrast: false,
    boostedMuted: '#6a6a6a',
    boostedFieldLine: '#dedad4',
    mixHexColors: stubMix,
  });
  assert.equal(light['--tooltip-bg'], 'mix(#181818,#f5f3f0,0.04)');
  assert.equal(light['--tooltip-text'], '#faf9f7');
  assert.equal(light['--tooltip-border'], 'rgba(255, 255, 255, 0.09)');
  assert.notEqual(light['--shadow-tooltip'], 'none');

  const dark = resolveTooltipTokens({
    surface: DARK_SURFACE,
    scheme: 'dark',
    highContrast: false,
    boostedMuted: '#a69f99',
    boostedFieldLine: 'rgba(255, 255, 255, 0.14)',
    mixHexColors: stubMix,
  });
  assert.equal(dark['--tooltip-bg'], 'mix(#22201f,#f4f2ef,0.06)');
  assert.equal(dark['--tooltip-text'], '#f4f2ef');
  assert.equal(dark['--tooltip-border'], 'rgba(255, 255, 255, 0.14)');
  assert.notEqual(dark['--shadow-tooltip'], 'none');
});

test('resolveTooltipTokens uses bright border and zero shadow in light and dark high-contrast modes', () => {
  const lightHc = resolveTooltipTokens({
    surface: LIGHT_SURFACE,
    scheme: 'light',
    highContrast: true,
    boostedMuted: '#3d3d44',
    boostedFieldLine: 'rgba(18, 18, 22, 0.44)',
    mixHexColors: stubMix,
  });
  assert.equal(lightHc['--tooltip-bg'], '#09090b');
  assert.equal(lightHc['--tooltip-text'], '#ffffff');
  assert.equal(lightHc['--tooltip-border'], 'rgba(255, 255, 255, 0.5)');
  assert.equal(lightHc['--shadow-tooltip'], 'none');

  const darkHc = resolveTooltipTokens({
    surface: DARK_SURFACE,
    scheme: 'dark',
    highContrast: true,
    boostedMuted: '#c8c8d2',
    boostedFieldLine: 'rgba(255, 255, 255, 0.44)',
    mixHexColors: stubMix,
  });
  assert.equal(darkHc['--tooltip-bg'], '#111114');
  assert.equal(darkHc['--tooltip-border'], 'rgba(255, 255, 255, 0.44)');
  assert.equal(darkHc['--shadow-tooltip'], 'none');
});
