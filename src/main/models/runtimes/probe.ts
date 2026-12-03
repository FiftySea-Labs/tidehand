import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { access, lstat, mkdir, open, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { HostError } from '../../../shared/host';
import { compareSemver, parseSemverString, type ManagedRuntime } from '../../../shared/model-runtimes';
import { assertCodexThreadPermissions, codexThreadPermissions } from '../codex-permissions';
import { type ChildProcesses, processEnv, ProtocolClient, workspace } from '../process';
import type { RuntimeAsset } from './assets';

const execute = promisify(execFile);
const shellPaths = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'];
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

export async function fileDigest(file: string) {
  const hash = createHash('sha256');
  for await (const block of createReadStream(file)) hash.update(block);
  return hash.digest('hex');
}

async function regularExecutable(file: string) {
  const info = await lstat(file);
  if (!info.isFile() || (info.mode & 0o022) !== 0) throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED');
  await access(file, constants.X_OK);
}

const MACHO_CPU_TYPES: Readonly<Record<string, number>> = {
  arm64: 0x0100000c,
  x64: 0x01000007,
};

/**
 * Checks whether a Mach-O thin or universal (fat) binary contains a slice
 * matching the requested Node.js architecture (`arm64` or `x64`).
 */
export async function hasMachOArch(executable: string, arch: string = process.arch): Promise<boolean> {
  const expectedCpuType = MACHO_CPU_TYPES[arch];
  if (expectedCpuType === undefined) return false;
  const file = await open(executable, 'r');
  try {
    const header = Buffer.alloc(4_096);
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    if (bytesRead < 8) return false;
    const magic = header.readUInt32BE(0);
    if (magic === 0xcffaedfe) return header.readUInt32LE(4) === expectedCpuType;
    if (magic === 0xfeedfacf) return header.readUInt32BE(4) === expectedCpuType;
    const swapped = magic === 0xbebafeca || magic === 0xbfbafeca;
    if (!swapped && magic !== 0xcafebabe && magic !== 0xcafebabf) return false;
    const stride = magic === 0xcafebabf || magic === 0xbfbafeca ? 32 : 20;
    const uint = (offset: number) => (swapped ? header.readUInt32LE(offset) : header.readUInt32BE(offset));
    const count = uint(4);
    if (8 + count * stride > bytesRead) return false;
    for (let index = 0; index < count; index++) {
      if (uint(8 + index * stride) === expectedCpuType) return true;
    }
    return false;
  } finally {
    await file.close();
  }
}

async function verifyNative(executable: string, signal: AbortSignal, team?: string, arch: string = process.arch) {
  await regularExecutable(executable);
  const options = { timeout: 10_000, signal, env: { PATH: '/usr/bin:/bin' } };
  if (process.platform === 'darwin') {
    if (!(await hasMachOArch(executable, arch))) throw new HostError('MODEL_RUNTIME_INCOMPATIBLE');
    await execute('/usr/bin/codesign', ['--verify', '--strict', executable], options);
    if (team) {
      const { stderr } = await execute('/usr/bin/codesign', ['-dv', '--verbose=2', executable], options);
      if (!stderr.split('\n').includes('TeamIdentifier=' + team))
        throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED');
    }
  }
}

async function verifyCodexLayout(executable: string, asset: RuntimeAsset, strict: boolean) {
  const root = dirname(dirname(executable));
  const required = Object.entries(asset.executables).filter(([path]) => strict || path !== 'bin/codex-exec-server');
  const metadata = JSON.parse(await readFile(join(root, 'codex-package.json'), 'utf8'));
  if (metadata.version !== asset.version || metadata.entrypoint !== 'bin/codex') {
    throw new HostError('MODEL_RUNTIME_INCOMPATIBLE');
  }
  await Promise.all(
    required.map(async ([path, hash]) => {
      const file = join(root, path);
      await regularExecutable(file);
      if ((await fileDigest(file)) !== hash) throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED');
    }),
  );
}

export const MIN_SUPPORTED_RUNTIME_VERSIONS: Readonly<Record<ManagedRuntime, string>> = {
  codex: '0.145.0',
  pi: '1.5.0',
  antigravity: '1.5.0',
  opencode: '2.0.0',
};

export function parseRuntimeVersionOutput(kind: ManagedRuntime, raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (kind === 'codex') {
    const match = trimmed.match(/codex-cli\s+v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/iu);
    if (match?.[1]) return match[1];
  }
  return parseSemverString(trimmed);
}

export async function probeRuntime(
  kind: ManagedRuntime,
  executable: string,
  asset: RuntimeAsset | undefined,
  processes: ChildProcesses,
  signal: AbortSignal,
  managed: boolean,
): Promise<string> {
  signal.throwIfAborted();
  if (managed) {
    if (!asset) throw new HostError('MODEL_RUNTIME_PLATFORM_UNSUPPORTED');
    await verifyNative(executable, signal, asset.team);
    if (kind === 'codex') {
      await verifyCodexLayout(executable, asset, true);
    } else if (kind === 'antigravity' || kind === 'opencode') {
      const expectedHash = asset.executables[asset.entry];
      if (expectedHash && (await fileDigest(executable)) !== expectedHash) {
        throw new HostError('MODEL_RUNTIME_INCOMPATIBLE');
      }
    } else {
      const expectedHash = asset.executables[asset.entry];
      if (expectedHash && (await fileDigest(executable)) !== expectedHash) {
        throw new HostError('MODEL_RUNTIME_INCOMPATIBLE');
      }
      const assets = await lstat(join(dirname(executable), 'assets'));
      if (!assets.isDirectory()) throw new HostError('MODEL_RUNTIME_INCOMPATIBLE');
    }
  } else {
    // Local system binaries are validated by regular executable permissions, native architecture
    // compatibility, minimum supported semver, and live protocol handshake rather than pinned
    // SHA-256 hashes so user-upgraded local CLIs remain accepted across platforms.
    await regularExecutable(executable);
    if (process.platform === 'darwin' && (process.arch === 'arm64' || process.arch === 'x64')) {
      if (!(await hasMachOArch(executable, process.arch))) throw new HostError('MODEL_RUNTIME_INCOMPATIBLE');
    }
  }

  let detectedVersion = asset?.version ?? '';
  await workspace(async (dir) => {
    const profile = join(dir, kind);
    await mkdir(profile, { mode: 0o700 });
    const env = processEnv(
      dir,
      executable,
      kind === 'codex'
        ? { CODEX_HOME: profile }
        : kind === 'antigravity'
          ? { AGY_CLI_DISABLE_AUTO_UPDATE: 'true', GEMINI_HOME: profile }
          : kind === 'opencode'
            ? {
                OPENCODE_DISABLE_AUTOUPDATE: 'true',
                OPENCODE_DISABLE_PROJECT_CONFIG: 'true',
                OPENCODE_DISABLE_PLUGINS: 'true',
                OPENCODE_DISABLE_EXTERNAL_SKILLS: 'true',
                OPENCODE_DISABLE_MODELS_FETCH: '1',
                XDG_CONFIG_HOME: join(profile, 'config'),
                XDG_DATA_HOME: join(profile, 'data'),
                XDG_CACHE_HOME: join(profile, 'cache'),
              }
            : { PI_CODING_AGENT_DIR: profile },
    );
    const cwd = join(dir, 'work');
    const { stdout } = await execute(executable, ['--version'], {
      cwd,
      env,
      signal,
      timeout: kind === 'antigravity' || kind === 'opencode' ? 30_000 : 8_000,
    });
    const trimmedVersion = stdout.trim();
    const parsedVersion = parseRuntimeVersionOutput(kind, trimmedVersion);
    if (managed && asset) {
      const versionMatches =
        kind === 'codex'
          ? trimmedVersion === 'codex-cli ' + asset.version || parsedVersion === asset.version
          : kind === 'opencode'
            ? trimmedVersion === asset.version ||
              trimmedVersion.endsWith(' ' + asset.version) ||
              parsedVersion === asset.version
            : trimmedVersion === asset.version || parsedVersion === asset.version;
      if (!versionMatches) throw new HostError('MODEL_RUNTIME_INCOMPATIBLE');
      detectedVersion = parsedVersion ?? asset.version;
    } else {
      const minVersion = MIN_SUPPORTED_RUNTIME_VERSIONS[kind];
      const cmp = compareSemver(parsedVersion, minVersion);
      if (!parsedVersion || cmp === undefined || cmp < 0) {
        throw new HostError('MODEL_RUNTIME_INCOMPATIBLE');
      }
      detectedVersion = parsedVersion;
    }
    signal.throwIfAborted();
    const args =
      kind === 'codex'
        ? ['app-server']
        : kind === 'antigravity'
          ? ['acp', `--gemini-dir=${profile}`, '--app-data-dir=antigravity-acp']
          : kind === 'opencode'
            ? ['acp']
            : [...piRpcArguments, '--no-session'];
    const client = new ProtocolClient(processes.start(executable, args, cwd, env), kind === 'pi' ? 'pi' : 'jsonrpc');
    const abort = () => client.close();
    signal.addEventListener('abort', abort, { once: true });
    try {
      if (kind === 'codex') {
        await client.call(
          'initialize',
          { clientInfo: { name: 'tidehand-probe', version: '0.1.0' }, capabilities: { experimentalApi: true } },
          8_000,
        );
        client.tell('initialized');
        const thread = await client.call(
          'thread/start',
          { cwd, ephemeral: true, ...codexThreadPermissions(cwd) },
          8_000,
        );
        assertCodexThreadPermissions(thread);
      } else if (kind === 'antigravity' || kind === 'opencode') {
        const hello = await client.call(
          'initialize',
          {
            protocolVersion: 1,
            clientInfo: { name: 'tidehand-probe', version: '0.1.0' },
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          },
          15_000,
        );
        if (hello.protocolVersion !== 1) throw new HostError('MODEL_RUNTIME_INCOMPATIBLE');
      } else {
        await client.call('get_state', {}, 8_000);
      }
      signal.throwIfAborted();
    } finally {
      signal.removeEventListener('abort', abort);
      client.close();
    }
  });
  return detectedVersion;
}

export async function loginPaths() {
  let inherited = process.env.PATH ?? '';
  if (process.platform === 'darwin') {
    try {
      const { stdout } = await execute('/bin/zsh', ['-lc', 'printf "\\nTIDEHAND_PATH=%s\\n" "$PATH"'], {
        timeout: 1_500,
        maxBuffer: 64 * 1024,
        cwd: homedir(),
        env: { HOME: homedir(), USER: process.env.USER, PATH: [...shellPaths, inherited].join(':') },
      });
      inherited +=
        ':' +
        (stdout
          .split('\n')
          .findLast((line) => line.startsWith('TIDEHAND_PATH='))
          ?.slice(14) ?? '');
    } catch {
      // GUI launches can still use the standard locations when shell setup fails.
    }
  }
  return [
    ...new Set(
      [...shellPaths, join(homedir(), '.local', 'bin'), ...inherited.split(':')].filter(
        (path) => isAbsolute(path) && !path.includes('\0'),
      ),
    ),
  ];
}

function inside(parent: string, child: string) {
  const path = relative(parent, child);
  return !isAbsolute(path) && path !== '..' && !path.startsWith('../');
}

export async function localCandidates(
  kind: ManagedRuntime,
  paths: string[],
  arch: string = process.arch,
  homeDirectory: string = homedir(),
  platform: NodeJS.Platform = process.platform,
) {
  const candidates = new Set<string>();
  const home = homeDirectory;
  const names = kind === 'antigravity' ? ['antigravity', 'agy'] : [kind];
  const searchDirs =
    kind === 'antigravity'
      ? [join(home, '.gemini', 'antigravity-cli', 'bin'), ...paths]
      : kind === 'opencode'
        ? [join(home, '.opencode', 'bin'), ...paths]
        : paths;
  for (const directory of searchDirs) {
    for (const binaryName of names) {
      try {
        const resolved = await realpath(join(directory, binaryName));
        const underHome = inside(home, resolved);
        if (
          underHome &&
          (inside(join(home, 'Documents'), resolved) ||
            inside(join(home, 'Downloads'), resolved) ||
            inside(join(home, 'Desktop'), resolved))
        )
          continue;
        if (!underHome && !['/usr/local', '/opt/homebrew', '/usr/bin', '/bin'].some((root) => inside(root, resolved)))
          continue;
        const parent = await stat(dirname(resolved));
        if ((parent.mode & 0o022) !== 0) continue;
        if (
          kind === 'codex' &&
          platform === 'darwin' &&
          basename(resolved) === 'codex.js' &&
          (arch === 'arm64' || arch === 'x64')
        ) {
          const packageName = `codex-darwin-${arch}`;
          const targetTriple = arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin';
          candidates.add(
            resolve(
              dirname(resolved),
              '..',
              'node_modules',
              '@openai',
              packageName,
              'vendor',
              targetTriple,
              'bin',
              'codex',
            ),
          );
        } else {
          candidates.add(resolved);
        }
      } catch {
        // No usable command at this location.
      }
    }
  }
  return candidates;
}
