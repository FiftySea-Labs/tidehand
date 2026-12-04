import { defineTranslation } from '../../../message';
import { enMobileOnboarding } from '../../en/mobile/onboarding';

export const zhCNMobileOnboarding = defineTranslation(enMobileOnboarding, {
  'mobile.onboarding.noModelTitle': '{host} 尚未连接 AI 模型',
  'mobile.onboarding.noModelSubtitle': '可免账号立即启用免费模型，或在 Mac 上连接你的订阅与 API Key。',
  'mobile.onboarding.startFreeBtn': '免账号免费开始',
  'mobile.onboarding.openMacSettingsBtn': '在 Mac 连接订阅',
  'mobile.onboarding.openedMacNotice': '已在 Mac 上打开模型设置页。',
  'mobile.onboarding.freeEnabledNotice': '已在 Mac 上启用 OpenCode 免费模型。',
  'mobile.onboarding.freeConfirmTitle': '在 Mac 上启用 OpenCode 免费模型？',
  'mobile.onboarding.freeConfirmBody':
    '免费模型无需账号或 API Key。按服务商条款，发送至免费层的内容可能用于改进服务；后续连接自有模型时会自动优先使用你的模型。',
  'mobile.onboarding.describeCreateBtn': '一句话创建',
  'mobile.onboarding.fromTemplateOrBlankBtn': '模板或空白创建',
  'mobile.onboarding.emptyBotsTitle': '创建你的第一个 BOT',
  'mobile.onboarding.emptyFlowsTitle': '创建你的第一个 Flow',
  'mobile.onboarding.sheetTitle': '一句话描述你的需求',
  'mobile.onboarding.sheetPlaceholder': '例如：帮我建一个审查代码的助手，或每周五自动汇总周报的流程…',
  'mobile.onboarding.generateBtn': '生成方案',
  'mobile.onboarding.planning': '正在规划…',
  'mobile.onboarding.createAndOpen': '创建并打开',
  'mobile.onboarding.creating': '创建中…',
  'mobile.onboarding.quickTemplates': '快速模板',
  'mobile.onboarding.templatePickerLabel': '从模板开始（可选）',
  'mobile.onboarding.instructionsOptional': '可留空，将自动使用清晰克制的默认助手指令。',
  'mobile.onboarding.viewBot': '打开助手',
  'mobile.onboarding.viewFlow': '打开流程',
  'mobile.onboarding.kindBot': 'BOT',
  'mobile.onboarding.kindFlow': 'Flow',
});
