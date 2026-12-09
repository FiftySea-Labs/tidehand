import type { Data, Handlers } from '../../../shared/host';
import type { RuntimesInventoryResponse } from '../../../shared/model-runtimes';
import type { UsageDashboardDto } from '../../../shared/usage';
import { createLogger } from '../../diagnostics/logger';
import { createSettingsOverviewService } from '../settings-overview';

export interface HostSettingsOverviewBridgeDeps {
  models: { handlers: Handlers };
  channels: { handlers: Handlers };
  domains: { handlers: Handlers };
  remoteService: { handlers: Handlers };
  updates: { handlers: Handlers };
  settings: { handlers: Handlers };
  scheduler: { handlers: Handlers };
  usage: { handlers: Handlers };
  getSystemPermissions: () => Promise<{ attentionCount?: number } | undefined>;
  appVersion: string;
  gitCommit?: string;
}

/**
 * Wires host domain handler readers into `createSettingsOverviewService`.
 */
export function createHostSettingsOverviewBridge(deps: HostSettingsOverviewBridgeDeps) {
  const overviewLogger = createLogger('settings-overview');
  return createSettingsOverviewService({
    getModelsDirectory: () => deps.models.handlers['models.list']?.({}) as Data | undefined,
    getRuntimesInventory: async () =>
      (await deps.models.handlers['models.runtimesInventory']?.({ checkUpdates: false })) as
        | RuntimesInventoryResponse
        | undefined,
    getChannels: () => deps.channels.handlers['channels.list']?.({}) as Data[] | undefined,
    getWebhooks: () => deps.domains.handlers['webhooks.list']?.({}) as Data[] | undefined,
    getRemoteState: async () => (await deps.remoteService.handlers['remote.getState']?.({})) as Data | undefined,
    getMcpServers: () => deps.domains.handlers['tools.list']?.({}) as Data[] | undefined,
    getSkills: () => deps.domains.handlers['skills.list']?.({}) as Data[] | undefined,
    getApprovalRules: () => deps.domains.handlers['approvalRules.list']?.({}) as Data[] | undefined,
    getBrowserSettings: () => deps.domains.handlers['browser.settings']?.({}) as Data | undefined,
    getComputerUseSettings: () => deps.domains.handlers['computer.settings']?.({}) as Data | undefined,
    getUpdatesState: () => deps.updates.handlers['updates.getState']?.({}) as Data | undefined,
    getDesktopSettings: () => deps.settings.handlers['settings.get']?.({}) as Data | undefined,
    getSystemPermissions: deps.getSystemPermissions,
    getBots: () => deps.domains.handlers['bots.list']?.({}) as Data[] | undefined,
    getGroupChats: () => deps.domains.handlers['groupChats.list']?.({}) as Data[] | undefined,
    getFlows: () => deps.domains.handlers['flows.list']?.({}) as Data[] | undefined,
    getSchedules: () => deps.scheduler.handlers['schedules.list']?.({}) as Data | undefined,
    getUsage7d: async () =>
      (await deps.usage.handlers['usage.dashboard']?.({
        range: '7d',
        metric: 'tokens',
        groupBy: 'model',
        limit: 0,
        offset: 0,
      })) as UsageDashboardDto | undefined,
    getAppVersion: () => ({
      version: deps.appVersion,
      gitCommit: deps.gitCommit,
    }),
    onWarn: (domain, error) => {
      overviewLogger.warn(`Settings overview domain failed: ${domain}`, {
        domain,
        message: error instanceof Error ? error.message : String(error),
      });
    },
  });
}
