/**
 * Host theme bridge for P1 open-source rich interactive standards:
 * 1. MCP Apps (`@modelcontextprotocol/ext-apps` 2026-01-26 specification):
 *    allow-listed `hostContext.styles.variables` + explicit `color-scheme` + CSS injection guard.
 * 2. Google A2UI declarative cards:
 *    strict host-owned semantic color role mapping (ignoring raw color literals from models).
 */

import type { AppearanceBootstrapSnapshot, ColorScheme } from '../../shared/appearance';

export const MCP_APP_HOST_CONTEXT_CHANGED_METHOD = 'ui/notifications/host-context-changed' as const;

/**
 * Fail-closed CSS value sanitizer preventing `<style>` or rule breakouts inside sandboxed frames.
 */
export function isSafeThemeCssValue(value: string): boolean {
  return value.length > 0 && value.length <= 256 && !/[<>{}@;\\]/.test(value);
}

/**
 * Allow-listed mapping from standard MCP Apps 2026-01-26 CSS variables to TideHand semantic tokens.
 */
const MCP_APP_VARIABLE_MAP: ReadonlyArray<readonly [string, string]> = [
  ['--color-background-primary', '--surface'],
  ['--color-background-secondary', '--quiet'],
  ['--color-background-tertiary', '--sidebar'],
  ['--color-surface-elevated', '--raised'],
  ['--color-text-primary', '--text'],
  ['--color-text-secondary', '--text-secondary'],
  ['--color-text-muted', '--muted'],
  ['--color-border-primary', '--line'],
  ['--color-border-strong', '--field-line'],
  ['--color-accent', '--accent'],
  ['--color-accent-background', '--action'],
  ['--color-accent-foreground', '--on-action'],
  ['--color-status-success', '--status-success'],
  ['--color-status-warning', '--status-warning'],
  ['--color-status-danger', '--status-danger'],
  ['--color-status-info', '--status-info'],
  ['--color-code-background', '--code-bg'],
  ['--color-code-text', '--code-text'],
  ['--chart-1', '--chart-1'],
  ['--chart-2', '--chart-2'],
  ['--chart-3', '--chart-3'],
  ['--chart-4', '--chart-4'],
  ['--chart-5', '--chart-5'],
  ['--chart-6', '--chart-6'],
  ['--font-sans', '--font-sans'],
  ['--font-mono', '--font-mono'],
];

export interface McpAppHostContextTheme {
  theme: ColorScheme;
  colorScheme: ColorScheme;
  styles: {
    variables: Record<string, string>;
  };
}

export function buildMcpAppHostContextTheme(snapshot: AppearanceBootstrapSnapshot): McpAppHostContextTheme {
  const variables: Record<string, string> = {};
  for (const [guestVar, hostToken] of MCP_APP_VARIABLE_MAP) {
    const value = snapshot.tokens[hostToken];
    if (typeof value === 'string' && isSafeThemeCssValue(value)) {
      variables[guestVar] = value;
    }
  }
  variables['--border-radius-md'] = '12px';
  variables['--border-radius-lg'] = '18px';

  return {
    theme: snapshot.resolvedScheme,
    colorScheme: snapshot.resolvedScheme,
    styles: { variables },
  };
}

export function buildMcpAppThemeNotification(snapshot: AppearanceBootstrapSnapshot): {
  jsonrpc: '2.0';
  method: typeof MCP_APP_HOST_CONTEXT_CHANGED_METHOD;
  params: McpAppHostContextTheme;
} {
  return {
    jsonrpc: '2.0',
    method: MCP_APP_HOST_CONTEXT_CHANGED_METHOD,
    params: buildMcpAppHostContextTheme(snapshot),
  };
}

/**
 * Generates a safe baseline stylesheet for sandboxed iframe documents so their canvas
 * matches the host color-scheme (preventing opaque white flashes in dark mode).
 */
export function buildSandboxedFrameThemeCss(snapshot: AppearanceBootstrapSnapshot): string {
  const ctx = buildMcpAppHostContextTheme(snapshot);
  const declarations = [`color-scheme:${ctx.colorScheme}`];
  for (const [key, value] of Object.entries(ctx.styles.variables)) {
    if (!/^--[a-z0-9-]+$/i.test(key) || !isSafeThemeCssValue(value)) continue;
    declarations.push(`${key}:${value}`);
  }
  return `:root{${declarations.join(';')};}body{margin:0;background:transparent;color:var(--color-text-primary);font-family:var(--font-sans);}`;
}

/**
 * Allow-listed CSS token mapping for TideHand HTML Artifact previews (`tidehand-artifact://`),
 * exposing calm `--th-*` tokens alongside `--color-*` aliases synchronized with all host presets.
 */
