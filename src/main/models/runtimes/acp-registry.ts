import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, chmod, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, normalize, relative, resolve } from 'node:path';
import { unzipSync } from 'fflate';
import * as tar from 'tar';
import { HostError, type Data } from '../../../shared/host';
import { discoverLocalCli } from '../acp-bridge';
import { getModelNetworkFetch } from '../proxy-env';
import { record, str, type Connection } from '../types';

export const ACP_REGISTRY_URL = 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json';
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 12_000;
const MAX_ARCHIVE_BYTES = 250 * 1024 * 1024;
const MAX_EXTRACTED_FILES = 2_000;

export type AcpRegistryPlatformKey =
  | 'darwin-aarch64'
  | 'darwin-x86_64'
  | 'linux-x86_64'
  | 'linux-aarch64'
  | 'windows-x86_64';

export type AcpBinaryDistribution = {
  archive: string;
  cmd: string;
  args?: string[];
  sha256?: string;
};

export type AcpPackageDistribution = {
  package: string;
  args?: string[];
};

export type RawAcpRegistryAgent = {
  id: string;
  name: string;
  version: string;
  description: string;
  repository?: string;
  icon?: string;
  distribution: {
    binary?: Partial<Record<AcpRegistryPlatformKey, AcpBinaryDistribution>>;
    npx?: AcpPackageDistribution;
    uvx?: AcpPackageDistribution;
  };
};

export type AcpRegistryDistributionKind = 'binary' | 'npx' | 'uvx' | 'unsupported';

export type AcpRegistryAgentView = {
  id: string;
  name: string;
  version: string;
  description: string;
  repository?: string;
  distributionKind: AcpRegistryDistributionKind;
  canOneClickInstall: boolean;
  prerequisite: 'none' | 'node' | 'uv';
  prerequisiteReady: boolean;
  installHint?: string;
  builtinSupported: boolean;
  installed: boolean;
  installedExecutable?: string;
  connectionId?: string;
};

export type AcpRegistryListResult = {
  agents: AcpRegistryAgentView[];
  source: 'live' | 'cache' | 'fallback';
  fetchedAt?: number;
  error?: string;
};

export type InstalledAcpAgent = {
  agent: RawAcpRegistryAgent;
  command: string;
  args: string[];
  distributionKind: Exclude<AcpRegistryDistributionKind, 'unsupported'>;
};

const BUILTIN_AGENT_IDS = new Set(['claude-acp', 'codex-acp', 'opencode', 'antigravity-acp', 'pi-acp']);

/**
 * Curated offline fallback catalog mirroring official ACP Registry entries
 * so users can browse and connect top ACP agents even without registry CDN access.
 */
export const FALLBACK_ACP_REGISTRY_AGENTS: readonly RawAcpRegistryAgent[] = [
  {
    id: 'gemini',
    name: 'Gemini CLI',
    version: 'latest',
    description: 'Google Gemini CLI coding agent with native Agent Client Protocol support.',
    repository: 'https://github.com/google-gemini/gemini-cli',
    distribution: { npx: { package: '@google/gemini-cli', args: ['--experimental-acp'] } },
  },
  {
    id: 'kimi-code',
    name: 'Kimi Code',
    version: 'latest',
    description: 'Moonshot AI Kimi coding agent over ACP.',
    repository: 'https://github.com/MoonshotAI/kimi-cli',
    distribution: { uvx: { package: 'kimi-cli', args: ['--acp'] } },
  },
  {
    id: 'qwen-code',
    name: 'Qwen Code',
    version: 'latest',
    description: 'Alibaba Qwen coding agent speaking ACP over stdio.',
    repository: 'https://github.com/QwenLM/qwen-code',
    distribution: { npx: { package: '@qwen-code/qwen-code', args: ['--acp'] } },
  },
  {
    id: 'cline',
    name: 'Cline',
    version: 'latest',
    description: 'Autonomous coding agent supporting Agent Client Protocol.',
    repository: 'https://github.com/cline/cline',
    distribution: { npx: { package: 'cline', args: ['--acp'] } },
  },
  {
    id: 'goose',
    name: 'Goose',
    version: 'latest',
    description: 'Open-source extensible AI agent with native `goose acp` mode.',
    repository: 'https://github.com/block/goose',
    distribution: { npx: { package: 'goose-acp', args: [] } },
  },
  {
    id: 'mistral-vibe',
    name: 'Mistral Vibe',
    version: 'latest',
    description: 'Mistral AI terminal coding agent supporting ACP.',
    repository: 'https://github.com/mistralai/mistral-vibe',
    distribution: { uvx: { package: 'mistral-vibe', args: ['--acp'] } },
  },
  {
    id: 'github-copilot-cli',
    name: 'GitHub Copilot CLI',
    version: 'latest',
    description: 'GitHub Copilot CLI agent exposing ACP over stdio.',
    repository: 'https://github.com/github/copilot-cli',
    distribution: { npx: { package: '@github/copilot', args: ['--acp'] } },
  },
  {
    id: 'glm-acp-agent',
    name: 'GLM ACP Agent',
    version: 'latest',
    description: 'Zhipu GLM coding agent speaking Agent Client Protocol.',
    repository: 'https://github.com/agentclientprotocol/registry',
    distribution: { npx: { package: 'glm-acp-agent', args: [] } },
  },
];

