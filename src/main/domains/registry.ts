import { HostError, type Handlers } from '../../shared/host';
import { optionalText } from './common';
import { resolveRuntimeFetch } from '../platform/runtime-fetch';

export interface RegistryInputFieldHint {
  name: string;
  description?: string;
  required?: boolean;
  secret?: boolean;
  defaultValue?: string;
}

export interface RegistryMcpEntry {
  id: string;
  name: string;
  description: string;
  transport: 'stdio' | 'http';
  command?: string;
  args?: string[];
  url?: string;
  envVars?: RegistryInputFieldHint[];
  headers?: RegistryInputFieldHint[];
  repository?: string;
  version?: string;
  verified?: boolean;
}

export interface RegistryAcpEntry {
  id: string;
  name: string;
  description: string;
  command: string;
  args: string[];
  homepage: string;
  builtin?: boolean;
}

export const DEFAULT_MCP_REGISTRY_URL = 'https://registry.modelcontextprotocol.io/v0/servers';

const CURATED_FALLBACK_MCP: readonly RegistryMcpEntry[] = [
  {
    id: 'io.modelcontextprotocol/filesystem',
    name: 'Filesystem',
    description: 'Read, write, and search files within explicitly approved directories.',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem'],
    repository: 'https://github.com/modelcontextprotocol/servers',
    verified: true,
  },
  {
    id: 'io.modelcontextprotocol/github',
    name: 'GitHub',
    description: 'Issues, pull requests, repositories, and code search via GitHub API.',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-github'],
    envVars: [
      {
        name: 'GITHUB_PERSONAL_ACCESS_TOKEN',
        description: 'GitHub Personal Access Token for repository API access.',
        required: true,
        secret: true,
      },
    ],
    repository: 'https://github.com/modelcontextprotocol/servers',
    verified: true,
  },
  {
    id: 'io.modelcontextprotocol/fetch',
    name: 'Fetch',
    description: 'Fetch and convert web pages into clean Markdown for LLM consumption.',
    transport: 'stdio',
    command: 'uvx',
    args: ['mcp-server-fetch'],
    repository: 'https://github.com/modelcontextprotocol/servers',
    verified: true,
  },
  {
    id: 'io.modelcontextprotocol/postgres',
    name: 'PostgreSQL',
    description: 'Read-only schema inspection and SQL queries against PostgreSQL databases.',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-postgres'],
    repository: 'https://github.com/modelcontextprotocol/servers',
    verified: true,
  },
  {
    id: 'io.modelcontextprotocol/playwright',
    name: 'Playwright',
    description: 'Accessibility-tree browser automation powered by Microsoft Playwright.',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@playwright/mcp@latest'],
    repository: 'https://github.com/microsoft/playwright-mcp',
    verified: true,
  },
  {
    id: 'io.modelcontextprotocol/sequential-thinking',
    name: 'Sequential Thinking',
    description: 'Structured step-by-step reasoning and hypothesis revision tool.',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-sequential-thinking'],
    repository: 'https://github.com/modelcontextprotocol/servers',
    verified: true,
  },
];

export const CURATED_ACP_REGISTRY: readonly RegistryAcpEntry[] = [
  {
    id: 'codex',
    name: 'OpenAI Codex',
    description: 'Built-in OpenAI Codex harness with native thread resume and managed runtime.',
    command: 'codex',
    args: ['app-server'],
    homepage: 'https://github.com/openai/codex',
    builtin: true,
  },
  {
    id: 'claude-code',
    name: 'Claude Code',
    description: 'Anthropic Claude Code CLI harness with controlled MCP bridge.',
    command: 'claude',
    args: [],
    homepage: 'https://docs.anthropic.com/en/docs/claude-code',
    builtin: true,
  },
  {
    id: 'opencode',
    name: 'OpenCode ACP',
    description: 'Open-source coding agent speaking Agent Client Protocol over stdio.',
    command: 'opencode',
    args: ['acp'],
    homepage: 'https://opencode.ai',
    builtin: true,
  },
  {
    id: 'antigravity',
    name: 'Google Antigravity',
    description: 'Google Antigravity CLI agent runtime with native ACP integration.',
    command: 'antigravity',
    args: ['acp'],
    homepage: 'https://antigravity.google',
    builtin: true,
  },
  {
    id: 'deepseek-harness',
    name: 'DeepSeek Harness (ACP)',
    description: 'DeepSeek open-source plugin agent harness running over ACP v1 (`dsh --profile acp`).',
    command: 'dsh',
    args: ['--profile', 'acp'],
    homepage: 'https://github.com/deepseek-ai/deepseek-harness',
  },
  {
    id: 'gemini-cli',
    name: 'Gemini CLI (ACP Plugin)',
    description: 'Google Gemini CLI running as a standalone ACP plugin engine.',
    command: 'npx',
    args: ['-y', '@google/gemini-cli', '--experimental-acp'],
    homepage: 'https://github.com/google-gemini/gemini-cli',
  },
];

