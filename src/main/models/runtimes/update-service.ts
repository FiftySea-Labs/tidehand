import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { HostError, type Store } from '../../../shared/host';
import {
  ALL_TOOL_RUNTIME_IDS,
  compareSemver,
  DEFAULT_RUNTIME_UPDATE_PREFERENCES,
  isManagedRuntime,
  isToolRuntimeId,
  parseSemverString,
  type ManagedRuntime,
  type RuntimeSourcePreference,
  type RuntimeStatus,
  type RuntimeUpdatePreferences,
  type ToolRuntimeGroup,
  type ToolRuntimeId,
  type ToolRuntimeSnapshot,
  type ToolRuntimeSource,
} from '../../../shared/model-runtimes';
import { pinnedCuaDriverAsset, resolveInstalledCuaDriver } from '../../integrations/cua-driver-lock';
import { DEEPSEEK_HARNESS_MIN_NODE_VERSION, discoverLocalNodeExecutable } from '../acp';
import { mergePathEnv } from '../process';
import { getModelNetworkFetch } from '../proxy-env';
import { TABLE } from '../routes';
import { resolveManagedRuntimeAssets, type RuntimeAsset, type RuntimePlatformKey } from './assets';
import type { RuntimeManager } from './manager';
import { localCandidates, loginPaths, MIN_SUPPORTED_RUNTIME_VERSIONS, parseRuntimeVersionOutput } from './probe';

const execute = promisify(execFile);

const PREFS_RECORD_ID = 'runtime-update-preferences';
const SOURCES_RECORD_ID = 'runtime-source-preferences';
const CACHE_RECORD_ID = 'runtime-update-cache';

const STARTUP_CHECK_DELAY_MS = 30_000;
const PERIODIC_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const GH_TOKEN_TTL_MS = 5 * 60 * 1000;
const UPSTREAM_TIMEOUT_MS = 12_000;

type ToolMetadata = {
  id: ToolRuntimeId;
  group: ToolRuntimeGroup;
  displayName: string;
  canManage: boolean;
  canSwitchSource: boolean;
  upgradeCommand?: string;
  defaultReleaseUrl: string;
  upstream:
    | { kind: 'github-latest'; repo: string; assetNames?: Readonly<Partial<Record<RuntimePlatformKey, string>>> }
    | {
        kind: 'github-releases-prefix';
        repo: string;
        tagPrefix: string;
        assetNames?: Readonly<Partial<Record<RuntimePlatformKey, string>>>;
      }
    | {
        kind: 'npm';
        pkg: string;
        releaseUrl: string;
        platformPackages?: Readonly<Partial<Record<RuntimePlatformKey, string>>>;
      }
    | { kind: 'python-eol' }
    | { kind: 'node-lts' };
};

const TOOL_METADATA: Readonly<Record<ToolRuntimeId, ToolMetadata>> = {
  codex: {
    id: 'codex',
    group: 'harness',
    displayName: 'Codex CLI',
    canManage: true,
    canSwitchSource: true,
    upgradeCommand: 'npm i -g @openai/codex',
    defaultReleaseUrl: 'https://github.com/openai/codex/releases',
    upstream: {
      kind: 'github-latest',
      repo: 'openai/codex',
      assetNames: {
        'darwin-arm64': 'codex-package-aarch64-apple-darwin.tar.gz',
        'darwin-x64': 'codex-package-x86_64-apple-darwin.tar.gz',
      },
    },
  },
  claude: {
    id: 'claude',
    group: 'harness',
    displayName: 'Claude Code',
    canManage: false,
    canSwitchSource: false,
    upgradeCommand: 'npm i -g @anthropic-ai/claude-code',
    defaultReleaseUrl: 'https://www.npmjs.com/package/@anthropic-ai/claude-code',
    upstream: {
      kind: 'npm',
      pkg: '@anthropic-ai/claude-code',
      releaseUrl: 'https://www.npmjs.com/package/@anthropic-ai/claude-code',
    },
  },
  antigravity: {
    id: 'antigravity',
    group: 'harness',
    displayName: 'Antigravity CLI',
    canManage: true,
    canSwitchSource: true,
    upgradeCommand: 'agy update',
    defaultReleaseUrl: 'https://github.com/google-antigravity/antigravity-cli/releases',
    upstream: {
      kind: 'github-latest',
      repo: 'google-antigravity/antigravity-cli',
      assetNames: {
        'darwin-arm64': 'agy_cli_mac_arm64.tar.gz',
        'darwin-x64': 'agy_cli_mac_x64.tar.gz',
      },
    },
  },
  opencode: {
    id: 'opencode',
    group: 'harness',
    displayName: 'OpenCode CLI',
    canManage: true,
    canSwitchSource: true,
    upgradeCommand: 'npm i -g @opencode/cli',
    defaultReleaseUrl: 'https://www.npmjs.com/package/@opencode/cli',
    upstream: {
      kind: 'npm',
      pkg: '@opencode/cli',
      releaseUrl: 'https://www.npmjs.com/package/@opencode/cli',
      platformPackages: {
        'darwin-arm64': '@opencode/cli-darwin-arm64',
        'darwin-x64': '@opencode/cli-darwin-x64',
      },
    },
  },
  pi: {
    id: 'pi',
    group: 'harness',
    displayName: 'Pi Agent',
    canManage: true,
    canSwitchSource: true,
    defaultReleaseUrl: 'https://github.com/earendil-works/pi/releases',
    upstream: {
      kind: 'github-latest',
      repo: 'earendil-works/pi',
      assetNames: {
        'darwin-arm64': 'pi-darwin-arm64.tar.gz',
        'darwin-x64': 'pi-darwin-x64.tar.gz',
      },
    },
  },
  'deepseek-harness': {
    id: 'deepseek-harness',
    group: 'harness',
    displayName: 'DeepSeek Harness (dsh)',
    canManage: false,
    canSwitchSource: false,
    upgradeCommand: 'npm i -g @deepseek-ai/dsh',
    defaultReleaseUrl: 'https://www.npmjs.com/package/@deepseek-ai/dsh',
    upstream: {
      kind: 'npm',
      pkg: '@deepseek-ai/dsh',
      releaseUrl: 'https://www.npmjs.com/package/@deepseek-ai/dsh',
    },
  },
  python: {
    id: 'python',
    group: 'toolchain',
    displayName: 'Python 3',
    canManage: false,
    canSwitchSource: false,
    upgradeCommand: 'brew upgrade python@3',
    defaultReleaseUrl: 'https://www.python.org/downloads/',
    upstream: { kind: 'python-eol' },
  },
  uv: {
    id: 'uv',
    group: 'toolchain',
    displayName: 'uv',
    canManage: false,
    canSwitchSource: false,
    upgradeCommand: 'uv self update || brew upgrade uv',
    defaultReleaseUrl: 'https://github.com/astral-sh/uv/releases',
    upstream: { kind: 'github-latest', repo: 'astral-sh/uv' },
  },
  node: {
    id: 'node',
    group: 'toolchain',
    displayName: 'Node.js',
    canManage: false,
    canSwitchSource: false,
    upgradeCommand: 'brew upgrade node',
    defaultReleaseUrl: 'https://nodejs.org/en/download',
    upstream: { kind: 'node-lts' },
  },
  'cua-driver': {
    id: 'cua-driver',
    group: 'toolchain',
    displayName: 'CUA Driver',
    canManage: false,
    canSwitchSource: false,
    defaultReleaseUrl: 'https://github.com/trycua/cua/releases',
    upstream: {
      kind: 'github-releases-prefix',
      repo: 'trycua/cua',
      tagPrefix: 'cua-driver-rs-v',
    },
  },
  'sherpa-onnx': {
    id: 'sherpa-onnx',
    group: 'toolchain',
    displayName: 'Sherpa-ONNX',
    canManage: false,
    canSwitchSource: false,
    defaultReleaseUrl: 'https://github.com/k2-fsa/sherpa-onnx/releases',
    upstream: { kind: 'github-latest', repo: 'k2-fsa/sherpa-onnx' },
  },
};