export function resolveAcpPlatformKey(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): AcpRegistryPlatformKey | undefined {
  if (platform === 'darwin' && arch === 'arm64') return 'darwin-aarch64';
  if (platform === 'darwin' && arch === 'x64') return 'darwin-x86_64';
  if (platform === 'linux' && arch === 'x64') return 'linux-x86_64';
  if (platform === 'linux' && arch === 'arm64') return 'linux-aarch64';
  if (platform === 'win32' && arch === 'x64') return 'windows-x86_64';
  return undefined;
}

function validateHttpsUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new HostError('MODEL_RUNTIME_DOWNLOAD_FAILED');
  }
  if (parsed.protocol !== 'https:') {
    throw new HostError('MODEL_RUNTIME_DOWNLOAD_FAILED');
  }
  return parsed.toString();
}

function parseBinaryDist(raw: unknown): AcpBinaryDistribution | undefined {
  const obj = record(raw);
  const archive = str(obj.archive);
  const cmd = str(obj.cmd);
  if (!archive || !cmd) return undefined;
  const args = Array.isArray(obj.args) ? obj.args.filter((v): v is string => typeof v === 'string') : undefined;
  const sha256 = str(obj.sha256)?.toLowerCase();
  return {
    archive,
    cmd,
    ...(args && args.length > 0 ? { args } : {}),
    ...(sha256 && /^[a-f0-9]{64}$/u.test(sha256) ? { sha256 } : {}),
  };
}

function parsePackageDist(raw: unknown): AcpPackageDistribution | undefined {
  const obj = record(raw);
  const pkg = str(obj.package);
  if (!pkg || pkg.length > 256 || /[\s\u0000-\u001f]/u.test(pkg)) return undefined;
  const args = Array.isArray(obj.args) ? obj.args.filter((v): v is string => typeof v === 'string') : undefined;
  return {
    package: pkg,
    ...(args && args.length > 0 ? { args } : {}),
  };
}

export function parseAcpRegistryPayload(raw: unknown): RawAcpRegistryAgent[] {
  const root = record(raw);
  const list = Array.isArray(root.agents) ? root.agents : Array.isArray(raw) ? raw : [];
  const agents: RawAcpRegistryAgent[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    const obj = record(item);
    const id = str(obj.id)?.trim();
    const name = str(obj.name)?.trim();
    if (!id || !name || !/^[a-z0-9._-]+$/iu.test(id) || seen.has(id)) continue;
    const dist = record(obj.distribution);
    const rawBinary = record(dist.binary);
    const binary: Partial<Record<AcpRegistryPlatformKey, AcpBinaryDistribution>> = {};
    for (const key of ['darwin-aarch64', 'darwin-x86_64', 'linux-x86_64', 'linux-aarch64', 'windows-x86_64'] as const) {
      const parsed = parseBinaryDist(rawBinary[key]);
      if (parsed) binary[key] = parsed;
    }
    const npx = parsePackageDist(dist.npx);
    const uvx = parsePackageDist(dist.uvx);
    if (Object.keys(binary).length === 0 && !npx && !uvx) continue;

    seen.add(id);
    agents.push({
      id,
      name,
      version: str(obj.version)?.trim() ?? 'latest',
      description: str(obj.description)?.trim() ?? '',
      ...(str(obj.repository) ? { repository: str(obj.repository) } : {}),
      ...(str(obj.icon) ? { icon: str(obj.icon) } : {}),
      distribution: {
        ...(Object.keys(binary).length > 0 ? { binary } : {}),
        ...(npx ? { npx } : {}),
        ...(uvx ? { uvx } : {}),
      },
    });
  }
  return agents;
}

function safeJoinWithin(root: string, entryPath: string): string {
  const cleaned = normalize(entryPath).replace(/^[\\/]+/u, '');
  if (!cleaned || cleaned === '.' || cleaned.startsWith('..') || isAbsolute(cleaned)) {
    throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED');
  }
  const target = resolve(root, cleaned);
  const rel = relative(root, target);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED');
  }
  return target;
}

