import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  constants,
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
  type FSWatcher,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  HostError,
  type Data,
  type Handlers,
  type Item,
  type ObjectRef,
  type PreparedRun,
  type Run,
  type Store,
} from '../../shared/host';
import { isOwnerPolicy, resolveRunPrincipalId, type RemoteAclStore } from '../remote/acl';
import { bool, digest, id, object, optionalText, text, version } from './common';
import type { Flows, FlowSkill } from './flows';
import {
  defaultSharedHomeSkillsDir,
  discoverWorkspaceSkills,
  exportSkillDirectoryToSharedHome,
  isWorkspaceSkillId,
  listSkillCompanionFiles,
  type SkillOrigin,
  type WorkspaceSkillEntry,
} from './skill-files';
import {
  inspectSkillPackage,
  isZipMagic,
  MAX_SKILL_ARCHIVE_BYTES,
  readSkillArchive,
  slugifySkillName,
} from './skill-package';
import {
  fetchGitHubSkillCompanionFiles,
  fetchRemoteSkillPreview,
  resolveRuntimeFetch,
  type SkillRegistrySource,
} from './skill-registry';
import {
  isSystemSkillEligible,
  isSystemSkillId,
  materializeSystemSkills,
  type MaterializedSystemSkill,
} from './system-skills';

const MAX_SKILL_BYTES = 24_000;
const MAX_REQUIRED_SKILL_CHARS = 16_000;
const MAX_SKILL_CATALOG_CHARS = 8_000;

export function within(root: string, target: string) {
  const path = relative(root, target);
  return path !== '..' && !path.startsWith('../') && !isAbsolute(path);
}

export function readBoundedFile(path: string, approvedRoot: string, limit: number) {
  try {
    const real = realpathSync(path);
    if (!within(approvedRoot, real)) throw new HostError('RESOURCE_OUT_OF_SCOPE');
    const handle = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const file = fstatSync(handle, { bigint: true });
      const named = statSync(real, { bigint: true });
      if (!file.isFile() || file.dev !== named.dev || file.ino !== named.ino || realpathSync(real) !== real) {
        throw new HostError('RESOURCE_CHANGED');
      }
      if (file.size > BigInt(limit)) throw new HostError('RESOURCE_TOO_LARGE');
      const data = Buffer.allocUnsafe(limit + 1);
      let length = 0;
      while (length < data.length) {
        const count = readSync(handle, data, length, data.length - length, null);
        if (!count) break;
        length += count;
      }
      if (length > limit) throw new HostError('RESOURCE_TOO_LARGE');
      return new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, length));
    } finally {
      closeSync(handle);
    }
  } catch (error) {
    if (error instanceof HostError) throw error;
    throw new HostError('RESOURCE_UNREADABLE');
  }
}

export function executorRef(value: unknown): ObjectRef {
  const input = object(value, 'executor');
  if (input.kind !== 'bot' && input.kind !== 'flow') throw new HostError('INVALID_FIELD', { field: 'executor.kind' });
  return { kind: input.kind, id: text(input.id, 'executor.id', 200) };
}

export function checkExecutor(store: Store, executor: ObjectRef) {
  const row = store.get(executor.kind === 'bot' ? 'bots' : 'flows', executor.id);
  if (!row || row.archived === true) throw new HostError('EXECUTOR_UNAVAILABLE');
  return row;
}

type Skill = Item & {
  version: number;
  name: string;
  description?: string;
  path: string;
  root: string;
  origin?: 'managed' | 'linked' | 'shared_home';
  enabled: boolean;
  status: string;
  contentDigest: string;
  sourceUrl?: string;
  updatedAt: number;
};
type Binding = Item & { skillId: string; executor: ObjectRef; required: boolean };
type SkillOptOut = Item & { executor: ObjectRef; skillId: string; disabledAt: number };
type SkillSettingsRow = Item & { sharedHomeSync: boolean; updatedAt: number };

const bindingKey = (skillId: string, executor: ObjectRef) => skillId + ':' + executor.kind + ':' + executor.id;
const skillOptOutKey = (executor: ObjectRef, skillId: string) => `${executor.kind}:${executor.id}:${skillId}`;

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
    const slugBase =
      parts[parts.length - 1] === 'SKILL.md' ? (parts[parts.length - 2] ?? parts[1]!) : parts[parts.length - 1]!;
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

function selectedFile(value: unknown) {
  const requested = text(value, 'path', 4096);
  if (!isAbsolute(requested)) throw new HostError('INVALID_FIELD', { field: 'path' });
  try {
    const base = realpathSync(requested);
    const path = lstatSync(base).isDirectory() ? join(base, 'SKILL.md') : base;
    if (basename(path) !== 'SKILL.md') throw new HostError('SKILL_MANIFEST_REQUIRED');
    const root = dirname(path);
    const content = readBoundedFile(path, root, MAX_SKILL_BYTES);
    if (!content.trim()) throw new HostError('SKILL_MANIFEST_REQUIRED');
    return { path, root, content };
  } catch (error) {
    if (error instanceof HostError) throw error;
    throw new HostError('RESOURCE_UNREADABLE');
  }
}

