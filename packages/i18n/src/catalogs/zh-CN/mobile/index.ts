import { defineTranslation } from '../../../message';
import { enMobileCore } from '../../en/mobile/index';
import { zhCNMobileBase } from './base';
import { zhCNMobileBots } from './bots';
import { zhCNMobileDemo } from './demo';
import { zhCNMobileFlows } from './flows';
import { zhCNMobileInbox } from './inbox';
import { zhCNMobileLibrary } from './library';
import { zhCNMobileMedia } from './media';
import { zhCNMobileOnboarding } from './onboarding';
import { zhCNMobilePair } from './pair';
import { zhCNMobileProjects } from './projects';
import { zhCNMobileRuns } from './runs';
import { zhCNMobileSettings } from './settings';
import { zhCNMobileWorkspace } from './workspace';

export const zhCNMobileCore = defineTranslation(enMobileCore, {
  'mobile.tabs.inbox': '待处理',
  'mobile.effort.default': '默认',
  'mobile.effort.minimal': '极简',
  'mobile.effort.low': '轻度',
  'mobile.effort.medium': '标准',
  'mobile.effort.high': '深度',
  'mobile.effort.xhigh': '超深度',
  'mobile.effort.max': '极限',
  'mobile.effort.ultra': '极致',
  'mobile.effort.persistent': '持久',
  'mobile.scheduleFreq.weekdays': '工作日',
  'mobile.scheduleFreq.daily': '每天',
  'mobile.scheduleFreq.weekly': '每周',
  'mobile.scheduleFreq.monthly': '每月',
  'mobile.scheduleFreq.hourly': '每小时',
  'mobile.scheduleFreq.interval': '固定间隔',
  'mobile.scheduleFreq.once': '仅一次',
  'mobile.scheduleFreq.cron': 'Cron',
  'mobile.settings.unpaired': '未配对',
  'mobile.settings.unassigned': '未分配',
  'mobile.flows.instructionSupportsTemplate': '执行指令（支持 {token} 模板）',
  'mobile.flows.approvalPromptPlaceholder': '确认继续执行 {token}？',
  'mobile.settings.langZhWithBrand': '简体中文（搭把手）',
  'mobile.settings.langEnWithBrand': 'English (TideHand)',
  'mobile.capability.ready': '就绪',
  'mobile.capability.connecting': '连接中',
  'mobile.capability.disabled': '已停用',
  'mobile.capability.stopped': '已停止',
  'mobile.capability.error': '异常',
  'mobile.effort.short.minimal': '极简',
  'mobile.effort.short.low': '轻',
  'mobile.effort.short.medium': '中',
  'mobile.effort.short.high': '深',
  'mobile.effort.short.xhigh': '超深',
  'mobile.effort.short.max': '极限',
  'mobile.effort.short.ultra': '极致',
  'mobile.effort.short.persistent': '持久',
  'mobile.keepalive.title': '搭把手 · 后台加密连接运行中',
  'mobile.keepalive.connectedBody': '已连接 {host}，无 GMS 模式下保持审批与结果通知',
  'mobile.keepalive.reconnectingBody': '正在保持与 {host} 的后台重连',
  'mobile.sessions.justNow': '刚刚',
  'mobile.sessions.turnsCount': { other: '{count} 轮' },
  'mobile.sessions.newTurn': '新会话',
  'mobile.sessions.pin': '置顶',
  'mobile.sessions.unpin': '取消置顶',
  'mobile.sessions.archive': '归档',
  'mobile.sessions.restore': '恢复',
  'mobile.sessions.cancel': '取消',
  'mobile.sessions.needsYou': '等你处理',
  'mobile.sessions.pinned': '置顶',
  'mobile.sessions.recent': '最近',
  'mobile.sessions.workspaces': '工作区',
  'mobile.sessions.filterAll': '全部',
  'mobile.sessions.toggleArchived': '切换已归档会话',
  'mobile.sessions.searchPlaceholder': '搜索会话和工作区',
  'mobile.sessions.search': '搜索',
  'mobile.sessions.loading': '正在加载会话…',
  'mobile.sessions.emptyList': '暂无会话',
  'mobile.sessions.markRead': '标为已读',
  'mobile.sessions.openInProject': '在项目中打开',
  'mobile.sessions.filterTitle': '筛选会话',
  'mobile.sessions.statusActive': '活跃会话（默认）',
  'mobile.sessions.statusRunning': '运行中',
  'mobile.sessions.statusArchived': '已归档',
  'mobile.sessions.showAutomation': '显示已读定时与渠道会话',
  'mobile.sessions.viewingArchived': '当前查看已归档会话',
  'mobile.sessions.backToActive': '返回活跃',
});

export const zhCNMobile = {
  ...zhCNMobileCore,
  ...zhCNMobileBase,
  ...zhCNMobilePair,
  ...zhCNMobileDemo,
  ...zhCNMobileSettings,
  ...zhCNMobileInbox,
  ...zhCNMobileFlows,
  ...zhCNMobileWorkspace,
  ...zhCNMobileBots,
  ...zhCNMobileLibrary,
  ...zhCNMobileMedia,
  ...zhCNMobileOnboarding,
  ...zhCNMobileProjects,
  ...zhCNMobileRuns,
} as const;
