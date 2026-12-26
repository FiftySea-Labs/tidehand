import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, resolve, sep } from 'node:path';
import { isSensitiveCredentialPath, normalizePathForCompare, resolveRealOrParent } from './sensitive-paths';
import { listIsolatedHostContainerRoots } from './storage-layout';
import {
  extractEmbeddedSubstitutions,
  isInputRedirOp,
  isOutputRedirOp,
  isSegmentSeparator,
  NESTED_SHELL_BINS,
  tokenizeShell,
  unwrapCommand,
} from './shell-guard/parser';
import { isSafeReadonlyBinWithArgs } from './shell-guard/readonly-rules';

const HOST_SECRET_KEY_FILE = 'master.key';
const ESCAPED_HOST_SECRET_KEY = HOST_SECRET_KEY_FILE.replace('.', '\\.');

/**
 * Matches explicit host secret and SQLite database filenames that remain
 * hard-denied across ALL permission tiers (including Owner interactive `trusted`).
 */
export const HARD_PROTECTED_HOST_ASSET_RE = new RegExp(
  `\\b(?:tidehand\\.db|workspace\\.sqlite|state\\.sqlite)(?:-wal|-shm)?\\b|(?:^|[\\s"'\`=/\\\\])${ESCAPED_HOST_SECRET_KEY}(?=$|[\\s"'\`;|&()<>\`])|\\b(?:antigravity-oauth-token|acp_token\\.json)\\b`,
  'i',
);

const COPY_STYLE_BINS: ReadonlySet<string> = new Set(['cp', 'install', 'rsync']);
const COPY_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-S',
  '--suffix',
  '-m',
  '-o',
  '-g',
  '--owner',
  '--group',
  '--mode',
]);
const FIND_MUTATING_OR_EXEC_FLAGS: ReadonlySet<string> = new Set([
  '-exec',
  '-execdir',
  '-ok',
  '-okdir',
  '-delete',
  '-fprint',
  '-fprint0',
  '-fprintf',
  '-fls',
]);
const LEGACY_ALIAS_MUTATE_BINS: ReadonlySet<string> = new Set([
  'mkdir',
  'touch',
  'ln',
  'tee',
  'cp',
  'mv',
  'install',
  'rsync',
  'dd',
  'tar',
  'unzip',
  'rm',
  'rmdir',
  'chmod',
  'chown',
  'truncate',
]);
const VAR_DECL_BINS: ReadonlySet<string> = new Set(['export', 'local', 'readonly', 'declare', 'typeset']);
const PIPELINE_EXEC_BINS: ReadonlySet<string> = new Set(['xargs', 'eval', 'source', '.']);
const SHELL_VAR_ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;
const FLAG_VALUE_ASSIGN_RE = /^(--?[A-Za-z0-9_-]+)=(.+)$/s;
const DD_IF_RE = /^if=(.+)$/is;
const DD_OF_RE = /^of=(.+)$/is;
const MAX_GUARD_DEPTH = 3;

type HostStatePathClass = 'outside' | 'own_workspace' | 'allowed_readonly' | 'forbidden';

export interface HostStateGuardOptions {
  /** Exact authorized read-only files under `dataRoot` (e.g. run attachments). */
  readonly allowedReadFiles?: readonly string[];
  /** Optional read-only directories under `dataRoot` (e.g. harness-generated images or legacy read-only dirs). */
  readonly allowedReadDirs?: readonly string[];
  /** Optional writable directories under `dataRoot` (only relevant for non-separated test/legacy layouts). */
  readonly allowedWritableDirs?: readonly string[];
  /**
   * Optional pre-migration `<dataRoot>/{bots,skills}/<own>` aliases derived strictly for the
   * current Owner run's own migrated BOT sandbox and active managed skills. When an alias no
   * longer exists on disk, Owner interactive `trusted` allows non-mutating probes (including
   * stale `.venv/bin/python` checks from pre-migration transcripts) to hit clean OS ENOENT
   * instead of aborting ACP runs with `data_root_protected`.
   */
  readonly migratedLegacyReadAliases?: readonly string[];
}

function isWithinDir(candidate: string, dirPath: string): boolean {
  const realCandidate = normalizePathForCompare(resolveRealOrParent(candidate));
  const realDir = normalizePathForCompare(resolveRealOrParent(dirPath));
  if (realCandidate === realDir) return true;
  const prefix = realDir.endsWith(sep) ? realDir : `${realDir}${sep}`;
  return realCandidate.startsWith(prefix);
}

function expandHomeAndVars(token: string, home: string, shellVars: ReadonlyMap<string, string>): string {
  let out = token;
  if (shellVars.size > 0 && out.includes('$')) {
    out = out.replace(
      /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)(?=$|[^A-Za-z0-9_])/g,
      (match, braced: string | undefined, bare: string | undefined) => {
        const key = braced ?? bare;
        if (key && shellVars.has(key)) return shellVars.get(key)!;
        return match;
      },
    );
  }
  if (out === '~' || out === '$HOME' || out === '$' + '{HOME}') return home;
  if (out.startsWith('~/')) return resolve(home, out.slice(2));
  return out.replace(/\$\{HOME\}|\$HOME(?=$|[\\/])/g, home);
}