const HTML_ARTIFACT_VARIABLE_MAP: ReadonlyArray<readonly [string, string]> = [
  ['--th-bg', '--surface'],
  ['--th-surface', '--raised'],
  ['--th-quiet', '--quiet'],
  ['--th-fg', '--text'],
  ['--th-fg-secondary', '--text-secondary'],
  ['--th-muted', '--muted'],
  ['--th-border', '--line'],
  ['--th-border-strong', '--field-line'],
  ['--th-accent', '--accent'],
  ['--th-action', '--action'],
  ['--th-on-action', '--on-action'],
  ['--th-danger', '--status-danger'],
  ['--th-warning', '--status-warning'],
  ['--th-success', '--status-success'],
  ['--th-info', '--status-info'],
  ['--th-font-sans', '--font-sans'],
  ['--th-font-mono', '--font-mono'],
  ['--th-radius', '--radius-row'],
];

export interface HtmlArtifactThemePayload {
  colorScheme: ColorScheme;
  variables: Record<string, string>;
}

export function buildHtmlArtifactThemePayload(snapshot: AppearanceBootstrapSnapshot): HtmlArtifactThemePayload {
  const mcpTheme = buildMcpAppHostContextTheme(snapshot);
  const variables: Record<string, string> = { ...mcpTheme.styles.variables };
  for (const [guestVar, hostToken] of HTML_ARTIFACT_VARIABLE_MAP) {
    const value = snapshot.tokens[hostToken];
    if (typeof value === 'string' && isSafeThemeCssValue(value)) {
      variables[guestVar] = value;
    }
  }
  return {
    colorScheme: snapshot.resolvedScheme,
    variables,
  };
}

export function buildHtmlArtifactThemeCss(snapshot: AppearanceBootstrapSnapshot): string {
  const payload = buildHtmlArtifactThemePayload(snapshot);
  const declarations = [`color-scheme:${payload.colorScheme}`];
  for (const [key, value] of Object.entries(payload.variables)) {
    if (!/^--[a-z0-9-]+$/i.test(key) || !isSafeThemeCssValue(value)) continue;
    declarations.push(`${key}:${value}`);
  }
  return `:root{${declarations.join(';')};}body{background:var(--th-bg);color:var(--th-fg);font-family:var(--th-font-sans);}`;
}

/**
 * Google A2UI host-owned color roles.
 * Arbitrary hex/rgb values, custom backgrounds, and raw border colors are rejected
 * so model-generated declarative cards remain readable across every TideHand theme.
 */
export const A2UI_COLOR_ROLES = [
  'primary',
  'secondary',
  'muted',
  'accent',
  'success',
  'warning',
  'danger',
  'info',
  'chart-1',
  'chart-2',
  'chart-3',
  'chart-4',
  'chart-5',
  'chart-6',
] as const;

export type A2UiColorRole = (typeof A2UI_COLOR_ROLES)[number];

const A2UI_ROLE_TO_TOKEN: Record<A2UiColorRole, string> = {
  primary: '--text',
  secondary: '--text-secondary',
  muted: '--muted',
  accent: '--accent',
  success: '--status-success-fg',
  warning: '--status-warning-fg',
  danger: '--status-danger-fg',
  info: '--status-info-fg',
  'chart-1': '--chart-1',
  'chart-2': '--chart-2',
  'chart-3': '--chart-3',
  'chart-4': '--chart-4',
  'chart-5': '--chart-5',
  'chart-6': '--chart-6',
};

export function isA2UiColorRole(value: unknown): value is A2UiColorRole {
  return typeof value === 'string' && value in A2UI_ROLE_TO_TOKEN;
}

export function resolveA2UiColorRole(
  rawRole: unknown,
  snapshot: AppearanceBootstrapSnapshot,
): { cssVar: string; value: string } | null {
  if (!isA2UiColorRole(rawRole)) return null;
  const token = A2UI_ROLE_TO_TOKEN[rawRole];
  const value = snapshot.tokens[token];
  if (!value) return null;
  return { cssVar: `var(${token})`, value };
}

/**
 * Strips disallowed raw style fields from an incoming A2UI component prop bag so
 * backgrounds and borders stay governed by the TideHand host theme.
 */
export function sanitizeA2UiVisualProps(props: Record<string, unknown>): Record<string, unknown> {
  const forbidden = new Set(['backgroundColor', 'borderColor', 'color', 'background', 'style']);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(props)) {
    if (forbidden.has(key)) continue;
    if (key === 'tone' || key === 'colorRole') {
      if (isA2UiColorRole(value)) out[key] = value;
      continue;
    }
    out[key] = value;
  }
  return out;
}
