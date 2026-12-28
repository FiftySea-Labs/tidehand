import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { parseLocalFileTarget, resolveProjectFileLinkCandidate } from '@tidehand/composer-kit';
import type { Data, Item, Store } from '../../shared/host';
import type { ProjectRecord } from '../../shared/projects';
import { STORE_TABLES } from '../../shared/store-tables';
import { within } from '../platform/safe-fs';
import {
  allocateUniqueRootLabel,
  isHardBlockedPreviewPath,
  type PreviewPathPolicyOptions,
} from '../policy/preview-path-policy';
import {
  buildProjectScopeGuardPredicate,
  findAllProjectsForExecutor,
  isExecutorBoundToProject,
  isPathInExcludedSubdir,
} from '../policy/project-scope';
import { resolveRealOrParentStrict } from '../policy/sensitive-paths';
import {
  getBotGrantMode,
  getProjectExcludedSubdirs,
  getProjectGrantMode,
  isBotReadable,
  isOwnerPolicy,
  isProjectReadable,
  type PrincipalAclPolicy,
} from './acl';

// Matches Markdown inline link targets `](href)` supporting one level of balanced parentheses.
const MARKDOWN_LINK_TARGET_RE = /\]\(((?:[^()\s]|\([^()\s]*\))+)\)/g;
const SUFFIX_RE = /((?:#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?|:\d+(?::\d+)?(?:-\d+(?::\d+)?)?))$/i;
const BLOCKED_WORKSPACE_SEGMENTS = new Set(['.tidehand', '.git']);

interface ProjectLinkRewriteScope {
  kind: 'project';
  projectRootPath: string;
  excludedSubdirs: readonly string[];
  dataRoot?: string;
}

export interface WorkspaceLinkRewriteScope {
  kind: 'workspace';
  roots: ReadonlyArray<{ root: string; label: string; writable: boolean }>;
  dataRoot?: string;
  isExcluded?: (absPath: string) => boolean;
}

type LinkRewriteScope = ProjectLinkRewriteScope | WorkspaceLinkRewriteScope;

function encodeRelForFileUri(relPath: string): string {
  return relPath
    .split('/')
    .map((seg) => encodeURIComponent(seg).replace(/\(/g, '%28').replace(/\)/g, '%29'))
    .join('/');
}

function normalizeMacPrivateAlias(posixPath: string): string {
  return posixPath.replace(/^\/private(\/(?:var|tmp|etc)(?:\/|$))/i, '$1');
}

function matchLexicalRootRel(rootPath: string, candidatePath: string): string | null {
  const normRoot = normalizeMacPrivateAlias(resolve(rootPath).replace(/\\/g, '/')).replace(/\/+$/, '');
  const normCand = normalizeMacPrivateAlias(resolve(candidatePath).replace(/\\/g, '/')).replace(/\/+$/, '');
  const caseFold = process.platform === 'darwin' || process.platform === 'win32';
  const cmpRoot = caseFold ? normRoot.toLowerCase() : normRoot;
  const cmpCand = caseFold ? normCand.toLowerCase() : normCand;
  if (cmpCand === cmpRoot) return '';
  if (cmpCand.startsWith(`${cmpRoot}/`)) {
    return normCand.slice(normRoot.length + 1);
  }
  return null;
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
export function rewriteProjectLinksInMarkdown(
  text: string,
  scope: { projectRootPath: string; excludedSubdirs: readonly string[]; dataRoot?: string },
): string {
  if (!text || (!text.includes('](') && !text.includes('file://'))) return text;
  const { projectRootPath, excludedSubdirs, dataRoot } = scope;
  let realProjectRoot = resolve(projectRootPath);
  try {
    if (existsSync(realProjectRoot)) realProjectRoot = realpathSync(realProjectRoot);
  } catch {
    // Keep lexical root when project folder is temporarily unreachable.
  }
  const policyOpts: PreviewPathPolicyOptions = { dataRoot, workspacePath: realProjectRoot };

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

    const rel = resolved.relPath;
    if (rel) {
      const candidateAbs = resolve(projectRootPath, rel);
      if (isHardBlockedPreviewPath(candidateAbs, rel, policyOpts)) return fullMatch;
      try {
        if (existsSync(candidateAbs)) {
          const realTarget = realpathSync(candidateAbs);
          if (!within(realProjectRoot, realTarget)) return fullMatch;
          const realRel = relative(realProjectRoot, realTarget).replace(/\\/g, '/');
          if (
            realRel
              ?.split('/')
              .some((seg) => !seg || seg === '.' || seg === '..' || BLOCKED_WORKSPACE_SEGMENTS.has(seg.toLowerCase()))
          ) {
            return fullMatch;
          }
          if (isHardBlockedPreviewPath(realTarget, realRel || rel, policyOpts)) return fullMatch;
          if (excludedSubdirs.length > 0 && isPathInExcludedSubdir(realProjectRoot, realTarget, excludedSubdirs)) {
            return fullMatch;
          }
        } else {
          try {
            if (lstatSync(candidateAbs).isSymbolicLink()) return fullMatch;
          } catch {
            // Path does not exist; check ancestor symlinks below.
          }
          const parentReal = resolveRealOrParentStrict(candidateAbs);
          if (existsSync(realProjectRoot) && !within(realProjectRoot, parentReal)) return fullMatch;
        }
      } catch {
        return fullMatch;
      }
    }

    const suffixMatch = SUFFIX_RE.exec(rawHref);
    const suffix = suffixMatch?.[1] ?? '';
    const dirSlash = resolved.isExplicitDir && rel ? '/' : '';

    if (!rel) {
      return `](./)`;
    }
    // Use `file:///__tidehand_project__/<encoded>` when the relative path contains whitespace
    // or special Markdown link characters so `classifyInlineLink` stays lossless without
    // leaking host roots or triggering `HOST_ABS_PATH_PATTERN`.
    if (/[\s()#?]/.test(rel)) {
      return `](file:///__tidehand_project__/${encodeRelForFileUri(rel)}${dirSlash}${suffix})`;
    }
    return `](${rel}${dirSlash}${suffix})`;
  });
}

/**
 * Rewrites `file://` and absolute host paths inside Markdown links that point into
 * a BOT's authorized workspace root(s) into safe workspace-relative targets before
 * remote path redaction (`sanitizeFreeText`) runs.
 *
 * Security invariants:
 * - Paths outside authorized roots, sensitive paths (`isHardBlockedPreviewPath`),
 *   `.git`/`.tidehand`, symlink escapes, and `isExcluded` paths (unauthorized projects
 *   and `excludedSubdirs`) are left untouched for normal redaction.
 * - Non-owner callers must only pass the single authorized primary root (`includeReadGrants = false`).
 */
export function rewriteWorkspaceLinksInMarkdown(text: string, scope: Omit<WorkspaceLinkRewriteScope, 'kind'>): string {
  if (!text?.includes('](') || scope.roots.length === 0) return text;
  const primaryRoot = scope.roots[0]!;
  const policyOpts: PreviewPathPolicyOptions = {
    dataRoot: scope.dataRoot,
    workspacePath: primaryRoot.root,
  };

  return text.replace(MARKDOWN_LINK_TARGET_RE, (fullMatch, rawHref: string) => {
    const isFileScheme = /^file:\/\//i.test(rawHref);
    const isAbsLike = isFileScheme || rawHref.startsWith('/') || /^[A-Za-z]:[\\/]/.test(rawHref);
    if (!isAbsLike) return fullMatch;
    if (/^file:\/\/\/__tidehand_(?:project|workspace)__(?:\/|$)/i.test(rawHref)) return fullMatch;

    const parsed = parseLocalFileTarget(rawHref);
    if (!parsed?.isAbsolute) return fullMatch;

    const candidateAbs = resolve(parsed.cleanPath);
    if (isHardBlockedPreviewPath(candidateAbs, undefined, policyOpts)) return fullMatch;

    let matchTarget = candidateAbs;
    let existsOnDisk = false;
    try {
      if (existsSync(candidateAbs)) {
        existsOnDisk = true;
        matchTarget = realpathSync(candidateAbs);
      } else {
        try {
          if (lstatSync(candidateAbs).isSymbolicLink()) return fullMatch;
        } catch {
          // Path itself does not exist; resolve any symlinked ancestor directory below.
        }
        matchTarget = resolveRealOrParentStrict(candidateAbs);
      }
    } catch {
      return fullMatch;
    }

    let matchedRoot: { root: string; label: string; writable: boolean } | undefined;
    let relPosix: string | null = null;
    for (const entry of scope.roots) {
      if (existsOnDisk) {
        if (!within(entry.root, matchTarget)) continue;
        matchedRoot = entry;
        relPosix = relative(entry.root, matchTarget).replace(/\\/g, '/');
        break;
      }
      const lexicalRel = matchLexicalRootRel(entry.root, matchTarget);
      if (lexicalRel !== null) {
        matchedRoot = entry;
        relPosix = lexicalRel;
        break;
      }
    }
    if (!matchedRoot || relPosix === null) return fullMatch;
    if (relPosix.startsWith('..') || isAbsolute(relPosix)) return fullMatch;

    if (relPosix) {
      const segments = relPosix.split('/');
      if (
        segments.some((seg) => !seg || seg === '.' || seg === '..' || BLOCKED_WORKSPACE_SEGMENTS.has(seg.toLowerCase()))
      ) {
        return fullMatch;
      }
    }

    if (isHardBlockedPreviewPath(matchTarget, relPosix || undefined, policyOpts)) return fullMatch;
    if (scope.isExcluded?.(matchTarget) || scope.isExcluded?.(candidateAbs)) return fullMatch;

    const suffixMatch = SUFFIX_RE.exec(rawHref);
    const suffix = suffixMatch?.[1] ?? '';
    const isPrimary = matchedRoot === primaryRoot;
    const rewrittenRel = isPrimary ? relPosix : relPosix ? `${matchedRoot.label}/${relPosix}` : matchedRoot.label;
    const dirSlash = parsed.isExplicitDir && rewrittenRel ? '/' : '';

    if (!rewrittenRel) {
      return `](./)`;
    }
    if (/[\s()#?]/.test(rewrittenRel)) {
      return `](file:///__tidehand_workspace__/${encodeRelForFileUri(rewrittenRel)}${dirSlash}${suffix})`;
    }
    return `](${rewrittenRel}${dirSlash}${suffix})`;
  });
}

function resolveProjectScopeForSession(
  store: Store,
  policy: PrincipalAclPolicy,
  kind: 'bot' | 'group',
  sessionId: string | undefined,
  dataRoot?: string,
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
    kind: 'project',
    projectRootPath: project.rootPath,
    excludedSubdirs: owner ? [] : getProjectExcludedSubdirs(policy, project.id),
    ...(dataRoot ? { dataRoot } : {}),
  };
}

function rewriteMessagesArray(
  items: unknown,
  resolveScope: (msg: Record<string, unknown>) => LinkRewriteScope | undefined,
): unknown {
  if (!Array.isArray(items)) return items;
  let changed = false;
  const next = items.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
    const rec = entry as Record<string, unknown>;
    if (typeof rec.text !== 'string' || !rec.text.includes('](')) return entry;
    const scope = resolveScope(rec);
    if (!scope) return entry;
    const rewritten =
      scope.kind === 'project'
        ? rewriteProjectLinksInMarkdown(rec.text, scope)
        : rewriteWorkspaceLinksInMarkdown(rec.text, scope);
    if (rewritten === rec.text) return entry;
    changed = true;
    return { ...rec, text: rewritten };
  });
  return changed ? next : items;
}

