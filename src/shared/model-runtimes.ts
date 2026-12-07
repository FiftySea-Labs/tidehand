export type ManagedRuntime = 'codex' | 'claude' | 'pi' | 'antigravity' | 'opencode';

export type ToolRuntimeId =
  | ManagedRuntime
  | 'deepseek-harness'
  | 'python'
  | 'uv'
  | 'node'
  | 'cua-driver'
  | 'sherpa-onnx';

export type ToolRuntimeGroup = 'harness' | 'toolchain';
export type ToolRuntimeSource = 'managed' | 'local' | 'override' | 'missing';
export type RuntimeSourcePreference = 'auto' | 'managed' | 'local';

export type RuntimeStatus = {
  kind: ManagedRuntime;
  phase: 'idle' | 'locating' | 'downloading' | 'verifying' | 'installing' | 'ready' | 'failed';
  source?: 'local' | 'managed' | 'development';
  version?: string;
  received?: number;
  total?: number;
  error?: string;
};

export type RuntimeUpdatePreferences = {
  autoCheck: boolean;
  autoUpdateManaged: boolean;
};

export const DEFAULT_RUNTIME_UPDATE_PREFERENCES: RuntimeUpdatePreferences = {
  autoCheck: true,
  autoUpdateManaged: false,
};

export type ToolRuntimeSnapshot = {
  id: ToolRuntimeId;
  group: ToolRuntimeGroup;
  displayName: string;
  installedVersion?: string;
  latestVersion?: string;
  pinnedVersion?: string;
  minSupportedVersion?: string;
  source: ToolRuntimeSource;
  sourcePreference?: RuntimeSourcePreference;
  executablePath?: string;
  managedPath?: string;
  localPath?: string;
  managedVersion?: string;
  localVersion?: string;
  updateAvailable: boolean;
  checkStatus: 'idle' | 'checking' | 'checked' | 'failed';
  checkedAt?: number;
  checkError?: string;
  phase: RuntimeStatus['phase'] | 'pending_apply';
  received?: number;
  total?: number;
  error?: string;
  releaseUrl?: string;
  upgradeCommand?: string;
  canManage: boolean;
  canSwitchSource: boolean;
  canRestorePinned: boolean;
};

export type RuntimesInventoryResponse = {
  tools: ToolRuntimeSnapshot[];
  preferences: RuntimeUpdatePreferences;
  checkedAt?: number;
  updatesAvailableCount: number;
};

export const ALL_TOOL_RUNTIME_IDS: readonly ToolRuntimeId[] = [
  'codex',
  'claude',
  'antigravity',
  'opencode',
  'pi',
  'deepseek-harness',
  'python',
  'uv',
  'node',
  'cua-driver',
  'sherpa-onnx',
] as const;

export function isManagedRuntime(value: unknown): value is ManagedRuntime {
  return value === 'codex' || value === 'claude' || value === 'pi' || value === 'antigravity' || value === 'opencode';
}

export function isToolRuntimeId(value: unknown): value is ToolRuntimeId {
  return typeof value === 'string' && (ALL_TOOL_RUNTIME_IDS as readonly string[]).includes(value);
}

/**
 * Extracts a normalized `major.minor.patch` semver string from CLI `--version`
 * outputs or release tags (e.g. `codex-cli 0.175.0`, `rust-v0.172.0`, `Python 3.13.2`, `v22.14.0`).
 */
export function parseSemverString(raw: string | undefined | null): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  const match = raw.match(/(?:^|[^0-9])v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:[^0-9]|$)/u);
  return match?.[1];
}

/**
 * Compares two semver strings (`major.minor.patch[-pre]`).
 * Returns `-1` when `a < b`, `0` when equal, `1` when `a > b`, or `undefined` if unparseable.
 */
export function compareSemver(a: string | undefined, b: string | undefined): -1 | 0 | 1 | undefined {
  const pa = parseSemverString(a);
  const pb = parseSemverString(b);
  if (!pa || !pb) return undefined;
  const [coreA, preA] = pa.split('-', 2);
  const [coreB, preB] = pb.split('-', 2);
  const numsA = coreA.split('.').map(Number);
  const numsB = coreB.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const diff = (numsA[i] ?? 0) - (numsB[i] ?? 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  if (!preA && !preB) return 0;
  if (!preA && preB) return 1;
  if (preA && !preB) return -1;
  return preA! === preB! ? 0 : preA! < preB! ? -1 : 1;
}
