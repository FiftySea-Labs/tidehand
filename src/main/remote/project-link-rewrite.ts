import { resolveProjectFileLinkCandidate } from '@tidehand/composer-kit';
import type { Data, Item, Store } from '../../shared/host';
import type { ProjectRecord } from '../../shared/projects';
import { STORE_TABLES } from '../../shared/store-tables';
import { isPathInExcludedSubdir } from '../policy/project-scope';
import {
  getProjectExcludedSubdirs,
  getProjectGrantMode,
  isOwnerPolicy,
  isProjectReadable,
  type PrincipalAclPolicy,
} from './acl';

// Matches Markdown inline link targets `](href)` where href has no whitespace or closing paren.
const MARKDOWN_LINK_TARGET_RE = /\]\(([^)\s]+)\)/g;
const SUFFIX_RE = /((?:#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?|:\d+(?::\d+)?(?:-\d+(?::\d+)?)?))$/i;

interface ProjectLinkRewriteScope {
  projectRootPath: string;
  excludedSubdirs: readonly string[];
}

function encodeProjectRelForFileUri(relPath: string): string {
  return relPath
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

/**
 * Rewrites `file://` and absolute host paths inside Markdown links that point into
 * `projectRootPath` into safe project-relative targets before remote path redaction
 * (`sanitizeFreeText`) runs, so Mobile & remote Desktop clients can open project links
 * directly in-app without ever receiving raw host filesystem paths.
 *
 * Paths outside `projectRootPath`, internal `.tidehand`/`.git` paths, and caller
 * `excludedSubdirs` are left untouched so `sanitizeFreeText` redacts them normally.
 */
export function rewriteProjectLinksInMarkdown(text: string, scope: ProjectLinkRewriteScope): string {
  if (!text || (!text.includes('](') && !text.includes('file://'))) return text;
  const { projectRootPath, excludedSubdirs } = scope;
  return text.replace(MARKDOWN_LINK_TARGET_RE, (fullMatch, rawHref: string) => {
    const isFileScheme = /^file:\/\//i.test(rawHref);
    const isAbsLike = isFileScheme || rawHref.startsWith('/') || /^[A-Za-z]:[\\/]/.test(rawHref);
    if (!isAbsLike) return fullMatch;

    const resolved = resolveProjectFileLinkCandidate({
      rawPath: rawHref,
      projectRootPath,
    });
    if (!resolved) return fullMatch;
    if (
      excludedSubdirs.length > 0 &&
      resolved.relPath &&
      isPathInExcludedSubdir(projectRootPath, resolved.relPath, excludedSubdirs)
    ) {
      return fullMatch;
    }

    const suffixMatch = SUFFIX_RE.exec(rawHref);
    const suffix = suffixMatch?.[1] ?? '';
    const rel = resolved.relPath;
    const dirSlash = resolved.isExplicitDir && rel ? '/' : '';

    if (!rel) {
      return `](./)`;
    }
    // Use `file:///__tidehand_project__/<encoded>` when the relative path contains whitespace
    // or parentheses so Markdown & `classifyInlineLink` stay lossless without leaking host
    // roots or triggering `HOST_ABS_PATH_PATTERN` (and without `new URL` collapsing `/./`).
    if (/[\s()]/.test(rel)) {
      return `](file:///__tidehand_project__/${encodeProjectRelForFileUri(rel)}${dirSlash}${suffix})`;
    }
    return `](${rel}${dirSlash}${suffix})`;
  });
}

function resolveProjectScopeForSession(
  store: Store,
  policy: PrincipalAclPolicy,
  kind: 'bot' | 'group',
  sessionId: string | undefined,
): ProjectLinkRewriteScope | undefined {
  if (!sessionId) return undefined;
  const table = kind === 'group' ? STORE_TABLES.group_sessions : STORE_TABLES.bot_sessions;
  const sess = store.get<Item & { projectId?: string }>(table, sessionId);
  const projectId = typeof sess?.projectId === 'string' ? sess.projectId.trim() : '';
  if (!projectId) return undefined;
  const project = store.get<ProjectRecord>(STORE_TABLES.projects, projectId);
  if (!project || project.archived || !project.rootPath) return undefined;
  const owner = isOwnerPolicy(policy);
  if (!owner && !isProjectReadable(getProjectGrantMode(policy, project.id))) return undefined;
  return {
    projectRootPath: project.rootPath,
    excludedSubdirs: owner ? [] : getProjectExcludedSubdirs(policy, project.id),
  };
}

function rewriteMessagesArray(
  items: unknown,
  resolveScope: (msg: Record<string, unknown>) => ProjectLinkRewriteScope | undefined,
): unknown {
  if (!Array.isArray(items)) return items;
  let changed = false;
  const next = items.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
    const rec = entry as Record<string, unknown>;
    if (typeof rec.text !== 'string' || !rec.text.includes('](')) return entry;
    const scope = resolveScope(rec);
    if (!scope) return entry;
    const rewritten = rewriteProjectLinksInMarkdown(rec.text, scope);
    if (rewritten === rec.text) return entry;
    changed = true;
    return { ...rec, text: rewritten };
  });
  return changed ? next : items;
}

/**
 * Rewrites in-project `file://` and absolute Markdown links inside remote-bound conversation
 * payloads to safe project-relative links before `projectRemoteResult` strips host paths.
 */
export function rewriteRemotePayloadProjectLinks(
  store: Store,
  policy: PrincipalAclPolicy,
  action: string,
  input: Data,
  value: unknown,
): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const cache = new Map<string, ProjectLinkRewriteScope | undefined>();
  const getScope = (kind: 'bot' | 'group', sid?: string): ProjectLinkRewriteScope | undefined => {
    if (!sid) return undefined;
    const key = `${kind}:${sid}`;
    if (!cache.has(key)) cache.set(key, resolveProjectScopeForSession(store, policy, kind, sid));
    return cache.get(key);
  };

  if (action === 'conversations.page') {
    const obj = value as Record<string, unknown>;
    const fallbackSid = typeof input.sessionId === 'string' ? input.sessionId : undefined;
    const nextItems = rewriteMessagesArray(obj.items, (msg) =>
      getScope('bot', typeof msg.sessionId === 'string' ? msg.sessionId : fallbackSid),
    );
    return nextItems === obj.items ? value : { ...obj, items: nextItems };
  }

  if (action === 'conversations.openBot') {
    const obj = value as Record<string, unknown>;
    const page = obj.page;
    if (!page || typeof page !== 'object' || Array.isArray(page)) return value;
    const pageObj = page as Record<string, unknown>;
    const activeSid =
      typeof obj.activeSessionId === 'string'
        ? obj.activeSessionId
        : typeof input.sessionId === 'string'
          ? input.sessionId
          : undefined;
    const nextItems = rewriteMessagesArray(pageObj.items, (msg) =>
      getScope('bot', typeof msg.sessionId === 'string' ? msg.sessionId : activeSid),
    );
    if (nextItems === pageObj.items) return value;
    return { ...obj, page: { ...pageObj, items: nextItems } };
  }

  if (action === 'groupChats.messages.page') {
    const obj = value as Record<string, unknown>;
    const fallbackGsid =
      typeof input.groupSessionId === 'string'
        ? input.groupSessionId
        : typeof input.sessionId === 'string'
          ? input.sessionId
          : undefined;
    const nextItems = rewriteMessagesArray(obj.items, (msg) =>
      getScope(
        'group',
        typeof msg.groupSessionId === 'string'
          ? msg.groupSessionId
          : typeof msg.sessionId === 'string'
            ? msg.sessionId
            : fallbackGsid,
      ),
    );
    return nextItems === obj.items ? value : { ...obj, items: nextItems };
  }

  return value;
}
