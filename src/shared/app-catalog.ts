export type AppCatalogCategory = 'productivity' | 'development' | 'macos' | 'knowledge';
export type McpTransportKind = 'stdio' | 'http';
export type McpAuthKind = 'none' | 'headers' | 'oauth';

export interface AppCatalogCredentialField {
  kind: 'header' | 'env';
  key: string;
  label: string;
  labelZh: string;
  prefix?: string;
  placeholder?: string;
}

export interface AppCatalogEntry {
  id: string;
  name: string;
  nameZh?: string;
  tagline: string;
  taglineZh: string;
  category: AppCatalogCategory;
  transport: McpTransportKind;
  authKind: McpAuthKind;
  url?: string;
  command?: string;
  args?: readonly string[];
  credentialField?: AppCatalogCredentialField;
  macAutomation?: readonly string[];
  multiAccount?: boolean;
  docsUrl?: string;
}

/**
 * Static curated catalog of standalone-ready applications that connect directly
 * from a local Mac without requiring a TideHand-hosted relay server.
 */
export const APP_CATALOG: readonly AppCatalogEntry[] = [
  {
    id: 'notion',
    name: 'Notion',
    tagline: 'Pages, databases, and workspace search',
    taglineZh: '文档页面、数据库与工作区检索',
    category: 'productivity',
    transport: 'http',
    authKind: 'oauth',
    url: 'https://mcp.notion.com/mcp',
    multiAccount: true,
    docsUrl: 'https://developers.notion.com/docs/mcp',
  },
  {
    id: 'linear',
    name: 'Linear',
    tagline: 'Issues, cycles, triage, and project updates',
    taglineZh: '任务议题、迭代周期与项目进度',
    category: 'development',
    transport: 'http',
    authKind: 'oauth',
    url: 'https://mcp.linear.app/mcp',
    multiAccount: true,
    docsUrl: 'https://linear.app/docs/mcp',
  },
  {
    id: 'feishu-docs',
    name: 'Feishu',
    nameZh: '飞书云文档',
    tagline: 'Cloud documents, messages, and groups',
    taglineZh: '飞书云文档读写与消息群组检索',
    category: 'productivity',
    transport: 'http',
    authKind: 'oauth',
    url: 'https://mcp.feishu.cn/mcp',
    multiAccount: true,
    docsUrl: 'https://open.feishu.cn/',
  },
  {
    id: 'figma',
    name: 'Figma',
    tagline: 'Design files, frames, and component specs',
    taglineZh: '设计稿、画板与组件规范读取',
    category: 'productivity',
    transport: 'http',
    authKind: 'oauth',
    url: 'https://mcp.figma.com/mcp',
    multiAccount: true,
    docsUrl: 'https://developers.figma.com/',
  },
  {
    id: 'github',
    name: 'GitHub',
    tagline: 'Repositories, pull requests, issues, and code',
    taglineZh: '代码仓库、PR、议题与代码检索',
    category: 'development',
    transport: 'http',
    authKind: 'headers',
    url: 'https://api.githubcopilot.com/mcp/',
    credentialField: {
      kind: 'header',
      key: 'Authorization',
      prefix: 'Bearer ',
      label: 'Personal Access Token',
      labelZh: 'GitHub 访问令牌（PAT）',
      placeholder: 'ghp_... or github_pat_...',
    },
    docsUrl: 'https://github.com/github/github-mcp-server',
  },
  {
    id: 'atlassian',
    name: 'Atlassian',
    tagline: 'Jira issues and Confluence knowledge base',
    taglineZh: 'Jira 议题与 Confluence 知识库',
    category: 'productivity',
    transport: 'http',
    authKind: 'oauth',
    url: 'https://mcp.atlassian.com/v1/mcp',
    multiAccount: true,
    docsUrl: 'https://support.atlassian.com/',
  },
  {
    id: 'apple-apps',
    name: 'Apple Apps',
    nameZh: 'Apple 原生应用',
    tagline: 'Mail, Calendar, Notes, Reminders, Contacts on this Mac',
    taglineZh: '本机邮件、日历、备忘录、提醒事项与通讯录',
    category: 'macos',
    transport: 'stdio',
    authKind: 'none',
    command: 'npx',
    args: ['-y', 'mcp-icloud@2.1.4'],
    macAutomation: ['calendar', 'contacts', 'mail', 'notes', 'reminders', 'messages', 'safari'],
    docsUrl: 'https://github.com/MrGo2/icloud-mcp',
  },
  {
    id: 'vercel',
    name: 'Vercel',
    tagline: 'Deployments, projects, and runtime logs',
    taglineZh: '项目部署、域名与运行日志',
    category: 'development',
    transport: 'http',
    authKind: 'oauth',
    url: 'https://mcp.vercel.com',
    multiAccount: true,
    docsUrl: 'https://vercel.com/docs/mcp',
  },
  {
    id: 'supabase',
    name: 'Supabase',
    tagline: 'Databases, migrations, and project config',
    taglineZh: '数据库查询、迁移与项目配置',
    category: 'development',
    transport: 'http',
    authKind: 'oauth',
    url: 'https://mcp.supabase.com/mcp',
    multiAccount: true,
    docsUrl: 'https://supabase.com/docs/guides/getting-started/mcp',
  },
  {
    id: 'sentry',
    name: 'Sentry',
    tagline: 'Error tracking, stack traces, and releases',
    taglineZh: '线上报错追踪、堆栈分析与发布版本',
    category: 'development',
    transport: 'http',
    authKind: 'oauth',
    url: 'https://mcp.sentry.dev/mcp',
    multiAccount: true,
    docsUrl: 'https://docs.sentry.io/',
  },
  {
    id: 'cloudflare-docs',
    name: 'Cloudflare Docs',
    tagline: 'Official Workers, Pages, and platform docs',
    taglineZh: 'Cloudflare 官方文档检索（免登录）',
    category: 'knowledge',
    transport: 'http',
    authKind: 'none',
    url: 'https://docs.mcp.cloudflare.com/mcp',
    docsUrl: 'https://developers.cloudflare.com/',
  },
  {
    id: 'context7',
    name: 'Context7',
    tagline: 'Up-to-date library and framework documentation',
    taglineZh: '实时开发库与框架官方文档查询',
    category: 'knowledge',
    transport: 'http',
    authKind: 'none',
    url: 'https://mcp.context7.com/mcp',
    docsUrl: 'https://context7.com/',
  },
];

export function findAppCatalogEntry(id: string): AppCatalogEntry | undefined {
  return APP_CATALOG.find((entry) => entry.id === id);
}
