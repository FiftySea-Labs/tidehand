import { defineMessages } from '../../../message';
import { enMobileBase } from './base';
import { enMobileBots } from './bots';
import { enMobileDemo } from './demo';
import { enMobileFlows } from './flows';
import { enMobileInbox } from './inbox';
import { enMobileLibrary } from './library';
import { enMobileMedia } from './media';
import { enMobileOnboarding } from './onboarding';
import { enMobilePair } from './pair';
import { enMobileProjects } from './projects';
import { enMobileRuns } from './runs';
import { enMobileSettings } from './settings';
import { enMobileWorkspace } from './workspace';

export const enMobileCore = defineMessages('mobile', {
  'mobile.tabs.bots': 'BOT',
  'mobile.tabs.flows': 'Flows',
  'mobile.tabs.inbox': 'Attention',
  'mobile.tabs.settings': 'Settings',
  'mobile.avatarColor.coral': 'Coral',
  'mobile.avatarColor.cobalt': 'Cobalt',
  'mobile.avatarColor.sage': 'Sage',
  'mobile.avatarColor.forest': 'Sage',
  'mobile.avatarColor.amber': 'Amber',
  'mobile.avatarColor.violet': 'Violet',
  'mobile.avatarColor.teal': 'Teal',
  'mobile.avatarColor.rose': 'Rose',
  'mobile.avatarColor.ink': 'Ink',
  'mobile.avatarColor.graphite': 'Ink',
  'mobile.effort.default': 'Default',
  'mobile.effort.low': 'Low',
  'mobile.effort.medium': 'Medium',
  'mobile.effort.high': 'High',
  'mobile.scheduleFreq.weekdays': 'Weekdays',
  'mobile.scheduleFreq.daily': 'Daily',
  'mobile.scheduleFreq.weekly': 'Weekly',
  'mobile.scheduleFreq.monthly': 'Monthly',
  'mobile.scheduleFreq.hourly': 'Hourly',
  'mobile.scheduleFreq.interval': 'Interval',
  'mobile.scheduleFreq.once': 'Once',
  'mobile.scheduleFreq.cron': 'Cron',
  'mobile.settings.highContrastState': 'High contrast: {state}',
  'mobile.settings.reduceMotionState': 'Reduce motion: {state}',
  'mobile.settings.diagnosticsSummary':
    '• Local client: {client}\n• Remote host: {host}\n• Role: {role}\n• Active route: {route}\n• Host key: {hostKey}\n• Device ID: {deviceId}\n• Full remote audit history is stored on your Mac host',
  'mobile.settings.routeLanDirect': 'LAN direct',
  'mobile.settings.routeOverlayDirect': 'Virtual LAN direct',
  'mobile.settings.routeE2eeRelay': 'E2EE relay',
  'mobile.settings.unpaired': 'Unpaired',
  'mobile.settings.unassigned': 'Unassigned',
  'mobile.flows.instructionSupportsTemplate': 'Instruction (supports {token})',
  'mobile.flows.approvalPromptPlaceholder': 'Approve continuing with {token}?',
  'mobile.settings.langZhWithBrand': '简体中文（搭把手）',
  'mobile.settings.langEnWithBrand': 'English (TideHand)',
  'mobile.inbox.tool.create_flow': 'Create flow',
  'mobile.inbox.tool.update_flow': 'Update flow',
  'mobile.inbox.tool.delete_flow': 'Delete flow',
  'mobile.inbox.tool.schedule_create': 'Create schedule',
  'mobile.inbox.tool.schedule_update': 'Update schedule',
  'mobile.inbox.tool.schedule_delete': 'Delete schedule',
  'mobile.inbox.tool.bot_create': 'Create BOT',
  'mobile.inbox.tool.bot_update': 'Update BOT',
  'mobile.inbox.tool.run_shell': 'Run terminal command',
  'mobile.inbox.tool.write_file': 'Write workspace file',
  'mobile.inbox.kind.question': 'Question confirmation',
  'mobile.inbox.kind.switchOffer': 'Model switch offer',
  'mobile.inbox.kind.toolApproval': 'Tool approval',
  'mobile.inbox.status.approved': 'Approved',
  'mobile.inbox.status.denied': 'Denied',
  'mobile.inbox.status.cancelled': 'Cancelled',
  'mobile.inbox.status.expired': 'Expired',
  'mobile.inbox.status.resolved': 'Resolved',
  'mobile.capability.ready': 'Ready',
  'mobile.capability.connecting': 'Connecting',
  'mobile.capability.disabled': 'Disabled',
  'mobile.capability.stopped': 'Stopped',
  'mobile.capability.error': 'Error',
  'mobile.effort.short.low': 'Low',
  'mobile.effort.short.medium': 'Med',
  'mobile.effort.short.high': 'High',
  'mobile.keepalive.title': 'TideHand · Encrypted link active',
  'mobile.keepalive.connectedBody': 'Connected to {host} for instant approval & run alerts',
  'mobile.keepalive.reconnectingBody': 'Maintaining background reconnect to {host}',
});

export const enMobile = {
  ...enMobileCore,
  ...enMobileBase,
  ...enMobilePair,
  ...enMobileDemo,
  ...enMobileSettings,
  ...enMobileInbox,
  ...enMobileFlows,
  ...enMobileWorkspace,
  ...enMobileBots,
  ...enMobileLibrary,
  ...enMobileMedia,
  ...enMobileOnboarding,
  ...enMobileProjects,
  ...enMobileRuns,
} as const;
