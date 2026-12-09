/**
 * Shared contracts for OS-level System Permissions (macOS TCC, Notifications,
 * Disk Access, Automation, and cross-platform fallbacks) and runtime OS permission
 * error context surfaced across Desktop and Mobile.
 */

export type SystemPermissionId =
  | 'notifications'
  | 'localNetwork'
  | 'loginItems'
  | 'calendar'
  | 'reminders'
  | 'contacts'
  | 'automationNotes'
  | 'automationMail'
  | 'automationMessages'
  | 'automationSafari'
  | 'fullDiskAccess'
  | 'folderDesktop'
  | 'folderDocuments'
  | 'folderDownloads'
  | 'screenRecording'
  | 'accessibility'
  | 'microphone';

export type SystemPermissionGroup = 'essentials' | 'apple_apps' | 'files_disk' | 'desktop_voice';

export type SystemPermissionStatus =
  | 'granted'
  | 'denied'
  | 'not-determined'
  | 'not-checked'
  | 'target-not-running'
  | 'provisional'
  | 'write-only'
  | 'restricted'
  | 'unsupported';

export type SystemPermissionActionMode = 'prompt' | 'settings_only' | 'prompt_on_demand';

export type SystemPermissionSettingsArea =
  | 'notifications'
  | 'localNetwork'
  | 'loginItems'
  | 'calendar'
  | 'reminders'
  | 'contacts'
  | 'automation'
  | 'fullDiskAccess'
  | 'filesAndFolders'
  | 'screen'
  | 'accessibility'
  | 'microphone';

export interface SystemPermissionItem {
  id: SystemPermissionId;
  group: SystemPermissionGroup;
  status: SystemPermissionStatus;
  actionMode: SystemPermissionActionMode;
  settingsArea: SystemPermissionSettingsArea;
  /** True when the underlying TideHand capability is currently enabled but lacks OS permission. */
  attentionNeeded?: boolean;
  /** True when granting the permission on macOS commonly requires restarting the app. */
  restartRequired?: boolean;
  /** True when Reveal in Finder helps the user drag TideHand into macOS System Settings. */
  supportsRevealApp?: boolean;
  /** Target macOS bundle identifier for Apple Events automation entries. */
  targetBundleId?: string;
  /** Secondary Automation status for dual-path items (e.g., Calendar = EventKit + Automation). */
  automationStatus?: SystemPermissionStatus;
}

export interface SystemPermissionsSnapshot {
  platform: 'darwin' | 'win32' | 'linux' | 'other';
  nativeBridgeAvailable: boolean;
  checkedAt: number;
  items: SystemPermissionItem[];
  attentionCount: number;
}

export interface OsPermissionErrorContext {
  permissionId: SystemPermissionId | 'automation';
  settingsArea: SystemPermissionSettingsArea;
  status?: 'denied' | 'not-determined' | 'unknown';
  targetApp?: string;
  targetBundleId?: string;
}

export const SYSTEM_PERMISSION_SETTINGS_AREAS: ReadonlySet<SystemPermissionSettingsArea> = new Set([
  'notifications',
  'localNetwork',
  'loginItems',
  'calendar',
  'reminders',
  'contacts',
  'automation',
  'fullDiskAccess',
  'filesAndFolders',
  'screen',
  'accessibility',
  'microphone',
]);

export function isSystemPermissionSettingsArea(value: unknown): value is SystemPermissionSettingsArea {
  return typeof value === 'string' && SYSTEM_PERMISSION_SETTINGS_AREAS.has(value as SystemPermissionSettingsArea);
}