function hasComplexParamExpansionOnVars(raw: string, watchedVars: ReadonlySet<string>): boolean {
  if (watchedVars.size === 0 || !raw.includes('${')) return false;
  const re = /\$\{([^}]*)\}/g;
  let match: RegExpExecArray | null = re.exec(raw);
  while (match !== null) {
    const body = match[1]!;
    for (const name of watchedVars) {
      if (body === name) continue;
      if (body.startsWith(name) && body.length > name.length && !/^[A-Za-z0-9_]/.test(body[name.length]!)) {
        return true;
      }
      if ((body.startsWith('!') || body.startsWith('#')) && body.slice(1).startsWith(name)) {
        return true;
      }
    }
    match = re.exec(raw);
  }
  return false;
}

function extractRawPathCandidate(text: string, startIdx: number, prefixLen: number): string {
  const openQuote =
    startIdx > 0 && (text[startIdx - 1] === "'" || text[startIdx - 1] === '"') ? text[startIdx - 1] : null;
  let end = startIdx + prefixLen;
  while (end < text.length) {
    const ch = text[end]!;
    if (openQuote) {
      if (ch === openQuote || /[;|&()<>`\n\r]/.test(ch)) break;
    } else if (/[\s'"`;|&()<>`\n\r]/.test(ch)) {
      break;
    }
    end += 1;
  }
  return text.slice(startIdx, end);
}

/**
 * Narrow, zero-false-positive check for Owner interactive Full Access (`trusted`) mode
 * with narrow sensitive-asset protection.
 *
 * Blocks only direct references to host SQLite DBs, `master.key`, and runtime OAuth/ACP
 * token filenames — never directory-tree blacklists or Bash syntax guessing on `uv`, `pip`,
 * `.venv` symlinks, or user-owned skills/BOT workspaces.
 */
export function shellReferencesHardProtectedHostAsset(command: string): boolean {
  if (!command.trim()) return false;
  return HARD_PROTECTED_HOST_ASSET_RE.test(command);
}

/**
 * Narrow, zero-false-positive host-state guard for Owner interactive Full Access (`trusted`).
 *
 * Unlike non-trusted modes, Owner interactive Full Access allows ANY command/tool (including
 * `python3 -c`, `ffmpeg`, `pdftotext`, `.venv/bin/python`, `uv`, quotes, inline scripts) to
 * read/process explicitly authorized run attachments (`allowedReadFiles`) and operate freely
 * inside `ownWorkspacePath`, `allowedWritableDirs` (own BOT sandbox + active managed skills),
 * and any path outside isolated host containers — while still blocking hard-protected host
 * assets (`workspace.sqlite*`, `tidehand.db*`, `master.key`, runtime OAuth tokens), private
 * host state (`vault/`, `backups/`, `model-runtimes/`), and sibling BOT sandboxes / disabled skills.
 */
export function shellReferencesOwnerTrustedForbiddenTarget(
  command: string,
  dataRoot: string | undefined,
  cwd: string,
  ownWorkspacePath?: string | readonly string[],
  options?: HostStateGuardOptions,
): boolean {
  if (!command.trim()) return false;
  if (HARD_PROTECTED_HOST_ASSET_RE.test(command)) return true;
  if (!dataRoot) return false;

  // Scrub exact authorized run-attachment file references (raw & realpath variants) so
  // inline scripts (`python3 -c "...Image.open('<attachment>')..."`, `ffmpeg -i <attachment>`)
  // are never falsely rejected by read-only consumer allowlists or `embedsDataRoot` checks,
  // while still blocking output redirections (`>` / `>>`) targeting an attachment file.
  let scrubbed = command;
  if (options?.allowedReadFiles?.length) {
    const attachmentVariants: string[] = [];
    for (const filePath of options.allowedReadFiles) {
      if (!filePath?.trim()) continue;
      attachmentVariants.push(filePath.trim());
      const resolved = resolveRealOrParent(filePath.trim());
      if (resolved !== filePath.trim()) attachmentVariants.push(resolved);
    }
    // Sort longest first to avoid partial prefix replacement.
    attachmentVariants.sort((a, b) => b.length - a.length);
    for (const variant of attachmentVariants) {
      const escaped = variant.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      // Block output redirections writing into an attachment file.
      if (new RegExp(`>\\s*['"]?${escaped}['"]?`, 'i').test(scrubbed)) {
        return true;
      }
      scrubbed = scrubbed.replace(new RegExp(escaped, 'gi'), '__TIDEHAND_AUTHORIZED_ATTACHMENT__');
    }
  }

  // For pre-migration legacy aliases that no longer exist on disk (`!existsSync`), allow
  // Owner interactive `trusted` non-mutating probes (including stale `.venv/bin/python` calls
  // remembered from pre-migration transcripts) to reach the OS and fail cleanly with ENOENT
  // rather than aborting ACP turns with `data_root_protected` — while still hard-blocking any
  // traversal (`..`), output redirection, creation/mutation command, or sibling/DB target.
  if (options?.migratedLegacyReadAliases?.length) {
    const aliasVariants: string[] = [];
    for (const aliasDir of options.migratedLegacyReadAliases) {
      const trimmed = aliasDir?.trim();
      if (!trimmed) continue;
      const resolved = resolveRealOrParent(trimmed);
      if (existsSync(trimmed) || existsSync(resolved)) continue;
      aliasVariants.push(trimmed.replace(/[\\/]+$/, ''));
      const cleanResolved = resolved.replace(/[\\/]+$/, '');
      if (cleanResolved !== trimmed.replace(/[\\/]+$/, '')) aliasVariants.push(cleanResolved);
    }
    if (aliasVariants.length > 0) {
      aliasVariants.sort((a, b) => b.length - a.length);
      const cmpVariants = aliasVariants.map((v) => normalizePathForCompare(v));
      const matchesAliasWord = (rawWord: string): { matched: boolean; hasTraversal: boolean } => {
        const cmp = normalizePathForCompare(rawWord);
        for (const variant of cmpVariants) {
          const idx = cmp.indexOf(variant);
          if (idx < 0) continue;
          const tail = cmp.slice(idx + variant.length);
          if (tail === '' || tail.startsWith('/') || tail.startsWith('\\')) {
            const hasTraversal = /(?:^|[\\/])\.\.(?:$|[\\/])/.test(tail);
            return { matched: true, hasTraversal };
          }
        }
        return { matched: false, hasTraversal: false };
      };

      const { tokens } = tokenizeShell(scrubbed);
      let segWords: string[] = [];
      let segOutRedirs: string[] = [];
      let pendingRedir: 'out' | 'in' | null = null;
      const checkLegacySegment = (): boolean => {
        if (segWords.length === 0 && segOutRedirs.length === 0) return false;
        for (const redir of segOutRedirs) {
          if (matchesAliasWord(redir).matched) return true;
        }
        let touchedAlias = false;
        for (const word of segWords) {
          const hit = matchesAliasWord(word);
          if (hit.matched) {
            if (hit.hasTraversal) return true;
            touchedAlias = true;
          }
        }
        if (touchedAlias) {
          const { bin, args } = unwrapCommand(segWords);
          if (LEGACY_ALIAS_MUTATE_BINS.has(bin)) return true;
          if (bin === 'find' && args.some((a) => FIND_MUTATING_OR_EXEC_FLAGS.has(a.toLowerCase()))) return true;
          if (bin === 'uv' && (args[0] === 'venv' || args[0] === 'init')) return true;
        }
        segWords = [];
        segOutRedirs = [];
        pendingRedir = null;
        return false;
      };
      for (const tok of tokens) {
        if (tok.kind === 'op') {
          if (isSegmentSeparator(tok.value)) {
            if (checkLegacySegment()) return true;
          } else if (isOutputRedirOp(tok.value)) {
            pendingRedir = 'out';
          } else if (isInputRedirOp(tok.value)) {
            pendingRedir = 'in';
          } else {
            pendingRedir = null;
          }
          continue;
        }
        if (pendingRedir === 'out') {
          segOutRedirs.push(tok.value);
          pendingRedir = null;
        } else if (pendingRedir === 'in') {
          pendingRedir = null;
        } else {
          segWords.push(tok.value);
        }
      }
      if (checkLegacySegment()) return true;

      for (const variant of aliasVariants) {
        const escaped = variant.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        scrubbed = scrubbed.replace(new RegExp(`${escaped}(?:[\\\\/][^\\s'"\`;|&()<>\\n\\r]*)*`, 'gi'), (fullMatch) => {
          const tail = fullMatch.slice(variant.length);
          if (/(?:^|[\\/])\.\.(?:$|[\\/])/.test(tail)) return fullMatch;
          return '__TIDEHAND_MIGRATED_LEGACY_ALIAS__';
        });
      }
    }
  }

  return shellReferencesHostStateDir(scrubbed, dataRoot, cwd, ownWorkspacePath, {
    ...(options?.allowedReadFiles?.length ? { allowedReadFiles: options.allowedReadFiles } : {}),
    ...(options?.allowedReadDirs?.length ? { allowedReadDirs: options.allowedReadDirs } : {}),
    ...(options?.allowedWritableDirs?.length ? { allowedWritableDirs: options.allowedWritableDirs } : {}),
  });
}

/**
 * Checks whether a shell command references a specific target directory (by cwd,
 * `cd` chain, variable expansion, path token, or raw substring). Used for:
 * 1. Targeted Seatbelt write unlocking after Owner interactive approval (`ask` / `workspace_auto`).
 * 2. Read-only managed skill protection on unattended / Plan Mode / read-only Flow runs.
 */
export function shellTargetsDirectory(command: string, cwd: string, targetDir: string, depth = 0): boolean {
  if (!command.trim() || !targetDir.trim()) return false;
  const realTarget = resolveRealOrParent(targetDir);
  if (isWithinDir(cwd, realTarget)) return true;

  const compareTarget = normalizePathForCompare(targetDir);
  const compareRealTarget = normalizePathForCompare(realTarget);
  const compareCmd = normalizePathForCompare(command);
  if (compareCmd.includes(compareTarget) || compareCmd.includes(compareRealTarget)) {
    return true;
  }

  const home = homedir();
  const { tokens } = tokenizeShell(command);
  let trackedCwd = resolve(cwd);
  const shellVars = new Map<string, string>();
  let segmentWords: Array<{ value: string; hasSubstitution: boolean }> = [];

  const checkWord = (raw: string, baseDir: string): boolean => {
    if (!raw) return false;
    const expanded = expandHomeAndVars(raw, home, shellVars);
    const flagAssign = FLAG_VALUE_ASSIGN_RE.exec(expanded);
    if (flagAssign) return checkWord(flagAssign[2]!, baseDir);
    const varAssign = SHELL_VAR_ASSIGN_RE.exec(expanded);
    if (varAssign) return checkWord(varAssign[2]!, baseDir);
    if (!expanded.includes('/') && !expanded.includes('\\') && !expanded.startsWith('.') && !isAbsolute(expanded)) {
      return false;
    }
    const abs = isAbsolute(expanded) ? expanded : resolve(baseDir, expanded);
    if (isWithinDir(abs, realTarget)) return true;
    // Also check lexical parent so symlinks inside `targetDir` pointing outside (e.g. `.venv/bin/python`) still count as targeting `targetDir`.
    const parent = dirname(abs);
    return parent !== abs && isWithinDir(parent, realTarget);
  };

  const flush = (): boolean => {
    if (segmentWords.length === 0) return false;
    const baseDir = trackedCwd;
    const rawValues = segmentWords.map((w) => w.value);
    for (const tok of segmentWords) {
      if (tok.hasSubstitution && depth < MAX_GUARD_DEPTH) {
        const subs = extractEmbeddedSubstitutions(tok.value);
        for (const sub of subs.substitutions) {
          if (shellTargetsDirectory(sub, baseDir, targetDir, depth + 1)) return true;
        }
      }
      if (checkWord(tok.value, baseDir)) return true;
    }

    let assignEnd = 0;
    while (assignEnd < rawValues.length && SHELL_VAR_ASSIGN_RE.test(rawValues[assignEnd]!)) {
      const m = SHELL_VAR_ASSIGN_RE.exec(rawValues[assignEnd]!)!;
      shellVars.set(m[1]!, expandHomeAndVars(m[2]!, home, shellVars));
      assignEnd += 1;
    }
    const { bin, args } = unwrapCommand(rawValues);
    const expandedArgs = args.map((a) => expandHomeAndVars(a, home, shellVars));
    if (bin === 'cd') {
      const targetArg = expandedArgs.find((a) => !a.startsWith('-'));
      trackedCwd = !targetArg ? home : resolve(baseDir, targetArg);
      if (isWithinDir(trackedCwd, realTarget)) return true;
    }
    if (NESTED_SHELL_BINS.has(bin) && depth < MAX_GUARD_DEPTH) {
      const cIdx = expandedArgs.findIndex((a) => a === '-c' || /^-[a-zA-Z]*c$/.test(a));
      const inner = cIdx >= 0 ? expandedArgs[cIdx + 1] : undefined;
      if (inner && shellTargetsDirectory(inner, baseDir, targetDir, depth + 1)) return true;
    }
    segmentWords = [];
    return false;
  };

  for (const tok of tokens) {
    if (tok.kind === 'op') {
      if (isSegmentSeparator(tok.value) && flush()) return true;
      continue;
    }
    segmentWords.push({ value: tok.value, hasSubstitution: tok.hasSubstitution });
  }
  return flush();
}

/**
 * Guards host private state (`dataRoot`: SQLite DBs, backups, runtimes, tokens, attachments)
 * for non-`trusted`, unattended, non-owner, and group runs (and non-Seatbelt defense-in-depth).
 *
 * With physical storage layout separation, user-managed skills (`<userAssetsRoot>/skills`) and
 * default BOT workspaces (`<userAssetsRoot>/bots`) live outside `dataRoot` and never enter this
 * guard. For non-separated test/legacy layouts, benign symlinks inside an explicitly allowed
 * directory whose realpath resolves to a non-sensitive target outside `dataRoot` (such as
 * `.venv/bin/python -> /opt/homebrew/.../python3.12`) are permitted instead of being falsely
 * flagged as `forbidden`.
 */
export function shellReferencesHostStateDir(
  command: string,
  dataRoot: string | undefined,
  cwd: string,
  ownWorkspacePath?: string | readonly string[],
  options?: HostStateGuardOptions,
  depth = 0,
  inheritedVars?: ReadonlyMap<string, string>,
  inheritedAllowedReadOnlyVars?: ReadonlySet<string>,
): boolean {
  if (!command.trim()) return false;
  if (HARD_PROTECTED_HOST_ASSET_RE.test(command)) return true;
  if (!dataRoot) return false;

  const isolatedContainers = listIsolatedHostContainerRoots(dataRoot).map((dir) => ({
    raw: dir,
    real: resolveRealOrParent(dir),
  }));
  const isInsideAnyIsolatedContainer = (resolved: string): boolean =>
    isolatedContainers.some((c) => isWithinDir(resolved, c.real));
  const encompassesAnyIsolatedContainer = (dir: string): boolean =>
    isolatedContainers.some((c) => isWithinDir(c.real, dir));

  const rawOwnWorkspaces = Array.isArray(ownWorkspacePath)
    ? ownWorkspacePath
    : ownWorkspacePath
      ? [ownWorkspacePath]
      : [];
  const allowedWritableDirs = [...rawOwnWorkspaces, ...(options?.allowedWritableDirs ?? [])]
    .filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
    .map((entry) => resolveRealOrParent(entry))
    .filter((entry) => !encompassesAnyIsolatedContainer(entry));
  const realAllowedFiles = options?.allowedReadFiles?.length
    ? new Set(
        options.allowedReadFiles
          .filter(Boolean)
          .map((filePath) => normalizePathForCompare(resolveRealOrParent(filePath))),
      )
    : undefined;
  const realAllowedReadDirs = options?.allowedReadDirs?.length
    ? options.allowedReadDirs
        .filter(Boolean)
        .map((dirPath) => resolveRealOrParent(dirPath))
        .filter((entry) => !encompassesAnyIsolatedContainer(entry))
    : undefined;
  const home = homedir();

  const isAlwaysBlockedPath = (resolved: string): boolean => {
    if (HARD_PROTECTED_HOST_ASSET_RE.test(resolved)) return true;
    if (isSensitiveCredentialPath(resolved)) return true;
    if (basename(resolved).toLowerCase() === 'auth.json') return true;
    return false;
  };

  const isAllowedReadOnlyPath = (resolved: string): boolean => {
    if (isAlwaysBlockedPath(resolved)) return false;
    if (realAllowedFiles?.has(normalizePathForCompare(resolved))) return true;
    if (realAllowedReadDirs?.some((dir) => isWithinDir(resolved, dir))) return true;
    return false;
  };

  const isLexicalParentAllowed = (absCandidate: string): boolean => {
    const parent = dirname(absCandidate);
    if (parent === absCandidate) return false;
    const realParent = resolveRealOrParent(parent);
    return (
      allowedWritableDirs.some((dir) => isWithinDir(realParent, dir)) ||
      Boolean(realAllowedReadDirs?.some((dir) => isWithinDir(realParent, dir)))
    );
  };

  const classifyPath = (candidate: string, baseDir: string): HostStatePathClass => {
    const absCandidate = isAbsolute(candidate) ? candidate : resolve(baseDir, candidate);
    const resolved = resolveRealOrParent(absCandidate);
    if (HARD_PROTECTED_HOST_ASSET_RE.test(resolved)) return 'forbidden';
    if (!isInsideAnyIsolatedContainer(resolved)) return 'outside';
    if (allowedWritableDirs.some((dir) => isWithinDir(resolved, dir)) && !isAlwaysBlockedPath(resolved)) {
      return 'own_workspace';
    }
    if (isAllowedReadOnlyPath(resolved)) return 'allowed_readonly';
    return 'forbidden';
  };

  const containerNeedles = [
    ...new Set(
      isolatedContainers
        .flatMap((c) => [normalizePathForCompare(c.raw), normalizePathForCompare(c.real)])
        .filter(Boolean),
    ),
  ];

  const classifyWordAsPath = (expanded: string, baseDir: string): HostStatePathClass => {
    if (!expanded) return 'outside';
    if (HARD_PROTECTED_HOST_ASSET_RE.test(expanded)) return 'forbidden';

    const flagAssign = FLAG_VALUE_ASSIGN_RE.exec(expanded);
    if (flagAssign) return classifyWordAsPath(flagAssign[2]!, baseDir);
    const varAssign = SHELL_VAR_ASSIGN_RE.exec(expanded);
    if (varAssign) return classifyWordAsPath(varAssign[2]!, baseDir);

    const compareExpanded = normalizePathForCompare(expanded);
    const matchedNeedle = containerNeedles.find((needle) => compareExpanded.includes(needle));
    if (matchedNeedle) {
      if (!isAbsolute(expanded) || /['"`\n\r;()]/.test(expanded) || expanded.includes('$(')) {
        return 'forbidden';
      }
      const firstIdx = compareExpanded.indexOf(matchedNeedle);
      if (firstIdx >= 0 && compareExpanded.indexOf(matchedNeedle, firstIdx + matchedNeedle.length) >= 0) {
        return 'forbidden';
      }
      const cls = classifyPath(expanded, baseDir);
      if (cls === 'outside') {
        const resolved = resolveRealOrParent(expanded);
        return isLexicalParentAllowed(expanded) && !isAlwaysBlockedPath(resolved) ? 'outside' : 'forbidden';
      }
      return cls;
    }

    const looksLikePath =
      expanded.includes('/') || expanded.includes('\\') || expanded.startsWith('.') || isAbsolute(expanded);
    if (!looksLikePath) return 'outside';
    return classifyPath(expanded, baseDir);
  };

  const topSubs = extractEmbeddedSubstitutions(command);
  if (topSubs.unclosed) return true;

  const { tokens } = tokenizeShell(command);
  let trackedCwd = resolve(cwd);
  const shellVars = new Map<string, string>(inheritedVars);
  const allowedReadOnlyVars = new Set<string>(inheritedAllowedReadOnlyVars);
  let segmentWords: Array<{ value: string; hasSubstitution: boolean }> = [];
  let segmentOutputRedirs: Array<{ value: string; hasSubstitution: boolean }> = [];
  let segmentInputRedirs: Array<{ value: string; hasSubstitution: boolean }> = [];
  let pendingRedir: 'out' | 'in' | null = null;
  let anySegmentTouchedAllowedReadOnly = false;
  let anySegmentHasPipelineExec = false;

  const inspectWordSubstitutions = (rawWord: string, baseDir: string): boolean => {
    const subs = extractEmbeddedSubstitutions(rawWord);
    if (subs.unclosed) return true;
    for (const sub of subs.substitutions) {
      if (depth >= MAX_GUARD_DEPTH) return true;
      if (
        shellReferencesHostStateDir(
          sub,
          dataRoot,
          baseDir,
          ownWorkspacePath,
          options,
          depth + 1,
          shellVars,
          allowedReadOnlyVars,
        )
      ) {
        return true;
      }
    }
    return false;
  };

  const isReadOnlyOrForbiddenDest = (cls: HostStatePathClass): boolean =>
    cls === 'allowed_readonly' || cls === 'forbidden';

  const isSafeConsumerForAllowedReadOnly = (bin: string, expandedArgs: string[], baseDir: string): boolean => {
    if (!bin) return false;
    if (isSafeReadonlyBinWithArgs(bin, expandedArgs)) return true;
    if (bin === 'find') {
      return !expandedArgs.some((arg) => FIND_MUTATING_OR_EXEC_FLAGS.has(arg.toLowerCase()));
    }
    if (COPY_STYLE_BINS.has(bin)) {
      if (bin === 'rsync' && expandedArgs.some((a) => a === '--remove-source-files')) return false;
      let hasTargetDirFlag = false;
      const positionals: string[] = [];
      let afterDoubleDash = false;
      for (let i = 0; i < expandedArgs.length; i += 1) {
        const arg = expandedArgs[i]!;
        if (!afterDoubleDash && arg === '--') {
          afterDoubleDash = true;
          continue;
        }
        if (!afterDoubleDash && arg.startsWith('-') && arg.length > 1) {
          if (arg === '--target-directory') {
            hasTargetDirFlag = true;
            const targetVal = expandedArgs[i + 1];
            if (targetVal === undefined || isReadOnlyOrForbiddenDest(classifyWordAsPath(targetVal, baseDir))) {
              return false;
            }
            i += 1;
            continue;
          }
          if (arg.startsWith('--target-directory=')) {
            hasTargetDirFlag = true;
            if (isReadOnlyOrForbiddenDest(classifyWordAsPath(arg.slice('--target-directory='.length), baseDir))) {
              return false;
            }
            continue;
          }
          if (arg.startsWith('--')) {
            if (COPY_VALUE_FLAGS.has(arg) && i + 1 < expandedArgs.length) i += 1;
            continue;
          }
          const flags = arg.slice(1);
          for (let f = 0; f < flags.length; f += 1) {
            const ch = flags[f]!;
            if ((bin === 'cp' || bin === 'install') && ch === 't') {
              hasTargetDirFlag = true;
              const inlineVal = flags.slice(f + 1);
              const targetVal = inlineVal.length > 0 ? inlineVal : expandedArgs[i + 1];
              if (targetVal === undefined || isReadOnlyOrForbiddenDest(classifyWordAsPath(targetVal, baseDir))) {
                return false;
              }
              if (inlineVal.length === 0) i += 1;
              break;
            }
            if (
              (bin === 'install' && (ch === 'm' || ch === 'o' || ch === 'g' || ch === 'S')) ||
              (bin === 'cp' && ch === 'S')
            ) {
              if (f + 1 === flags.length && i + 1 < expandedArgs.length) i += 1;
              break;
            }
          }
          continue;
        }
        positionals.push(arg);
      }
      if (!hasTargetDirFlag) {
        if (positionals.length < 2) return false;
        if (isReadOnlyOrForbiddenDest(classifyWordAsPath(positionals[positionals.length - 1]!, baseDir))) return false;
      }
      return true;
    }
    if (bin === 'dd') {
      for (const arg of expandedArgs) {
        const ofMatch = DD_OF_RE.exec(arg);
        if (ofMatch) {
          if (isReadOnlyOrForbiddenDest(classifyWordAsPath(ofMatch[1]!, baseDir))) return false;
          continue;
        }
        if (DD_IF_RE.test(arg)) continue;
        if (classifyWordAsPath(arg, baseDir) === 'allowed_readonly') return false;
      }
      return true;
    }
    if (bin === 'unzip') {
      for (let i = 0; i < expandedArgs.length; i += 1) {
        const arg = expandedArgs[i]!;
        if (arg === '-d') {
          const dirVal = expandedArgs[i + 1];
          if (dirVal === undefined || isReadOnlyOrForbiddenDest(classifyWordAsPath(dirVal, baseDir))) return false;
          i += 1;
        } else if (arg.startsWith('-d') && arg.length > 2) {
          if (isReadOnlyOrForbiddenDest(classifyWordAsPath(arg.slice(2), baseDir))) return false;
        }
      }
      return true;
    }
    if (bin === 'tar') {
      let sawRead = false;
      let sawMutate = false;
      for (let i = 0; i < expandedArgs.length; i += 1) {
        const arg = expandedArgs[i]!;
        if (arg === '--') break;
        if (arg === '--extract' || arg === '--get' || arg === '--list') {
          sawRead = true;
        } else if (arg === '--create' || arg === '--append' || arg === '--update' || arg === '--delete') {
          sawMutate = true;
        } else if (arg === '--directory') {
          const dirVal = expandedArgs[i + 1];
          if (dirVal === undefined || isReadOnlyOrForbiddenDest(classifyWordAsPath(dirVal, baseDir))) return false;
          i += 1;
        } else if (arg.startsWith('--directory=')) {
          if (isReadOnlyOrForbiddenDest(classifyWordAsPath(arg.slice('--directory='.length), baseDir))) return false;
        } else if (arg.startsWith('-') && !arg.startsWith('--') && arg.length > 1) {
          const flags = arg.slice(1);
          for (let f = 0; f < flags.length; f += 1) {
            const ch = flags[f]!;
            if (ch === 'x' || ch === 't') sawRead = true;
            if (ch === 'c' || ch === 'r' || ch === 'u') sawMutate = true;
            if (ch === 'C') {
              const inlineVal = flags.slice(f + 1);
              const dirVal = inlineVal.length > 0 ? inlineVal : expandedArgs[i + 1];
              if (dirVal === undefined || isReadOnlyOrForbiddenDest(classifyWordAsPath(dirVal, baseDir))) return false;
              if (inlineVal.length === 0) i += 1;
              break;
            }
            if (ch === 'f') {
              if (f + 1 === flags.length) i += 1;
              break;
            }
          }
        }
      }
      return sawRead && !sawMutate;
    }
    return false;
  };

  const flushSegment = (): boolean => {
    if (segmentWords.length === 0 && segmentOutputRedirs.length === 0 && segmentInputRedirs.length === 0) {
      pendingRedir = null;
      return false;
    }
    const baseDir = trackedCwd;
    const rawValues = segmentWords.map((w) => w.value);

    for (const tok of [...segmentWords, ...segmentOutputRedirs, ...segmentInputRedirs]) {
      if (hasComplexParamExpansionOnVars(tok.value, allowedReadOnlyVars)) return true;
      if (tok.hasSubstitution && inspectWordSubstitutions(tok.value, baseDir)) return true;
    }
    for (const redir of segmentOutputRedirs) {
      const cls = classifyPath(expandHomeAndVars(redir.value, home, shellVars), baseDir);
      if (cls === 'forbidden' || cls === 'allowed_readonly') return true;
    }
    for (const redir of segmentInputRedirs) {
      const cls = classifyWordAsPath(expandHomeAndVars(redir.value, home, shellVars), baseDir);
      if (cls === 'forbidden') return true;
      if (cls === 'allowed_readonly') anySegmentTouchedAllowedReadOnly = true;
    }

    const recordAssignment = (word: string, persist: boolean): boolean => {
      const m = SHELL_VAR_ASSIGN_RE.exec(word);
      if (!m) return false;
      const expandedVal = expandHomeAndVars(m[2]!, home, shellVars);
      const cls = classifyWordAsPath(expandedVal, baseDir);
      if (cls === 'forbidden') return true;
      if (persist) {
        shellVars.set(m[1]!, expandedVal);
        if (cls === 'allowed_readonly') {
          allowedReadOnlyVars.add(m[1]!);
          anySegmentTouchedAllowedReadOnly = true;
        } else {
          allowedReadOnlyVars.delete(m[1]!);
        }
      }
      return false;
    };

    let assignEnd = 0;
    while (assignEnd < rawValues.length && SHELL_VAR_ASSIGN_RE.test(rawValues[assignEnd]!)) assignEnd += 1;
    if (assignEnd > 0) {
      const isPureAssignment = assignEnd === rawValues.length;
      for (let i = 0; i < assignEnd; i += 1) {
        if (recordAssignment(rawValues[i]!, isPureAssignment)) return true;
      }
      if (isPureAssignment) {
        segmentWords = [];
        segmentOutputRedirs = [];
        segmentInputRedirs = [];
        pendingRedir = null;
        return false;
      }
    }

    const { bin, args } = unwrapCommand(rawValues);
    const expandedArgs = args.map((arg) => expandHomeAndVars(arg, home, shellVars));
    if (VAR_DECL_BINS.has(bin)) {
      for (const rawArg of args) {
        if (!rawArg.startsWith('-') && SHELL_VAR_ASSIGN_RE.test(rawArg) && recordAssignment(rawArg, true)) return true;
      }
      segmentWords = [];
      segmentOutputRedirs = [];
      segmentInputRedirs = [];
      pendingRedir = null;
      return false;
    }

    if (PIPELINE_EXEC_BINS.has(bin)) anySegmentHasPipelineExec = true;
    if (bin === 'cd') {
      const targetArg = expandedArgs.find((arg) => !arg.startsWith('-'));
      trackedCwd = !targetArg ? home : resolve(baseDir, targetArg);
      const cls = classifyPath(trackedCwd, baseDir);
      if (cls === 'forbidden' || cls === 'allowed_readonly') return true;
    }

    let verifiedNestedScriptWord: string | undefined;
    if (NESTED_SHELL_BINS.has(bin)) {
      const cIdx = expandedArgs.findIndex((arg) => arg === '-c' || /^-[a-zA-Z]*c$/.test(arg));
      const inner = cIdx >= 0 ? expandedArgs[cIdx + 1] : undefined;
      const hasTrailingPositionals = cIdx >= 0 && cIdx + 2 < expandedArgs.length;
      const touchesDataOrVars =
        depth > 0 ||
        isolatedContainers.some((c) => command.includes(c.raw) || command.includes(c.real)) ||
        rawValues.some((w) => isolatedContainers.some((c) => w.includes(c.raw) || w.includes(c.real))) ||
        expandedArgs.some((a) => isolatedContainers.some((c) => a.includes(c.raw) || a.includes(c.real))) ||
        allowedReadOnlyVars.size > 0;
      if (inner !== undefined && !hasTrailingPositionals) {
        if (depth >= MAX_GUARD_DEPTH) {
          if (touchesDataOrVars) return true;
        } else {
          if (
            shellReferencesHostStateDir(
              inner,
              dataRoot,
              baseDir,
              ownWorkspacePath,
              options,
              depth + 1,
              shellVars,
              allowedReadOnlyVars,
            )
          ) {
            return true;
          }
          verifiedNestedScriptWord = args[cIdx + 1];
        }
      } else if (touchesDataOrVars) {
        return true;
      }
    }

    const baseDirClass = classifyPath(baseDir, baseDir);
    let touchedAllowedReadOnly = baseDirClass === 'allowed_readonly';
    let touchedOwnWorkspaceInDataRoot = baseDirClass === 'own_workspace';
    let skippedVerifiedScript = false;
    for (const tok of segmentWords) {
      const rawWord = tok.value;
      if (!rawWord) continue;
      if (!skippedVerifiedScript && verifiedNestedScriptWord !== undefined && rawWord === verifiedNestedScriptWord) {
        skippedVerifiedScript = true;
        continue;
      }
      if (HARD_PROTECTED_HOST_ASSET_RE.test(rawWord)) return true;
      if (tok.hasSubstitution) continue;
      const cls = classifyWordAsPath(expandHomeAndVars(rawWord, home, shellVars), baseDir);
      if (cls === 'forbidden') return true;
      if (cls === 'own_workspace') touchedOwnWorkspaceInDataRoot = true;
      if (cls === 'allowed_readonly') {
        touchedAllowedReadOnly = true;
        anySegmentTouchedAllowedReadOnly = true;
      }
    }

    if (
      bin === 'ln' &&
      (touchedOwnWorkspaceInDataRoot ||
        touchedAllowedReadOnly ||
        isInsideAnyIsolatedContainer(resolveRealOrParent(baseDir)))
    ) {
      return true;
    }
    if (touchedAllowedReadOnly && !isSafeConsumerForAllowedReadOnly(bin, expandedArgs, baseDir)) {
      return true;
    }

    segmentWords = [];
    segmentOutputRedirs = [];
    segmentInputRedirs = [];
    pendingRedir = null;
    return false;
  };

  for (const tok of tokens) {
    if (tok.kind === 'op') {
      if (isSegmentSeparator(tok.value)) {
        if (flushSegment()) return true;
      } else if (isOutputRedirOp(tok.value)) {
        pendingRedir = 'out';
      } else if (isInputRedirOp(tok.value)) {
        pendingRedir = 'in';
      } else {
        pendingRedir = null;
      }
      continue;
    }
    const wordEntry = { value: tok.value, hasSubstitution: tok.hasSubstitution };
    if (pendingRedir === 'out') {
      segmentOutputRedirs.push(wordEntry);
      pendingRedir = null;
    } else if (pendingRedir === 'in') {
      segmentInputRedirs.push(wordEntry);
      pendingRedir = null;
    } else {
      segmentWords.push(wordEntry);
    }
  }
  if (flushSegment()) return true;
  if (anySegmentTouchedAllowedReadOnly && anySegmentHasPipelineExec) return true;

  // Raw substring fallback: every occurrence of `dataRoot` / `realDataRoot` must resolve
  // to an allowed directory/file (or a benign non-sensitive external symlink inside one).
  const compareCommand = normalizePathForCompare(command);
  const allRawOccurrencesVerified = (rootNeedle: string): boolean => {
    if (!rootNeedle) return true;
    const compareNeedle = normalizePathForCompare(rootNeedle);
    let searchFrom = 0;
    while (searchFrom < compareCommand.length) {
      const idx = compareCommand.indexOf(compareNeedle, searchFrom);
      if (idx < 0) break;
      const candidate = extractRawPathCandidate(command, idx, rootNeedle.length);
      const cls = classifyPath(candidate, cwd);
      if (cls === 'outside') {
        const absCandidate = isAbsolute(candidate) ? candidate : resolve(cwd, candidate);
        const resolved = resolveRealOrParent(absCandidate);
        if (!isLexicalParentAllowed(absCandidate) || isAlwaysBlockedPath(resolved)) return false;
      } else if (cls !== 'own_workspace' && cls !== 'allowed_readonly') {
        return false;
      }
      searchFrom = idx + rootNeedle.length;
    }
    return true;
  };

  for (const container of isolatedContainers) {
    if (
      !allRawOccurrencesVerified(container.raw) ||
      (container.real !== container.raw && !allRawOccurrencesVerified(container.real))
    ) {
      return true;
    }
  }

  return false;
}