type CachedUpstreamEntry = {
  latestVersion?: string;
  releaseUrl?: string;
  checkedAt?: number;
  checkStatus: 'idle' | 'checking' | 'checked' | 'failed';
  checkError?: string;
  dynamicAsset?: {
    version: string;
    url: string;
    sha256?: string;
    integrity?: string;
    downloadBytes: number;
    maxDownloadBytes?: number;
    expandedLimit?: number;
  };
};

type LocalProbeResult = {
  path?: string;
  version?: string;
  source?: ToolRuntimeSource;
};

type VersionStatCacheEntry = {
  mtimeMs: number;
  size: number;
  version?: string;
};

export type RuntimeUpdateServiceOptions = {
  store: Store;
  dataRoot: string;
  managed: RuntimeManager;
  fetchImpl?: typeof fetch;
  isBusy?: () => boolean;
  onChanged?: () => void;
  startScheduler?: boolean;
  ghTokenProvider?: () => Promise<string | undefined>;
  probeLocalTool?: (id: ToolRuntimeId) => Promise<LocalProbeResult>;
  pinnedAssetsOverride?: Readonly<Partial<Record<ManagedRuntime, RuntimeAsset>>>;
  platform?: NodeJS.Platform;
  arch?: string;
  now?: () => number;
};

type StoredPrefsRecord = { id: string; autoCheck?: boolean; autoUpdateManaged?: boolean };
type StoredSourcesRecord = { id: string; sources?: Partial<Record<ManagedRuntime, RuntimeSourcePreference>> };
type StoredCacheRecord = {
  id: string;
  entries?: Partial<Record<ToolRuntimeId, Pick<CachedUpstreamEntry, 'latestVersion' | 'releaseUrl' | 'checkedAt'>>>;
};

function isSourcePreference(value: unknown): value is RuntimeSourcePreference {
  return value === 'auto' || value === 'managed' || value === 'local';
}

function parseSha256Digest(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const match = raw.trim().match(/^sha256:([a-f0-9]{64})$/iu);
  return match?.[1]?.toLowerCase();
}

function parseNpmIntegrity(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return /^(?:sha512|sha256)-[A-Za-z0-9+/=]{43,128}$/u.test(trimmed) ? trimmed : undefined;
}

const MAX_DYNAMIC_DOWNLOAD_BYTES = 512 * 1024 * 1024;
const MAX_DYNAMIC_EXPANDED_BYTES = 1024 * 1024 * 1024;

