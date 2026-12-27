import { execFile } from 'node:child_process';
import type { Dirent, Stats } from 'node:fs';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { HostError, type Data, type Execution, type Store } from '../../../shared/host';
import { isPathInExcludedSubdir } from '../../policy/project-scope';
import { redactInlineSecrets } from '../../policy/redact';
import type { PrincipalAclPolicy } from '../../remote/acl';
import {
  DEFAULT_FS_READ_TIMEOUT_MS,
  DEFAULT_FS_SCAN_TIMEOUT_MS,
  detectMacosTccRoot,
  isTccRootBlocked,
  withFsTimeout,
  yieldEventLoop,
} from '../fs-async-guard';
import { within } from '../skills';
import { parseToolArguments } from '../tool-registry';
import { isSensitiveWorkspacePath } from '../turn-changes';
import {
  getRunReadFilePaths,
  getTrustedDefaultDirectoryPaths,
  isProtectedExternalPath,
  pathExists,
  resolveAuthorizedReadRoots,
  resolveExecutorWorkspace,
  resolveScopedTarget,
  resolveTrustedExternalReadTarget,
  type ReadGrantRow,
} from './path-policy';
import {
  isExternalGroupChannel,
  isInteractiveTrustedOwnerRun,
  isNonOwnerRun,
  resolveTrustedOwnerBypass,
} from '../trusted-policy';
import {
  formatPreApprovalReadTarget,
  isAbsolutePathOutsideRoots,
  throwExternalReadPermissionRequired,
  type WorkspaceReadOpsOptions,
} from './read-ops';
import {
  IGNORED_DIRS,
  LIST_FILES_SPEC,
  listFilesSchema,
  MAX_LIST_RESPONSE_BYTES,
  MAX_LIST_SCANNED,
  MAX_SEARCH_FILE_BYTES,
  MAX_SEARCH_RESPONSE_BYTES,
  MAX_SEARCH_SCANNED_FILES,
  SEARCH_FILES_SPEC,
  searchFilesSchema,
} from './specs';

const execFileAsync = promisify(execFile);

function redactLine(line: string): string {
  return redactInlineSecrets(line, '[REDACTED]');
}

