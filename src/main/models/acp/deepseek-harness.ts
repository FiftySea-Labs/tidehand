import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdir, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { HostError } from '../../../shared/host';
import { compareSemver, parseSemverString } from '../../../shared/model-runtimes';
import { discoverLocalCli } from '../acp-bridge';
import { mergePathEnv } from '../process';
import { loginPaths } from '../runtimes/probe';
import type { ListedModel, PluginCapabilities } from '../types';

const execute = promisify(execFile);

export const DEEPSEEK_HARNESS_PLUGIN_ID = 'deepseek-harness';
export const DEEPSEEK_HARNESS_ENGINE_ID = 'dsh';
export const DEEPSEEK_HARNESS_PRESET_ID = 'deepseek-harness';
export const DEEPSEEK_HARNESS_MIN_NODE_VERSION = '24.9.0';
export const DEEPSEEK_HARNESS_INSTALL_COMMAND = 'npm i -g @deepseek-ai/dsh';
export const DEEPSEEK_HARNESS_NODE_INSTALL_COMMAND = deepSeekNodeInstallCommand();

export function deepSeekNodeInstallCommand(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') return 'winget install OpenJS.NodeJS';
  if (platform === 'linux') return 'nvm install 24';
  return 'brew install node@24';
}

export const DEEPSEEK_HARNESS_CAPABILITIES: PluginCapabilities = {
  tools: true,
  permissionGate: false,
  sameTurnSteer: false,
  efforts: true,
  models: true,
  streamingMode: 'step-committed',
};

export const DEFAULT_DEEPSEEK_HARNESS_MODELS: readonly ListedModel[] = [
  {
    modelId: 'deepseek-v4-pro',
    name: 'DeepSeek V4 Pro',
    efforts: ['low', 'medium', 'high'],
    contextWindow: 256_000,
    maxOutput: 65_536,
    tools: true,
  },
  {
    modelId: 'deepseek-v4-flash',
    name: 'DeepSeek V4 Flash',
    efforts: ['low', 'medium', 'high'],
    contextWindow: 256_000,
    maxOutput: 16_384,
    tools: true,
  },
];

export type LocalDeepSeekHarnessInfo = {
  available: boolean;
  dshExecutable?: string;
  dshVersion?: string;
  nodeExecutable?: string;
  nodeVersion?: string;
  nodeVersionOk: boolean;
  minNodeVersion: string;
  detail: 'READY' | 'DSH_MISSING' | 'NODE_MISSING' | 'NODE_TOO_OLD';
  installCommand: string;
  nodeInstallCommand: string;
};

async function readVersion(
  executable: string,
  args: string[] = ['--version'],
  extraPathDirs: string[] = [],
): Promise<string | undefined> {
  try {
    const env =
      extraPathDirs.length > 0 ? { ...process.env, PATH: mergePathEnv(extraPathDirs, process.env.PATH) } : process.env;
    const { stdout, stderr } = await execute(executable, args, { timeout: 6_000, env });
    return parseSemverString(`${stdout}\n${stderr}`);
  } catch {
    return undefined;
  }
}

export function isNodeVersionSatisfied(
  version: string | undefined,
  minVersion = DEEPSEEK_HARNESS_MIN_NODE_VERSION,
): boolean {
  if (!version) return false;
  const cmp = compareSemver(version, minVersion);
  return cmp !== undefined && cmp >= 0;
}

async function nvmBinDirectories(): Promise<string[]> {
  const nvmRoot = join(homedir(), '.nvm', 'versions', 'node');
  try {
    const entries = await readdir(nvmRoot);
    return entries
      .filter((entry) => /^v?\d+\.\d+\.\d+/u.test(entry))
      .sort((a, b) => compareSemver(b.replace(/^v/u, ''), a.replace(/^v/u, '')) ?? 0)
      .map((entry) => join(nvmRoot, entry, 'bin'));
  } catch {
    return [];
  }
}

async function resolveExecutableCandidate(candidate: string): Promise<string | undefined> {
  try {
    const resolved = await realpath(candidate);
    const info = await stat(resolved);
    if (!info.isFile()) return undefined;
    await access(resolved, constants.X_OK);
    return resolved;
  } catch {
    return undefined;
  }
}

/**
 * Discovers a local `node` executable across Homebrew keg-only `node@24`, nvm,
 * Volta, fnm, Homebrew default, and login shell PATH — essential in packaged
 * Electron apps where `runAsNode` is disabled and GUI PATH is minimal.
 *
 * When `minVersion` is specified, prefers the first candidate satisfying it,
 * falling back to the first discovered candidate so callers can surface
 * `NODE_TOO_OLD` accurately.
 */