function isTrustedNpmTarballUrl(raw: unknown, expectedPackage?: string): raw is string {
  if (typeof raw !== 'string') return false;
  try {
    const parsed = new URL(raw);
    if (
      parsed.protocol !== 'https:' ||
      parsed.hostname !== 'registry.npmjs.org' ||
      parsed.port ||
      parsed.username ||
      parsed.password
    ) {
      return false;
    }
    if (expectedPackage) {
      const expectedPrefix = `/${expectedPackage}/-/`;
      if (!parsed.pathname.startsWith(expectedPrefix) || !parsed.pathname.endsWith('.tgz')) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

async function isExecutable(candidate: string): Promise<boolean> {
  try {
    await access(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function createRuntimeUpdateService(options: RuntimeUpdateServiceOptions) {
  const now = options.now ?? (() => Date.now());
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const platformKey = `${platform}-${arch}` as RuntimePlatformKey;
  const pinnedAssets = options.pinnedAssetsOverride ?? resolveManagedRuntimeAssets(platform, arch);
  const versionCache = new Map<string, VersionStatCacheEntry>();
  const upstreamCache = new Map<ToolRuntimeId, CachedUpstreamEntry>();
  const inflightChecks = new Map<ToolRuntimeId, Promise<void>>();
  const pendingApply = new Set<ManagedRuntime>();
  const localInspectionCache = new Map<
    ToolRuntimeId,
    {
      localPath?: string;
      localVersion?: string;
      managedPath?: string;
      managedVersion?: string;
      overridePath?: string;
      overrideVersion?: string;
      probedAt: number;
    }
  >();

  let cachedLoginPaths: Promise<string[]> | undefined;
  let ghTokenCache: { token?: string; expiresAt: number } | undefined;
  let startupTimer: ReturnType<typeof setTimeout> | undefined;
  let periodicTimer: ReturnType<typeof setInterval> | undefined;
  let closed = false;

  // Hydrate persisted upstream check cache so offline restarts retain last-known versions.
  const persistedCache = options.store.get<StoredCacheRecord>(TABLE.settings, CACHE_RECORD_ID);
  if (persistedCache?.entries) {
    for (const id of ALL_TOOL_RUNTIME_IDS) {
      const saved = persistedCache.entries[id];
      if (saved && (saved.latestVersion || saved.checkedAt)) {
        upstreamCache.set(id, {
          latestVersion: saved.latestVersion,
          releaseUrl: saved.releaseUrl,
          checkedAt: saved.checkedAt,
          checkStatus: saved.checkedAt ? 'checked' : 'idle',
        });
      }
    }
  }

  function persistUpstreamCache() {
    const entries: Partial<
      Record<ToolRuntimeId, Pick<CachedUpstreamEntry, 'latestVersion' | 'releaseUrl' | 'checkedAt'>>
    > = {};
    for (const [id, entry] of upstreamCache.entries()) {
      if (entry.latestVersion || entry.checkedAt) {
        entries[id] = {
          ...(entry.latestVersion ? { latestVersion: entry.latestVersion } : {}),
          ...(entry.releaseUrl ? { releaseUrl: entry.releaseUrl } : {}),
          ...(entry.checkedAt ? { checkedAt: entry.checkedAt } : {}),
        };
      }
    }
    options.store.put(TABLE.settings, { id: CACHE_RECORD_ID, entries });
  }

  function getPreferences(): RuntimeUpdatePreferences {
    const stored = options.store.get<StoredPrefsRecord>(TABLE.settings, PREFS_RECORD_ID);
    return {
      autoCheck:
        typeof stored?.autoCheck === 'boolean' ? stored.autoCheck : DEFAULT_RUNTIME_UPDATE_PREFERENCES.autoCheck,
      autoUpdateManaged:
        typeof stored?.autoUpdateManaged === 'boolean'
          ? stored.autoUpdateManaged
          : DEFAULT_RUNTIME_UPDATE_PREFERENCES.autoUpdateManaged,
    };
  }

  function updatePreferences(patch: Partial<RuntimeUpdatePreferences>): RuntimeUpdatePreferences {
    const current = getPreferences();
    const next: RuntimeUpdatePreferences = {
      autoCheck: typeof patch.autoCheck === 'boolean' ? patch.autoCheck : current.autoCheck,
      autoUpdateManaged:
        typeof patch.autoUpdateManaged === 'boolean' ? patch.autoUpdateManaged : current.autoUpdateManaged,
    };
    options.store.put(TABLE.settings, { id: PREFS_RECORD_ID, ...next });
    rescheduleTimers();
    options.onChanged?.();
    return next;
  }

  function getSourcePreferences(): Partial<Record<ManagedRuntime, RuntimeSourcePreference>> {
    const stored = options.store.get<StoredSourcesRecord>(TABLE.settings, SOURCES_RECORD_ID);
    return stored?.sources ?? {};
  }

  function getSourcePreference(kind: ManagedRuntime): RuntimeSourcePreference {
    const pref = getSourcePreferences()[kind];
    return isSourcePreference(pref) ? pref : 'auto';
  }

  async function setSourcePreference(
    kind: ManagedRuntime,
    preference: RuntimeSourcePreference,
  ): Promise<ToolRuntimeSnapshot> {
    if (!isManagedRuntime(kind) || !isSourcePreference(preference)) {
      throw new HostError('INVALID_MODEL_RUNTIME');
    }
    const current = { ...getSourcePreferences(), [kind]: preference };
    options.store.put(TABLE.settings, { id: SOURCES_RECORD_ID, sources: current });
    options.managed.invalidate(kind);
    await inspectSingleLocal(kind, true);
    options.onChanged?.();
    return buildSnapshot(kind);
  }

  async function getSearchPaths(): Promise<string[]> {
    if (!cachedLoginPaths) {
      cachedLoginPaths = loginPaths();
    }
    return cachedLoginPaths;
  }

  async function runVersionCommand(
    id: ToolRuntimeId,
    executable: string,
    args: string[] = ['--version'],
    extraPathDirs: string[] = [],
  ): Promise<string | undefined> {
    let fileStat: { mtimeMs: number; size: number } | undefined;
    try {
      const info = await stat(executable);
      fileStat = { mtimeMs: info.mtimeMs, size: info.size };
      const cached = versionCache.get(executable);
      if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
        return cached.version;
      }
    } catch {
      return undefined;
    }

    let tempDir: string | undefined;
    try {
      const env: Record<string, string> = {
        HOME: homedir(),
        PATH: mergePathEnv([
          dirname(executable),
          ...extraPathDirs,
          '/opt/homebrew/bin',
          '/usr/local/bin',
          '/usr/bin',
          '/bin',
        ]),
      };
      if (id === 'codex') {
        // Isolate CODEX_HOME so probing `--version` never writes into ~/.codex.
        tempDir = await mkdtemp(join(tmpdir(), 'tidehand-codex-ver-'));
        env.CODEX_HOME = tempDir;
      } else if (id === 'antigravity') {
        env.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
      } else if (id === 'opencode') {
        env.OPENCODE_DISABLE_AUTOUPDATE = 'true';
        env.OPENCODE_DISABLE_MODELS_FETCH = '1';
      }
      const { stdout, stderr } = await execute(executable, args, {
        env,
        timeout: id === 'antigravity' || id === 'opencode' ? 12_000 : 5_000,
        maxBuffer: 64 * 1024,
      });
      const combined = `${stdout ?? ''}\n${stderr ?? ''}`.trim();
      const parsed = isManagedRuntime(id) ? parseRuntimeVersionOutput(id, combined) : parseSemverString(combined);
      if (fileStat) {
        versionCache.set(executable, { mtimeMs: fileStat.mtimeMs, size: fileStat.size, version: parsed });
      }
      return parsed;
    } catch {
      return undefined;
    } finally {
      if (tempDir) {
        await rm(tempDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  async function findFirstExecutable(names: string[], extraDirs: string[] = []): Promise<string | undefined> {
    const paths = await getSearchPaths();
    const dirs = [...new Set([...extraDirs, ...paths])];
    for (const dir of dirs) {
      for (const name of names) {
        const candidate = join(dir, name);
        if (await isExecutable(candidate)) return candidate;
      }
    }
    return undefined;
  }

  async function probeSystemTool(id: ToolRuntimeId): Promise<LocalProbeResult> {
    if (options.probeLocalTool) {
      return options.probeLocalTool(id);
    }
    const home = homedir();
    if (isManagedRuntime(id)) {
      const paths = await getSearchPaths();
      const candidates = await localCandidates(id, paths, arch, undefined, platform);
      for (const candidate of candidates) {
        const version = await runVersionCommand(id, candidate);
        if (version) {
          return { path: candidate, version, source: 'local' };
        }
      }
      return {};
    }

    if (id === 'claude') {
      const found = await findFirstExecutable(
        ['claude'],
        [join(home, '.local', 'bin'), join(home, '.claude', 'local')],
      );
      if (!found) return {};
      const version = await runVersionCommand('claude', found);
      return { path: found, version, source: 'local' };
    }

    if (id === 'deepseek-harness') {
      const node = await discoverLocalNodeExecutable({ minVersion: DEEPSEEK_HARNESS_MIN_NODE_VERSION });
      const nodeDir = node.executable ? dirname(node.executable) : undefined;
      const found = await findFirstExecutable(
        ['dsh'],
        [
          ...(nodeDir ? [nodeDir] : []),
          '/opt/homebrew/opt/node@24/bin',
          '/usr/local/opt/node@24/bin',
          join(home, '.npm-global', 'bin'),
          join(home, '.local', 'bin'),
          join(home, '.volta', 'bin'),
          join(home, '.fnm', 'current', 'bin'),
        ],
      );
      if (!found) return {};
      const version = await runVersionCommand('deepseek-harness', found, ['--version'], nodeDir ? [nodeDir] : []);
      return { path: found, version, source: 'local' };
    }

    if (id === 'python') {
      const found = await findFirstExecutable(['python3', 'python']);
      if (!found) return {};
      const version = await runVersionCommand('python', found);
      return { path: found, version, source: 'local' };
    }

    if (id === 'uv') {
      const found = await findFirstExecutable(['uv'], [join(home, '.local', 'bin'), join(home, '.cargo', 'bin')]);
      if (!found) return {};
      const version = await runVersionCommand('uv', found);
      return { path: found, version, source: 'local' };
    }

    if (id === 'node') {
      const found = await findFirstExecutable(['node']);
      if (!found) return {};
      const version = await runVersionCommand('node', found, ['--version']);
      return { path: found, version, source: 'local' };
    }

    if (id === 'cua-driver') {
      const resolved = resolveInstalledCuaDriver(options.dataRoot, {
        version: pinnedCuaDriverAsset(platform, arch)?.version,
      });
      if (!resolved) return {};
      const probed = await runVersionCommand('cua-driver', resolved.binaryPath, ['--version']);
      return {
        path: resolved.binaryPath,
        version: probed ?? resolved.version,
        source: resolved.source === 'managed' ? 'managed' : resolved.source === 'override' ? 'override' : 'local',
      };
    }

    if (id === 'sherpa-onnx') {
      const runtimeDir = join(options.dataRoot, 'dictation-runtimes', 'sherpa-onnx');
      const markerPath = join(runtimeDir, 'installed.json');
      try {
        const raw = JSON.parse(await readFile(markerPath, 'utf8')) as { version?: string; entry?: string };
        const entryPath = typeof raw.entry === 'string' ? join(runtimeDir, raw.entry) : undefined;
        if (entryPath && (await isExecutable(entryPath))) {
          return {
            path: entryPath,
            version: parseSemverString(raw.version) ?? raw.version,
            source: 'managed',
          };
        }
      } catch {
        // Not installed on demand yet.
      }
      return {};
    }

    return {};
  }

  async function inspectSingleLocal(id: ToolRuntimeId, force = false): Promise<void> {
    const existing = localInspectionCache.get(id);
    if (!force && existing && now() - existing.probedAt < 15_000) {
      return;
    }

    const localProbe = await probeSystemTool(id);
    let managedPath: string | undefined;
    let managedVersion: string | undefined;
    if (isManagedRuntime(id)) {
      const activeManaged = await options.managed.readActiveManaged(id);
      if (activeManaged) {
        managedPath = activeManaged.path;
        managedVersion = activeManaged.version;
      }
    }

    localInspectionCache.set(id, {
      localPath: localProbe.source === 'local' ? localProbe.path : undefined,
      localVersion: localProbe.source === 'local' ? localProbe.version : undefined,
      managedPath: managedPath ?? (localProbe.source === 'managed' ? localProbe.path : undefined),
      managedVersion: managedVersion ?? (localProbe.source === 'managed' ? localProbe.version : undefined),
      overridePath: localProbe.source === 'override' ? localProbe.path : undefined,
      overrideVersion: localProbe.source === 'override' ? localProbe.version : undefined,
      probedAt: now(),
    });
  }

  async function inspectLocal(ids: readonly ToolRuntimeId[] = ALL_TOOL_RUNTIME_IDS, force = false): Promise<void> {
    await Promise.all(ids.map((id) => inspectSingleLocal(id, force)));
  }

  async function resolveGhToken(): Promise<string | undefined> {
    if (options.ghTokenProvider) {
      return options.ghTokenProvider();
    }
    if (ghTokenCache && ghTokenCache.expiresAt > now()) {
      return ghTokenCache.token;
    }
    try {
      const paths = await getSearchPaths();
      const ghBin = await findFirstExecutable(['gh'], paths);
      if (!ghBin) {
        ghTokenCache = { token: undefined, expiresAt: now() + GH_TOKEN_TTL_MS };
        return undefined;
      }
      const { stdout } = await execute(ghBin, ['auth', 'token'], {
        timeout: 2_500,
        maxBuffer: 16 * 1024,
      });
      const token = stdout.trim() || undefined;
      ghTokenCache = { token, expiresAt: now() + GH_TOKEN_TTL_MS };
      return token;
    } catch {
      ghTokenCache = { token: undefined, expiresAt: now() + GH_TOKEN_TTL_MS };
      return undefined;
    }
  }

  function getFetch(): typeof fetch {
    return options.fetchImpl ?? getModelNetworkFetch();
  }

  async function fetchGitHubJson(url: string, signal: AbortSignal): Promise<unknown> {
    const fetchFn = getFetch();
    const token = await resolveGhToken();
    const baseHeaders: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'TideHand-Desktop',
    };
    const headers = token ? { ...baseHeaders, Authorization: `Bearer ${token}` } : baseHeaders;
    let res = await fetchFn(url, { headers, signal });
    if (token && (res.status === 401 || res.status === 403)) {
      // Invalidate expired or unauthorized token and retry once anonymously.
      ghTokenCache = { token: undefined, expiresAt: now() + GH_TOKEN_TTL_MS };
      await res.body?.cancel().catch(() => {});
      res = await fetchFn(url, { headers: baseHeaders, signal });
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`HTTP_${res.status}`);
    }
    return res.json();
  }

  async function fetchUpstreamFor(id: ToolRuntimeId): Promise<{
    latestVersion: string;
    releaseUrl: string;
    dynamicAsset?: CachedUpstreamEntry['dynamicAsset'];
  }> {
    const meta = TOOL_METADATA[id];
    const upstream = meta.upstream;
    const signal = AbortSignal.timeout(UPSTREAM_TIMEOUT_MS);
    const fetchFn = getFetch();

    if (upstream.kind === 'github-latest') {
      const data = (await fetchGitHubJson(`https://api.github.com/repos/${upstream.repo}/releases/latest`, signal)) as {
        tag_name?: string;
        html_url?: string;
        assets?: Array<{ name?: string; browser_download_url?: string; size?: number; digest?: string }>;
      };
      const latestVersion = parseSemverString(data.tag_name);
      if (!latestVersion) throw new Error('UNPARSEABLE_VERSION');
      let dynamicAsset: CachedUpstreamEntry['dynamicAsset'];
      const targetAssetName = upstream.assetNames?.[platformKey];
      if (targetAssetName && Array.isArray(data.assets)) {
        const matched = data.assets.find((item) => item.name === targetAssetName);
        const sha256 = parseSha256Digest(matched?.digest);
        if (matched?.browser_download_url && sha256) {
          dynamicAsset = {
            version: latestVersion,
            url: matched.browser_download_url,
            sha256,
            downloadBytes: typeof matched.size === 'number' && matched.size > 0 ? matched.size : 250_000_000,
          };
        }
      }
      return {
        latestVersion,
        releaseUrl: typeof data.html_url === 'string' ? data.html_url : meta.defaultReleaseUrl,
        dynamicAsset,
      };
    }

    if (upstream.kind === 'github-releases-prefix') {
      const prefix = upstream.tagPrefix;
      const stableSuffixRe = /^\d+\.\d+\.\d+$/u;
      type GhRelease = { tag_name?: string; html_url?: string; draft?: boolean; prerelease?: boolean };
      const isMatchingStableTag = (rel: GhRelease): boolean => {
        if (rel.draft || typeof rel.tag_name !== 'string' || !rel.tag_name.startsWith(prefix)) return false;
        return stableSuffixRe.test(rel.tag_name.slice(prefix.length));
      };
      const isBetterCandidate = (next: GhRelease, best: GhRelease | undefined): boolean => {
        if (!best) return true;
        const cmp = compareSemver(next.tag_name, best.tag_name);
        if (cmp !== undefined && cmp !== 0) return cmp > 0;
        return !next.prerelease && Boolean(best.prerelease);
      };
      let best: GhRelease | undefined;
      for (let page = 1; page <= 2; page += 1) {
        const list = (await fetchGitHubJson(
          `https://api.github.com/repos/${upstream.repo}/releases?per_page=100&page=${page}`,
          signal,
        )) as GhRelease[];
        if (!Array.isArray(list) || list.length === 0) break;
        for (const rel of list) {
          if (!isMatchingStableTag(rel)) continue;
          if (isBetterCandidate(rel, best)) {
            best = rel;
          }
        }
        if (best || list.length < 100) break;
      }
      const latestVersion = parseSemverString(best?.tag_name);
      if (!latestVersion) throw new Error('UNPARSEABLE_VERSION');
      return {
        latestVersion,
        releaseUrl: typeof best?.html_url === 'string' ? best.html_url : meta.defaultReleaseUrl,
      };
    }

    if (upstream.kind === 'npm') {
      const encoded = encodeURIComponent(upstream.pkg).replace(/^%40/u, '@');
      const res = await fetchFn(`https://registry.npmjs.org/${encoded}/latest`, {
        headers: { Accept: 'application/json', 'User-Agent': 'TideHand-Desktop' },
        signal,
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`HTTP_${res.status}`);
      }
      const data = (await res.json()) as { version?: string };
      const latestVersion = parseSemverString(data.version);
      if (!latestVersion) throw new Error('UNPARSEABLE_VERSION');

      let dynamicAsset: CachedUpstreamEntry['dynamicAsset'];
      const platformPkg = upstream.platformPackages?.[platformKey];
      if (platformPkg) {
        try {
          const encodedPlatform = encodeURIComponent(platformPkg).replace(/^%40/u, '@');
          const pkgRes = await fetchFn(
            `https://registry.npmjs.org/${encodedPlatform}/${encodeURIComponent(latestVersion)}`,
            {
              headers: { Accept: 'application/json', 'User-Agent': 'TideHand-Desktop' },
              signal,
            },
          );
          if (pkgRes.ok) {
            const pkgData = (await pkgRes.json()) as {
              dist?: { tarball?: string; integrity?: string; unpackedSize?: number };
            };
            const tarball = pkgData.dist?.tarball;
            const integrity = parseNpmIntegrity(pkgData.dist?.integrity);
            const unpackedSize =
              typeof pkgData.dist?.unpackedSize === 'number' &&
              Number.isFinite(pkgData.dist.unpackedSize) &&
              pkgData.dist.unpackedSize > 0
                ? pkgData.dist.unpackedSize
                : undefined;
            if (isTrustedNpmTarballUrl(tarball, platformPkg) && integrity) {
              const pinnedForId = isManagedRuntime(id) ? pinnedAssets?.[id] : undefined;
              const baseDownload = pinnedForId?.downloadBytes ?? 140_000_000;
              const maxDownloadBytes = Math.min(
                MAX_DYNAMIC_DOWNLOAD_BYTES,
                Math.max(220_000_000, baseDownload * 2, unpackedSize ? Math.ceil(unpackedSize * 1.1) : 0),
              );
              const expandedLimit = unpackedSize
                ? Math.min(
                    MAX_DYNAMIC_EXPANDED_BYTES,
                    Math.max(pinnedForId?.expandedLimit ?? 280_000_000, Math.ceil(unpackedSize * 1.35)),
                  )
                : undefined;
              dynamicAsset = {
                version: latestVersion,
                url: tarball,
                integrity,
                downloadBytes: baseDownload,
                maxDownloadBytes,
                ...(expandedLimit ? { expandedLimit } : {}),
              };
            }
          } else {
            await pkgRes.body?.cancel().catch(() => {});
          }
        } catch {
          // Keep version check healthy even if the platform tarball lookup transiently fails.
        }
      }

      return { latestVersion, releaseUrl: upstream.releaseUrl, ...(dynamicAsset ? { dynamicAsset } : {}) };
    }

    if (upstream.kind === 'python-eol') {
      const res = await fetchFn('https://endoflife.date/api/python.json', {
        headers: { Accept: 'application/json', 'User-Agent': 'TideHand-Desktop' },
        signal,
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`HTTP_${res.status}`);
      }
      const rows = (await res.json()) as Array<{ cycle?: string; latest?: string }>;
      const stable = Array.isArray(rows) ? rows.find((row) => parseSemverString(row.latest)) : undefined;
      const latestVersion = parseSemverString(stable?.latest);
      if (!latestVersion) throw new Error('UNPARSEABLE_VERSION');
      return { latestVersion, releaseUrl: meta.defaultReleaseUrl };
    }

    // Node.js LTS
    const res = await fetchFn('https://nodejs.org/dist/index.json', {
      headers: { Accept: 'application/json', 'User-Agent': 'TideHand-Desktop' },
      signal,
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`HTTP_${res.status}`);
    }
    const rows = (await res.json()) as Array<{ version?: string; lts?: string | false }>;
    const lts = Array.isArray(rows) ? rows.find((row) => typeof row.lts === 'string' && row.lts.length > 0) : undefined;
    const latestVersion = parseSemverString(lts?.version);
    if (!latestVersion) throw new Error('UNPARSEABLE_VERSION');
    return { latestVersion, releaseUrl: meta.defaultReleaseUrl };
  }

  async function checkSingleUpstream(id: ToolRuntimeId): Promise<void> {
    const existingFlight = inflightChecks.get(id);
    if (existingFlight) return existingFlight;

    const prev = upstreamCache.get(id);
    upstreamCache.set(id, {
      ...prev,
      checkStatus: 'checking',
      checkError: undefined,
    });

    const promise = (async () => {
      try {
        const result = await fetchUpstreamFor(id);
        upstreamCache.set(id, {
          latestVersion: result.latestVersion,
          releaseUrl: result.releaseUrl,
          checkedAt: now(),
          checkStatus: 'checked',
          checkError: undefined,
          dynamicAsset: result.dynamicAsset,
        });
        persistUpstreamCache();
      } catch (error) {
        // Preserve last-known latestVersion & checkedAt on offline/transient failure.
        const current = upstreamCache.get(id);
        upstreamCache.set(id, {
          latestVersion: current?.latestVersion ?? prev?.latestVersion,
          releaseUrl: current?.releaseUrl ?? prev?.releaseUrl,
          checkedAt: current?.checkedAt ?? prev?.checkedAt,
          dynamicAsset: current?.dynamicAsset ?? prev?.dynamicAsset,
          checkStatus: 'failed',
          checkError: error instanceof Error ? error.message : 'CHECK_FAILED',
        });
      } finally {
        inflightChecks.delete(id);
      }
    })();

    inflightChecks.set(id, promise);
    return promise;
  }

  async function checkUpdates(ids: readonly ToolRuntimeId[] = ALL_TOOL_RUNTIME_IDS): Promise<void> {
    await Promise.all(ids.map((id) => checkSingleUpstream(id)));
    options.onChanged?.();
  }

  function buildSnapshot(id: ToolRuntimeId): ToolRuntimeSnapshot {
    const meta = TOOL_METADATA[id];
    const local = localInspectionCache.get(id);
    const upstream = upstreamCache.get(id);
    const managedKind = isManagedRuntime(id) ? id : undefined;
    const pinnedAsset = managedKind ? pinnedAssets?.[managedKind] : undefined;
    const pinnedVersion =
      pinnedAsset?.version ?? (id === 'cua-driver' ? pinnedCuaDriverAsset(platform, arch)?.version : undefined);
    const sourcePreference = managedKind ? getSourcePreference(managedKind) : undefined;
    const liveStatus: RuntimeStatus | undefined = managedKind ? options.managed.status(managedKind) : undefined;

    let source: ToolRuntimeSource = 'missing';
    let installedVersion: string | undefined;
    let executablePath: string | undefined;

    if (local?.overridePath) {
      source = 'override';
      installedVersion = local.overrideVersion;
      executablePath = local.overridePath;
    } else if (managedKind) {
      const preferLocal = sourcePreference === 'local';
      const preferManaged = sourcePreference === 'managed';
      if (preferLocal && local?.localPath) {
        source = 'local';
        installedVersion = local.localVersion;
        executablePath = local.localPath;
      } else if (preferManaged && local?.managedPath) {
        source = 'managed';
        installedVersion = local.managedVersion;
        executablePath = local.managedPath;
      } else if (local?.managedPath) {
        source = 'managed';
        installedVersion = local.managedVersion;
        executablePath = local.managedPath;
      } else if (local?.localPath) {
        source = 'local';
        installedVersion = local.localVersion;
        executablePath = local.localPath;
      }
    } else if (local?.managedPath) {
      source = 'managed';
      installedVersion = local.managedVersion;
      executablePath = local.managedPath;
    } else if (local?.localPath) {
      source = 'local';
      installedVersion = local.localVersion;
      executablePath = local.localPath;
    }

    const latestVersion = upstream?.latestVersion;
    const versionCmp = installedVersion && latestVersion ? compareSemver(installedVersion, latestVersion) : undefined;
    const updateAvailable = versionCmp === -1;

    let phase: ToolRuntimeSnapshot['phase'] = liveStatus?.phase ?? (source !== 'missing' ? 'ready' : 'idle');
    if (managedKind && pendingApply.has(managedKind)) {
      phase = 'pending_apply';
    } else if (phase === 'idle' && source !== 'missing') {
      phase = 'ready';
    }

    const canRestorePinned = Boolean(
      managedKind &&
        pinnedVersion &&
        (source === 'missing' || !local?.managedVersion || compareSemver(local.managedVersion, pinnedVersion) !== 0),
    );

    return {
      id,
      group: meta.group,
      displayName: meta.displayName,
      ...(installedVersion ? { installedVersion } : {}),
      ...(latestVersion ? { latestVersion } : {}),
      ...(pinnedVersion ? { pinnedVersion } : {}),
      ...(managedKind ? { minSupportedVersion: MIN_SUPPORTED_RUNTIME_VERSIONS[managedKind] } : {}),
      source,
      ...(sourcePreference ? { sourcePreference } : {}),
      ...(executablePath ? { executablePath } : {}),
      ...(local?.managedPath ? { managedPath: local.managedPath } : {}),
      ...(local?.localPath ? { localPath: local.localPath } : {}),
      ...(local?.managedVersion ? { managedVersion: local.managedVersion } : {}),
      ...(local?.localVersion ? { localVersion: local.localVersion } : {}),
      updateAvailable,
      checkStatus: upstream?.checkStatus ?? 'idle',
      ...(upstream?.checkedAt ? { checkedAt: upstream.checkedAt } : {}),
      ...(upstream?.checkError ? { checkError: upstream.checkError } : {}),
      phase,
      ...(liveStatus?.received !== undefined ? { received: liveStatus.received } : {}),
      ...(liveStatus?.total !== undefined ? { total: liveStatus.total } : {}),
      ...(liveStatus?.error ? { error: liveStatus.error } : {}),
      releaseUrl: upstream?.releaseUrl ?? meta.defaultReleaseUrl,
      ...(meta.upgradeCommand ? { upgradeCommand: meta.upgradeCommand } : {}),
      canManage: meta.canManage && Boolean(pinnedAsset),
      canSwitchSource: meta.canSwitchSource,
      canRestorePinned,
    };
  }

  async function inventory(input?: { checkUpdates?: boolean; ids?: ToolRuntimeId[]; force?: boolean }): Promise<{
    tools: ToolRuntimeSnapshot[];
    preferences: RuntimeUpdatePreferences;
    checkedAt?: number;
    updatesAvailableCount: number;
  }> {
    const requested =
      Array.isArray(input?.ids) && input.ids.length > 0 ? input.ids.filter(isToolRuntimeId) : [...ALL_TOOL_RUNTIME_IDS];
    const targetIds = requested.length > 0 ? requested : [...ALL_TOOL_RUNTIME_IDS];

    await inspectLocal(targetIds, Boolean(input?.force));
    if (input?.checkUpdates) {
      await checkUpdates(targetIds);
    }

    const tools = targetIds.map((id) => buildSnapshot(id));
    let latestCheckedAt: number | undefined;
    let updatesAvailableCount = 0;
    for (const tool of tools) {
      if (tool.updateAvailable) updatesAvailableCount += 1;
      if (tool.checkedAt && (!latestCheckedAt || tool.checkedAt > latestCheckedAt)) {
        latestCheckedAt = tool.checkedAt;
      }
    }

    return {
      tools,
      preferences: getPreferences(),
      ...(latestCheckedAt ? { checkedAt: latestCheckedAt } : {}),
      updatesAvailableCount,
    };
  }

  function buildDynamicRuntimeAsset(
    pinned: RuntimeAsset,
    dynamic: NonNullable<CachedUpstreamEntry['dynamicAsset']>,
  ): RuntimeAsset | undefined {
    if (!dynamic.sha256 && !dynamic.integrity) return undefined;
    return {
      ...pinned,
      version: dynamic.version,
      url: dynamic.url,
      sha256: dynamic.sha256 ?? '',
      ...(dynamic.integrity ? { integrity: dynamic.integrity } : {}),
      downloadBytes: dynamic.downloadBytes,
      ...(dynamic.maxDownloadBytes ? { maxDownloadBytes: dynamic.maxDownloadBytes } : {}),
      ...(dynamic.expandedLimit ? { expandedLimit: dynamic.expandedLimit } : {}),
      // Dynamic upstream releases are verified by archive digest (SHA-256 or SHA-512 SRI)
      // + codesign/TeamID + live protocol handshake.
      executables: {},
    };
  }

  /**
   * Resolves a verified upstream runtime asset strictly newer than the pinned baseline
   * within a short bounded timeout for latest-first initial installs. Never throws so
   * callers cleanly fall back to the pinned baseline when offline or rate-limited.
   */
  async function resolveLatestManagedAsset(
    id: ManagedRuntime,
    signal?: AbortSignal,
    timeoutMs = 4_000,
  ): Promise<RuntimeAsset | undefined> {
    if (signal?.aborted) return undefined;
    const pinned = pinnedAssets?.[id];
    if (!pinned) return undefined;

    const existing = upstreamCache.get(id);
    if (!existing?.dynamicAsset) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      try {
        const timeoutPromise = new Promise<'timeout'>((resolve) => {
          timer = setTimeout(() => resolve('timeout'), timeoutMs);
          timer.unref?.();
        });
        const abortPromise = signal
          ? new Promise<'aborted'>((resolve) => {
              if (signal.aborted) {
                resolve('aborted');
                return;
              }
              onAbort = () => resolve('aborted');
              signal.addEventListener('abort', onAbort, { once: true });
            })
          : undefined;
        await Promise.race([
          checkSingleUpstream(id).then(() => 'done' as const),
          timeoutPromise,
          ...(abortPromise ? [abortPromise] : []),
        ]);
      } catch {
        // Ignore upstream probe failures; caller falls back to pinned baseline.
      } finally {
        if (timer) clearTimeout(timer);
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      }
    }

    if (signal?.aborted) return undefined;
    const dynamic = upstreamCache.get(id)?.dynamicAsset;
    if (!dynamic || compareSemver(pinned.version, dynamic.version) !== -1) {
      return undefined;
    }
    return buildDynamicRuntimeAsset(pinned, dynamic);
  }

  async function updateRuntime(id: ManagedRuntime, mode: 'latest' | 'pinned' = 'latest'): Promise<ToolRuntimeSnapshot> {
    if (!isManagedRuntime(id)) throw new HostError('INVALID_MODEL_RUNTIME');
    const pinned = pinnedAssets?.[id];
    if (!pinned) throw new HostError('MODEL_RUNTIME_PLATFORM_UNSUPPORTED');

    if (options.isBusy?.()) {
      pendingApply.add(id);
      options.onChanged?.();
      return buildSnapshot(id);
    }
    pendingApply.delete(id);

    if (mode === 'pinned') {
      await options.managed.restorePinned(id);
      await inspectSingleLocal(id, true);
      options.onChanged?.();
      return buildSnapshot(id);
    }

    // Ensure we have fresh upstream metadata (including dynamicAsset) before attempting a 'latest' install.
    if (!upstreamCache.get(id)?.checkedAt || !upstreamCache.get(id)?.dynamicAsset) {
      await checkSingleUpstream(id);
    }
    const upstream = upstreamCache.get(id);
    const dynamic = upstream?.dynamicAsset;
    const dynamicRuntimeAsset = dynamic ? buildDynamicRuntimeAsset(pinned, dynamic) : undefined;
    if (dynamicRuntimeAsset && compareSemver(pinned.version, dynamicRuntimeAsset.version) === -1) {
      await options.managed.installSpecificAsset(id, dynamicRuntimeAsset);
      await inspectSingleLocal(id, true);
      options.onChanged?.();
      return buildSnapshot(id);
    }

    // Install or upgrade to the pinned manifest release when managed copy is missing or older.
    const activeManaged = await options.managed.readActiveManaged(id);
    if (!activeManaged || compareSemver(activeManaged.version, pinned.version) === -1) {
      await options.managed.restorePinned(id);
      await inspectSingleLocal(id, true);
      options.onChanged?.();
      return buildSnapshot(id);
    }

    // Already on pinned version and upstream has no verified downloadable digest.
    if (upstream?.latestVersion && compareSemver(activeManaged.version, upstream.latestVersion) === -1) {
      throw new HostError('MODEL_RUNTIME_UPDATE_UNVERIFIED');
    }

    await inspectSingleLocal(id, true);
    return buildSnapshot(id);
  }

  async function updateAllRuntimes(): Promise<{
    updated: ManagedRuntime[];
    skipped: ManagedRuntime[];
    failed: Array<{ id: ManagedRuntime; error: string }>;
  }> {
    const managedIds: ManagedRuntime[] = ['codex', 'antigravity', 'opencode', 'pi'];
    const updated: ManagedRuntime[] = [];
    const skipped: ManagedRuntime[] = [];
    const failed: Array<{ id: ManagedRuntime; error: string }> = [];

    await inspectLocal(managedIds, true);
    for (const id of managedIds) {
      const snap = buildSnapshot(id);
      if (!snap.canManage || snap.source !== 'managed' || !snap.updateAvailable) {
        skipped.push(id);
        continue;
      }
      if (options.isBusy?.()) {
        pendingApply.add(id);
        skipped.push(id);
        continue;
      }
      try {
        await updateRuntime(id, 'latest');
        updated.push(id);
      } catch (error) {
        failed.push({ id, error: error instanceof HostError ? error.code : 'MODEL_RUNTIME_SETUP_FAILED' });
      }
    }
    options.onChanged?.();
    return { updated, skipped, failed };
  }

  async function runScheduledCheck() {
    if (closed) return;
    const prefs = getPreferences();
    if (!prefs.autoCheck) return;
    await inspectLocal(ALL_TOOL_RUNTIME_IDS, false);
    await checkUpdates(ALL_TOOL_RUNTIME_IDS);
    if (prefs.autoUpdateManaged && !options.isBusy?.()) {
      await updateAllRuntimes().catch(() => {});
    }
  }

  function clearTimers() {
    if (startupTimer) {
      clearTimeout(startupTimer);
      startupTimer = undefined;
    }
    if (periodicTimer) {
      clearInterval(periodicTimer);
      periodicTimer = undefined;
    }
  }

  function rescheduleTimers() {
    clearTimers();
    if (closed || options.startScheduler === false) return;
    const prefs = getPreferences();
    if (!prefs.autoCheck) return;
    startupTimer = setTimeout(() => {
      startupTimer = undefined;
      void runScheduledCheck().catch(() => {});
    }, STARTUP_CHECK_DELAY_MS);
    startupTimer.unref?.();

    periodicTimer = setInterval(() => {
      void runScheduledCheck().catch(() => {});
    }, PERIODIC_CHECK_INTERVAL_MS);
    periodicTimer.unref?.();
  }

  rescheduleTimers();

  return {
    inventory,
    inspectLocal,
    checkUpdates,
    getPreferences,
    updatePreferences,
    getSourcePreference,
    setSourcePreference,
    updateRuntime,
    updateAllRuntimes,
    resolveLatestManagedAsset,
    close() {
      closed = true;
      clearTimers();
    },
  };
}

export type RuntimeUpdateService = ReturnType<typeof createRuntimeUpdateService>;
