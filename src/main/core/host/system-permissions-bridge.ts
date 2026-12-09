import { HostError, type Data, type Handlers } from '../../../shared/host';
import {
  isSystemPermissionSettingsArea,
  type SystemPermissionId,
  type SystemPermissionSettingsArea,
} from '../../../shared/system-permissions';
import type { TccGuardHooks } from '../../domains/tools/tcc-guard';
import {
  createSystemPermissionsService,
  type SystemPermissionsService,
} from '../../platform/system-permissions/service';
import type { ChannelCapableDomains, CoreHostPlatformHooks } from '../host';
import type { createCoreSettings } from '../settings';
import type { createRemotePushService } from '../../remote';

const ALLOWED_PERMISSION_IDS: ReadonlySet<SystemPermissionId> = new Set([
  'notifications',
  'localNetwork',
  'loginItems',
  'calendar',
  'reminders',
  'contacts',
  'automationNotes',
  'automationMail',
  'automationMessages',
  'automationSafari',
  'fullDiskAccess',
  'folderDesktop',
  'folderDocuments',
  'folderDownloads',
  'screenRecording',
  'accessibility',
  'microphone',
]);

export interface HostSystemPermissionsBridgeDeps {
  platform: CoreHostPlatformHooks;
  domains: ChannelCapableDomains;
  getSettings: () => ReturnType<typeof createCoreSettings> | undefined;
  getRemotePush: () => ReturnType<typeof createRemotePushService> | undefined;
  getRemoteState?: () => { enabled?: boolean; relayMode?: string } | undefined;
  getLoginItemStatus?: () => { supported: boolean; enabled: boolean; requiresApproval?: boolean } | undefined;
  isWindowFocused?: () => boolean;
}

/**
 * Host-level bridge exposing unified `systemPermissions.*` RPC handlers and
 * runtime three-layer TCC guard hooks (pre-flight gate, stall watchdog, Dock bounce,
 * and sealed mobile push alerts when a Mac system dialog blocks a run).
 */
export function createHostSystemPermissionsBridge(deps: HostSystemPermissionsBridgeDeps): {
  service: SystemPermissionsService;
  handlers: Handlers;
  tccGuard: TccGuardHooks;
} {
  const { platform, domains, getSettings, getRemotePush, getRemoteState, getLoginItemStatus, isWindowFocused } = deps;

  const service = createSystemPermissionsService({
    probeMacPermissions: platform.probeMacPermissions,
    probeMicPermission: platform.probeMicPermission,
    requestMicPermission: platform.requestMicPermission,
    openExternalUrl: platform.openExternalUrl,
    showItemInFolder: platform.showItemInFolder,
    triggerWelcomeNotification: () => {
      try {
        const res = getSettings()?.handlers['settings.testNotification']?.({}) as { shown?: boolean } | undefined;
        return res?.shown === true;
      } catch {
        // Non-fatal when desktop notifications are unavailable in headless tests.
        return false;
      }
    },
    getLoginItemStatus,
    getCapabilityFlags: () => {
      let computerUseEnabled = false;
      let appleAppsConnected = false;
      let notificationsEnabled = false;
      let remoteDirectEnabled = false;
      try {
        const cua = domains.handlers['computer.settings']?.({}) as { enabled?: boolean } | undefined;
        computerUseEnabled = cua?.enabled === true;
      } catch {
        // Ignore unavailable domain in partial test harnesses.
      }
      try {
        const servers = domains.handlers['tools.list']?.({}) as
          | Array<{ enabled?: boolean; name?: string; command?: string; args?: string[] }>
          | undefined;
        appleAppsConnected = Boolean(
          servers?.some((server) => {
            if (!server.enabled) return false;
            const hay = `${server.name ?? ''} ${server.command ?? ''} ${(server.args ?? []).join(' ')}`.toLowerCase();
            return hay.includes('mcp-icloud') || hay.includes('apple-apps') || hay.includes('apple apps');
          }),
        );
      } catch {
        // Ignore unavailable MCP list in partial test harnesses.
      }
      try {
        const desktop = getSettings()?.handlers['settings.get']?.({}) as
          | { notifications?: { approval?: boolean; completion?: boolean; failure?: boolean } }
          | undefined;
        const n = desktop?.notifications;
        notificationsEnabled = Boolean(n?.approval || n?.completion || n?.failure);
      } catch {
        // Ignore settings read failure during early startup.
      }
      try {
        const remote = getRemoteState?.();
        remoteDirectEnabled = Boolean(remote?.enabled && remote.relayMode !== 'relay_only');
      } catch {
        // Ignore remote state read failure during early startup.
      }
      return { computerUseEnabled, appleAppsConnected, notificationsEnabled, remoteDirectEnabled };
    },
  });

  const handlers: Handlers = {
    'systemPermissions.getSnapshot': async (input: Data) => service.getSnapshot({ fresh: input.fresh === true }),

    'systemPermissions.request': async (input: Data) => {
      const id = typeof input.id === 'string' ? (input.id.trim() as SystemPermissionId) : undefined;
      if (!id || !ALLOWED_PERMISSION_IDS.has(id)) {
        throw new HostError('INVALID_FIELD', { field: 'id' });
      }
      return service.requestPermission(id);
    },

    'systemPermissions.openSettings': async (input: Data) => {
      const area = typeof input.area === 'string' ? input.area.trim() : '';
      if (!isSystemPermissionSettingsArea(area)) {
        throw new HostError('INVALID_FIELD', { field: 'area' });
      }
      return service.openSettings(area as SystemPermissionSettingsArea);
    },

    'systemPermissions.revealApp': () => service.revealAppInFinder(),
  };

  const tccGuard: TccGuardHooks = {
    systemPermissions: service,
    isDesktopWindowFocused: isWindowFocused,
    notifyMacAttention: platform.notifyMacAttention,
    onTccStallAlert: ({ run, requirement }) => {
      const target = requirement.targetApp ?? requirement.permissionId;
      const push = getRemotePush();
      if (!push) return;
      void push
        .onRunSettled({
          runId: `tcc-wait:${run.id}:${Date.now()}`,
          sessionId: run.request.target.sessionId,
          groupChatId: run.request.target.groupChatId,
          entityName: 'TideHand Mac',
          status: 'failed',
          summary: `Waiting for macOS ${target} permission dialog on your Mac. Check your Mac screen to allow.`,
          urgent: true,
        })
        .catch(() => {
          // Best-effort remote notification when a macOS TCC sheet blocks execution.
        });
    },
  };

  return { service, handlers, tccGuard };
}