export async function discoverLocalNodeExecutable(
  options: {
    minVersion?: string;
    nodeOverride?: string;
    probeVersion?: (executable: string, args?: string[]) => Promise<string | undefined>;
  } = {},
): Promise<{ executable?: string; version?: string; satisfied: boolean }> {
  const versionReader = options.probeVersion ?? ((exe, args) => readVersion(exe, args));
  if (options.nodeOverride) {
    const found = await discoverLocalCli('node', [], options.nodeOverride);
    if (!found) return { satisfied: false };
    const version = await versionReader(found, ['--version']);
    return {
      executable: found,
      version,
      satisfied: options.minVersion ? isNodeVersionSatisfied(version, options.minVersion) : true,
    };
  }

  const home = homedir();
  const [nvmBins, shellPaths] = await Promise.all([nvmBinDirectories(), loginPaths()]);
  const candidateDirs = [
    '/opt/homebrew/opt/node@24/bin',
    '/usr/local/opt/node@24/bin',
    join(home, '.nvm', 'current', 'bin'),
    ...nvmBins,
    join(home, '.volta', 'bin'),
    join(home, '.fnm', 'current', 'bin'),
    join(home, '.fnm', 'aliases', 'default', 'bin'),
    join(home, '.local', 'share', 'fnm', 'aliases', 'default', 'bin'),
    join(home, '.asdf', 'shims'),
    join(home, '.mise', 'shims'),
    join(home, '.local', 'share', 'mise', 'shims'),
    join(home, '.nodenv', 'shims'),
    join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    ...shellPaths,
  ];
  const seen = new Set<string>();
  let fallback: { executable: string; version?: string } | undefined;

  for (const dir of candidateDirs) {
    const resolved = await resolveExecutableCandidate(join(dir, 'node'));
    if (!resolved || seen.has(resolved)) continue;
    seen.add(resolved);

    if (!options.minVersion) {
      return { executable: resolved, satisfied: true };
    }
    const version = await versionReader(resolved, ['--version']);
    if (isNodeVersionSatisfied(version, options.minVersion)) {
      return { executable: resolved, version, satisfied: true };
    }
    if (!fallback) {
      fallback = { executable: resolved, version };
    }
  }

  if (fallback) {
    return { executable: fallback.executable, version: fallback.version, satisfied: false };
  }
  return { satisfied: false };
}

/**
 * Probes the local machine for Node.js (>= 24.9.0) and the DeepSeek Harness (`dsh`) CLI.
 * Strictly read-only detection and guidance (never downloads or bundles Node.js).
 */
export async function inspectLocalDeepSeekHarness(
  options: {
    dshOverride?: string;
    nodeOverride?: string;
    platform?: NodeJS.Platform;
    probeVersion?: (executable: string, args?: string[]) => Promise<string | undefined>;
  } = {},
): Promise<LocalDeepSeekHarnessInfo> {
  const home = homedir();
  const nvmBins = await nvmBinDirectories();

  const [nodeInfo, dshExecutable] = await Promise.all([
    discoverLocalNodeExecutable({
      minVersion: DEEPSEEK_HARNESS_MIN_NODE_VERSION,
      nodeOverride: options.nodeOverride,
      probeVersion: options.probeVersion,
    }),
    discoverLocalCli(
      'dsh',
      [
        '/opt/homebrew/opt/node@24/bin/dsh',
        '/usr/local/opt/node@24/bin/dsh',
        ...nvmBins.map((binDir) => join(binDir, 'dsh')),
        '/opt/homebrew/bin/dsh',
        '/usr/local/bin/dsh',
        join(home, '.npm-global', 'bin', 'dsh'),
        join(home, '.local', 'bin', 'dsh'),
        join(home, '.volta', 'bin', 'dsh'),
        join(home, '.fnm', 'current', 'bin', 'dsh'),
      ],
      options.dshOverride,
    ),
  ]);

  const nodeExecutable = nodeInfo.executable;
  const nodeVersion = nodeInfo.version;
  const nodeVersionOk = nodeInfo.satisfied;

  const dshVersion = dshExecutable
    ? options.probeVersion
      ? await options.probeVersion(dshExecutable, ['--version'])
      : await readVersion(dshExecutable, ['--version'], nodeExecutable ? [dirname(nodeExecutable)] : [])
    : undefined;

  let detail: LocalDeepSeekHarnessInfo['detail'];
  if (!nodeExecutable) {
    detail = 'NODE_MISSING';
  } else if (!nodeVersionOk) {
    detail = 'NODE_TOO_OLD';
  } else if (!dshExecutable) {
    detail = 'DSH_MISSING';
  } else {
    detail = 'READY';
  }

  return {
    available: detail === 'READY',
    ...(dshExecutable ? { dshExecutable } : {}),
    ...(dshVersion ? { dshVersion } : {}),
    ...(nodeExecutable ? { nodeExecutable } : {}),
    ...(nodeVersion ? { nodeVersion } : {}),
    nodeVersionOk,
    minNodeVersion: DEEPSEEK_HARNESS_MIN_NODE_VERSION,
    detail,
    installCommand: DEEPSEEK_HARNESS_INSTALL_COMMAND,
    nodeInstallCommand: deepSeekNodeInstallCommand(options.platform),
  };
}

/**
 * Ensures an isolated `DSH_HOME` directory per TideHand connection profile so
 * TideHand sessions never collide with or mutate the user's personal `~/.dsh`.
 */
export async function ensureDeepSeekHarnessHome(runtimeRoot: string, profileId: string): Promise<string> {
  const safeProfile = profileId.trim().replace(/[^a-zA-Z0-9._-]/gu, '_');
  if (!safeProfile || !/^[a-z0-9][a-z0-9._-]{0,127}$/iu.test(safeProfile) || safeProfile.includes('..')) {
    throw new HostError('INVALID_MODEL_INPUT', { field: 'profileId' });
  }
  const baseDir = resolve(runtimeRoot, 'dsh');
  const dshHome = resolve(baseDir, safeProfile);
  const rel = relative(baseDir, dshHome);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new HostError('INVALID_MODEL_INPUT', { field: 'profileId' });
  }
  await mkdir(dshHome, { recursive: true, mode: 0o700 });
  return dshHome;
}
