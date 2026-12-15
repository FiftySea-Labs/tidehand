import { defineMessages } from '../../../message';
import { enDesktopBase } from './base';
import { enDesktopBots } from './bots';
import { enDesktopExecution } from './execution';
import { enDesktopFlows } from './flows';
import { enDesktopLibrary } from './library';
import { enDesktopNav } from './nav';
import { enDesktopOnboarding } from './onboarding';
import { enDesktopOperations } from './operations';
import { enDesktopSettingsCapabilities } from './settingsCapabilities';
import { enDesktopSettingsGeneral } from './settingsGeneral';
import { enDesktopSettingsModels } from './settingsModels';
import { enDesktopSettingsOverview } from './settingsOverview';
import { enDesktopSettingsRemote } from './settingsRemote';
import { enDesktopUsage } from './usage';

export const enDesktopCore = defineMessages('desktop', {
  'desktop.nav.navigation': 'Workspace navigation',
  'desktop.bots.rewindSummary': {
    one: 'This will roll back {count} message ({turns} turns) and restore your prompt into the input box.',
    other: 'This will roll back {count} messages ({turns} turns) and restore your prompt into the input box.',
  },
  'desktop.flows.instructionSupportsTemplate': 'Instruction (supports {token})',
  'desktop.flows.approvePublishingPlaceholder': 'Approve publishing {token}?',
  'desktop.groups.startCollaboratingWith': 'Start collaborating with {members}',
  'desktop.settingsGeneral.importedEntity': 'Imported {kind} "{name}"',
  'desktop.settingsRemote.relayUpgradeRecommended':
    'Reachable · v{version} · {latencyMs} ms · Relay upgrade recommended ({detail})',
  'desktop.settingsRemote.relayOlderBuild': 'older build',
  'desktop.settingsGeneral.runtimeDownloading': 'Downloading {kind}',
  'desktop.settingsGeneral.runtimeVerifying': 'Verifying {kind}',
  'desktop.settingsGeneral.runtimeInstalling': 'Installing {kind}',
  'desktop.settingsGeneral.runtimePreparing': 'Preparing {kind}',
  'desktop.usage.pricingSynced': 'Pricing catalog synced.',
  'desktop.usage.pricingSyncedRepriced': {
    one: 'Pricing catalog synced · repriced {count} run.',
    other: 'Pricing catalog synced · repriced {count} runs.',
  },
  'desktop.usage.activeDaysRange': '{count} active days · {range}',
  'desktop.usage.range52Weeks': '52 weeks',
  'desktop.usage.rangeRecent7Months': 'Recent 7 months',
  'desktop.execution.completeRequiredFields': 'Please complete required fields: {fields}',
  'desktop.execution.thought': 'Thought',
  'desktop.execution.thoughtFor': 'Thought for {duration}',
  'desktop.execution.stepsCount': { one: '{count} step', other: '{count} steps' },
  'desktop.execution.progressNotesCount': { one: '{count} progress note', other: '{count} progress notes' },
  'desktop.execution.plannedStepsCount': { one: '{count} planned step', other: '{count} planned steps' },
  'desktop.execution.filesChanged': { one: '{count} file changed', other: '{count} files changed' },
  'desktop.bots.tone.coral': 'Coral',
  'desktop.bots.tone.cobalt': 'Cobalt',
  'desktop.bots.tone.slate': 'Slate',
  'desktop.bots.tone.sage': 'Sage',
  'desktop.bots.tone.amber': 'Amber',
  'desktop.bots.tone.violet': 'Violet',
  'desktop.bots.tone.teal': 'Teal',
  'desktop.bots.tone.rose': 'Rose',
  'desktop.bots.tone.ink': 'Ink',
  'desktop.nav.shortcut.search': 'Global search',
  'desktop.nav.shortcut.openInbox': 'Open Inbox',
  'desktop.nav.shortcut.toggleSidebar': 'Toggle sidebar',
  'desktop.nav.shortcut.toggleInspector': 'Toggle inspector',
  'desktop.nav.shortcut.newItem': 'New BOT or Flow',
  'desktop.nav.shortcut.findInChat': 'Find in conversation',
  'desktop.nav.shortcut.switchHost': 'Switch remote computer',
  'desktop.nav.resizeInspector': 'Resize inspector (double-click to reset)',
  'desktop.nav.dragToResizeInspector': 'Drag to resize inspector (double-click to reset)',
  'desktop.nav.runtime': 'Runtime',
  'desktop.nav.backToDetails': 'Back to details',
  'desktop.flows.stepsMeta': { one: 'v{version} · {count} step', other: 'v{version} · {count} steps' },
  'desktop.settingsCapabilities.webSearch.auto': 'Automatic (Built-in)',
  'desktop.settingsCapabilities.webSearch.tavily': 'Tavily',
  'desktop.settingsCapabilities.webSearch.brave': 'Brave Search',
  'desktop.settingsCapabilities.webSearch.exa': 'Exa',
  'desktop.settingsCapabilities.webSearch.firecrawl': 'Firecrawl',
  'desktop.settingsCapabilities.webSearch.searxng': 'SearXNG (Self-hosted)',
  'desktop.settingsCapabilities.profileColor.coral': 'Coral',
  'desktop.settingsCapabilities.profileColor.slate': 'Slate',
  'desktop.settingsCapabilities.profileColor.sage': 'Sage',
  'desktop.settingsCapabilities.profileColor.amber': 'Amber',
  'desktop.settingsCapabilities.profileColor.ink': 'Ink',
  'desktop.settingsCapabilities.scope.botsRead': 'Read BOTs',
  'desktop.settingsCapabilities.scope.flowsRead': 'Read Flows',
  'desktop.settingsCapabilities.scope.runsWrite': 'Start & cancel runs',
  'desktop.execution.action.openSettings': 'Open Settings',
  'desktop.execution.action.openBotSettings': 'Open BOT Settings',
  'desktop.execution.action.openFlowSettings': 'Open Flow Settings',
  'desktop.execution.action.readyContinue': 'Ready · Continue',
  'desktop.execution.action.readyContinuePrompt':
    'I have updated the requested setting or permission. Please continue.',
  'desktop.execution.action.view': 'View',
  'desktop.execution.action.viewEdit': 'View / Edit',
  'desktop.execution.action.memoryUnavailable': 'This memory was already deleted or merged.',
  'desktop.execution.action.memoryLoadFailed': 'Could not load memory. Check connection and retry.',
  'desktop.execution.action.viewBot': 'Open BOT',
  'desktop.execution.action.openFlow': 'Open Flow',
  'desktop.bots.exampleTime': '{time} AM',
  'desktop.groups.allMentionAlias': 'all',
  'desktop.settingsModels.antigravitySearchKeywords': 'antigravity google gemini agy acp',
  'desktop.settingsModels.opencodeSearchKeywords': 'opencode zen go free acp',
});

export const enDesktop = {
  ...enDesktopCore,
  ...enDesktopBase,
  ...enDesktopNav,
  ...enDesktopOnboarding,
  ...enDesktopBots,
  ...enDesktopFlows,
  ...enDesktopLibrary,
  ...enDesktopOperations,
  ...enDesktopExecution,
  ...enDesktopUsage,
  ...enDesktopSettingsGeneral,
  ...enDesktopSettingsModels,
  ...enDesktopSettingsOverview,
  ...enDesktopSettingsRemote,
  ...enDesktopSettingsCapabilities,
} as const;
