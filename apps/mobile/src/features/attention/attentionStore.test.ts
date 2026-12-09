import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveMobileTheme } from '../../theme/tokens';
import { buildMobileArtifactThemeCss, buildSandboxedArtifactHtml } from './attentionStore';

test('buildMobileArtifactThemeCss exports --th-* host theme variables', () => {
  const theme = resolveMobileTheme({
    mode: 'light',
    systemScheme: 'light',
    presetId: 'stone',
    accent: 'coral',
    fontSize: 'default',
  });
  const css = buildMobileArtifactThemeCss(theme);
  assert.ok(css.includes('color-scheme:light'));
  assert.ok(css.includes('--th-bg:'));
  assert.ok(css.includes('--th-surface:'));
  assert.ok(css.includes('--th-fg:'));
  assert.ok(css.includes('--th-accent:'));
});

test('buildSandboxedArtifactHtml enforces zero-egress CSP and injects theme + resize bridge when enabled', () => {
  const theme = resolveMobileTheme({
    mode: 'dark',
    systemScheme: 'dark',
    presetId: 'stone',
    accent: 'coral',
    fontSize: 'default',
  });
  const themeCss = buildMobileArtifactThemeCss(theme);
  const raw = '<svg viewBox="0 0 40 40"><circle cx="20" cy="20" r="15"/></svg>';
  const html = buildSandboxedArtifactHtml(raw, { themeCss, enableResizeBridge: true });

  assert.ok(html.includes("default-src 'none'"));
  assert.ok(html.includes("connect-src 'none'"));
  assert.ok(html.includes('color-scheme:dark'));
  assert.ok(html.includes("type: 'artifact/resize'"));
  assert.ok(html.includes('<circle cx="20" cy="20" r="15"/>'));
});
