/**
 * Authoritative catalog of TideHand Settings pages shared between the main host
 * (AI settings discovery and deep-link tools) and the desktop renderer.
 * Keeping one source of truth prevents AI models from inventing non-existent menus.
 */

export type DesktopLanguage = 'en' | 'zh-CN';
export type DesktopBehavior = {
  keepRunningInBackground: boolean;
  preventSleepDuringRuns: boolean;
  remoteChatContentEnabled?: boolean;
};
export type DesktopNotificationPreferences = {
  approval: boolean;
  completion: boolean;
  failure: boolean;
  sound?: boolean;
  summarize?: boolean;
};
export type ShortcutOverrides = Record<string, string | null>;

export const DEFAULT_DESKTOP_NOTIFICATIONS: DesktopNotificationPreferences = {
  approval: true,
  completion: false,
  failure: true,
  sound: true,
  summarize: true,
};

export const DEFAULT_DESKTOP_BEHAVIOR: DesktopBehavior = {
  keepRunningInBackground: true,
  preventSleepDuringRuns: true,
  remoteChatContentEnabled: false,
};

export const ALLOWED_SHORTCUT_IDS = new Set(['search', 'toggleSidebar', 'newItem', 'findInChat', 'switchHost']);

export type SettingsPlaceId =
  | 'general'
  | 'appearance'
  | 'models'
  | 'routes'
  | 'voice'
  | 'usage'
  | 'skills'
  | 'mcp'
  | 'browser'
  | 'channels'
  | 'remote'
  | 'permissions'
  | 'notifications'
  | 'diagnostics';

export type SettingsPlacePolicy = 'direct_undo' | 'confirm' | 'owner_ui_only' | 'secret_handoff';

export interface SettingsPlace {
  id: SettingsPlaceId;
  path: string;
  title: string;
  titleZh: string;
  summary: string;
  summaryZh: string;
  keywords: readonly string[];
  policy: SettingsPlacePolicy;
  aiSections?: readonly string[];
}

