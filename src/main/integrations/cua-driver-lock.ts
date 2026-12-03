import { constants } from 'node:fs';
import { accessSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';

export interface CuaDriverPinnedAsset {
  readonly repository: 'https://github.com/trycua/cua';
  readonly license: 'MIT';
  readonly version: string;
  readonly tag: string;
  readonly asset: string;
  readonly url: string;
  readonly downloadBytes: number;
  readonly expandedLimit: number;
  readonly assetSha256: string;
  readonly binarySha256: string;
  readonly executable: 'cua-driver';
}

/**
 * Pinned official open-source `trycua/cua` (`cua-driver`, MIT) release metadata (`cua-driver-rs-v0.52.9`).
 */
export const CUA_DRIVER_LOCK: Readonly<Record<'darwin-arm64' | 'darwin-x64', CuaDriverPinnedAsset>> = {
  'darwin-arm64': {
    repository: 'https://github.com/trycua/cua',
    license: 'MIT',
    version: '0.52.9',
    tag: 'cua-driver-rs-v0.52.9',
    asset: 'cua-driver-rs-0.52.9-darwin-universal-binary.tar.gz',
    url: 'https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.52.9/cua-driver-rs-0.52.9-darwin-universal-binary.tar.gz',
    downloadBytes: 43_494_805,
    expandedLimit: 180_000_000,
    assetSha256: '1d04663140a0beec9a9caaacf5ee2eef0d2ce305f47fc0d049a5d676fcc2aa3b',
    binarySha256: '52d5d0cf107c312769878dc33c67077b035980ab26a154cd5bd8da1f170e6316',
    executable: 'cua-driver',
  },
  'darwin-x64': {
    repository: 'https://github.com/trycua/cua',
    license: 'MIT',
    version: '0.52.9',
    tag: 'cua-driver-rs-v0.52.9',
    asset: 'cua-driver-rs-0.52.9-darwin-universal-binary.tar.gz',
    url: 'https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.52.9/cua-driver-rs-0.52.9-darwin-universal-binary.tar.gz',
    downloadBytes: 43_494_805,
    expandedLimit: 180_000_000,
    assetSha256: '1d04663140a0beec9a9caaacf5ee2eef0d2ce305f47fc0d049a5d676fcc2aa3b',
    binarySha256: '52d5d0cf107c312769878dc33c67077b035980ab26a154cd5bd8da1f170e6316',
    executable: 'cua-driver',
  },
};

export const CUA_DRIVER_VENDOR_CALLS_OFF: Readonly<Record<string, string>> = {
  CUA_DRIVER_RS_TELEMETRY_ENABLED: '0',
  CUA_DRIVER_RS_UPDATE_CHECK: '0',
};

export function pinnedCuaDriverAsset(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): CuaDriverPinnedAsset | null {
  if (platform !== 'darwin') return null;
  if (arch === 'arm64') return CUA_DRIVER_LOCK['darwin-arm64'];
  if (arch === 'x64') return CUA_DRIVER_LOCK['darwin-x64'];
  return null;
}

export function managedCuaDriverPath(profileRoot: string, version: string): string {
  return join(profileRoot, 'runtimes', 'cua-driver', version, 'cua-driver');
}

function isExecutableFile(candidate: string): boolean {
  try {
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export interface ResolvedCuaDriver {
  binaryPath: string;
  source: 'override' | 'managed' | 'system';
  version: string;
}

/**
 * Resolves an installed `cua-driver` binary in deterministic priority order:
 * 1. Explicit absolute override (for tests/development)
 * 2. TideHand app-managed verified install
 * 3. Pre-installed system binary (`CuaDriver.app`, `~/.local/bin`, Homebrew, `PATH`)
 */
export function resolveInstalledCuaDriver(
  profileRoot: string,
  options?: { overridePath?: string; envPath?: string; homeDirectory?: string; version?: string },
): ResolvedCuaDriver | null {
  const version = options?.version ?? pinnedCuaDriverAsset()?.version ?? CUA_DRIVER_LOCK['darwin-arm64'].version;
  const override = (options?.overridePath ?? process.env.TIDEHAND_CUA_DRIVER_PATH)?.trim();
  if (override && isAbsolute(override) && isExecutableFile(override)) {
    return { binaryPath: override, source: 'override', version };
  }

  const managed = managedCuaDriverPath(profileRoot, version);
  if (isExecutableFile(managed)) {
    return { binaryPath: managed, source: 'managed', version };
  }

  const home = options?.homeDirectory ?? homedir();
  const candidates = [
    '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
    join(home, '.local', 'bin', 'cua-driver'),
    '/opt/homebrew/bin/cua-driver',
    '/usr/local/bin/cua-driver',
  ];
  for (const dir of (options?.envPath ?? process.env.PATH ?? '').split(delimiter)) {
    const trimmed = dir.trim();
    if (trimmed) candidates.push(join(trimmed, 'cua-driver'));
  }
  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) {
      return { binaryPath: candidate, source: 'system', version };
    }
  }
  return null;
}