export async function executeListFiles(
  store: Store,
  execution: Execution,
  activeGrants: readonly ReadGrantRow[],
  rawInput: Data,
  principalPolicy?: PrincipalAclPolicy,
  dataRoot?: string,
  options?: WorkspaceReadOpsOptions,
): Promise<Data> {
  const input = parseToolArguments(LIST_FILES_SPEC.name, listFilesSchema, rawInput, LIST_FILES_SPEC.inputSchema);
  const runOutputDir =
    typeof execution.prepared.metadata?.runOutputDir === 'string'
      ? execution.prepared.metadata.runOutputDir
      : undefined;
  const ws = resolveExecutorWorkspace(store, execution.run, principalPolicy, dataRoot, runOutputDir);
  const runDirs = Array.isArray(execution.prepared.metadata?.runDirectoryPaths)
    ? (execution.prepared.metadata.runDirectoryPaths as string[])
    : [];
  const nonOwner = isNonOwnerRun(execution.run, principalPolicy);
  const isGroupChannel = isExternalGroupChannel(execution.run);
  const trustedOwnerBypass = resolveTrustedOwnerBypass({
    store,
    run: execution.run,
    policy: ws.policy,
    principalPolicy,
  });
  const interactiveTrustedOwnerPassthrough = isInteractiveTrustedOwnerRun({
    store,
    run: execution.run,
    policy: ws.policy,
    principalPolicy,
    metadata: execution.prepared.metadata,
    planMode: execution.prepared.metadata?.planMode === true,
    allowWorkspaceWrite: ws.allowWorkspaceWrite,
  });
  const allRoots = await resolveAuthorizedReadRoots(execution.run, ws, activeGrants, runDirs, execution.signal, {
    dataRoot,
    nonOwner,
    trustedDefaultDirs: getTrustedDefaultDirectoryPaths(execution),
  });
  const runReadFilePaths = getRunReadFilePaths(execution);
  if (allRoots.length === 0 && !input.directory) {
    options?.onIntent?.();
    return { roots: [], entries: [], truncated: false };
  }

  if (isGroupChannel) {
    if (!options?.approveRead) {
      throw new HostError('TOOL_APPROVAL_REQUIRED', {
        toolName: LIST_FILES_SPEC.name,
        reason: 'EXTERNAL_GROUP_WORKSPACE_READ',
      });
    }
    const targetLabel = input.directory
      ? formatPreApprovalReadTarget(input.directory, ws.workspacePath)
      : allRoots.map((r) => r.label).join(', ') || 'workspace';
    await options.approveRead({
      toolName: LIST_FILES_SPEC.name,
      target: targetLabel,
      previewInput: {
        ...(input.directory ? { directory: targetLabel } : {}),
        ...(input.query ? { query: input.query } : {}),
        ...(input.maxDepth !== undefined ? { maxDepth: input.maxDepth } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
      },
    });
  }

  const exclusionRoot = ws.projectRootPath ?? ws.workspacePath;
  const isExcludedPath = (targetPath: string): boolean =>
    Boolean(
      exclusionRoot &&
        ws.excludedSubdirs &&
        ws.excludedSubdirs.length > 0 &&
        isPathInExcludedSubdir(exclusionRoot, targetPath, ws.excludedSubdirs),
    );

  const primaryScanRoots = allRoots.filter((r) => !r.secondary);
  let scanRoots: Array<{ root: string; label: string }> = primaryScanRoots.length > 0 ? primaryScanRoots : allRoots;
  if (input.directory) {
    let resolvedDir: { realPath: string; matchedRoot: { root: string; label: string } };
    try {
      resolvedDir = await resolveScopedTarget(input.directory, ws, allRoots, execution.signal);
    } catch (error) {
      if (error instanceof HostError && error.code === 'TOOL_PERMISSION_REQUIRED') {
        const trustedTarget = await resolveTrustedExternalReadTarget(
          input.directory,
          ws,
          execution.run,
          principalPolicy,
          dataRoot,
          runReadFilePaths,
          execution.signal,
          { store, interactiveTrustedOwnerPassthrough },
        );
        if (!trustedTarget) throw error;
        resolvedDir = trustedTarget;
      } else if (
        error instanceof HostError &&
        error.code === 'RESOURCE_UNREADABLE' &&
        isAbsolute(input.directory) &&
        !trustedOwnerBypass
      ) {
        if (await isAbsolutePathOutsideRoots(input.directory, allRoots, execution.signal)) {
          throwExternalReadPermissionRequired();
        }
        throw error;
      } else {
        throw error;
      }
    }
    const { realPath, matchedRoot } = resolvedDir;
    if (isExcludedPath(realPath)) {
      throw new HostError('FILE_NOT_FOUND', { path: input.directory });
    }
    const dirInfo = await withFsTimeout(() => stat(realPath), {
      targetPath: realPath,
      timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
      signal: execution.signal,
    });
    if (!dirInfo.isDirectory()) {
      throw new HostError('INVALID_DIRECTORY', { field: 'directory' });
    }
    scanRoots = [{ root: realPath, label: matchedRoot.label }];
  }
  options?.onIntent?.();

  const maxDepth = input.maxDepth ?? 3;
  const limit = input.limit ?? 50;
  const needle = input.query?.toLowerCase();
  const entries: Array<{ path: string; kind: 'file' | 'directory'; size?: number }> = [];
  let scanned = 0;
  let truncated = false;
  const deadline = Date.now() + DEFAULT_FS_SCAN_TIMEOUT_MS;

  const remainingMs = () => Math.max(1, deadline - Date.now());

  const walk = async (root: string, rootLabel: string, currentDir: string, depth: number): Promise<void> => {
    if (execution.signal.aborted) throw new HostError('EXECUTION_CANCELLED');
    if (Date.now() >= deadline) {
      truncated = true;
      return;
    }
    if (depth > maxDepth || scanned >= MAX_LIST_SCANNED) {
      truncated = true;
      return;
    }
    let dirEntries: Dirent[];
    try {
      dirEntries = await withFsTimeout(() => readdir(currentDir, { withFileTypes: true }), {
        targetPath: currentDir,
        timeoutMs: remainingMs(),
        signal: execution.signal,
      });
    } catch (err) {
      if (err instanceof HostError && (err.code === 'FS_PERMISSION_TIMEOUT' || err.code === 'EXECUTION_CANCELLED')) {
        throw err;
      }
      return;
    }
    dirEntries.sort((a, b) => a.name.localeCompare(b.name));
    for (const dirent of dirEntries) {
      if (execution.signal.aborted) throw new HostError('EXECUTION_CANCELLED');
      if (Date.now() >= deadline || scanned >= MAX_LIST_SCANNED) {
        truncated = true;
        break;
      }
      if (IGNORED_DIRS.has(dirent.name) || dirent.name.startsWith('.')) continue;
      const candidate = join(currentDir, dirent.name);
      if (isExcludedPath(candidate)) continue;
      let real: string;
      let info: Stats;
      try {
        real = await withFsTimeout(() => realpath(candidate), {
          targetPath: candidate,
          timeoutMs: remainingMs(),
          signal: execution.signal,
        });
        if (!within(root, real)) continue;
        if (isExcludedPath(real)) continue;
        info = await withFsTimeout(() => stat(real), {
          targetPath: real,
          timeoutMs: remainingMs(),
          signal: execution.signal,
        });
      } catch (err) {
        if (err instanceof HostError && (err.code === 'FS_PERMISSION_TIMEOUT' || err.code === 'EXECUTION_CANCELLED')) {
          throw err;
        }
        continue;
      }
      const rel = relative(root, real).replace(/\\/g, '/');
      if (
        !rel ||
        rel.startsWith('..') ||
        (!trustedOwnerBypass && isSensitiveWorkspacePath(rel)) ||
        (await isProtectedExternalPath(real, dataRoot, ws.workspacePath, runReadFilePaths, execution.signal, {
          trustedOwnerBypass,
          interactiveTrustedOwnerPassthrough,
          ...(ws.ownBotSandboxPath ? { allowedDataRootDirs: [ws.ownBotSandboxPath] } : {}),
        }))
      ) {
        continue;
      }
      scanned++;
      if (scanned % 25 === 0) await yieldEventLoop();
      const displayPath = scanRoots.length > 1 ? `${rootLabel}/${rel}` : rel;
      const matches =
        !needle || displayPath.toLowerCase().includes(needle) || dirent.name.toLowerCase().includes(needle);
      if (info.isDirectory()) {
        if (matches && entries.length < limit) {
          entries.push({ path: `${displayPath}/`, kind: 'directory' });
        }
        if (depth < maxDepth) await walk(root, rootLabel, real, depth + 1);
        continue;
      }
      if (!info.isFile()) continue;
      if (matches) {
        if (entries.length >= limit) {
          truncated = true;
          continue;
        }
        const nextEntry = { path: displayPath, kind: 'file' as const, size: info.size };
        if (Buffer.byteLength(JSON.stringify({ entries: [...entries, nextEntry] }), 'utf8') > MAX_LIST_RESPONSE_BYTES) {
          truncated = true;
          break;
        }
        entries.push(nextEntry);
      }
    }
  };

  for (const entry of scanRoots) {
    await walk(entry.root, entry.label, entry.root, 0);
  }

  return {
    roots: scanRoots.map((r) => r.label),
    entries,
    truncated,
  };
}

async function resolveRipgrepBinary(dataRoot?: string, signal?: AbortSignal): Promise<string | null> {
  if (process.env.TIDEHAND_DISABLE_RG === '1') return null;
  const override = process.env.TIDEHAND_RG_PATH?.trim();
  if (override && (await pathExists(override))) return override;

  // Prefer TideHand's managed Codex runtime ripgrep binary if installed.
  if (dataRoot) {
    const codexRoot = join(dataRoot, 'model-runtimes', 'codex');
    if (await pathExists(codexRoot)) {
      try {
        const versions = (await readdir(codexRoot, { withFileTypes: true }))
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name)
          .sort()
          .reverse();
        for (const ver of versions) {
          const candidate = join(codexRoot, ver, 'codex-path', process.platform === 'win32' ? 'rg.exe' : 'rg');
          if (await pathExists(candidate)) return candidate;
        }
      } catch {
        // Ignore unreadable runtime dir.
      }
    }
  }

  for (const candidate of ['/opt/homebrew/bin/rg', '/usr/local/bin/rg', '/usr/bin/rg']) {
    if (await pathExists(candidate)) return candidate;
  }
  try {
    const { stdout } = await execFileAsync(process.platform === 'win32' ? 'where' : 'which', ['rg'], {
      encoding: 'utf8',
      timeout: 2000,
      signal,
    });
    const found = stdout.trim().split(/\r?\n/)[0];
    if (found && (await pathExists(found))) return found;
  } catch {
    // rg not found on PATH
  }
  return null;
}

