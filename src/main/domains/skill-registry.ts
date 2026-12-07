import { HostError, type Handlers } from '../../shared/host';
import { resolveRuntimeFetch } from '../platform/runtime-fetch';
import { isSensitiveWorkspacePath } from '../policy/sensitive-paths';
import { ALLOWED_SKILL_COMPANION_EXTENSIONS, parseSkillFrontmatter } from '../skills/frontmatter';
import { MAX_SKILL_MANIFEST_BYTES as MAX_SKILL_PREVIEW_BYTES } from '../skills/limits';
import { optionalText, text } from './common';
import { readBodyLimited } from './net-guard';
import { isUnsafeSkillArchivePath } from './skill-package';

export type SkillRegistrySource = 'skills.sh' | 'clawhub' | 'curated';
export type SkillSearchSourceFilter = 'all' | 'skills.sh' | 'clawhub' | 'curated';

export interface RegistrySkillEntry {
  id: string;
  name: string;
  description: string;
  sourceKind: SkillRegistrySource;
  /** For skills.sh / curated: GitHub `owner/repo`; for clawhub: `owner/slug` or canonical slug. */
  source: string;
  skillId?: string;
  slug?: string;
  installCount?: number;
  category?: string;
  url?: string;
  verified?: boolean;
}

export interface RemoteSkillPreview {
  name: string;
  description: string;
  content: string;
  resolvedUrl: string;
  slug: string;
  sourceKind: SkillRegistrySource;
  source: string;
}

export const SKILLS_SH_SEARCH_URL = 'https://skills.sh/api/search';
export const CLAWHUB_SEARCH_URL = 'https://clawhub.ai/api/v1/search';
export const CLAWHUB_LIST_URL = 'https://clawhub.ai/api/v1/skills';
const MAX_SKILL_METADATA_JSON_BYTES = 2 * 1024 * 1024;
const SAFE_PATH_SEGMENT = /^[A-Za-z0-9._-]+$/;

/**
 * Reads an HTTP response body as UTF-8 text with a strict streaming byte cap so
 * oversized upstream payloads cannot exhaust memory before size validation.
 */
export async function readBoundedSkillResponseText(res: Response, maxBytes: number): Promise<string> {
  if (res.body) {
    const { buffer, truncated } = await readBodyLimited(res.body, maxBytes);
    if (truncated) {
      throw new HostError('RESOURCE_TOO_LARGE', { maxBytes });
    }
    return buffer.toString('utf8');
  }
  const body = await res.text();
  if (Buffer.byteLength(body, 'utf8') > maxBytes) {
    throw new HostError('RESOURCE_TOO_LARGE', { maxBytes });
  }
  return body;
}

export const CURATED_FALLBACK_SKILLS: readonly RegistrySkillEntry[] = [
  {
    id: 'anthropics/skills/pdf',
    name: 'pdf',
    description: 'Comprehensive PDF extraction, merging, splitting, and form-filling workflows.',
    sourceKind: 'curated',
    source: 'anthropics/skills',
    skillId: 'pdf',
    category: 'documents',
    url: 'https://github.com/anthropics/skills/tree/main/skills/pdf',
    verified: true,
  },
  {
    id: 'anthropics/skills/docx',
    name: 'docx',
    description: 'Create, inspect, and edit Word (.docx) documents with formatting fidelity.',
    sourceKind: 'curated',
    source: 'anthropics/skills',
    skillId: 'docx',
    category: 'documents',
    url: 'https://github.com/anthropics/skills/tree/main/skills/docx',
    verified: true,
  },
  {
    id: 'anthropics/skills/xlsx',
    name: 'xlsx',
    description: 'Spreadsheet creation, formulas, financial modeling, and data cleanup.',
    sourceKind: 'curated',
    source: 'anthropics/skills',
    skillId: 'xlsx',
    category: 'data',
    url: 'https://github.com/anthropics/skills/tree/main/skills/xlsx',
    verified: true,
  },
  {
    id: 'anthropics/skills/pptx',
    name: 'pptx',
    description: 'Build clean, structured PowerPoint (.pptx) decks and slide layouts.',
    sourceKind: 'curated',
    source: 'anthropics/skills',
    skillId: 'pptx',
    category: 'documents',
    url: 'https://github.com/anthropics/skills/tree/main/skills/pptx',
    verified: true,
  },
  {
    id: 'anthropics/skills/frontend-design',
    name: 'frontend-design',
    description: 'Production-grade frontend design principles, typography, and layout polish.',
    sourceKind: 'curated',
    source: 'anthropics/skills',
    skillId: 'frontend-design',
    category: 'design',
    url: 'https://github.com/anthropics/skills/tree/main/skills/frontend-design',
    verified: true,
  },
  {
    id: 'anthropics/skills/skill-creator',
    name: 'skill-creator',
    description: 'Author and structure reusable SKILL.md instruction packages.',
    sourceKind: 'curated',
    source: 'anthropics/skills',
    skillId: 'skill-creator',
    category: 'productivity',
    url: 'https://github.com/anthropics/skills/tree/main/skills/skill-creator',
    verified: true,
  },
];

