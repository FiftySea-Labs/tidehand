/**
 * Shared build version & Git commit formatting and compile-time constant helpers.
 * Zero Node/Electron dependencies so main, renderer, headless server, and tests share one contract.
 */

declare const __TIDEHAND_APP_VERSION__: string | undefined;
declare const __TIDEHAND_GIT_COMMIT__: string | undefined;

export const UNKNOWN_GIT_COMMIT = 'unknown';

/**
 * Normalizes a raw git commit string into a 7-char lowercase short hash
 * (or a safe sanitized label up to 16 chars for non-hex values).
 */
export function normalizeGitCommit(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  if (lower === 'unknown' || lower === 'none' || lower === 'n/a') return undefined;
  if (/^[0-9a-f]{7,40}$/.test(lower)) {
    return lower.slice(0, 7);
  }
  const safe = trimmed.replace(/[^0-9A-Za-z._-]/g, '').slice(0, 16);
  return safe || undefined;
}

/** Returns the compile-time injected app version when built with Vite, if available. */
export function getInjectedAppVersion(): string | undefined {
  if (typeof __TIDEHAND_APP_VERSION__ !== 'string') return undefined;
  const trimmed = __TIDEHAND_APP_VERSION__.trim();
  return trimmed || undefined;
}

/** Returns the compile-time injected short git commit when built with Vite, if available. */
export function getInjectedGitCommit(): string | undefined {
  if (typeof __TIDEHAND_GIT_COMMIT__ !== 'string') return undefined;
  return normalizeGitCommit(__TIDEHAND_GIT_COMMIT__);
}

/** Formats a semantic version with a single leading `v` prefix (e.g. `0.1.0` -> `v0.1.0`). */
export function formatAppVersion(version: string): string {
  const trimmed = version.trim();
  if (!trimmed) return 'v0.0.0';
  return /^v/i.test(trimmed) ? `v${trimmed.slice(1)}` : `v${trimmed}`;
}

/**
 * Formats a concise human-readable build label combining version, optional native build number,
 * and optional short git commit (e.g. `v0.1.0 (5a08aab)` or `v0.1.0 (11) · 5a08aab`).
 */
export function formatVersionWithCommit(input: {
  appVersion: string;
  gitCommit?: string | null;
  buildNumber?: string | number | null;
}): string {
  const versionText = formatAppVersion(input.appVersion);
  const buildText =
    input.buildNumber !== undefined && input.buildNumber !== null && String(input.buildNumber).trim()
      ? String(input.buildNumber).trim()
      : undefined;
  const commitText = normalizeGitCommit(input.gitCommit);

  if (buildText && commitText) {
    return `${versionText} (${buildText}) · ${commitText}`;
  }
  if (buildText) {
    return `${versionText} (${buildText})`;
  }
  if (commitText) {
    return `${versionText} (${commitText})`;
  }
  return versionText;
}
