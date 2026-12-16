/**
 * Deny-by-default scope allowlist for exported diagnostic bundles.
 *
 * Unknown scopes or user-content-bearing scopes are dropped during bundle export
 * even if they were logged locally for developer debugging.
 */

const ALLOWED_ROOT_SCOPES: readonly string[] = [
  // Process lifecycle, startup, crash autopsy, and IPC shell
  'lifecycle',
  'startup-diagnostics',
  'diagnostics',
  'process',
  'ipc',
  'storage',
  'settings',
  'settings-overview',
  'appearance',
  'notifications',
  'schedules',
  'usage',
  'remote',
  'r:error-boundary',
  'r:section-error-boundary',
  'r:app',
  'r:diagnostics',
  // Runtime, model routing, protocol diagnostics, MCP, and tool execution metadata
  'runtime',
  'models',
  'mcp',
  'tools',
  'browser',
  'cua',
  'dictation',
  'channels',
  'child',
];

const DENIED_SUB_SCOPES: readonly string[] = [
  'dictation:transcript',
  'channels:body',
  'channels:message',
  'search:query',
  'tools:raw-output',
  'models:prompt-body',
  'models:raw-wire',
  'r:console',
];

function normalizeScope(scope: string): string {
  return scope.trim().toLowerCase().replace(/:/g, '/');
}

function isUnderRoot(normalizedScope: string, normalizedRoot: string): boolean {
  return normalizedScope === normalizedRoot || normalizedScope.startsWith(`${normalizedRoot}/`);
}

export function isScopeExportAllowed(scope: string): boolean {
  if (!scope) return false;
  const norm = normalizeScope(scope);
  for (const denied of DENIED_SUB_SCOPES) {
    if (isUnderRoot(norm, normalizeScope(denied))) return false;
  }
  for (const root of ALLOWED_ROOT_SCOPES) {
    if (isUnderRoot(norm, normalizeScope(root))) return true;
  }
  return false;
}

export const EXPORT_EXCLUDED_SUMMARY: readonly string[] = [
  'Conversation messages and assistant replies',
  'User workspace source files and attachments',
  'BOT confirmed memories and memory review drafts',
  'API keys, OAuth tokens, channel secrets, and keychain material',
  'Raw SQLite database files and local-only protocol wire dumps',
];