export const SETTINGS_PLACES: readonly SettingsPlace[] = [
  {
    id: 'general',
    path: 'settings/general',
    title: 'General',
    titleZh: '通用',
    summary:
      'Interface language, desktop background/sleep behavior, launch at login, keyboard shortcuts, local data path, and portable export.',
    summaryZh: '界面语言、后台驻留与防休眠、开机自启、快捷键、本地数据目录与便携导入导出。',
    keywords: [
      'general',
      'language',
      'chinese',
      'english',
      'shortcut',
      'shortcuts',
      'background',
      'sleep',
      'login',
      'startup',
      'data',
      'export',
      'import',
      '通用',
      '语言',
      '中文',
      '英文',
      '快捷键',
      '后台',
      '休眠',
      '开机自启',
      '数据',
    ],
    policy: 'direct_undo',
    aiSections: ['language', 'shortcuts', 'desktop_behavior'],
  },
  {
    id: 'appearance',
    path: 'settings/appearance',
    title: 'Appearance',
    titleZh: '外观',
    summary:
      'Light/Dark/Auto mode, theme presets, custom themes, accent color, Clasp Tide app icon, font size, layout density, contrast, reduced motion, fonts, chat width/style, and sidebar vibrancy.',
    summaryZh:
      '浅色/深色/跟随系统、主题预设、自定义主题、强调色、应用图标、字号、布局密度、高对比度、减弱动效、字体、对话宽度与样式、侧栏毛玻璃。',
    keywords: [
      'appearance',
      'theme',
      'dark',
      'light',
      'auto',
      'color',
      'accent',
      'coral',
      'stone',
      'slate',
      'sage',
      'paper',
      'icon',
      'app icon',
      'font',
      'size',
      'density',
      'compact',
      'spacious',
      'contrast',
      'motion',
      'vibrancy',
      'chat width',
      'bubble',
      '外观',
      '主题',
      '深色',
      '暗色',
      '浅色',
      '强调色',
      '图标',
      '字号',
      '字体',
      '密度',
      '高对比度',
      '动效',
      '毛玻璃',
    ],
    policy: 'direct_undo',
    aiSections: ['appearance'],
  },
  {
    id: 'models',
    path: 'settings/models',
    title: 'Models & Providers',
    titleZh: '模型与供应商',
    summary:
      'Model provider connections, API keys, OAuth sign-in, model catalog, pricing, and default model selection.',
    summaryZh: '模型供应商连接、API Key、OAuth 登录、模型目录、价格与默认模型配置。',
    keywords: [
      'model',
      'models',
      'provider',
      'providers',
      'api key',
      'oauth',
      'openai',
      'anthropic',
      'claude',
      'codex',
      'deepseek',
      'ollama',
      'lm studio',
      'gemini',
      'antigravity',
      'pricing',
      '模型',
      '供应商',
      '密钥',
      '登录',
      '连接',
    ],
    policy: 'secret_handoff',
    aiSections: ['models', 'bot_model'],
  },
  {
    id: 'routes',
    path: 'settings/models/routes',
    title: 'Model Routes',
    titleZh: '模型路由',
    summary: 'Multi-provider fallback routes, account pools, smart routing rules, and cross-provider handoff policy.',
    summaryZh: '多供应商降级路由、多账号池、智能分流规则与跨供应商交接策略。',
    keywords: ['route', 'routes', 'routing', 'fallback', 'pool', 'handoff', '路由', '降级', '账号池', '交接'],
    policy: 'owner_ui_only',
    aiSections: ['models'],
  },
  {
    id: 'voice',
    path: 'settings/voice',
    title: 'Voice & Dictation',
    titleZh: '语音与听写',
    summary: 'Local speech-to-text dictation engine, microphone permissions, hotwords, and text-to-speech playback.',
    summaryZh: '本地语音听写引擎、麦克风权限、热词与语音播报设置。',
    keywords: ['voice', 'dictation', 'microphone', 'mic', 'speech', 'tts', 'whisper', '语音', '听写', '麦克风', '播报'],
    policy: 'owner_ui_only',
  },
  {
    id: 'usage',
    path: 'settings/usage',
    title: 'Usage & Analytics',
    titleZh: '用量统计',
    summary: 'Token consumption, estimated API cost, subscription quota tracking, and CSV/JSON usage export.',
    summaryZh: 'Token 消耗、API 费用估算、订阅额度监控与 CSV/JSON 用量导出。',
    keywords: ['usage', 'tokens', 'cost', 'billing', 'quota', 'analytics', '用量', '费用', '额度', '统计'],
    policy: 'owner_ui_only',
  },
  {
    id: 'skills',
    path: 'settings/skills',
    title: 'Skills',
    titleZh: '技能',
    summary: 'Local skill directories, GitHub skill installation, and skill enablement across BOTs and Flows.',
    summaryZh: '本地技能目录、GitHub 技能安装与技能启停管理。',
    keywords: ['skill', 'skills', 'plugin', '技能', '插件'],
    policy: 'confirm',
    aiSections: ['skills'],
  },
  {
    id: 'mcp',
    path: 'settings/mcp',
    title: 'MCP Apps & Servers',
    titleZh: 'MCP 应用与服务',
    summary:
      'Local stdio and Streamable HTTP MCP servers, OAuth connections, read-only hint trust, and app catalog installation.',
    summaryZh: '本机 stdio 与 HTTP MCP 服务、OAuth 授权、只读注解信任与应用目录安装。',
    keywords: [
      'mcp',
      'server',
      'servers',
      'integration',
      'integrations',
      'app',
      'apps',
      'oauth',
      '连接器',
      '应用',
      '服务',
    ],
    policy: 'confirm',
    aiSections: ['mcp'],
  },
  {
    id: 'browser',
    path: 'settings/mcp/local',
    title: 'Built-in Browser & Profiles',
    titleZh: '内置浏览器与配置档案',
    summary:
      'Built-in Chromium browser toggle, isolated Profiles (Default / Own / Named), localhost access policy, domain allowlist, and human takeover controls.',
    summaryZh:
      '内置 Chromium 浏览器总开关、独立配置档案（默认/专属/自定义 Profile）、localhost 访问策略、域名白名单与人工接管控制。',
    keywords: [
      'browser',
      'profile',
      'profiles',
      'chromium',
      'playwright',
      'web',
      'cookie',
      'login',
      'localhost',
      '浏览器',
      '内置浏览器',
      '档案',
      '配置档案',
      '登录态',
      '接管',
    ],
    policy: 'owner_ui_only',
    aiSections: ['browser'],
  },
  {
    id: 'channels',
    path: 'settings/channels',
    title: 'IM Channels',
    titleZh: 'IM 渠道',
    summary: 'Direct Feishu, Telegram, Slack, Discord, DingTalk, and WeCom bot channel bindings and credentials.',
    summaryZh: '飞书、Telegram、Slack、Discord、钉钉与企业微信直连渠道配置与凭据。',
    keywords: [
      'channel',
      'channels',
      'im',
      'feishu',
      'lark',
      'telegram',
      'slack',
      'discord',
      'dingtalk',
      'wecom',
      '渠道',
      '飞书',
      '钉钉',
      '企业微信',
    ],
    policy: 'secret_handoff',
  },
  {
    id: 'remote',
    path: 'settings/remote',
    title: 'Remote Access & Devices',
    titleZh: '远程连接与设备',
    summary:
      'Mobile companion pairing QR codes, paired devices, M18 family sharing ACL, LAN discovery, and E2EE relay server settings.',
    summaryZh: '手机端扫码配对、已配对设备、家庭共享权限（ACL）、局域网发现与加密中继服务器配置。',
    keywords: [
      'remote',
      'mobile',
      'phone',
      'pair',
      'pairing',
      'qr',
      'device',
      'devices',
      'acl',
      'family',
      'relay',
      'lan',
      '远程',
      '手机',
      '配对',
      '设备',
      '中继',
      '局域网',
      '家庭共享',
    ],
    policy: 'owner_ui_only',
  },
  {
    id: 'permissions',
    path: 'settings/permissions',
    title: 'Permissions & Sandbox',
    titleZh: '权限与沙箱',
    summary:
      'Authorized folders, saved approval rules, controlled browser, macOS computer use, and local data security.',
    summaryZh: '授权目录、长期审批白名单规则、受控浏览器、桌面操作权限与本地数据安全。',
    keywords: [
      'permission',
      'permissions',
      'approval',
      'sandbox',
      'folder',
      'folders',
      'browser',
      'computer use',
      'cua',
      'shell',
      'security',
      '权限',
      '审批',
      '沙箱',
      '目录',
      '浏览器',
      '桌面操作',
      '安全',
    ],
    policy: 'owner_ui_only',
  },
  {
    id: 'notifications',
    path: 'settings/notifications',
    title: 'Notifications',
    titleZh: '通知',
    summary: 'Desktop notification toggles for approvals, run completion, run failure, sound, and summary previews.',
    summaryZh: '待审批、运行完成、运行失败桌面通知开关、提示音与摘要预览设置。',
    keywords: [
      'notification',
      'notifications',
      'alert',
      'alerts',
      'sound',
      'mute',
      'summarize',
      '通知',
      '提醒',
      '提示音',
      '静音',
      '摘要',
    ],
    policy: 'direct_undo',
    aiSections: ['notifications'],
  },
  {
    id: 'diagnostics',
    path: 'settings/diagnostics',
    title: 'Diagnostics & Updates',
    titleZh: '诊断与更新',
    summary: 'Application logs, crash reports, diagnostic bundle export, and desktop update channel/status.',
    summaryZh: '运行日志、崩溃报告、诊断包导出以及桌面端更新通道与状态。',
    keywords: [
      'diagnostics',
      'log',
      'logs',
      'debug',
      'crash',
      'update',
      'updates',
      'version',
      '诊断',
      '日志',
      '调试',
      '崩溃',
      '更新',
      '版本',
    ],
    policy: 'owner_ui_only',
  },
];

