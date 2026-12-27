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
  'mobile.tabs.inbox': 'Attention',
  'mobile.effort.default': 'Default',
  'mobile.effort.minimal': 'Minimal',
  'mobile.effort.low': 'Low',
  'mobile.effort.medium': 'Medium',
  'mobile.effort.high': 'High',
  'mobile.effort.xhigh': 'Extra High',
  'mobile.effort.max': 'Max',
  'mobile.effort.ultra': 'Ultra',
  'mobile.effort.persistent': 'Persistent',
  'mobile.scheduleFreq.weekdays': 'Weekdays',
  'mobile.scheduleFreq.daily': 'Daily',
  'mobile.scheduleFreq.weekly': 'Weekly',
  'mobile.scheduleFreq.monthly': 'Monthly',
  'mobile.scheduleFreq.hourly': 'Hourly',
  'mobile.scheduleFreq.interval': 'Interval',
  'mobile.scheduleFreq.once': 'Once',
  'mobile.scheduleFreq.cron': 'Cron',
  'mobile.settings.unpaired': 'Unpaired',
  'mobile.settings.unassigned': 'Unassigned',
  'mobile.flows.instructionSupportsTemplate': 'Instruction (supports {token})',
  'mobile.flows.approvalPromptPlaceholder': 'Approve continuing with {token}?',
  'mobile.settings.langZhWithBrand': '简体中文（搭把手）',
  'mobile.settings.langEnWithBrand': 'English (TideHand)',
  'mobile.capability.ready': 'Ready',
  'mobile.capability.connecting': 'Connecting',
  'mobile.capability.disabled': 'Disabled',
  'mobile.capability.stopped': 'Stopped',
  'mobile.capability.error': 'Error',
  'mobile.effort.short.minimal': 'Min',
  'mobile.effort.short.low': 'Low',
  'mobile.effort.short.medium': 'Med',
  'mobile.effort.short.high': 'High',
  'mobile.effort.short.xhigh': 'XHigh',
  'mobile.effort.short.max': 'Max',
  'mobile.effort.short.ultra': 'Ultra',
  'mobile.effort.short.persistent': 'Pers',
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
