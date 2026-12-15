import { defineTranslation } from '../../../message';
import { enDesktopCore } from '../../en/desktop/index';
import { zhCNDesktopBase } from './base';
import { zhCNDesktopBots } from './bots';
import { zhCNDesktopExecution } from './execution';
import { zhCNDesktopFlows } from './flows';
import { zhCNDesktopLibrary } from './library';
import { zhCNDesktopNav } from './nav';
import { zhCNDesktopOnboarding } from './onboarding';
import { zhCNDesktopOperations } from './operations';
import { zhCNDesktopSettingsCapabilities } from './settingsCapabilities';
import { zhCNDesktopSettingsGeneral } from './settingsGeneral';
import { zhCNDesktopSettingsModels } from './settingsModels';
import { zhCNDesktopSettingsOverview } from './settingsOverview';
import { zhCNDesktopSettingsRemote } from './settingsRemote';
import { zhCNDesktopUsage } from './usage';

export const zhCNDesktopCore = defineTranslation(enDesktopCore, {
  'desktop.nav.navigation': '工作区导航',
  'desktop.bots.rewindSummary': {
    other: '将回退此后的 {count} 条消息（共 {turns} 轮对话），并把该条提问回填到输入框以便修改重发。',
  },
  'desktop.flows.instructionSupportsTemplate': '执行指令（支持 {token} 模板）',
  'desktop.flows.approvePublishingPlaceholder': '确认发布 {token}？',
  'desktop.groups.startCollaboratingWith': '与 {members} 开始协作',
  'desktop.settingsGeneral.importedEntity': '已导入{kind}「{name}」',
  'desktop.settingsRemote.relayUpgradeRecommended': '连通正常 · v{version} · {latencyMs} ms · 建议升级中继（{detail}）',
  'desktop.settingsRemote.relayOlderBuild': '旧版本',
  'desktop.settingsGeneral.runtimeDownloading': '正在下载 {kind}',
  'desktop.settingsGeneral.runtimeVerifying': '正在校验 {kind}',
  'desktop.settingsGeneral.runtimeInstalling': '正在安装 {kind}',
  'desktop.settingsGeneral.runtimePreparing': '正在准备 {kind}',
  'desktop.usage.pricingSynced': '价格目录已同步。',
  'desktop.usage.pricingSyncedRepriced': { other: '价格目录已同步 · 已重新估算 {count} 条运行费用。' },
  'desktop.usage.activeDaysRange': '活跃 {count} 天 · {range}',
  'desktop.usage.range52Weeks': '近 52 周',
  'desktop.usage.rangeRecent7Months': '近 7 个月',
  'desktop.execution.completeRequiredFields': '请先填写必填项：{fields}',
  'desktop.execution.thought': '思考过程',
  'desktop.execution.thoughtFor': '已思考 {duration}',
  'desktop.execution.stepsCount': { other: '{count} 个执行步骤' },
  'desktop.execution.progressNotesCount': { other: '{count} 条进展记录' },
  'desktop.execution.plannedStepsCount': { other: '{count} 个计划步骤' },
  'desktop.execution.filesChanged': { other: '已修改 {count} 个文件' },
  'desktop.bots.tone.coral': '珊瑚',
  'desktop.bots.tone.cobalt': '钴蓝',
  'desktop.bots.tone.slate': '石板',
  'desktop.bots.tone.sage': '苔绿',
  'desktop.bots.tone.amber': '琥珀',
  'desktop.bots.tone.violet': '紫罗兰',
  'desktop.bots.tone.teal': '潮青',
  'desktop.bots.tone.rose': '玫红',
  'desktop.bots.tone.ink': '墨石',
  'desktop.nav.shortcut.search': '全局全文搜索',
  'desktop.nav.shortcut.openInbox': '打开待处理',
  'desktop.nav.shortcut.toggleSidebar': '收起/展开侧边栏',
  'desktop.nav.shortcut.toggleInspector': '收起/展开右侧检查器',
  'desktop.nav.shortcut.newItem': '新建助手或流程',
  'desktop.nav.shortcut.findInChat': '对话内查找',
  'desktop.nav.shortcut.switchHost': '切换远程电脑',
  'desktop.nav.resizeInspector': '拖动调整右侧栏宽度（双击恢复默认）',
  'desktop.nav.dragToResizeInspector': '拖动调整右侧栏宽度（双击恢复默认）',
  'desktop.nav.runtime': '运行参数',
  'desktop.nav.backToDetails': '返回详情',
  'desktop.flows.stepsMeta': { other: 'v{version} · {count} 个步骤' },
  'desktop.settingsCapabilities.webSearch.auto': '自动（开箱即用）',
  'desktop.settingsCapabilities.webSearch.tavily': 'Tavily',
  'desktop.settingsCapabilities.webSearch.brave': 'Brave Search',
  'desktop.settingsCapabilities.webSearch.exa': 'Exa',
  'desktop.settingsCapabilities.webSearch.firecrawl': 'Firecrawl',
  'desktop.settingsCapabilities.webSearch.searxng': 'SearXNG（自建）',
  'desktop.settingsCapabilities.profileColor.coral': '珊瑚',
  'desktop.settingsCapabilities.profileColor.slate': '板岩',
  'desktop.settingsCapabilities.profileColor.sage': '鼠尾草',
  'desktop.settingsCapabilities.profileColor.amber': '琥珀',
  'desktop.settingsCapabilities.profileColor.ink': '墨石',
  'desktop.settingsCapabilities.scope.botsRead': '读取助手',
  'desktop.settingsCapabilities.scope.flowsRead': '读取流程',
  'desktop.settingsCapabilities.scope.runsWrite': '发起与取消运行',
  'desktop.execution.action.openSettings': '打开设置',
  'desktop.execution.action.openBotSettings': '打开助手设置',
  'desktop.execution.action.openFlowSettings': '打开流程设置',
  'desktop.execution.action.readyContinue': '已就绪 · 继续',
  'desktop.execution.action.readyContinuePrompt': '我已完成相关设置与权限调整，请继续执行。',
  'desktop.execution.action.view': '查看',
  'desktop.execution.action.viewEdit': '查看 / 编辑',
  'desktop.execution.action.memoryUnavailable': '该记忆已被删除或合并。',
  'desktop.execution.action.memoryLoadFailed': '无法加载该记忆，请检查连接后重试。',
  'desktop.execution.action.viewBot': '打开助手',
  'desktop.execution.action.openFlow': '打开流程',
  'desktop.bots.exampleTime': '{time}',
  'desktop.groups.allMentionAlias': '所有人',
  'desktop.settingsModels.antigravitySearchKeywords': 'antigravity google gemini agy acp 谷歌',
  'desktop.settingsModels.opencodeSearchKeywords': 'opencode zen go free acp 免费 免账号',
});

export const zhCNDesktop = {
  ...zhCNDesktopCore,
  ...zhCNDesktopBase,
  ...zhCNDesktopNav,
  ...zhCNDesktopOnboarding,
  ...zhCNDesktopBots,
  ...zhCNDesktopFlows,
  ...zhCNDesktopLibrary,
  ...zhCNDesktopOperations,
  ...zhCNDesktopExecution,
  ...zhCNDesktopUsage,
  ...zhCNDesktopSettingsGeneral,
  ...zhCNDesktopSettingsModels,
  ...zhCNDesktopSettingsOverview,
  ...zhCNDesktopSettingsRemote,
  ...zhCNDesktopSettingsCapabilities,
} as const;