async function extractArchiveSafely(archiveBytes: Uint8Array, archiveUrl: string, destDir: string): Promise<void> {
  const lower = archiveUrl.split('?', 1)[0].toLowerCase();
  if (lower.endsWith('.zip')) {
    const entries = unzipSync(archiveBytes);
    const names = Object.keys(entries);
    if (names.length > MAX_EXTRACTED_FILES) {
      throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED');
    }
    for (const name of names) {
      if (name.endsWith('/')) {
        const dirPath = safeJoinWithin(destDir, name.slice(0, -1));
        await mkdir(dirPath, { recursive: true, mode: 0o700 });
        continue;
      }
      const outPath = safeJoinWithin(destDir, name);
      await mkdir(dirname(outPath), { recursive: true, mode: 0o700 });
      await writeFile(outPath, entries[name]);
    }
    return;
  }

  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) {
    const tmpArchive = join(destDir, '.download.tar.gz');
    await writeFile(tmpArchive, archiveBytes, { mode: 0o600 });
    try {
      let count = 0;
      await tar.extract({
        file: tmpArchive,
        cwd: destDir,
        strict: true,
        preservePaths: false,
        filter: (path, entry) => {
          count += 1;
          if (count > MAX_EXTRACTED_FILES) {
            throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED');
          }
          const entryType = (entry as { type?: string }).type;
          if (entryType === 'SymbolicLink' || entryType === 'Link') {
            return false;
          }
          safeJoinWithin(destDir, path);
          return true;
        },
      });
    } finally {
      await rm(tmpArchive, { force: true }).catch(() => {});
    }
    return;
  }

  // Raw single-file binary archive.
  const base = lower.split('/').pop() || 'agent-bin';
  const outPath = safeJoinWithin(destDir, base);
  await writeFile(outPath, archiveBytes, { mode: 0o755 });
}

export type AcpRegistryServiceOptions = {
  runtimeRoot: string;
  dataRoot: string;
  fetchImpl?: typeof fetch;
  platform?: NodeJS.Platform;
  arch?: string;
  now?: () => number;
  discoverCli?: (name: string) => Promise<string | undefined>;
};

type CachedRegistryFile = {
  fetchedAt: number;
  agents: RawAcpRegistryAgent[];
};