function extractSkillTitle(content: string, fallback: string): string {
  return parseSkillFrontmatter(content, { fallbackName: fallback, maxNameChars: 120 }).name ?? fallback;
}

function extractSkillDescription(content: string): string {
  return parseSkillFrontmatter(content, { maxDescriptionChars: 240 }).description ?? '';
}

function normalizeSkillsShItems(payload: unknown): RegistrySkillEntry[] {
  if (!payload || typeof payload !== 'object') return [];
  const rawSkills = (payload as { skills?: unknown }).skills;
  if (!Array.isArray(rawSkills)) return [];
  const out: RegistrySkillEntry[] = [];
  for (const item of rawSkills) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    const source = typeof rec.source === 'string' ? rec.source.trim() : '';
    const skillId = typeof rec.skillId === 'string' ? rec.skillId.trim() : '';
    const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : skillId || id;
    if (!id || !source || !name) continue;
    const installs = typeof rec.installs === 'number' && Number.isFinite(rec.installs) ? rec.installs : undefined;
    const description =
      typeof rec.description === 'string' && rec.description.trim()
        ? rec.description.trim().slice(0, 240)
        : `GitHub skill from ${source}`;
    out.push({
      id: `skills.sh:${id}`,
      name,
      description,
      sourceKind: 'skills.sh',
      source,
      ...(skillId ? { skillId } : {}),
      ...(installs !== undefined ? { installCount: installs } : {}),
      url: `https://skills.sh/${id}`,
    });
  }
  return out;
}

