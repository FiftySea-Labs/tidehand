import type { SettingsPlaceId } from '../../shared/settings-places';
import type { CapabilityLinkTarget } from './registry';

export type ControlAvailability = 'available' | 'owner_ui_only' | 'not_exposed';

export interface ControlCatalogEntry {
  key: string;
  domain: string;
  title: string;
  summary: string;
  aliases: readonly string[];
  availability: ControlAvailability;
  section?: string;
  tools?: readonly string[];
  fixLink?: CapabilityLinkTarget;
  note?: string;
}

export const CONTROL_CATALOG_ENTRIES: readonly ControlCatalogEntry[] = [
  {
    key: 'appearance.settings',
    domain: 'appearance',
    title: 'Appearance & Theme',
    summary:
      'Theme mode (auto/light/dark), preset theme, accent color, app icon, font size, density, high contrast, reduce motion, fonts, chat width.',
    aliases: [
      'appearance',
      'theme',
      'dark',
      'light',
      'accent',
      'icon',
      'font',
      'density',
      'motion',
      '外观',
      '主题',
      '暗色',
      '深色',
      '亮色',
      '字号',
      '字体',
      '图标',
      '密度',
      '动效',
    ],
    availability: 'available',
    section: 'appearance',
    tools: ['app_capabilities', 'app_settings_update', 'app_settings_reset'],
    fixLink: { scope: 'settings', page: 'appearance' },
  },
  {
    key: 'general.language',
    domain: 'general',
    title: 'Interface Language',
    summary: 'Switch TideHand desktop interface language between English and Simplified Chinese.',
    aliases: ['language', 'locale', 'chinese', 'english', '语言', '中文', '英文'],
    availability: 'available',
    section: 'language',
    tools: ['app_capabilities', 'app_settings_update'],
    fixLink: { scope: 'settings', page: 'general', target: 'general.language' },
  },
  {
    key: 'general.notifications',
    domain: 'general',
    title: 'Notifications',
    summary: 'Approval alerts, completion alerts, failure alerts, sound, and summary previews.',
    aliases: ['notification', 'sound', 'alert', '通知', '声音', '提示音', '提醒'],
    availability: 'available',
    section: 'notifications',
    tools: ['app_capabilities', 'app_settings_update', 'app_settings_reset'],
    fixLink: { scope: 'settings', page: 'notifications' },
  },
  {
    key: 'general.shortcuts',
    domain: 'general',
    title: 'Keyboard Shortcuts',
    summary:
      'Customize or reset global desktop shortcuts (search, inbox, sidebar, inspector, new item, find, switch host).',
    aliases: ['shortcut', 'hotkey', 'keybinding', '快捷键', '热键'],
    availability: 'available',
    section: 'shortcuts',
    tools: ['app_capabilities', 'app_settings_update', 'app_settings_reset'],
    fixLink: { scope: 'settings', page: 'shortcuts' },
  },
  {
    key: 'general.desktop_behavior',
    domain: 'general',
    title: 'Desktop Background Behavior',
    summary: 'Keep running in background and prevent sleep during active runs.',
    aliases: ['background', 'sleep', 'behavior', 'tray', '后台', '休眠', '防休眠', '驻留'],
    availability: 'available',
    section: 'desktop_behavior',
    tools: ['app_capabilities', 'app_settings_update'],
    fixLink: { scope: 'settings', page: 'general', target: 'general.keepRunningInBackground' },
  },
  {
    key: 'bot.profile_and_policy',
    domain: 'bot',
    title: 'Current BOT Profile & Permissions',
    summary:
      'Update current BOT name, summary, auto-compact threshold, memory review cadence, or tighten permission policy / disable shell. Widening permissions requires owner UI.',
    aliases: [
      'bot',
      'permission',
      'trust',
      'trusted',
      'shell',
      'compact',
      '权限',
      '高信任',
      '信任模式',
      '命令行',
      '助手',
      '压缩',
    ],
    availability: 'available',
    section: 'bot',
    tools: ['app_capabilities', 'update_bot', 'open_settings_link'],
    fixLink: { scope: 'executor_inspector', section: 'permissions' },
    note: 'Use update_bot (omit botId for the current BOT). AI may only tighten permissionPolicy or disable allowShell. To widen permissions or enable shell, call open_settings_link({ scope: "executor_inspector", section: "permissions" | "shell" }).',
  },
  {
    key: 'bot.model',
    domain: 'models',
    title: 'Current BOT Model Selection',
    summary:
      'Switch the current BOT to an existing enabled model connection or route via update_bot (takes effect on next turn).',
    aliases: ['model', 'route', 'switch', 'llm', '模型', '切换模型', '路由'],
    availability: 'available',
    section: 'models',
    tools: ['app_capabilities', 'update_bot'],
    fixLink: { scope: 'settings', page: 'models' },
  },
  {
    key: 'bot.user_profile',
    domain: 'memory',
    title: 'Global User Profile & Display Name',
    summary:
      'Owner display name (<= 64 chars, synced to group chats) and durable preferences shared across 1:1 BOTs (<= 2048 bytes, never secrets).',
    aliases: [
      'profile',
      'user',
      'name',
      'display name',
      'preference',
      '个人资料',
      '称呼',
      '姓名',
      '名字',
      '用户画像',
      '偏好',
    ],
    availability: 'available',
    section: 'user_profile',
    tools: ['app_capabilities', 'app_settings_update'],
    fixLink: { scope: 'settings', page: 'general', target: 'general.displayName' },
  },
  {
    key: 'capabilities.mcp',
    domain: 'capabilities',
    title: 'MCP Apps & Tools',
    summary:
      'Probe, enable/disable, or bind/unbind existing MCP servers and tools; use request_mcp_setup to prefill a new public HTTP(S) MCP server.',
    aliases: ['mcp', 'app', 'integration', 'connector', '应用', '插件', '工具服务'],
    availability: 'available',
    section: 'mcp',
    tools: ['app_capabilities', 'app_settings_update', 'request_mcp_setup', 'open_settings_link'],
    fixLink: { scope: 'settings', page: 'mcp' },
  },
  {
    key: 'capabilities.skills',
    domain: 'capabilities',
    title: 'Local & Workspace Skills',
    summary:
      'List, read, create, update, globally enable/disable (app_settings_update), or bind/unbind per executor (bind_skill). Marketplace/GitHub installs or deletions are currently in Settings -> Skills.',
    aliases: ['skill', 'skills', 'sop', '技能', '安装技能', '导入技能'],
    availability: 'available',
    section: 'skills',
    tools: [
      'app_capabilities',
      'app_settings_update',
      'create_skill',
      'update_skill',
      'read_skill',
      'bind_skill',
      'open_settings_link',
    ],
    fixLink: { scope: 'settings', page: 'skills' },
  },
  {
    key: 'capabilities.computer_use',
    domain: 'capabilities',
    title: 'Computer Use (macOS Desktop Automation)',
    summary:
      'Inspect Computer Use enablement, driver installation/status, and macOS Accessibility / Screen Recording permissions. Enabling requires owner UI.',
    aliases: [
      'computer',
      'cua',
      'desktop',
      'screen',
      'accessibility',
      'click',
      '电脑控制',
      '自动操作电脑',
      '桌面控制',
      '录屏',
      '辅助功能',
    ],
    availability: 'owner_ui_only',
    section: 'computer_use',
    tools: ['app_capabilities', 'open_settings_link'],
    fixLink: { scope: 'settings', page: 'browser', target: 'local.computerUse' },
    note: 'Owner must toggle Computer Use and grant macOS permissions in Settings -> Apps -> Local.',
  },
  {
    key: 'capabilities.browser',
    domain: 'capabilities',
    title: 'Built-in Browser & Profiles',
    summary:
      'Inspect built-in Chromium browser enablement, allowed domains, and persistent profiles. Toggling or editing profiles requires owner UI.',
    aliases: ['browser', 'chromium', 'profile', 'cookie', '浏览器', '内置浏览器'],
    availability: 'owner_ui_only',
    section: 'browser',
    tools: ['app_capabilities', 'open_settings_link'],
    fixLink: { scope: 'settings', page: 'browser', target: 'local.browser' },
  },
  {
    key: 'models.providers_and_keys',
    domain: 'models',
    title: 'Model Providers, API Keys & OAuth',
    summary:
      'Read redacted model catalog via app_capabilities(scope="control", section="models"). Adding providers or editing API keys/OAuth requires Settings -> Models.',
    aliases: [
      'provider',
      'api',
      'key',
      'oauth',
      'openai',
      'anthropic',
      'deepseek',
      '供应商',
      '密钥',
      '模型配置',
      '登录',
    ],
    availability: 'owner_ui_only',
    section: 'models',
    tools: ['app_capabilities', 'open_settings_link'],
    fixLink: { scope: 'settings', page: 'models' },
  },
  {
    key: 'permissions.folders_and_vault',
    domain: 'permissions',
    title: 'Authorized Folders, Approval Rules & Vault',
    summary: 'Manage authorized external folders, saved approval rules, SSH tool toggle, and encrypted Vault secrets.',
    aliases: ['folder', 'vault', 'secret', 'ssh', 'rule', '授权目录', '保险库', '凭据', '审批规则', '权限设置'],
    availability: 'owner_ui_only',
    tools: ['request_secret_handoff', 'vault_list', 'open_settings_link'],
    fixLink: { scope: 'settings', page: 'permissions' },
  },
  {
    key: 'connections.channels',
    domain: 'connections',
    title: 'External IM Channels & Webhooks',
    summary: 'Connect Feishu, Telegram, WeChat, Slack, or Discord channels and configure inbound webhooks.',
    aliases: [
      'channel',
      'feishu',
      'telegram',
      'wechat',
      'weixin',
      'slack',
      'discord',
      'webhook',
      '通道',
      '飞书',
      '微信',
    ],
    availability: 'owner_ui_only',
    tools: ['open_settings_link'],
    fixLink: { scope: 'settings', page: 'channels' },
  },
  {
    key: 'connections.remote_pairing',
    domain: 'connections',
    title: 'Remote Access, Mobile Pairing & ACL',
    summary: 'Manage remote device QR pairing, relay server, and family/member ACL permissions.',
    aliases: ['remote', 'mobile', 'pair', 'qr', 'relay', 'acl', '远程', '手机', '配对', '中继'],
    availability: 'owner_ui_only',
    tools: ['open_settings_link'],
    fixLink: { scope: 'settings', page: 'remote' },
  },
  {
    key: 'connections.outbound_mcp',
    domain: 'connections',
    title: 'Outbound MCP Server (External Agent Connections)',
    summary:
      'Expose authorized TideHand BOTs, memories, Projects, and Flows over local Streamable HTTP MCP or stdio shim for Claude Code, Cursor, Codex, and Antigravity.',
    aliases: [
      'mcp',
      'mcp server',
      'outbound mcp',
      'claude code',
      'cursor',
      'codex',
      'antigravity',
      'stdio',
      '对外 mcp',
      '外部 agent',
      '本地 mcp',
    ],
    availability: 'owner_ui_only',
    tools: ['open_settings_link'],
    fixLink: { scope: 'settings', page: 'remote', target: 'remote.outboundMcp' },
  },
  {
    key: 'system.diagnostics_usage_quota',
    domain: 'system',
    title: 'Diagnostics, Token Usage & Provider Quota',
    summary: 'Read-only runtime health, recent failures, 7-day token usage, and provider quota windows.',
    aliases: ['diagnostics', 'log', 'usage', 'token', 'quota', 'health', '诊断', '日志', '用量', '额度'],
    availability: 'available',
    section: 'diagnostics',
    tools: ['app_capabilities', 'open_settings_link'],
    fixLink: { scope: 'settings', page: 'diagnostics' },
  },
  // Explicitly tracked non-exposed product areas so discovery distinguishes missing APIs from permission denials.
  {
    key: 'system.updates',
    domain: 'system',
    title: 'App Updates & Release Channel',
    summary: 'Check for TideHand updates, switch update channels, and install desktop updates.',
    aliases: ['update', 'upgrade', 'version', 'release', '更新', '升级', '版本'],
    availability: 'not_exposed',
    fixLink: { scope: 'settings', page: 'updates' },
    note: 'Not exposed as an AI mutation tool; direct the user to Settings -> Updates via open_settings_link.',
  },
  {
    key: 'system.data_and_backups',
    domain: 'system',
    title: 'Data Storage, Backups & Export',
    summary: 'Workspace storage location, portable ZIP export/import, and workspace backup restoration.',
    aliases: ['data', 'backup', 'export', 'import', 'storage', 'reset', '数据', '备份', '导出', '存储'],
    availability: 'not_exposed',
    fixLink: { scope: 'settings', page: 'data' },
    note: 'Data deletion, backup, and migration are owner-only UI operations.',
  },
  {
    key: 'input.voice_dictation',
    domain: 'input',
    title: 'Voice Dictation & Microphone',
    summary: 'Speech-to-text provider, local dictation models, hotwords, and microphone selection.',
    aliases: ['voice', 'dictation', 'mic', 'microphone', 'speech', '语音', '听写', '麦克风'],
    availability: 'not_exposed',
    fixLink: { scope: 'settings', page: 'voice' },
    note: 'Voice settings are configured directly in Settings -> Voice.',
  },
];

