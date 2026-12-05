import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import SSHConfig, { type Directive, glob, LineType, type Section } from 'ssh-config';
import { DEFAULT_FS_READ_TIMEOUT_MS, withFsTimeout } from './fs-async-guard';

const DEFAULT_PORT = 22;
const MAX_INCLUDE_DEPTH = 8;
const MAX_INCLUDE_FILES = 32;
const MAX_CONFIG_FILE_BYTES = 512 * 1024;
const MAX_DISCOVERED_HOSTS = 256;
const SAFE_SSH_ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
// Strip OpenSSH hostname canonicalization directives before calling `ssh-config.compute()`,
// because `ssh-config` executes synchronous `spawnSync('nslookup', ...)` when
// `CanonicalizeHostname yes` + `CanonicalDomains` are present, even with `matchExec: false`.
const BLOCKED_CANONICALIZATION_PARAMS = new Set(['canonicalizehostname', 'canonicaldomains']);

export interface DiscoveredSshConfigHost {
  alias: string;
  host: string;
  port: number;
  username: string;
  identityFile?: string;
  hasProxy?: boolean;
  source: 'ssh_config';
}

export interface DiscoverSshConfigOptions {
  configPath?: string;
  homeDir?: string;
  defaultUser?: string;
  signal?: AbortSignal;
}

function isDirective(line: unknown): line is Directive {
  return Boolean(line && typeof line === 'object' && (line as Directive).type === LineType.DIRECTIVE);
}

function isSection(line: unknown): line is Section {
  return isDirective(line) && Array.isArray((line as Section).config);
}

function extractValueTokens(value: Directive['value']): string[] {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : [];
  }
  if (Array.isArray(value)) {
    return value.map((part) => (typeof part?.val === 'string' ? part.val.trim() : '')).filter(Boolean);
  }
  return [];
}

function sanitizeSectionForCompute(section: Section): Section {
  const filteredConfig = new SSHConfig();
  for (const child of section.config) {
    if (isDirective(child) && BLOCKED_CANONICALIZATION_PARAMS.has(child.param.toLowerCase())) {
      continue;
    }
    filteredConfig.push(child);
  }
  return {
    ...section,
    config: filteredConfig,
  };
}

function expandTildePath(rawPath: string, home: string): string {
  if (rawPath === '~') return home;
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return join(home, rawPath.slice(2));
  }
  return rawPath;
}