export function createAcpRegistryService(options: AcpRegistryServiceOptions) {
  const platformKey = resolveAcpPlatformKey(options.platform, options.arch);
  const cachePath = join(options.dataRoot, 'acp-registry-cache.json');
  const installRoot = join(options.runtimeRoot, 'acp-registry');
  const now = options.now ?? (() => Date.now());
  const discover =
    options.discoverCli ??
    ((name: string) => {
      const home = homedir();
      return discoverLocalCli(name, [
        '/opt/homebrew/bin/' + name,
        '/usr/local/bin/' + name,
        join(home, '.local', 'bin', name),
        join(home, '.cargo', 'bin', name),
        join(home, '.volta', 'bin', name),
      ]);
    });

  let memoryCache: CachedRegistryFile | undefined;

  async function readDiskCache(): Promise<CachedRegistryFile | undefined> {
    if (memoryCache) return memoryCache;
    try {
      const raw = JSON.parse(await readFile(cachePath, 'utf8')) as Data;
      const fetchedAt = typeof raw.fetchedAt === 'number' ? raw.fetchedAt : 0;
      const agents = parseAcpRegistryPayload(raw.agents);
      if (fetchedAt > 0 && agents.length > 0) {
        memoryCache = { fetchedAt, agents };
        return memoryCache;
      }
    } catch {
      // Cache absent or unreadable.
    }
    return undefined;
  }

  async function writeDiskCache(entry: CachedRegistryFile): Promise<void> {
    memoryCache = entry;
    try {
      await mkdir(dirname(cachePath), { recursive: true, mode: 0o700 });
      await writeFile(cachePath, JSON.stringify(entry), { mode: 0o600 });
    } catch {
      // Best-effort cache persistence.
    }
  }

  async function loadCatalog(refresh = false): Promise<{
    agents: RawAcpRegistryAgent[];
    source: 'live' | 'cache' | 'fallback';
    fetchedAt?: number;
    error?: string;
  }> {
    const cached = await readDiskCache();
    if (!refresh && cached && now() - cached.fetchedAt < CACHE_TTL_MS) {
      return { agents: cached.agents, source: 'cache', fetchedAt: cached.fetchedAt };
    }

    const fetchFn = options.fetchImpl ?? getModelNetworkFetch();
    try {
      const response = await fetchFn(ACP_REGISTRY_URL, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const payload = await response.json();
      const parsed = parseAcpRegistryPayload(payload);
      if (parsed.length === 0) {
        throw new Error('EMPTY_REGISTRY');
      }
      const entry: CachedRegistryFile = { fetchedAt: now(), agents: parsed };
      await writeDiskCache(entry);
      return { agents: parsed, source: 'live', fetchedAt: entry.fetchedAt };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (cached && cached.agents.length > 0) {
        return { agents: cached.agents, source: 'cache', fetchedAt: cached.fetchedAt, error: message };
      }
      return { agents: [...FALLBACK_ACP_REGISTRY_AGENTS], source: 'fallback', error: message };
    }
  }

  function pickDistribution(agent: RawAcpRegistryAgent): {
    kind: AcpRegistryDistributionKind;
    binary?: AcpBinaryDistribution;
    npx?: AcpPackageDistribution;
    uvx?: AcpPackageDistribution;
  } {
    const binary = platformKey ? agent.distribution.binary?.[platformKey] : undefined;
    if (binary) return { kind: 'binary', binary };
    if (agent.distribution.npx) return { kind: 'npx', npx: agent.distribution.npx };
    if (agent.distribution.uvx) return { kind: 'uvx', uvx: agent.distribution.uvx };
    return { kind: 'unsupported' };
  }

  async function installedBinaryPath(agent: RawAcpRegistryAgent): Promise<string | undefined> {
    const binary = platformKey ? agent.distribution.binary?.[platformKey] : undefined;
    if (!binary) return undefined;
    const safeVersion = agent.version.replace(/[^a-zA-Z0-9._-]/gu, '_');
    const dir = join(installRoot, agent.id, safeVersion);
    try {
      const target = safeJoinWithin(dir, binary.cmd);
      await access(target, constants.X_OK);
      return target;
    } catch {
      return undefined;
    }
  }

  async function list(
    params: { query?: string; refresh?: boolean; existingConnections?: Connection[] } = {},
  ): Promise<AcpRegistryListResult> {
    const [catalog, npxPath, uvxPath] = await Promise.all([
      loadCatalog(params.refresh === true),
      discover('npx'),
      discover('uvx'),
    ]);

    const connectionsByEngine = new Map<string, Connection>();
    for (const conn of params.existingConnections ?? []) {
      if (conn.kind === 'acp-plugin' && !conn.removed && conn.pluginEngineId) {
        connectionsByEngine.set(conn.pluginEngineId, conn);
      }
    }

    const term = params.query?.trim().toLocaleLowerCase() ?? '';
    const views: AcpRegistryAgentView[] = [];
    for (const agent of catalog.agents) {
      if (term && ![agent.id, agent.name, agent.description].join(' ').toLocaleLowerCase().includes(term)) {
        continue;
      }
      const dist = pickDistribution(agent);
      const existingConn = connectionsByEngine.get(`acp-plugin:acp-registry:${agent.id}`);
      const binaryPath = dist.kind === 'binary' ? await installedBinaryPath(agent) : undefined;
      const prerequisite: 'none' | 'node' | 'uv' = dist.kind === 'npx' ? 'node' : dist.kind === 'uvx' ? 'uv' : 'none';
      const prerequisiteReady =
        prerequisite === 'none'
          ? dist.kind === 'binary'
          : prerequisite === 'node'
            ? Boolean(npxPath)
            : Boolean(uvxPath);
      const installHint =
        dist.kind === 'npx' && dist.npx
          ? `npx -y ${dist.npx.package}${dist.npx.args?.length ? ' ' + dist.npx.args.join(' ') : ''}`
          : dist.kind === 'uvx' && dist.uvx
            ? `uvx ${dist.uvx.package}${dist.uvx.args?.length ? ' ' + dist.uvx.args.join(' ') : ''}`
            : undefined;

      views.push({
        id: agent.id,
        name: agent.name,
        version: agent.version,
        description: agent.description,
        ...(agent.repository ? { repository: agent.repository } : {}),
        distributionKind: dist.kind,
        canOneClickInstall: dist.kind === 'binary' || (dist.kind !== 'unsupported' && prerequisiteReady),
        prerequisite,
        prerequisiteReady,
        ...(installHint ? { installHint } : {}),
        builtinSupported: BUILTIN_AGENT_IDS.has(agent.id),
        installed: Boolean(binaryPath || existingConn),
        ...(binaryPath ? { installedExecutable: binaryPath } : {}),
        ...(existingConn ? { connectionId: existingConn.id } : {}),
      });
    }

    // Sort: non-builtin ready agents first, installed first, then alphabetical.
    views.sort(
      (a, b) =>
        Number(a.builtinSupported) - Number(b.builtinSupported) ||
        Number(b.installed) - Number(a.installed) ||
        Number(b.canOneClickInstall) - Number(a.canOneClickInstall) ||
        a.name.localeCompare(b.name),
    );

    return {
      agents: views,
      source: catalog.source,
      ...(catalog.fetchedAt ? { fetchedAt: catalog.fetchedAt } : {}),
      ...(catalog.error ? { error: catalog.error } : {}),
    };
  }

  async function install(agentId: string): Promise<InstalledAcpAgent> {
    const cleanId = agentId.trim();
    if (!cleanId || !/^[a-z0-9._-]+$/iu.test(cleanId)) {
      throw new HostError('INVALID_MODEL_INPUT', { field: 'agentId' });
    }
    const catalog = await loadCatalog(false);
    const agent = catalog.agents.find((item) => item.id === cleanId);
    if (!agent) {
      throw new HostError('MODEL_RUNTIME_MISSING', { agentId: cleanId });
    }
    const dist = pickDistribution(agent);
    if (dist.kind === 'unsupported') {
      throw new HostError('MODEL_RUNTIME_PLATFORM_UNSUPPORTED', { agentId: cleanId });
    }

    if (dist.kind === 'npx' && dist.npx) {
      const npx = await discover('npx');
      if (!npx) {
        throw new HostError('MODEL_RUNTIME_MISSING', {
          agentId: cleanId,
          missingTool: 'npx',
          installCommand: 'brew install node',
        });
      }
      return {
        agent,
        command: npx,
        args: ['-y', dist.npx.package, ...(dist.npx.args ?? [])],
        distributionKind: 'npx',
      };
    }

    if (dist.kind === 'uvx' && dist.uvx) {
      const uvx = await discover('uvx');
      if (!uvx) {
        throw new HostError('MODEL_RUNTIME_MISSING', {
          agentId: cleanId,
          missingTool: 'uvx',
          installCommand: 'brew install uv',
        });
      }
      return {
        agent,
        command: uvx,
        args: [dist.uvx.package, ...(dist.uvx.args ?? [])],
        distributionKind: 'uvx',
      };
    }

    // Binary distribution: download, verify SHA-256, safely extract, and chmod +x.
    const binary = dist.binary!;
    const existing = await installedBinaryPath(agent);
    if (existing) {
      return {
        agent,
        command: existing,
        args: binary.args ?? [],
        distributionKind: 'binary',
      };
    }

    const archiveUrl = validateHttpsUrl(binary.archive);
    const fetchFn = options.fetchImpl ?? getModelNetworkFetch();
    const response = await fetchFn(archiveUrl, { signal: AbortSignal.timeout(120_000) });
    if (!response.ok) {
      throw new HostError('MODEL_RUNTIME_DOWNLOAD_FAILED', { status: response.status, agentId: cleanId });
    }
    const arrayBuffer = await response.arrayBuffer();
    if (arrayBuffer.byteLength === 0 || arrayBuffer.byteLength > MAX_ARCHIVE_BYTES) {
      throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED', { agentId: cleanId });
    }
    const bytes = new Uint8Array(arrayBuffer);
    if (binary.sha256) {
      const actualHash = createHash('sha256').update(bytes).digest('hex');
      if (actualHash !== binary.sha256) {
        throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED', {
          agentId: cleanId,
          expected: binary.sha256,
          actual: actualHash,
        });
      }
    }

    const safeVersion = agent.version.replace(/[^a-zA-Z0-9._-]/gu, '_');
    const agentRoot = join(installRoot, agent.id);
    const targetDir = join(agentRoot, safeVersion);
    await mkdir(agentRoot, { recursive: true, mode: 0o700 });
    const staging = await mkdtemp(join(agentRoot, '.staging-'));
    try {
      await extractArchiveSafely(bytes, archiveUrl, staging);
      const stagedCmd = safeJoinWithin(staging, binary.cmd);
      const info = await stat(stagedCmd).catch(() => undefined);
      if (!info || !info.isFile()) {
        throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED', { agentId: cleanId });
      }
      await chmod(stagedCmd, 0o755);

      await rm(targetDir, { recursive: true, force: true }).catch(() => {});
      await rename(staging, targetDir);
      const finalCmd = safeJoinWithin(targetDir, binary.cmd);
      return {
        agent,
        command: finalCmd,
        args: binary.args ?? [],
        distributionKind: 'binary',
      };
    } catch (error) {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  return {
    list,
    install,
  };
}
