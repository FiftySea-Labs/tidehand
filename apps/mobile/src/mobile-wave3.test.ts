import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeBase64Url, formatPairUri } from '@tidehand/remote-protocol';
import { nobleCryptoProvider } from '@tidehand/remote-protocol/noble';
import {
  hexContrastRatio,
  MOBILE_ACCENTS,
  MOBILE_PRESETS,
  resolveMobileTheme,
  type MobileConcreteAccentId,
  type MobileThemePresetId,
} from './theme/tokens';
import { enMobileCatalog, translateMobile, zhCNMobileCatalog, type MobileMessageKey } from './i18n';
import {
  clearPendingPairPayload,
  consumePendingPairPayload,
  interceptIncomingDeepLink,
  peekPendingPairPayload,
} from './transport/pairIntentStore';

test('AC-M07-2: all 5 dual-mode presets and 6 accents pass WCAG contrast and preserve Stone defaults', () => {
  const presets = Object.keys(MOBILE_PRESETS) as MobileThemePresetId[];
  const accents = Object.keys(MOBILE_ACCENTS) as MobileConcreteAccentId[];

  assert.deepEqual(presets, ['stone', 'paper', 'slate', 'sage', 'high-contrast']);
  assert.deepEqual(accents, ['coral', 'cobalt', 'forest', 'amber', 'violet', 'graphite']);

  for (const presetId of presets) {
    for (const mode of ['light', 'dark'] as const) {
      const theme = resolveMobileTheme({
        mode,
        systemScheme: mode,
        presetId,
        accent: 'theme',
        fontSize: 'default',
      });
      const textRatio = hexContrastRatio(theme.colors.text, theme.colors.surface);
      const minExpected = presetId === 'high-contrast' ? 7.0 : 4.5;
      assert.ok(textRatio >= minExpected, `${presetId}/${mode} text contrast ${textRatio.toFixed(2)} < ${minExpected}`);
      const mutedRatio = hexContrastRatio(theme.colors.muted, theme.colors.surface);
      assert.ok(mutedRatio >= 4.5, `${presetId}/${mode} muted contrast ${mutedRatio.toFixed(2)} < 4.5`);
      const neutralCtaRatio = hexContrastRatio(theme.colors.onCtaNeutral, theme.colors.ctaNeutral);
      assert.ok(
        neutralCtaRatio >= minExpected,
        `${presetId}/${mode} neutral CTA contrast ${neutralCtaRatio.toFixed(2)} < ${minExpected}`,
      );
      const armedDangerRatio = hexContrastRatio(theme.colors.onDanger, theme.colors.danger);
      assert.ok(
        armedDangerRatio >= 4.5,
        `${presetId}/${mode} armed danger button (onDanger on danger) contrast ${armedDangerRatio.toFixed(2)} < 4.5`,
      );
      if (mode === 'dark') {
        assert.ok(
          armedDangerRatio >= 7.0,
          `${presetId}/dark armed danger button contrast ${armedDangerRatio.toFixed(2)} < 7.0`,
        );
      }
      assert.ok(theme.colors.surfaceL2.startsWith('#'));
      assert.ok(theme.colors.surfaceL3.startsWith('#'));
      assert.ok(theme.colors.dangerBorderSoft.length > 0);
      if (presetId === 'high-contrast') {
        assert.equal(theme.colors.dangerBorderSoft, theme.colors.danger);
      }
    }
  }

  for (const accent of accents) {
    for (const mode of ['light', 'dark'] as const) {
      const theme = resolveMobileTheme({
        mode,
        systemScheme: mode,
        presetId: 'stone',
        accent,
        fontSize: 'large',
      });
      const baseStone = resolveMobileTheme({
        mode,
        systemScheme: mode,
        presetId: 'stone',
        accent: 'theme',
        fontSize: 'large',
      });
      const btnRatio = hexContrastRatio(theme.colors.onAction, theme.colors.action);
      assert.ok(btnRatio >= 4.5, `accent ${accent}/${mode} button contrast ${btnRatio.toFixed(2)} < 4.5`);
      // Conversation card neutral CTA remains invariant under user accent overrides.
      assert.equal(theme.colors.ctaNeutral, baseStone.colors.ctaNeutral);
      assert.equal(theme.colors.onCtaNeutral, baseStone.colors.onCtaNeutral);
      assert.equal(theme.typography.base, 15);
    }
  }

  // Stone Light defaults match AGENTS.md (#f5f3f0 shell, #ffffff primary surface, #181818 text, #6a6a6a muted).
  const stoneLight = resolveMobileTheme({
    mode: 'auto',
    systemScheme: 'light',
    presetId: 'stone',
    accent: 'theme',
    fontSize: 'default',
  });
  assert.equal(stoneLight.colors.background, '#f5f3f0');
  assert.equal(stoneLight.colors.surface, '#ffffff');
  assert.equal(stoneLight.colors.text, '#181818');
  assert.equal(stoneLight.colors.muted, '#6a6a6a');
  assert.equal(stoneLight.accentId, 'coral');
});

test('AC-M07-2: bilingual EN (TideHand) and ZH-CN (搭把手) dictionaries have 100% key parity', () => {
  const prefix = 'mobile.base.';
  const extractBaseKeys = (catalog: Record<string, unknown>) =>
    Object.keys(catalog)
      .filter((k) => k.startsWith(prefix))
      .map((k) => k.slice(prefix.length))
      .sort();
  const enKeys = extractBaseKeys(enMobileCatalog);
  const zhKeys = extractBaseKeys(zhCNMobileCatalog);
  assert.deepEqual(zhKeys, enKeys);

  for (const key of enKeys as MobileMessageKey[]) {
    assert.ok(translateMobile('en', key).trim().length > 0, `empty EN key ${key}`);
    assert.ok(translateMobile('zh-CN', key).trim().length > 0, `empty ZH key ${key}`);
  }
  assert.equal(translateMobile('en', 'appName'), 'TideHand');
  assert.equal(translateMobile('zh-CN', 'appName'), '搭把手');
});

test('AC-M07-4: +native-intent intercepts tidehand://pair into ephemeral memory and strips secrets from route path', () => {
  clearPendingPairPayload();

  const hostPubKey = encodeBase64Url(nobleCryptoProvider.randomBytes(32));
  const joinCode = encodeBase64Url(nobleCryptoProvider.randomBytes(32));
  const pairSecret = encodeBase64Url(nobleCryptoProvider.randomBytes(32));

  const pairUri = formatPairUri({
    v: 1,
    hostId: 'host-uuid-1',
    hostPubKey,
    relayUrl: 'https://relay.tidehand.app',
    lanHint: '192.168.1.24:49218',
    joinCode,
    pairSecret,
  });

  const redirected = interceptIncomingDeepLink(pairUri);
  // Route path MUST NOT contain any secret query parameters.
  assert.equal(redirected, '/pair');
  assert.equal(redirected.includes(pairSecret), false);
  assert.equal(redirected.includes('jc='), false);
  assert.equal(redirected.includes('ps='), false);

  assert.ok(peekPendingPairPayload());
  const consumed = consumePendingPairPayload();
  assert.equal(consumed?.hostId, 'host-uuid-1');
  assert.equal(consumed?.pairSecret, pairSecret);
  assert.equal(consumed?.lanHint, '192.168.1.24:49218');

  // One-shot consumption: second read returns null.
  assert.equal(consumePendingPairPayload(), null);

  // Non-pairing routes pass through untouched.
  assert.equal(interceptIncomingDeepLink('/(tabs)/bots'), '/(tabs)/bots');
});
