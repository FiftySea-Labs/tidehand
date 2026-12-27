import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  contrastRatio,
  DEFAULT_APPEARANCE_PREFERENCE,
  isSafeFontFamily,
  resolveAppearanceTokens,
} from '../../shared/appearance';
import { autoFixCustomThemeDocument, parseAndValidateCustomThemeJson } from '../../shared/custom-theme';
import {
  buildMcpAppHostContextTheme,
  buildMcpAppThemeNotification,
  buildSandboxedFrameThemeCss,
  isSafeThemeCssValue,
  resolveA2UiColorRole,
  sanitizeA2UiVisualProps,
} from '../../renderer/theme/rich-bridge';
import { createAppearanceService } from './index';
import { listInstalledFonts } from './fonts';

const VALID_NORD_THEME = {
  schemaVersion: 1,
  id: 'nord-calm',
  name: 'Nord Calm',
  author: 'community',
  variants: {
    light: {
      surface: '#fcfdfe',
      sidebar: '#eef1f6',
      inspector: '#f6f8fb',
      text: '#1e2430',
      muted: '#525d70',
      line: '#d8dee9',
      accent: '#2c5a8f',
      action: '#2c5a8f',
      onAction: '#ffffff',
      codeBg: '#f3f6fa',
    },
    dark: {
      surface: '#1c2028',
      sidebar: '#232833',
      inspector: '#20252f',
      text: '#eceff4',
      muted: '#9aa5b8',
      line: '#353d4d',
      accent: '#88c0d0',
      action: '#3e628e',
      onAction: '#ffffff',
      codeBg: '#171a21',
    },
  },
};

test('custom theme validator strips protected status tokens, blocks wrong polarity, and auto-calibrates low contrast', () => {
  // 1. Protected token stripping
  const withProtected = {
    ...VALID_NORD_THEME,
    variants: {
      ...VALID_NORD_THEME.variants,
      light: {
        ...VALID_NORD_THEME.variants.light,
        statusDanger: '#00ff00',
        diffAddBg: '#ff00ff',
        overlay: '#000000',
      },
    },
  };
  const parsedProtected = parseAndValidateCustomThemeJson(JSON.stringify(withProtected));
  assert.equal(parsedProtected.ok, true);
  assert.deepEqual(parsedProtected.strippedProtectedKeys.sort(), [
    'light.diffAddBg',
    'light.overlay',
    'light.statusDanger',
  ]);
  assert.equal(parsedProtected.issues.filter((i) => i.severity === 'error').length, 0);

  // 2. Wrong polarity detection (light variant with dark surface)
  const wrongPolarity = {
    ...VALID_NORD_THEME,
    id: 'bad-polarity',
    variants: {
      light: { ...VALID_NORD_THEME.variants.light, surface: '#101216' },
    },
  };
  const parsedPolarity = parseAndValidateCustomThemeJson(JSON.stringify(wrongPolarity));
  assert.equal(parsedPolarity.ok, true);
  assert.ok(parsedPolarity.issues.some((i) => i.code === 'WRONG_POLARITY' && !i.autoFixable));

  // 3. Low contrast detection & perceptual auto-fix
  const lowContrast = {
    ...VALID_NORD_THEME,
    id: 'low-contrast-sample',
    name: 'Low Contrast',
    variants: {
      light: {
        ...VALID_NORD_THEME.variants.light,
        text: '#999999',
        muted: '#cccccc',
        accent: '#aaccff',
        action: '#cccccc',
        onAction: '#ffffff',
      },
    },
  };
  const parsedLow = parseAndValidateCustomThemeJson(JSON.stringify(lowContrast));
  assert.equal(parsedLow.ok, true);
  assert.ok(parsedLow.issues.some((i) => i.pair === 'text/surface' && i.severity === 'error'));
  assert.ok(parsedLow.issues.some((i) => i.pair === 'onAction/action' && i.severity === 'error'));

  const fixed = autoFixCustomThemeDocument(parsedLow.document);
  const rechecked = parseAndValidateCustomThemeJson(JSON.stringify(fixed));
  assert.equal(rechecked.ok, true);
  assert.equal(rechecked.issues.filter((i) => i.severity === 'error').length, 0);
  assert.ok(contrastRatio(fixed.variants.light!.text, fixed.variants.light!.surface) >= 4.5);
  assert.ok(contrastRatio(fixed.variants.light!.onAction, fixed.variants.light!.action) >= 4.5);
});