function title(content: string, root: string) {
  return (
    content.match(/^name:\s*([^\r\n]{1,120})/m)?.[1]?.trim() ??
    content.match(/^#\s+([^\r\n]{1,120})/m)?.[1]?.trim() ??
    basename(root)
  );
}

function description(content: string) {
  const block = content.match(/^description:\s*[>|]-?\s*\r?\n((?:[ \t]+[^\r\n]+\r?\n?)+)/m)?.[1];
  const raw = block
    ? block
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .join(' ')
    : content.match(/^description:\s*([^\r\n]+)/m)?.[1]?.trim();
  if (!raw) return undefined;
  const cleaned = raw.replace(/^['"]|['"]$/g, '').trim();
  if (!cleaned || cleaned === '>' || cleaned === '|') return undefined;
  return cleaned.length > 160 ? `${cleaned.slice(0, 157).trimEnd()}…` : cleaned;
}

function discoverLocalSkills(extraDirs: string[], existingPaths: Set<string>, dataRoot?: string, homeDir = homedir()) {
  const home = homeDir;
  const sources: Array<{ source: string; dir: string }> = [
    { source: '~/.agents/skills', dir: join(home, '.agents', 'skills') },
    { source: '~/.claude/skills', dir: join(home, '.claude', 'skills') },
    { source: '~/.codex/skills', dir: join(home, '.codex', 'skills') },
    { source: '~/.cursor/skills', dir: join(home, '.cursor', 'skills') },
    { source: '~/.config/opencode/skills', dir: join(home, '.config', 'opencode', 'skills') },
    { source: '~/.gemini/skills', dir: join(home, '.gemini', 'skills') },
    { source: '~/.dsh/skills', dir: join(home, '.dsh', 'skills') },
    ...(dataRoot ? [{ source: 'TideHand installed', dir: join(dataRoot, 'skills') }] : []),
    ...extraDirs.map((dir) => ({ source: dir, dir })),
  ];
  const seenRoots = new Set<string>();
  const discovered: Array<{ name: string; description?: string; path: string; source: string; alreadyAdded: boolean }> =
    [];
  for (const entry of sources) {
    if (!isAbsolute(entry.dir)) continue;
    let base: string;
    try {
      base = realpathSync(entry.dir);
      if (!statSync(base).isDirectory()) continue;
    } catch {
      continue;
    }
    if (seenRoots.has(base)) continue;
    seenRoots.add(base);
    let children;
    try {
      children = readdirSync(base, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const child of children) {
      if (discovered.length >= 120) break;
      if (child.name.startsWith('.')) continue;
      if (!child.isDirectory() && !child.isSymbolicLink()) continue;
      const folder = join(base, child.name);
      try {
        const realFolder = realpathSync(folder);
        if (!statSync(realFolder).isDirectory()) continue;
        const manifestPath = join(realFolder, 'SKILL.md');
        const content = readBoundedFile(manifestPath, realFolder, MAX_SKILL_BYTES);
        if (!content.trim()) continue;
        const realManifest = realpathSync(manifestPath);
        discovered.push({
          name: title(content, realFolder),
          description: description(content),
          path: realManifest,
          source: entry.source,
          alreadyAdded: existingPaths.has(realManifest),
        });
      } catch {
        // Ignore folders without a readable SKILL.md manifest.
      }
    }
  }
  return discovered;
}

export interface CreateSkillsOptions {
  dataRoot?: string;
  aclStore?: RemoteAclStore;
  fetchImpl?: typeof fetch;
  watchEnabled?: boolean;
  onHotReload?: (skillId: string) => void;
  /** Optional override for `~/.agents/skills` (used in tests). */
  sharedHomeDir?: string;
  /** Optional home directory override for local discovery (used in tests). */
  homeDir?: string;
  /** Optional override for built-in `resources/system-skills` source directory (used in tests). */
  systemSkillsSourceDir?: string;
  /** Optional OS platform override for testing platform-gated System Skills. */
  platform?: NodeJS.Platform;
}

export function createSkills(store: Store, flows: Flows, options?: CreateSkillsOptions) {
  const skills = 'skills';
  const bound = 'capability_refs';
  const optOutsTable = 'skill_optouts';
  const settingsTable = 'skill_settings';
  const _fetchImpl = options?.fetchImpl ?? fetch;
  const watchEnabled = options?.watchEnabled !== false;
  const sharedHomeDir = options?.sharedHomeDir ?? defaultSharedHomeSkillsDir(options?.homeDir ?? homedir());
  const materializedSystem = materializeSystemSkills({
    dataRoot: options?.dataRoot,
    sourceDir: options?.systemSkillsSourceDir,
  });
  const systemSkills: readonly MaterializedSystemSkill[] = materializedSystem?.skills ?? [];
  const watchers = new Map<string, FSWatcher>();
  const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const startupTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let sharedHomeWatcher: FSWatcher | undefined;
  let sharedHomeWatchTarget: string | undefined;
  let sharedHomeDebounce: ReturnType<typeof setTimeout> | undefined;

  function resolveOrigin(skill: Skill): 'managed' | 'linked' | 'shared_home' {
    if (skill.origin === 'shared_home') return 'shared_home';
    if (skill.origin === 'managed') return 'managed';
    if (options?.dataRoot) {
      try {
        const base = join(options.dataRoot, 'skills');
        if (existsSync(base) && within(realpathSync(base), realpathSync(skill.path))) {
          return 'managed';
        }
      } catch {
        // Fall through to linked.
      }
    }
    return 'linked';
  }

  function resolveExecutorWorkspacePath(executor: ObjectRef): string | undefined {
    const tableName = executor.kind === 'bot' ? 'bots' : 'flows';
    const row = store.get<Item & { workspacePath?: string }>(tableName, executor.id);
    if (!row || typeof row.workspacePath !== 'string' || !row.workspacePath.trim()) return undefined;
    return row.workspacePath.trim();
  }

  function workspaceSkillsFor(executor: ObjectRef): WorkspaceSkillEntry[] {
    const wsPath = resolveExecutorWorkspacePath(executor);
    if (!wsPath) return [];
    return discoverWorkspaceSkills(wsPath);
  }

  function activeWorkspaceSkillsFor(executor: ObjectRef): WorkspaceSkillEntry[] {
    return workspaceSkillsFor(executor).filter((entry) => !isOptedOut(executor, entry.id));
  }

  function systemSkillsFor(executor?: ObjectRef): MaterializedSystemSkill[] {
    return systemSkills.filter((entry) =>
      isSystemSkillEligible(entry, { platform: options?.platform, executorKind: executor?.kind }),
    );
  }

  function activeSystemSkillsFor(executor: ObjectRef): MaterializedSystemSkill[] {
    return systemSkillsFor(executor).filter((entry) => !isOptedOut(executor, entry.id));
  }

  function hasActiveUserSkillsFor(executor: ObjectRef): boolean {
    return activeFor(executor).length > 0 || activeWorkspaceSkillsFor(executor).length > 0;
  }

  function hasActiveSkillsFor(executor: ObjectRef): boolean {
    return hasActiveUserSkillsFor(executor) || activeSystemSkillsFor(executor).length > 0;
  }

  function isSharedHomeSyncEnabled(): boolean {
    return store.get<SkillSettingsRow>(settingsTable, 'default')?.sharedHomeSync === true;
  }

  function stopSharedHomeWatch() {
    if (sharedHomeDebounce) {
      clearTimeout(sharedHomeDebounce);
      sharedHomeDebounce = undefined;
    }
    if (sharedHomeWatcher) {
      try {
        sharedHomeWatcher.close();
      } catch {
        /* ignore */
      }
      sharedHomeWatcher = undefined;
      sharedHomeWatchTarget = undefined;
    }
  }

  function reconcileSharedHomeSkills() {
    if (!isSharedHomeSyncEnabled()) {
      stopSharedHomeWatch();
      store.transaction(() => {
        for (const row of store.list<Skill>(skills)) {
          if (row.origin === 'shared_home' && row.status !== 'removed') {
            unwatchSkill(row.id);
            store.put<Skill>(skills, {
              ...row,
              enabled: false,
              status: 'removed',
              version: row.version + 1,
              updatedAt: Date.now(),
            });
          }
        }
      });
      return;
    }

    const foundByManifest = new Map<
      string,
      { name: string; description?: string; path: string; root: string; content: string }
    >();
    try {
      if (existsSync(sharedHomeDir)) {
        const realBase = realpathSync(sharedHomeDir);
        if (statSync(realBase).isDirectory()) {
          const children = readdirSync(realBase, { withFileTypes: true });
          for (const child of children) {
            if (foundByManifest.size >= 120) break;
            if (child.name.startsWith('.')) continue;
            if (!child.isDirectory() && !child.isSymbolicLink()) continue;
            const folder = join(realBase, child.name);
            try {
              const realFolder = realpathSync(folder);
              if (!statSync(realFolder).isDirectory()) continue;
              const manifestPath = join(realFolder, 'SKILL.md');
              const content = readBoundedFile(manifestPath, realFolder, MAX_SKILL_BYTES);
              if (!content.trim()) continue;
              const realManifest = realpathSync(manifestPath);
              foundByManifest.set(realManifest, {
                name: title(content, realFolder),
                description: description(content),
                path: realManifest,
                root: realFolder,
                content,
              });
            } catch {
              // Ignore folders without a readable SKILL.md manifest.
            }
          }
        }
      }
    } catch {
      // Ignore missing or inaccessible shared home directory.
    }

    let changed = false;
    store.transaction(() => {
      const allRows = store.list<Skill>(skills);
      const activeByPath = new Map<string, Skill>();
      const managedSlugDigests = new Set<string>();
      for (const row of allRows) {
        if (row.status === 'removed') continue;
        activeByPath.set(row.path, row);
        if (resolveOrigin(row) === 'managed') {
          const managedSlug = slugifySkillName(basename(row.root) || row.name);
          managedSlugDigests.add(`${managedSlug}:${row.contentDigest}`);
        }
      }

      const matchedSharedPaths = new Set<string>();
      for (const [manifestPath, entry] of foundByManifest) {
        const entryDigest = digest(entry.content);
        const entrySlug = slugifySkillName(basename(entry.root) || entry.name);
        const existing = activeByPath.get(manifestPath);
        // Skip mirroring an exported copy whose slug + contentDigest already match an active TideHand-managed skill.
        if (!existing && managedSlugDigests.has(`${entrySlug}:${entryDigest}`)) {
          continue;
        }
        matchedSharedPaths.add(manifestPath);
        if (existing) {
          if (existing.origin === 'shared_home') {
            if (
              existing.contentDigest !== entryDigest ||
              existing.name !== entry.name ||
              existing.description !== entry.description ||
              existing.status !== 'ready'
            ) {
              const updated: Skill = {
                ...existing,
                name: entry.name,
                contentDigest: entryDigest,
                status: 'ready',
                version: existing.version + 1,
                updatedAt: Date.now(),
              };
              if (entry.description !== undefined) updated.description = entry.description;
              else delete updated.description;
              store.put<Skill>(skills, updated);
              watchSkill(updated);
              changed = true;
            }
          }
          continue;
        }
        const saved = store.put<Skill>(skills, {
          id: id(),
          version: 1,
          name: entry.name,
          ...(entry.description !== undefined ? { description: entry.description } : {}),
          path: entry.path,
          root: entry.root,
          origin: 'shared_home',
          enabled: true,
          status: 'ready',
          updatedAt: Date.now(),
          contentDigest: entryDigest,
        });
        watchSkill(saved);
        changed = true;
      }

      for (const row of allRows) {
        if (row.origin === 'shared_home' && row.status !== 'removed' && !matchedSharedPaths.has(row.path)) {
          unwatchSkill(row.id);
          for (const opt of store.list<SkillOptOut>(optOutsTable)) {
            if (opt.skillId === row.id) store.remove(optOutsTable, opt.id);
          }
          store.put<Skill>(skills, {
            ...row,
            enabled: false,
            status: 'removed',
            version: row.version + 1,
            updatedAt: Date.now(),
          });
          changed = true;
        }
      }
    });

    if (changed) {
      options?.onHotReload?.('shared_home');
    }
    startSharedHomeWatch();
  }

  function startSharedHomeWatch() {
    if (!watchEnabled || !isSharedHomeSyncEnabled()) return;
    const sharedExists = existsSync(sharedHomeDir);
    const parentDir = dirname(sharedHomeDir);
    const desiredTarget = sharedExists ? sharedHomeDir : existsSync(parentDir) ? parentDir : undefined;
    if (!desiredTarget) return;
    if (sharedHomeWatcher && sharedHomeWatchTarget === desiredTarget) return;
    stopSharedHomeWatch();
    try {
      const recursive = sharedExists && (process.platform === 'darwin' || process.platform === 'win32');
      const watcher = watch(desiredTarget, { recursive }, () => {
        if (sharedHomeDebounce) clearTimeout(sharedHomeDebounce);
        sharedHomeDebounce = setTimeout(() => {
          sharedHomeDebounce = undefined;
          reconcileSharedHomeSkills();
        }, 250);
        sharedHomeDebounce.unref();
      });
      watcher.on('error', () => stopSharedHomeWatch());
      sharedHomeWatcher = watcher;
      sharedHomeWatchTarget = desiredTarget;
    } catch {
      // Directory watching may be unsupported on some virtual filesystems.
    }
  }

  const get = (skillId: string) => {
    const skill = store.get<Skill>(skills, skillId);
    if (!skill) throw new HostError('SKILL_NOT_FOUND');
    return skill;
  };
  function isOptedOut(executor: ObjectRef, skillId: string): boolean {
    return Boolean(store.get<SkillOptOut>(optOutsTable, skillOptOutKey(executor, skillId)));
  }
  function optOutsFor(executor: ObjectRef): SkillOptOut[] {
    return store
      .list<SkillOptOut>(optOutsTable)
      .filter((row) => row.executor.kind === executor.kind && row.executor.id === executor.id);
  }
  function activeFor(executor: ObjectRef): Skill[] {
    return store
      .list<Skill>(skills)
      .filter((row) => row.enabled && row.status === 'ready' && !isOptedOut(executor, row.id));
  }
  function refresh(skill: Skill) {
    try {
      const content = readBoundedFile(skill.path, skill.root, MAX_SKILL_BYTES);
      if (!content.trim()) throw new HostError('SKILL_MANIFEST_REQUIRED');
      const contentDigest = digest(content);
      const nextDescription = description(content);
      if (contentDigest !== skill.contentDigest || skill.status !== 'ready' || nextDescription !== skill.description) {
        const nextSkill: Skill = {
          ...skill,
          contentDigest,
          status: 'ready',
          version: skill.version + 1,
          updatedAt: Date.now(),
        };
        if (nextDescription !== undefined) nextSkill.description = nextDescription;
        else delete nextSkill.description;
        skill = store.put<Skill>(skills, nextSkill);
      }
      return { skill, content };
    } catch (error) {
      const status = error instanceof HostError ? error.code : 'RESOURCE_UNREADABLE';
      if (status !== skill.status)
        skill = store.put<Skill>(skills, { ...skill, status, version: skill.version + 1, updatedAt: Date.now() });
      return { skill, content: undefined };
    }
  }

  function unwatchSkill(skillId: string) {
    const startupTimer = startupTimers.get(skillId);
    if (startupTimer) {
      clearTimeout(startupTimer);
      startupTimers.delete(skillId);
    }
    const timer = debounceTimers.get(skillId);
    if (timer) {
      clearTimeout(timer);
      debounceTimers.delete(skillId);
    }
    const existing = watchers.get(skillId);
    if (existing) {
      try {
        existing.close();
      } catch {
        /* ignore */
      }
      watchers.delete(skillId);
    }
  }

  function reconcileSkill(skillId: string) {
    const current = store.get<Skill>(skills, skillId);
    if (!current || current.status === 'removed' || !current.enabled) {
      unwatchSkill(skillId);
      return;
    }
    const beforeVersion = current.version;
    const result = refresh(current);
    if (result.skill.version !== beforeVersion) {
      options?.onHotReload?.(skillId);
    }
  }

  function watchSkill(skill: Skill) {
    if (!watchEnabled) return;
    if (!skill.enabled || skill.status === 'removed') {
      unwatchSkill(skill.id);
      return;
    }
    if (watchers.has(skill.id)) return;
    const manifestName = basename(skill.path).toLowerCase();
    try {
      const watcher = watch(skill.root, (_event, fileName) => {
        if (fileName && basename(String(fileName)).toLowerCase() !== manifestName) return;
        const startupTimer = startupTimers.get(skill.id);
        if (startupTimer) {
          clearTimeout(startupTimer);
          startupTimers.delete(skill.id);
        }
        const prev = debounceTimers.get(skill.id);
        if (prev) clearTimeout(prev);
        const timer = setTimeout(() => {
          debounceTimers.delete(skill.id);
          reconcileSkill(skill.id);
        }, 120);
        timer.unref();
        debounceTimers.set(skill.id, timer);
      });
      watcher.on('error', () => unwatchSkill(skill.id));
      watchers.set(skill.id, watcher);
      // On macOS, libuv starts FSEvents asynchronously on a background run loop;
      // run one lightweight settle check so edits immediately after registration
      // are never missed during the watcher startup window.
      const startupTimer = setTimeout(() => {
        startupTimers.delete(skill.id);
        reconcileSkill(skill.id);
      }, 200);
      startupTimer.unref();
      startupTimers.set(skill.id, startupTimer);
    } catch {
      // Directory watching may be unsupported on some virtual filesystems.
    }
  }

  // Hydrate watchers for already-installed enabled skills.
  for (const row of store.list<Skill>(skills)) {
    if (row.enabled && row.status !== 'removed') watchSkill(row);
  }
  if (isSharedHomeSyncEnabled()) {
    reconcileSharedHomeSkills();
  }

  function bind(input: Data, attaching: boolean) {
    return store.transaction(() => {
      const executor = executorRef(input.executor);
      checkExecutor(store, executor);
      const requestedId = text(input.skillId ?? input.id, 'skillId', 200);
      if (isSystemSkillId(requestedId)) {
        const sysSkill = systemSkills.find((entry) => entry.id === requestedId);
        if (!sysSkill) throw new HostError('SKILL_NOT_FOUND');
        const optKey = skillOptOutKey(executor, sysSkill.id);
        if (attaching) {
          store.remove(optOutsTable, optKey);
        } else {
          store.put<SkillOptOut>(optOutsTable, {
            id: optKey,
            executor,
            skillId: sysSkill.id,
            disabledAt: Date.now(),
          });
        }
        return { id: optKey, definitionVersion: undefined };
      }
      if (isWorkspaceSkillId(requestedId)) {
        const wsSkill = workspaceSkillsFor(executor).find((entry) => entry.id === requestedId);
        if (!wsSkill) throw new HostError('SKILL_NOT_FOUND');
        const optKey = skillOptOutKey(executor, wsSkill.id);
        if (attaching) {
          store.remove(optOutsTable, optKey);
        } else {
          store.put<SkillOptOut>(optOutsTable, {
            id: optKey,
            executor,
            skillId: wsSkill.id,
            disabledAt: Date.now(),
          });
        }
        return { id: optKey, definitionVersion: undefined };
      }
      const skill = get(requestedId);
      const key = bindingKey(skill.id, executor);
      const optKey = skillOptOutKey(executor, skill.id);
      const previous = store.get<Binding>(bound, key);
      const required = input.required === true;
      if (attaching) {
        if (!skill.enabled) throw new HostError('SKILL_DISABLED');
        // Clear any explicit opt-out so this skill is active for the executor again.
        store.remove(optOutsTable, optKey);
        if (previous?.required !== required) {
          store.put<Binding>(bound, { id: key, skillId: skill.id, executor, required });
        }
      } else {
        // Persist an explicit opt-out record so this skill is excluded for this executor.
        store.put<SkillOptOut>(optOutsTable, {
          id: optKey,
          executor,
          skillId: skill.id,
          disabledAt: Date.now(),
        });
        if (previous) {
          store.remove(bound, key);
        }
      }
      const definitionVersion =
        executor.kind === 'flow'
          ? flows.saveSkillRefs(
              executor.id,
              bindingsFor(executor).map(({ skillId, required }) => ({ skillId, required })),
            )
          : undefined;
      return { id: key, definitionVersion };
    });
  }
  const change = (input: Data) => {
    const row = get(text(input.id ?? input.skillId, 'skillId', 200));
    version(row, input.expectedVersion);
    return row;
  };
  function formatSkillRow(skill: Skill, bindings: Binding[], optOuts: SkillOptOut[]) {
    const origin = resolveOrigin(skill);
    const companionCount = skill.status === 'ready' ? listSkillCompanionFiles(skill.root).length : 0;
    return {
      ...skill,
      origin,
      fileCount: companionCount + 1,
      bindings: bindings.filter((binding) => binding.skillId === skill.id).map((binding) => binding.executor),
      optOuts: optOuts.filter((entry) => entry.skillId === skill.id).map((entry) => entry.executor),
    };
  }

  function writeCompanionFiles(targetDir: string, files: ReadonlyArray<{ relPath: string; content: string }>) {
    const realTargetDir = realpathSync(targetDir);
    for (const file of files) {
      const dest = resolve(realTargetDir, file.relPath);
      if (!within(realTargetDir, dest)) continue;
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      const realParent = realpathSync(dirname(dest));
      if (!within(realTargetDir, realParent)) continue;
      writeFileSync(dest, file.content, 'utf8');
    }
  }

  function readZipPackageFromPath(rawPath: string) {
    const requested = text(rawPath, 'path', 4096);
    if (!isAbsolute(requested)) throw new HostError('INVALID_FIELD', { field: 'path' });
    let realZip: string;
    try {
      realZip = realpathSync(requested);
    } catch {
      throw new HostError('RESOURCE_UNREADABLE', { field: 'path' });
    }
    const info = statSync(realZip);
    if (!info.isFile()) throw new HostError('SKILL_ARCHIVE_INVALID', { reason: 'Expected a .zip file.' });
    if (info.size === 0) throw new HostError('SKILL_ARCHIVE_INVALID', { reason: 'Archive file is empty.' });
    if (info.size > MAX_SKILL_ARCHIVE_BYTES) {
      throw new HostError('RESOURCE_TOO_LARGE', {
        maxBytes: MAX_SKILL_ARCHIVE_BYTES,
        reason: 'Skill archive exceeds maximum allowed size (10 MB).',
      });
    }
    const rawBytes = new Uint8Array(readFileSync(realZip));
    if (!isZipMagic(rawBytes)) {
      throw new HostError('SKILL_ARCHIVE_INVALID', { reason: 'File is not a valid ZIP archive.' });
    }
    const pkg = readSkillArchive(rawBytes);
    const fallbackName = basename(realZip, extname(realZip));
    const inspected = inspectSkillPackage(pkg.files, pkg.executable, fallbackName);
    return { pkg, inspected };
  }

  function resolveSkillForExecutor(
    skillId: string,
    executor?: ObjectRef,
  ):
    | {
        id: string;
        version: number;
        name: string;
        description?: string;
        path: string;
        root: string;
        origin: SkillOrigin;
        sourceLabel?: string;
        sourceUrl?: string;
        enabled: boolean;
        status: string;
        content: string;
        files: string[];
      }
    | undefined {
    if (isSystemSkillId(skillId)) {
      const sysSkill = systemSkills.find((entry) => entry.id === skillId);
      if (!sysSkill) return undefined;
      if (
        executor &&
        (!isSystemSkillEligible(sysSkill, { platform: options?.platform, executorKind: executor.kind }) ||
          isOptedOut(executor, skillId))
      ) {
        return undefined;
      }
      try {
        const content = readBoundedFile(sysSkill.path, sysSkill.root, MAX_SKILL_BYTES);
        if (!content.trim()) return undefined;
        return {
          id: sysSkill.id,
          version: 1,
          name: sysSkill.name,
          ...(sysSkill.description ? { description: sysSkill.description } : {}),
          path: sysSkill.path,
          root: sysSkill.root,
          origin: 'system',
          sourceLabel: 'TideHand System',
          enabled: true,
          status: 'ready',
          content,
          files: sysSkill.files,
        };
      } catch {
        return undefined;
      }
    }

    if (isWorkspaceSkillId(skillId)) {
      if (!executor) return undefined;
      const wsSkill = workspaceSkillsFor(executor).find((entry) => entry.id === skillId);
      if (!wsSkill) return undefined;
      try {
        const content = readBoundedFile(wsSkill.path, wsSkill.root, MAX_SKILL_BYTES);
        if (!content.trim()) return undefined;
        return {
          id: wsSkill.id,
          version: 1,
          name: wsSkill.name,
          ...(wsSkill.description ? { description: wsSkill.description } : {}),
          path: wsSkill.path,
          root: wsSkill.root,
          origin: 'workspace',
          sourceLabel: wsSkill.sourceLabel,
          enabled: true,
          status: 'ready',
          content,
          files: listSkillCompanionFiles(wsSkill.root),
        };
      } catch {
        return undefined;
      }
    }

    const row = store.get<Skill>(skills, skillId);
    if (!row || row.status === 'removed') return undefined;
    const snap = refresh(row);
    if (!snap.content) return undefined;
    return {
      id: snap.skill.id,
      version: snap.skill.version,
      name: snap.skill.name,
      ...(snap.skill.description ? { description: snap.skill.description } : {}),
      path: snap.skill.path,
      root: snap.skill.root,
      origin: resolveOrigin(snap.skill),
      ...(snap.skill.sourceUrl ? { sourceUrl: snap.skill.sourceUrl } : {}),
      enabled: snap.skill.enabled,
      status: snap.skill.status,
      content: snap.content,
      files: listSkillCompanionFiles(snap.skill.root),
    };
  }

  const handlers: Handlers = {
    'skills.list': () => {
      const bindings = store.list<Binding>(bound);
      const optOuts = store.list<SkillOptOut>(optOutsTable);
      return store
        .list<Skill>(skills)
        .filter((row) => row.status !== 'removed')
        .map((skill) => formatSkillRow(skill, bindings, optOuts));
    },
    'skills.listSystem': () => {
      const optOuts = store.list<SkillOptOut>(optOutsTable);
      return systemSkillsFor().map((entry) => ({
        ...entry,
        version: 1,
        bindings: [],
        optOuts: optOuts.filter((row) => row.skillId === entry.id).map((row) => row.executor),
      }));
    },
    'skills.listForExecutor': (input) => {
      const executor = executorRef(input.executor);
      checkExecutor(store, executor);
      const bindings = store.list<Binding>(bound);
      const optOuts = store.list<SkillOptOut>(optOutsTable);
      const globalSkills = store
        .list<Skill>(skills)
        .filter((row) => row.enabled && row.status === 'ready')
        .map((skill) => ({
          ...formatSkillRow(skill, bindings, optOuts),
          active: !isOptedOut(executor, skill.id),
        }));
      const workspaceSkills = workspaceSkillsFor(executor).map((entry) => ({
        ...entry,
        enabled: true,
        status: 'ready',
        readonly: true,
        active: !isOptedOut(executor, entry.id),
      }));
      const resolvedSystemSkills = systemSkillsFor(executor).map((entry) => ({
        ...entry,
        version: 1,
        active: !isOptedOut(executor, entry.id),
      }));
      return { globalSkills, workspaceSkills, systemSkills: resolvedSystemSkills };
    },
    'skills.inspect': (input) => {
      const skillId = text(input.id ?? input.skillId, 'skillId', 200);
      const executor = input.executor && typeof input.executor === 'object' ? executorRef(input.executor) : undefined;
      const resolved = resolveSkillForExecutor(skillId, executor);
      if (!resolved) throw new HostError('SKILL_NOT_FOUND');
      return resolved;
    },
    'skills.getSyncSettings': () => {
      const sharedHomeSync = isSharedHomeSyncEnabled();
      const syncedCount = store
        .list<Skill>(skills)
        .filter((row) => row.origin === 'shared_home' && row.status !== 'removed').length;
      return {
        sharedHomeSync,
        sharedHomeDir,
        syncedCount,
      };
    },
    'skills.setSyncSettings': (input) => {
      const sharedHomeSync = bool(input.sharedHomeSync, 'sharedHomeSync');
      store.put<SkillSettingsRow>(settingsTable, {
        id: 'default',
        sharedHomeSync,
        updatedAt: Date.now(),
      });
      reconcileSharedHomeSkills();
      const syncedCount = store
        .list<Skill>(skills)
        .filter((row) => row.origin === 'shared_home' && row.status !== 'removed').length;
      return {
        sharedHomeSync,
        sharedHomeDir,
        syncedCount,
      };
    },
    'skills.exportToSharedHome': (input) => {
      const requestedId = text(input.id ?? input.skillId, 'skillId', 200);
      if (isSystemSkillId(requestedId)) {
        throw new HostError('SYSTEM_SKILL_READ_ONLY', { skillId: requestedId });
      }
      const skill = get(requestedId);
      if (skill.status === 'removed') throw new HostError('SKILL_NOT_FOUND');
      const overwrite = input.overwrite === true;
      const slug = optionalText(input.slug, 'slug', 64) ?? slugifySkillName(basename(skill.root) || skill.name);
      return exportSkillDirectoryToSharedHome({
        sourceRoot: skill.root,
        slug,
        sharedHomeDir,
        overwrite,
      });
    },
    'skills.previewZip': (input) => {
      const { inspected } = readZipPackageFromPath(text(input.path, 'path', 4096));
      return {
        slug: inspected.slug,
        name: inspected.name,
        description: inspected.description,
        fileNames: inspected.fileNames,
        scriptFiles: inspected.scriptFiles,
        totalBytes: inspected.totalBytes,
        contentPreview: inspected.skillMd.slice(0, 1_500),
      };
    },
    'skills.installFromZip': (input) => {
      if (!options?.dataRoot) throw new HostError('STORAGE_UNAVAILABLE');
      const { pkg, inspected } = readZipPackageFromPath(text(input.path, 'path', 4096));
      if (inspected.scriptFiles.length > 0 && input.confirmScripts !== true) {
        throw new HostError('SKILL_SCRIPTS_CONFIRM_REQUIRED', {
          scriptFiles: inspected.scriptFiles.slice(0, 20),
        });
      }
      const slug = slugifySkillName(optionalText(input.slug, 'slug', 64) ?? inspected.slug);
      const displayName = optionalText(input.name, 'name', 120) ?? inspected.name;
      const skillsBase = join(options.dataRoot, 'skills');
      mkdirSync(skillsBase, { recursive: true, mode: 0o700 });
      const realBase = realpathSync(skillsBase);
      const targetDir = resolve(realBase, slug);
      if (!within(realBase, targetDir) || targetDir === realBase) {
        throw new HostError('SKILL_FILE_FORBIDDEN', { slug });
      }
      const stagingDir = join(realBase, `.staging-zip-${slug}-${randomUUID()}`);
      let realTargetDir: string;
      try {
        mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
        const realStagingDir = realpathSync(stagingDir);
        for (const [relPath, fileBytes] of Object.entries(pkg.files)) {
          const dest = resolve(realStagingDir, relPath);
          if (!within(realStagingDir, dest)) throw new HostError('SKILL_FILE_FORBIDDEN', { path: relPath });
          mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
          const realParent = realpathSync(dirname(dest));
          if (!within(realStagingDir, realParent)) throw new HostError('SKILL_FILE_FORBIDDEN', { path: relPath });
          writeFileSync(dest, fileBytes);
          if (pkg.executable.has(relPath)) {
            try {
              chmodSync(dest, 0o755);
            } catch {
              /* ignore on non-POSIX */
            }
          }
        }
        rmSync(targetDir, { recursive: true, force: true });
        renameSync(realStagingDir, targetDir);
        realTargetDir = realpathSync(targetDir);
      } catch (err) {
        rmSync(stagingDir, { recursive: true, force: true });
        throw err;
      }

      const manifestPath = realpathSync(join(realTargetDir, 'SKILL.md'));
      return store.transaction(() => {
        const desc = description(inspected.skillMd);
        const known = store.list<Skill>(skills).find((row) => row.path === manifestPath && row.status !== 'removed');
        if (known) {
          const nextRow: Skill = {
            ...known,
            name: displayName,
            origin: 'managed',
            contentDigest: digest(inspected.skillMd),
            status: 'ready',
            enabled: true,
            version: known.version + 1,
            updatedAt: Date.now(),
          };
          if (desc !== undefined) nextRow.description = desc;
          else delete nextRow.description;
          const updated = store.put<Skill>(skills, nextRow);
          unwatchSkill(known.id);
          watchSkill(updated);
          return { ...updated, fileCount: inspected.fileNames.length };
        }
        const saved = store.put<Skill>(skills, {
          id: id(),
          version: 1,
          name: displayName,
          ...(desc !== undefined ? { description: desc } : {}),
          path: manifestPath,
          root: realTargetDir,
          origin: 'managed',
          enabled: true,
          status: 'ready',
          updatedAt: Date.now(),
          contentDigest: digest(inspected.skillMd),
        });
        watchSkill(saved);
        return { ...saved, fileCount: inspected.fileNames.length };
      });
    },
    'skills.listOptOuts': (input) => {
      const all = store.list<SkillOptOut>(optOutsTable);
      if (input.executor && typeof input.executor === 'object') {
        const exec = executorRef(input.executor);
        return all.filter((row) => row.executor.kind === exec.kind && row.executor.id === exec.id);
      }
      return all;
    },
    'skills.clearOptOuts': (input) =>
      store.transaction(() => {
        const executor = executorRef(input.executor);
        checkExecutor(store, executor);
        let cleared = 0;
        for (const row of optOutsFor(executor)) {
          store.remove(optOutsTable, row.id);
          cleared++;
        }
        return { cleared };
      }),
    'skills.discover': (input) => {
      const extra = Array.isArray(input.directories)
        ? input.directories.filter((item): item is string => typeof item === 'string' && isAbsolute(item)).slice(0, 6)
        : [];
      const existingPaths = new Set(
        store
          .list<Skill>(skills)
          .filter((row) => row.status !== 'removed')
          .map((row) => row.path),
      );
      return discoverLocalSkills(extra, existingPaths, options?.dataRoot, options?.homeDir);
    },
    'skills.add': (input) =>
      store.transaction(() => {
        const selected = selectedFile(input.path);
        const known = store.list<Skill>(skills).find((row) => row.path === selected.path && row.status !== 'removed');
        if (known) {
          const updated = refresh(known).skill;
          watchSkill(updated);
          return updated;
        }
        const desc = description(selected.content);
        const isManaged =
          Boolean(options?.dataRoot) &&
          existsSync(join(options!.dataRoot!, 'skills')) &&
          within(realpathSync(join(options!.dataRoot!, 'skills')), selected.path);
        const value: Skill = {
          id: id(),
          version: 1,
          name: optionalText(input.name, 'name', 120) ?? title(selected.content, selected.root),
          ...(desc !== undefined ? { description: desc } : {}),
          path: selected.path,
          root: selected.root,
          origin: isManaged ? 'managed' : 'linked',
          enabled: true,
          status: 'ready',
          updatedAt: Date.now(),
          contentDigest: digest(selected.content),
        };
        const saved = store.put<Skill>(skills, value);
        watchSkill(saved);
        return saved;
      }),
    'skills.installFromGitHub': async (input) => {
      if (!options?.dataRoot) throw new HostError('STORAGE_UNAVAILABLE');
      const runtimeFetch = await resolveRuntimeFetch(options?.fetchImpl);
      const parsed = parseGitHubSkillSource(text(input.source, 'source', 500));
      const tryFetch = async (url: string): Promise<string | null> => {
        const res = await runtimeFetch(url, { headers: { Accept: 'text/plain' } });
        if (res.status === 404) return null;
        if (!res.ok) throw new HostError('SKILL_DOWNLOAD_FAILED', { status: res.status });
        const body = await res.text();
        if (Buffer.byteLength(body, 'utf8') > MAX_SKILL_BYTES) {
          throw new HostError('RESOURCE_TOO_LARGE', { maxBytes: MAX_SKILL_BYTES });
        }
        return body;
      };

      let content = await tryFetch(parsed.rawUrl);
      let resolvedSourceUrl = parsed.rawUrl;
      if (content === null && parsed.fallbackRawUrl) {
        content = await tryFetch(parsed.fallbackRawUrl);
        if (content !== null) resolvedSourceUrl = parsed.fallbackRawUrl;
      }
      if (content === null) {
        try {
          const repoSource = parsed.displaySource.split('@')[0]!;
          const preview = await fetchRemoteSkillPreview({
            sourceKind: 'skills.sh',
            source: repoSource,
            fetchImpl: runtimeFetch,
          });
          content = preview.content;
          resolvedSourceUrl = preview.resolvedUrl;
        } catch {
          // Keep original missing-manifest error below when multi-path discovery also misses.
        }
      }
      if (!content?.trim()) {
        throw new HostError('SKILL_MANIFEST_REQUIRED');
      }

      const skillsBase = join(options.dataRoot, 'skills');
      const targetDir = join(skillsBase, parsed.slug);
      mkdirSync(targetDir, { recursive: true, mode: 0o700 });
      const manifestPath = join(targetDir, 'SKILL.md');
      writeFileSync(manifestPath, content, 'utf8');
      const companions = await fetchGitHubSkillCompanionFiles({
        resolvedManifestUrl: resolvedSourceUrl,
        fetchImpl: runtimeFetch,
      });
      if (companions.length > 0) {
        writeCompanionFiles(targetDir, companions);
      }

      const realManifest = realpathSync(manifestPath);
      const realRoot = dirname(realManifest);
      return store.transaction(() => {
        const desc = description(content!);
        const known = store.list<Skill>(skills).find((row) => row.path === realManifest && row.status !== 'removed');
        if (known) {
          const nextRow: Skill = {
            ...known,
            name: optionalText(input.name, 'name', 120) ?? title(content!, realRoot),
            origin: 'managed',
            contentDigest: digest(content!),
            sourceUrl: resolvedSourceUrl,
            status: 'ready',
            version: known.version + 1,
            updatedAt: Date.now(),
          };
          if (desc !== undefined) nextRow.description = desc;
          else delete nextRow.description;
          const updated = store.put<Skill>(skills, nextRow);
          unwatchSkill(known.id);
          watchSkill(updated);
          return updated;
        }
        const saved = store.put<Skill>(skills, {
          id: id(),
          version: 1,
          name: optionalText(input.name, 'name', 120) ?? title(content!, realRoot),
          ...(desc !== undefined ? { description: desc } : {}),
          path: realManifest,
          root: realRoot,
          origin: 'managed',
          sourceUrl: resolvedSourceUrl,
          enabled: true,
          status: 'ready',
          updatedAt: Date.now(),
          contentDigest: digest(content!),
        });
        watchSkill(saved);
        return saved;
      });
    },
    'skills.installFromRegistry': async (input) => {
      if (!options?.dataRoot) throw new HostError('STORAGE_UNAVAILABLE');
      const sourceKind: SkillRegistrySource =
        input.sourceKind === 'clawhub' || input.sourceKind === 'curated' || input.sourceKind === 'skills.sh'
          ? input.sourceKind
          : 'skills.sh';
      const source = text(input.source, 'source', 300);
      const skillId = optionalText(input.skillId, 'skillId', 120);
      const slug = optionalText(input.slug, 'slug', 120);
      const preview = await fetchRemoteSkillPreview({
        sourceKind,
        source,
        skillId,
        slug,
        fetchImpl: options?.fetchImpl,
      });

      const skillsBase = join(options.dataRoot, 'skills');
      const targetDir = join(skillsBase, preview.slug);
      mkdirSync(targetDir, { recursive: true, mode: 0o700 });
      const manifestPath = join(targetDir, 'SKILL.md');
      writeFileSync(manifestPath, preview.content, 'utf8');
      const runtimeFetch = await resolveRuntimeFetch(options?.fetchImpl);
      const companions = await fetchGitHubSkillCompanionFiles({
        resolvedManifestUrl: preview.resolvedUrl,
        fetchImpl: runtimeFetch,
      });
      if (companions.length > 0) {
        writeCompanionFiles(targetDir, companions);
      }

      const realManifest = realpathSync(manifestPath);
      const realRoot = dirname(realManifest);
      return store.transaction(() => {
        const desc = description(preview.content);
        const known = store.list<Skill>(skills).find((row) => row.path === realManifest && row.status !== 'removed');
        if (known) {
          const nextRow: Skill = {
            ...known,
            name: optionalText(input.name, 'name', 120) ?? title(preview.content, realRoot),
            origin: 'managed',
            contentDigest: digest(preview.content),
            sourceUrl: preview.resolvedUrl,
            status: 'ready',
            version: known.version + 1,
            updatedAt: Date.now(),
          };
          if (desc !== undefined) nextRow.description = desc;
          else delete nextRow.description;
          const updated = store.put<Skill>(skills, nextRow);
          unwatchSkill(known.id);
          watchSkill(updated);
          return updated;
        }
        const saved = store.put<Skill>(skills, {
          id: id(),
          version: 1,
          name: optionalText(input.name, 'name', 120) ?? title(preview.content, realRoot),
          ...(desc !== undefined ? { description: desc } : {}),
          path: realManifest,
          root: realRoot,
          origin: 'managed',
          sourceUrl: preview.resolvedUrl,
          enabled: true,
          status: 'ready',
          updatedAt: Date.now(),
          contentDigest: digest(preview.content),
        });
        watchSkill(saved);
        return saved;
      });
    },
    'skills.refresh': (input) => {
      const requestedId = text(input.id ?? input.skillId, 'skillId', 200);
      if (isSystemSkillId(requestedId)) throw new HostError('SYSTEM_SKILL_READ_ONLY', { skillId: requestedId });
      return store.transaction(() => refresh(change(input)).skill);
    },
    'skills.setEnabled': (input) =>
      store.transaction(() => {
        const requestedId = text(input.id ?? input.skillId, 'skillId', 200);
        if (isSystemSkillId(requestedId)) throw new HostError('SYSTEM_SKILL_READ_ONLY', { skillId: requestedId });
        const row = change(input);
        if (row.status === 'removed') throw new HostError('SKILL_NOT_FOUND');
        const enabled = bool(input.enabled, 'enabled');
        const saved = store.put<Skill>(skills, { ...row, enabled, version: row.version + 1, updatedAt: Date.now() });
        watchSkill(saved);
        return saved;
      }),
    'skills.remove': (input) =>
      store.transaction(() => {
        const requestedId = text(input.id ?? input.skillId, 'skillId', 200);
        if (isSystemSkillId(requestedId)) throw new HostError('SYSTEM_SKILL_READ_ONLY', { skillId: requestedId });
        const row = change(input);
        unwatchSkill(row.id);
        for (const opt of store.list<SkillOptOut>(optOutsTable)) {
          if (opt.skillId === row.id) store.remove(optOutsTable, opt.id);
        }
        return store.put<Skill>(skills, {
          ...row,
          enabled: false,
          status: 'removed',
          version: row.version + 1,
          updatedAt: Date.now(),
        });
      }),
    'skills.bind': (input) => bind(input, true),
    'skills.unbind': (input) => bind(input, false),
  };
  function bindingsFor(executor: ObjectRef) {
    return store
      .list<Binding>(bound)
      .filter((row) => row.executor.kind === executor.kind && row.executor.id === executor.id);
  }

  function requiredPinsFor(executor: ObjectRef, prepared?: PreparedRun): Array<{ skillId: string; required: boolean }> {
    const snapshot = prepared?.metadata?.skillRefs;
    const raw: Array<Binding | FlowSkill> =
      executor.kind === 'flow' && Array.isArray(snapshot) ? snapshot : bindingsFor(executor);
    return raw.filter((ref) => ref.required === true).map((ref) => ({ skillId: ref.skillId, required: true }));
  }

  function computeRequiredSkillDigest(executor: ObjectRef, prepared?: PreparedRun): string {
    return digest(
      requiredPinsFor(executor, prepared)
        .map((ref) => [ref.skillId, ref.required])
        .sort(),
    );
  }

  function computeSkillBindingDigest(executor: ObjectRef, prepared?: PreparedRun): string {
    const requiredPins = requiredPinsFor(executor, prepared)
      .map((ref) => [ref.skillId, ref.required])
      .sort();
    const optOutIds = optOutsFor(executor)
      .map((row) => row.skillId)
      .sort();
    const enabledIds = store
      .list<Skill>(skills)
      .filter((row) => row.enabled && row.status !== 'removed')
      .map((row) => row.id)
      .sort();
    return digest([requiredPins, optOutIds, enabledIds]);
  }

  function decorate(run: Run, prepared: PreparedRun) {
    const executor = run.request.executor;
    const principalPolicy = options?.aclStore?.resolvePolicy(resolveRunPrincipalId(run));
    const isNonOwnerChannelDm =
      run.request.origin?.kind === 'channel' &&
      run.request.origin?.chatType !== 'group' &&
      run.request.origin?.isOwner !== true;
    const nonOwner = Boolean((principalPolicy && !isOwnerPolicy(principalPolicy)) || isNonOwnerChannelDm);
    const requiredPins = nonOwner ? [] : requiredPinsFor(executor, prepared);
    const requiredIds = new Set(requiredPins.map((ref) => ref.skillId));
    const active: Array<{ id: string; version: number; digest: string; mode: 'inline' | 'catalog' }> = [];
    const diagnostics: Data[] = [];

    // Tier 3: Explicitly required pinned skills (e.g. deterministic Flow definitions) are inlined directly.
    let requiredBudget = MAX_REQUIRED_SKILL_CHARS;
    for (const pin of requiredPins) {
      const skill = get(pin.skillId);
      if (isOptedOut(executor, skill.id)) {
        throw new HostError('SKILL_UNAVAILABLE', { id: skill.id, reason: 'SKILL_OPTED_OUT' });
      }
      const snapshot = skill.enabled && skill.status !== 'removed' ? refresh(skill) : { skill, content: undefined };
      if (!snapshot.content || snapshot.content.length > requiredBudget) {
        const reason = snapshot.content
          ? 'SKILL_CONTEXT_LIMIT'
          : !skill.enabled
            ? 'SKILL_DISABLED'
            : snapshot.skill.status;
        throw new HostError('SKILL_UNAVAILABLE', { id: skill.id, reason });
      }
      requiredBudget -= snapshot.content.length;
      active.push({
        id: skill.id,
        version: snapshot.skill.version,
        digest: snapshot.skill.contentDigest,
        mode: 'inline',
      });
      prepared.messages.splice(1, 0, {
        role: 'system',
        content:
          'Selected local Skill: ' +
          skill.name +
          '\nIts instructions can guide this request. Tool access requires current authorization.\n' +
          snapshot.content,
      });
    }

    // Tier 1: Built-in System Skills (`[system]`), workspace skills (`[workspace]`),
    // and non-required enabled global skills are exposed via a compact deterministic catalog index;
    // models load full instructions via `read_skill({ skillId })` and companion files via `read_skill_file`.
    // SEC-03: Never expose local, system, or workspace skill catalog to non-owner principals.
    const systemCandidates = nonOwner ? [] : activeSystemSkillsFor(executor);
    const workspaceCandidates = nonOwner ? [] : activeWorkspaceSkillsFor(executor);
    const catalogCandidates = nonOwner
      ? []
      : activeFor(executor)
          .filter((row) => !requiredIds.has(row.id))
          .sort((a, b) => a.name.localeCompare(b.name));
    const catalogLines: string[] = [];
    let catalogBudget = MAX_SKILL_CATALOG_CHARS;

    for (const sysSkill of systemCandidates) {
      const desc = sysSkill.description?.trim();
      const line = desc
        ? `- [${sysSkill.id}] ${sysSkill.name} [system]: ${desc}`
        : `- [${sysSkill.id}] ${sysSkill.name} [system]`;
      if (line.length + 1 > catalogBudget) {
        diagnostics.push({ id: sysSkill.id, reason: 'SKILL_CATALOG_LIMIT' });
        continue;
      }
      catalogBudget -= line.length + 1;
      catalogLines.push(line);
      active.push({
        id: sysSkill.id,
        version: 1,
        digest: sysSkill.contentDigest,
        mode: 'catalog',
      });
    }

    for (const wsSkill of workspaceCandidates) {
      const desc = wsSkill.description?.trim();
      const line = desc
        ? `- [${wsSkill.id}] ${wsSkill.name} [workspace]: ${desc}`
        : `- [${wsSkill.id}] ${wsSkill.name} [workspace]`;
      if (line.length + 1 > catalogBudget) {
        diagnostics.push({ id: wsSkill.id, reason: 'SKILL_CATALOG_LIMIT' });
        continue;
      }
      catalogBudget -= line.length + 1;
      catalogLines.push(line);
      active.push({
        id: wsSkill.id,
        version: 1,
        digest: wsSkill.contentDigest,
        mode: 'catalog',
      });
    }

    for (const candidate of catalogCandidates) {
      const snapshot = refresh(candidate);
      if (!snapshot.content) {
        diagnostics.push({ id: candidate.id, reason: snapshot.skill.status });
        continue;
      }
      const desc = snapshot.skill.description?.trim();
      const line = desc
        ? `- [${snapshot.skill.id}] ${snapshot.skill.name}: ${desc}`
        : `- [${snapshot.skill.id}] ${snapshot.skill.name}`;
      if (line.length + 1 > catalogBudget) {
        diagnostics.push({ id: candidate.id, reason: 'SKILL_CATALOG_LIMIT' });
        continue;
      }
      catalogBudget -= line.length + 1;
      catalogLines.push(line);
      active.push({
        id: snapshot.skill.id,
        version: snapshot.skill.version,
        digest: snapshot.skill.contentDigest,
        mode: 'catalog',
      });
    }
    if (catalogLines.length > 0) {
      const catalogBlock =
        'Available local Skills (enabled by default; call read_skill({ skillId }) when a task matches to load full instructions, and read_skill_file({ skillId, path }) for companion files; use tool_call if deferred):\n' +
        catalogLines.join('\n');
      const primarySystem = prepared.messages[0];
      if (primarySystem && primarySystem.role === 'system' && typeof primarySystem.content === 'string') {
        // Insert strictly BEFORE the Tier-3 volatile tail so KV prefix caching stays intact
        // across turns and Flow runs without adding a second system message.
        const volatileMarkers = [
          '\nExecutor state:',
          '\nFlow runtime state:',
          '\nIsolated run output directory:',
          '\nCurrent host local time:',
          '\nHost clock at run start:',
          '\n<turn-context>',
        ];
        let insertAt = -1;
        for (const marker of volatileMarkers) {
          const idx = primarySystem.content.indexOf(marker);
          if (idx !== -1 && (insertAt === -1 || idx < insertAt)) {
            insertAt = idx;
          }
        }
        primarySystem.content =
          insertAt !== -1
            ? `${primarySystem.content.slice(0, insertAt)}\n${catalogBlock}${primarySystem.content.slice(insertAt)}`
            : `${primarySystem.content}\n${catalogBlock}`;
      } else {
        prepared.messages.splice(1, 0, {
          role: 'system',
          content: catalogBlock,
        });
      }
    }

    const skillBindingDigest = computeSkillBindingDigest(executor, prepared);
    const requiredSkillDigest = computeRequiredSkillDigest(executor, prepared);
    prepared.metadata = {
      ...prepared.metadata,
      skills: active,
      skillDiagnostics: diagnostics,
      skillBindingDigest,
      requiredSkillDigest,
    };
    prepared.contextFingerprint = digest([prepared.contextFingerprint, active, skillBindingDigest]);
  }
  function validatePrepared(run: Run, prepared: PreparedRun) {
    if (prepared.metadata?.skillBindingDigest === undefined) return;
    const executor = run.request.executor;
    // Validate required pinned skills & inlined skill content strictly;
    // catalog-only opt-out changes (e.g. create_skill or settings updates) take effect on the next turn.
    if (
      prepared.metadata?.requiredSkillDigest !== undefined &&
      computeRequiredSkillDigest(executor, prepared) !== prepared.metadata.requiredSkillDigest
    ) {
      throw new HostError('SKILL_BINDINGS_CHANGED');
    }
    for (const active of (prepared.metadata.skills ?? []) as Array<{
      id: string;
      digest: string;
      mode?: 'inline' | 'catalog';
    }>) {
      if (active.mode === 'catalog') continue;
      const skill = get(active.id);
      if (!skill.enabled || skill.status === 'removed' || isOptedOut(executor, skill.id)) {
        throw new HostError('SKILL_CHANGED', { id: active.id });
      }
      const current = refresh(skill);
      if (!current.content || current.skill.contentDigest !== active.digest)
        throw new HostError('SKILL_CHANGED', { id: active.id });
    }
  }
  function readActiveSkillContent(
    skillId: string,
    executor?: ObjectRef,
  ): { id: string; name: string; content: string; files: string[]; origin: SkillOrigin } | undefined {
    const resolved = resolveSkillForExecutor(skillId, executor);
    if (!resolved || !resolved.enabled || resolved.status !== 'ready') return undefined;
    if (executor && isOptedOut(executor, resolved.id)) return undefined;
    return {
      id: resolved.id,
      name: resolved.name,
      content: resolved.content,
      files: resolved.files,
      origin: resolved.origin,
    };
  }

  function close() {
    stopSharedHomeWatch();
    for (const skillId of [...watchers.keys()]) unwatchSkill(skillId);
  }
  return {
    handlers,
    decorate,
    validatePrepared,
    readActiveSkillContent,
    resolveSkillForExecutor,
    systemSkillsFor,
    activeSystemSkillsFor,
    workspaceSkillsFor,
    activeWorkspaceSkillsFor,
    hasActiveUserSkillsFor,
    hasActiveSkillsFor,
    reconcileSharedHomeSkills,
    close,
    isOptedOut,
    activeFor,
    computeSkillBindingDigest,
    computeRequiredSkillDigest,
  };
}
