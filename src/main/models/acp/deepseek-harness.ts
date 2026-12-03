import { execFile } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { compareSemver, parseSemverString } from '../../../shared/model-runtimes';
import { discoverLocalCli } from '../acp-bridge';
import type { ListedModel, PluginCapabilities } from '../types';

const execute = promisify(execFile);

export const DEEPSEEK_HARNESS_PLUGIN_ID = 'deepseek-harness';
export const DEEPSEEK_HARNESS_ENGINE_ID = 'dsh';
export const DEEPSEEK_HARNESS_PRESET_ID = 'deepseek-harness';
export const DEEPSEEK_HARNESS_MIN_NODE_VERSION = '24.9.0';
export const DEEPSEEK_HARNESS_INSTALL_COMMAND = 'npm i -g @deepseek-ai/dsh';
export const DEEPSEEK_HARNESS_NODE_INSTALL_COMMAND = 'brew install node@24';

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

async function readVersion(executable: string, args: string[] = ['--version']): Promise<string | undefined> {
  try {
    const { stdout, stderr } = await execute(executable, args, { timeout: 6_000 });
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

/**
 * Probes the local machine for Node.js (>= 24.9.0) and the DeepSeek Harness (`dsh`) CLI.
 * Strictly read-only detection and guidance (never downloads or bundles Node.js).
 */
export async function inspectLocalDeepSeekHarness(
  options: {
    dshOverride?: string;
    nodeOverride?: string;
    probeVersion?: (executable: string, args?: string[]) => Promise<string | undefined>;
  } = {},
): Promise<LocalDeepSeekHarnessInfo> {
  const home = homedir();
  const versionReader = options.probeVersion ?? readVersion;

  const [nodeExecutable, dshExecutable] = await Promise.all([
    discoverLocalCli(
      'node',
      [
        '/opt/homebrew/opt/node@24/bin/node',
        '/opt/homebrew/bin/node',
        '/usr/local/opt/node@24/bin/node',
        '/usr/local/bin/node',
        join(home, '.volta', 'bin', 'node'),
        join(home, '.fnm', 'current', 'bin', 'node'),
      ],
      options.nodeOverride,
    ),
    discoverLocalCli(
      'dsh',
      [
        '/opt/homebrew/bin/dsh',
        '/usr/local/bin/dsh',
        join(home, '.npm-global', 'bin', 'dsh'),
        join(home, '.local', 'bin', 'dsh'),
        join(home, '.volta', 'bin', 'dsh'),
      ],
      options.dshOverride,
    ),
  ]);

  const [nodeVersion, dshVersion] = await Promise.all([
    nodeExecutable ? versionReader(nodeExecutable, ['--version']) : Promise.resolve(undefined),
    dshExecutable ? versionReader(dshExecutable, ['--version']) : Promise.resolve(undefined),
  ]);

  const nodeVersionOk = isNodeVersionSatisfied(nodeVersion);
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
    nodeInstallCommand: DEEPSEEK_HARNESS_NODE_INSTALL_COMMAND,
  };
}

/**
 * Ensures an isolated `DSH_HOME` directory per TideHand connection profile so
 * TideHand sessions never collide with or mutate the user's personal `~/.dsh`.
 */
export async function ensureDeepSeekHarnessHome(runtimeRoot: string, profileId: string): Promise<string> {
  const safeProfile = profileId.replace(/[^a-zA-Z0-9._-]/gu, '_');
  const dshHome = join(runtimeRoot, 'dsh', safeProfile);
  await mkdir(dshHome, { recursive: true, mode: 0o700 });
  return dshHome;
}
