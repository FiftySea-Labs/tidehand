/**
 * Single source of truth for desktop IPC actions that always execute against
 * the local client process regardless of the active remote host.
 *
 * Shared by:
 * - Main-process `HostRouter` (`src/main/desktop/host-router.ts`) for routing.
 * - Renderer `createHostQuery` (`src/renderer/app/host.ts`) so client-local
 *   control-plane and settings queries remain pinned to the `'local'` scope
 *   and never invalidate or oscillate when `queryCacheHostScope` switches.
 */

export const LOCAL_ALWAYS_PREFIXES = [
  'appLock.',
  'appearance.',
  'updates.',
  'diagnostics.',
  'telemetry.',
  'dictation.',
  'speech.',
  'settings.',
  'shortcuts.',
  'overlay.',
  'systemPermissions.',
  'loginItem.',
  'artifactSandbox.',
  'shareImage.',
] as const;

/**
 * Actions under `LOCAL_ALWAYS_PREFIXES` that belong to the active Host's
 * runs/workspace and must never silently query the local client Mac when
 * connected to a remote Host.
 */
export const LOCAL_PREFIX_REMOTE_EXCLUSIONS: ReadonlySet<string> = new Set([
  'diagnostics.queryRunLogs',
  'settings.getOverview',
  'settings.getQuietHours',
  'settings.setQuietHours',
  'artifactSandbox.registerProjectFile',
  'artifactSandbox.registerWorkspaceFile',
]);

export const LOCAL_ALWAYS_ACTIONS: ReadonlySet<string> = new Set([
  'mcpApps.registerView',
  'mcpApps.openLink',
  'previewProtocol.registerDataUrl',
  'links.open',
  'apps.openDocs',
  'apps.openMacAutomation',
  'apps.openMacPrivacy',
  'models.openProviderDocs',
  // Local Host Remote Access settings stay bound to this machine's Host server.
  'remote.getState',
  'remote.setEnabled',
  'remote.setHostName',
  'remote.setKeepAwake',
  'remote.setAllowPrivilegeElevation',
  'remote.setRelayMode',
  'remote.stopRelayMigrationBridge',
  'remote.setRelayProxyMode',
  'remote.setDirectAccess',
  'remote.setRelayEnv',
  'remote.probeRelay',
  'remote.startLocalRelay',
  'remote.stopLocalRelay',
  'remote.setPushDeliveryMode',
  'remote.setPushNotificationLevel',
  'remote.testPush',
  'remote.startPairing',
  'remote.cancelPairing',
  'remote.decidePairing',
  'remote.revokeDevice',
  'remote.setDeviceEnabled',
  'remote.renameDevice',
  'remote.disconnectAll',
  'remote.listAuditLogs',
  'remote.listLocalAclTargets',
  'remote.listPrincipals',
  'remote.savePrincipal',
  'remote.deletePrincipal',
  'remote.assignDevicePrincipal',
]);

/**
 * Returns true when `HostRouter` must always dispatch `action` to the local
 * DesktopHost rather than forwarding it to the active remote Host.
 */
export function isLocalAlwaysHostAction(action: string): boolean {
  if (LOCAL_PREFIX_REMOTE_EXCLUSIONS.has(action)) return false;
  if (LOCAL_ALWAYS_ACTIONS.has(action)) return true;
  return LOCAL_ALWAYS_PREFIXES.some((prefix) => action.startsWith(prefix));
}

/**
 * Returns true for renderer queries whose responses are always client-local
 * (never partitioned by the active remote host). These queries stay pinned to
 * the `'local'` scope so host transitions never drop or oscillate their state.
 */
export function isClientLocalQueryAction(action: string): boolean {
  if (action.startsWith('remoteClients.') || action.startsWith('desktop.')) return true;
  return isLocalAlwaysHostAction(action);
}
