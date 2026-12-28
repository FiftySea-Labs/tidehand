/**
 * Pure, zero-egress semantic classifier and formatter for inline Markdown links
 * shared between TideHand Desktop and Mobile renderers (Style A: Hybrid Layered).
 *
 * - Labeled prose web/mail links stay inline (`style: 'prose'`) with a leading 1.5px icon
 *   and persistent hairline underline so long-form reading flow stays unbroken.
 * - Structured targets (GitHub PR/Issue, bare URLs, local/workspace files & folders with
 *   optional `:line`, PDFs, and internal TideHand entity routes) render as compact
 *   clipboard-safe micro-chips (`style: 'chip'`).
 * - Strictly rejects unsafe protocols (`javascript:`, `data:`, `vbscript:`, `blob:`).
 */

import { getFileVisualKind, type FileVisualKind } from './file-presentation';
import { matchWebBrand, type WebBrandKind } from './web-brands';

export type InlineLinkKind =
  | 'web'
  | 'github_pr'
  | 'github_issue'
  | 'code_file'
  | 'doc_file'
  | 'pdf_file'
  | 'folder'
  | 'flow_entity'
  | 'mail';

export type GithubLinkSubkind = 'pull' | 'issue' | 'discussion' | 'commit' | 'file' | 'folder' | 'release' | 'repo';

export type InlineLinkStyle = 'prose' | 'chip';

export type InlineLinkActionKind = 'external' | 'internal_route' | 'copy_path';

export interface ClassifiedInlineLink {
  kind: InlineLinkKind;
  style: InlineLinkStyle;
  action: InlineLinkActionKind;
  /** Safe normalized external URL (`https:`, `http:`, `mailto:`), present when `action === 'external'`. */
  href?: string;
  /** Safe internal entity route (`flows/id`, `bots/id`, `runs/id`, `groups/id`), when `action === 'internal_route'`. */
  internalRoute?: string;
  /** Normalized file/folder path (plus optional `:line`), when `action === 'copy_path'`. */
  copyPath?: string;
  /** Primary visible text (abbreviated cleanly for bare URLs, bare GitHub links, and long local paths). */
  displayText: string;
  /** Optional muted tabular suffix such as `#111`, `:42`, `:10-20`, or `@a1b2c3d`. */
  suffix?: string;
  /** Cleaned hostname (without `www.`) for tooltips and bare-URL abbreviation. */
  host?: string;
  /** True when the author label matched the raw URL (bare URL / autolink). */
  isBareUrl: boolean;
  /** Optional built-in local brand key for matched common websites/platforms. */
  webBrand?: WebBrandKind;
  /** Optional fine-grained GitHub URL subtype (`pull`, `issue`, `discussion`, `commit`, `file`, `folder`, `release`, `repo`). */
  githubSubkind?: GithubLinkSubkind;
  /** Optional 12-kind file visual category for local/workspace or remote file links. */
  fileVisualKind?: FileVisualKind;
}

const UNSAFE_SCHEME_RE = /^(?:javascript|data|vbscript|blob|about):/i;
const INTERNAL_ROUTE_RE =
  /^(?:(?:flows|bots|runs|groups)\/[A-Za-z0-9._:-]{1,128}|flows\/[A-Za-z0-9._:-]{1,128}\/runs\/[A-Za-z0-9._:-]{1,128}|settings(?:\/[A-Za-z0-9._-]{1,64})?)$/;