function validateRegistryUrl(raw: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new HostError('REGISTRY_URL_INVALID');
  }
  if (parsed.protocol !== 'https:') {
    throw new HostError('REGISTRY_URL_INVALID');
  }
  return parsed;
}

const GENERIC_MCP_SLUGS = new Set([
  'mcp',
  'server',
  'mcp-server',
  'mcpserver',
  'app',
  'api',
  'client',
  'service',
  'index',
  'main',
]);

const COMMON_REVERSE_DNS_TLDS = new Set([
  'com',
  'io',
  'org',
  'net',
  'ai',
  'dev',
  'app',
  'co',
  'cloud',
  'tech',
  'me',
  'xyz',
  'gg',
  'sh',
  'cn',
]);

function humanizeSlug(raw: string): string {
  const parts = raw
    .split(/[-_.\s]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (!parts.length) return raw;
  return parts
    .map((part) => {
      if (part.toLowerCase() === 'mcp') return 'MCP';
      if (part.toLowerCase() === 'ai') return 'AI';
      if (part.toLowerCase() === 'api') return 'API';
      if (part.toLowerCase() === 'sql') return 'SQL';
      if (part.toLowerCase() === 'http') return 'HTTP';
      if (part.toLowerCase() === 'github') return 'GitHub';
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(' ');
}

/**
 * Derives a clear, human-readable display name for an MCP Registry server entry.
 * Prefers explicit upstream `title`; otherwise expands generic slugs (e.g. `mcp`)
 * using the reverse-DNS namespace (e.g. `com.longbridge/mcp` -> `Longbridge MCP`).
 */
export function deriveRegistryDisplayName(serverName: string, rawTitle?: unknown): string {
  const title = typeof rawTitle === 'string' ? rawTitle.trim() : '';
  if (title) return title.slice(0, 120);
  const slashIdx = serverName.lastIndexOf('/');
  if (slashIdx < 0) return humanizeSlug(serverName);

  const namespace = serverName.slice(0, slashIdx).trim();
  const slug = serverName.slice(slashIdx + 1).trim();
  const nsSegments = namespace
    .split('.')
    .map((s) => s.trim())
    .filter(Boolean);
  // Strip leading reverse-DNS TLD (`com`, `io`, `org`, ...) and hosting prefix (`github`, `gitlab`).
  let meaningful = nsSegments.filter((seg, idx) => !(idx === 0 && COMMON_REVERSE_DNS_TLDS.has(seg.toLowerCase())));
  if (
    meaningful.length > 1 &&
    (meaningful[0]!.toLowerCase() === 'github' || meaningful[0]!.toLowerCase() === 'gitlab')
  ) {
    meaningful = meaningful.slice(1);
  }
  const brand = meaningful.length > 0 ? meaningful.join(' ') : namespace;

  if (!slug || GENERIC_MCP_SLUGS.has(slug.toLowerCase())) {
    const brandLabel = humanizeSlug(brand);
    const suffix = slug.toLowerCase() === 'mcp' || slug.toLowerCase() === 'mcp-server' ? 'MCP' : humanizeSlug(slug);
    if (!suffix) return brandLabel;
    return brandLabel.toLowerCase().includes(suffix.toLowerCase()) ? brandLabel : `${brandLabel} ${suffix}`;
  }

  return humanizeSlug(slug);
}

/** Compares dotted numeric SemVer-like strings descending (higher version wins). */
export function compareSemverDesc(a?: string, b?: string): number {
  const parse = (v?: string): number[] => {
    if (!v) return [];
    const core = v.replace(/^v/i, '').split('-')[0] ?? '';
    return core
      .split('.')
      .map((n) => Number.parseInt(n, 10))
      .map((n) => (Number.isFinite(n) ? n : 0));
  };
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return (b ?? '').localeCompare(a ?? '');
}

interface NormalizedCandidate {
  entry: RegistryMcpEntry;
  isLatest: boolean;
  updatedAtMs: number;
}

function parseRegistryFieldHints(raw: unknown): RegistryInputFieldHint[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: RegistryInputFieldHint[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const name = typeof rec.name === 'string' ? rec.name.trim() : '';
    if (!name || name.length > 80) continue;
    const description =
      typeof rec.description === 'string' && rec.description.trim() ? rec.description.trim().slice(0, 200) : undefined;
    const required = rec.isRequired === true || rec.required === true;
    const secret = rec.isSecret === true || rec.secret === true || /token|key|secret|pass|auth|cookie/i.test(name);
    const defaultValue = typeof rec.default === 'string' && rec.default ? rec.default.slice(0, 200) : undefined;
    out.push({
      name,
      ...(description ? { description } : {}),
      ...(required ? { required: true } : {}),
      ...(secret ? { secret: true } : {}),
      ...(defaultValue ? { defaultValue } : {}),
    });
    if (out.length >= 16) break;
  }
  return out.length ? out : undefined;
}

function normalizeRemoteServer(item: unknown): NormalizedCandidate | null {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const raw = item as Record<string, unknown>;
  const server = (raw.server && typeof raw.server === 'object' ? raw.server : raw) as Record<string, unknown>;
  const rawMeta = (raw._meta && typeof raw._meta === 'object' ? raw._meta : server._meta) as
    | Record<string, unknown>
    | undefined;
  const officialMeta =
    rawMeta?.['io.modelcontextprotocol.registry/official'] &&
    typeof rawMeta['io.modelcontextprotocol.registry/official'] === 'object'
      ? (rawMeta['io.modelcontextprotocol.registry/official'] as Record<string, unknown>)
      : undefined;
  const isLatest = officialMeta?.isLatest === true;
  const updatedAtRaw =
    typeof officialMeta?.updatedAt === 'string'
      ? officialMeta.updatedAt
      : typeof officialMeta?.publishedAt === 'string'
        ? officialMeta.publishedAt
        : '';
  const updatedAtMs = updatedAtRaw ? Date.parse(updatedAtRaw) || 0 : 0;

  const name = typeof server.name === 'string' ? server.name.trim() : '';
  if (!name) return null;
  const displayName = deriveRegistryDisplayName(name, server.title);
  const description = typeof server.description === 'string' ? server.description.trim().slice(0, 240) : '';
  const version = typeof server.version === 'string' ? server.version.trim().slice(0, 48) : undefined;
  const repoObj = server.repository as { url?: unknown } | undefined;
  const repository = typeof repoObj?.url === 'string' ? repoObj.url.trim() : undefined;

  // Prefer remote streamable HTTP endpoint if declared, otherwise derive npx/uvx stdio command from packages.
  if (Array.isArray(server.remotes)) {
    const httpRemote = server.remotes.find((r): r is { url: string; headers?: unknown } =>
      Boolean(
        r &&
          typeof r === 'object' &&
          typeof (r as { url?: unknown }).url === 'string' &&
          (r as { url: string }).url.startsWith('https://'),
      ),
    );
    if (httpRemote) {
      const headers = parseRegistryFieldHints(httpRemote.headers);
      return {
        isLatest,
        updatedAtMs,
        entry: {
          id: name,
          name: displayName,
          description,
          transport: 'http',
          url: httpRemote.url,
          ...(headers ? { headers } : {}),
          repository,
          version,
        },
      };
    }
  }

  if (Array.isArray(server.packages)) {
    for (const pkg of server.packages) {
      if (!pkg || typeof pkg !== 'object') continue;
      const rec = pkg as Record<string, unknown>;
      const regType =
        typeof rec.registryType === 'string'
          ? rec.registryType.toLowerCase()
          : typeof rec.registry_name === 'string'
            ? rec.registry_name.toLowerCase()
            : '';
      const identifier =
        typeof rec.identifier === 'string'
          ? rec.identifier.trim()
          : typeof rec.name === 'string'
            ? rec.name.trim()
            : '';
      if (!identifier) continue;
      const envVars = parseRegistryFieldHints(rec.environmentVariables ?? rec.environment_variables);
      if (regType === 'npm') {
        return {
          isLatest,
          updatedAtMs,
          entry: {
            id: name,
            name: displayName,
            description,
            transport: 'stdio',
            command: 'npx',
            args: ['-y', identifier],
            ...(envVars ? { envVars } : {}),
            repository,
            version,
          },
        };
      }
      if (regType === 'pypi') {
        return {
          isLatest,
          updatedAtMs,
          entry: {
            id: name,
            name: displayName,
            description,
            transport: 'stdio',
            command: 'uvx',
            args: [identifier],
            ...(envVars ? { envVars } : {}),
            repository,
            version,
          },
        };
      }
    }
  }

  return null;
}

function deduplicateRegistryCandidates(candidates: readonly NormalizedCandidate[]): RegistryMcpEntry[] {
  const bestById = new Map<string, NormalizedCandidate>();
  for (const cand of candidates) {
    const existing = bestById.get(cand.entry.id);
    if (!existing) {
      bestById.set(cand.entry.id, cand);
      continue;
    }
    // Prefer official isLatest flag, then higher SemVer, then newer timestamp.
    const replace =
      (cand.isLatest && !existing.isLatest) ||
      (cand.isLatest === existing.isLatest && compareSemverDesc(cand.entry.version, existing.entry.version) < 0) ||
      (cand.isLatest === existing.isLatest &&
        compareSemverDesc(cand.entry.version, existing.entry.version) === 0 &&
        cand.updatedAtMs > existing.updatedAtMs);
    if (replace) bestById.set(cand.entry.id, cand);
  }
  return [...bestById.values()].map((c) => c.entry);
}

export interface SearchMcpRegistryOptions {
  query?: string;
  limit?: number;
  registryUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export async function searchMcpRegistry(options: SearchMcpRegistryOptions = {}): Promise<{
  source: 'online' | 'fallback';
  entries: RegistryMcpEntry[];
}> {
  const query = (options.query ?? '').trim();
  const limit = Math.max(1, Math.min(40, Math.floor(options.limit ?? 20)));
  const fetchLimit = Math.min(100, Math.max(limit * 3, 30));
  const baseUrl = validateRegistryUrl(options.registryUrl ?? DEFAULT_MCP_REGISTRY_URL);

  const buildUrl = (withLatest: boolean): URL => {
    const next = new URL(baseUrl.toString());
    if (query) next.searchParams.set('search', query);
    if (withLatest) next.searchParams.set('version', 'latest');
    next.searchParams.set('limit', String(fetchLimit));
    return next;
  };

  const fetchImpl = await resolveRuntimeFetch(options.fetchImpl);
  const timeoutMs = options.timeoutMs ?? 6_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    let res = await fetchImpl(buildUrl(true).toString(), {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok && res.status === 400) {
      res = await fetchImpl(buildUrl(false).toString(), {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
    }
    if (res.ok) {
      const payload = (await res.json()) as { servers?: unknown[] };
      const list = Array.isArray(payload?.servers) ? payload.servers : [];
      const candidates = list
        .map(normalizeRemoteServer)
        .filter((entry): entry is NormalizedCandidate => entry !== null);
      const deduped = deduplicateRegistryCandidates(candidates).slice(0, limit);
      if (deduped.length > 0 || query) {
        return { source: 'online', entries: deduped };
      }
    }
  } catch {
    // Offline or registry unreachable — gracefully serve curated offline catalog.
  } finally {
    clearTimeout(timer);
  }

  const term = query.toLowerCase();
  const filtered = CURATED_FALLBACK_MCP.filter(
    (item) =>
      !term ||
      item.name.toLowerCase().includes(term) ||
      item.description.toLowerCase().includes(term) ||
      item.id.toLowerCase().includes(term),
  ).slice(0, limit);
  return { source: 'fallback', entries: filtered };
}

export function createRegistryHandlers(fetchImpl?: typeof fetch): Handlers {
  return {
    'registry.searchMcp': async (input) => {
      const query = optionalText(input.query, 'query', 120);
      const limit = typeof input.limit === 'number' ? input.limit : undefined;
      const registryUrl = optionalText(input.registryUrl, 'registryUrl', 300);
      return searchMcpRegistry({ query, limit, registryUrl, fetchImpl });
    },
    'registry.listAcp': () => ({
      entries: [...CURATED_ACP_REGISTRY],
    }),
  };
}
