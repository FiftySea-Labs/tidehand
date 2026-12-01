import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { HostError } from '../../shared/host';
import { digest, text } from './common';

const BARE_COMMAND_RE = /^[A-Za-z0-9._-]+$/;

/**
 * Trusted local bin search roots prioritized for macOS Apple Silicon and Intel
 * Homebrew installations before falling back to process PATH.
 */
function trustedSearchDirs(): string[] {
  const seen = new Set<string>();
  const dirs: string[] = [];
  const candidates = [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
    ...(process.env.PATH ? process.env.PATH.split(':') : []),
  ];
  for (const dir of candidates) {
    if (!dir || !isAbsolute(dir) || seen.has(dir)) continue;
    seen.add(dir);
    dirs.push(dir);
  }
  return dirs;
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
export function resolveExecutableBinary(value: unknown) {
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
  for (const dir of trustedSearchDirs()) {
    try {
      return inspectResolvedFile(join(dir, candidate));
    } catch {
      // Try the next trusted directory.
    }
  }
  throw new HostError('MCP_COMMAND_NOT_FOUND', { command: candidate });
}

export function probeLocalRuntimes(): Record<'npx' | 'uvx' | 'node', string | null> {
  const probe = (name: string) => {
    try {
      return resolveExecutableBinary(name).command;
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