export interface RewriteRemotePayloadLinksOptions {
  dataRoot?: string;
}

type ReadGrantRow = Item & {
  executor?: { kind?: string; id?: string };
  toolName?: string;
  resourcePath?: string;
  revoked?: boolean;
};

function buildRemoteWorkspaceExclusionPredicate(
  store: Store,
  policy: PrincipalAclPolicy,
): ((candidatePath: string) => boolean) | undefined {
  const owner = isOwnerPolicy(policy);
  return buildProjectScopeGuardPredicate({
    store,
    isProjectReadable: (projectId) => owner || isProjectReadable(getProjectGrantMode(policy, projectId)),
    getProjectExcludedSubdirs: (projectId) => (owner ? [] : getProjectExcludedSubdirs(policy, projectId)),
  });
}

function resolveRemoteBotWorkspaceRoots(
  store: Store,
  policy: PrincipalAclPolicy,
  botId: string,
  rawWorkspacePath: string | undefined,
  sessionId: string | undefined,
): Array<{ root: string; label: string; writable: boolean }> {
  const owner = isOwnerPolicy(policy);
  let effectiveWs = rawWorkspacePath;

  if (sessionId) {
    const sess = store.get<Item & { botId?: string; projectId?: string }>(STORE_TABLES.bot_sessions, sessionId);
    if (sess?.botId === botId && typeof sess.projectId === 'string' && sess.projectId.trim()) {
      const prj = store.get<ProjectRecord>(STORE_TABLES.projects, sess.projectId.trim());
      if (prj && !prj.archived && isExecutorBoundToProject(prj, 'bot', botId)) {
        effectiveWs = owner || isProjectReadable(getProjectGrantMode(policy, prj.id)) ? prj.rootPath : undefined;
      }
    }
  }

  if (effectiveWs && !owner) {
    const candidateWs = effectiveWs;
    const boundProjects = findAllProjectsForExecutor(store, 'bot', botId);
    for (const linkedProject of boundProjects) {
      if (isProjectReadable(getProjectGrantMode(policy, linkedProject.id))) continue;
      try {
        if (within(realpathSync(linkedProject.rootPath), realpathSync(candidateWs))) {
          effectiveWs = undefined;
          break;
        }
      } catch {
        // Fall through if directory cannot be resolved.
      }
    }
  }

  const seen = new Set<string>();
  const usedLabels = new Set<string>();
  const roots: Array<{ root: string; label: string; writable: boolean }> = [];
  const pushRoot = (candidate: string | undefined, writable: boolean) => {
    if (!candidate) return;
    try {
      const real = realpathSync(candidate);
      if (!statSync(real).isDirectory() || seen.has(real)) return;
      seen.add(real);
      roots.push({ root: real, label: allocateUniqueRootLabel(usedLabels, real), writable });
    } catch {
      // Ignore inaccessible or deleted directories.
    }
  };

  pushRoot(effectiveWs, true);
  if (owner && typeof store.list === 'function') {
    for (const grant of store.list<ReadGrantRow>(STORE_TABLES.grants)) {
      if (
        !grant.revoked &&
        grant.executor?.kind === 'bot' &&
        grant.executor?.id === botId &&
        grant.toolName === 'read_file' &&
        grant.resourcePath
      ) {
        pushRoot(grant.resourcePath, false);
      }
    }
  }
  return roots;
}

