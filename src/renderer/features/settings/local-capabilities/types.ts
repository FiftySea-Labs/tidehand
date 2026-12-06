import type { LocalApiScope, WebSearchProviderOption } from '../capability-types';

export type LocalSectionFilter = 'all' | 'search' | 'browser' | 'localApi' | 'computer';
export type LocalCapabilityScope = Exclude<LocalSectionFilter, 'all'>;

export interface WebSearchTestResult {
  ok: true;
  provider: string;
  resultCount: number;
  latencyMs: number;
  sampleTitle?: string;
}

export interface LocalApiHealthResult {
  ok: boolean;
  running: boolean;
  statusCode?: number;
  latencyMs?: number;
  baseUrl?: string;
}

export interface PendingConfirm {
  title: string;
  body: string;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => Promise<void>;
}

export const WEB_SEARCH_PROVIDERS = [
  { value: 'auto' as WebSearchProviderOption, labelKey: 'desktop.settingsCapabilities.webSearch.auto' as const },
  { value: 'tavily' as WebSearchProviderOption, labelKey: 'desktop.settingsCapabilities.webSearch.tavily' as const },
  { value: 'brave' as WebSearchProviderOption, labelKey: 'desktop.settingsCapabilities.webSearch.brave' as const },
  { value: 'exa' as WebSearchProviderOption, labelKey: 'desktop.settingsCapabilities.webSearch.exa' as const },
  {
    value: 'firecrawl' as WebSearchProviderOption,
    labelKey: 'desktop.settingsCapabilities.webSearch.firecrawl' as const,
  },
  { value: 'searxng' as WebSearchProviderOption, labelKey: 'desktop.settingsCapabilities.webSearch.searxng' as const },
] as const;

export const ALL_SCOPES = [
  { value: 'bots:read' as LocalApiScope, labelKey: 'desktop.settingsCapabilities.scope.botsRead' as const },
  { value: 'flows:read' as LocalApiScope, labelKey: 'desktop.settingsCapabilities.scope.flowsRead' as const },
  { value: 'runs:write' as LocalApiScope, labelKey: 'desktop.settingsCapabilities.scope.runsWrite' as const },
] as const;

export function formatDetectedSourceLabel(source: string): string {
  if (source === 'deepseek') return 'DeepSeek';
  if (source === 'exa_keyless') return 'Exa Keyless';
  if (source === 'codex') return 'Codex';
  return source;
}

export function redactProxyUrlForTitle(raw?: string): string {
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return raw.replace(/\/\/[^/@]+@/u, '//***@');
  }
}

export function formatCompactTimestamp(ts: number | undefined, locale?: string): string {
  if (!ts) return '';
  try {
    return new Intl.DateTimeFormat(locale || undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(ts));
  } catch {
    return new Date(ts).toISOString().slice(0, 16);
  }
}