const GITHUB_NAME_RE = /^[A-Za-z0-9_.-]+$/;
const GITHUB_RESERVED_OWNERS = new Set([
  'about',
  'apps',
  'collections',
  'contact',
  'customer-stories',
  'enterprise',
  'events',
  'explore',
  'features',
  'login',
  'logout',
  'marketplace',
  'new',
  'notifications',
  'orgs',
  'organizations',
  'pricing',
  'pulls',
  'issues',
  'search',
  'settings',
  'signup',
  'sponsors',
  'topics',
  'trending',
]);
const HASH_LINE_RE = /^#L(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/i;
const COLON_LINE_RE = /^(.*?):(\d+(?::\d+)?(?:-\d+(?::\d+)?)?)$/;
const UNSAFE_LOCAL_PATH_CHARS_RE = /[\u0000-\u001f\u007f\s<>"'`|?*\\]/;
const REDACTED_HOME_PLACEHOLDER_PREFIX_RE = /^(?:\/(?:Users|home)|[A-Za-z]:\/Users)\/<user>(?=\/|$)/;

const DOC_EXTENSIONS = new Set(['md', 'mdx', 'txt', 'rst', 'adoc', 'doc', 'docx', 'rtf', 'org']);

const CODE_EXTENSIONS = new Set([
  'ts',
  'tsx',
  'mts',
  'cts',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'css',
  'scss',
  'sass',
  'less',
  'html',
  'htm',
  'xml',
  'svg',
  'json',
  'jsonc',
  'json5',
  'yaml',
  'yml',
  'toml',
  'ini',
  'env',
  'py',
  'pyi',
  'rs',
  'go',
  'java',
  'kt',
  'kts',
  'swift',
  'c',
  'cc',
  'cpp',
  'cxx',
  'h',
  'hpp',
  'm',
  'mm',
  'cs',
  'rb',
  'php',
  'sh',
  'bash',
  'zsh',
  'fish',
  'ps1',
  'sql',
  'graphql',
  'gql',
  'vue',
  'svelte',
  'astro',
  'dockerfile',
  'makefile',
  'gradle',
  'prisma',
  'proto',
  'tf',
  'hcl',
  'lua',
  'zig',
  'ex',
  'exs',
]);

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, '');
}

