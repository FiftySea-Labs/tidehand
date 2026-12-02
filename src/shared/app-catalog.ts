import type { SharedStaticKey } from '@tidehand/i18n/shared';

export type AppCatalogCategory = 'productivity' | 'development' | 'macos' | 'knowledge';
export type McpTransportKind = 'stdio' | 'http';
export type McpAuthKind = 'none' | 'headers' | 'oauth';

export interface AppCatalogCredentialField {
  kind: 'header' | 'env';
  key: string;
  labelKey: SharedStaticKey;
  prefix?: string;
  placeholder?: string;
}

export interface AppCatalogEntry {
  id: string;
  name: string;
  nameKey: SharedStaticKey;
  taglineKey: SharedStaticKey;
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
    nameKey: 'presets.appCatalog.notion.name',
    taglineKey: 'presets.appCatalog.notion.tagline',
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
    nameKey: 'presets.appCatalog.linear.name',
    taglineKey: 'presets.appCatalog.linear.tagline',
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
    nameKey: 'presets.appCatalog.feishuDocs.name',
    taglineKey: 'presets.appCatalog.feishuDocs.tagline',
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
    nameKey: 'presets.appCatalog.figma.name',
    taglineKey: 'presets.appCatalog.figma.tagline',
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
    nameKey: 'presets.appCatalog.github.name',
    taglineKey: 'presets.appCatalog.github.tagline',
    category: 'development',
    transport: 'http',
    authKind: 'headers',
    url: 'https://api.githubcopilot.com/mcp/',
    credentialField: {
      kind: 'header',
      key: 'Authorization',
      prefix: 'Bearer ',
      labelKey: 'presets.appCatalog.github.patLabel',
      placeholder: 'ghp_... or github_pat_...',
    },
    docsUrl: 'https://github.com/github/github-mcp-server',
  },
  {
    id: 'atlassian',
    name: 'Atlassian',
    nameKey: 'presets.appCatalog.atlassian.name',
    taglineKey: 'presets.appCatalog.atlassian.tagline',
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
    nameKey: 'presets.appCatalog.appleApps.name',
    taglineKey: 'presets.appCatalog.appleApps.tagline',
    category: 'macos',
    transport: 'stdio',
    authKind: 'none',
    command: 'npx',
    args: ['-y', 'mcp-icloud@2.2.2'],
    macAutomation: ['calendar', 'contacts', 'mail', 'notes', 'reminders', 'messages', 'safari'],
    docsUrl: 'https://github.com/MrGo2/icloud-mcp',
  },
  {
    id: 'vercel',
    name: 'Vercel',
    nameKey: 'presets.appCatalog.vercel.name',
    taglineKey: 'presets.appCatalog.vercel.tagline',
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
    nameKey: 'presets.appCatalog.supabase.name',
    taglineKey: 'presets.appCatalog.supabase.tagline',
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
    nameKey: 'presets.appCatalog.sentry.name',
    taglineKey: 'presets.appCatalog.sentry.tagline',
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
    nameKey: 'presets.appCatalog.cloudflareDocs.name',
    taglineKey: 'presets.appCatalog.cloudflareDocs.tagline',
    category: 'knowledge',
    transport: 'http',
    authKind: 'none',
    url: 'https://docs.mcp.cloudflare.com/mcp',
    docsUrl: 'https://developers.cloudflare.com/',
  },
  {
    id: 'context7',
    name: 'Context7',
    nameKey: 'presets.appCatalog.context7.name',
    taglineKey: 'presets.appCatalog.context7.tagline',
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