export const SETTINGS_PLACE_IDS: readonly SettingsPlaceId[] = SETTINGS_PLACES.map((place) => place.id);

const placeById = new Map<string, SettingsPlace>(SETTINGS_PLACES.map((place) => [place.id, place]));
const validPaths = new Set<string>(SETTINGS_PLACES.map((place) => place.path));

export function isSettingsPlaceId(value: unknown): value is SettingsPlaceId {
  return typeof value === 'string' && placeById.has(value);
}

export function findSettingsPlace(id: SettingsPlaceId): SettingsPlace {
  const found = placeById.get(id);
  if (!found) {
    throw new Error(`Unknown settings place: ${id}`);
  }
  return found;
}

export function isValidSettingsRoutePath(path: string): boolean {
  return validPaths.has(path);
}

/**
 * Scores and ranks Settings places by keyword, title, and summary matches.
 */
export function searchSettingsPlaces(query?: string, limit = 6): SettingsPlace[] {
  const normalized = query?.trim().toLowerCase() ?? '';
  if (!normalized) {
    return SETTINGS_PLACES.slice(0, limit);
  }
  const tokens = normalized.split(/[\s,，、/]+/).filter(Boolean);
  const scored = SETTINGS_PLACES.map((place) => {
    let score = 0;
    const idLower = place.id.toLowerCase();
    const titleLower = `${place.title} ${place.titleZh}`.toLowerCase();
    const summaryLower = `${place.summary} ${place.summaryZh}`.toLowerCase();
    if (idLower === normalized || place.keywords.some((k) => k === normalized)) score += 10;
    if (titleLower.includes(normalized)) score += 6;
    for (const token of tokens) {
      if (idLower.includes(token)) score += 4;
      if (place.keywords.some((k) => k.includes(token) || token.includes(k))) score += 3;
      if (titleLower.includes(token)) score += 3;
      if (summaryLower.includes(token)) score += 1;
    }
    return { place, score };
  }).filter((entry) => entry.score > 0);
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((entry) => entry.place);
}
