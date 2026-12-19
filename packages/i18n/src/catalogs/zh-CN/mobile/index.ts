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
  'mobile.tabs.bots': '助手',
  'mobile.tabs.flows': '流程',
  'mobile.tabs.inbox': '待处理',
  'mobile.tabs.settings': '设置',
  'mobile.avatarColor.coral': '珊瑚',
  'mobile.avatarColor.cobalt': '钴蓝',
  'mobile.avatarColor.sage': '苔绿',
  'mobile.avatarColor.forest': '苔绿',
  'mobile.avatarColor.amber': '琥珀',
  'mobile.avatarColor.violet': '紫罗兰',
  'mobile.avatarColor.teal': '潮青',
  'mobile.avatarColor.rose': '玫红',
  'mobile.avatarColor.ink': '墨石',
  'mobile.avatarColor.graphite': '墨石',
  'mobile.effort.default': '默认',
  'mobile.effort.low': '轻度',
  'mobile.effort.medium': '标准',
  'mobile.effort.high': '深度',
  'mobile.scheduleFreq.weekdays': '工作日',
  'mobile.scheduleFreq.daily': '每天',
  'mobile.scheduleFreq.weekly': '每周',
  'mobile.scheduleFreq.monthly': '每月',
  'mobile.scheduleFreq.hourly': '每小时',
  'mobile.scheduleFreq.interval': '固定间隔',
  'mobile.scheduleFreq.once': '仅一次',
  'mobile.scheduleFreq.cron': 'Cron',
  'mobile.settings.highContrastState': '高对比增强：{state}',
  'mobile.settings.reduceMotionState': '减弱动效：{state}',
  'mobile.settings.diagnosticsSummary':
    '• 本机客户端：{client}\n• 远端宿主：{host}\n• 身份角色：{role}\n• 当前链路：{route}\n• 主机指纹：{hostKey}\n• 本机设备 ID：{deviceId}\n• 完整操作审计请在 Mac「设置 → 远程连接」查看',
  'mobile.settings.routeLanDirect': '局域网直连 (LAN)',
  'mobile.settings.routeOverlayDirect': '虚拟内网直连 (Overlay)',
  'mobile.settings.routeE2eeRelay': '端到端加密中继 (Relay)',
  'mobile.settings.unpaired': '未配对',
  'mobile.settings.unassigned': '未分配',
  'mobile.flows.instructionSupportsTemplate': '执行指令（支持 {token} 模板）',
  'mobile.flows.approvalPromptPlaceholder': '确认继续执行 {token}？',
  'mobile.settings.langZhWithBrand': '简体中文（搭把手）',
  'mobile.settings.langEnWithBrand': 'English (TideHand)',
  'mobile.inbox.tool.create_flow': '创建流程',
  'mobile.inbox.tool.update_flow': '更新流程',
  'mobile.inbox.tool.delete_flow': '删除流程',
  'mobile.inbox.tool.schedule_create': '创建定时规则',
  'mobile.inbox.tool.schedule_update': '更新定时规则',
  'mobile.inbox.tool.schedule_delete': '删除定时规则',
  'mobile.inbox.tool.bot_create': '创建助手',
  'mobile.inbox.tool.bot_update': '更新助手配置',
  'mobile.inbox.tool.run_shell': '执行终端命令',
  'mobile.inbox.tool.write_file': '写入工作区文件',
  'mobile.inbox.kind.question': '提问确认',
  'mobile.inbox.kind.switchOffer': '模型切换确认',
  'mobile.inbox.kind.toolApproval': '工具审批请求',
  'mobile.inbox.status.approved': '已批准',
  'mobile.inbox.status.denied': '已拒绝',
  'mobile.inbox.status.cancelled': '已取消',
  'mobile.inbox.status.expired': '已过期',
  'mobile.inbox.status.resolved': '已处理',
  'mobile.capability.ready': '就绪',
  'mobile.capability.connecting': '连接中',
  'mobile.capability.disabled': '已停用',
  'mobile.capability.stopped': '已停止',
  'mobile.capability.error': '异常',
  'mobile.effort.short.low': '轻',
  'mobile.effort.short.medium': '中',
  'mobile.effort.short.high': '深',
  'mobile.keepalive.title': '搭把手 · 后台加密连接运行中',
  'mobile.keepalive.connectedBody': '已连接 {host}，无 GMS 模式下保持审批与结果通知',
  'mobile.keepalive.reconnectingBody': '正在保持与 {host} 的后台重连',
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