function normalizeClawHubItems(payload: unknown): RegistrySkillEntry[] {
  if (!payload || typeof payload !== 'object') return [];
  const obj = payload as { results?: unknown; items?: unknown };
  const rawList = Array.isArray(obj.results) ? obj.results : Array.isArray(obj.items) ? obj.items : [];
  const out: RegistrySkillEntry[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const displayName =
      typeof rec.displayName === 'string' && rec.displayName.trim()
        ? rec.displayName.trim()
        : typeof rec.slug === 'string' && rec.slug.trim()
          ? rec.slug.trim()
          : '';
    if (!displayName) continue;
    const install =
      rec.install && typeof rec.install === 'object' ? (rec.install as Record<string, unknown>) : undefined;
    const installRef = typeof install?.reference === 'string' ? install.reference.trim() : '';
    const ownerHandle = typeof rec.ownerHandle === 'string' ? rec.ownerHandle.trim() : '';
    const slug = typeof rec.slug === 'string' ? rec.slug.trim() : (installRef.split('/').pop() ?? '');
    const source = installRef || (ownerHandle && slug ? `${ownerHandle}/${slug}` : slug || displayName);
    const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : `clawhub:${source}`;
    const summary =
      typeof rec.summary === 'string' && rec.summary.trim()
        ? rec.summary.trim().slice(0, 240)
        : typeof rec.description === 'string' && rec.description.trim()
          ? rec.description.trim().slice(0, 240)
          : '';
    const downloads = typeof rec.downloads === 'number' && Number.isFinite(rec.downloads) ? rec.downloads : undefined;
    const categories = Array.isArray(rec.categories)
      ? rec.categories.filter((c): c is string => typeof c === 'string')
      : [];
    const canonicalUrl = typeof rec.canonicalUrl === 'string' ? rec.canonicalUrl.trim() : '';
    const url = canonicalUrl
      ? canonicalUrl.startsWith('http')
        ? canonicalUrl
        : `https://clawhub.ai${canonicalUrl.startsWith('/') ? '' : '/'}${canonicalUrl}`
      : undefined;
    out.push({
      id,
      name: displayName,
      description: summary || `ClawHub skill (${source})`,
      sourceKind: 'clawhub',
      source,
      ...(slug ? { slug } : {}),
      ...(downloads !== undefined ? { installCount: downloads } : {}),
      ...(categories[0] ? { category: categories[0] } : {}),
      ...(url ? { url } : {}),
      ...(rec.featured === true ? { verified: true } : {}),
    });
  }
  return out;
}

export interface SearchSkillRegistryOptions {
  query?: string;
  source?: SkillSearchSourceFilter;
  limit?: number;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Searches open, key-less public SKILL.md registries (`skills.sh` and `clawhub.ai`),
 * merging and deduplicating results by popularity with a curated offline fallback.
 */
export async function searchSkillRegistry(options: SearchSkillRegistryOptions = {}): Promise<{
  source: 'online' | 'fallback';
  entries: RegistrySkillEntry[];
}> {
  const query = (options.query ?? '').trim();
  const sourceFilter: SkillSearchSourceFilter =
    options.source === 'skills.sh' || options.source === 'clawhub' || options.source === 'curated'
      ? options.source
      : 'all';
  const limit = Math.max(1, Math.min(40, Math.floor(options.limit ?? 20)));
  if (sourceFilter === 'curated') {
    const term = query.toLowerCase();
    const curated = CURATED_FALLBACK_SKILLS.filter(
      (item) =>
        !term ||
        item.name.toLowerCase().includes(term) ||
        item.description.toLowerCase().includes(term) ||
        item.source.toLowerCase().includes(term) ||
        (item.category?.toLowerCase().includes(term) ?? false),
    ).slice(0, limit);
    return { source: 'fallback', entries: curated };
  }
  const fetchImpl = await resolveRuntimeFetch(options.fetchImpl);
  const timeoutMs = options.timeoutMs ?? 6_000;

  const fetchJson = async (url: string): Promise<unknown | null> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      const res = await fetchImpl(url, {
        method: 'GET',
        headers: { Accept: 'application/json', 'User-Agent': 'TideHand/0.1.0' },
        redirect: 'error',
        signal: controller.signal,
      });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };

  const tasks: Array<Promise<RegistrySkillEntry[]>> = [];

  if (sourceFilter === 'all' || sourceFilter === 'skills.sh') {
    const q = query || 'agent';
    const url = new URL(SKILLS_SH_SEARCH_URL);
    url.searchParams.set('q', q);
    url.searchParams.set('limit', String(limit));
    tasks.push(fetchJson(url.toString()).then(normalizeSkillsShItems));
  }

  if (sourceFilter === 'all' || sourceFilter === 'clawhub') {
    const url = new URL(query ? CLAWHUB_SEARCH_URL : CLAWHUB_LIST_URL);
    if (query) url.searchParams.set('q', query);
    url.searchParams.set('limit', String(limit));
    tasks.push(fetchJson(url.toString()).then(normalizeClawHubItems));
  }

  const batches = await Promise.all(tasks);
  const merged = batches.flat();