export function compileGitignoreMatcher(content: string): (relPath: string, isDir: boolean) => boolean {
  const rules: Array<{ negated: boolean; dirOnly: boolean; regex: RegExp; descendantRegex?: RegExp }> = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const negated = line.startsWith('!');
    let pattern = negated ? line.slice(1) : line;
    const dirOnly = pattern.endsWith('/');
    if (dirOnly) pattern = pattern.slice(0, -1);
    if (!pattern) continue;
    const anchored = pattern.startsWith('/');
    if (anchored) pattern = pattern.slice(1);
    const hasSlash = pattern.includes('/');
    const escaped = pattern
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*/g, '__GLOBSTAR__')
      .replace(/\*/g, '[^/]*')
      .replace(/\?/g, '[^/]')
      .replace(/__GLOBSTAR__/g, '.*');
    const prefix = anchored || hasSlash ? `^${escaped}` : `(?:^|/)${escaped}`;
    const expr = `${prefix}(?:/.*)?$`;
    try {
      rules.push({
        negated,
        dirOnly,
        regex: new RegExp(expr),
        ...(dirOnly ? { descendantRegex: new RegExp(`${prefix}/.+`) } : {}),
      });
    } catch {
      // Ignore malformed gitignore patterns.
    }
  }
  if (rules.length === 0) return () => false;
  return (relPath: string, isDir: boolean) => {
    const clean = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    let ignored = false;
    for (const rule of rules) {
      const matched = rule.dirOnly && !isDir ? Boolean(rule.descendantRegex?.test(clean)) : rule.regex.test(clean);
      if (matched) {
        ignored = !rule.negated;
      }
    }
    return ignored;
  };
}