test('appearance service supports import/autoFix/export/delete, single-variant lock, font validation, and vibrancy', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-appearance-p1-'));
  const workspaceRoot = join(root, 'workspace');
  try {
    const service = createAppearanceService(workspaceRoot, root, {
      supportsVibrancy: true,
      watchFiles: false,
    });

    // Import low-contrast theme without autoFix -> returns needs_fix and does not save
    const lowContrastJson = JSON.stringify({
      ...VALID_NORD_THEME,
      id: 'soft-low',
      name: 'Soft Low',
      variants: {
        dark: {
          ...VALID_NORD_THEME.variants.dark,
          text: '#3b4252',
          action: '#3b4252',
          onAction: '#555e70',
        },
      },
    });
    const firstTry = await service.importTheme({ rawJson: lowContrastJson, autoFix: false });
    assert.equal(firstTry.status, 'needs_fix');
    assert.equal(existsSync(join(workspaceRoot, 'themes', 'soft-low.json')), false);

    // Import with autoFix: true -> saves dark-only custom theme and activates it
    const fixedImport = await service.importTheme({ rawJson: lowContrastJson, autoFix: true });
    assert.equal(fixedImport.status, 'imported');
    assert.equal(fixedImport.themeId, 'custom:soft-low');
    assert.equal(existsSync(join(workspaceRoot, 'themes', 'soft-low.json')), true);

    // Single-variant (dark-only) custom theme locks resolvedScheme to 'dark' even when user mode is 'light'
    service.update({ expectedVersion: service.getPreference().version, patch: { mode: 'light' } });
    const bootstrapLocked = service.getBootstrapSnapshot({ dark: false, highContrast: false, reducedMotion: false });
    assert.equal(bootstrapLocked.preference.mode, 'light');
    assert.equal(bootstrapLocked.resolvedScheme, 'dark');
    assert.equal(bootstrapLocked.lockedScheme, 'dark');

    // Switching back to built-in Stone restores user's light mode cleanly
    service.update({ expectedVersion: service.getPreference().version, patch: { themeId: 'stone' } });
    const bootstrapRestored = service.getBootstrapSnapshot({ dark: false, highContrast: false, reducedMotion: false });
    assert.equal(bootstrapRestored.resolvedScheme, 'light');
    assert.equal(bootstrapRestored.lockedScheme, null);

    // Export current theme writes valid CustomThemeDocumentV1
    const exportPath = join(root, 'exported.json');
    const exported = await service.exportTheme({ filePath: exportPath });
    assert.equal(exported.exported, true);
    const exportedParsed = parseAndValidateCustomThemeJson(readFileSync(exportPath, 'utf8'));
    assert.equal(exportedParsed.ok, true);
    assert.equal(exportedParsed.issues.filter((i) => i.severity === 'error').length, 0);

    // Font, chatWidth, and vibrancy updates & injection rejection
    service.update({
      expectedVersion: service.getPreference().version,
      patch: {
        interfaceFont: 'Inter',
        codeFont: 'JetBrains Mono',
        chatWidth: 'wide',
        sidebarVibrancy: true,
      },
    });
    const styled = service.getBootstrapSnapshot({ dark: false, highContrast: false, reducedMotion: false });
    assert.match(styled.tokens['--font-sans'], /^"Inter", /);
    assert.match(styled.tokens['--font-mono'], /^"JetBrains Mono", /);
    assert.equal(styled.tokens['--workspace-measure'], '880px');
    assert.equal(styled.tokens['--prose-measure'], '720px');
    assert.equal(styled.preference.sidebarVibrancy, true);
    assert.equal('chatStyle' in styled.preference, false);
    assert.equal(styled.tokens['--motion-instant'], '80ms');
    assert.equal(styled.tokens['--motion-fast'], '150ms');
    assert.equal(styled.tokens['--motion-base'], '220ms');
    assert.equal(styled.tokens['--motion-enter'], '260ms');
    assert.equal(styled.tokens['--motion-exit'], '140ms');
    assert.equal(styled.tokens['--ease-out'], 'cubic-bezier(0.16, 1, 0.3, 1)');

    // Legacy persisted chatStyle keys on disk are silently ignored on reload
    const persistedPath = join(workspaceRoot, 'appearance.json');
    const persistedWithLegacy = { ...JSON.parse(readFileSync(persistedPath, 'utf8')), chatStyle: 'bubble' };
    writeFileSync(persistedPath, JSON.stringify(persistedWithLegacy, null, 2));
    const reloaded = createAppearanceService(workspaceRoot, root, { watchFiles: false });
    assert.equal('chatStyle' in reloaded.getPreference(), false);
    assert.equal(reloaded.getPreference().chatWidth, 'wide');
    reloaded.close();

    const reduced = service.getBootstrapSnapshot({ dark: false, highContrast: false, reducedMotion: true });
    assert.equal(reduced.tokens['--motion-instant'], '0ms');
    assert.equal(reduced.tokens['--motion-base'], '0ms');
    assert.equal(reduced.tokens['--motion-enter'], '0ms');

    assert.throws(
      () =>
        service.update({
          expectedVersion: service.getPreference().version,
          patch: { interfaceFont: 'Inter; color: red' },
        }),
      (error: unknown) => (error as { code?: string })?.code === 'INVALID_FIELD',
    );

    // Deleting active custom theme falls back cleanly to Stone
    service.update({ expectedVersion: service.getPreference().version, patch: { themeId: 'custom:soft-low' } });
    const afterDelete = service.deleteCustomTheme({ themeId: 'custom:soft-low' });
    assert.equal(afterDelete.preference.themeId, 'stone');
    assert.equal(existsSync(join(workspaceRoot, 'themes', 'soft-low.json')), false);

    // Installed font catalog entries are always CSS-safe
    const fonts = listInstalledFonts();
    assert.ok(fonts.interfaceFonts.length > 0);
    assert.ok(fonts.codeFonts.length > 0);
    assert.ok(fonts.interfaceFonts.every(isSafeFontFamily));
    assert.ok(fonts.codeFonts.every(isSafeFontFamily));

    service.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('MCP Apps and Google A2UI theme bridge enforces allow-list, CSS safety, and host-owned color roles', () => {
  const darkSlate = resolveAppearanceTokens(
    { ...DEFAULT_APPEARANCE_PREFERENCE, mode: 'dark', themeId: 'slate', accent: 'cobalt' },
    { dark: true, highContrast: false, reducedMotion: false },
  );

  // MCP Apps 2026-01-26 hostContext & JSON-RPC notification
  const hostCtx = buildMcpAppHostContextTheme(darkSlate);
  assert.equal(hostCtx.theme, 'dark');
  assert.equal(hostCtx.colorScheme, 'dark');
  assert.equal(hostCtx.styles.variables['--color-background-primary'], '#0f1318');
  assert.equal(hostCtx.styles.variables['--color-accent'], '#7eb6ff');
  assert.equal(hostCtx.styles.variables['--color-status-danger'], '#ff817a');

  const notification = buildMcpAppThemeNotification(darkSlate);
  assert.equal(notification.jsonrpc, '2.0');
  assert.equal(notification.method, 'ui/notifications/host-context-changed');

  const frameCss = buildSandboxedFrameThemeCss(darkSlate);
  assert.match(frameCss, /^:root\{color-scheme:dark;/);
  assert.ok(frameCss.includes('--color-background-primary:#0f1318'));

  // CSS injection guard
  assert.equal(isSafeThemeCssValue('#0f1318'), true);
  assert.equal(isSafeThemeCssValue('#fff}</style><script>alert(1)</script>'), false);
  assert.equal(isSafeThemeCssValue('red; background:url(evil)'), false);

  // Google A2UI color roles strictly reject raw colors and custom backgrounds
  const dangerRole = resolveA2UiColorRole('danger', darkSlate);
  assert.deepEqual(dangerRole, { cssVar: 'var(--status-danger-fg)', value: '#ffb2ad' });
  assert.equal(resolveA2UiColorRole('#ff0000', darkSlate), null);
  assert.equal(resolveA2UiColorRole('rgb(255, 0, 0)', darkSlate), null);

  const sanitized = sanitizeA2UiVisualProps({
    title: 'Weekly KPI',
    backgroundColor: '#ff00ff',
    borderColor: '#00ff00',
    color: '#ffffff',
    style: { background: 'red' },
    colorRole: 'success',
    tone: '#123456',
  });
  assert.deepEqual(sanitized, { title: 'Weekly KPI', colorRole: 'success' });
});