const HAN_RE = /[\u3400-\u4dbf\u4e00-\u9fff]/u;
const WORD_RE = /[a-z0-9]+|[\u3400-\u4dbf\u4e00-\u9fff]+/gu;

function wordsOf(text: string): string[] {
  return text.toLowerCase().match(WORD_RE) ?? [];
}

function stemLatin(word: string): string {
  if (HAN_RE.test(word)) return word;
  let out = word;
  if (out.length > 3 && out.endsWith('s') && !out.endsWith('ss')) out = out.slice(0, -1);
  if (out.length > 5 && out.endsWith('ing')) out = out.slice(0, -3);
  else if (out.length > 4 && out.endsWith('ed')) out = out.slice(0, -2);
  if (out.length > 3 && out.endsWith('e')) out = out.slice(0, -1);
  return out;
}

/**
 * Ranks control-catalog entries using bilingual tokenization (Latin stemming +
 * Han sub-term extraction) weighted by inverse document frequency so specific
 * action terms outrank generic words like "settings" or "设置".
 */
export function searchControlCatalog(query?: string, limit = 6): ControlCatalogEntry[] {
  const trimmed = query?.trim() ?? '';
  if (!trimmed) return CONTROL_CATALOG_ENTRIES.slice(0, limit);

  const indexed = CONTROL_CATALOG_ENTRIES.map((entry) => {
    const nameWords = wordsOf(
      [entry.key, entry.domain, entry.title, ...entry.aliases, ...(entry.tools ?? [])].join(' '),
    );
    return {
      entry,
      latinNames: new Set(nameWords.filter((w) => !HAN_RE.test(w)).map(stemLatin)),
      hanNames: nameWords.filter((w) => HAN_RE.test(w)),
      summaryLower: entry.summary.toLowerCase(),
      summaryLatin: new Set(
        wordsOf(entry.summary)
          .filter((w) => !HAN_RE.test(w))
          .map(stemLatin),
      ),
    };
  });

  const hanVocab = new Set(indexed.flatMap((row) => row.hanNames));
  const units = new Set<string>();
  for (const word of wordsOf(trimmed)) {
    if (!HAN_RE.test(word)) {
      if (word.length > 1) units.add(stemLatin(word));
      continue;
    }
    units.add(word);
    for (const known of hanVocab) {
      if (word.includes(known) || (word.length >= 2 && known.includes(word))) {
        units.add(known);
      }
    }
  }

  const scores = new Map<ControlCatalogEntry, number>();
  const lowerQuery = trimmed.toLowerCase();
  for (const row of indexed) {
    if (row.entry.key.toLowerCase() === lowerQuery) {
      scores.set(row.entry, 1_000_000);
    }
  }

  for (const unit of units) {
    const isHan = HAN_RE.test(unit);
    const hits = indexed.map((row) => {
      if (isHan) {
        if (row.hanNames.includes(unit)) return 3;
        if (row.hanNames.some((h) => h.includes(unit))) return 2;
        if (row.summaryLower.includes(unit)) return 1;
        return 0;
      }
      if (row.latinNames.has(unit)) return 3;
      if (row.summaryLatin.has(unit)) return 1;
      return 0;
    });
    const df = hits.filter((w) => w > 0).length;
    if (df === 0) continue;
    const idf = Math.log(1 + indexed.length / df);
    hits.forEach((weight, idx) => {
      if (weight > 0) {
        const entry = indexed[idx]!.entry;
        scores.set(entry, (scores.get(entry) ?? 0) + weight * idf);
      }
    });
  }

  const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1]);
  if (ranked.length === 0) return [];
  const best = ranked[0]![1];
  return ranked
    .filter(([, score]) => score >= best * 0.2)
    .slice(0, limit)
    .map(([entry]) => entry);
}

export function isSettingsPlaceControl(
  link: CapabilityLinkTarget | undefined,
): link is { scope: 'settings'; page: SettingsPlaceId; target?: string } {
  return link?.scope === 'settings';
}