function stripProtocol(value: string): string {
  return value.replace(/^https?:\/\//i, '').replace(/^www\./i, '');
}

function isBareLabelMatch(rawHref: string, rawLabel: string): boolean {
  const label = rawLabel.trim();
  if (!label) return true;
  const href = rawHref.trim();
  if (label === href) return true;
  if (trimTrailingSlash(label) === trimTrailingSlash(href)) return true;
  if (trimTrailingSlash(stripProtocol(label)) === trimTrailingSlash(stripProtocol(href))) return true;
  return false;
}

function extractExtension(pathname: string): string {
  const base = pathname.split('/').pop() ?? '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return '';
  return base.slice(dot + 1).toLowerCase();
}

function classifyPathKind(pathname: string): 'folder' | 'pdf_file' | 'doc_file' | 'code_file' {
  if (pathname.endsWith('/')) return 'folder';
  const ext = extractExtension(pathname);
  if (ext === 'pdf') return 'pdf_file';
  if (DOC_EXTENSIONS.has(ext)) return 'doc_file';
  if (CODE_EXTENSIONS.has(ext)) return 'code_file';
  const base = (pathname.split('/').pop() ?? '').toLowerCase();
  if (base === 'dockerfile' || base === 'makefile' || base === 'license' || base === 'readme') {
    return base === 'readme' || base === 'license' ? 'doc_file' : 'code_file';
  }
  return 'doc_file';
}

function compactWebUrl(parsed: URL): string {
  const host = parsed.hostname.replace(/^www\./i, '');
  const path = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
  const combined = `${host}${path}`;
  if (combined.length <= 38) return combined;
  const segments = path.split('/').filter(Boolean);
  if (segments.length >= 2) {
    const tail = segments[segments.length - 1]!;
    const candidate = `${host}/…/${tail}`;
    if (candidate.length <= 40) return candidate;
  }
  return `${combined.slice(0, 37)}…`;
}

function splitTrailingNumberSuffix(label: string, num: string): { displayText: string; suffix?: string } {
  const token = `#${num}`;
  const trimmed = label.trim();
  if (trimmed === token) {
    return { displayText: trimmed };
  }
  if (trimmed.endsWith(` ${token}`)) {
    const head = trimmed.slice(0, -(token.length + 1)).trim();
    if (head) return { displayText: head, suffix: token };
  }
  return { displayText: trimmed };
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function extractLocalFileRef(
  rawHref: string,
): { cleanPath: string; lineSuffix?: string; isExplicitScheme: boolean } | null {
  const trimmed = rawHref.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;

  if (/^sandbox:/i.test(trimmed)) {
    let path = trimmed.slice('sandbox:'.length);
    if (path.startsWith('//')) path = path.replace(/^\/+/, '/');
    if (/%(?:2f|5c|00)/i.test(path)) return null;
    let lineSuffix: string | undefined;
    const hashIdx = path.indexOf('#');
    if (hashIdx >= 0) {
      const hashMatch = HASH_LINE_RE.exec(path.slice(hashIdx));
      if (hashMatch) {
        lineSuffix = hashMatch[2] ? `:${hashMatch[1]}-${hashMatch[2]}` : `:${hashMatch[1]}`;
      }
      path = path.slice(0, hashIdx);
    }
    const queryIdx = path.indexOf('?');
    if (queryIdx >= 0) path = path.slice(0, queryIdx);
    path = safeDecodeURIComponent(path);
    if (/[\u0000-\u001f\u007f]/.test(path)) return null;
    if (/^\/[A-Za-z]:\//.test(path)) path = path.slice(1);
    if (!lineSuffix) {
      const colonMatch = COLON_LINE_RE.exec(path);
      if (colonMatch?.[1] && colonMatch[2]) {
        path = colonMatch[1];
        lineSuffix = `:${colonMatch[2]}`;
      }
    }
    if (!path) return null;
    return { cleanPath: path, lineSuffix, isExplicitScheme: true };
  }

  if (/^file:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      let path = safeDecodeURIComponent(parsed.pathname);
      // Normalize Windows `/C:/...` path if present.
      if (/^\/[A-Za-z]:\//.test(path)) path = path.slice(1);
      let lineSuffix: string | undefined;
      const hashMatch = HASH_LINE_RE.exec(parsed.hash);
      if (hashMatch) {
        lineSuffix = hashMatch[2] ? `:${hashMatch[1]}-${hashMatch[2]}` : `:${hashMatch[1]}`;
      } else {
        const colonMatch = COLON_LINE_RE.exec(path);
        if (colonMatch?.[1] && colonMatch[2]) {
          path = colonMatch[1];
          lineSuffix = `:${colonMatch[2]}`;
        }
      }
      if (!path) return null;
      return { cleanPath: path, lineSuffix, isExplicitScheme: true };
    } catch {
      return null;
    }
  }

  if (trimmed.startsWith('//') || trimmed.startsWith('#')) {
    return null;
  }

  // Normalize Windows drive paths (`C:\repo\src\a.ts` -> `C:/repo/src/a.ts`) before line/scheme checks.
  const isWindowsDrive = /^[A-Za-z]:[\\/]/.test(trimmed);
  let basePath = isWindowsDrive ? trimmed.replace(/\\/g, '/') : trimmed;
  let lineSuffix: string | undefined;
  const hashIdx = basePath.indexOf('#');
  if (hashIdx >= 0) {
    const hash = basePath.slice(hashIdx);
    const hashMatch = HASH_LINE_RE.exec(hash);
    if (hashMatch) {
      lineSuffix = hashMatch[2] ? `:${hashMatch[1]}-${hashMatch[2]}` : `:${hashMatch[1]}`;
      basePath = basePath.slice(0, hashIdx);
    } else {
      return null;
    }
  } else {
    const colonMatch = COLON_LINE_RE.exec(basePath);
    if (colonMatch?.[1] && colonMatch[2]) {
      basePath = colonMatch[1];
      lineSuffix = `:${colonMatch[2]}`;
    }
  }

  // Reject unknown URL schemes after peeling trailing `:line` (while keeping Windows drive letters).
  if (!isWindowsDrive && /^[a-z][a-z0-9+.-]*:/i.test(basePath)) {
    return null;
  }

  const redactedMatch = REDACTED_HOME_PLACEHOLDER_PREFIX_RE.exec(basePath);
  const charCheckTarget = redactedMatch
    ? basePath.slice(redactedMatch[0].length)
    : isWindowsDrive
      ? basePath.slice(2)
      : basePath;
  if (!basePath || basePath.includes('..') || UNSAFE_LOCAL_PATH_CHARS_RE.test(charCheckTarget)) {
    return null;
  }

  const hasDirSlash = basePath.includes('/');
  const hasKnownExt = extractExtension(basePath).length > 0;
  if (!hasDirSlash && !hasKnownExt) return null;

  return { cleanPath: basePath, lineSuffix, isExplicitScheme: false };
}

function splitLabelLineSuffix(label: string): { text: string; suffix?: string } {
  const trimmed = label.trim();
  const colonMatch = COLON_LINE_RE.exec(trimmed);
  if (colonMatch?.[1] && colonMatch[2]) {
    return { text: colonMatch[1], suffix: `:${colonMatch[2]}` };
  }
  const hashIdx = trimmed.indexOf('#L');
  if (hashIdx > 0) {
    const hashMatch = HASH_LINE_RE.exec(trimmed.slice(hashIdx));
    if (hashMatch) {
      return {
        text: trimmed.slice(0, hashIdx),
        suffix: hashMatch[2] ? `:${hashMatch[1]}-${hashMatch[2]}` : `:${hashMatch[1]}`,
      };
    }
  }
  return { text: trimmed };
}

function extractInternalRoute(rawHref: string): string | undefined {
  const trimmed = rawHref.trim();
  let candidate = '';
  if (/^tidehand:\/\//i.test(trimmed)) {
    candidate = trimmed.replace(/^tidehand:\/\//i, '').replace(/^\/+/, '');
  } else if (trimmed.startsWith('#/')) {
    candidate = trimmed.slice(2);
  } else if (trimmed.startsWith('/')) {
    candidate = trimmed.slice(1);
  } else {
    return undefined;
  }
  candidate = (candidate.split(/[?#]/)[0] ?? '').replace(/\/+$/, '');
  if (!INTERNAL_ROUTE_RE.test(candidate)) return undefined;
  const segments = candidate.split('/');
  if (segments.some((seg) => seg === '.' || seg === '..')) return undefined;
  return candidate;
}

/**
 * Classifies an inline Markdown link `(rawHref, rawLabel)` according to TideHand's
 * Hybrid Layered link grammar (Style A). Returns `null` when the URL is unsafe or invalid.
 */
export function classifyInlineLink(rawHref: string | null | undefined, rawLabel = ''): ClassifiedInlineLink | null {
  const hrefTrimmed = (rawHref ?? '').trim();
  if (!hrefTrimmed || UNSAFE_SCHEME_RE.test(hrefTrimmed)) {
    return null;
  }

  const labelTrimmed = rawLabel.trim();

  // 1. Internal TideHand entity route (`tidehand://flows/...`, `#/bots/...`, etc.)
  const internalRoute = extractInternalRoute(hrefTrimmed);
  if (internalRoute) {
    const isBare = !labelTrimmed || labelTrimmed === hrefTrimmed || labelTrimmed === internalRoute;
    return {
      kind: 'flow_entity',
      style: 'chip',
      action: 'internal_route',
      internalRoute,
      displayText: isBare ? internalRoute : labelTrimmed,
      isBareUrl: isBare,
    };
  }

  // 2. External `http:`, `https:`, or `mailto:` URLs
  if (/^(?:https?|mailto):/i.test(hrefTrimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(hrefTrimmed);
    } catch {
      return null;
    }

    if (parsed.protocol === 'mailto:') {
      const address = parsed.pathname.trim();
      if (!address) return null;
      const isBare = !labelTrimmed || labelTrimmed === hrefTrimmed || labelTrimmed === address;
      return {
        kind: 'mail',
        style: 'prose',
        action: 'external',
        href: parsed.href,
        displayText: isBare ? address : labelTrimmed,
        isBareUrl: isBare,
      };
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }

    const host = parsed.hostname.replace(/^www\./i, '');
    const isBare = isBareLabelMatch(hrefTrimmed, labelTrimmed);

    // 2a. GitHub fine-grained link classification (PR, Issue, Discussion, Commit, File, Folder, Release, Repo)
    if (host.toLowerCase() === 'github.com' && !parsed.port) {
      const segments = parsed.pathname.split('/').filter(Boolean).map(safeDecodeURIComponent);
      const [owner, rawRepo, section, ...rest] = segments;
      const repo = rawRepo?.replace(/\.git$/i, '');
      if (
        owner &&
        repo &&
        GITHUB_NAME_RE.test(owner) &&
        GITHUB_NAME_RE.test(repo) &&
        !GITHUB_RESERVED_OWNERS.has(owner.toLowerCase())
      ) {
        const lowerSection = section?.toLowerCase();
        // Pull Request or Issue
        if ((lowerSection === 'pull' || lowerSection === 'issues') && rest[0] && /^[1-9]\d{0,9}$/.test(rest[0])) {
          const num = rest[0];
          const isPr = lowerSection === 'pull';
          const kind: InlineLinkKind = isPr ? 'github_pr' : 'github_issue';
          const githubSubkind: GithubLinkSubkind = isPr ? 'pull' : 'issue';
          if (isBare) {
            return {
              kind,
              style: 'chip',
              action: 'external',
              href: parsed.href,
              displayText: repo,
              suffix: `#${num}`,
              host,
              isBareUrl: true,
              webBrand: 'github',
              githubSubkind,
            };
          }
          const split = splitTrailingNumberSuffix(labelTrimmed, num);
          return {
            kind,
            style: 'chip',
            action: 'external',
            href: parsed.href,
            displayText: split.displayText,
            ...(split.suffix ? { suffix: split.suffix } : {}),
            host,
            isBareUrl: false,
            webBrand: 'github',
            githubSubkind,
          };
        }

        // Discussion
        if (lowerSection === 'discussions' && rest[0] && /^[1-9]\d{0,9}$/.test(rest[0])) {
          const num = rest[0];
          const split = isBare
            ? { displayText: repo, suffix: `#${num}` }
            : splitTrailingNumberSuffix(labelTrimmed, num);
          return {
            kind: 'web',
            style: isBare ? 'chip' : 'prose',
            action: 'external',
            href: parsed.href,
            displayText: split.displayText,
            ...(split.suffix ? { suffix: split.suffix } : {}),
            host,
            isBareUrl: isBare,
            webBrand: 'github',
            githubSubkind: 'discussion',
          };
        }

        // Commit
        if (lowerSection === 'commit' && rest[0] && /^[0-9a-f]{7,40}$/i.test(rest[0])) {
          const shortSha = rest[0].slice(0, 7).toLowerCase();
          return {
            kind: 'web',
            style: isBare ? 'chip' : 'prose',
            action: 'external',
            href: parsed.href,
            displayText: isBare ? repo : labelTrimmed,
            ...(isBare ? { suffix: `@${shortSha}` } : {}),
            host,
            isBareUrl: isBare,
            webBrand: 'github',
            githubSubkind: 'commit',
          };
        }

        // Blob (File) or Tree (Folder / Root)
        if ((lowerSection === 'blob' || lowerSection === 'tree') && rest.length >= 1) {
          const subPath = rest.slice(1).join('/');
          if (lowerSection === 'tree' && !subPath) {
            return {
              kind: 'web',
              style: isBare ? 'chip' : 'prose',
              action: 'external',
              href: parsed.href,
              displayText: isBare ? `${owner}/${repo}` : labelTrimmed,
              host,
              isBareUrl: isBare,
              webBrand: 'github',
              githubSubkind: 'repo',
            };
          }
          if (subPath) {
            const parts = subPath.split('/').filter(Boolean);
            const leaf = parts[parts.length - 1] ?? subPath;
            if (lowerSection === 'blob') {
              const hashMatch = HASH_LINE_RE.exec(parsed.hash);
              const lineSuffix = hashMatch
                ? hashMatch[2]
                  ? `:${hashMatch[1]}-${hashMatch[2]}`
                  : `:${hashMatch[1]}`
                : undefined;
              const visualKind = getFileVisualKind({ name: leaf });
              return {
                kind: 'web',
                style: isBare ? 'chip' : 'prose',
                action: 'external',
                href: parsed.href,
                displayText: isBare ? `${repo}/${leaf}` : labelTrimmed,
                ...(isBare && lineSuffix ? { suffix: lineSuffix } : {}),
                host,
                isBareUrl: isBare,
                webBrand: 'github',
                githubSubkind: 'file',
                fileVisualKind: visualKind,
              };
            }
            return {
              kind: 'web',
              style: isBare ? 'chip' : 'prose',
              action: 'external',
              href: parsed.href,
              displayText: isBare ? `${repo}/${leaf}/` : labelTrimmed,
              host,
              isBareUrl: isBare,
              webBrand: 'github',
              githubSubkind: 'folder',
            };
          }
        }

        // Release tag
        if (lowerSection === 'releases' && rest[0]?.toLowerCase() === 'tag' && rest[1]) {
          const tag = rest.slice(1).join('/');
          return {
            kind: 'web',
            style: isBare ? 'chip' : 'prose',
            action: 'external',
            href: parsed.href,
            displayText: isBare ? repo : labelTrimmed,
            ...(isBare ? { suffix: `@${tag}` } : {}),
            host,
            isBareUrl: isBare,
            webBrand: 'github',
            githubSubkind: 'release',
          };
        }

        // Repository root (`github.com/owner/repo`)
        if (section === undefined) {
          return {
            kind: 'web',
            style: isBare ? 'chip' : 'prose',
            action: 'external',
            href: parsed.href,
            displayText: isBare ? `${owner}/${repo}` : labelTrimmed,
            host,
            isBareUrl: isBare,
            webBrand: 'github',
            githubSubkind: 'repo',
          };
        }
      }
    }

    // 2b. Remote PDF document link
    if (extractExtension(parsed.pathname) === 'pdf') {
      const basename = safeDecodeURIComponent(parsed.pathname.split('/').pop() || host);
      return {
        kind: 'pdf_file',
        style: 'chip',
        action: 'external',
        href: parsed.href,
        displayText: isBare ? basename : labelTrimmed,
        host,
        isBareUrl: isBare,
        fileVisualKind: 'pdf',
      };
    }

    // 2c. Bare web URL -> compact micro-chip; labeled prose web link -> calm inline prose link
    const webBrand = matchWebBrand(parsed);
    return {
      kind: 'web',
      style: isBare ? 'chip' : 'prose',
      action: 'external',
      href: parsed.href,
      displayText: isBare ? compactWebUrl(parsed) : labelTrimmed,
      host,
      isBareUrl: isBare,
      ...(webBrand ? { webBrand } : {}),
    };
  }

  // 3. Local / workspace file or directory reference (`file:///...` or relative workspace path)
  const localRef = extractLocalFileRef(hrefTrimmed);
  if (localRef) {
    const kind = classifyPathKind(localRef.cleanPath);
    const fullCopyPath = localRef.lineSuffix ? `${localRef.cleanPath}${localRef.lineSuffix}` : localRef.cleanPath;
    const isBare =
      !labelTrimmed ||
      labelTrimmed === hrefTrimmed ||
      labelTrimmed === localRef.cleanPath ||
      labelTrimmed === fullCopyPath;

    let displayText: string;
    let suffix = localRef.lineSuffix;

    if (isBare) {
      if (kind === 'folder') {
        const trimmedDir = localRef.cleanPath.replace(/\/+$/, '');
        const parts = trimmedDir.split('/').filter(Boolean);
        displayText = parts.length > 2 ? `${parts.slice(-2).join('/')}/` : localRef.cleanPath;
      } else {
        const parts = localRef.cleanPath.split('/').filter(Boolean);
        displayText = parts.length > 0 ? parts[parts.length - 1]! : localRef.cleanPath;
      }
    } else {
      const split = splitLabelLineSuffix(labelTrimmed);
      displayText = split.text;
      if (split.suffix) {
        suffix = split.suffix;
      }
    }

    return {
      kind,
      style: 'chip',
      action: 'copy_path',
      copyPath: fullCopyPath,
      displayText,
      ...(suffix ? { suffix } : {}),
      isBareUrl: isBare,
      ...(kind !== 'folder' ? { fileVisualKind: getFileVisualKind({ name: localRef.cleanPath }) } : {}),
    };
  }

  return null;
}

/**
 * Strips trailing sentence punctuation accidentally absorbed by bare URL regex scans
 * (while preserving balanced parentheses common in Wikipedia/docs links).
 */
export function trimBareUrlPunctuation(rawUrl: string): { url: string; trailing: string } {
  let url = rawUrl;
  let trailing = '';
  const trailingRe = /[.,;:!?'"，。；：！？、》）】」』]+$/;
  while (url.length > 0) {
    const punct = trailingRe.exec(url);
    if (punct) {
      trailing = punct[0] + trailing;
      url = url.slice(0, -punct[0].length);
      continue;
    }
    if (url.endsWith(')')) {
      const opens = (url.match(/\(/g) ?? []).length;
      const closes = (url.match(/\)/g) ?? []).length;
      if (closes > opens) {
        trailing = `)${trailing}`;
        url = url.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return { url, trailing };
}