/**
 * Rewrites in-project and in-workspace `file://` and absolute Markdown links inside
 * remote-bound conversation payloads to safe relative links before `projectRemoteResult`
 * strips host paths.
 */
export function rewriteRemotePayloadProjectLinks(
  store: Store,
  policy: PrincipalAclPolicy,
  action: string,
  input: Data,
  value: unknown,
  options?: RewriteRemotePayloadLinksOptions,
): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const isOwner = isOwnerPolicy(policy);
  let isExcludedComputed = false;
  let cachedIsExcluded: ((absPath: string) => boolean) | undefined;
  const getIsExcluded = (): ((absPath: string) => boolean) | undefined => {
    if (!isExcludedComputed) {
      cachedIsExcluded = buildRemoteWorkspaceExclusionPredicate(store, policy);
      isExcludedComputed = true;
    }
    return cachedIsExcluded;
  };

  const projectScopeCache = new Map<string, ProjectLinkRewriteScope | undefined>();
  const getProjectScope = (kind: 'bot' | 'group', sid?: string): ProjectLinkRewriteScope | undefined => {
    if (!sid) return undefined;
    const key = `${kind}:${sid}`;
    if (!projectScopeCache.has(key))
      projectScopeCache.set(key, resolveProjectScopeForSession(store, policy, kind, sid, options?.dataRoot));
    return projectScopeCache.get(key);
  };

  const sessionBotCache = new Map<string, string | undefined>();
  const getSessionBotId = (sid?: string): string | undefined => {
    if (!sid) return undefined;
    if (!sessionBotCache.has(sid)) {
      const sess = store.get<Item & { botId?: string }>(STORE_TABLES.bot_sessions, sid);
      const id = typeof sess?.botId === 'string' && sess.botId.trim() ? sess.botId.trim() : undefined;
      sessionBotCache.set(sid, id);
    }
    return sessionBotCache.get(sid);
  };

  const workspaceScopeCache = new Map<string, WorkspaceLinkRewriteScope | undefined>();
  const getBotWorkspaceScope = (botId?: string, sid?: string): WorkspaceLinkRewriteScope | undefined => {
    if (!botId) return undefined;
    const key = `${botId}:${sid ?? ''}`;
    if (workspaceScopeCache.has(key)) return workspaceScopeCache.get(key);
    if (!isOwner && !isBotReadable(getBotGrantMode(policy, botId))) {
      workspaceScopeCache.set(key, undefined);
      return undefined;
    }
    const bot = store.get<Item & { workspacePath?: string }>(STORE_TABLES.bots, botId);
    if (!bot) {
      workspaceScopeCache.set(key, undefined);
      return undefined;
    }
    const roots = resolveRemoteBotWorkspaceRoots(
      store,
      policy,
      botId,
      typeof bot.workspacePath === 'string' ? bot.workspacePath : undefined,
      sid,
    );
    const scope: WorkspaceLinkRewriteScope | undefined =
      roots.length > 0
        ? {
            kind: 'workspace',
            roots,
            dataRoot: options?.dataRoot,
            isExcluded: getIsExcluded(),
          }
        : undefined;
    workspaceScopeCache.set(key, scope);
    return scope;
  };

  const resolveBotMessageScope = (
    msg: Record<string, unknown>,
    fallbackSid?: string,
    fallbackBotId?: string,
  ): LinkRewriteScope | undefined => {
    const sid = typeof msg.sessionId === 'string' && msg.sessionId.trim() ? msg.sessionId.trim() : fallbackSid;
    const projectScope = getProjectScope('bot', sid);
    if (projectScope) return projectScope;
    const botId =
      typeof msg.botId === 'string' && msg.botId.trim() ? msg.botId.trim() : fallbackBotId || getSessionBotId(sid);
    return getBotWorkspaceScope(botId, sid);
  };

  if (action === 'conversations.page') {
    const obj = value as Record<string, unknown>;
    const fallbackSid = typeof input.sessionId === 'string' ? input.sessionId : undefined;
    const fallbackBotId = typeof input.botId === 'string' ? input.botId : undefined;
    const nextItems = rewriteMessagesArray(obj.items, (msg) => resolveBotMessageScope(msg, fallbackSid, fallbackBotId));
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
    const fallbackBotId = typeof input.botId === 'string' ? input.botId : undefined;
    const nextItems = rewriteMessagesArray(pageObj.items, (msg) =>
      resolveBotMessageScope(msg, activeSid, fallbackBotId),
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
    const nextItems = rewriteMessagesArray(obj.items, (msg) => {
      const gsid =
        typeof msg.groupSessionId === 'string'
          ? msg.groupSessionId
          : typeof msg.sessionId === 'string'
            ? msg.sessionId
            : fallbackGsid;
      const projectScope = getProjectScope('group', gsid);
      if (projectScope) return projectScope;
      const sender = msg.sender;
      if (sender && typeof sender === 'object' && !Array.isArray(sender)) {
        const senderRec = sender as Record<string, unknown>;
        if (senderRec.kind === 'bot' && typeof senderRec.botId === 'string' && senderRec.botId.trim()) {
          return getBotWorkspaceScope(senderRec.botId.trim(), undefined);
        }
      }
      return undefined;
    });
    return nextItems === obj.items ? value : { ...obj, items: nextItems };
  }

  return value;
}
