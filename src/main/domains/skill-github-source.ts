import { HostError } from '../../shared/host';

export interface ParsedGitHubSkillSource {
  rawUrl: string;
  fallbackRawUrl?: string;
  slug: string;
  displaySource: string;
}

const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

/**
 * Parses a GitHub shorthand (`owner/repo`, `owner/repo/path/to/skill@ref`) or
 * `github.com` / `raw.githubusercontent.com` URL into safe raw `SKILL.md` fetch URLs.
 */
export function parseGitHubSkillSource(rawInput: string): ParsedGitHubSkillSource {
  const trimmed = rawInput.trim();
  if (!trimmed || trimmed.length > 500 || /[\s\0]/.test(trimmed)) {
    throw new HostError('SKILL_SOURCE_INVALID');
  }

  // Case 1: Direct raw.githubusercontent.com URL
  if (/^https:\/\/raw\.githubusercontent\.com\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new HostError('SKILL_SOURCE_INVALID');
    }
    if (parsed.hostname.toLowerCase() !== 'raw.githubusercontent.com') {
      throw new HostError('SKILL_SOURCE_INVALID');
    }
    const parts = parsed.pathname.split('/').filter(Boolean);
    if (parts.length < 4 || parts.some((p) => p === '.' || p === '..' || !SAFE_SEGMENT_RE.test(p))) {
      throw new HostError('SKILL_SOURCE_INVALID');
    }
    const fileName = parts[parts.length - 1]!;
    const rawUrl = fileName === 'SKILL.md' ? parsed.href : `${parsed.href.replace(/\/+$/, '')}/SKILL.md`;
    // Support modern GitHub Raw URLs: `/<owner>/<repo>/refs/heads/<branch>/[sub/...]SKILL.md`
    // as well as classic `/<owner>/<repo>/<ref>/[sub/...]SKILL.md`.
    const isRefsPath = parts[2] === 'refs' && (parts[3] === 'heads' || parts[3] === 'tags') && parts.length >= 6;
    const subPartsRaw = isRefsPath ? parts.slice(5) : parts.slice(3);
    const subDirParts =
      subPartsRaw[subPartsRaw.length - 1]?.toLowerCase() === 'skill.md' ? subPartsRaw.slice(0, -1) : subPartsRaw;
    const slugBase = subDirParts[subDirParts.length - 1] ?? parts[1]!;
    return {
      rawUrl,
      slug: `${parts[0]}-${slugBase}`
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .slice(0, 64),
      displaySource: `${parts[0]}/${parts[1]}`,
    };
  }

  // Case 2: https://github.com/owner/repo[/tree|blob/ref/subpath]
  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new HostError('SKILL_SOURCE_INVALID');
    }
    if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'github.com') {
      throw new HostError('SKILL_SOURCE_INVALID');
    }
    const parts = parsed.pathname
      .replace(/\.git$/i, '')
      .split('/')
      .filter(Boolean);
    if (parts.length < 2 || parts.some((p) => p === '.' || p === '..' || !SAFE_SEGMENT_RE.test(p))) {
      throw new HostError('SKILL_SOURCE_INVALID');
    }
    const [owner, repo, mode, ref, ...rest] = parts;
    let branch: string | undefined;
    let subParts: string[] = [];
    if ((mode === 'tree' || mode === 'blob') && ref) {
      branch = ref;
      subParts = rest;
    } else if (mode) {
      subParts = [mode, ...(ref ? [ref] : []), ...rest];
    }
    if (subParts[subParts.length - 1] === 'SKILL.md') subParts = subParts.slice(0, -1);
    const subPrefix = subParts.length ? `${subParts.join('/')}/` : '';
    const slugTail = subParts[subParts.length - 1] ?? repo!;
    const slug = `${owner}-${slugTail}`
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .slice(0, 64);
    if (branch) {
      return {
        rawUrl: `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${subPrefix}SKILL.md`,
        slug,
        displaySource: `${owner}/${repo}`,
      };
    }
    return {
      rawUrl: `https://raw.githubusercontent.com/${owner}/${repo}/main/${subPrefix}SKILL.md`,
      fallbackRawUrl: `https://raw.githubusercontent.com/${owner}/${repo}/master/${subPrefix}SKILL.md`,
      slug,
      displaySource: `${owner}/${repo}`,
    };
  }

  // Case 3: Shorthand `owner/repo[/sub/path][@ref]`
  const [pathPart, refPart] = trimmed.split('@');
  if (trimmed.split('@').length > 2) throw new HostError('SKILL_SOURCE_INVALID');
  const segments = (pathPart ?? '').split('/').filter(Boolean);
  if (segments.length < 2 || segments.some((p) => p === '.' || p === '..' || !SAFE_SEGMENT_RE.test(p))) {
    throw new HostError('SKILL_SOURCE_INVALID');
  }
  if (refPart !== undefined && (!refPart || !SAFE_SEGMENT_RE.test(refPart))) {
    throw new HostError('SKILL_SOURCE_INVALID');
  }
  const [owner, repo, ...rawSub] = segments;
  const subParts = rawSub[rawSub.length - 1] === 'SKILL.md' ? rawSub.slice(0, -1) : rawSub;
  const subPrefix = subParts.length ? `${subParts.join('/')}/` : '';
  const slugTail = subParts[subParts.length - 1] ?? repo!;
  const slug = `${owner}-${slugTail}`
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .slice(0, 64);
  if (refPart) {
    return {
      rawUrl: `https://raw.githubusercontent.com/${owner}/${repo}/${refPart}/${subPrefix}SKILL.md`,
      slug,
      displaySource: `${owner}/${repo}@${refPart}`,
    };
  }
  return {
    rawUrl: `https://raw.githubusercontent.com/${owner}/${repo}/main/${subPrefix}SKILL.md`,
    fallbackRawUrl: `https://raw.githubusercontent.com/${owner}/${repo}/master/${subPrefix}SKILL.md`,
    slug,
    displaySource: `${owner}/${repo}`,
  };
}
