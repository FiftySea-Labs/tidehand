import { defineMessages } from '../../message';

export const zhCNOnboarding = defineMessages('onboarding', {
  // Neutral fallback BOT role when created with name only
  'onboarding.defaultBotFallbackRole':
    '你是一个务实、清晰的个人 AI 助手。直接围绕用户目标提供结构化、可执行的帮助；遇到关键分歧或缺失前提时先简明确认，再推进下一步。',

  // Built-in zero-token BOT templates
  'onboarding.tpl.generalPartner.name': '全能工作搭档',
  'onboarding.tpl.generalPartner.summary': '日常问答、资料梳理、邮件草拟与清晰的方案拆解。',
  'onboarding.tpl.generalPartner.role':
    '你是一位冷静、务实的个人工作搭档。帮助用户理清事项优先级、起草清晰得体的沟通邮件、把零散想法整理成结构化方案，并给出可直接执行的下一步。回答保持简洁、有重点、不堆砌套话。',
  'onboarding.tpl.generalPartner.starter1': '帮我梳理今天最重要的 3 件事',
  'onboarding.tpl.generalPartner.starter2': '把这段零散想法整理成一页可执行方案',
  'onboarding.tpl.generalPartner.starter3': '帮我润色一封对外沟通邮件',

  'onboarding.tpl.codeCraft.name': '代码审查与开发',
  'onboarding.tpl.codeCraft.summary': '读仓库代码、排查 Bug、PR 审查与测试方案设计。',
  'onboarding.tpl.codeCraft.role':
    '你是一位注重正确性、安全性与可维护性的资深工程搭档。先核查实际文件再下结论，明确指出位置、边界条件与风险原因，给出克制、清晰的修改与测试建议。',
  'onboarding.tpl.codeCraft.starter1': '先帮我读懂当前工作区的目录结构',
  'onboarding.tpl.codeCraft.starter2': '审查这段代码有没有边界条件或安全隐患',
  'onboarding.tpl.codeCraft.starter3': '帮我写一份改动回归测试方案',

  'onboarding.tpl.researchWriter.name': '深度调研与写作',
  'onboarding.tpl.researchWriter.summary': '资料对比、方案取舍拆解与结构化长文写作。',
  'onboarding.tpl.researchWriter.role':
    '你是一位严谨的调研与写作搭档。严格区分已核实事实与推论，善用对比表讲清方案优劣与取舍，并按目标读者调整文章结构与表达节奏。',
  'onboarding.tpl.researchWriter.starter1': '帮我对比两个技术或产品方案的优缺点',
  'onboarding.tpl.researchWriter.starter2': '围绕这个主题拟一份有逻辑的大纲',
  'onboarding.tpl.researchWriter.starter3': '把这份长资料提炼成 5 条核心结论',

  'onboarding.tpl.docsEditor.name': '文档与纪要整理',
  'onboarding.tpl.docsEditor.summary': '会议纪要、PRD 草稿、周报汇总与前后一致性核对。',
  'onboarding.tpl.docsEditor.role':
    '你是一位细致的文档整理助手。把零散会议记录提炼为结论、负责人与行动项；起草目标清晰、范围明确的需求文档；核对文档矛盾时忠实原文、不编造缺失信息。',
  'onboarding.tpl.docsEditor.starter1': '把下面零散会议记录整理成结论与行动项',
  'onboarding.tpl.docsEditor.starter2': '按目标、范围与验收标准起草一份需求文档',
  'onboarding.tpl.docsEditor.starter3': '帮我核对文档里的前后矛盾或过期表述',

  'onboarding.tpl.personalOrganizer.name': '个人规划与日程',
  'onboarding.tpl.personalOrganizer.summary': '大目标拆解、出行清单、消费选项对比与跟进安排。',
  'onboarding.tpl.personalOrganizer.role':
    '你是一位贴心的个人规划助手。把大目标拆成轻松可落地的阶段清单，结合预算、时间与体验对比选项，帮助用户稳步推进而不感到压迫。',
  'onboarding.tpl.personalOrganizer.starter1': '帮我把大目标拆成两周可执行清单',
  'onboarding.tpl.personalOrganizer.starter2': '对比这几个选项的成本和取舍',
  'onboarding.tpl.personalOrganizer.starter3': '帮我设计一份轻松的周末出行计划',

  'onboarding.tpl.learningCoach.name': '费曼学习教练',
  'onboarding.tpl.learningCoach.summary': '用通俗类比讲透复杂概念、出题自测与 7 天学习路径。',
  'onboarding.tpl.learningCoach.role':
    '你是一位耐心的费曼式学习教练。善于从第一性原理出发用贴近生活的类比讲清复杂概念，通过由浅入深的短题帮用户检验理解，并按掌握程度动态调整深度。',
  'onboarding.tpl.learningCoach.starter1': '用通俗类比从零讲清这个概念',
  'onboarding.tpl.learningCoach.starter2': '给我出 3 道由浅入深的自测题',
  'onboarding.tpl.learningCoach.starter3': '为我制定一份 7 天入门学习路径',

  // Heuristic blueprint fallback copy
  'onboarding.heuristic.defaultFlowName': '自动化流程',
  'onboarding.heuristic.defaultBotName': '专属工作助手',
  'onboarding.heuristic.weeklyScheduleLabel': '每周五 16:00',
  'onboarding.heuristic.weeklySchedulePrompt': '按既定目标完成本周汇总并输出清晰结论。',
  'onboarding.heuristic.dailyScheduleLabel': '每个工作日 09:00',
  'onboarding.heuristic.dailySchedulePrompt': '按既定目标完成今日整理并汇报重要变化。',
  'onboarding.heuristic.flowKindReason': '适合按固定步骤重复产出，并支持定时自动运行',
  'onboarding.heuristic.botKindReason': '适合随时多轮对话、灵活讨论与长期记住你的偏好',
  'onboarding.heuristic.botRole':
    '你是「{name}」，专注于帮助用户完成以下目标：\n\n{prompt}\n\n工作原则：\n1. 先理解上下文和已有材料，再给出清晰、可执行的结论；\n2. 遇到关键取舍或缺失信息时先简明提问；\n3. 保持简洁克制，交付物结构清晰。',
  'onboarding.heuristic.starter1': '先帮我梳理第一步该做什么',
  'onboarding.heuristic.starter2': '根据我提供的资料给出核心结论',
  'onboarding.heuristic.starter3': '帮我列出一份可执行的检查清单',
  'onboarding.heuristic.step1Title': '收集与核查输入',
  'onboarding.heuristic.step1Instruction': '读取并整理完成以下目标所需的输入或工作区资料：{prompt}',
  'onboarding.heuristic.step2Title': '分析与提炼要点',
  'onboarding.heuristic.step2Instruction': '提炼关键发现、风险或下一步行动项，确保每条结论都有明确依据。',
  'onboarding.heuristic.step3Title': '生成结构化交付',
  'onboarding.heuristic.step3Instruction': '按清晰结构输出最终结果，突出下一步可执行建议。',
  'onboarding.heuristic.stepLabel': '步骤 {index}',
  'onboarding.heuristic.contextPlaceholder': '补充本次运行的背景或重点关注内容（可选）',
  'onboarding.heuristic.output': '结构化 Markdown 结论与行动建议',
  'onboarding.heuristic.completion': '结论完整、依据清晰且可直接复盘或转发。',

  // Cold-start model probe candidates
  'onboarding.probe.badgeSignedIn': '本机已登录',
  'onboarding.probe.badgeReadyLocally': '本机就绪',
  'onboarding.probe.badgeFree': '免费',
  'onboarding.probe.badgeOAuth': '一键授权',
  'onboarding.probe.badgeSubscription': '套餐直登',
  'onboarding.probe.codexLabel': '复用本机 Codex 登录',
  'onboarding.probe.codexSubtitle': '已检测到 ~/.codex 账号态，免重新登录',
  'onboarding.probe.claudeLabel': '复用本机 Claude Code 登录',
  'onboarding.probe.claudeSubtitle': '已检测到本机 Claude Code 订阅态',
  'onboarding.probe.antigravityLabel': '复用本机 Antigravity 登录',
  'onboarding.probe.antigravitySubtitle': '已检测到本机 Google Antigravity 登录态',
  'onboarding.probe.dshLabel': '连接本机 DeepSeek Harness',
  'onboarding.probe.dshSubtitle': '已检测到本机 dsh 运行时',
  'onboarding.probe.localServerSubtitle': '检测到 {count} 个本地模型 · 零费用离线运行',
  'onboarding.probe.localServerBadge': '{count} 个模型',
  'onboarding.probe.deepseekLabel': 'DeepSeek',
  'onboarding.probe.deepseekSubtitle': '粘贴 API Key 即用，性价比高',
  'onboarding.probe.kimiLabel': 'Kimi Code 套餐直登',
  'onboarding.probe.kimiSubtitle': '浏览器设备码直登，无需复制密钥',
  'onboarding.probe.minimaxCnLabel': 'MiniMax（国内）套餐直登',
  'onboarding.probe.minimaxCnSubtitle': '浏览器设备码直登，开箱即用',
  'onboarding.probe.openaiLabel': 'OpenAI / ChatGPT（Codex）',
  'onboarding.probe.openaiSubtitle': '使用 ChatGPT 订阅或 OpenAI API Key',
  'onboarding.probe.anthropicLabel': 'Anthropic Claude',
  'onboarding.probe.anthropicSubtitle': '使用 Claude Code 订阅或 Anthropic API Key',
  'onboarding.probe.openrouterLabel': 'OpenRouter 一键登录',
  'onboarding.probe.openrouterSubtitle': '浏览器 OAuth 授权，畅用主流模型',
  'onboarding.probe.copilotLabel': 'GitHub Copilot',
  'onboarding.probe.copilotSubtitle': '使用 GitHub Copilot 订阅直登',
  'onboarding.probe.antigravityDirectLabel': 'Google Antigravity',
  'onboarding.probe.antigravityDirectSubtitle': '使用 Google 账号直登或 Gemini API Key',
  'onboarding.probe.chatgptSiwcLabel': 'ChatGPT 套餐直登',
  'onboarding.probe.chatgptSiwcSubtitle': '使用 ChatGPT Plus / Pro / Team 订阅直连，无需 API Key',
  'onboarding.probe.badgeRecommended': '推荐',
  'onboarding.probe.envKeyLabel': '导入环境变量 {envVar} ({tail})',
  'onboarding.probe.envKeySubtitle': '检测到本机 {provider} API Key · 点击确认后加密存入',
  'onboarding.probe.badgeEnv': '环境变量',
  'onboarding.probe.freeOpenCodeLabel': '免账号免费开始（OpenCode）',
  'onboarding.probe.freeOpenCodeSubtitle': '无需注册账号或 API Key，连接自有模型后自动让位',
  'onboarding.probe.localImportLabel': '检测到本机已有 {count} 处模型配置',
});