function globSegmentToRegex(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`);
}

async function resolveIncludePattern(
  rawPattern: string,
  baseDir: string,
  home: string,
  signal?: AbortSignal,
): Promise<string[]> {
  const expanded = expandTildePath(rawPattern, home);
  const absPattern = isAbsolute(expanded) ? resolve(expanded) : resolve(baseDir, expanded);

  if (!absPattern.includes('*') && !absPattern.includes('?')) {
    return [absPattern];
  }

  // Support standard single-directory glob patterns such as `~/.ssh/config.d/*` or `config.d/*.conf`.
  const dir = dirname(absPattern);
  const filePattern = absPattern.slice(dir.length).replace(/^[/\\]+/, '');
  if (!filePattern || dir.includes('*') || dir.includes('?')) {
    return [];
  }

  let entries: string[];
  try {
    entries = await withFsTimeout(() => readdir(dir), {
      targetPath: dir,
      timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
      signal,
    });
  } catch {
    return [];
  }

  const matcher = globSegmentToRegex(filePattern);
  return entries
    .filter((name) => !name.startsWith('.') && matcher.test(name))
    .sort((a, b) => a.localeCompare(b))
    .map((name) => join(dir, name));
}

interface FlattenState {
  visitedRealPaths: Set<string>;
  filesRead: number;
  combined: SSHConfig;
  concreteAliases: string[];
  seenAliases: Set<string>;
  home: string;
  sshDir: string;
  signal?: AbortSignal;
}

function isPureWildcardHostSection(section: Section): boolean {
  if (section.param.toLowerCase() !== 'host') return false;
  const patterns = extractValueTokens(section.value);
  return patterns.length === 1 && patterns[0] === '*';
}

function recordConcreteAliases(section: Section, state: FlattenState): void {
  if (section.param.toLowerCase() !== 'host') return;
  const patterns = extractValueTokens(section.value);
  for (const pattern of patterns) {
    if (state.concreteAliases.length >= MAX_DISCOVERED_HOSTS) return;
    if (!pattern || pattern.startsWith('!') || pattern.includes('*') || pattern.includes('?')) continue;
    if (!SAFE_SSH_ALIAS_RE.test(pattern)) continue;
    // Honor negated Host patterns in the same declaration (e.g. `Host !blocked blocked`).
    if (!glob(patterns, pattern)) continue;
    if (state.seenAliases.has(pattern)) continue;
    state.seenAliases.add(pattern);
    state.concreteAliases.push(pattern);
  }
}

async function loadConfigFileIntoState(filePath: string, depth: number, state: FlattenState): Promise<void> {
  if (depth > MAX_INCLUDE_DEPTH || state.filesRead >= MAX_INCLUDE_FILES) return;

  let realPath: string;
  try {
    realPath = await withFsTimeout(() => realpath(filePath), {
      targetPath: filePath,
      timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
      signal: state.signal,
    });
  } catch {
    return;
  }

  if (state.visitedRealPaths.has(realPath)) return;

  let content: string;
  try {
    const info = await withFsTimeout(() => stat(realPath), {
      targetPath: realPath,
      timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
      signal: state.signal,
    });
    if (!info.isFile() || info.size <= 0 || info.size > MAX_CONFIG_FILE_BYTES) return;
    state.visitedRealPaths.add(realPath);
    state.filesRead += 1;
    content = await withFsTimeout(() => readFile(realPath, 'utf8'), {
      targetPath: realPath,
      timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
      signal: state.signal,
    });
  } catch {
    return;
  }

  let parsed: SSHConfig;
  try {
    parsed = SSHConfig.parse(content);
  } catch {
    return;
  }

  // OpenSSH resolves relative Include paths inside user config relative to `~/.ssh`.
  const includeBaseDir = state.sshDir;

  for (const line of parsed) {
    if (isDirective(line) && BLOCKED_CANONICALIZATION_PARAMS.has(line.param.toLowerCase())) {
      continue;
    }

    if (isDirective(line) && line.param.toLowerCase() === 'include') {
      for (const pattern of extractValueTokens(line.value)) {
        const targets = await resolveIncludePattern(pattern, includeBaseDir, state.home, state.signal);
        for (const target of targets) {
          await loadConfigFileIntoState(target, depth + 1, state);
        }
      }
      continue;
    }

    if (isSection(line)) {
      recordConcreteAliases(line, state);
      if (isPureWildcardHostSection(line)) {
        for (const child of line.config) {
          if (isDirective(child) && child.param.toLowerCase() === 'include') {
            for (const pattern of extractValueTokens(child.value)) {
              const targets = await resolveIncludePattern(pattern, includeBaseDir, state.home, state.signal);
              for (const target of targets) {
                await loadConfigFileIntoState(target, depth + 1, state);
              }
            }
          }
        }
      }
      state.combined.push(sanitizeSectionForCompute(line));
      continue;
    }

    state.combined.push(line);
  }
}

function firstStringValue(val: string | string[] | undefined): string | undefined {
  if (typeof val === 'string') return val.trim() || undefined;
  if (Array.isArray(val)) {
    for (const item of val) {
      if (typeof item === 'string' && item.trim()) return item.trim();
    }
  }
  return undefined;
}

function resolveDefaultUsername(override?: string): string {
  if (override?.trim()) return override.trim();
  try {
    return userInfo().username || 'root';
  } catch {
    return 'root';
  }
}

/**
 * Discovers concrete non-wildcard SSH host aliases from the local OpenSSH config
 * (`~/.ssh/config` plus root/wildcard `Include` files) in strictly read-only mode.
 * Never opens, parses, or decrypts any private key file.
 */
export async function discoverLocalSshConfigHosts(
  options: DiscoverSshConfigOptions = {},
): Promise<DiscoveredSshConfigHost[]> {
  const home = options.homeDir ?? homedir();
  const configPath = options.configPath ?? join(home, '.ssh', 'config');
  const sshDir = dirname(configPath);
  const defaultUser = resolveDefaultUsername(options.defaultUser);

  const state: FlattenState = {
    visitedRealPaths: new Set<string>(),
    filesRead: 0,
    combined: new SSHConfig(),
    concreteAliases: [],
    seenAliases: new Set<string>(),
    home,
    sshDir,
    signal: options.signal,
  };

  await loadConfigFileIntoState(configPath, 0, state);

  const discovered: DiscoveredSshConfigHost[] = [];
  for (const alias of state.concreteAliases) {
    let computed: Record<string, string | string[]>;
    try {
      // Disable Match exec evaluation so untrusted config files never execute shell commands.
      computed = state.combined.compute(alias, { ignoreCase: true, matchExec: false });
    } catch {
      continue;
    }

    const host = firstStringValue(computed.hostname) ?? alias;
    const rawPort = firstStringValue(computed.port);
    const parsedPort = rawPort ? Number.parseInt(rawPort, 10) : DEFAULT_PORT;
    const port = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 ? parsedPort : DEFAULT_PORT;
    const username = firstStringValue(computed.user) ?? defaultUser;
    const rawIdentity = firstStringValue(computed.identityfile);
    const identityFile = rawIdentity ? expandTildePath(rawIdentity, home) : undefined;
    const hasProxy = Boolean(firstStringValue(computed.proxyjump) || firstStringValue(computed.proxycommand));

    discovered.push({
      alias,
      host,
      port,
      username,
      ...(identityFile ? { identityFile } : {}),
      ...(hasProxy ? { hasProxy: true } : {}),
      source: 'ssh_config',
    });
  }

  return discovered.sort((a, b) => a.alias.localeCompare(b.alias));
}