async function loadGitignoreMatcher(
  root: string,
  signal?: AbortSignal,
): Promise<(relPath: string, isDir: boolean) => boolean> {
  const ignorePath = join(root, '.gitignore');
  if (!(await pathExists(ignorePath, signal))) return () => false;
  let content: string;
  try {
    content = await withFsTimeout(() => readFile(ignorePath, 'utf8'), {
      targetPath: ignorePath,
      timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
      signal,
    });
  } catch {
    return () => false;
  }
  return compileGitignoreMatcher(content);
}

export async function executeSearchFiles(
  store: Store,
  execution: Execution,
  activeGrants: readonly ReadGrantRow[],
  rawInput: Data,
  dataRoot?: string,
  principalPolicy?: PrincipalAclPolicy,
  options?: WorkspaceReadOpsOptions,
): Promise<Data> {
  const input = parseToolArguments(SEARCH_FILES_SPEC.name, searchFilesSchema, rawInput, SEARCH_FILES_SPEC.inputSchema);
  let matcher: (line: string) => boolean;
  if (input.regex === true) {
    let compiled: RegExp;
    try {
      compiled = new RegExp(input.query, 'iu');
    } catch {
      throw new HostError('INVALID_TOOL_ARGUMENTS', {
        toolName: SEARCH_FILES_SPEC.name,
        field: 'query',
        reason: 'Invalid regular expression pattern',
      });
    }
    matcher = (line) => compiled.test(line);
  } else {
    const lower = input.query.toLowerCase();
    matcher = (line) => line.toLowerCase().includes(lower);
  }

  const runOutputDir =
    typeof execution.prepared.metadata?.runOutputDir === 'string'
      ? execution.prepared.metadata.runOutputDir
      : undefined;
  const ws = resolveExecutorWorkspace(store, execution.run, principalPolicy, dataRoot, runOutputDir);
  const runDirs = Array.isArray(execution.prepared.metadata?.runDirectoryPaths)
    ? (execution.prepared.metadata.runDirectoryPaths as string[])
    : [];
  const nonOwner = isNonOwnerRun(execution.run, principalPolicy);
  const isGroupChannel = isExternalGroupChannel(execution.run);
  const trustedOwnerBypass = resolveTrustedOwnerBypass({
    store,
    run: execution.run,
    policy: ws.policy,
    principalPolicy,
  });
  const interactiveTrustedOwnerPassthrough = isInteractiveTrustedOwnerRun({
    store,
    run: execution.run,
    policy: ws.policy,
    principalPolicy,
    metadata: execution.prepared.metadata,
    planMode: execution.prepared.metadata?.planMode === true,
    allowWorkspaceWrite: ws.allowWorkspaceWrite,
  });
  const allRoots = await resolveAuthorizedReadRoots(execution.run, ws, activeGrants, runDirs, execution.signal, {
    dataRoot,
    nonOwner,
    trustedDefaultDirs: getTrustedDefaultDirectoryPaths(execution),
  });
  const runReadFilePaths = getRunReadFilePaths(execution);
  if (allRoots.length === 0 && !input.path) {
    options?.onIntent?.();
    return { matches: [], truncated: false, engine: 'node' };
  }

  if (isGroupChannel) {
    if (!options?.approveRead) {
      throw new HostError('TOOL_APPROVAL_REQUIRED', {
        toolName: SEARCH_FILES_SPEC.name,
        reason: 'EXTERNAL_GROUP_WORKSPACE_READ',
      });
    }
    const targetLabel = input.path
      ? formatPreApprovalReadTarget(input.path, ws.workspacePath)
      : allRoots.map((r) => r.label).join(', ') || 'workspace';
    await options.approveRead({
      toolName: SEARCH_FILES_SPEC.name,
      target: targetLabel,
      previewInput: {
        query: input.query,
        ...(input.path ? { path: targetLabel } : {}),
        ...(input.regex === true ? { regex: true } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
      },
    });
  }

  const exclusionRoot = ws.projectRootPath ?? ws.workspacePath;
  const isExcludedPath = (targetPath: string): boolean =>
    Boolean(
      exclusionRoot &&
        ws.excludedSubdirs &&
        ws.excludedSubdirs.length > 0 &&
        isPathInExcludedSubdir(exclusionRoot, targetPath, ws.excludedSubdirs),
    );

  const targets: Array<{ root: string; label: string; startPath: string }> = [];
  if (input.path) {
    let resolvedTarget: { realPath: string; matchedRoot: { root: string; label: string } };
    try {
      resolvedTarget = await resolveScopedTarget(input.path, ws, allRoots, execution.signal);
    } catch (error) {
      if (error instanceof HostError && error.code === 'TOOL_PERMISSION_REQUIRED') {
        const trustedTarget = await resolveTrustedExternalReadTarget(
          input.path,
          ws,
          execution.run,
          principalPolicy,
          dataRoot,
          runReadFilePaths,
          execution.signal,
          { store, interactiveTrustedOwnerPassthrough },
        );
        if (!trustedTarget) throw error;
        resolvedTarget = trustedTarget;
      } else if (
        error instanceof HostError &&
        error.code === 'RESOURCE_UNREADABLE' &&
        isAbsolute(input.path) &&
        !trustedOwnerBypass
      ) {
        if (await isAbsolutePathOutsideRoots(input.path, allRoots, execution.signal)) {
          throwExternalReadPermissionRequired();
        }
        throw error;
      } else {
        throw error;
      }
    }
    const { realPath, matchedRoot } = resolvedTarget;
    if (isExcludedPath(realPath)) {
      throw new HostError('FILE_NOT_FOUND', { path: input.path });
    }
    targets.push({ root: matchedRoot.root, label: matchedRoot.label, startPath: realPath });
  } else {
    const primarySearchRoots = allRoots.filter((r) => !r.secondary);
    const defaultRoots = primarySearchRoots.length > 0 ? primarySearchRoots : allRoots;
    for (const root of defaultRoots) {
      targets.push({ root: root.root, label: root.label, startPath: root.root });
    }
  }
  options?.onIntent?.();

  const limit = input.limit ?? 20;
  const matches: Array<{ path: string; line: number; text: string }> = [];
  let truncated = false;

  const rgBinary = await resolveRipgrepBinary(dataRoot, execution.signal);
  if (rgBinary) {
    let rgSucceeded = true;
    for (const target of targets) {
      if (execution.signal.aborted) throw new HostError('EXECUTION_CANCELLED');
      const targetTccRoot = detectMacosTccRoot(target.startPath);
      if (targetTccRoot && isTccRootBlocked(targetTccRoot)) {
        throw new HostError('FS_PERMISSION_TIMEOUT', {
          reason: `macOS folder permission for ${targetTccRoot} is still pending or blocked`,
          hint: 'Do not retry probing this macOS protected folder. Work inside the bound workspace or ask the user to grant access or provide the file.',
        });
      }
      if (matches.length >= limit) {
        truncated = true;
        break;
      }
      const excludedGlobFlag = process.platform === 'darwin' || process.platform === 'win32' ? '--iglob' : '--glob';
      const excludedRgArgs: string[] = [];
      for (const excluded of ws.excludedSubdirs ?? []) {
        excludedRgArgs.push(excludedGlobFlag, `!${excluded}`, excludedGlobFlag, `!${excluded}/**`);
      }
      const rgArgs = [
        '--json',
        '--no-heading',
        '--max-filesize',
        '1M',
        '--ignore-case',
        ...(trustedOwnerBypass
          ? []
          : ['--glob', '!.ssh/**', '--glob', '!.aws/**', '--glob', '!.gnupg/**', '--glob', '!.kube/**']),
        ...excludedRgArgs,
        '--max-count',
        String(Math.min(limit + 5, 60)),
        ...(input.regex === true ? [] : ['--fixed-strings']),
        '--',
        input.query,
        target.startPath,
      ];
      let output = '';
      try {
        const res = await execFileAsync(rgBinary, rgArgs, {
          cwd: target.root,
          encoding: 'utf8',
          maxBuffer: 2 * 1024 * 1024,
          timeout: 10_000,
          signal: execution.signal,
        });
        output = res.stdout;
      } catch (err) {
        if (execution.signal.aborted) throw new HostError('EXECUTION_CANCELLED');
        const execErr = err as { code?: number | string; status?: number; stdout?: string; killed?: boolean };
        const exitCode = typeof execErr?.code === 'number' ? execErr.code : execErr?.status;
        if (exitCode === 1) {
          // ripgrep exits with 1 when zero matches are found.
          output = '';
        } else if (typeof execErr?.stdout === 'string' && exitCode === 2) {
          // Partial permission errors: consume available stdout if valid.
          output = execErr.stdout;
        } else if (execErr?.killed === true && targetTccRoot) {
          // Do not fall back to an in-process Node walk when ripgrep timed out on a macOS TCC root.
          throw new HostError('FS_PERMISSION_TIMEOUT', {
            reason: `Search timed out waiting for macOS folder access (${targetTccRoot})`,
            hint: 'macOS may be waiting for a Files & Folders permission prompt. Do not retry probing this folder; work inside the workspace or ask the user.',
          });
        } else {
          rgSucceeded = false;
          break;
        }
      }
      for (const rawLine of output.split(/\r?\n/)) {
        if (!rawLine) continue;
        let parsedEvent: {
          type?: string;
          data?: { path?: { text?: string }; line_number?: number; lines?: { text?: string } };
        };
        try {
          parsedEvent = JSON.parse(rawLine) as typeof parsedEvent;
        } catch {
          continue;
        }
        if (parsedEvent.type !== 'match') continue;
        const hitPath = parsedEvent.data?.path?.text;
        const lineNum = parsedEvent.data?.line_number;
        const lineText = parsedEvent.data?.lines?.text ?? '';
        if (!hitPath || typeof lineNum !== 'number') continue;
        const absHit = isAbsolute(hitPath) ? hitPath : resolve(target.root, hitPath);
        let realHit: string;
        try {
          realHit = await withFsTimeout(() => realpath(absHit), {
            targetPath: absHit,
            timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
            signal: execution.signal,
          });
        } catch {
          continue;
        }
        if (!within(target.root, realHit)) continue;
        if (isExcludedPath(absHit) || isExcludedPath(realHit)) continue;
        const rel = relative(target.root, realHit).replace(/\\/g, '/');
        if (
          !rel ||
          rel.startsWith('..') ||
          (!trustedOwnerBypass && isSensitiveWorkspacePath(rel)) ||
          (await isProtectedExternalPath(realHit, dataRoot, ws.workspacePath, runReadFilePaths, execution.signal, {
            trustedOwnerBypass,
            interactiveTrustedOwnerPassthrough,
            ...(ws.ownBotSandboxPath ? { allowedDataRootDirs: [ws.ownBotSandboxPath] } : {}),
          }))
        ) {
          continue;
        }
        if (matches.length >= limit) {
          truncated = true;
          break;
        }
        const displayPath = targets.length > 1 ? `${target.label}/${rel}` : rel;
        const entry = {
          path: displayPath,
          line: lineNum,
          text: redactLine(lineText.trim()).slice(0, 260),
        };
        if (Buffer.byteLength(JSON.stringify({ matches: [...matches, entry] }), 'utf8') > MAX_SEARCH_RESPONSE_BYTES) {
          truncated = true;
          break;
        }
        matches.push(entry);
      }
    }
    if (rgSucceeded) {
      return { matches, truncated, engine: 'rg' };
    }
    matches.length = 0;
    truncated = false;
  }

  let scannedFiles = 0;
  const deadline = Date.now() + DEFAULT_FS_SCAN_TIMEOUT_MS;
  const remainingMs = () => Math.max(1, deadline - Date.now());

  const inspectFile = async (root: string, label: string, realFile: string): Promise<void> => {
    if (execution.signal.aborted) throw new HostError('EXECUTION_CANCELLED');
    if (isExcludedPath(realFile)) return;
    if (Date.now() >= deadline || scannedFiles >= MAX_SEARCH_SCANNED_FILES || matches.length >= limit) {
      truncated = true;
      return;
    }
    const rel = relative(root, realFile).replace(/\\/g, '/');
    if (
      !rel ||
      rel.startsWith('..') ||
      (!trustedOwnerBypass && isSensitiveWorkspacePath(rel)) ||
      (await isProtectedExternalPath(realFile, dataRoot, ws.workspacePath, runReadFilePaths, execution.signal, {
        trustedOwnerBypass,
        interactiveTrustedOwnerPassthrough,
        ...(ws.ownBotSandboxPath ? { allowedDataRootDirs: [ws.ownBotSandboxPath] } : {}),
      }))
    ) {
      return;
    }
    let info: Stats;
    try {
      info = await withFsTimeout(() => stat(realFile), {
        targetPath: realFile,
        timeoutMs: remainingMs(),
        signal: execution.signal,
      });
    } catch (err) {
      if (err instanceof HostError && (err.code === 'FS_PERMISSION_TIMEOUT' || err.code === 'EXECUTION_CANCELLED')) {
        throw err;
      }
      return;
    }
    if (!info.isFile() || info.size > MAX_SEARCH_FILE_BYTES) return;
    scannedFiles++;
    if (scannedFiles % 20 === 0) await yieldEventLoop();
    let content: string;
    try {
      const buf = await withFsTimeout(() => readFile(realFile), {
        targetPath: realFile,
        timeoutMs: remainingMs(),
        signal: execution.signal,
      });
      if (buf.subarray(0, Math.min(buf.length, 512)).includes(0)) return; // Skip binary files.
      content = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch (err) {
      if (err instanceof HostError && (err.code === 'FS_PERMISSION_TIMEOUT' || err.code === 'EXECUTION_CANCELLED')) {
        throw err;
      }
      return;
    }

    const displayPath = targets.length > 1 ? `${label}/${rel}` : rel;
    const lines = content.split(/\r?\n/);
    for (let idx = 0; idx < lines.length; idx++) {
      const lineText = lines[idx]!;
      if (!matcher(lineText)) continue;
      if (matches.length >= limit) {
        truncated = true;
        return;
      }
      const entry = {
        path: displayPath,
        line: idx + 1,
        text: redactLine(lineText.trim()).slice(0, 260),
      };
      if (Buffer.byteLength(JSON.stringify({ matches: [...matches, entry] }), 'utf8') > MAX_SEARCH_RESPONSE_BYTES) {
        truncated = true;
        return;
      }
      matches.push(entry);
    }
  };

  const walk = async (
    root: string,
    label: string,
    current: string,
    depth: number,
    isGitignored: (relPath: string, isDir: boolean) => boolean,
  ): Promise<void> => {
    if (execution.signal.aborted) throw new HostError('EXECUTION_CANCELLED');
    if (Date.now() >= deadline || depth > 4 || scannedFiles >= MAX_SEARCH_SCANNED_FILES || matches.length >= limit) {
      if (Date.now() >= deadline || scannedFiles >= MAX_SEARCH_SCANNED_FILES || matches.length >= limit) {
        truncated = true;
      }
      return;
    }
    let info: Stats;
    try {
      info = await withFsTimeout(() => stat(current), {
        targetPath: current,
        timeoutMs: remainingMs(),
        signal: execution.signal,
      });
    } catch (err) {
      if (err instanceof HostError && (err.code === 'FS_PERMISSION_TIMEOUT' || err.code === 'EXECUTION_CANCELLED')) {
        throw err;
      }
      return;
    }
    if (info.isFile()) {
      await inspectFile(root, label, current);
      return;
    }
    if (!info.isDirectory()) return;
    let dirEntries: Dirent[];
    try {
      dirEntries = await withFsTimeout(() => readdir(current, { withFileTypes: true }), {
        targetPath: current,
        timeoutMs: remainingMs(),
        signal: execution.signal,
      });
    } catch (err) {
      if (err instanceof HostError && (err.code === 'FS_PERMISSION_TIMEOUT' || err.code === 'EXECUTION_CANCELLED')) {
        throw err;
      }
      return;
    }
    dirEntries.sort((a, b) => a.name.localeCompare(b.name));
    for (const dirent of dirEntries) {
      if (execution.signal.aborted) throw new HostError('EXECUTION_CANCELLED');
      if (Date.now() >= deadline || scannedFiles >= MAX_SEARCH_SCANNED_FILES || matches.length >= limit) {
        truncated = true;
        break;
      }
      if (IGNORED_DIRS.has(dirent.name) || dirent.name.startsWith('.')) continue;
      const candidate = join(current, dirent.name);
      if (isExcludedPath(candidate)) continue;
      let real: string;
      try {
        real = await withFsTimeout(() => realpath(candidate), {
          targetPath: candidate,
          timeoutMs: remainingMs(),
          signal: execution.signal,
        });
        if (!within(root, real)) continue;
        if (isExcludedPath(real)) continue;
      } catch (err) {
        if (err instanceof HostError && (err.code === 'FS_PERMISSION_TIMEOUT' || err.code === 'EXECUTION_CANCELLED')) {
          throw err;
        }
        continue;
      }
      const rel = relative(root, real).replace(/\\/g, '/');
      if (rel && isGitignored(rel, dirent.isDirectory())) continue;
      if (
        await isProtectedExternalPath(real, dataRoot, ws.workspacePath, runReadFilePaths, execution.signal, {
          trustedOwnerBypass,
          interactiveTrustedOwnerPassthrough,
          ...(ws.ownBotSandboxPath ? { allowedDataRootDirs: [ws.ownBotSandboxPath] } : {}),
        })
      ) {
        continue;
      }
      await walk(root, label, real, depth + 1, isGitignored);
    }
  };

  for (const target of targets) {
    const isGitignored = await loadGitignoreMatcher(target.root, execution.signal);
    await walk(target.root, target.label, target.startPath, 0, isGitignored);
  }

  return { matches, truncated, engine: 'node' };
}
