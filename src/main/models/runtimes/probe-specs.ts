import { join } from 'node:path';
import type { ManagedRuntime } from '../../../shared/model-runtimes';

export const piRpcArguments = [
  '--mode',
  'rpc',
  '--no-extensions',
  '--no-builtin-tools',
  '--no-skills',
  '--no-prompt-templates',
  '--no-context-files',
  '--no-mcp',
  '--offline',
];

export type ManagedLayoutVerification = 'codex_bundle' | 'single_binary_hash' | 'binary_hash_and_assets_dir';
export type RuntimeWireProtocol = 'codex_app_server' | 'acp' | 'pi_rpc';

export type ManagedRuntimeProbeSpec = {
  kind: ManagedRuntime;
  minSupportedVersion: string;
  versionTimeoutMs: number;
  versionPattern?: RegExp;
  layoutVerification: ManagedLayoutVerification;
  protocolFraming: 'jsonrpc' | 'pi';
  wireProtocol: RuntimeWireProtocol;
  binaryNames: readonly string[];
  extraSearchDirs: (homeDirectory: string) => readonly string[];
  buildProbeEnv: (profileDir: string) => Record<string, string>;
  buildProbeArgs: (profileDir: string) => string[];
  matchManagedVersion: (trimmed: string, parsed: string | undefined, expected: string) => boolean;
};

export const MANAGED_RUNTIME_PROBE_SPECS: Readonly<Record<ManagedRuntime, ManagedRuntimeProbeSpec>> = {
  codex: {
    kind: 'codex',
    minSupportedVersion: '0.145.0',
    versionTimeoutMs: 8_000,
    versionPattern: /codex-cli\s+v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/iu,
    layoutVerification: 'codex_bundle',
    protocolFraming: 'jsonrpc',
    wireProtocol: 'codex_app_server',
    binaryNames: ['codex'],
    extraSearchDirs: () => [],
    buildProbeEnv: (profileDir) => ({ CODEX_HOME: profileDir }),
    buildProbeArgs: () => ['app-server'],
    matchManagedVersion: (trimmed, parsed, expected) => trimmed === 'codex-cli ' + expected || parsed === expected,
  },
  pi: {
    kind: 'pi',
    minSupportedVersion: '1.5.0',
    versionTimeoutMs: 8_000,
    layoutVerification: 'binary_hash_and_assets_dir',
    protocolFraming: 'pi',
    wireProtocol: 'pi_rpc',
    binaryNames: ['pi'],
    extraSearchDirs: () => [],
    buildProbeEnv: (profileDir) => ({ PI_CODING_AGENT_DIR: profileDir }),
    buildProbeArgs: () => [...piRpcArguments, '--no-session'],
    matchManagedVersion: (trimmed, parsed, expected) => trimmed === expected || parsed === expected,
  },
  antigravity: {
    kind: 'antigravity',
    minSupportedVersion: '1.5.0',
    versionTimeoutMs: 30_000,
    layoutVerification: 'single_binary_hash',
    protocolFraming: 'jsonrpc',
    wireProtocol: 'acp',
    binaryNames: ['antigravity', 'agy'],
    extraSearchDirs: (home) => [join(home, '.gemini', 'antigravity-cli', 'bin')],
    buildProbeEnv: (profileDir) => ({ AGY_CLI_DISABLE_AUTO_UPDATE: 'true', GEMINI_HOME: profileDir }),
    buildProbeArgs: (profileDir) => ['acp', `--gemini-dir=${profileDir}`, '--app-data-dir=antigravity-acp'],
    matchManagedVersion: (trimmed, parsed, expected) => trimmed === expected || parsed === expected,
  },
  opencode: {
    kind: 'opencode',
    minSupportedVersion: '2.0.0',
    versionTimeoutMs: 30_000,
    layoutVerification: 'single_binary_hash',
    protocolFraming: 'jsonrpc',
    wireProtocol: 'acp',
    binaryNames: ['opencode'],
    extraSearchDirs: (home) => [join(home, '.opencode', 'bin')],
    buildProbeEnv: (profileDir) => ({
      OPENCODE_DISABLE_AUTOUPDATE: 'true',
      OPENCODE_DISABLE_PROJECT_CONFIG: 'true',
      OPENCODE_DISABLE_PLUGINS: 'true',
      OPENCODE_DISABLE_EXTERNAL_SKILLS: 'true',
      OPENCODE_DISABLE_MODELS_FETCH: '1',
      XDG_CONFIG_HOME: join(profileDir, 'config'),
      XDG_DATA_HOME: join(profileDir, 'data'),
      XDG_CACHE_HOME: join(profileDir, 'cache'),
    }),
    buildProbeArgs: () => ['acp'],
    matchManagedVersion: (trimmed, parsed, expected) =>
      trimmed === expected || trimmed.endsWith(' ' + expected) || parsed === expected,
  },
};

export const MIN_SUPPORTED_RUNTIME_VERSIONS: Readonly<Record<ManagedRuntime, string>> = {
  codex: MANAGED_RUNTIME_PROBE_SPECS.codex.minSupportedVersion,
  pi: MANAGED_RUNTIME_PROBE_SPECS.pi.minSupportedVersion,
  antigravity: MANAGED_RUNTIME_PROBE_SPECS.antigravity.minSupportedVersion,
  opencode: MANAGED_RUNTIME_PROBE_SPECS.opencode.minSupportedVersion,
};
