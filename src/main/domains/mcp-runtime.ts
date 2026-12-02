import { accessSync, constants, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { HostError } from '../../shared/host';
import { digest, text } from './common';

const BARE_COMMAND_RE = /^[A-Za-z0-9._-]+$/;

function parseSemverTuple(name: string): [number, number, number] {
  const cleaned = name.replace(/^v/i, '').split('-')[0] ?? '';
  const parts = cleaned.split('.').map((part) => Number.parseInt(part, 10));
  return [
    Number.isFinite(parts[0]) ? parts[0]! : 0,
    Number.isFinite(parts[1]) ? parts[1]! : 0,
    Number.isFinite(parts[2]) ? parts[2]! : 0,
  ];
}

function listNvmNodeBinDirs(home: string): string[] {
  const versionsDir = join(home, '.nvm', 'versions', 'node');
  try {
    const entries = readdirSync(versionsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => entry.name)
      .sort((a, b) => {
        const pa = parseSemverTuple(a);
        const pb = parseSemverTuple(b);
        return pb[0] - pa[0] || pb[1] - pa[1] || pb[2] - pa[2] || b.localeCompare(a);
      });
    return entries.map((versionDir) => join(versionsDir, versionDir, 'bin'));
  } catch {
    return [];
  }
}

export interface RuntimeSearchOptions {
  homeDir?: string;
  envPath?: string;
  extraDirs?: readonly string[];
  includeSystemDirs?: boolean;
}

/**
 * Trusted local bin search roots prioritized for macOS Apple Silicon / Intel
 * Homebrew installations, user toolchain shims (`nvm`, `fnm`, `volta`, `mise`,
 * `asdf`, `~/.local/bin`, `~/.cargo/bin`), and process `PATH`.
 */
export function trustedSearchDirs(options?: RuntimeSearchOptions): string[] {
  const seen = new Set<string>();
  const dirs: string[] = [];
  const home = options?.homeDir ?? process.env.HOME ?? homedir();
  const envPath = options?.envPath ?? process.env.PATH ?? '';
  const includeSystem = options?.includeSystemDirs !== false;
  const candidates = [
    ...(options?.extraDirs ?? []),
    ...(includeSystem ? ['/opt/homebrew/bin', '/usr/local/bin'] : []),
    ...(home
      ? [
          join(home, '.local', 'bin'),
          join(home, '.volta', 'bin'),
          join(home, '.fnm', 'current', 'bin'),
          join(home, '.asdf', 'shims'),
          join(home, '.mise', 'shims'),
          join(home, '.local', 'share', 'mise', 'shims'),
          join(home, '.nvm', 'current', 'bin'),
          ...listNvmNodeBinDirs(home),
          join(home, '.cargo', 'bin'),
        ]
      : []),
    ...(includeSystem ? ['/usr/bin', '/bin', '/usr/sbin', '/sbin'] : []),
    ...(envPath ? envPath.split(delimiter) : []),
  ];
  for (const dir of candidates) {
    if (!dir || !isAbsolute(dir) || seen.has(dir)) continue;
    seen.add(dir);
    dirs.push(dir);
  }
  return dirs;
}

/**
 * Builds a clean, shell-free `PATH` for stdio MCP child processes, placing the
 * resolved executable's directory first so shebang launchers (`#!/usr/bin/env node`)
 * reliably find their sibling runtime binaries.
 */
export function buildTrustedRuntimePath(commandPath?: string, options?: RuntimeSearchOptions): string {
  const extraDirs: string[] = [];
  if (commandPath && isAbsolute(commandPath)) {
    extraDirs.push(dirname(commandPath));
  }
  if (options?.extraDirs) {
    extraDirs.push(...options.extraDirs);
  }
  return trustedSearchDirs({ ...options, extraDirs }).join(delimiter);
}

function inspectResolvedFile(candidate: string) {
  const command = realpathSync(candidate);
  const stat = statSync(command, { bigint: true });
  if (!stat.isFile()) throw new HostError('MCP_COMMAND_INVALID');
  accessSync(command, constants.X_OK);
  return {
    command,
    commandFingerprint: digest([
      command,
      String(stat.dev),
      String(stat.ino),
      String(stat.size),
      String(stat.mtimeNs),
      String(stat.ctimeNs),
    ]),
  };
}

/**
 * Resolves either an absolute executable path or a bare command name (such as
 * `npx`, `uvx`, or `node`) without spawning a shell, and locks its realpath
 * and filesystem stat fingerprint.
 */
export function resolveExecutableBinary(value: unknown, options?: RuntimeSearchOptions) {
  const candidate = text(value, 'command', 4096).trim();
  if (!candidate) throw new HostError('INVALID_FIELD', { field: 'command' });
  if (isAbsolute(candidate)) {
    try {
      return inspectResolvedFile(candidate);
    } catch (error) {
      if (error instanceof HostError) throw error;
      throw new HostError('MCP_COMMAND_INVALID');
    }
  }
  if (!BARE_COMMAND_RE.test(candidate)) {
    throw new HostError('INVALID_FIELD', { field: 'command' });
  }
  for (const dir of trustedSearchDirs(options)) {
    try {
      return inspectResolvedFile(join(dir, candidate));
    } catch {
      // Try the next trusted directory.
    }
  }
  throw new HostError('MCP_COMMAND_NOT_FOUND', { command: candidate });
}

export function probeLocalRuntimes(options?: RuntimeSearchOptions): Record<'npx' | 'uvx' | 'node', string | null> {
  const probe = (name: string) => {
    try {
      return resolveExecutableBinary(name, options).command;
    } catch {
      return null;
    }
  };
  return {
    npx: probe('npx'),
    uvx: probe('uvx'),
    node: probe('node'),
  };
}