  if (merged.length > 0) {
    const seen = new Set<string>();
    const deduped: RegistrySkillEntry[] = [];
    for (const entry of merged) {
      const key = `${entry.sourceKind}:${entry.source.toLowerCase()}:${(entry.skillId ?? entry.slug ?? entry.name).toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(entry);
    }
    deduped.sort((a, b) => (b.installCount ?? 0) - (a.installCount ?? 0));
    return { source: 'online', entries: deduped.slice(0, limit) };
  }

  const term = query.toLowerCase();
  const fallback = CURATED_FALLBACK_SKILLS.filter(
    (item) =>
      !term ||
      item.name.toLowerCase().includes(term) ||
      item.description.toLowerCase().includes(term) ||
      item.source.toLowerCase().includes(term) ||
      (item.category?.toLowerCase().includes(term) ?? false),
  ).slice(0, limit);
  return { source: 'fallback', entries: fallback };
}

/**
 * Builds ordered candidate raw GitHub URLs for a repository + optional skillId.
 */
export function buildGitHubSkillCandidateUrls(source: string, skillId?: string): string[] {
  const parts = source
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '')
    .split('/')
    .filter(Boolean);
  if (parts.length < 2) throw new HostError('SKILL_SOURCE_INVALID');
  const [owner, repo, ...extra] = parts;
  if (
    !owner ||
    !repo ||
    [owner, repo, ...extra].some((seg) => seg === '.' || seg === '..' || !SAFE_PATH_SEGMENT.test(seg))
  ) {
    throw new HostError('SKILL_SOURCE_INVALID');
  }
  const cleanSkillId = skillId?.trim();
  if (cleanSkillId && (cleanSkillId === '.' || cleanSkillId === '..' || !SAFE_PATH_SEGMENT.test(cleanSkillId))) {
    throw new HostError('SKILL_SOURCE_INVALID');
  }

  const subPaths: string[] = [];
  if (extra.length > 0) {
    const normalizedExtra = extra[extra.length - 1] === 'SKILL.md' ? extra.slice(0, -1) : extra;
    subPaths.push(normalizedExtra.join('/'));
  }
  if (cleanSkillId) {
    subPaths.push(`skills/${cleanSkillId}`);
    subPaths.push(cleanSkillId);
    subPaths.push(`.agents/skills/${cleanSkillId}`);
    subPaths.push(`.claude/skills/${cleanSkillId}`);
  }
  subPaths.push('');

  const urls: string[] = [];
  const seen = new Set<string>();
  for (const sub of subPaths) {
    const prefix = sub ? `${sub}/` : '';
    for (const branch of ['main', 'master']) {
      const candidate = `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${prefix}SKILL.md`;
      if (!seen.has(candidate)) {
        seen.add(candidate);
        urls.push(candidate);
      }
    }
  }
  return urls;
}

async function tryFetchSkillText(url: string, fetchImpl: typeof fetch, timeoutMs: number): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'text/plain, text/markdown;q=0.9, */*;q=0.1', 'User-Agent': 'TideHand/0.1.0' },
      redirect: 'error',
      signal: controller.signal,
    });
    if (res.status === 404) return null;
    if (!res.ok) return null;
    const body = await readBoundedSkillResponseText(res, MAX_SKILL_PREVIEW_BYTES);
    if (!body.trim()) return null;
    return body;
  } catch (err) {
    if (err instanceof HostError) throw err;
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function discoverGitHubSkillUrlViaTree(
  source: string,
  skillId: string | undefined,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<string | null> {
  const parts = source.split('/').filter(Boolean);
  if (parts.length < 2) return null;
  const [owner, repo] = parts;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchImpl(`https://api.github.com/repos/${owner}/${repo}/git/trees/HEAD?recursive=1`, {
      method: 'GET',
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'TideHand/0.1.0' },
      redirect: 'error',
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const rawJson = await readBoundedSkillResponseText(res, MAX_SKILL_METADATA_JSON_BYTES);
    const data = JSON.parse(rawJson) as { tree?: Array<{ path?: string; type?: string }> };
    const files = (data.tree ?? [])
      .filter(
        (entry) => entry.type === 'blob' && typeof entry.path === 'string' && /(?:^|\/)SKILL\.md$/i.test(entry.path),
      )
      .map((entry) => entry.path!);
    if (!files.length) return null;
    const target = skillId?.toLowerCase();
    const matched = target
      ? (files.find(
          (p) => p.toLowerCase().endsWith(`/${target}/skill.md`) || p.toLowerCase() === `${target}/skill.md`,
        ) ?? files[0]!)
      : files[0]!;
    return `https://raw.githubusercontent.com/${owner}/${repo}/HEAD/${matched}`;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchClawHubSkillMarkdown(
  source: string,
  slug: string | undefined,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<{ content: string; resolvedUrl: string } | null> {
  const cleanSlug = (slug || source.split('/').pop() || '').trim();
  if (!cleanSlug || !SAFE_PATH_SEGMENT.test(cleanSlug)) {
    throw new HostError('SKILL_SOURCE_INVALID');
  }
  const detailUrl = `https://clawhub.ai/api/v1/skills/${encodeURIComponent(cleanSlug)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  let detail: Record<string, unknown> | null = null;
  try {
    const res = await fetchImpl(detailUrl, {
      method: 'GET',
      headers: { Accept: 'application/json', 'User-Agent': 'TideHand/0.1.0' },
      redirect: 'error',
      signal: controller.signal,
    });
    if (res.ok) {
      const rawJson = await readBoundedSkillResponseText(res, MAX_SKILL_METADATA_JSON_BYTES);
      const parsed = JSON.parse(rawJson) as Record<string, unknown>;
      detail = parsed;
    }
  } catch {
    // Fall through to direct raw file URL candidates.
  } finally {
    clearTimeout(timer);
  }

  // Some ClawHub endpoints embed raw SKILL.md directly or provide a file/source URL.
  const embedded =
    typeof detail?.skillMd === 'string'
      ? detail.skillMd
      : typeof detail?.content === 'string'
        ? detail.content
        : typeof detail?.readme === 'string'
          ? detail.readme
          : undefined;
  if (embedded && embedded.trim()) {
    if (Buffer.byteLength(embedded, 'utf8') > MAX_SKILL_PREVIEW_BYTES) {
      throw new HostError('RESOURCE_TOO_LARGE', { maxBytes: MAX_SKILL_PREVIEW_BYTES });
    }
    return { content: embedded, resolvedUrl: detailUrl };
  }

  const candidateUrls: string[] = [];
  const rawFileUrl = `https://clawhub.ai/api/v1/skills/${encodeURIComponent(cleanSlug)}/file?path=SKILL.md`;
  candidateUrls.push(rawFileUrl);
  const links =
    detail?.links && typeof detail.links === 'object' ? (detail.links as Record<string, unknown>) : undefined;
  const sourceUrl = typeof links?.source === 'string' ? links.source : undefined;
  if (sourceUrl && /^https:\/\/github\.com\//i.test(sourceUrl)) {
    try {
      candidateUrls.push(...buildGitHubSkillCandidateUrls(sourceUrl, cleanSlug));
    } catch {
      // Ignore malformed upstream source URL.
    }
  }

  for (const url of candidateUrls) {
    const textBody = await tryFetchSkillText(url, fetchImpl, timeoutMs);
    if (textBody) return { content: textBody, resolvedUrl: url };
  }
  return null;
}

/**
 * Fetches and validates remote `SKILL.md` content for pre-install security review
 * and registry-backed installation.
 */
export async function fetchRemoteSkillPreview(params: {
  sourceKind: SkillRegistrySource;
  source: string;
  skillId?: string;
  slug?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<RemoteSkillPreview> {
  const fetchImpl = await resolveRuntimeFetch(params.fetchImpl);
  const timeoutMs = params.timeoutMs ?? 8_000;
  const safeSlugBase =
    (params.skillId || params.slug || params.source.split('/').pop() || 'skill')
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .slice(0, 64) || 'skill';

  if (params.sourceKind === 'clawhub') {
    const fetched = await fetchClawHubSkillMarkdown(params.source, params.slug, fetchImpl, timeoutMs);
    if (!fetched) throw new HostError('SKILL_MANIFEST_REQUIRED');
    return {
      name: extractSkillTitle(fetched.content, safeSlugBase),
      description: extractSkillDescription(fetched.content),
      content: fetched.content,
      resolvedUrl: fetched.resolvedUrl,
      slug: `clawhub-${safeSlugBase}`.slice(0, 64),
      sourceKind: 'clawhub',
      source: params.source,
    };
  }

  const candidates = buildGitHubSkillCandidateUrls(params.source, params.skillId);
  for (const url of candidates) {
    const content = await tryFetchSkillText(url, fetchImpl, timeoutMs);
    if (content) {
      const ownerPrefix =
        params.source
          .split('/')[0]
          ?.toLowerCase()
          .replace(/[^a-z0-9_-]+/g, '-') ?? 'gh';
      return {
        name: extractSkillTitle(content, safeSlugBase),
        description: extractSkillDescription(content),
        content,
        resolvedUrl: url,
        slug: `${ownerPrefix}-${safeSlugBase}`.slice(0, 64),
        sourceKind: params.sourceKind,
        source: params.source,
      };
    }
  }

  const discoveredUrl = await discoverGitHubSkillUrlViaTree(params.source, params.skillId, fetchImpl, timeoutMs);
  if (discoveredUrl) {
    const content = await tryFetchSkillText(discoveredUrl, fetchImpl, timeoutMs);
    if (content) {
      const ownerPrefix =
        params.source
          .split('/')[0]
          ?.toLowerCase()
          .replace(/[^a-z0-9_-]+/g, '-') ?? 'gh';
      return {
        name: extractSkillTitle(content, safeSlugBase),
        description: extractSkillDescription(content),
        content,
        resolvedUrl: discoveredUrl,
        slug: `${ownerPrefix}-${safeSlugBase}`.slice(0, 64),
        sourceKind: params.sourceKind,
        source: params.source,
      };
    }
  }

  throw new HostError('SKILL_MANIFEST_REQUIRED');
}

const GITHUB_COMPANION_EXTENSIONS = ALLOWED_SKILL_COMPANION_EXTENSIONS;
const MAX_GITHUB_COMPANION_FILES = 16;
const MAX_GITHUB_COMPANION_FILE_BYTES = 32_768;
const MAX_GITHUB_COMPANION_TOTAL_BYTES = 256 * 1024;

/**
 * Best-effort fetches safe non-executable text companion files living alongside a
 * GitHub subdirectory `SKILL.md` (e.g. `references/*.md`, `templates/*.md`).
 * Returns an empty array on rate limits, non-GitHub URLs, or repo-root manifests.
 */
export async function fetchGitHubSkillCompanionFiles(params: {
  resolvedManifestUrl: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<Array<{ relPath: string; content: string }>> {
  let parsed: URL;
  try {
    parsed = new URL(params.resolvedManifestUrl);
  } catch {
    return [];
  }
  if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'raw.githubusercontent.com') {
    return [];
  }
  const parts = parsed.pathname.split('/').filter(Boolean);
  // Expect at least: owner / repo / ref / <subDir...> / SKILL.md (skip repo-root SKILL.md).
  if (parts.length < 5 || parts[parts.length - 1]?.toLowerCase() !== 'skill.md') {
    return [];
  }
  const [owner, repo, ref, ...rest] = parts;
  const subDirParts = rest.slice(0, -1);
  if (
    !owner ||
    !repo ||
    !ref ||
    subDirParts.length === 0 ||
    [owner, repo, ref, ...subDirParts].some((seg) => seg === '.' || seg === '..' || !SAFE_PATH_SEGMENT.test(seg))
  ) {
    return [];
  }

  const fetchImpl = await resolveRuntimeFetch(params.fetchImpl);
  const timeoutMs = params.timeoutMs ?? 6_000;
  const prefix = `${subDirParts.join('/')}/`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  let treeEntries: Array<{ path?: string; type?: string; size?: number }> = [];
  try {
    const res = await fetchImpl(
      `https://api.github.com/repos/${owner}/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`,
      {
        method: 'GET',
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'TideHand/0.1.0' },
        redirect: 'error',
        signal: controller.signal,
      },
    );
    if (!res.ok) return [];
    const rawJson = await readBoundedSkillResponseText(res, MAX_SKILL_METADATA_JSON_BYTES);
    const data = JSON.parse(rawJson) as { tree?: Array<{ path?: string; type?: string; size?: number }> };
    treeEntries = Array.isArray(data.tree) ? data.tree : [];
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }

  const candidates: string[] = [];
  for (const entry of treeEntries) {
    if (candidates.length >= MAX_GITHUB_COMPANION_FILES) break;
    if (entry.type !== 'blob' || typeof entry.path !== 'string') continue;
    if (!entry.path.startsWith(prefix)) continue;
    if (typeof entry.size === 'number' && entry.size > MAX_GITHUB_COMPANION_FILE_BYTES) continue;
    const relPath = entry.path.slice(prefix.length);
    if (!relPath || relPath.toLowerCase() === 'skill.md') continue;
    const segs = relPath.split('/');
    if (segs.some((seg) => !seg || seg === '.' || seg === '..' || seg.startsWith('.'))) continue;
    if (isSensitiveWorkspacePath(relPath) || isUnsafeSkillArchivePath(relPath)) continue;
    const dot = relPath.lastIndexOf('.');
    const ext = dot >= 0 ? relPath.slice(dot).toLowerCase() : '';
    if (!GITHUB_COMPANION_EXTENSIONS.has(ext)) continue;
    candidates.push(relPath);
  }

  if (candidates.length === 0) return [];

  const fetched: Array<{ relPath: string; content: string }> = [];
  let totalBytes = 0;
  for (const relPath of candidates) {
    const rawUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${prefix}${relPath}`;
    const body = await tryFetchSkillText(rawUrl, fetchImpl, Math.min(timeoutMs, 4_000)).catch(() => null);
    if (!body) continue;
    const bytes = Buffer.byteLength(body, 'utf8');
    if (bytes > MAX_GITHUB_COMPANION_FILE_BYTES) continue;
    if (totalBytes + bytes > MAX_GITHUB_COMPANION_TOTAL_BYTES) break;
    totalBytes += bytes;
    fetched.push({ relPath, content: body });
  }
  return fetched;
}

export function createSkillRegistryHandlers(fetchImpl?: typeof fetch): Handlers {
  return {
    'registry.searchSkills': async (input) => {
      const query = optionalText(input.query, 'query', 120);
      const limit = typeof input.limit === 'number' ? input.limit : undefined;
      const source =
        input.source === 'skills.sh' ||
        input.source === 'clawhub' ||
        input.source === 'curated' ||
        input.source === 'all'
          ? input.source
          : 'all';
      return searchSkillRegistry({ query, source, limit, fetchImpl });
    },
    'registry.previewSkill': async (input) => {
      const sourceKind =
        input.sourceKind === 'clawhub' || input.sourceKind === 'curated' || input.sourceKind === 'skills.sh'
          ? input.sourceKind
          : 'skills.sh';
      const source = text(input.source, 'source', 300);
      const skillId = optionalText(input.skillId, 'skillId', 120);
      const slug = optionalText(input.slug, 'slug', 120);
      return fetchRemoteSkillPreview({ sourceKind, source, skillId, slug, fetchImpl });
    },
  };
}
